// What the UserPromptSubmit hook does with a prompt sent to a large session whose cache has
// gone cold: nothing, a notice, or (with RECAP_BLOCK_COLD=1) a block that makes no model call.
import { existsSync, readFileSync, statSync } from "node:fs";

/** A prompt that starts with this goes through even when blocking is on. */
export const MARKER = "++";
/** Slack between the Stop hook's state write and the transcript's last write (same as the trigger's check). */
const TOLERANCE_MS = 2000;

/**
 * Whether the recap on disk covers the whole session: the note exists and no user or assistant
 * entry reached the transcript after the Stop hook saved the state (an interrupted turn runs no
 * Stop hook). Other entries do not count: Claude Code writes bookkeeping lines between turns, and
 * a blocked prompt adds a system line.
 */
export function recapCurrent(notePath: string, transcriptPath: string, updatedAt: string): boolean {
  const saved = Date.parse(updatedAt);
  if (!Number.isFinite(saved) || !existsSync(notePath) || !existsSync(transcriptPath)) return false;
  if (statSync(transcriptPath).mtimeMs <= saved + TOLERANCE_MS) return true;
  const lines = readFileSync(transcriptPath, "utf8").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) continue;
    let entry: { type?: string; timestamp?: string };
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry.type !== "user" && entry.type !== "assistant") continue;
    const ts = Date.parse(entry.timestamp ?? "");
    if (!Number.isFinite(ts)) continue;
    // Entries are in time order, so the newest conversation entry decides.
    return ts <= saved + TOLERANCE_MS;
  }
  return true;
}

/** Idle past the cache lifetime minus the margin. */
export const isCold = (idleMinutes: number, ttlMinutes: number, marginMinutes: number) => idleMinutes > ttlMinutes - marginMinutes;

export interface ColdPromptInput {
  /** RECAP_BLOCK_COLD is 1. */
  block: boolean;
  context: number;
  idleMin: number;
  idleMinutes: number;
  ttlMinutes: number;
  marginMinutes: number;
  recapCurrent: boolean;
  prompt: string;
}

export type ColdPrompt =
  | { action: "none" }
  | { action: "notice"; message: string }
  | { action: "block"; reason: string }
  | { action: "marker"; context: string };

export function coldPrompt(i: ColdPromptInput): ColdPrompt {
  if (i.context < i.idleMin || !isCold(i.idleMinutes, i.ttlMinutes, i.marginMinutes)) return { action: "none" };
  const idle = `${Math.round(i.idleMinutes)} min idle`;
  const size = `${Math.round(i.context / 1000)}k tokens`;
  if (!i.block || !i.recapCurrent) {
    return { action: "notice", message: `recap: the cache is cold (${idle}) and this session holds ${size}. This prompt re-caches all of it. /clear resumes from the recap instead.` };
  }
  if (i.prompt.trimStart().startsWith(MARKER)) {
    return { action: "marker", context: `The prompt starts with "${MARKER}". That is a marker for the recap hook, telling it to send the prompt to a cold cache. Ignore the marker.` };
  }
  return {
    action: "block",
    reason: `recap: prompt not sent. The cache is cold (${idle}) and this session holds ${size}, so this prompt would re-cache all of it. ` +
      `Run /clear to start a new session from the recap, then send the prompt again. ` +
      `To send it here anyway, start it with ${MARKER} (the marker reaches the model too; a hook cannot remove it).\n\nYour prompt:\n${i.prompt}`,
  };
}
