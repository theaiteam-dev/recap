import "../setup.ts"; // first: isolates the test from live data and real CLIs, from any directory
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clockTime, isTurnRunning, lastTurnEntryAt, readiness, recordKey, turnEntries, type RecapState } from "../../src/status.ts";
import { paneKey } from "../../src/state.ts";

const FIXTURES = join(import.meta.dir, "..", "fixtures", "status");
const state = (name: string) => JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf8")) as RecapState;
const entryAt = (name: string) => lastTurnEntryAt(readFileSync(join(FIXTURES, `${name}.jsonl`), "utf8"));

const LAST_CALL = Date.parse("2026-12-16T14:01:50.000Z");
const minutesAfterCall = (m: number) => LAST_CALL + m * 60_000;
const IDLE_MIN = 100_000;

describe("readiness line", () => {
  test("current: the turn ended after the last transcript entry, cache warm", () => {
    const r = readiness({ state: state("state-current"), lastEntryAt: entryAt("transcript-done"), now: minutesAfterCall(37), idleMin: IDLE_MIN });
    expect(r).toEqual({
      name: "current",
      line: `recap current (turn ended ${clockTime(Date.parse("2026-12-16T14:02:00.000Z"))}) · 184k · cache warm, 23 min left`,
    });
  });

  test("current: entries Claude Code writes after the Stop hook (stop summary, cost) do not count as a turn", () => {
    expect(entryAt("transcript-done")).toBe(Date.parse("2026-12-16T14:01:50.000Z"));
  });

  test("current: local commands, meta entries and subagent messages after the turn do not make it behind", () => {
    const r = readiness({ state: state("state-current"), lastEntryAt: entryAt("transcript-local-command"), now: minutesAfterCall(20), idleMin: IDLE_MIN });
    expect(r?.name).toBe("current");
  });

  test("behind: a turn entry newer than the recap (an interrupted turn runs no Stop hook)", () => {
    const r = readiness({ state: state("state-current"), lastEntryAt: entryAt("transcript-interrupted"), now: minutesAfterCall(10), idleMin: IDLE_MIN });
    expect(r).toEqual({ name: "behind", line: "recap one turn behind: last turn interrupted" });
  });

  test("behind needs more than the tolerance: an entry 1 s after the recap was written is the same turn", () => {
    const s = state("state-current");
    const r = readiness({ state: s, lastEntryAt: Date.parse(s.updatedAt) + 1000, now: minutesAfterCall(10), idleMin: IDLE_MIN });
    expect(r?.name).toBe("current");
  });

  test("waiting: background jobs not reported back when the recap was written", () => {
    const r = readiness({ state: state("state-pending"), lastEntryAt: entryAt("transcript-done"), now: minutesAfterCall(10), idleMin: IDLE_MIN });
    expect(r).toEqual({ name: "waiting", line: "recap waiting on 2 background jobs" });
    const one = readiness({ state: { ...state("state-pending"), pending: 1 }, now: minutesAfterCall(10), idleMin: IDLE_MIN });
    expect(one?.line).toBe("recap waiting on 1 background job");
  });

  test("a state file written before the pending field counts as no pending work", () => {
    expect(readiness({ state: state("state-before-pending-field"), now: minutesAfterCall(10), idleMin: IDLE_MIN })?.name).toBe("current");
  });

  test("expiring: within 5 minutes of the cache lifetime", () => {
    const r = readiness({ state: state("state-current"), now: minutesAfterCall(56), idleMin: IDLE_MIN });
    expect(r).toEqual({ name: "expiring", line: "cache expires in 4 min · /clear now resumes from the recap" });
  });

  test("expiring: seconds left reads 1 min, never 0 or a negative count", () => {
    const r = readiness({ state: state("state-current"), now: minutesAfterCall(59.9), idleMin: IDLE_MIN });
    expect(r?.line).toBe("cache expires in 1 min · /clear now resumes from the recap");
  });

  test("cold: the cache lifetime has passed", () => {
    for (const m of [60, 61, 600]) {
      expect(readiness({ state: state("state-current"), now: minutesAfterCall(m), idleMin: IDLE_MIN }))
        .toEqual({ name: "cold", line: "cache cold · /clear resumes from the recap" });
    }
  });

  test("cold: no model call on record", () => {
    const r = readiness({ state: { ...state("state-current"), lastCallAt: "" }, now: minutesAfterCall(1), idleMin: IDLE_MIN });
    expect(r?.name).toBe("cold");
  });

  test("the engine's cache expiry wins over the one worked out from the state", () => {
    const r = readiness({ state: state("state-current"), cacheExpiresAt: minutesAfterCall(90), now: minutesAfterCall(70), idleMin: IDLE_MIN });
    expect(r?.line).toEndWith("cache warm, 20 min left");
  });

  test("none: no state file (no turn ended yet, or the session was skipped)", () => {
    const r = readiness({ state: null, context: 150_000, now: minutesAfterCall(1), idleMin: IDLE_MIN });
    expect(r).toEqual({ name: "none", line: "no recap for this session" });
  });

  test("no state file outside a herdr pane and a T3 thread: no line", () => {
    expect(readiness({ state: null, context: 150_000, now: minutesAfterCall(1), idleMin: IDLE_MIN, inPaneOrThread: false })).toBeNull();
    expect(readiness({ state: null, context: 150_000, now: minutesAfterCall(1), idleMin: IDLE_MIN, inPaneOrThread: true })?.name).toBe("none");
  });

  test("none: a session started from a clear that has not ended a turn", () => {
    const r = readiness({ state: state("state-after-clear"), context: 120_000, now: minutesAfterCall(1), idleMin: IDLE_MIN });
    expect(r?.name).toBe("none");
  });

  test("running: a turn in progress shows that the recap is written when it ends", () => {
    const r = readiness({ state: state("state-current"), lastEntryAt: entryAt("transcript-interrupted"), busy: true, now: minutesAfterCall(10), idleMin: IDLE_MIN });
    expect(r).toEqual({ name: "running", line: "recap updates when this turn ends" });
  });

  test("running: a permission prompt or question (status waiting) is a turn in progress, not an interrupted one", () => {
    for (const status of ["busy", "waiting"]) {
      expect(isTurnRunning(status)).toBe(true);
      const r = readiness({ state: state("state-current"), lastEntryAt: entryAt("transcript-interrupted"), busy: isTurnRunning(status), now: minutesAfterCall(10), idleMin: IDLE_MIN });
      expect(r?.name).toBe("running");
    }
    expect(isTurnRunning("idle")).toBe(false);
    expect(isTurnRunning(undefined)).toBe(false);
  });

  test("current: bash-mode commands (! in the prompt) after the turn do not make it behind", () => {
    expect(entryAt("transcript-bash-mode")).toBe(Date.parse("2026-12-16T14:01:50.000Z"));
    const r = readiness({ state: state("state-current"), lastEntryAt: entryAt("transcript-bash-mode"), now: minutesAfterCall(20), idleMin: IDLE_MIN });
    expect(r?.name).toBe("current");
  });

  test("current: the /compact summary entry does not make it behind", () => {
    expect(entryAt("transcript-compact-summary")).toBe(Date.parse("2026-12-16T14:01:50.000Z"));
    const r = readiness({ state: state("state-current"), lastEntryAt: entryAt("transcript-compact-summary"), now: minutesAfterCall(20), idleMin: IDLE_MIN });
    expect(r?.name).toBe("current");
  });

  test("no line in a plain terminal: the state names no herdr pane and no T3 thread, and /clear loads nothing there", () => {
    const plain = { ...state("state-current"), pane: "", thread: "" };
    for (const m of [10, 57, 70]) expect(readiness({ state: plain, now: minutesAfterCall(m), idleMin: IDLE_MIN })).toBeNull();
    expect(readiness({ state: plain, busy: true, now: minutesAfterCall(10), idleMin: IDLE_MIN })).toBeNull();
    expect(readiness({ state: plain, lastEntryAt: entryAt("transcript-interrupted"), now: minutesAfterCall(10), idleMin: IDLE_MIN })).toBeNull();
    // A state file from before the thread field, written outside herdr.
    const { thread: _, ...old } = plain;
    expect(readiness({ state: old, now: minutesAfterCall(10), idleMin: IDLE_MIN })).toBeNull();
  });

  test("a T3 thread or a herdr pane alone is enough for the line", () => {
    expect(readiness({ state: { ...state("state-current"), pane: "", thread: "t-1" }, now: minutesAfterCall(10), idleMin: IDLE_MIN })?.name).toBe("current");
    expect(readiness({ state: { ...state("state-current"), pane: "p_1", thread: "" }, now: minutesAfterCall(10), idleMin: IDLE_MIN })?.name).toBe("current");
  });

  test("no line under the idle minimum; live context wins over the state's", () => {
    expect(readiness({ state: state("state-current"), now: minutesAfterCall(10), idleMin: 200_000 })).toBeNull();
    expect(readiness({ state: state("state-current"), context: 90_000, now: minutesAfterCall(10), idleMin: IDLE_MIN })).toBeNull();
    expect(readiness({ state: null, now: minutesAfterCall(10), idleMin: IDLE_MIN })).toBeNull();
    expect(readiness({ state: state("state-current"), context: 100_000, now: minutesAfterCall(10), idleMin: IDLE_MIN })?.line).toContain("· 100k ·");
  });
});

