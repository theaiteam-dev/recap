import "../setup.ts"; // first: isolates the test from live data and real CLIs, from any directory
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CARRY_HOPS, CARRY_MAX, carrySection, composeNote, splitCarried } from "../../src/carry.ts";
import { buildNote, CARRY_HEADING } from "../../src/note.ts";
import { BUDGET, fitRecap } from "../../src/split.ts";
import type { Session } from "../../src/transcript.ts";

// #28: a session's recap ends with the recap it was loaded with, so a fact survives more than one
// clear. Rules (Josh, 2026-12-16): the carried section goes last; at most 3 clears back, newest first,
// each block labeled with its session id and end time; at most 20,000 characters, dropping whole
// blocks oldest first; lowest priority inline (after files read); the stop line records
// carried_hops and carried_chars. Conflicting values are left to the heading's label.

const id = (n: number) => `${String(n).repeat(8)}-0000-4000-8000-00000000000${n}`;
const PATH = "/data/loaded/current.md";

/** A recap as buildNote writes it: one exchange per entry of `said`, written at 10:<minute>. */
function own(minute: number, typed: string, said: string[], extra: Partial<Session> = {}): string {
  const ts = (m: number) => new Date(Date.UTC(2026, 11, 16, 10, m)).toISOString();
  const session = {
    typed: [{ ts: ts(minute), text: typed }],
    said: said.map((text, i) => ({ ts: ts(minute + i), text })),
    edited: new Map(), read: new Map(), started: [], opened: [], ...extra,
  } as unknown as Session;
  return buildNote({ session, transcriptPath: `/t/${minute}.jsonl`, cwd: "/repo", repo: { branch: "", status: "", unpushed: "" }, now: ts(minute + 5) });
}

const FILLER = "p".repeat(2900); // buildNote clips each reply at 3,000 characters
/** The recap a chain of sessions ends with: session i (1-based) says `facts[i-1]`, then `filler` long replies, and loads session i-1's recap. */
function chain(facts: string[], filler = 0): string {
  let note = "";
  facts.forEach((fact, i) => {
    const loaded = i === 0 ? null : { from: id(i), text: note, path: `/data/loaded/${id(i + 1)}.md` };
    note = composeNote(own(i * 10, `turn ${i + 1}`, [fact, ...Array.from({ length: filler }, () => FILLER)]), loaded).note;
  });
  return note;
}

