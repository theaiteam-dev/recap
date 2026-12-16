// What the UserPromptSubmit hook does with a prompt sent to a large session whose cache has
// gone cold: nothing, a notice, or (with RECAP_BLOCK_COLD=1) a block that makes no model call.
import { existsSync, readFileSync, statSync } from "node:fs";

/** A prompt that starts with this goes through even when blocking is on. */
export const MARKER = "++";
/** Slack between the Stop hook's state write and the transcript's last write (same as the trigger's check). */
const TOLERANCE_MS = 2000;

/** Transcript entries that do not change the conversation the recap covers: local commands such as /context. */
const LOCAL_COMMAND = /^\s*<(local-command-|command-name>)/;

/**
 * Whether the recap on disk covers the whole session: the note exists and no user or assistant
 * entry reached the transcript after the Stop hook saved the state (an interrupted turn runs no
 * Stop hook). Other entries do not count: Claude Code writes bookkeeping lines between turns, a
 * blocked prompt adds a system line, and a local command (/context) adds isMeta and
 * local-command lines.
 */
export function recapCurrent(notePath: string, transcriptPath: string, updatedAt: string): boolean {
  const saved = Date.parse(updatedAt);
  if (!Number.isFinite(saved) || !existsSync(notePath) || !existsSync(transcriptPath)) return false;
  if (statSync(transcriptPath).mtimeMs <= saved + TOLERANCE_MS) return true;
  const lines = readFileSync(transcriptPath, "utf8").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) continue;
    let entry: { type?: string; timestamp?: string; isMeta?: boolean; message?: { content?: unknown } };
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry.type !== "user" && entry.type !== "assistant") continue;
    if (entry.isMeta) continue;
    const content = entry.message?.content;
    if (typeof content === "string" && LOCAL_COMMAND.test(content)) continue;
    const ts = Date.parse(entry.timestamp ?? "");
    if (!Number.isFinite(ts)) continue;
    // Entries are in time order, so the newest conversation entry decides.
    return ts <= saved + TOLERANCE_MS;
  }
  return true;
}

/** Idle past the cache lifetime minus the margin: the notice shows from here. */
export const isCold = (idleMinutes: number, ttlMinutes: number, marginMinutes: number) => idleMinutes > ttlMinutes - marginMinutes;

/** The line T3 Code puts before a message sent through its tools, and the blank line after it. */
const T3_PREFIX = /^\[T3 Code: [^\]\n]*\]\n\n?/;
export const stripT3Prefix = (prompt: string) => prompt.replace(T3_PREFIX, "");

/** Tags Claude Code wraps around turns it sends itself: background task reports, teammate, agent, session and channel messages. */
const HARNESS_TAG = /^\s*<(task-notification|teammate-message|agent-message|cross-session-message|channel|scheduled-task|local-command-|system-reminder)[\s>]/;

/**
 * Whether a person typed the prompt. UserPromptSubmit also runs for /loop and scheduled wakeups,
 * background task reports and messages from other sessions; blocking those would lose them.
 * Without a `source` (older Claude Code), a prompt that starts with a harness tag counts as machine-sent.
 * In a T3 Code session (`entrypoint` t3-code), an "sdk" prompt without T3's tools prefix counts as typed.
 */
export function typedByUser(source: string | undefined, prompt: string, entrypoint?: string): boolean {
  // T3 Code runs Claude through the Agent SDK, so a prompt typed in its composer arrives as "sdk".
  // Messages sent through T3's tools (other agents, scripts) carry the T3 prefix line and are not typed.
  if (source === "sdk" && entrypoint === "t3-code") return !T3_PREFIX.test(prompt) && !HARNESS_TAG.test(prompt);
  if (source !== undefined) return source === "user";
  return !HARNESS_TAG.test(prompt);
}

export interface ColdPromptInput {
  /** RECAP_BLOCK_COLD is 1. */
  block: boolean;
  context: number;
  idleMin: number;
  idleMinutes: number;
  ttlMinutes: number;
  marginMinutes: number;
  recapCurrent: boolean;
  /** The pane or thread record names this session with a recap /clear would load (see recordReady in previous.ts). The notice names /clear only then. */
  paneReady: boolean;
  /** A person typed the prompt (see typedByUser). */
  fromUser: boolean;
  prompt: string;
}

export type ColdPrompt =
  | { action: "none" }
  | { action: "notice"; message: string }
  | { action: "block"; reason: string }
  | { action: "marker"; context: string };

/**
 * None while warm; the notice from the margin before the cache lifetime ends. A block only when
 * blocking is on, a person typed the prompt, the cache has expired, the recap is current and
 * /clear would load it.
 */
export function coldPrompt(i: ColdPromptInput): ColdPrompt {
  if (i.context < i.idleMin || !isCold(i.idleMinutes, i.ttlMinutes, i.marginMinutes)) return { action: "none" };
  const idle = `${Math.round(i.idleMinutes)} min idle`;
  const size = `${Math.round(i.context / 1000)}k tokens`;
  const text = stripT3Prefix(i.prompt);
  if (i.block && i.fromUser && text.trimStart().startsWith(MARKER)) {
    return { action: "marker", context: `The prompt starts with "${MARKER}". That is a marker for the recap hook, telling it to send the prompt to a cold cache. Ignore the marker.` };
  }
  const expired = i.idleMinutes > i.ttlMinutes;
  if (!i.block || !i.fromUser || !expired || !i.recapCurrent || !i.paneReady) {
    // Point at /clear only when it would load the recap here.
    const clear = i.paneReady ? " /clear resumes from the recap instead." : "";
    return { action: "notice", message: `recap: the cache is cold (${idle}) and this session holds ${size}. This prompt re-caches all of it.${clear}` };
  }
  return {
    action: "block",
    reason: `recap: prompt not sent. The cache is cold (${idle}) and this session holds ${size}, so this prompt would re-cache all of it. ` +
      `Run /clear to start a new session from the recap, then send the prompt again. ` +
      `To send it here anyway, start it with ${MARKER} (the marker reaches the model too; a hook cannot remove it).\n\nYour prompt:\n${text}`,
  };
}
