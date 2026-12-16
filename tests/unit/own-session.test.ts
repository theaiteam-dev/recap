import "../setup.ts"; // first: isolates the test from live data and real CLIs, from any directory
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { t3Session } from "../../src/t3state.ts";
import { t3State, type Run } from "../fixtures/t3-state.ts";

// A `claude -p` run from a T3 agent's shell inherits the agent's CLAUDE_CODE_ENTRYPOINT=t3-code and
// T3CODE_THREAD_ID, so recap's hooks took it for the thread's own session. Measured live on T3 0.1.16
// (PR body): in a fresh-context turn the child loaded the thread's recap a second time and took over
// the thread record; when it outlived the parent's turn, the parent's Stop was kept out as a late
// Stop and the next fresh start loaded the child's recap instead of the thread's work.
// T3 starts each Claude session of a thread with a session id it chose (the SDK's sessionId option)
// and stores it as the provider thread's nativeThreadRef.nativeId. A session no row names is not one
// T3 started for the thread: it loads nothing, writes no record and arms no trigger.

const BIN = join(import.meta.dir, "../../bin/recap.ts");
const THREAD = "mcp:recap-own-session-thread";
const RECORD = "t3--mcp_recap-own-session-thread.json";
const OLD = "aaaa1111-0000-4000-8000-000000000001";
const PARENT = "bbbb2222-0000-4000-8000-000000000002";
const NEXT = "cccc3333-0000-4000-8000-000000000003";
const CHILD = "eeee5555-0000-4000-8000-000000000005";
const T3 = { CLAUDE_CODE_ENTRYPOINT: "t3-code", T3CODE_THREAD_ID: THREAD };
const FRESH: Run[] = [{ ordinal: 1, status: "completed" }, { ordinal: 2, status: "running", fresh: true }];

type Out = { systemMessage?: string; hookSpecificOutput?: { additionalContext?: string } };
type Line = Record<string, unknown> & { event: string };

function hook(dir: string, cmd: string, input: Record<string, unknown>, env: Record<string, string> = {}): Out {
  const out = spawnSync("bun", [BIN, cmd], {
    input: JSON.stringify({ transcript_path: "", cwd: dir, ...input }),
    env: { PATH: process.env.PATH ?? "", HOME: dir, RECAP_DIR: dir, ...T3, ...env },
    encoding: "utf8",
  });
  return JSON.parse(out.stdout || "{}") as Out;
}

/** A thread whose record names OLD with its recap on disk, as OLD's last Stop left it. */
function thread(): string {
  const dir = mkdtempSync(join(tmpdir(), "recap-own-"));
  mkdirSync(join(dir, "panes"), { recursive: true });
  mkdirSync(join(dir, "sessions"), { recursive: true });
  const note = join(dir, "sessions", `${OLD}.md`);
  writeFileSync(note, "# Recap\nThe code word is MAPLE-7.\n");
  writeFileSync(join(dir, "panes", RECORD), JSON.stringify({ sessionId: OLD, root: OLD, note, summary: "the code word", at: new Date().toISOString(), reason: "manual" }));
  return dir;
}

/** A transcript of one finished turn: the prompt T3 sent and the reply, `context` tokens in. */
function transcript(dir: string, session: string, prompt: string, reply: string, context = 50_000): string {
  const path = join(dir, `${session}.jsonl`);
  const asked = new Date(Date.now() - 2000).toISOString();
  const said = new Date(Date.now() - 1000).toISOString();
  writeFileSync(path, [
    { type: "user", timestamp: asked, entrypoint: "t3-code", promptSource: "sdk", cwd: dir, sessionId: session, message: { role: "user", content: prompt } },
    { type: "assistant", timestamp: said, entrypoint: "t3-code", sessionId: session,
      message: { id: `msg_${session}`, role: "assistant", content: [{ type: "text", text: reply }], usage: { input_tokens: context, cache_creation: { ephemeral_1h_input_tokens: 1 } } } },
  ].map((e) => JSON.stringify(e)).join("\n"));
  return path;
}

