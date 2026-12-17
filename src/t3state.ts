// Reads T3 Code's state database to tell whether a new Claude session in a T3 thread is a reset
// the user asked for (#12). T3 reports composer /clear, Start fresh and freshContext sends to
// Claude as SessionStart "startup", the same source it gives sessions that start with the old
// context handed over in the first prompt (the first switch to Claude, a rewind to the thread's
// start, recovery of a lost conversation) and a scheduled task's side run. Only the run row says
// which: freshContext is true on the fresh-context run, and its message names a scheduled task.
// The schema is T3's internal one (T3 0.1.16). Anything unexpected reads as "not fresh".
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type FreshRun = { fresh: true; run: string } | { fresh: false; why: string; run?: string };

/** $T3CODE_HOME/userdata/statev2.sqlite, else ~/.t3/userdata/statev2.sqlite. */
export function t3StatePath(env: NodeJS.ProcessEnv = process.env, home = env.HOME || homedir()): string {
  return join(env.T3CODE_HOME || join(home, ".t3"), "userdata", "statev2.sqlite");
}

export type OwnSession = { own: true } | { own: false; why: string };

/**
 * Whether T3 started `sessionId` for the thread. T3 opens each Claude session of a thread with a
 * session id it chose (the SDK's sessionId option) and stores it as a provider thread's
 * nativeThreadRef.nativeId; after a /clear in a live session it stores the new id there once the
 * session reports it, which is after SessionStart but before the turn's Stop (measured on T3 0.1.16).
 * A session no row of the thread names was started by something else, such as a `claude -p` run from
 * the agent's shell, which inherits CLAUDE_CODE_ENTRYPOINT and T3CODE_THREAD_ID. Fails closed.
 */
export function t3Session(threadId: string, sessionId: string, path: string): OwnSession {
  if (!threadId || !sessionId) return { own: false, why: "not the thread's own session" };
  if (!existsSync(path)) return { own: false, why: "t3 state unreadable" };
  let db: Database | undefined;
  try {
    db = new Database(path, { readonly: true });
    const row = db.query<{ n: number }, [string, string]>(
      "SELECT 1 AS n FROM orchestration_v2_projection_provider_threads WHERE thread_id = ? AND json_extract(payload_json, '$.nativeThreadRef.nativeId') = ? LIMIT 1",
    ).get(threadId, sessionId);
    return row ? { own: true } : { own: false, why: "not the thread's own session" };
  } catch {
    return { own: false, why: "t3 state unreadable" };
  } finally {
    db?.close();
  }
}

interface RunRow { run_id: string; payload_json: string }
interface MessageRow { payload_json: string }

/**
 * Whether the thread's run in progress (status starting or running, the newest) is a fresh-context
 * run that no scheduled task sent. The database is opened read-only and closed before returning.
 */
export function freshRun(threadId: string, path: string): FreshRun {
  if (!existsSync(path)) return { fresh: false, why: "t3 state unreadable" };
  let db: Database | undefined;
  try {
    db = new Database(path, { readonly: true });
    const row = db.query<RunRow, [string]>(
      "SELECT run_id, payload_json FROM orchestration_v2_projection_runs WHERE thread_id = ? AND status IN ('starting', 'running') ORDER BY ordinal DESC LIMIT 1",
    ).get(threadId);
    if (!row) return { fresh: false, why: "no run in progress" };
    const run = JSON.parse(row.payload_json) as { freshContext?: unknown; userMessageId?: unknown };
    if (run.freshContext !== true) return { fresh: false, why: "not a fresh start", run: row.run_id };
    if (typeof run.userMessageId !== "string") return { fresh: false, why: "t3 state unreadable", run: row.run_id };
    const message = db.query<MessageRow, [string]>(
      "SELECT payload_json FROM orchestration_v2_projection_messages WHERE message_id = ?",
    ).get(run.userMessageId);
    if (!message) return { fresh: false, why: "t3 state unreadable", run: row.run_id };
    const sent = JSON.parse(message.payload_json) as { scheduledTaskId?: unknown };
    if (sent.scheduledTaskId != null) return { fresh: false, why: "scheduled task", run: row.run_id };
    return { fresh: true, run: row.run_id };
  } catch {
    return { fresh: false, why: "t3 state unreadable" };
  } finally {
    db?.close();
  }
}