describe("new conversation inside the tolerance", () => {
  const UPDATED = Date.parse("2026-12-16T14:02:00.000Z");
  const at = (ms: number) => new Date(UPDATED + ms).toISOString();
  const tail = (entries: unknown[]) => entries.map((e) => JSON.stringify(e)).join("\n");
  const said = (ts: string) => ({ type: "assistant", timestamp: ts, message: { role: "assistant", content: [{ type: "text", text: "x" }] } });
  const typed = (ts: string) => ({ type: "user", timestamp: ts, message: { role: "user", content: "now add tests" }, promptSource: "typed" });
  const interrupted = (ts: string) => ({ type: "user", timestamp: ts, message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } });
  const check = (entries: unknown[]) => readiness({ state: state("state-current"), ...turnEntries(tail(entries)), now: minutesAfterCall(10), idleMin: IDLE_MIN });

  test("behind: a prompt 0.5 s and an interruption 1 s after the recap was written", () => {
    expect(check([said("2026-12-16T14:01:50.000Z"), typed(at(500)), interrupted(at(1000))])?.name).toBe("behind");
  });

  test("behind: a prompt inside the tolerance followed only by a partial reply", () => {
    expect(check([said("2026-12-16T14:01:50.000Z"), typed(at(500)), said(at(1500))])?.name).toBe("behind");
  });

  test("current: the saved turn's own assistant entries written inside the tolerance", () => {
    expect(check([typed("2026-12-16T14:00:00.000Z"), said(at(-100)), said(at(1500))])?.name).toBe("current");
  });

  test("turnEntries finds the last turn entry and the last user entry", () => {
    expect(turnEntries(tail([typed(at(0)), said(at(10)), { type: "system", timestamp: at(20) }]))).toEqual({ lastEntryAt: UPDATED + 10, lastUserEntryAt: UPDATED });
    expect(turnEntries("")).toEqual({});
  });
});

