import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { derivedFromClear } from "../../src/previous.ts";
import { eligible, fire, sessionStart } from "../../src/run.ts";
import { DIR, loadedNote, paneKey, readLoaded, readPane, sessionNote, threadKey, write, writePane, writeSession, type SessionState } from "../../src/state.ts";
import { parseThreadShow } from "../../src/t3.ts";
import { parseTranscript } from "../../src/transcript.ts";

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

test("the timer key is the herdr pane when there is one, else the T3 thread", () => {
  expect(paneKey({ HERDR_PANE_ID: "w1-2", HERDR_SESSION: "main", T3CODE_THREAD_ID: THREAD })).toBe("main--w1-2");
  expect(paneKey({ T3CODE_THREAD_ID: "mcp:launch:5766f73f" })).toBe("t3--mcp_launch_5766f73f");
  expect(paneKey({ T3CODE_THREAD_ID: THREAD })).toBe(threadKey(THREAD));
  expect(paneKey({})).toBe("");
});

// ---------- thread status ----------

test("thread status from a captured idle thread", () => {
  expect(parseThreadShow(IDLE)).toEqual({ status: "completed", idle: true, archived: false, snoozed: false, runCount: 1 });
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
beforeEach(() => {
  stubLog = join(tmp(), "calls.log");
  for (const k of ["T3CODE_THREAD_ID", "RECAP_AUTOCLEAR", "T3_STUB_LOG", "T3_STUB_SHOW", "T3_STUB_CONSUME", "HERDR_PANE_ID"]) saved[k] = process.env[k];
  process.env.T3_STUB_LOG = stubLog;
  process.env.T3CODE_THREAD_ID = THREAD;
  delete process.env.RECAP_AUTOCLEAR;
  delete process.env.HERDR_PANE_ID;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

const calls = (): string[][] => (existsSync(stubLog) ? readFileSync(stubLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]) : []);
function show(patch: Record<string, unknown> = {}): void {
  const d = JSON.parse(IDLE) as { thread: Record<string, unknown> };
  const path = join(tmp(), "show.json");
  writeFileSync(path, JSON.stringify({ ...d, thread: { ...d.thread, threadId: THREAD, ...patch } }));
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
  process.env.T3_STUB_CONSUME = join(DIR, "panes", `${threadKey(THREAD)}.json`);
  await fire(s.sessionId, 1, "idle");
  expect(calls()).toEqual([["thread", "show", THREAD, "--json", "--messages", "0"], ["thread", "send", THREAD, "/clear"]]);
  expect(lastFire(s.sessionId).outcome).toBe("cleared");
  expect(readPane(threadKey(THREAD))).toMatchObject({ sessionId: s.sessionId, reason: "idle" });
});

test("auto-clear sends nothing to a busy, archived, snoozed or re-run thread", async () => {
  process.env.RECAP_AUTOCLEAR = "1";
  const cases: [Record<string, unknown>, string][] = [
    [{ status: "running", activeRunId: "run:x" }, "thread running"],
    [{ archived: true }, "thread archived"],
    [{ snoozed: true }, "thread snoozed"],
    [{ runCount: 2 }, "thread ran another turn"],
  ];
  for (const [patch, outcome] of cases) {
    show(patch);
    const s = t3Session();
    await fire(s.sessionId, 1, "idle");
    expect(lastFire(s.sessionId).outcome).toBe(outcome);
  }
  expect(calls().filter((c) => c[1] === "send")).toEqual([]);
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
  expect(readPane(threadKey(THREAD))?.consumed).toBe(true);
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
  expect(readPane(threadKey(THREAD))?.consumed).toBeUndefined();
});

test("with no derived-from entry, or one from another via, the loader falls back to the thread record", async () => {
  for (const entries of [[{ type: "mode" }], [derived([{ type: "claude_code_session", id: "x", via: "resume" }])]]) {
    const old = t3Session();
    write(sessionNote(old.sessionId), `# Recap\nrecord for ${old.sessionId}`);
    const fresh = `new-${old.sessionId}`;
    const out = await captureStdout(() => sessionStart({ source: "clear", session_id: fresh, transcript_path: transcript(entries) }));
    expect(out).toContain(`record for ${old.sessionId}`);
    expect(readPane(threadKey(THREAD))?.consumed).toBe(true);
  }
});
