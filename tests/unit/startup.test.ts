import "../setup.ts"; // first: isolates the test from live data and real CLIs, from any directory
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";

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
function t3State(home: string, runs: { ordinal: number; status: string; fresh?: boolean; scheduledTaskId?: string }[]): void {
  mkdirSync(join(home, ".t3", "userdata"), { recursive: true });
  const db = new Database(join(home, ".t3", "userdata", "statev2.sqlite"));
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
