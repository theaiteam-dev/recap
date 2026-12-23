import "../setup.ts"; // first: isolates the test from live data and real CLIs, from any directory
import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cut, inParts, parsePart } from "../../src/parts.ts";

const OLD = "aaaa1111-0000-4000-8000-000000000001";
const NEW = "bbbb2222-0000-4000-8000-000000000002";
const PANE = { CLAUDE_CODE_ENTRYPOINT: "cli", HERDR_SESSION: "test", HERDR_PANE_ID: "p_37" };

/** A recap with `n` replies of about `size` characters, each ending in a word of its own. */
const recap = (n: number, size = 2500) => [
  "# Recap of the previous context", "", "Working directory: /repo. Branch: main.", "",
  "## Your last 10 messages to the user, oldest first", "",
  Array.from({ length: n }, (_, i) => `[2026-12-16 10:${String(10 + i).padStart(2, "0")}Z] reply ${i}: ${"x".repeat(size)} end${i}.`).join("\n\n---\n\n"), "",
].join("\n");

describe("parsePart", () => {
  test("no argument is a single hook", () => expect(parsePart(undefined)).toEqual({ part: 1, of: 1 }));
  test("reads n/of", () => expect(parsePart("3/4")).toEqual({ part: 3, of: 4 }));
  for (const bad of ["5/4", "0/4", "2", "a/b", ""]) test(`refuses "${bad}"`, () => expect(() => parsePart(bad)).toThrow());
});

describe("cut", () => {
  test("cuts between messages, and nothing is lost", () => {
    const pieces = cut(recap(10));
    expect(pieces.length).toBeGreaterThan(1);
    for (const p of pieces.slice(1)) expect(p).toStartWith("[2026-12-16");
    expect(pieces.join("\n\n---\n\n")).toBe(recap(10).trim());
  });
  test("one text longer than a piece is still sent whole", () => {
    const text = "y".repeat(20_000);
    const pieces = cut(text);
    expect(pieces.join("")).toBe(text);
    for (const p of pieces) expect(p.length).toBeLessThanOrEqual(9500);
  });
});

describe("inParts", () => {
  const PATH = "/data/loaded/new.md";
  test("a short recap is one part with no part number", () => {
    const r = inParts("PRE", recap(1), PATH, 4);
    expect(r).toMatchObject({ split: false, sent: r.full });
    expect(r.parts).toHaveLength(1);
    expect(r.parts[0]).not.toContain("part 1");
  });
  test("counts only the parts in use, and shortens nothing that fits", () => {
    const r = inParts("PRE", recap(6), PATH, 4);
    expect(r.split).toBe(false);
    expect(r.parts).toHaveLength(2);
    expect(r.parts[0]).toContain("This is part 1 of 2.");
    expect(r.parts[1]).toContain("part 2 of 2");
    for (let i = 0; i < 6; i++) expect(r.parts.join("")).toContain(`end${i}.`);
  });
  test("cuts inside a message before leaving one out", () => {
    const more = recap(10, 2900);
    expect(cut(more).length).toBeGreaterThan(4); // cut between messages only, it needs a fifth part
    const r = inParts("PRE", more, PATH, 4);
    expect(r.split).toBe(false);
    expect(r.parts).toHaveLength(4);
    const words = (s: string) => s.replace(/\s|---/g, "");
    expect(words(r.parts.map((p) => p.slice(p.indexOf("\n\n"))).join(""))).toBe(words(more));
    for (const p of r.parts) expect(p.length).toBeLessThanOrEqual(9500);
  });
  test("a recap too long for every hook is shortened, keeps the newest, and points at the full copy", () => {
    const r = inParts("PRE", recap(30), PATH, 4);
    expect(r.split).toBe(true);
    expect(r.parts.length).toBeLessThanOrEqual(4);
    expect(r.sent).toBeGreaterThan(30_000); // the room is used
    for (const p of r.parts) expect(p.length).toBeLessThanOrEqual(9500);
    expect(r.parts.join("")).toContain("end29.");
    expect(r.parts.at(-1)).toContain("Older detail is in `/data/loaded/new.md`");
  });
  test("every size of recap stays inside each hook's limit", () => {
    for (let n = 1; n <= 40; n += 3) for (const size of [90, 1300, 2900]) {
      const { parts } = inParts("P".repeat(260), recap(n, size), `/${"d".repeat(120)}/new.md`, 4);
      expect(parts.length).toBeLessThanOrEqual(4);
      for (const p of parts) expect(p.length).toBeLessThanOrEqual(9500);
    }
  });
});

