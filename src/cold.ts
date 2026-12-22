// What the UserPromptSubmit hook does with a prompt sent to a large session whose cache has
// gone cold: nothing, a notice, or (with RECAP_BLOCK_COLD=1) a block that makes no model call.
import { existsSync, readFileSync, statSync } from "node:fs";
import { inT3, turnEntries, uncovered } from "./status.ts";

/** A prompt that starts with this goes through even when blocking is on. */
export const MARKER = "++";

/**
 * Whether the recap on disk covers the whole session: the note exists and the transcript holds no
 * conversation newer than the recap (see uncovered in status.ts, which the mod's status line uses
 * too). A user entry written after the Stop hook saved the state is a new turn, even a second
 * later (an interrupted turn runs no Stop hook); an assistant entry counts only past the 2 s
 * tolerance, since it can be the saved turn's own reply written late. Other entries do not count:
 * Claude Code writes bookkeeping lines between turns, a blocked prompt adds a system line, and a
 * local command (/context) adds isMeta and local-command lines.
 */
export function recapCurrent(notePath: string, transcriptPath: string, updatedAt: string): boolean {
  const saved = Date.parse(updatedAt);
  if (!Number.isFinite(saved) || !existsSync(notePath) || !existsSync(transcriptPath)) return false;
  // Nothing written since the state was saved.
  if (statSync(transcriptPath).mtimeMs <= saved) return true;
  return !uncovered(turnEntries(readFileSync(transcriptPath, "utf8")), saved);
}

/** Idle past the cache lifetime minus the margin: the notice shows from here. */
export const isCold = (idleMinutes: number, ttlMinutes: number, marginMinutes: number) => idleMinutes > ttlMinutes - marginMinutes;

/** The line T3 Code puts before a message sent through its tools, and the blank line after it. */
const T3_PREFIX = /^\[T3 Code: [^\]\n]*\]\n\n?/;
export const stripT3Prefix = (prompt: string) => prompt.replace(T3_PREFIX, "");

/** Tags Claude Code wraps around turns it sends itself: background task reports, teammate, agent, session and channel messages. */
const HARNESS_TAG = /^\s*(?:Another Claude session sent a message:\s*)?<(task-notification|teammate-message|agent-message|cross-session-message|channel|scheduled-task|local-command-|system-reminder)[\s>]/;

/**
 * Whether a person typed the prompt. UserPromptSubmit also runs for /loop and scheduled wakeups,
 * background task reports and messages from other sessions; blocking those would lose them.
 * Without a `source` (older Claude Code), a prompt that starts with a harness tag counts as machine-sent.
 * In a T3 Code session (inT3: CLAUDE_CODE_ENTRYPOINT t3-code or T3CODE_THREAD_ID set, the same
 * rule the record key uses), an "sdk" prompt without T3's tools prefix counts as typed.
 */
export function typedByUser(source: string | undefined, prompt: string, env: Record<string, string | undefined> = {}): boolean {
  // T3 Code runs Claude through the Agent SDK, so a prompt typed in its composer arrives as "sdk".
  // Messages sent through T3's tools (other agents, scripts) carry the T3 prefix line and are not typed.
  if (source === "sdk" && inT3(env)) return !T3_PREFIX.test(prompt) && !HARNESS_TAG.test(prompt);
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
  /**
   * The session runs in a T3 Code thread. The hook never blocks there: blocking cold prompts in
   * T3 is a separate decision. The notice names /clear when paneReady, since /clear typed in T3's
   * composer loads the thread's recap (#12).
   */
  t3?: boolean;
}

export type ColdPrompt =
  | { action: "none" }
  | { action: "notice"; message: string }
  | { action: "block"; reason: string }
  | { action: "marker"; context: string };

/**
 * None while warm; the notice from the margin before the cache lifetime ends. A block only when
 * blocking is on, a person typed the prompt, the cache has expired, the recap is current, /clear
 * would load it, and the session is not in a T3 thread (see `t3`).
 */
export function coldPrompt(i: ColdPromptInput): ColdPrompt {
  if (i.context < i.idleMin || !isCold(i.idleMinutes, i.ttlMinutes, i.marginMinutes)) return { action: "none" };
  const idle = `${Math.round(i.idleMinutes)} min idle`;
  const size = `${Math.round(i.context / 1000)}k tokens`;
  const text = stripT3Prefix(i.prompt);
  const notice = (clear: boolean): ColdPrompt => ({
    action: "notice",
    message: `recap: the cache is cold (${idle}) and this session holds ${size}. This prompt re-caches all of it.${clear ? " /clear resumes from the recap instead." : ""}`,
  });
  if (i.t3) return notice(i.paneReady);
  if (i.block && i.fromUser && text.trimStart().startsWith(MARKER)) {
    return { action: "marker", context: `The prompt starts with "${MARKER}". That is a marker for the recap hook, telling it to send the prompt to a cold cache. Ignore the marker.` };
  }
  const expired = i.idleMinutes > i.ttlMinutes;
  // Point at /clear only when it would load the recap here.
  if (!i.block || !i.fromUser || !expired || !i.recapCurrent || !i.paneReady) return notice(i.paneReady);
  return {
    action: "block",
    reason: `recap: prompt not sent. The cache is cold (${idle}) and this session holds ${size}, so this prompt would re-cache all of it. ` +
      `Run /clear to start a new session from the recap, then send the prompt again. ` +
      `To send it here anyway, start it with ${MARKER} (the marker reaches the model too; a hook cannot remove it).\n\nYour prompt:\n${text}`,
  };
}