describe("the pane or thread record names another session", () => {
  const OTHER = "cccc3333-0000-4000-8000-000000000003";
  test("cold and expiring lines drop the /clear claim when the record names another session", () => {
    const s = state("state-current");
    expect(readiness({ state: s, recordSession: OTHER, now: minutesAfterCall(70), idleMin: IDLE_MIN }))
      .toEqual({ name: "cold", line: "cache cold · this pane's recap belongs to another session" });
    expect(readiness({ state: s, recordSession: OTHER, now: minutesAfterCall(56), idleMin: IDLE_MIN }))
      .toEqual({ name: "expiring", line: "cache expires in 4 min · this pane's recap belongs to another session" });
  });

  test("a record naming this session, or no record read, keeps the claim", () => {
    const s = state("state-current");
    for (const recordSession of [s.sessionId, undefined]) {
      expect(readiness({ state: s, recordSession, now: minutesAfterCall(70), idleMin: IDLE_MIN })?.line).toBe("cache cold · /clear resumes from the recap");
    }
  });

  test("recordKey is the loader's paneKey", () => {
    const envs = [
      { HERDR_PANE_ID: "w1-2", HERDR_SESSION: "main" },
      { HERDR_PANE_ID: "w1/2 x" },
      { T3CODE_THREAD_ID: "mcp:launch:5766f73f" },
      { T3CODE_THREAD_ID: "mcp:x", HERDR_PANE_ID: "w1-2", CLAUDE_CODE_ENTRYPOINT: "t3-code" },
      { HERDR_PANE_ID: "w1-2", CLAUDE_CODE_ENTRYPOINT: "t3-code" },
      {},
    ];
    for (const env of envs) expect(recordKey(env)).toBe(paneKey(env));
    expect(recordKey({ HERDR_PANE_ID: "w1-2", HERDR_SESSION: "main" })).toBe("main--w1-2");
  });
});

