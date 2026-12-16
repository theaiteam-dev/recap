// Thin wrapper over the T3 Code CLI (`t3`, tested on 0.1.16): thread status and /clear.
// Sending anything to a thread starts a turn there, so the only message this module sends is
// "/clear", which T3 passes to Claude Code as a local command (no model call).
import { spawnSync } from "node:child_process";
import { setting } from "./env.ts";

/** RECAP_T3_BIN points the adapter at another binary (tests use a stub). */
const bin = () => setting("T3_BIN") || "t3";

function t3(args: string[], timeout = 10_000): { ok: boolean; out: string; timedOut: boolean } {
  try {
    const r = spawnSync(bin(), args, { encoding: "utf8", timeout });
    const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
    return { ok: r.status === 0, out: r.stdout ?? "", timedOut };
  } catch { return { ok: false, out: "", timedOut: false }; }
}

export interface ThreadStatus {
  /** T3's thread status: "idle" or the latest run's status ("running", "completed", ...). */
  status: string;
  /** No run active, no question waiting, no background work, not waiting on another thread. */
  idle: boolean;
  archived: boolean;
  snoozed: boolean;
  /** Runs the thread has had; any new turn, in this session or a fresh one, raises it. */
  runCount: number;
  /** Why the thread is another agent's worker, or null when a person runs it (see workerReason). */
  worker: string | null;
}

/**
 * Threads that do work for another agent: subagent threads (relationshipToParent "subagent"),
 * threads delegated from another thread (delegatedFrom set), and threads an agent created
 * (createdBy "agent", for example through the MCP launch tool). Forks a person made stay eligible.
 * Field names and values checked on T3 0.1.16: relationshipToParent is "fork", "subagent" or null;
 * delegatedFrom is absent or { environmentId, threadId, title }; createdBy is "user" or "agent".
 */
export function workerReason(t: Record<string, unknown>): string | null {
  if (t.relationshipToParent === "subagent") return "subagent thread";
  if (t.delegatedFrom != null) return "delegated thread";
  if (t.createdBy === "agent") return "thread created by an agent";
  return null;
}

/** Run statuses after which a thread has nothing in progress (T3's TERMINAL_RUN_STATUSES, plus "idle"). */
const DONE = new Set(["idle", "completed", "failed", "cancelled", "interrupted", "rolled_back"]);

/** Reads `t3 thread show <id> --json`. Null when the output is not a thread. */
export function parseThreadShow(json: string): ThreadStatus | null {
  let t: Record<string, unknown>;
  try { t = (JSON.parse(json) as { thread?: Record<string, unknown> }).thread ?? {}; } catch { return null; }
  if (typeof t.status !== "string" || typeof t.runCount !== "number") return null;
  const background = Array.isArray(t.pendingBackgroundTasks) ? t.pendingBackgroundTasks.length : 0;
  const questions = Array.isArray(t.pendingQuestionRequestIds) ? t.pendingQuestionRequestIds.length : 0;
  return {
    status: t.status,
    idle: DONE.has(t.status) && t.activeRunId == null && !t.pendingRequestCount && !questions && !background && t.blockedOnThreadWait !== true,
    archived: t.archived === true,
    snoozed: t.snoozed === true,
    runCount: t.runCount,
    worker: workerReason(t),
  };
}

/** Reads the thread. `timedOut`: `t3 thread show` did not answer within `timeoutMs`. */
export function readThread(thread: string, timeoutMs = 10_000): { status: ThreadStatus | null; timedOut: boolean } {
  const r = t3(["thread", "show", thread, "--json", "--messages", "0"], timeoutMs);
  return { status: r.ok ? parseThreadShow(r.out) : null, timedOut: r.timedOut };
}

export const threadStatus = (thread: string): ThreadStatus | null => readThread(thread).status;

/** Clears the thread's Claude session. Callers check the thread is idle first: a busy thread queues it as its next turn. */
export function sendClear(thread: string): boolean { return t3(["thread", "send", thread, "/clear"], 30_000).ok; }
