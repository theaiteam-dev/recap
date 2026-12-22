import "../setup.ts"; // first: isolates the test from live data and real CLIs, from any directory
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { derivedFromClear } from "../../src/previous.ts";
import { eligible, fire, pendingTrigger, sessionStart, splitPs, stop, triggerDelay } from "../../src/run.ts";
import {
  DIR, loadedNote, paneKey, readLoaded, readPane, readSession, sessionNote, thisPane, thisThread, threadKey, write, writePane, writeSession,
  type SessionState,
} from "../../src/state.ts";
import { parseThreadShow, workerReason } from "../../src/t3.ts";
import { parseTranscript } from "../../src/transcript.ts";
import { t3State } from "../fixtures/t3-state.ts";

const FIXTURES = join(import.meta.dir, "..", "fixtures");
const IDLE = readFileSync(join(FIXTURES, "t3-thread-show-idle.json"), "utf8");
const BUSY = readFileSync(join(FIXTURES, "t3-thread-show-busy.json"), "utf8");
const THREAD = "mcp:recap-unit-thread";
const TOOLS_NOTE = "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]";

const tmp = () => mkdtempSync(join(tmpdir(), "recap-t3-"));
const lines = (entries: unknown[]) => entries.map((e) => JSON.stringify(e)).join("\n");
const t3User = (text: string, ts = "2026-12-16T08:00:00.000Z") =>
  ({ type: "user", timestamp: ts, entrypoint: "t3-code", promptSource: "sdk", turnOrigin: "sdk", cwd: "/repo", message: { role: "user", content: text } });
const reply = (text: string, ts = "2026-12-16T08:00:05.000Z") =>
  ({ type: "assistant", timestamp: ts, entrypoint: "t3-code", message: { id: `msg_${ts}`, role: "assistant", content: [{ type: "text", text }], usage: { input_tokens: 10, cache_read_input_tokens: 150_000 } } });
function transcript(entries: unknown[]): string {
  const path = join(tmp(), "t.jsonl");
  writeFileSync(path, lines(entries));
  return path;
}

// ---------- eligible ----------

test("eligible accepts a T3 Code session by env and by transcript, and counts its sdk prompts as typed", () => {
  const s = parseTranscript(transcript([t3User(`${TOOLS_NOTE}\n\nfix the build`), reply("done")]));
  expect(s.entrypoint).toBe("t3-code");
  expect(s.hasTypedPrompt).toBe(true);
  expect(eligible(s, { CLAUDE_CODE_ENTRYPOINT: "t3-code" })).toBeNull();
  expect(eligible(s, {})).toBeNull();
});

