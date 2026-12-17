import "../setup.ts"; // first: isolates the test from live data and real CLIs, from any directory
import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stop } from "../../src/run.ts";
import { DIR, loadedNote, readSession, sessionNote, write, writeLoaded } from "../../src/state.ts";
import { t3State } from "../fixtures/t3-state.ts";

// #14: the Stop hook can run before the turn's reply is on disk. It then leaves the turn to a
// detached late Stop (`recap stop-late`), which waits for the reply and writes the recap once.

const tmp = () => mkdtempSync(join(tmpdir(), "recap-stale-"));
const iso = (msAgo = 0) => new Date(Date.now() - msAgo).toISOString();
const typed = (text: string, ts: string) =>
  ({ type: "user", timestamp: ts, entrypoint: "cli", promptSource: "typed", cwd: "/repo", message: { role: "user", content: text } });
const reply = (text: string, ts: string, context: number) =>
  ({ type: "assistant", timestamp: ts, message: { id: `msg_${ts}`, role: "assistant", content: [{ type: "text", text }], usage: { input_tokens: 10, cache_read_input_tokens: context - 10 } } });
const append = (path: string, entry: unknown) => appendFileSync(path, `\n${JSON.stringify(entry)}`);

const ledger = (session: string) => existsSync(join(DIR, "ledger.jsonl"))
  ? readFileSync(join(DIR, "ledger.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>).filter((e) => e.session === session)
  : [];
const events = (session: string, event: string) => ledger(session).filter((e) => e.event === event);

/** Waits for a ledger line; the late Stop is a separate bun process, slow to start on a loaded machine. */
async function until(session: string, event: string, count = 1, ms = 25_000): Promise<Record<string, unknown>[]> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const found = events(session, event);
    if (found.length >= count) return found;
    await Bun.sleep(100);
  }
  throw new Error(`no ${count}× ${event} for ${session}: ${JSON.stringify(ledger(session))}`);
}

/** A session whose first turn ended normally (context 184,809), and whose second prompt is on disk without its reply. */
async function secondTurnUnanswered(id: string): Promise<{ path: string; firstCallAt: string }> {
  const path = join(tmp(), "t.jsonl");
  const firstCallAt = iso(60_000);
  writeFileSync(path, [typed("first question", iso(70_000)), reply("first answer", firstCallAt, 184_809)].map((e) => JSON.stringify(e)).join("\n"));
  await stop({ session_id: id, transcript_path: path, cwd: tmp() });
  expect(events(id, "stop")).toHaveLength(1);
  append(path, typed("second question", iso(1000)));
  return { path, firstCallAt };
}

