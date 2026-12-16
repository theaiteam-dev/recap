import "../setup.ts"; // first: isolates the test from live data and real CLIs, from any directory
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { heldByLaterSession } from "../../src/previous.ts";
import type { PaneState } from "../../src/state.ts";

// #12: the cases where Claude Code starts a session in a T3 thread (or elsewhere) and loading the
// thread's recap would be a double load: the new session already holds the earlier context, the
// recap was already loaded, or the session is not the thread's conversation. Each must load nothing
// and leave the thread record as it was, before and after the loader learns source "startup".
// Sources and prompts are the ones seen in live hook logs on T3 0.1.16 (see #12).

const BIN = join(import.meta.dir, "../../bin/recap.ts");
const OLD = "aaaa1111-0000-4000-8000-000000000001";
const NEW = "bbbb2222-0000-4000-8000-000000000002";
const THREAD = "mcp:recap-test-thread";
const T3 = { CLAUDE_CODE_ENTRYPOINT: "t3-code", T3CODE_THREAD_ID: THREAD };
const RECORD = "t3--mcp_recap-test-thread.json";

type Out = { systemMessage?: string; hookSpecificOutput?: { additionalContext?: string } };

function hook(dir: string, cmd: string, input: Record<string, unknown>, env: Record<string, string>): Out {
  const out = spawnSync("bun", [BIN, cmd], {
    input: JSON.stringify({ transcript_path: "", cwd: "/repo", ...input }),
    env: { PATH: process.env.PATH ?? "", HOME: dir, RECAP_DIR: dir, ...env },
    encoding: "utf8",
  });
  return JSON.parse(out.stdout || "{}") as Out;
}

/** A thread whose record names OLD with a recap on disk: the state in which /clear loads it. */
function readyThread(extra: Record<string, unknown> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "recap-startup-"));
  mkdirSync(join(dir, "panes"), { recursive: true });
  mkdirSync(join(dir, "sessions"), { recursive: true });
  const note = join(dir, "sessions", `${OLD}.md`);
  writeFileSync(note, "# Recap\nfix the status line\n");
  writeFileSync(join(dir, "panes", RECORD), JSON.stringify({
    sessionId: OLD, root: OLD, note, summary: "fix the status line", at: new Date().toISOString(), reason: "manual", ...extra,
  }));
  return dir;
}

function expectNoLoad(dir: string, out: Out, sessionId = NEW): void {
  expect(out.hookSpecificOutput?.additionalContext ?? "").not.toContain("# Recap");
  expect(existsSync(join(dir, "loaded", `${sessionId}.md`))).toBe(false);
}

const recordOf = (dir: string) => JSON.parse(readFileSync(join(dir, "panes", RECORD), "utf8")) as Record<string, unknown>;

describe("SessionStart sources that keep the earlier context load nothing", () => {
  // resume: worktree handoff, switching back to Claude after another provider, a T3 server or app
  // restart and an idle release of the Claude process (all seen as resume of the same session).
  for (const source of ["resume", "compact", "fork"]) {
    test(`${source} in a T3 thread with a ready recap`, () => {
      const dir = readyThread();
      const before = recordOf(dir);
      expectNoLoad(dir, hook(dir, "session-start", { session_id: NEW, source }, T3));
      expect(recordOf(dir)).toEqual(before);
    });
  }

  test("resume of the session the record already names", () => {
    const dir = readyThread();
    expectNoLoad(dir, hook(dir, "session-start", { session_id: OLD, source: "resume" }, T3), OLD);
  });
});

