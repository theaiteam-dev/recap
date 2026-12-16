// After a clear: which session the new session continues from, whether its recap loads, and the
// message that tells the user. All lookups live in findPrevious, so a new case (#12: T3's fresh
// start, source "startup") is one more branch there.
import { closeSync, existsSync, openSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";
import { DIR } from "./env.ts";
import { clockTime } from "./status.ts";
import { log, readPane, readSession, sessionNote, type PaneState } from "./state.ts";

/** How much of the new transcript to read. The derived-from entry is within its first few lines. */
const HEAD_BYTES = 64 * 1024;

/** The session id in a `{"type":"derived-from","sessions":[{"id":...,"via":"clear"}]}` entry, or null. */
export function derivedFromClear(text: string): string | null {
  for (const line of text.split("\n")) {
    if (!line.includes('"derived-from"')) continue;
    try {
      const o = JSON.parse(line) as { type?: string; sessions?: { id?: unknown; via?: unknown }[] };
      if (o.type !== "derived-from" || !Array.isArray(o.sessions)) continue;
      const from = o.sessions.find((s) => s?.via === "clear" && typeof s.id === "string");
      if (from) return from.id as string;
    } catch { /* a partly written line */ }
  }
  return null;
}

function head(path: string): string {
  if (!path || !existsSync(path)) return "";
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(HEAD_BYTES);
    return buf.subarray(0, readSync(fd, buf, 0, HEAD_BYTES, 0)).toString("utf8");
  } finally { closeSync(fd); }
}

/** The session a cleared session came from, with what recap holds for it. */
export interface Previous {
  sessionId: string;
  root: string;
  /** Path of its recap; empty when none was written. */
  note: string;
  summary: string;
  /** When the recap was written (ISO); empty when unknown. */
  at: string;
  /** Why it was cleared: manual, size or idle. */
  reason: string;
  /** Set on a record whose recap a later session has already loaded (records written before #3). */
  consumed?: boolean;
  /** The session it loaded its own start from, when it started from a recap and ended no turn since. */
  loadedFrom?: string;
  /** How the old session was found. A derived-from entry is a direct link; a pane or thread record may be stale. */
  via?: "derived-from" | "record" | "retry";
  /** The T3 run that opened the session the record names, when a T3 startup loaded its recap (#12). */
  run?: string;
}

export interface Lookup { session_id: string; transcript_path?: string | undefined; source?: string | undefined }

/**
 * The session the new session was cleared from, or null when recap has no link to it.
 * 1. The new transcript's derived-from entry with via "clear" (herdr and T3 alike), when it is on disk.
 *    Measured on Claude Code 2.1.348 in T3 0.1.16: it is not. The new transcript is first written about
 *    15 ms after the SessionStart hooks return, so waiting inside the hook cannot find it; it is read once.
 * 2. Else the pane or thread record (`key`), if it names another session.
 * Whether its recap loads is clearOutcome's call.
 */
export function findPrevious(input: Lookup, key: string): Previous | null {
  const from = derivedFromClear(head(input.transcript_path ?? ""));
  const record: PaneState | null = key ? readPane(key) : null;

  if (from && from !== input.session_id) {
    log("derived-from", { session: input.session_id, from });
    const named = record?.sessionId === from ? record : null;
    const state = readSession(from);
    const note = existsSync(sessionNote(from)) ? sessionNote(from) : "";
    return {
      sessionId: from, root: named?.root ?? state?.root ?? from, note, summary: named?.summary ?? state?.summary ?? "",
      at: named?.at ?? state?.updatedAt ?? "", reason: named?.reason ?? "manual",
      ...(named?.consumed ? { consumed: true } : {}), ...(named?.loadedFrom ? { loadedFrom: named.loadedFrom } : {}),
      via: "derived-from",
    };
  }
  if (!record || record.sessionId === input.session_id) return null;
  return { ...record, via: "record" };
}