describe("lastTurnEntryAt", () => {
  test("skips a line cut by reading only the tail of the file", () => {
    const lines = readFileSync(join(FIXTURES, "transcript-interrupted.jsonl"), "utf8").trimEnd().split("\n");
    // The newest entry is cut, so the one before it answers.
    const tail = [lines[3]!, lines[4]!.slice(0, 60)].join("\n");
    expect(lastTurnEntryAt(tail)).toBe(Date.parse("2026-12-16T14:10:20.000Z"));
    expect(lastTurnEntryAt(lines[4]!.slice(30))).toBeUndefined();
  });

  test("undefined when the text holds no turn entry", () => {
    expect(lastTurnEntryAt('{"type":"cost-state"}\n')).toBeUndefined();
    expect(lastTurnEntryAt("")).toBeUndefined();
  });
});

test("clockTime is local HH:MM", () => {
  expect(clockTime(new Date(2026, 11, 16, 14, 2).getTime())).toBe("14:02");
  expect(clockTime(new Date(2026, 11, 16, 9, 5).getTime())).toBe("09:05");
});

test("the Stop hook records unreported background jobs in the state file, not teammates", () => {
  const dir = mkdtempSync(join(tmpdir(), "recap-stop-"));
  const ts = (s: number) => new Date(Date.now() - 60_000 + s * 1000).toISOString();
  const transcript = join(dir, "t.jsonl");
  writeFileSync(transcript, [
    { type: "user", timestamp: ts(0), entrypoint: "cli", promptSource: "typed", cwd: dir, message: { role: "user", content: "run it" } },
    { type: "assistant", timestamp: ts(1), message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "sleep 99", run_in_background: true } }], usage: { input_tokens: 10, cache_read_input_tokens: 120_000 } } },
    { type: "user", timestamp: ts(2), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "Command running in background with ID: abc. Output is being written to: /tmp/abc.output. You will be notified" }] } },
    // A teammate: it reports through teammate messages and never sends a <task-notification>.
    { type: "assistant", timestamp: ts(3), message: { id: "m2", role: "assistant", content: [{ type: "tool_use", id: "t2", name: "Agent", input: { name: "ba-1", team_name: "x", prompt: "standby" } }], usage: { input_tokens: 10, cache_read_input_tokens: 120_050 } } },
    { type: "user", timestamp: ts(4), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "Spawned successfully.\nagent_id: ba-1@team\nname: ba-1" }] } },
    { type: "assistant", timestamp: ts(5), message: { id: "m3", role: "assistant", content: [{ type: "text", text: "started" }], usage: { input_tokens: 10, cache_read_input_tokens: 120_100 } } },
  ].map((e) => JSON.stringify(e)).join("\n"));
  const id = "eeee5555-0000-4000-8000-000000000005";
  spawnSync("bun", [join(import.meta.dir, "..", "..", "bin", "recap.ts"), "stop"], {
    input: JSON.stringify({ session_id: id, transcript_path: transcript, cwd: dir }),
    env: { PATH: process.env.PATH ?? "", HOME: dir, RECAP_DIR: dir, CLAUDE_CODE_ENTRYPOINT: "cli" },
  });
  const s = JSON.parse(readFileSync(join(dir, "sessions", `${id}.json`), "utf8")) as RecapState;
  expect(s.pending).toBe(1);
  // Run outside herdr, the state names no pane; the line needs one.
  expect(s.pane).toBe("");
  expect(readiness({ state: { ...s, pane: "p_1" }, now: Date.now(), idleMin: IDLE_MIN })?.line).toBe("recap waiting on 1 background job");
});