const startup = (dir: string, session: string) => hook(dir, "session-start", { session_id: session, source: "startup" });
const clear = (dir: string, session: string) => hook(dir, "session-start", { session_id: session, source: "clear" });
const stop = (dir: string, session: string, prompt: string, reply: string, env: Record<string, string> = {}, context?: number) =>
  hook(dir, "stop", { session_id: session, transcript_path: transcript(dir, session, prompt, reply, context) }, env);
const ledger = (dir: string): Line[] =>
  existsSync(join(dir, "ledger.jsonl")) ? readFileSync(join(dir, "ledger.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Line) : [];
const about = (dir: string, session: string) => ledger(dir).filter((l) => l.session === session);
const recordOf = (dir: string) => JSON.parse(readFileSync(join(dir, "panes", RECORD), "utf8")) as Record<string, unknown>;

describe("t3Session: whether T3 started a session for the thread", () => {
  const db = (sessions: string[] | null) => {
    const home = mkdtempSync(join(tmpdir(), "recap-own-db-"));
    t3State(home, THREAD, FRESH, sessions);
    return join(home, ".t3", "userdata", "statev2.sqlite");
  };

  test("a session a provider thread of the thread names is its own", () => {
    expect(t3Session(THREAD, PARENT, db([OLD, PARENT]))).toEqual({ own: true });
    expect(t3Session(THREAD, OLD, db([OLD, PARENT]))).toEqual({ own: true });
  });

  test("a session no provider thread names is not", () => {
    expect(t3Session(THREAD, CHILD, db([OLD, PARENT]))).toEqual({ own: false, why: "not the thread's own session" });
  });

  test("a session another thread's provider thread names is not this thread's", () => {
    const home = mkdtempSync(join(tmpdir(), "recap-own-db-"));
    t3State(home, "mcp:another-thread", FRESH, [CHILD]);
    expect(t3Session(THREAD, CHILD, join(home, ".t3", "userdata", "statev2.sqlite"))).toEqual({ own: false, why: "not the thread's own session" });
  });

  test("no state DB, or one without provider threads, fails closed", () => {
    expect(t3Session(THREAD, PARENT, join(tmpdir(), "no-such-dir", "statev2.sqlite"))).toEqual({ own: false, why: "t3 state unreadable" });
    expect(t3Session(THREAD, PARENT, db(null))).toEqual({ own: false, why: "t3 state unreadable" });
  });

  test("an empty session or thread id is never own", () => {
    expect(t3Session(THREAD, "", db([OLD, PARENT])).own).toBe(false);
    expect(t3Session("", PARENT, db([OLD, PARENT])).own).toBe(false);
  });
});

describe("a session T3 did not start, in a T3 thread", () => {
  test("SessionStart startup during a fresh-context run loads nothing and leaves the record", () => {
    const dir = thread();
    t3State(dir, THREAD, FRESH, [OLD, PARENT]);
    expect(startup(dir, PARENT).hookSpecificOutput?.additionalContext).toContain("MAPLE-7");
    const held = recordOf(dir);
    const out = startup(dir, CHILD);
    expect(out.hookSpecificOutput?.additionalContext ?? "").not.toContain("MAPLE-7");
    expect(existsSync(join(dir, "loaded", `${CHILD}.md`))).toBe(false);
    expect(recordOf(dir)).toEqual(held);
    expect(about(dir, CHILD)).toEqual([expect.objectContaining({ event: "no load", why: "not the thread's own session", source: "startup" })]);
  });

  test("SessionStart clear from a session T3 did not start loads nothing and leaves the record", () => {
    const dir = thread();
    t3State(dir, THREAD, [{ ordinal: 1, status: "running" }], [PARENT]); // OLD is not one of the thread's sessions
    const before = recordOf(dir);
    const out = clear(dir, NEXT);
    expect(out.hookSpecificOutput?.additionalContext ?? "").not.toContain("MAPLE-7");
    expect(recordOf(dir)).toEqual(before);
    expect(about(dir, NEXT)).toEqual([expect.objectContaining({ event: "no load", from: OLD, why: "not the thread's own session" })]);
  });

  test("Stop writes no recap and no record, and arms no trigger, at any size", () => {
    const dir = thread();
    t3State(dir, THREAD, [{ ordinal: 1, status: "running" }], [OLD]);
    const before = recordOf(dir);
    stop(dir, CHILD, "say ok", "ok", { RECAP_SIZE: "1000", RECAP_T3_SIZE_DELAY_MIN: "0.02" }, 250_000);
    expect(recordOf(dir)).toEqual(before);
    expect(existsSync(join(dir, "sessions", `${CHILD}.md`))).toBe(false);
    expect(existsSync(join(dir, "sessions", `${CHILD}.json`))).toBe(false);
    expect(about(dir, CHILD)).toEqual([expect.objectContaining({ event: "skip", why: "not the thread's own session", thread: THREAD })]);
  });

  test("with the state DB unreadable, Stop fails closed too", () => {
    const dir = thread();
    const before = recordOf(dir);
    stop(dir, PARENT, "go on", "done");
    expect(recordOf(dir)).toEqual(before);
    expect(about(dir, PARENT)).toEqual([expect.objectContaining({ event: "skip", why: "t3 state unreadable" })]);
  });
});

describe("the thread's own sessions are unchanged", () => {
  test("a composer /clear loads: T3 lists the new session only after SessionStart, so the cleared one is checked", () => {
    const dir = thread();
    t3State(dir, THREAD, [{ ordinal: 1, status: "running" }], [OLD]);
    expect(clear(dir, NEXT).hookSpecificOutput?.additionalContext).toContain("MAPLE-7");
    expect(recordOf(dir)).toMatchObject({ sessionId: NEXT, loadedFrom: OLD });
  });

  test("Stop of the thread's own session writes its recap and the record", () => {
    const dir = thread();
    t3State(dir, THREAD, [{ ordinal: 1, status: "running" }], [OLD, PARENT]);
    stop(dir, PARENT, "The code word is BIRCH-2.", "ok");
    expect(recordOf(dir)).toMatchObject({ sessionId: PARENT, reason: "manual" });
    expect(readFileSync(join(dir, "sessions", `${PARENT}.md`), "utf8")).toContain("BIRCH-2");
  });

  test("a herdr pane does not read the T3 state", () => {
    const dir = mkdtempSync(join(tmpdir(), "recap-own-herdr-"));
    stop(dir, CHILD, "say ok", "ok", { CLAUDE_CODE_ENTRYPOINT: "cli", T3CODE_THREAD_ID: "", HERDR_SESSION: "s", HERDR_PANE_ID: "p_1" });
    expect(about(dir, CHILD)).toEqual([expect.objectContaining({ event: "stop", pane: "p_1" })]);
  });
});

describe("a claude -p child that outlives the parent's fresh-context turn (measured live)", () => {
  // Live order: parent SessionStart (loads), child SessionStart, parent Stop, child Stop, next fresh start.
  test("the parent keeps the record and the next fresh start loads the parent's recap", () => {
    const dir = thread();
    t3State(dir, THREAD, FRESH, [OLD, PARENT]);
    expect(startup(dir, PARENT).hookSpecificOutput?.additionalContext).toContain("MAPLE-7");
    startup(dir, CHILD);
    stop(dir, PARENT, "What is the code word?", "MAPLE-7");
    stop(dir, CHILD, "Write a 400-word story about a lighthouse.", "The Keeper's Last Winter");
    expect(recordOf(dir)).toMatchObject({ sessionId: PARENT, root: OLD });
    expect(ledger(dir).some((l) => l.event === "keep record")).toBe(false);

    t3State(dir, THREAD, [...FRESH.slice(0, 1), { ordinal: 2, status: "completed", fresh: true }, { ordinal: 3, status: "running", fresh: true }], [OLD, PARENT, NEXT]);
    const ctx = startup(dir, NEXT).hookSpecificOutput?.additionalContext ?? "";
    expect(ctx).toContain("MAPLE-7");
    expect(ctx).not.toContain("lighthouse");
    expect(about(dir, NEXT)).toEqual([expect.objectContaining({ event: "load", from: PARENT })]);
  });
});