describe("startup outside a T3 thread loads nothing", () => {
  // A new claude in a herdr pane, the herdmates launcher, claude -p, the Agent SDK outside T3.
  const cases: Record<string, Record<string, string>> = {
    "a new claude in a herdr pane": { CLAUDE_CODE_ENTRYPOINT: "cli", HERDR_SESSION: "test", HERDR_PANE_ID: "p_1" },
    "claude -p": { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" },
    "an Agent SDK script": { CLAUDE_CODE_ENTRYPOINT: "sdk-ts" },
    "no entrypoint at all": {},
  };
  for (const [name, env] of Object.entries(cases)) {
    test(name, () => {
      const dir = readyThread();
      expectNoLoad(dir, hook(dir, "session-start", { session_id: NEW, source: "startup" }, env));
    });
  }

  test("T3 entrypoint without a thread id", () => {
    const dir = readyThread();
    expectNoLoad(dir, hook(dir, "session-start", { session_id: NEW, source: "startup" }, { CLAUDE_CODE_ENTRYPOINT: "t3-code" }));
  });
});

describe("startup in a T3 thread that must not load", () => {
  test("the record already names this session (a first session, or a relaunch)", () => {
    const dir = readyThread();
    expectNoLoad(dir, hook(dir, "session-start", { session_id: OLD, source: "startup" }, T3), OLD);
  });

  test("the recap was already loaded by an earlier clear (record taken over, no recap yet)", () => {
    const dir = readyThread({ sessionId: OLD, note: "", loadedFrom: "cccc3333-0000-4000-8000-000000000003" });
    expectNoLoad(dir, hook(dir, "session-start", { session_id: NEW, source: "startup" }, T3));
  });

  test("a subagent (agent_id set)", () => {
    const dir = readyThread();
    expectNoLoad(dir, hook(dir, "session-start", { session_id: NEW, source: "startup", agent_id: "agent-1" }, T3));
  });

  test("a CLI clear followed by startup: the second session does not load the recap again", () => {
    const dir = readyThread();
    const first = hook(dir, "session-start", { session_id: NEW, source: "clear" }, T3);
    expect(first.hookSpecificOutput?.additionalContext).toContain("# Recap");
    const third = "dddd4444-0000-4000-8000-000000000004";
    expectNoLoad(dir, hook(dir, "session-start", { session_id: third, source: "startup" }, T3), third);
  });
});

/**
 * A stub of T3's state database (~/.t3/userdata/statev2.sqlite, T3 0.1.16 schema, only the columns
 * the loader needs): the thread's runs and the message each run was sent for. The run that opened
 * the new session is the last one, status "starting".
 */
type Run = { ordinal: number; status: string; fresh?: boolean; scheduledTaskId?: string };
function t3State(home: string, runs: Run[], base = join(home, ".t3")): void {
  mkdirSync(join(base, "userdata"), { recursive: true });
  const file = join(base, "userdata", "statev2.sqlite");
  rmSync(file, { force: true });
  const db = new Database(file);
  db.run("CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL, provider TEXT NOT NULL, provider_thread_id TEXT, status TEXT NOT NULL, requested_at TEXT NOT NULL, completed_at TEXT, payload_json TEXT NOT NULL, provider_instance_id TEXT)");
  db.run("CREATE TABLE orchestration_v2_projection_messages (message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT, node_id TEXT, role TEXT NOT NULL, streaming INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL, search_text TEXT)");
  const at = new Date().toISOString();
  for (const r of runs) {
    const runId = `run:${r.ordinal}`;
    const messageId = `message:${r.ordinal}`;
    db.run("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, 'claudeAgent', NULL, ?, ?, NULL, ?, 'claudeAgent')",
      [runId, THREAD, r.ordinal, r.status, at, JSON.stringify({ id: runId, threadId: THREAD, ordinal: r.ordinal, userMessageId: messageId, status: r.status, ...(r.fresh ? { freshContext: true } : {}) })]);
    db.run("INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, NULL, 'user', 0, ?, ?, ?, NULL)",
      [messageId, THREAD, runId, at, at, JSON.stringify({ id: messageId, ...(r.scheduledTaskId ? { scheduledTaskId: r.scheduledTaskId } : {}) })]);
  }
  db.close();
}

describe("startup in a T3 thread whose new session already holds the earlier context (double load)", () => {
  // T3 0.1.16 opens these with a new session id (startup) and puts the thread's history inline in
  // the first prompt ("Context handoff (full_thread_summary)" or "Recovered context"). The thread
  // record still names the old session with its recap, so only the run check stops a second copy.
  const cases: Record<string, { ordinal: number; status: string; fresh?: boolean }[]> = {
    "the first switch to Claude after another provider": [
      { ordinal: 1, status: "completed" }, { ordinal: 2, status: "completed", fresh: true }, { ordinal: 3, status: "completed" }, { ordinal: 4, status: "starting" },
    ],
    "a rewind to the start of a thread whose session began after a switch": [
      { ordinal: 1, status: "rolled_back" }, { ordinal: 2, status: "rolled_back" }, { ordinal: 3, status: "starting" },
    ],
    "recovery after Claude Code lost the conversation": [
      { ordinal: 1, status: "completed" }, { ordinal: 2, status: "completed" }, { ordinal: 3, status: "running" },
    ],
  };
  for (const [name, runs] of Object.entries(cases)) {
    test(name, () => {
      const dir = readyThread();
      t3State(dir, runs);
      const before = recordOf(dir);
      expectNoLoad(dir, hook(dir, "session-start", { session_id: NEW, source: "startup" }, T3));
      expect(recordOf(dir)).toEqual(before);
    });
  }
});

describe("startup in a T3 thread that is not the thread's conversation", () => {
  test("a scheduled task's fresh run (a side conversation): loads nothing and keeps the recap for the next /clear", () => {
    const dir = readyThread();
    t3State(dir, [{ ordinal: 1, status: "completed" }, { ordinal: 2, status: "starting", fresh: true, scheduledTaskId: "task-1" }]);
    const before = recordOf(dir);
    expectNoLoad(dir, hook(dir, "session-start", { session_id: NEW, source: "startup" }, T3));
    expect(recordOf(dir)).toEqual(before);
  });

  test("a rewind to the start of a plain thread: the recap holds the work that was rolled back", () => {
    const dir = readyThread();
    t3State(dir, [{ ordinal: 1, status: "rolled_back" }, { ordinal: 2, status: "starting" }]);
    expectNoLoad(dir, hook(dir, "session-start", { session_id: NEW, source: "startup" }, T3));
  });
});

describe("the first prompt of a new T3 session never loads", () => {
  // The loader acts in SessionStart only. Text as seen live on T3 0.1.16.
  const handoff = "Context handoff (full_thread_summary):\nProvider context handoff. Thread: mcp:recap-test-thread. Covered app runs: 1-4.\n...";
  const scheduled = "[T3 Code: scheduled task \"task-1\" sent this prompt, not the user typing in this chat.]\n\nCheck the build.";

  for (const [name, prompt] of [["a T3 context handoff", handoff], ["a scheduled task's prompt", scheduled]] as const) {
    test(name, () => {
      const dir = readyThread();
      const before = recordOf(dir);
      expectNoLoad(dir, hook(dir, "prompt", { session_id: NEW, prompt }, T3));
      expect(recordOf(dir)).toEqual(before);
    });
  }
});

// ---- The load: a fresh-context run in a T3 thread (composer /clear, Start fresh, freshContext send) ----

const THIRD = "cccc3333-0000-4000-8000-000000000003";
type Line = Record<string, unknown> & { event: string };
const ledger = (dir: string): Line[] =>
  existsSync(join(dir, "ledger.jsonl")) ? readFileSync(join(dir, "ledger.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Line) : [];
const last = (dir: string, event: string) => ledger(dir).filter((l) => l.event === event).at(-1);
const startup = (dir: string, session: string, env: Record<string, string> = T3) => hook(dir, "session-start", { session_id: session, source: "startup" }, env);
const FRESH: Run[] = [{ ordinal: 1, status: "completed" }, { ordinal: 2, status: "running", fresh: true }];

describe("startup in a T3 thread from a fresh-context run loads the recap once", () => {
  test("loads the recap, takes over the record, and logs the load with the run id", () => {
    const dir = readyThread();
    t3State(dir, FRESH);
    const out = startup(dir, NEW);
    expect(out.hookSpecificOutput?.additionalContext).toContain("# Recap\nfix the status line");
    expect(out.systemMessage).toMatch(/^Loaded recap from /);
    expect(existsSync(join(dir, "loaded", `${NEW}.md`))).toBe(true);
    expect(recordOf(dir)).toMatchObject({ sessionId: NEW, note: "", loadedFrom: OLD });
    expect(last(dir, "load")).toMatchObject({ session: NEW, from: OLD, source: "startup", run: "run:2", split: false });
    // A trigger the old session armed before the fresh start now stands down: a later session holds the record.
    expect(heldByLaterSession(recordOf(dir) as unknown as PaneState, OLD, OLD)).toBe(true);
  });

  test("a run still starting loads too", () => {
    const dir = readyThread();
    t3State(dir, [{ ordinal: 1, status: "completed" }, { ordinal: 2, status: "starting", fresh: true }]);
    expect(startup(dir, NEW).hookSpecificOutput?.additionalContext).toContain("# Recap");
  });

  test("a second fresh start with no Stop between (another run) loads the same recap again by retry", () => {
    const dir = readyThread();
    t3State(dir, FRESH);
    startup(dir, NEW);
    t3State(dir, [...FRESH.slice(0, 1), { ordinal: 2, status: "interrupted", fresh: true }, { ordinal: 3, status: "running", fresh: true }]);
    const out = startup(dir, THIRD);
    expect(out.hookSpecificOutput?.additionalContext).toContain("# Recap\nfix the status line");
    expect(recordOf(dir)).toMatchObject({ sessionId: THIRD, loadedFrom: OLD });
    expect(last(dir, "load")).toMatchObject({ session: THIRD, from: OLD, via: "retry", source: "startup", run: "run:3" });
    expect(ledger(dir).filter((l) => l.event === "load")).toHaveLength(2);
  });

  test("a start-up retry of the same run loads again when the first attempt never reached a Stop", () => {
    const dir = readyThread();
    t3State(dir, FRESH);
    startup(dir, NEW);
    const out = startup(dir, THIRD);
    expect(out.hookSpecificOutput?.additionalContext).toContain("# Recap\nfix the status line");
    expect(recordOf(dir)).toMatchObject({ sessionId: THIRD, loadedFrom: OLD });
    expect(last(dir, "load")).toMatchObject({ session: THIRD, from: OLD, via: "retry", run: "run:2" });
  });

  test("a fresh start after the loaded session reached a Stop loads that session's newer recap", () => {
    const dir = readyThread();
    t3State(dir, FRESH);
    startup(dir, NEW);
    const note = join(dir, "sessions", `${NEW}.md`);
    writeFileSync(note, "# Recap\nnewer work in NEW\n");
    writeFileSync(join(dir, "sessions", `${NEW}.json`), JSON.stringify({ sessionId: NEW, root: OLD, lastCallAt: new Date().toISOString(), seq: 1 }));
    writeFileSync(join(dir, "panes", RECORD), JSON.stringify({ sessionId: NEW, root: OLD, note, summary: "newer work", at: new Date().toISOString(), reason: "manual" }));
    t3State(dir, [...FRESH.slice(0, 1), { ordinal: 2, status: "completed", fresh: true }, { ordinal: 3, status: "running", fresh: true }]);
    const ctx = startup(dir, THIRD).hookSpecificOutput?.additionalContext ?? "";
    expect(ctx).toContain("newer work in NEW");
    expect(ctx).not.toContain("fix the status line");
    expect(last(dir, "load")).toMatchObject({ session: THIRD, from: NEW, via: "record" });
  });

  test("already loaded once remains when the loaded session made a model call but the record has no recap for it", () => {
    const dir = readyThread();
    t3State(dir, FRESH);
    startup(dir, NEW);
    const state = JSON.parse(readFileSync(join(dir, "sessions", `${NEW}.json`), "utf8"));
    writeFileSync(join(dir, "sessions", `${NEW}.json`), JSON.stringify({ ...state, lastCallAt: new Date().toISOString(), seq: 1 }));
    expectNoLoad(dir, startup(dir, THIRD), THIRD);
    expect(last(dir, "no load")).toMatchObject({ session: THIRD, why: "already loaded once" });
  });

  test("a recap over the budget goes through the same split as a clear", () => {
    const dir = readyThread();
    const big = `# Recap of the previous context\n\nWorking directory: /repo.\n\n## Your last 10 messages to the user, oldest first\n\n${
      Array.from({ length: 10 }, (_, i) => `[2026-12-16 10:${String(10 + i).padStart(2, "0")}Z] reply ${i}: ${"x".repeat(2500)}`).join("\n\n---\n\n")}\n`;
    writeFileSync(join(dir, "sessions", `${OLD}.md`), big);
    t3State(dir, FRESH);
    const ctx = startup(dir, NEW).hookSpecificOutput?.additionalContext ?? "";
    expect(ctx.length).toBeLessThanOrEqual(9500);
    expect(ctx).toContain("reply 9: ");
    expect(ctx).toContain(`Older detail is in \`${join(dir, "loaded", `${NEW}.md`)}\``);
    expect(last(dir, "load")).toMatchObject({ split: true, source: "startup" });
  });

  test("T3CODE_HOME, when set, is where the state DB is read", () => {
    const dir = readyThread();
    const base = join(dir, "t3home");
    t3State(dir, FRESH, base);
    expect(startup(dir, NEW, { ...T3, T3CODE_HOME: base }).hookSpecificOutput?.additionalContext).toContain("# Recap");
    const other = readyThread();
    t3State(other, FRESH); // in ~/.t3, but T3CODE_HOME points elsewhere
    expectNoLoad(other, startup(other, NEW, { ...T3, T3CODE_HOME: join(other, "missing") }));
    expect(last(other, "no load")).toMatchObject({ why: "t3 state unreadable" });
  });

  test("the state DB is opened read-only: its file and folder are unchanged", () => {
    const dir = readyThread();
    t3State(dir, FRESH);
    const folder = join(dir, ".t3", "userdata");
    const before = { files: readdirSync(folder).sort(), bytes: readFileSync(join(folder, "statev2.sqlite")), mtime: statSync(join(folder, "statev2.sqlite")).mtimeMs };
    startup(dir, NEW);
    expect(readdirSync(folder).sort()).toEqual(before.files);
    expect(readFileSync(join(folder, "statev2.sqlite")).equals(before.bytes)).toBe(true);
    expect(statSync(join(folder, "statev2.sqlite")).mtimeMs).toBe(before.mtime);
  });
});

describe("startup in a T3 thread fails closed, with the reason in the ledger", () => {
  const cases: [string, (dir: string) => void, string][] = [
    ["no state DB", () => {}, "t3 state unreadable"],
    ["a changed schema", (dir) => {
      mkdirSync(join(dir, ".t3", "userdata"), { recursive: true });
      const db = new Database(join(dir, ".t3", "userdata", "statev2.sqlite"));
      db.run("CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, thread_id TEXT, state TEXT)");
      db.close();
    }, "t3 state unreadable"],
    ["no starting or running run", (dir) => t3State(dir, [{ ordinal: 1, status: "completed", fresh: true }]), "no run in progress"],
    ["a run that is not a fresh start", (dir) => t3State(dir, [{ ordinal: 1, status: "completed" }, { ordinal: 2, status: "running" }]), "not a fresh start"],
    ["a scheduled task's fresh run", (dir) => t3State(dir, [{ ordinal: 1, status: "completed" }, { ordinal: 2, status: "running", fresh: true, scheduledTaskId: "task-1" }]), "scheduled task"],
  ];
  for (const [name, prepare, why] of cases) {
    test(name, () => {
      const dir = readyThread();
      prepare(dir);
      const before = recordOf(dir);
      expectNoLoad(dir, startup(dir, NEW));
      expect(recordOf(dir)).toEqual(before);
      expect(last(dir, "no load")).toMatchObject({ session: NEW, why, source: "startup" });
    });
  }

  test("the T3 entrypoint is required, not only the thread id", () => {
    const dir = readyThread();
    t3State(dir, FRESH);
    expectNoLoad(dir, startup(dir, NEW, { T3CODE_THREAD_ID: THREAD, CLAUDE_CODE_ENTRYPOINT: "cli" }));
  });

  test("a brand-new thread (no record) loads nothing and logs nothing", () => {
    const dir = mkdtempSync(join(tmpdir(), "recap-startup-"));
    t3State(dir, [{ ordinal: 1, status: "running" }]);
    expect(startup(dir, NEW)).toEqual({});
    expect(ledger(dir)).toEqual([]);
  });
});
