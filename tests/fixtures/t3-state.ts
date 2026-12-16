// A stub of T3's state database (~/.t3/userdata/statev2.sqlite, T3 0.1.16 schema, only the columns
// recap reads): the thread's runs, the message each run was sent for, and the provider threads that
// name each Claude session T3 started for the thread (nativeThreadRef.nativeId).
import { Database } from "bun:sqlite";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

export type Run = { ordinal: number; status: string; fresh?: boolean; scheduledTaskId?: string };

/**
 * Writes the stub under `base` (default `<home>/.t3`). `sessions` are the Claude sessions T3 started
 * for `thread`, oldest first; a session not listed is one T3 did not start, such as a `claude -p`
 * run from the agent's shell. `null` leaves the provider threads table out (an older schema).
 */
export function t3State(home: string, thread: string, runs: Run[], sessions: string[] | null, base = join(home, ".t3")): void {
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
      [runId, thread, r.ordinal, r.status, at, JSON.stringify({ id: runId, threadId: thread, ordinal: r.ordinal, userMessageId: messageId, status: r.status, ...(r.fresh ? { freshContext: true } : {}) })]);
    db.run("INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, NULL, 'user', 0, ?, ?, ?, NULL)",
      [messageId, thread, runId, at, at, JSON.stringify({ id: messageId, ...(r.scheduledTaskId ? { scheduledTaskId: r.scheduledTaskId } : {}) })]);
  }
  if (sessions) {
    db.run("CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, owner_node_id TEXT, provider TEXT NOT NULL, provider_session_id TEXT, status TEXT NOT NULL, first_run_ordinal INTEGER, last_run_ordinal INTEGER, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL, driver TEXT, provider_instance_id TEXT)");
    sessions.forEach((id, i) => {
      const providerThread = `provider-thread:provider:claudeAgent:native-thread:pending:${i}`;
      db.run("INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, NULL, 'claudeAgent', NULL, ?, ?, ?, ?, ?, 'claudeAgent', 'claudeAgent')",
        [providerThread, thread, i === sessions.length - 1 ? "active" : "idle", i + 1, i + 1, at,
          JSON.stringify({ id: providerThread, driver: "claudeAgent", appThreadId: thread, nativeThreadRef: { driver: "claudeAgent", nativeId: id, strength: "strong" } })]);
    });
  }
  db.close();
}
