import "../setup.ts"; // first: isolates the test from live data and real CLIs, from any directory
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearedFrom, clearMessage, clearOutcome, findPrevious, recapTime, recordReady, skippedWhy, type Previous } from "../../src/previous.ts";
import { sessionNote, write, writePane } from "../../src/state.ts";
import { t3State } from "../fixtures/t3-state.ts";

const OLD = "aaaa1111-0000-4000-8000-000000000001";
const NEW = "bbbb2222-0000-4000-8000-000000000002";
const AT = new Date(2026, 11, 16, 14, 2).toISOString();
const record = (extra: Partial<Previous> = {}): Previous =>
  ({ sessionId: OLD, root: OLD, note: "/data/sessions/a.md", summary: "fix the status line", at: AT, reason: "manual", ...extra });
// "Now" for clearMessage in the pure tests: an hour after the recap was written.
const NOW = Date.parse(AT) + 3_600_000;
const NO = { noteExists: false, skipped: null };
const YES = { noteExists: true, skipped: null };

describe("clearOutcome and clearMessage", () => {
  test("loaded: names the time the recap was written and its summary", () => {
    const o = clearOutcome(record(), YES);
    expect(o).toEqual({ load: true, from: OLD, note: "/data/sessions/a.md", summary: "fix the status line", at: AT });
    expect(clearMessage(o, NOW)).toBe("Loaded recap from 14:02: fix the status line");
  });

  test("none written: the record names a session with no recap on disk", () => {
    for (const p of [record({ note: "" }), record()]) {
      expect(clearMessage(clearOutcome(p, NO))).toBe(
        `No recap loaded: none written. This session starts empty. Resume the old one with claude --resume ${OLD}.`);
    }
  });

  test("already loaded once: the old session started from a recap and ended no turn", () => {
    expect(clearMessage(clearOutcome(record({ note: "", loadedFrom: "cccc" }), NO))).toBe(
      `No recap loaded: already loaded once. This session starts empty. Resume the old one with claude --resume ${OLD}.`);
    // A record from before this change marks the same case with consumed.
    expect(clearOutcome(record({ consumed: true }), YES)).toMatchObject({ load: false, reason: "already loaded once" });
  });

  test("session was skipped: says why", () => {
    expect(clearMessage(clearOutcome(record({ note: "" }), { noteExists: false, skipped: "not an interactive session" }))).toBe(
      `No recap loaded: session was skipped (not an interactive session). This session starts empty. Resume the old one with claude --resume ${OLD}.`);
  });

  test("no link to the old session: no resume id to offer", () => {
    expect(clearMessage(clearOutcome(null, NO))).toBe("No recap loaded: no link to the old session. This session starts empty.");
  });

  test("a recap from an earlier day names the date", () => {
    const at = new Date(2026, 11, 14, 10, 0).toISOString();
    const now = new Date(2026, 11, 15, 8, 0).getTime();
    const o = clearOutcome(record({ at }), { noteExists: true, skipped: null });
    expect(clearMessage(o, now)).toBe("Loaded recap from Dec 14 10:00: fix the status line");
  });

  test("a recap from days ago still loads, and the message names its date", () => {
    // A user back in their own pane after a weekend gets their recap; the date shows how old it is.
    const at = new Date(2026, 11, 12, 17, 0).toISOString();
    const now = new Date(2026, 11, 15, 9, 0).getTime();
    const o = clearOutcome(record({ at }), { noteExists: true, skipped: null });
    expect(o).toMatchObject({ load: true, from: OLD });
    expect(clearMessage(o, now)).toBe("Loaded recap from Dec 12 17:00: fix the status line");
  });

  test("recapTime: HH:MM today, with the date on any other day", () => {
    const now = new Date(2026, 11, 16, 11, 0).getTime();
    expect(recapTime(new Date(2026, 11, 16, 9, 5).getTime(), now)).toBe("09:05");
    expect(recapTime(new Date(2026, 11, 15, 23, 59).getTime(), now)).toBe("Dec 15 23:59");
    expect(recapTime(new Date(2025, 11, 16, 11, 0).getTime(), now)).toBe("Dec 16 11:00");
  });

  test("a recap with no summary line still says it loaded", () => {
    expect(clearMessage(clearOutcome(record({ summary: "" }), YES))).toEndWith(": no summary line");
  });
});

