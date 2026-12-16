// Which session a new session continues from, for the SessionStart loader.
// All lookups live in findPrevious, so a new case (#12: T3's fresh start, source "startup") is one more branch here.
import { closeSync, existsSync, openSync, readSync } from "node:fs";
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

export interface Previous {
  sessionId: string;
  root: string;
  note: string;
  summary: string;
  reason: string;
  /** How the old session was found. */
  via: "derived-from" | "record";
  /** The pane or thread record, when it names this session; the loader marks it consumed. */
  record: PaneState | null;
}

export interface Lookup { session_id: string; transcript_path?: string | undefined; source?: string | undefined }

/**
 * The session whose recap a new session should load, or the reason there is none.
 * 1. The new transcript's derived-from entry with via "clear" (herdr and T3 alike), when it is on disk.
 *    Measured on Claude Code 2.1.348 in T3 0.1.16: it is not. The new transcript is first written about
 *    15 ms after the SessionStart hooks return, so waiting inside the hook cannot find it; it is read once.
 * 2. Else the pane or thread record (`key`), if it names another session and was not consumed yet.
 */
export function findPrevious(input: Lookup, key: string): Previous | { none: string } {
  const from = derivedFromClear(head(input.transcript_path ?? ""));
  const record = key ? readPane(key) : null;

  if (from && from !== input.session_id) {
    log("derived-from", { session: input.session_id, from });
    const note = sessionNote(from);
    if (!existsSync(note)) return { none: "the cleared session has no recap" };
    const named = record?.sessionId === from ? record : null;
    if (named?.consumed) return { none: "recap already loaded" };
    const state = readSession(from);
    return {
      sessionId: from, root: named?.root ?? state?.root ?? from, note, summary: named?.summary ?? state?.summary ?? "",
      reason: named?.reason ?? "manual", via: "derived-from", record: named,
    };
  }
  if (!record) return { none: key ? "no record for this pane or thread" : "no pane or thread" };
  if (record.consumed) return { none: "recap already loaded" };
  if (record.sessionId === input.session_id) return { none: "record names this session" };
  if (!existsSync(record.note)) return { none: "the recap file is missing" };
  return { sessionId: record.sessionId, root: record.root, note: record.note, summary: record.summary, reason: record.reason, via: "record", record };
}