const saved: Record<string, string | undefined> = {};
// The hook's own wait is 1.8 s in use; a short one keeps these tests quick.
const REPLY_WAIT_MS = 300;
beforeEach(() => {
  for (const k of ["RECAP_REPLY_WAIT_MS", "RECAP_STALE_WAIT_MS", "T3CODE_HOME", "T3CODE_THREAD_ID", "CLAUDE_CODE_ENTRYPOINT"]) saved[k] = process.env[k];
  process.env.RECAP_REPLY_WAIT_MS = String(REPLY_WAIT_MS);
});
afterEach(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

test("a reply that lands after the hook's read gets the new turn's context and call time, in one recap and one stop line", async () => {
  const id = `stale-lands-${process.pid}`;
  // Carry-forward (#28) must hold on the late path: the session started from a recap.
  write(loadedNote(id), "# Recap\nCARRIED-FROM-EARLIER");
  writeLoaded(id, { from: "earlier-session", summary: "", at: iso(), reason: "manual" });
  const { path } = await secondTurnUnanswered(id);
  await stop({ session_id: id, transcript_path: path, cwd: tmp() });
  // The hook wrote nothing for the second turn and handed it to the late Stop.
  expect(events(id, "stop")).toHaveLength(1);
  expect(events(id, "stale read")[0]).toMatchObject({ context: 184_809, waitedMs: REPLY_WAIT_MS });
  expect(readSession(id)!.seq).toBe(1);

  const callAt = iso();
  append(path, reply("second answer", callAt, 186_238));
  const stops = await until(id, "stop", 2);
  expect(stops).toHaveLength(2);
  expect(stops[1]).toMatchObject({ context: 186_238, late: true, carried_hops: 1 });
  expect(events(id, "stale reread")).toEqual([expect.objectContaining({ outcome: "reply landed", context: 186_238, lastCallAt: callAt })]);
  const state = readSession(id)!;
  expect(state).toMatchObject({ context: 186_238, lastCallAt: callAt, seq: 2 });
  const note = readFileSync(sessionNote(id), "utf8");
  expect(note).toContain("second answer");
  expect(note).toContain("CARRIED-FROM-EARLIER");
});

test("a reply that never lands: after the wait the recap is written once from what is on disk, the call taken as made at the hook", async () => {
  process.env.RECAP_STALE_WAIT_MS = "500";
  const id = `stale-never-${process.pid}`;
  const { path, firstCallAt } = await secondTurnUnanswered(id);
  const before = iso();
  await stop({ session_id: id, transcript_path: path, cwd: tmp() });
  const stops = await until(id, "stop", 2);
  expect(stops[1]).toMatchObject({ context: 184_809, late: true });
  const [reread] = events(id, "stale reread");
  expect(reread).toMatchObject({ outcome: "reply never landed", lastCallAt: firstCallAt, context: 184_809 });
  expect(reread!.waitedMs as number).toBeGreaterThanOrEqual(500);
  const state = readSession(id)!;
  expect(state.seq).toBe(2);
  // Not the previous turn's call time: a Stop always follows a model call.
  expect(state.lastCallAt >= before).toBe(true);
  expect(state.lastCallAt <= (stops[1]!.at as string)).toBe(true);
  // Only one late Stop ran: nothing more is written later.
  await Bun.sleep(500);
  expect(events(id, "stop")).toHaveLength(2);
});

test("a late Stop writes nothing when the next prompt arrives before the reply; that turn's Stop writes the recap", async () => {
  const id = `stale-next-${process.pid}`;
  const { path } = await secondTurnUnanswered(id);
  await stop({ session_id: id, transcript_path: path, cwd: tmp() });
  append(path, typed("third question", iso()));
  const [reread] = await until(id, "stale reread");
  expect(reread).toMatchObject({ outcome: "next turn started" });
  expect(events(id, "stop")).toHaveLength(1);
  expect(readSession(id)!.seq).toBe(1);
});

test("the own-session check (#29) also runs in the late Stop", async () => {
  const id = `stale-own-${process.pid}`;
  const thread = "mcp:recap-stale-thread";
  process.env.T3CODE_HOME = tmp();
  process.env.T3CODE_THREAD_ID = thread;
  process.env.CLAUDE_CODE_ENTRYPOINT = "t3-code";
  t3State(process.env.T3CODE_HOME, thread, [], [id], process.env.T3CODE_HOME);
  const path = join(tmp(), "t.jsonl");
  writeFileSync(path, JSON.stringify(typed("a question", iso(1000))));
  await stop({ session_id: id, transcript_path: path, cwd: tmp() });
  expect(events(id, "stale read")).toHaveLength(1);
  // T3 no longer names this session for the thread by the time the reply lands.
  t3State(process.env.T3CODE_HOME, thread, [], ["another-session"], process.env.T3CODE_HOME);
  append(path, reply("an answer", iso(), 120_000));
  const [skip] = await until(id, "skip");
  expect(skip).toMatchObject({ why: "not the thread's own session", thread });
  expect(events(id, "stale reread")[0]).toMatchObject({ outcome: "reply landed" });
  expect(events(id, "stop")).toHaveLength(0);
  expect(existsSync(sessionNote(id))).toBe(false);
});

test("a session the hook skips is not handed to a late Stop", async () => {
  const id = `stale-skip-${process.pid}`;
  process.env.CLAUDE_CODE_ENTRYPOINT = "sdk-cli";
  const path = join(tmp(), "t.jsonl");
  writeFileSync(path, JSON.stringify(typed("a question", iso(1000))));
  await stop({ session_id: id, transcript_path: path, cwd: tmp() });
  expect(events(id, "skip")[0]).toMatchObject({ why: "not an interactive session" });
  expect(events(id, "stale read")).toHaveLength(0);
});

test("a Stop payload with a long final reply still gets a late Stop: only the fields it reads go on its command line", async () => {
  const id = `stale-big-${process.pid}`;
  const { path } = await secondTurnUnanswered(id);
  // Claude Code's Stop payload carries more than recap reads, such as the final reply; Linux caps one argument at 128 KB.
  const input = { session_id: id, transcript_path: path, cwd: tmp(), hook_event_name: "Stop", last_assistant_message: "x".repeat(200_000) };
  await stop(input);
  expect(events(id, "stale read")[0]).toMatchObject({ latePid: expect.any(Number) });
  expect(events(id, "stale read")[0]!.latePid).toBeGreaterThan(0);
  const callAt = iso();
  append(path, reply("second answer", callAt, 186_238));
  const stops = await until(id, "stop", 2);
  expect(stops[1]).toMatchObject({ context: 186_238, late: true });
  expect(events(id, "error")).toHaveLength(0);
});