/** Why a session was skipped, from the ledger's last skip line for it; null if it was not. */
export function skippedWhy(sessionId: string, ledger = join(DIR, "ledger.jsonl")): string | null {
  if (!sessionId || !existsSync(ledger)) return null;
  let why: string | null = null;
  for (const line of readFileSync(ledger, "utf8").split("\n")) {
    if (!line.includes(sessionId) || !line.includes('"skip"')) continue;
    try {
      const o = JSON.parse(line) as { event?: string; session?: string; why?: string };
      if (o.event === "skip" && o.session === sessionId) why = o.why ?? "skipped";
    } catch { /* a cut line */ }
  }
  return why;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Local time as HH:MM when `ms` falls on the same day as `now`, else "Mon D HH:MM". */
export function recapTime(ms: number, now: number): string {
  const d = new Date(ms);
  const today = new Date(now);
  const sameDay = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
  return sameDay ? clockTime(ms) : `${MONTHS[d.getMonth()]} ${d.getDate()} ${clockTime(ms)}`;
}

export type ClearOutcome =
  | { load: true; from: string; note: string; summary: string; at: string }
  | { load: false; from?: string; reason: string };

/**
 * Whether to load the previous session's recap, and if not, why. A recap of any age loads: the
 * message names its date when it is from another day (see clearMessage).
 */
export function clearOutcome(
  previous: Previous | null,
  facts: { noteExists: boolean; skipped: string | null },
): ClearOutcome {
  if (!previous) return { load: false, reason: "no link to the old session" };
  const from = previous.sessionId;
  if (previous.consumed || (!previous.note && previous.loadedFrom)) return { load: false, from, reason: "already loaded once" };
  if (previous.note && facts.noteExists) return { load: true, from, note: previous.note, summary: previous.summary, at: previous.at };
  if (facts.skipped) return { load: false, from, reason: `session was skipped (${facts.skipped})` };
  return { load: false, from, reason: "none written" };
}

/**
 * Whether a /clear now would load the recap of `sessionId` from this pane or thread record: the
 * record names the session and clearOutcome would load it. A record sessionStart wrote for a new
 * session (no note yet) does not count until that session's own Stop hook writes its recap.
 */
export function recordReady(record: PaneState | null, sessionId: string): boolean {
  if (!record || record.sessionId !== sessionId) return false;
  return clearOutcome({ ...record, via: "record" }, { noteExists: Boolean(record.note) && existsSync(record.note), skipped: null }).load;
}

/**
 * Whether a Stop hook of `sessionId` must leave the record alone: a clear's loader (reason
 * "clear") already wrote a later session of the same chain into it. A Stop whose reply wait ends
 * after the clear would otherwise point the record back at the cleared session, and the next
 * clear would load the same recap again.
 */
export function heldByLaterSession(record: PaneState | null, sessionId: string, root: string): boolean {
  return record !== null && record.sessionId !== sessionId && record.root === root && record.reason === "clear";
}

/**
 * Whether the record shows that a clear of `sessionId` went through: the new session's loader
 * wrote itself into the record (it names another session) or names `sessionId` in loadedFrom.
 * A consumed record from before #3 also counts.
 */
export function clearedFrom(record: PaneState | null, sessionId: string): boolean {
  if (!record) return false;
  return record.sessionId !== sessionId || record.loadedFrom === sessionId || record.consumed === true;
}

/** The line shown to the user when a cleared session starts. */
export function clearMessage(outcome: ClearOutcome, now: number = Date.now()): string {
  if (outcome.load) {
    const at = Date.parse(outcome.at);
    const when = Number.isFinite(at) ? ` from ${recapTime(at, now)}` : "";
    return `Loaded recap${when}: ${outcome.summary || "no summary line"}`;
  }
  const resume = outcome.from ? ` Resume the old one with claude --resume ${outcome.from}.` : "";
  return `No recap loaded: ${outcome.reason}. This session starts empty.${resume}`;
}
