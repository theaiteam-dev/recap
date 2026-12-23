// Files recap keeps in its data directory (see dataDir in env.ts: RECAP_DIR, else ~/.cache/recap):
//   sessions/<session>.md|.json   the current note and state of a live session, rewritten every turn
//   sessions/<session>.decisions*  the user's earlier decisions in a long session, with RECAP_DECISIONS=1 (decide.ts)
//   panes/<pane>.json             which session and note a herdr pane or T3 thread (t3--<thread>) holds, read when it is cleared
//   loaded/<session>.md|.json     the note a cleared session started from, read by the recap-note mod
//   parts/<session>.<n>           text for the nth SessionStart hook, deleted when it takes it (parts.ts)
//   ledger.jsonl                  one line per decision
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import type { DecisionState } from "./decide.ts";
import { DIR } from "./env.ts";
import { inT3, recordKey, threadKey } from "./status.ts";

export { DIR };

export interface SessionState {
  sessionId: string;
  /** First session of the pane's chain of clears; the split arm follows it. */
  root: string;
  transcript: string;
  cwd: string;
  pane: string;
  /** T3 Code thread (T3CODE_THREAD_ID), when the session runs in T3 (then `pane` is empty). */
  thread?: string;
  /** The thread's run count when the Stop hook armed a T3 clear; another turn raises it. */
  t3Runs?: number | undefined;
  /** The trigger the last Stop hook scheduled, so the next Stop hook can cancel it while it still sleeps. */
  trigger?: Trigger | undefined;
  context: number;
  lastCallAt: string;
  ttlMinutes: number;
  summary: string;
  updatedAt: string;
  /** Rises every Stop; a scheduled trigger only fires for the turn that scheduled it. */
  seq: number;
  /** Background jobs started and not reported back when the recap was written. */
  pending?: number;
}

/** A scheduled trigger: the detached `sh -c "sleep ...; exec bun recap.ts fire ..."` process. */
export interface Trigger { pid: number; seq: number; reason: string }

export interface PaneState {
  sessionId: string; root: string; note: string; summary: string; at: string; reason: string; consumed?: boolean;
  /** Set on the record of a session that started from a recap: the session that recap came from. */
  loadedFrom?: string;
}
export interface Loaded { from: string; summary: string; at: string; reason: string }

export const sessionNote = (id: string) => join(DIR, "sessions", `${id}.md`);
/** The user's earlier decisions (decide.ts): what a new session reads, what was left out, and the list itself. */
export const decisionsNote = (id: string) => join(DIR, "sessions", `${id}.decisions.md`);
export const decisionsCut = (id: string) => join(DIR, "sessions", `${id}.decisions-cut.md`);
const decisionsFile = (id: string) => join(DIR, "sessions", `${id}.decisions.json`);
const sessionFile = (id: string) => join(DIR, "sessions", `${id}.json`);
export const loadedNote = (id: string) => join(DIR, "loaded", `${id}.md`);
const loadedFile = (id: string) => join(DIR, "loaded", `${id}.json`);

export { inT3, threadKey };
/** The T3 Code thread the session runs in, or "". */
export const thisThread = (env: NodeJS.ProcessEnv = process.env) => (inT3(env) ? env.T3CODE_THREAD_ID ?? "" : "");
/** The herdr pane the session runs in, or "" (also in a T3 thread started inside herdr). */
export const thisPane = (env: NodeJS.ProcessEnv = process.env) => (inT3(env) ? "" : env.HERDR_PANE_ID ?? "");

/**
 * The record key for the place the session runs, used by the Stop hook, the trigger, the loader,
 * the prompt hook and the recap-note mod alike (recordKey in status.ts): the T3 Code thread, else
 * the herdr pane (pane ids repeat across herdr sessions, so the key carries both), else "" (no timer).
 */
export const paneKey = (env: NodeJS.ProcessEnv = process.env): string => recordKey(env);
const paneFile = (key: string) => join(DIR, "panes", `${key}.json`);

export function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text); renameSync(tmp, path);
}
function readJson<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try { return JSON.parse(readFileSync(path, "utf8")) as T; } catch { return null; }
}

export const readSession = (id: string) => readJson<SessionState>(sessionFile(id));
export const writeSession = (s: SessionState) => write(sessionFile(s.sessionId), JSON.stringify(s, null, 1));
export const readDecisions = (id: string) => readJson<DecisionState>(decisionsFile(id));
export const writeDecisions = (id: string, d: DecisionState) => write(decisionsFile(id), JSON.stringify(d, null, 1));
export const readPane = (key: string) => readJson<PaneState>(paneFile(key));
export const writePane = (key: string, p: PaneState) => write(paneFile(key), JSON.stringify(p, null, 1));
export const readLoaded = (id: string) => readJson<Loaded>(loadedFile(id));
export const writeLoaded = (id: string, l: Loaded) => write(loadedFile(id), JSON.stringify(l, null, 1));

export function log(event: string, fields: Record<string, unknown>): void {
  try {
    mkdirSync(DIR, { recursive: true });
    appendFileSync(join(DIR, "ledger.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), event, ...fields })}\n`);
  } catch { /* the ledger never fails a hook */ }
}

/** Split arm by the root session id: "clear" or "control". Everything is "clear" unless RECAP_SPLIT=1. */
export function arm(root: string, env: NodeJS.ProcessEnv = process.env): "clear" | "control" {
  if (env.RECAP_SPLIT !== "1") return "clear";
  // The hash input keeps its old "handoff:" prefix on purpose: changing it would move
  // live chains of sessions from one arm to the other.
  return createHash("sha256").update(`handoff:${root}`).digest()[0]! % 2 === 0 ? "clear" : "control";
}