function pane(note: string | null): string {
  const dir = mkdtempSync(join(tmpdir(), "recap-parts-"));
  if (note === null) return dir;
  for (const d of ["panes", "sessions"]) mkdirSync(join(dir, d), { recursive: true });
  const path = join(dir, "sessions", `${OLD}.md`);
  writeFileSync(path, note);
  writeFileSync(join(dir, "panes", "test--p_37.json"), JSON.stringify({ sessionId: OLD, root: OLD, note: path, summary: "s", at: new Date().toISOString(), reason: "manual" }));
  return dir;
}
/** Runs the hooks at the same time, as Claude Code does, in the order given. */
async function clear(dir: string, args: string[]): Promise<{ out: string; code: number | null }[]> {
  return Promise.all(args.map((arg) => new Promise<{ out: string; code: number | null }>((done) => {
    const p = spawn("bun", [join(import.meta.dir, "../../bin/recap.ts"), "session-start", arg], { env: { PATH: process.env.PATH ?? "", HOME: dir, RECAP_DIR: dir, ...PANE } });
    let out = "";
    p.stdout.on("data", (d) => { out += d; });
    p.on("close", (code) => done({ out, code }));
    p.stdin.end(JSON.stringify({ session_id: NEW, source: "clear", transcript_path: "", cwd: "/repo" }));
  })));
}
const context = (out: string) => (JSON.parse(out) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
const ledger = (dir: string) => readFileSync(join(dir, "ledger.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);

describe("four session-start hooks at once", () => {
  test("share one long recap, whichever starts first, and log one load", async () => {
    const dir = pane(recap(8));
    const [p4, p3, p2, p1] = await clear(dir, ["4/4", "3/4", "2/4", "1/4"]);
    const texts = [p1, p2, p3].map((p) => context(p!.out));
    texts.forEach((t, i) => expect(t).toContain(`part ${i + 1} of 3`));
    for (let i = 0; i < 8; i++) expect(texts.join("")).toContain(`end${i}.`);
    expect(p4).toEqual({ out: "", code: 0 });
    expect(ledger(dir).filter((l) => l.event === "load")).toMatchObject([{ parts: 3, split: false, sent: texts.join("").length }]);
    expect(ledger(dir)).toHaveLength(1);
    expect(readdirSync(join(dir, "parts"))).toEqual([]);
  });
  test("a short recap comes from the first alone", async () => {
    const dir = pane("# Recap\n\nfix it\n");
    const [p1, ...rest] = await clear(dir, ["1/4", "2/4", "3/4", "4/4"]);
    expect(context(p1!.out)).toEndWith("# Recap\n\nfix it\n");
    for (const p of rest) expect(p).toEqual({ out: "", code: 0 });
  });
  test("nothing to load: the others print nothing and do not wait out their time", async () => {
    const dir = pane(null);
    const began = Date.now();
    const [, ...rest] = await clear(dir, ["1/4", "2/4", "3/4", "4/4"]);
    expect(Date.now() - began).toBeLessThan(4000);
    for (const p of rest) expect(p).toEqual({ out: "", code: 0 });
    expect(existsSync(join(dir, "loaded", `${NEW}.md`))).toBe(false);
  });
});