test("eligible still accepts cli and still skips headless and other entrypoints", () => {
  const cli = parseTranscript(transcript([{ ...t3User("go"), entrypoint: "cli", promptSource: "typed" }]));
  expect(eligible(cli, { CLAUDE_CODE_ENTRYPOINT: "cli" })).toBeNull();
  expect(eligible(cli, { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" })).toBe("not an interactive session");
  const headless = parseTranscript(transcript([{ ...t3User("go"), entrypoint: "sdk-cli" }]));
  expect(eligible(headless, {})).toBe("not an interactive session");
  // An sdk prompt outside T3 is not a typed prompt.
  const sdkOnly = parseTranscript(transcript([{ ...t3User("go"), entrypoint: "cli" }]));
  expect(eligible(sdkOnly, {})).toBe("no typed prompt");
});

// ---------- typed-message filter ----------

test("T3's tools note is stripped and the message kept; notes naming another sender are shortened", () => {
  const s = parseTranscript(transcript([
    t3User(`${TOOLS_NOTE}\n\nfix the build`),
    t3User("[T3 Code: the agent in T3 thread \"mcp:launch:abc\" sent this message, not the user.]\n\nreview PR 4"),
    t3User("[T3 Code: scheduled task \"task-1\" sent this prompt, not the user typing in this chat.]\n\nnightly check"),
    t3User("typed in the T3 composer"),
    t3User(TOOLS_NOTE),
  ]));
  expect(s.typed.map((t) => t.text)).toEqual([
    "fix the build",
    "[from T3 thread \"mcp:launch:abc\"] review PR 4",
    "[from a T3 scheduled task] nightly check",
    "typed in the T3 composer",
  ]);
});

// ---------- derived-from ----------

const derived = (sessions: unknown[]) => ({ type: "derived-from", v: 1, sessionId: "new", sessions });

test("derivedFromClear finds the session a clear came from", () => {
  const text = lines([{ type: "mode", mode: "normal" }, { type: "session-owner" }, derived([{ type: "claude_code_session", id: "old-1", via: "clear" }])]);
  expect(derivedFromClear(text)).toBe("old-1");
});

test("derivedFromClear is null with no entry, or with an entry from resume, compact or a subprocess", () => {
  expect(derivedFromClear(lines([{ type: "mode" }, { type: "user", message: { content: "derived-from" } }]))).toBeNull();
  for (const via of ["resume", "compact", "subprocess"]) {
    expect(derivedFromClear(lines([derived([{ type: "claude_code_session", id: "old", via }])]))).toBeNull();
  }
  expect(derivedFromClear("")).toBeNull();
  expect(derivedFromClear("{not json\n")).toBeNull();
});

// ---------- timer key ----------

test("the timer key is the T3 thread when there is one, else the herdr pane", () => {
  expect(paneKey({ HERDR_PANE_ID: "w1-2", HERDR_SESSION: "main" })).toBe("main--w1-2");
  expect(paneKey({ T3CODE_THREAD_ID: "mcp:launch:5766f73f" })).toBe("t3--mcp_launch_5766f73f");
  expect(paneKey({ T3CODE_THREAD_ID: THREAD })).toBe(threadKey(THREAD));
  expect(paneKey({})).toBe("");
});

test("T3 started inside herdr keys on the thread, so its threads do not share the pane's record", () => {
  const env = { HERDR_PANE_ID: "w1-2", HERDR_SESSION: "main", T3CODE_THREAD_ID: THREAD, CLAUDE_CODE_ENTRYPOINT: "t3-code" };
  expect(paneKey(env)).toBe(threadKey(THREAD));
  expect(paneKey({ ...env, CLAUDE_CODE_ENTRYPOINT: undefined })).toBe(threadKey(THREAD));
  expect(paneKey({ ...env, T3CODE_THREAD_ID: "mcp:other" })).toBe(threadKey("mcp:other"));
  // The trigger's target follows: the thread, not the pane.
  expect(thisThread(env)).toBe(THREAD);
  expect(thisPane(env)).toBe("");
  // A T3 session without a thread id has no key at all rather than the shared pane key.
  expect(paneKey({ HERDR_PANE_ID: "w1-2", CLAUDE_CODE_ENTRYPOINT: "t3-code" })).toBe("");
  expect(thisPane({ HERDR_PANE_ID: "w1-2", CLAUDE_CODE_ENTRYPOINT: "cli" })).toBe("w1-2");
});

// ---------- trigger delay ----------

test("RECAP_IDLE_DELAY_S replaces the idle delay only", () => {
  const herdr = { thread: false, idleDelayS: 30, t3SizeDelayMin: 10 };
  expect(triggerDelay({ reason: "idle", delaySeconds: 3300 }, herdr)).toBe(30);
  expect(triggerDelay({ reason: "size", delaySeconds: 5 }, herdr)).toBe(5);
  expect(triggerDelay({ reason: "idle", delaySeconds: 3300 }, { ...herdr, idleDelayS: 0 })).toBe(3300);
});

test("a T3 thread's size trigger waits RECAP_T3_SIZE_DELAY_MIN; its idle trigger and herdr's size trigger do not", () => {
  const t3 = { thread: true, idleDelayS: 0, t3SizeDelayMin: 10 };
  expect(triggerDelay({ reason: "size", delaySeconds: 5 }, t3)).toBe(600);
  expect(triggerDelay({ reason: "size", delaySeconds: 5 }, { ...t3, t3SizeDelayMin: 2 })).toBe(120);
  expect(triggerDelay({ reason: "idle", delaySeconds: 3300 }, t3)).toBe(3300);
  expect(triggerDelay({ reason: "size", delaySeconds: 5 }, { ...t3, thread: false })).toBe(5);
});

// ---------- pending trigger ----------

test("pendingTrigger matches only this session's trigger while it sleeps", () => {
  const wrapper = (id: string) => ["sh", "-c", `sleep 600; exec bun "/x/bin/recap.ts" fire "${id}" 3 size`];
  expect(pendingTrigger(wrapper("s-1"), "s-1")).toBe(true);
  expect(pendingTrigger(["/bin/sh", ...wrapper("s-1").slice(1)], "s-1")).toBe(true);
  expect(pendingTrigger(wrapper("s-12"), "s-1")).toBe(false);
  expect(pendingTrigger(wrapper("s-1"), "s-2")).toBe(false);
  // Once it execs into the fire command it is doing its work and is left alone.
  expect(pendingTrigger(["bun", "/x/bin/recap.ts", "fire", "s-1", "3", "size"], "s-1")).toBe(false);
  // A reused pid running something else.
  expect(pendingTrigger(["sh", "-c", "sleep 600"], "s-1")).toBe(false);
  expect(pendingTrigger(["vim", "fire", "s-1"], "s-1")).toBe(false);
  expect(pendingTrigger([], "s-1")).toBe(false);
});

test("splitPs gives pendingTrigger the wrapper's argv from a ps line", () => {
  const script = `sleep 600; exec bun "/x/bin/recap.ts" fire "s-1" 3 size`;
  expect(splitPs(`sh -c ${script}\n`)).toEqual(["sh", "-c", script]);
  expect(pendingTrigger(splitPs(`sh -c ${script}\n`), "s-1")).toBe(true);
  expect(pendingTrigger(splitPs(`sh -c ${script}\n`), "s-2")).toBe(false);
  expect(pendingTrigger(splitPs("bun /x/bin/recap.ts fire s-1 3 size\n"), "s-1")).toBe(false);
  expect(splitPs("")).toEqual([]);
});

// ---------- thread status ----------

test("thread status from a captured idle thread", () => {
  // The captured thread was launched through T3's MCP tools, so an agent created it.
  expect(parseThreadShow(IDLE)).toEqual({ status: "completed", idle: true, archived: false, snoozed: false, runCount: 1, worker: "thread created by an agent" });
});

test("worker threads: subagent, delegated, created by an agent; a person's thread or fork is not one", () => {
  expect(workerReason({ createdBy: "agent", relationshipToParent: "subagent", parentThreadId: "mcp:p" })).toBe("subagent thread");
  expect(workerReason({ createdBy: "user", delegatedFrom: { environmentId: "e", threadId: "t", title: "x" } })).toBe("delegated thread");
  expect(workerReason({ createdBy: "agent", relationshipToParent: null })).toBe("thread created by an agent");
  expect(workerReason({ createdBy: "user", relationshipToParent: null, parentThreadId: null })).toBeNull();
  expect(workerReason({ createdBy: "user", relationshipToParent: "fork", parentThreadId: "mcp:p" })).toBeNull();
  expect(workerReason({})).toBeNull();
});

test("thread status from a captured thread with a run in progress", () => {
  expect(parseThreadShow(BUSY)).toMatchObject({ status: "running", idle: false, runCount: 2 });
});

test("thread status: waiting on a question, background tasks, archived and snoozed", () => {
  const edit = (patch: Record<string, unknown>) => {
    const d = JSON.parse(IDLE) as { thread: Record<string, unknown> };
    return JSON.stringify({ ...d, thread: { ...d.thread, ...patch } });
  };
  expect(parseThreadShow(edit({ pendingRequestCount: 1 }))?.idle).toBe(false);
  expect(parseThreadShow(edit({ pendingBackgroundTasks: [{ id: "x" }] }))?.idle).toBe(false);
  expect(parseThreadShow(edit({ blockedOnThreadWait: true }))?.idle).toBe(false);
  expect(parseThreadShow(edit({ status: "idle" }))?.idle).toBe(true);
  expect(parseThreadShow(edit({ archived: true }))?.archived).toBe(true);
  expect(parseThreadShow(edit({ snoozed: true }))?.snoozed).toBe(true);
  expect(parseThreadShow("not json")).toBeNull();
  expect(parseThreadShow("{}")).toBeNull();
});

// ---------- the trigger in a T3 thread ----------

let stubLog = "";
const saved: Record<string, string | undefined> = {};
/** The Claude sessions T3 started for THREAD, in the stub state DB at T3CODE_HOME (see own-session.test.ts). */
let owned: string[] = [];
function own(...ids: string[]): void {
  owned = [...owned, ...ids];
  t3State(process.env.T3CODE_HOME!, THREAD, [], owned, process.env.T3CODE_HOME!);
}
beforeEach(() => {
  stubLog = join(tmp(), "calls.log");
  for (const k of ["T3CODE_HOME", "T3CODE_THREAD_ID", "RECAP_AUTOCLEAR", "RECAP_STOP_T3_TIMEOUT_MS", "T3_STUB_LOG", "T3_STUB_SHOW", "T3_STUB_NEW_SESSION", "T3_STUB_NEW_TRANSCRIPT", "T3_STUB_SLEEP_MS", "HERDR_PANE_ID", "HERDR_SESSION", "CLAUDE_CODE_ENTRYPOINT"]) saved[k] = process.env[k];
  process.env.T3_STUB_LOG = stubLog;
  process.env.T3CODE_THREAD_ID = THREAD;
  delete process.env.RECAP_AUTOCLEAR;
  delete process.env.HERDR_PANE_ID;
  delete process.env.HERDR_SESSION;
  delete process.env.T3_STUB_SLEEP_MS;
  process.env.CLAUDE_CODE_ENTRYPOINT = "t3-code";
  process.env.T3CODE_HOME = tmp();
  owned = [];
  own();
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

const calls = (): string[][] => (existsSync(stubLog) ? readFileSync(stubLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]) : []);
function show(patch: Record<string, unknown> = {}): void {
  const d = JSON.parse(IDLE) as { thread: Record<string, unknown> };
  const path = join(tmp(), "show.json");
  // A thread a person created, unless the patch says otherwise.
  writeFileSync(path, JSON.stringify({ ...d, thread: { ...d.thread, threadId: THREAD, createdBy: "user", creationSource: "web", ...patch } }));
  process.env.T3_STUB_SHOW = path;
}
function lastFire(session: string): Record<string, unknown> {
  const entries = readFileSync(join(DIR, "ledger.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  return entries.filter((e) => e.event === "fire" && e.session === session).pop() ?? {};
}

let n = 0;
/** A T3 session whose Stop hook ran: transcript, state and thread record on disk. */
function t3Session(extra: Partial<SessionState> = {}): SessionState {
  const id = `t3-unit-${process.pid}-${n++}`;
  own(id);
  const path = transcript([t3User("work on the parser"), reply("parser done")]);
  const state: SessionState = {
    sessionId: id, root: id, transcript: path, cwd: tmp(), pane: "", thread: THREAD, context: 150_000,
    lastCallAt: "2026-12-16T08:00:05.000Z", ttlMinutes: 60, summary: "work on the parser",
    updatedAt: new Date(Date.now() + 1000).toISOString(), seq: 1, t3Runs: 1, ...extra,
  };
  writeSession(state);
  write(sessionNote(id), "# Recap\nparser done");
  writePane(threadKey(THREAD), { sessionId: id, root: id, note: sessionNote(id), summary: state.summary, at: state.updatedAt, reason: "manual" });
  return state;
}

test("notify-only mode makes no t3 call at all and logs the outcome", async () => {
  show();
  for (const flag of [undefined, "0", "true"]) {
    if (flag === undefined) delete process.env.RECAP_AUTOCLEAR; else process.env.RECAP_AUTOCLEAR = flag;
    const s = t3Session();
    await fire(s.sessionId, 1, "idle");
    expect(lastFire(s.sessionId).outcome).toBe("notify only");
  }
  expect(calls()).toEqual([]);
});

test("auto-clear sends /clear through the t3 CLI when the thread is idle and unchanged", async () => {
  process.env.RECAP_AUTOCLEAR = "1";
  show();
  const s = t3Session();
  const fresh = `fresh-${s.sessionId}`;
  process.env.T3_STUB_NEW_SESSION = fresh;
  await fire(s.sessionId, 1, "idle");
  expect(calls()).toEqual([["thread", "show", THREAD, "--json", "--messages", "0"], ["thread", "send", THREAD, "/clear"]]);
  // The real loader ran in the new session and wrote itself into the thread record, naming the cleared session.
  expect(readPane(threadKey(THREAD))).toMatchObject({ sessionId: fresh, note: "", loadedFrom: s.sessionId });
  expect(readLoaded(fresh)).toMatchObject({ from: s.sessionId, reason: "idle" });
  expect(lastFire(s.sessionId).outcome).toBe("cleared");
});

test("auto-clear sends nothing to a busy, archived, snoozed or re-run thread", async () => {
  process.env.RECAP_AUTOCLEAR = "1";
  const cases: [Record<string, unknown>, string][] = [
    [{ status: "running", activeRunId: "run:x" }, "thread running"],
    [{ archived: true }, "thread archived"],
    [{ snoozed: true }, "thread snoozed"],
    [{ runCount: 2 }, "user returned"],
  ];
  for (const [patch, outcome] of cases) {
    show(patch);
    const s = t3Session();
    await fire(s.sessionId, 1, "idle");
    expect(lastFire(s.sessionId).outcome).toBe(outcome);
  }
  expect(calls().filter((c) => c[1] === "send")).toEqual([]);
});

test("auto-clear without a recorded run count logs no run count and sends nothing", async () => {
  process.env.RECAP_AUTOCLEAR = "1";
  show();
  const s = t3Session({ t3Runs: undefined });
  await fire(s.sessionId, 1, "idle");
  expect(lastFire(s.sessionId).outcome).toBe("no run count");
  expect(calls().filter((c) => c[1] === "send")).toEqual([]);
});

test("auto-clear never clears a subagent, delegated or agent-created thread", async () => {
  process.env.RECAP_AUTOCLEAR = "1";
  const cases: [Record<string, unknown>, string][] = [
    [{ relationshipToParent: "subagent", parentThreadId: "mcp:parent", readOnly: true }, "subagent thread"],
    [{ delegatedFrom: { environmentId: "env", threadId: "mcp:boss", title: "boss" } }, "delegated thread"],
    [{ createdBy: "agent", creationSource: "mcp" }, "thread created by an agent"],
  ];
  for (const [patch, why] of cases) {
    show(patch);
    const s = t3Session();
    await fire(s.sessionId, 1, "idle");
    expect(lastFire(s.sessionId)).toMatchObject({ outcome: "worker thread", why });
  }
  expect(calls().filter((c) => c[1] === "send")).toEqual([]);
});

test("notify-only mode does not reparse the transcript or rewrite the note", async () => {
  show();
  const s = t3Session();
  write(sessionNote(s.sessionId), "note written by the Stop hook");
  await fire(s.sessionId, 1, "size");
  expect(lastFire(s.sessionId).outcome).toBe("notify only");
  expect(readFileSync(sessionNote(s.sessionId), "utf8")).toBe("note written by the Stop hook");
});

test("auto-clear never sends to a thread other than the one whose hook scheduled the trigger", async () => {
  process.env.RECAP_AUTOCLEAR = "1";
  show();
  const s = t3Session();
  process.env.T3CODE_THREAD_ID = "mcp:launch:5766f73f-someone-else";
  await fire(s.sessionId, 1, "idle");
  expect(lastFire(s.sessionId).outcome).toBe("thread mismatch");
  expect(calls()).toEqual([]);
});

test("auto-clear stands down when a later session of the chain holds the thread record", async () => {
  process.env.RECAP_AUTOCLEAR = "1";
  show();
  const s = t3Session();
  const later = { sessionId: `later-${s.sessionId}`, root: s.root, note: "", summary: "", at: new Date().toISOString(), reason: "clear", loadedFrom: s.sessionId };
  writePane(threadKey(THREAD), later);
  await fire(s.sessionId, 1, "idle");
  expect(lastFire(s.sessionId)).toMatchObject({ outcome: "user returned", holder: later.sessionId });
  expect(calls().filter((c) => c[1] === "send")).toEqual([]);
  expect(readPane(threadKey(THREAD))).toEqual(later);
});

test("auto-clear sends nothing when the thread cannot be read", async () => {
  process.env.RECAP_AUTOCLEAR = "1";
  delete process.env.T3_STUB_SHOW;
  const s = t3Session();
  await fire(s.sessionId, 1, "idle");
  expect(lastFire(s.sessionId).outcome).toBe("thread not found");
  expect(calls().filter((c) => c[1] === "send")).toEqual([]);
});

// ---------- the loader ----------

async function captureStdout(run: () => void | Promise<void>): Promise<string> {
  const original = process.stdout.write.bind(process.stdout);
  let out = "";
  process.stdout.write = ((chunk: string | Uint8Array) => { out += String(chunk); return true; }) as typeof process.stdout.write;
  try { await run(); } finally { process.stdout.write = original; }
  return out;
}

test("the loader finds the old session from the new transcript's derived-from entry", async () => {
  const old = t3Session();
  write(sessionNote(old.sessionId), "# Recap\nthe magic word is heliotrope");
  const fresh = `new-${old.sessionId}`;
  const path = transcript([{ type: "mode" }, derived([{ type: "claude_code_session", id: old.sessionId, via: "clear" }])]);
  const out = await captureStdout(() => sessionStart({ source: "clear", session_id: fresh, transcript_path: path, cwd: "/repo" }));
  expect(out).toContain("heliotrope");
  expect(readFileSync(loadedNote(fresh), "utf8")).toContain("heliotrope");
  expect(readLoaded(fresh)).toMatchObject({ from: old.sessionId });
  expect(readPane(threadKey(THREAD))).toMatchObject({ sessionId: fresh, note: "", loadedFrom: old.sessionId });
  expect(JSON.parse(out).systemMessage).toStartWith("Loaded recap");
});

test("derived-from wins over a thread record that names another session", async () => {
  const old = t3Session();
  write(sessionNote(old.sessionId), "# Recap\nfrom the derived-from session");
  const other = t3Session(); // rewrites the thread record to point at `other`
  write(sessionNote(other.sessionId), "# Recap\nfrom the record");
  const fresh = `new-${old.sessionId}`;
  const path = transcript([derived([{ type: "claude_code_session", id: old.sessionId, via: "clear" }])]);
  const out = await captureStdout(() => sessionStart({ source: "clear", session_id: fresh, transcript_path: path }));
  expect(out).toContain("from the derived-from session");
  // The thread now holds the new session, loaded from the derived-from session.
  expect(readPane(threadKey(THREAD))).toMatchObject({ sessionId: fresh, loadedFrom: old.sessionId });
});

test("derived-from names a session that already started from a recap and ended no turn: the recap loads again by retry", async () => {
  const old = t3Session();
  const middle = `mid-${old.sessionId}`;
  // The first clear loaded old's recap into middle; middle ends no turn, so it has no recap of its own.
  await captureStdout(() => sessionStart({ source: "clear", session_id: middle, transcript_path: "" }));
  expect(readPane(threadKey(THREAD))).toMatchObject({ sessionId: middle, loadedFrom: old.sessionId });
  own(middle); // T3 lists the session a /clear started once that session reports its id
  const fresh = `new-${middle}`;
  const path = transcript([derived([{ type: "claude_code_session", id: middle, via: "clear" }])]);
  const out = JSON.parse(await captureStdout(() => sessionStart({ source: "clear", session_id: fresh, transcript_path: path }))) as { systemMessage?: string; hookSpecificOutput?: { additionalContext?: string } };
  expect(out.systemMessage).toStartWith("Loaded recap from ");
  expect(out.hookSpecificOutput?.additionalContext).toContain(readFileSync(loadedNote(middle), "utf8").trim());
  expect(readPane(threadKey(THREAD))).toMatchObject({ sessionId: fresh, loadedFrom: old.sessionId });
});

test("with no derived-from entry, or one from another via, the loader falls back to the thread record", async () => {
  for (const entries of [[{ type: "mode" }], [derived([{ type: "claude_code_session", id: "x", via: "resume" }])]]) {
    const old = t3Session();
    write(sessionNote(old.sessionId), `# Recap\nrecord for ${old.sessionId}`);
    const fresh = `new-${old.sessionId}`;
    const out = await captureStdout(() => sessionStart({ source: "clear", session_id: fresh, transcript_path: transcript(entries) }));
    expect(out).toContain(`record for ${old.sessionId}`);
    expect(readPane(threadKey(THREAD))).toMatchObject({ sessionId: fresh, loadedFrom: old.sessionId });
  }
});

test("the loader leaves the record alone when the recap cannot be read, so a later clear can retry", async () => {
  const old = t3Session();
  // The note path exists but is a directory, so reading it fails after the existence check.
  rmSync(sessionNote(old.sessionId));
  mkdirSync(sessionNote(old.sessionId));
  const before = readPane(threadKey(THREAD));
  const fresh = `new-${old.sessionId}`;
  expect(() => sessionStart({ source: "clear", session_id: fresh, transcript_path: "" })).toThrow();
  expect(readPane(threadKey(THREAD))).toEqual(before!);
  expect(existsSync(loadedNote(fresh))).toBe(false);
  expect(readLoaded(fresh)).toBeNull();
  // Once the recap is readable, the same clear loads it.
  rmSync(sessionNote(old.sessionId), { recursive: true });
  write(sessionNote(old.sessionId), "# Recap\nretry works");
  const out = await captureStdout(() => sessionStart({ source: "clear", session_id: fresh, transcript_path: "" }));
  expect(out).toContain("retry works");
  expect(readPane(threadKey(THREAD))).toMatchObject({ sessionId: fresh, loadedFrom: old.sessionId });
});

// ---------- the Stop hook in a T3 thread ----------

const spawned: number[] = [];
afterAll(() => { for (const pid of spawned) { try { process.kill(-pid, "SIGTERM"); } catch { /* gone */ } } });

/** Runs the Stop hook on a large T3 session (size trigger) and returns its saved state. */
async function stopT3(id: string): Promise<SessionState> {
  if (!owned.includes(id)) own(id);
  const big = { ...reply("all done", new Date().toISOString()), message: { ...reply("all done").message, usage: { input_tokens: 10, cache_read_input_tokens: 250_000 } } };
  const path = transcript([t3User("work on the parser", new Date(Date.now() - 5000).toISOString()), big]);
  await stop({ session_id: id, transcript_path: path, cwd: tmp() });
  const state = readSession(id)!;
  if (state.trigger) spawned.push(state.trigger.pid);
  return state;
}
const ledger = (session: string, event: string) =>
  readFileSync(join(DIR, "ledger.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((e) => e.event === event && e.session === session);
const alive = (pid: number) => { try { return process.kill(pid, 0); } catch { return false; } };

test("the Stop hook in notify-only mode makes no t3 call and records no run count", async () => {
  show();
  const id = `stop-notify-${process.pid}`;
  const state = await stopT3(id);
  expect(calls()).toEqual([]);
  expect(state.thread).toBe(THREAD);
  expect(state.t3Runs).toBeUndefined();
  expect(ledger(id, "schedule")[0]).toMatchObject({ reason: "size", delaySeconds: 600 });
});

test("the Stop hook with auto-clear records the run count from one t3 read", async () => {
  process.env.RECAP_AUTOCLEAR = "1";
  // The stub is a bun script; on a loaded machine its start alone can pass the 1.5 s cap, which the next test covers.
  process.env.RECAP_STOP_T3_TIMEOUT_MS = "20000";
  show({ runCount: 4 });
  const state = await stopT3(`stop-armed-${process.pid}`);
  expect(calls()).toEqual([["thread", "show", THREAD, "--json", "--messages", "0"]]);
  expect(state.t3Runs).toBe(4);
  expect(state.trigger?.reason).toBe("size");
});

test("the Stop hook gives up on a slow t3 after 1.5 s and schedules nothing", async () => {
  process.env.RECAP_AUTOCLEAR = "1";
  process.env.T3_STUB_SLEEP_MS = "4000";
  show();
  const id = `stop-slow-${process.pid}`;
  const started = Date.now();
  const state = await stopT3(id);
  expect(Date.now() - started).toBeLessThan(3500);
  expect(ledger(id, "skip arm")[0]).toMatchObject({ why: "t3 thread show timed out" });
  expect(ledger(id, "schedule")).toEqual([]);
  expect(state.trigger).toBeUndefined();
}, 10_000);

test("the Stop hook in T3 inside herdr keys on the thread and targets it", async () => {
  process.env.HERDR_PANE_ID = "w9-9";
  process.env.HERDR_SESSION = "main";
  show();
  const id = `stop-herdr-${process.pid}`;
  const state = await stopT3(id);
  expect(state.pane).toBe("");
  expect(state.thread).toBe(THREAD);
  expect(readPane(threadKey(THREAD))?.sessionId).toBe(id);
  expect(existsSync(join(DIR, "panes", "main--w9-9.json"))).toBe(false);
});

test("a late Stop whose thread a later session holds keeps the record and schedules nothing", async () => {
  show();
  const id = `stop-late-${process.pid}`;
  const later = { sessionId: `later-${id}`, root: id, note: "", summary: "", at: new Date().toISOString(), reason: "clear", loadedFrom: id };
  writePane(threadKey(THREAD), later);
  const state = await stopT3(id);
  expect(readPane(threadKey(THREAD))).toEqual(later);
  expect(ledger(id, "schedule")).toEqual([]);
  expect(ledger(id, "skip arm")[0]).toMatchObject({ holder: later.sessionId });
  expect(state.trigger).toBeUndefined();
});

test("a new turn kills the previous turn's sleeping trigger and logs it as user returned", async () => {
  show();
  const id = `stop-pileup-${process.pid}`;
  const first = (await stopT3(id)).trigger!;
  expect(alive(first.pid)).toBe(true);
  const second = (await stopT3(id)).trigger!;
  await Bun.sleep(200);
  expect(alive(first.pid)).toBe(false);
  expect(alive(second.pid)).toBe(true);
  expect(ledger(id, "fire")).toEqual([expect.objectContaining({ reason: "size", outcome: "user returned", cancelled: true })]);
});

// ---------- the trigger in a herdr pane ----------

test("the herdr trigger stands down when a later session of the chain holds the pane record", () => {
  const dir = tmp();
  const log = join(dir, "herdr.log");
  const id = `herdr-late-${process.pid}`;
  const transcript = join(dir, "t.jsonl");
  writeFileSync(transcript, lines([{ ...t3User("work"), entrypoint: "cli" }, reply("done")]));
  const t = new Date(Date.now() - 60_000); utimesSync(transcript, t, t);
  mkdirSync(join(dir, "sessions"), { recursive: true });
  mkdirSync(join(dir, "panes"), { recursive: true });
  writeFileSync(join(dir, "sessions", `${id}.json`), JSON.stringify({
    sessionId: id, root: id, transcript, cwd: dir, pane: "p1", context: 150_000, lastCallAt: new Date(Date.now() - 60_000).toISOString(),
    ttlMinutes: 60, summary: "work", updatedAt: new Date().toISOString(), seq: 1,
  }));
  const later = { sessionId: `later-${id}`, root: id, note: "", summary: "", at: new Date().toISOString(), reason: "clear", loadedFrom: id };
  writeFileSync(join(dir, "panes", "test--p1.json"), JSON.stringify(later));
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(RECAP_|HERDR_|T3_|T3CODE_|CLAUDE_CODE_ENTRYPOINT$)/.test(k)) env[k] = v;
  Object.assign(env, {
    RECAP_DIR: dir, RECAP_AUTOCLEAR: "1", HERDR_SESSION: "test", HERDR_PANE_ID: "p1",
    HERDR_BIN_PATH: join(FIXTURES, "herdr-stub.ts"), HERDR_STUB_LOG: log, HERDR_STUB_SESSION: id,
  });
  Bun.spawnSync(["bun", join(import.meta.dir, "..", "..", "bin", "recap.ts"), "fire", id, "1", "idle"], { env });
  const fires = readFileSync(join(dir, "ledger.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>).filter((e) => e.event === "fire");
  expect(fires).toEqual([expect.objectContaining({ outcome: "user returned", holder: later.sessionId })]);
  const herdrCalls = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
  expect(herdrCalls.some((c) => c[1] === "prompt")).toBe(false);
  expect(JSON.parse(readFileSync(join(dir, "panes", "test--p1.json"), "utf8"))).toEqual(later);
}, 15_000);
