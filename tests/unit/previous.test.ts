import "../setup.ts"; // first: isolates the test from live data and real CLIs, from any directory
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearedFrom, clearMessage, clearOutcome, findPrevious, recapTime, recordReady, skippedWhy, type Previous } from "../../src/previous.ts";
import { sessionNote, write, writePane } from "../../src/state.ts";

const OLD = "aaaa1111-0000-4000-8000-000000000001";
const NEW = "bbbb2222-0000-4000-8000-000000000002";
const AT = new Date(2026, 11, 16, 14, 2).toISOString();
const record = (extra: Partial<Previous> = {}): Previous =>
  ({ sessionId: OLD, root: OLD, note: "/data/sessions/a.md", summary: "fix the status line", at: AT, reason: "manual", ...extra });
// "Now" for the pure tests: an hour after the recap was written.
const NOW = Date.parse(AT) + 3_600_000;
const NO = { noteExists: false, skipped: null, now: NOW };
const YES = { noteExists: true, skipped: null, now: NOW };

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
    expect(clearMessage(clearOutcome(record({ note: "" }), { noteExists: false, skipped: "not an interactive session", now: NOW }))).toBe(
      `No recap loaded: session was skipped (not an interactive session). This session starts empty. Resume the old one with claude --resume ${OLD}.`);
  });

  test("no link to the old session: no resume id to offer", () => {
    expect(clearMessage(clearOutcome(null, NO))).toBe("No recap loaded: no link to the old session. This session starts empty.");
  });

  test("a recap from an earlier day names the date", () => {
    const at = new Date(2026, 11, 14, 10, 0).toISOString();
    const now = new Date(2026, 11, 15, 8, 0).getTime();
    const o = clearOutcome(record({ at }), { noteExists: true, skipped: null, now });
    expect(clearMessage(o, now)).toBe("Loaded recap from Dec 14 10:00: fix the status line");
  });

  test("a recap older than 24 hours is not loaded: the pane record is from an old, unrelated session", () => {
    const at = new Date(2026, 11, 14, 10, 0).toISOString();
    const now = new Date(2026, 11, 16, 11, 0).getTime();
    const o = clearOutcome(record({ at }), { noteExists: true, skipped: null, now });
    expect(o).toEqual({ load: false, from: OLD, reason: "the recap is from Dec 14 10:00, too old to load" });
    expect(clearMessage(o, now)).toBe(
      `No recap loaded: the recap is from Dec 14 10:00, too old to load. This session starts empty. Resume the old one with claude --resume ${OLD}.`);
    // 23 hours is still loaded.
    expect(clearOutcome(record({ at }), { noteExists: true, skipped: null, now: Date.parse(at) + 23 * 3_600_000 }).load).toBe(true);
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
      env: { PATH: process.env.PATH ?? "", HOME: dir, RECAP_DIR: dir, CLAUDE_CODE_ENTRYPOINT: "cli", ...env },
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

  test("a second clear with no turn between says already loaded once, with the id of the session just cleared", () => {
    const dir = dataDir(true);
    run(dir, NEW);
    const out = run(dir, "dddd4444-0000-4000-8000-000000000004");
    expect(out.systemMessage).toBe(`No recap loaded: already loaded once. This session starts empty. Resume the old one with claude --resume ${NEW}.`);
    expect(out.hookSpecificOutput).toBeUndefined();
  });

  test("no recap on disk: none written, with the old session id", () => {
    const out = run(dataDir(false), NEW);
    expect(out.systemMessage).toBe(`No recap loaded: none written. This session starts empty. Resume the old one with claude --resume ${OLD}.`);
  });

  test("a pane record from days ago: too old to load, nothing loaded", () => {
    const at = new Date(Date.now() - 3 * 86_400_000).toISOString();
    const dir = dataDir(true, at);
    const out = run(dir, NEW);
    expect(out.systemMessage).toBe(
      `No recap loaded: the recap is from ${recapTime(Date.parse(at), Date.now())}, too old to load. This session starts empty. Resume the old one with claude --resume ${OLD}.`);
    expect(out.hookSpecificOutput).toBeUndefined();
    expect(existsSync(join(dir, "loaded", `${NEW}.md`))).toBe(false);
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

  test("a derived-from link is not refused as too old: it names the cleared session directly", () => {
    const at = new Date(Date.now() - 3 * 86_400_000).toISOString();
    expect(clearOutcome(record({ at, via: "derived-from" }), { noteExists: true, skipped: null }).load).toBe(true);
    expect(clearOutcome(record({ at, via: "record" }), { noteExists: true, skipped: null }).load).toBe(false);
  });

  test("recordReady: only a record naming this session with a recap a clear would load", () => {
    const note = sessionNote(OLD);
    write(note, "# Recap");
    const now = Date.parse(AT) + 60_000;
    const rec = { sessionId: OLD, root: OLD, note, summary: "", at: AT, reason: "manual" };
    expect(recordReady(rec, OLD, now)).toBe(true);
    expect(recordReady(rec, NEW, now)).toBe(false);
    expect(recordReady({ ...rec, consumed: true }, OLD, now)).toBe(false);
    expect(recordReady({ ...rec, note: "", loadedFrom: "x" }, OLD, now)).toBe(false);
    expect(recordReady(rec, OLD, Date.parse(AT) + 25 * 3_600_000)).toBe(false);
    expect(recordReady(null, OLD, now)).toBe(false);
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
