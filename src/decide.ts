// Runs the decision list (decisions.ts): when to make it, the model calls, and the files in sessions/:
//   <session>.decisions.md     what a new session reads; the Stop hook rewrites it every turn
//   <session>.decisions.json   the last list, and how far it and the last attempt reach
//   <session>.decisions-cut.md what was left out, with the reason
// The Stop hook never waits for the model: it starts a detached `recap decide <session>`.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { CARRY_HOPS } from "./carry.ts";
import { type Ask, type Decisions, extract, notCovered, olderMessages, REFRESH, renderCut, renderDecisions } from "./decisions.ts";
import { DIR } from "./env.ts";
import { decisionsCut, decisionsNote, log, readDecisions, readLoaded, readSession, write, writeDecisions } from "./state.ts";
import { parseTranscript, type Session } from "./transcript.ts";

/** What <session>.decisions.json holds. The times are those of typed messages. */
export interface DecisionState {
  list: Decisions | null;
  /** The newest message the list covers; "" before the first list. */
  through: string;
  /** The newest message the last attempt covered, so a failed call is not repeated every turn. */
  tried: string;
  /** When a run in progress started; "" when none is. */
  running: string;
}
const NONE: DecisionState = { list: null, through: "", tried: "", running: "" };

/** A run that has not ended after this long is taken as dead. It is longer than both calls' limits together. */
const RUN_MAX_MS = 10 * 60_000;
const CALL_MAX_MS = 4 * 60_000;
const MODEL = "claude-haiku-5-5";

export const decisionsOn = (env: NodeJS.ProcessEnv = process.env) => env.RECAP_DECISIONS === "1";

/** Whether the session is long enough to need a list. Its peak context counts, since a compaction lowers the current one. */
export const longEnough = (s: Session, min: number) => s.peak >= min && olderMessages(s).length > 0;

/** Whether to make the list now: the first time, then each time REFRESH more messages have left the last ten. */
export function due(s: Session, state: DecisionState | null, now: number): boolean {
  if (state?.running && now - Date.parse(state.running) < RUN_MAX_MS) return false;
  return !state?.tried || notCovered(s, state.tried).length >= REFRESH;
}

function writeFiles(id: string, s: Session, state: DecisionState): void {
  write(decisionsNote(id), renderDecisions(state.list, notCovered(s, state.through), decisionsCut(id)));
}

/**
 * Stop hook: writes the decisions file from the last list and the messages since, and says whether
 * a new list is due. Marks the run as started, so the next Stop does not start a second one.
 */
export function prepare(id: string, s: Session, min: number): boolean {
  if (!longEnough(s, min)) return false;
  let state = readDecisions(id) ?? NONE;
  writeFiles(id, s, state);
  // A run may have ended since the state was read: do not leave the older list on top of its newer one.
  const now = readDecisions(id) ?? NONE;
  if (now.through !== state.through) { state = now; writeFiles(id, s, state); }
  if (!due(s, state, Date.now())) return false;
  writeDecisions(id, { ...state, tried: olderMessages(s).at(-1)!.ts, running: new Date().toISOString() });
  return true;
}

/** The decision files for a session's recap: its own, then those of the sessions it was cleared from. */
export function decisionFiles(id: string): string[] {
  const files: string[] = [];
  let at: string | undefined = id;
  for (let hop = 0; at && hop <= CARRY_HOPS; hop++) {
    if (existsSync(decisionsNote(at))) files.push(decisionsNote(at));
    at = readLoaded(at)?.from;
  }
  return files;
}

/** One model call through the user's own Claude login: no tools, no settings (so no hooks), nothing saved. */
export const askClaude: Ask = (system, input) => new Promise((resolve, reject) => {
  const env = { ...process.env };
  // The call is not the thread's or the pane's session.
  for (const k of ["T3CODE_THREAD_ID", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_PLUGIN_DIRS", "HERDR_PANE_ID"]) delete env[k];
  const child = spawn(process.env.RECAP_CLAUDE || "claude", [
    "-p", "--model", MODEL, "--tools", "", "--setting-sources", "", "--no-session-persistence", "--system-prompt", system, "--output-format", "json",
  ], { cwd: DIR, env, stdio: ["pipe", "pipe", "ignore"], timeout: CALL_MAX_MS, killSignal: "SIGKILL" });
  let out = "";
  child.stdout.on("data", (d: Buffer) => { out += d.toString(); });
  child.on("error", reject);
  child.stdin.on("error", () => { /* the exit code tells */ });
  child.on("close", (code) => {
    try {
      const r = JSON.parse(out) as { result?: unknown; is_error?: boolean };
      if (code === 0 && !r.is_error && typeof r.result === "string") return resolve(r.result);
    } catch { /* reported below */ }
    reject(new Error(`claude ended with code ${code}`));
  });
  child.stdin.end(input);
});

/** `recap decide <session>`: makes the list and writes the files. A failed call leaves the last list in place. */
export async function decide(id: string, ask: Ask = askClaude): Promise<void> {
  if (!decisionsOn()) return;
  const transcript = readSession(id)?.transcript;
  const state = readDecisions(id);
  if (!transcript || !state || !existsSync(transcript)) return;
  const started = Date.now();
  const s = parseTranscript(transcript);
  const through = olderMessages(s).at(-1)?.ts ?? "";
  try {
    const list = await extract(s, ask);
    writeDecisions(id, { list, through, tried: through, running: "" });
    write(decisionsCut(id), renderCut(list.cut));
    // Read again: messages may have been typed while the model ran.
    writeFiles(id, parseTranscript(transcript), { list, through, tried: through, running: "" });
    log("decisions", { session: id, kept: list.kept.length, cut: list.cut.length, ms: Date.now() - started });
  } catch (error) {
    writeDecisions(id, { ...state, running: "" });
    log("decisions", { session: id, failed: error instanceof Error ? error.message : String(error), ms: Date.now() - started });
  }
}
