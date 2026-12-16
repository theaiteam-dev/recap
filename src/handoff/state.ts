// Files the handoff keeps under ~/.cache/skim-handoff (override with SKIM_HANDOFF_DIR):
//   sessions/<session>.md|.json   the current note and state of a live session, rewritten every turn
//   panes/<pane>.json             which session and note a herdr pane holds, read when the pane is cleared
//   loaded/<session>.md|.json     the note a cleared session started from, read by the handoff-note mod
//   ledger.jsonl                  one line per decision
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const DIR = process.env.SKIM_HANDOFF_DIR ?? join(homedir(), ".cache", "skim-handoff");

export interface SessionState {
  sessionId: string;
  /** First session of the pane's chain of clears; the split arm follows it. */
  root: string;
  transcript: string;
  cwd: string;
  pane: string;
  context: number;
  lastCallAt: string;
  ttlMinutes: number;
  summary: string;
  updatedAt: string;
  /** Rises every Stop; a scheduled trigger only fires for the turn that scheduled it. */
  seq: number;
}

export interface PaneState { sessionId: string; root: string; note: string; summary: string; at: string; reason: string; consumed?: boolean }
export interface Loaded { from: string; summary: string; at: string; reason: string }

export const sessionNote = (id: string) => join(DIR, "sessions", `${id}.md`);
const sessionFile = (id: string) => join(DIR, "sessions", `${id}.json`);
export const loadedNote = (id: string) => join(DIR, "loaded", `${id}.md`);
const loadedFile = (id: string) => join(DIR, "loaded", `${id}.json`);

/** herdr pane ids repeat across herdr sessions, so the key carries both. */
export function paneKey(env: NodeJS.ProcessEnv = process.env): string {
  const pane = env.HERDR_PANE_ID;
  return pane ? `${env.HERDR_SESSION ?? "default"}--${pane}`.replace(/[^A-Za-z0-9_.-]/g, "_") : "";
}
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

/** Split arm by the root session id: "clear" or "control". Everything is "clear" unless SKIM_HANDOFF_SPLIT=1. */
export function arm(root: string, env: NodeJS.ProcessEnv = process.env): "clear" | "control" {
  if (env.SKIM_HANDOFF_SPLIT !== "1") return "clear";
  return createHash("sha256").update(`handoff:${root}`).digest()[0]! % 2 === 0 ? "clear" : "control";
}