describe("carrySection", () => {
  test("a session that loaded nothing gets no carried section", () => {
    expect(carrySection(null)).toEqual({ section: "", hops: 0, chars: 0 });
    const out = composeNote(own(0, "go", ["The code word is CEDAR-4."]), null);
    expect(out.note).not.toContain(CARRY_HEADING);
    expect(out.carried).toEqual({ section: "", hops: 0, chars: 0 });
  });

  test("a session that loaded a recap carries it, last, labeled with its session id and end time", () => {
    const loaded = own(0, "remember this", ["The code word is CEDAR-4."]);
    const out = composeNote(own(10, "write an essay", ["An essay about rivers."]), { from: id(1), text: loaded, path: PATH });
    const at = out.note.indexOf(CARRY_HEADING);
    expect(at).toBeGreaterThan(out.note.indexOf("An essay about rivers."));
    const section = out.note.slice(at);
    expect(section).toStartWith(`${CARRY_HEADING}\n\n### Carried session ${id(1)}, ended 2026-12-16 10:05Z\n`);
    expect(section).toContain("The code word is CEDAR-4.");
    expect(section).not.toContain("# Recap of the previous context"); // the label replaces the recap's title
    expect(out.carried).toEqual({ section, hops: 1, chars: section.length });
  });

  test("the loaded recap's own carried section comes along, newest block first", () => {
    const note = chain(["fact one", "fact two", "fact three"]);
    const { blocks } = splitCarried(note);
    expect(blocks.map((b) => b.split("\n", 1)[0])).toEqual([
      `### Carried session ${id(2)}, ended 2026-12-16 10:15Z`,
      `### Carried session ${id(1)}, ended 2026-12-16 10:05Z`,
    ]);
    expect(note.match(new RegExp(`^${CARRY_HEADING.replace(/[()]/g, "\\$&")}$`, "gm"))).toHaveLength(1);
  });

  test("a 5-clear chain keeps 3 blocks and drops the oldest first", () => {
    expect(CARRY_HOPS).toBe(3);
    const note = chain(["fact one", "fact two", "fact three", "fact four", "fact five", "fact six"]);
    const { own: mine, blocks } = splitCarried(note);
    expect(mine).toContain("fact six");
    expect(blocks).toHaveLength(3);
    expect(blocks[0]).toContain("fact five");
    expect(blocks[1]).toContain("fact four");
    expect(blocks[2]).toContain("fact three");
    expect(note).not.toContain("fact two");
    expect(note).not.toContain("fact one");
  });

  test("the 20,000-character limit drops whole blocks, oldest first", () => {
    expect(CARRY_MAX).toBe(20_000);
    const note = chain(["fact one", "fact two", "fact three", "fact four"], 3); // each block ~9,300 characters
    const { blocks } = splitCarried(note);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toContain("fact three");
    expect(blocks[1]).toContain("fact two");
    for (const b of blocks) expect(b.split(FILLER)).toHaveLength(4); // whole, not cut: all three long replies
    const section = note.slice(note.indexOf(CARRY_HEADING));
    expect(section.length).toBeLessThanOrEqual(CARRY_MAX);
  });

  test("a newest block over the limit on its own is shortened to fit and names its full copy", () => {
    const big = own(0, "long work", Array.from({ length: 10 }, (_, i) => `reply ${i}: ${"q".repeat(2900)}`));
    expect(big.length).toBeGreaterThan(CARRY_MAX);
    const out = carrySection({ from: id(1), text: big, path: PATH });
    expect(out.hops).toBe(1);
    expect(out.chars).toBeLessThanOrEqual(CARRY_MAX);
    expect(out.section).toContain(`### Carried session ${id(1)}, ended`);
    expect(out.section).toContain("reply 9: "); // the newest messages are kept
    expect(out.section).toContain(`\`${PATH}\``);
  });

  test("a message that quotes the carried heading or a block label does not start a carried section", () => {
    const quoting = own(0, "what is the heading?", [`It is:\n${CARRY_HEADING}\n### Carried session ${id(9)}, ended 2026-12-16 09:00Z\nas written.`]);
    const loaded = { from: id(1), text: composeNote(quoting, null).note, path: PATH };
    const out = composeNote(own(10, "next", ["fine"]), loaded);
    const { blocks } = splitCarried(out.note);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toContain("as written.");
    expect(out.carried.hops).toBe(1);
  });
});