test("skippedWhy reads the session's skip line from the ledger", () => {
  const ledger = join(mkdtempSync(join(tmpdir(), "recap-")), "ledger.jsonl");
  writeFileSync(ledger, [
    JSON.stringify({ at: AT, event: "stop", session: NEW }),
    JSON.stringify({ at: AT, event: "skip", session: OLD, why: "teammate session" }),
    '{"at":"cut',
  ].join("\n"));
  expect(skippedWhy(OLD, ledger)).toBe("teammate session");
  expect(skippedWhy(NEW, ledger)).toBeNull();
  expect(skippedWhy(OLD, join(tmpdir(), "no-such-ledger.jsonl"))).toBeNull();
});

describe("recap session-start (the hook, run as a command)", () => {
  const BIN = join(import.meta.dir, "..", "..", "bin", "recap.ts");
  const PANE = { HERDR_SESSION: "test", HERDR_PANE_ID: "p_9" };
  const paneFile = (dir: string) => join(dir, "panes", "test--p_9.json");

  function run(dir: string, sessionId: string, env: Record<string, string> = PANE) {
    const out = spawnSync("bun", [BIN, "session-start"], {
      input: JSON.stringify({ session_id: sessionId, source: "clear", transcript_path: "", cwd: "/repo" }),
      // bun test runs in UTC; the hook prints local times, so it gets this process's zone.
      env: { PATH: process.env.PATH ?? "", HOME: dir, RECAP_DIR: dir, CLAUDE_CODE_ENTRYPOINT: "cli", TZ: Intl.DateTimeFormat().resolvedOptions().timeZone, ...env },
      encoding: "utf8",
    });
    return JSON.parse(out.stdout || "{}") as { systemMessage?: string; hookSpecificOutput?: { additionalContext?: string } };
  }

  function dataDir(withRecap: boolean, at = new Date().toISOString()): string {
    const dir = mkdtempSync(join(tmpdir(), "recap-start-"));
    mkdirSync(join(dir, "panes"), { recursive: true });
    mkdirSync(join(dir, "sessions"), { recursive: true });
    const note = join(dir, "sessions", `${OLD}.md`);
    if (withRecap) writeFileSync(note, "# Recap\nfix the status line\n");
    writeFileSync(paneFile(dir), JSON.stringify(record({ note, at })));
    return dir;
  }

  test("loads the recap, shows the user a message, and records the new session in the pane", () => {
    const dir = dataDir(true);
    const out = run(dir, NEW);
    expect(out.systemMessage).toMatch(/^Loaded recap from \d\d:\d\d: fix the status line$/);
    expect(out.hookSpecificOutput?.additionalContext).toContain("# Recap");
    expect(existsSync(join(dir, "loaded", `${NEW}.md`))).toBe(true);
    expect(JSON.parse(readFileSync(paneFile(dir), "utf8"))).toMatchObject({ sessionId: NEW, note: "", loadedFrom: OLD });
  });

  test("a second clear with no turn between loads the same recap again (retry): the cleared session never reached a Stop", () => {
    const dir = dataDir(true);
    run(dir, NEW);
    const second = "dddd4444-0000-4000-8000-000000000004";
    const out = run(dir, second);
    expect(out.systemMessage).toMatch(/^Loaded recap from \d\d:\d\d: fix the status line$/);
    expect(out.hookSpecificOutput?.additionalContext).toContain("# Recap\nfix the status line");
    expect(JSON.parse(readFileSync(paneFile(dir), "utf8"))).toMatchObject({ sessionId: second, note: "", loadedFrom: OLD });
    const loads = readFileSync(join(dir, "ledger.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((l) => l.event === "load");
    expect(loads.map((l) => [l.session, l.from, l.via, l.reason])).toEqual([[NEW, OLD, "record", "manual"], [second, OLD, "retry", "manual"]]);
  });

  test("a clear after the loaded session reached a Stop loads that session's newer recap, as before", () => {
    const dir = dataDir(true);
    run(dir, NEW);
    // NEW's Stop: its own recap and a record naming it (what stop() writes).
    const note = join(dir, "sessions", `${NEW}.md`);
    writeFileSync(note, "# Recap\nnewer work in NEW\n");
    writeFileSync(join(dir, "sessions", `${NEW}.json`), JSON.stringify({ sessionId: NEW, root: OLD, lastCallAt: new Date().toISOString(), seq: 1 }));
    writeFileSync(paneFile(dir), JSON.stringify(record({ sessionId: NEW, root: OLD, note, summary: "newer work", at: new Date().toISOString() })));
    const out = run(dir, "dddd4444-0000-4000-8000-000000000004");
    expect(out.hookSpecificOutput?.additionalContext).toContain("newer work in NEW");
    expect(out.hookSpecificOutput?.additionalContext).not.toContain("fix the status line");
  });

  test("already loaded once remains for a session that reached a Stop but left the record without a recap", () => {
    const dir = dataDir(true);
    run(dir, NEW);
    // NEW made a model call (lastCallAt) but the record still has no recap for it.
    writeFileSync(join(dir, "sessions", `${NEW}.json`), JSON.stringify({ sessionId: NEW, root: OLD, lastCallAt: new Date().toISOString(), seq: 1 }));
    const out = run(dir, "dddd4444-0000-4000-8000-000000000004");
    expect(out.systemMessage).toBe(`No recap loaded: already loaded once. This session starts empty. Resume the old one with claude --resume ${NEW}.`);
    expect(out.hookSpecificOutput).toBeUndefined();
  });

  test("no recap on disk: none written, with the old session id", () => {
    const out = run(dataDir(false), NEW);
    expect(out.systemMessage).toBe(`No recap loaded: none written. This session starts empty. Resume the old one with claude --resume ${OLD}.`);
  });

  test("a pane record from days ago: loads it and names the date", () => {
    const at = new Date(Date.now() - 3 * 86_400_000).toISOString();
    const dir = dataDir(true, at);
    const out = run(dir, NEW);
    expect(out.systemMessage).toBe(`Loaded recap from ${recapTime(Date.parse(at), Date.now())}: fix the status line`);
    expect(out.systemMessage).toMatch(/^Loaded recap from [A-Z][a-z]{2} \d{1,2} \d\d:\d\d: /);
    expect(out.hookSpecificOutput?.additionalContext).toContain("# Recap");
    expect(existsSync(join(dir, "loaded", `${NEW}.md`))).toBe(true);
  });

  test("a pane with no record: no link to the old session, no resume id", () => {
    const dir = dataDir(true);
    const out = run(dir, NEW, { HERDR_SESSION: "test", HERDR_PANE_ID: "p_other" });
    expect(out.systemMessage).toBe("No recap loaded: no link to the old session. This session starts empty.");
  });

  test("outside a herdr pane or T3 thread: loads nothing and says nothing", () => {
    const dir = dataDir(true);
    expect(run(dir, NEW, {})).toEqual({});
    expect(existsSync(join(dir, "loaded", `${NEW}.md`))).toBe(false);
  });

  test("in a T3 thread: loads through the thread record and still sends the message", () => {
    const dir = dataDir(true);
    const thread = "mcp:recap-test-thread";
    const record = join(dir, "panes", "t3--mcp_recap-test-thread.json");
    writeFileSync(record, readFileSync(paneFile(dir), "utf8"));
    t3State(dir, thread, [{ ordinal: 1, status: "running" }], [OLD]); // the cleared session is the thread's own (HOME is dir)
    const out = run(dir, NEW, { CLAUDE_CODE_ENTRYPOINT: "t3-code", T3CODE_THREAD_ID: thread, HERDR_SESSION: "test", HERDR_PANE_ID: "p_9" });
    expect(out.systemMessage).toMatch(/^Loaded recap from \d\d:\d\d: fix the status line$/);
    expect(out.hookSpecificOutput?.additionalContext).toContain("# Recap");
    expect(JSON.parse(readFileSync(record, "utf8"))).toMatchObject({ sessionId: NEW, note: "", loadedFrom: OLD });
    // The herdr pane's record is untouched: T3 keys on the thread.
    expect(JSON.parse(readFileSync(paneFile(dir), "utf8"))).toMatchObject({ sessionId: OLD });
  });
});

describe("findPrevious, recordReady and clearedFrom", () => {
  const KEY = "test--p_find";
  const transcriptFrom = (from: string) => {
    const path = join(mkdtempSync(join(tmpdir(), "recap-find-")), "t.jsonl");
    writeFileSync(path, `${JSON.stringify({ type: "derived-from", sessions: [{ id: from, via: "clear" }] })}\n`);
    return path;
  };

  test("the record when it names another session; null when it names this one or is missing", () => {
    writePane(KEY, { sessionId: OLD, root: OLD, note: sessionNote(OLD), summary: "s", at: AT, reason: "idle" });
    expect(findPrevious({ session_id: NEW }, KEY)).toMatchObject({ sessionId: OLD, reason: "idle", via: "record" });
    expect(findPrevious({ session_id: OLD }, KEY)).toBeNull();
    expect(findPrevious({ session_id: NEW }, "test--p_missing")).toBeNull();
  });

  test("derived-from wins, and carries the record's loadedFrom when the record names that session", () => {
    const mid = "cccc3333-0000-4000-8000-000000000003";
    writePane(KEY, { sessionId: mid, root: OLD, note: "", summary: "", at: AT, reason: "clear", loadedFrom: OLD });
    const p = findPrevious({ session_id: NEW, transcript_path: transcriptFrom(mid) }, KEY);
    expect(p).toMatchObject({ sessionId: mid, note: "", loadedFrom: OLD, via: "derived-from" });
    expect(clearOutcome(p, NO)).toMatchObject({ load: false, from: mid, reason: "already loaded once" });
  });

  test("recordReady: only a record naming this session with a recap a clear would load, of any age", () => {
    const note = sessionNote(OLD);
    write(note, "# Recap");
    const rec = { sessionId: OLD, root: OLD, note, summary: "", at: AT, reason: "manual" };
    expect(recordReady(rec, OLD)).toBe(true);
    expect(recordReady(rec, NEW)).toBe(false);
    expect(recordReady({ ...rec, consumed: true }, OLD)).toBe(false);
    expect(recordReady({ ...rec, note: "", loadedFrom: "x" }, OLD)).toBe(false);
    expect(recordReady({ ...rec, at: new Date(Date.now() - 3 * 86_400_000).toISOString() }, OLD)).toBe(true);
    expect(recordReady(null, OLD)).toBe(false);
  });

  test("clearedFrom: the record names a new session, or loadedFrom names the cleared one", () => {
    const rec = { sessionId: OLD, root: OLD, note: "/n.md", summary: "", at: AT, reason: "idle" };
    expect(clearedFrom(rec, OLD)).toBe(false);
    expect(clearedFrom({ ...rec, sessionId: NEW, note: "", loadedFrom: OLD }, OLD)).toBe(true);
    expect(clearedFrom({ ...rec, sessionId: NEW, note: "" }, OLD)).toBe(true);
    expect(clearedFrom({ ...rec, consumed: true }, OLD)).toBe(true);
    expect(clearedFrom(null, OLD)).toBe(false);
  });
});

describe("a late Stop after a clear (its reply wait ends after the new session started)", () => {
  const BIN = join(import.meta.dir, "..", "..", "bin", "recap.ts");
  const PANE = { HERDR_SESSION: "test", HERDR_PANE_ID: "p_late" };
  const A = "aaaa0000-0000-4000-8000-00000000000a";
  const B = "bbbb0000-0000-4000-8000-00000000000b";
  const C = "cccc0000-0000-4000-8000-00000000000c";

  function hook(dir: string, cmd: string, input: Record<string, unknown>) {
    const out = spawnSync("bun", [BIN, cmd], {
      input: JSON.stringify(input),
      env: { PATH: process.env.PATH ?? "", HOME: dir, RECAP_DIR: dir, CLAUDE_CODE_ENTRYPOINT: "cli", HERDR_BIN_PATH: "false", ...PANE },
      encoding: "utf8",
    });
    return JSON.parse(out.stdout || "{}") as { systemMessage?: string; hookSpecificOutput?: { additionalContext?: string } };
  }

  /** A finished turn: one typed prompt and its reply, small enough that the Stop hook schedules no trigger. */
  function transcript(dir: string): string {
    const ts = (s: number) => new Date(Date.now() - 60_000 + s * 1000).toISOString();
    const path = join(dir, "a.jsonl");
    writeFileSync(path, [
      { type: "user", timestamp: ts(0), entrypoint: "cli", promptSource: "typed", cwd: dir, message: { role: "user", content: "fix the status line" } },
      { type: "assistant", timestamp: ts(1), message: { id: "m1", role: "assistant", content: [{ type: "text", text: "done" }], usage: { input_tokens: 10, cache_read_input_tokens: 2_000 } } },
    ].map((e) => JSON.stringify(e)).join("\n"));
    return path;
  }

  const record = (dir: string) => JSON.parse(readFileSync(join(dir, "panes", "test--p_late.json"), "utf8"));

  test("Stop A, clear to B (loads A), Stop A again, clear to C: the late Stop keeps the record, and C gets B's copy by retry", () => {
    const dir = mkdtempSync(join(tmpdir(), "recap-late-"));
    const t = transcript(dir);
    hook(dir, "stop", { session_id: A, transcript_path: t, cwd: dir });
    expect(record(dir)).toMatchObject({ sessionId: A, note: sessionNoteIn(dir, A) });

    expect(hook(dir, "session-start", { session_id: B, source: "clear", transcript_path: "", cwd: dir }).systemMessage).toStartWith("Loaded recap from ");
    expect(record(dir)).toMatchObject({ sessionId: B, root: A, loadedFrom: A, reason: "clear" });

    hook(dir, "stop", { session_id: A, transcript_path: t, cwd: dir });
    expect(record(dir)).toMatchObject({ sessionId: B, loadedFrom: A });
    expect(readFileSync(join(dir, "ledger.jsonl"), "utf8")).toContain('"event":"keep record"');

    // B ended no turn, so C starts as empty as B did: it gets the recap B got, from loaded/, once.
    const out = hook(dir, "session-start", { session_id: C, source: "clear", transcript_path: "", cwd: dir });
    expect(out.systemMessage).toStartWith("Loaded recap from ");
    expect(out.hookSpecificOutput?.additionalContext).toContain(readFileSync(join(dir, "loaded", `${B}.md`), "utf8").trim());
    expect(record(dir)).toMatchObject({ sessionId: C, loadedFrom: A });
    expect(readFileSync(join(dir, "ledger.jsonl"), "utf8")).toContain('"via":"retry"');
  });

  test("a clear that loaded nothing is kept too: the late Stop does not turn it into a load", () => {
    const dir = mkdtempSync(join(tmpdir(), "recap-late-"));
    const t = transcript(dir);
    hook(dir, "stop", { session_id: A, transcript_path: t, cwd: dir });
    // The loader's record for a clear that found no recap: note "" and no loadedFrom.
    writePaneIn(dir, { sessionId: B, root: A, note: "", summary: "", at: new Date().toISOString(), reason: "clear" });
    hook(dir, "stop", { session_id: A, transcript_path: t, cwd: dir });
    expect(record(dir)).toMatchObject({ sessionId: B, note: "" });
  });

  test("a record from another chain in the pane is replaced as before", () => {
    const dir = mkdtempSync(join(tmpdir(), "recap-late-"));
    writePaneIn(dir, { sessionId: B, root: B, note: "", summary: "", at: new Date().toISOString(), reason: "clear", loadedFrom: C });
    hook(dir, "stop", { session_id: A, transcript_path: transcript(dir), cwd: dir });
    expect(record(dir)).toMatchObject({ sessionId: A, root: A });
  });

  const sessionNoteIn = (dir: string, id: string) => join(dir, "sessions", `${id}.md`);
  function writePaneIn(dir: string, p: Record<string, unknown>) {
    mkdirSync(join(dir, "panes"), { recursive: true });
    writeFileSync(join(dir, "panes", "test--p_late.json"), JSON.stringify(p));
  }
});

describe("recap session-start with a recap over the 9,500-character budget (#25)", () => {
  const OLD25 = "eeee5555-0000-4000-8000-000000000005";
  const NEW25 = "ffff6666-0000-4000-8000-000000000006";
  const PANE = { HERDR_SESSION: "test", HERDR_PANE_ID: "p_25" };

  function setup(note: string): string {
    const dir = mkdtempSync(join(tmpdir(), "recap-split-"));
    mkdirSync(join(dir, "panes"), { recursive: true });
    mkdirSync(join(dir, "sessions"), { recursive: true });
    const path = join(dir, "sessions", `${OLD25}.md`);
    writeFileSync(path, note);
    writeFileSync(join(dir, "panes", "test--p_25.json"), JSON.stringify(record({ sessionId: OLD25, root: OLD25, note: path, at: new Date().toISOString() })));
    return dir;
  }
  function start(dir: string) {
    const out = spawnSync("bun", [join(import.meta.dir, "../../bin/recap.ts"), "session-start"], {
      input: JSON.stringify({ session_id: NEW25, source: "clear", transcript_path: "", cwd: "/repo" }),
      env: { PATH: process.env.PATH ?? "", HOME: dir, RECAP_DIR: dir, CLAUDE_CODE_ENTRYPOINT: "cli", ...PANE },
      encoding: "utf8",
    });
    return JSON.parse(out.stdout || "{}") as { hookSpecificOutput?: { additionalContext?: string } };
  }
  const loadLine = (dir: string) => readFileSync(join(dir, "ledger.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((l) => l.event === "load");

  const big = [
    "# Recap of the previous context", "", "Working directory: /repo. Branch: main.", "",
    "## Your last 10 messages to the user, oldest first", "",
    Array.from({ length: 10 }, (_, i) => `[2026-12-16 10:${String(10 + i).padStart(2, "0")}Z] reply ${i}: ${"x".repeat(2500)}`).join("\n\n---\n\n"), "",
  ].join("\n");

  test("sends at most 9,500 characters, points at the loaded copy, and logs sent, full and split", () => {
    const dir = setup(big);
    const ctx = start(dir).hookSpecificOutput?.additionalContext ?? "";
    expect(ctx.length).toBeLessThanOrEqual(9500);
    expect(ctx).toContain("reply 9: ");
    expect(ctx).not.toContain("reply 0: ");
    expect(ctx.trimEnd().split("\n").at(-1)).toStartWith(`Older detail is in \`${join(dir, "loaded", `${NEW25}.md`)}\`.`);
    // The pointer's file holds the full recap.
    expect(readFileSync(join(dir, "loaded", `${NEW25}.md`), "utf8")).toBe(big);
    expect(loadLine(dir)).toMatchObject({ split: true, sent: ctx.length, chars: big.length });
    expect(loadLine(dir).full).toBeGreaterThan(10_000);
  });

  test("a recap under the budget loads whole and logs split false", () => {
    const small = "# Recap of the previous context\n\nWorking directory: /repo.\n\nfix the status line\n";
    const dir = setup(small);
    const ctx = start(dir).hookSpecificOutput?.additionalContext ?? "";
    expect(ctx.endsWith(small)).toBe(true);
    expect(ctx).not.toContain("Older detail is in");
    expect(loadLine(dir)).toMatchObject({ split: false, sent: ctx.length, full: ctx.length, chars: small.length });
  });
});