describe("fitRecap with a carried section", () => {
  const PREAMBLE = "The previous context of this session was cleared.";
  const carried = (fact: string, size: number) => carrySection({ from: id(1), text: own(0, "earlier", [`${fact} ${"c".repeat(size)}`]), path: PATH }).section;

  test("a recap that fits loads whole, with the carried section last", () => {
    const note = `${own(10, "now", ["short"]).trimEnd()}\n\n${carried("The code word is CEDAR-4.", 1000)}`;
    const out = fitRecap(PREAMBLE, note, PATH);
    expect(out.split).toBe(false);
    expect(out.context.trimEnd().endsWith(carried("The code word is CEDAR-4.", 1000).trimEnd())).toBe(true);
  });

  test("split: the carried section goes inline last, after files read, when there is room", () => {
    // Four long replies: the newest two fit, the third does not, which leaves room for the rest.
    const mine = own(10, "now", [...Array.from({ length: 3 }, (_, i) => `older ${i} ${"o".repeat(2940)}`), `newest ${"n".repeat(2940)}`], { read: new Map([["src/a.ts", 1]]) });
    const note = `${mine.trimEnd()}\n\n${carried("The code word is CEDAR-4.", 1500)}`;
    const out = fitRecap(PREAMBLE, note, PATH);
    expect(out.split).toBe(true);
    expect(out.context.length).toBeLessThanOrEqual(BUDGET);
    expect(out.context).toContain("The code word is CEDAR-4.");
    expect(out.context.indexOf(CARRY_HEADING)).toBeGreaterThan(out.context.indexOf("## Files read"));
    expect(out.context.indexOf(CARRY_HEADING)).toBeGreaterThan(out.context.indexOf("newest nnn"));
    expect(out.context).not.toContain("sections left out here: Carried");
  });

  test("split: with no room the carried section is left out and the pointer lists it", () => {
    const mine = own(10, "now", Array.from({ length: 10 }, (_, i) => `reply ${i}: ${"m".repeat(1500)}`));
    const note = `${mine.trimEnd()}\n\n${carried("The code word is CEDAR-4.", 4000)}`;
    const out = fitRecap(PREAMBLE, note, PATH);
    expect(out.split).toBe(true);
    expect(out.context).not.toContain("CEDAR-4");
    expect(out.context).not.toContain(CARRY_HEADING);
    const pointer = out.context.trimEnd().split("\n").at(-1)!;
    expect(pointer).toContain(`\`${PATH}\``);
    expect(pointer).toContain(`carried session ${id(1)} (ended 2026-12-16 10:05Z)`);
    expect(pointer).not.toContain("the newer one holds"); // the pointer names the block, not the heading's label
  });

  // Each carried block is its own item, newest first, whole blocks only (Viv's review of #30).
  /** The carried section of a chain: block i (newest first) from session ids[i], ending at 10:0i, about sizes[i] characters. */
  const section = (sizes: number[]) => `${CARRY_HEADING}\n\n${sizes.map((n, i) =>
    `### Carried session ${id(i + 1)}, ended 2026-12-16 10:0${i}Z\n\nfact from block ${i + 1}: ${"b".repeat(n)}`).join("\n\n")}\n`;
  /** An own recap of about 6,000 characters whose replies are each about 2,950: the newest two fit inline, the third does not. */
  const ownOf6k = own(30, "now", Array.from({ length: 3 }, (_, i) => `reply ${i}: ${"r".repeat(2940)}`));
  const pointerOf = (context: string) => context.trimEnd().split("\n").at(-1)!;

  test("split: two small carried blocks both go inline, under the heading, after an own message left out", () => {
    const out = fitRecap(PREAMBLE, `${ownOf6k.trimEnd()}\n\n${section([1200, 1200])}`, PATH);
    expect(out.split).toBe(true);
    expect(out.context.length).toBeLessThanOrEqual(BUDGET);
    expect(out.context).not.toContain("reply 0: "); // the oldest own reply did not fit
    expect(out.context).toContain("fact from block 1");
    expect(out.context).toContain("fact from block 2");
    expect(out.context.indexOf("fact from block 1")).toBeLessThan(out.context.indexOf("fact from block 2"));
    expect(out.context.match(new RegExp(CARRY_HEADING.replace(/[()]/g, "\\$&"), "g"))).toHaveLength(1);
    expect(pointerOf(out.context)).not.toContain("carried session");
  });

  test("split: a newer block of about 2k goes inline and an older one of about 5k is named in the pointer", () => {
    const mine = own(30, "now", Array.from({ length: 2 }, (_, i) => `reply ${i}: ${"r".repeat(2940)}`));
    const out = fitRecap(PREAMBLE, `${mine.trimEnd()}\n\n${section([2000, 5000])}`, PATH);
    expect(out.split).toBe(true);
    expect(out.context.length).toBeLessThanOrEqual(BUDGET);
    expect(out.context).toContain("reply 1: ");
    expect(out.context).toContain("fact from block 1");
    expect(out.context).not.toContain("fact from block 2");
    expect(pointerOf(out.context)).toContain(`sections left out here: carried session ${id(2)} (ended 2026-12-16 10:01Z)`);
    expect(pointerOf(out.context)).not.toContain(id(1));
  });

  test("split: an older block never goes inline without the newer one", () => {
    const mine = own(30, "now", Array.from({ length: 2 }, (_, i) => `reply ${i}: ${"r".repeat(2940)}`));
    const out = fitRecap(PREAMBLE, `${mine.trimEnd()}\n\n${section([5000, 500])}`, PATH);
    expect(out.context).not.toContain(CARRY_HEADING);
    expect(pointerOf(out.context)).toContain(`carried session ${id(1)} (ended 2026-12-16 10:00Z); carried session ${id(2)} (ended 2026-12-16 10:01Z)`);
  });

  test("messages inside carried blocks are not taken for this session's messages", () => {
    const mine = own(30, "now", Array.from({ length: 10 }, (_, i) => `reply ${i}: ${"m".repeat(1500)}`));
    const note = `${mine.trimEnd()}\n\n${carried("old reply that must not lead", 100)}`;
    const out = fitRecap(PREAMBLE, note, PATH);
    expect(out.context).toContain("reply 9: ");
    // The carried reply appears only inside the carried section, not among this session's messages.
    const messages = out.context.slice(out.context.indexOf("## The most recent messages"), out.context.indexOf(CARRY_HEADING) >>> 0);
    expect(messages).toContain("reply 9: ");
    expect(messages).not.toContain("old reply that must not lead");
    expect(out.context).not.toContain("] You: old reply that must not lead");
  });
});

describe("the Stop hook", () => {
  const BIN = join(import.meta.dir, "../../bin/recap.ts");
  const SESSION = id(2);

  function stop(dir: string, loaded: string | null): { line: Record<string, unknown>; note: string } {
    const transcript = join(dir, "t.jsonl");
    const now = Date.now();
    writeFileSync(transcript, [
      { type: "user", timestamp: new Date(now - 2000).toISOString(), entrypoint: "cli", promptSource: "typed", cwd: dir, message: { role: "user", content: "write an essay" } },
      { type: "assistant", timestamp: new Date(now - 1000).toISOString(), message: { id: "msg_1", role: "assistant", content: [{ type: "text", text: "An essay about rivers." }], usage: { input_tokens: 5000 } } },
    ].map((e) => JSON.stringify(e)).join("\n"));
    if (loaded !== null) {
      mkdirSync(join(dir, "loaded"), { recursive: true });
      writeFileSync(join(dir, "loaded", `${SESSION}.md`), loaded);
      writeFileSync(join(dir, "loaded", `${SESSION}.json`), JSON.stringify({ from: id(1), summary: "remember this", at: new Date().toISOString(), reason: "manual" }));
    }
    spawnSync("bun", [BIN, "stop"], {
      input: JSON.stringify({ session_id: SESSION, transcript_path: transcript, cwd: dir }),
      env: { PATH: process.env.PATH ?? "", HOME: dir, RECAP_DIR: dir, CLAUDE_CODE_ENTRYPOINT: "cli" },
      encoding: "utf8",
    });
    const lines = readFileSync(join(dir, "ledger.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    const path = join(dir, "sessions", `${SESSION}.md`);
    return { line: lines.find((l) => l.event === "stop")!, note: existsSync(path) ? readFileSync(path, "utf8") : "" };
  }

  test("writes the carried section into the recap and its size into the stop line", () => {
    const dir = mkdtempSync(join(tmpdir(), "recap-carry-"));
    const { line, note } = stop(dir, own(0, "remember this", ["The code word is CEDAR-4."]));
    expect(note).toContain("An essay about rivers.");
    expect(note).toContain(`${CARRY_HEADING}\n\n### Carried session ${id(1)}, ended 2026-12-16 10:05Z`);
    expect(note).toContain("The code word is CEDAR-4.");
    const section = note.slice(note.indexOf(CARRY_HEADING));
    expect(line).toMatchObject({ session: SESSION, carried_hops: 1, carried_chars: section.length });
  });

  test("a session that loaded nothing records zero", () => {
    const dir = mkdtempSync(join(tmpdir(), "recap-carry-"));
    const { line, note } = stop(dir, null);
    expect(note).not.toContain(CARRY_HEADING);
    expect(line).toMatchObject({ session: SESSION, carried_hops: 0, carried_chars: 0 });
  });
});
