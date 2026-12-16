// Whether the recap is ready to clear to: the one line the recap-note mod shows under the prompt.
// Pure functions with no Node or engine imports, so the mod (which may import only files under its
// own folder) and the recap command (src/status.ts re-exports this file) run the same code.

/** The fields of sessions/<id>.json (SessionState in src/state.ts) that the line reads. */
export interface RecapState {
  /** The session the state belongs to (absent in hand-made fixtures). */
  sessionId?: string;
  context: number;
  lastCallAt: string;
  ttlMinutes: number;
  updatedAt: string;
  /** Rises every Stop; 0 when the session has not ended a turn since it started from a clear. */
  seq: number;
  /** Background jobs started and not reported back when the recap was written. */
  pending?: number;
  /** The herdr pane the session runs in, "" outside herdr. */
  pane?: string;
  /** The T3 Code thread the session runs in, "" or absent outside T3. */
  thread?: string;
}

export type ReadinessName = 'none' | 'running' | 'behind' | 'waiting' | 'current' | 'expiring' | 'cold'

export interface Readiness { name: ReadinessName; line: string }

export interface ReadinessInput {
  /** The session's state file, or null when there is none (no turn ended yet, or the session was skipped). */
  state: RecapState | null;
  /** Live context in tokens; the state's context when not given. */
  context?: number | undefined;
  /** Time of the last turn entry in the transcript (see turnEntries), in ms. */
  lastEntryAt?: number | undefined;
  /** Time of the last user turn entry in the transcript: a prompt, a tool result, an interruption (see turnEntries), in ms. */
  lastUserEntryAt?: number | undefined;
  /**
   * The session the pane or thread record names (panes/<recordKey>.json), when it was read. When it
   * names another session, /clear here loads that session's recap or none, so the line does not
   * promise this one. Undefined: not read, the line keeps the promise.
   */
  recordSession?: string | undefined;
  /** True while a turn runs: the recap is written when it ends. */
  busy?: boolean | undefined;
  /** When the prompt cache expires, in ms, if the caller knows it better than the state does. */
  cacheExpiresAt?: number | undefined;
  now: number;
  /**
   * Whether this session runs in a herdr pane or a T3 thread (from its environment). Used when there
   * is no state file yet: false means no line, since /clear loads nothing there. Undefined: assume yes.
   */
  inPaneOrThread?: boolean | undefined;
  /** The line shows only at or above this context. */
  idleMin: number;
  /** Minutes before expiry at which the cache counts as about to expire. */
  marginMin?: number;
  /** How much later than the recap an assistant entry may be and still count as the saved turn, in ms. */
  toleranceMs?: number;
}

/** Slack between the Stop hook's state write and the saved turn's last assistant entry, in ms. */
export const TOLERANCE_MS = 2000

type Env = Record<string, string | undefined>

/**
 * Whether the session runs in a T3 Code thread. T3 can itself run inside a herdr pane, and then
 * every thread shares the pane's HERDR_PANE_ID, so the thread wins over the pane.
 */
export const inT3 = (env: Env): boolean => env.CLAUDE_CODE_ENTRYPOINT === 't3-code' || Boolean(env.T3CODE_THREAD_ID)

const safe = (key: string) => key.replace(/[^A-Za-z0-9_.-]/g, '_')
export const threadKey = (thread: string): string => safe(`t3--${thread}`)

/**
 * The record key for the place the session runs (panes/<key>.json): the T3 Code thread, else the
 * herdr pane (pane ids repeat across herdr sessions, so the key carries both), else "" (no timer).
 * The hooks (paneKey in src/state.ts) and the mod both use this.
 */
export function recordKey(env: Env): string {
  if (inT3(env)) return env.T3CODE_THREAD_ID ? threadKey(env.T3CODE_THREAD_ID) : ''
  const pane = env.HERDR_PANE_ID
  return pane ? safe(`${env.HERDR_SESSION ?? 'default'}--${pane}`) : ''
}

/** Local time as HH:MM. */
export const clockTime = (ms: number): string => {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/**
 * Whether a turn is running, from the session's status. "waiting" (a permission prompt or a
 * question to the user) is part of a running turn, so anything but "idle" counts; no status, not.
 */
export const isTurnRunning = (status: string | undefined): boolean => status !== undefined && status !== 'idle'

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/**
 * Whether the state was written outside a herdr pane and a T3 thread. /clear loads no recap
 * there (the loader keys on the pane or thread), so the line would promise what does not happen.
 */
const nowhere = (state: RecapState) => state.pane === '' && !state.thread

/**
 * The recap's readiness for this session, or null when context is under the idle minimum or the
 * session runs outside a herdr pane and a T3 thread.
 */
export function readiness(input: ReadinessInput): Readiness | null {
  const { state, now, idleMin } = input
  const context = input.context ?? state?.context ?? 0
  if (context < idleMin) return null
  if (state && nowhere(state)) return null
  if (!state && input.inPaneOrThread === false) return null
  const margin = input.marginMin ?? 5
  if (input.busy) return { name: 'running', line: 'recap updates when this turn ends' }
  if (!state || state.seq < 1 || !state.updatedAt) return { name: 'none', line: 'no recap for this session' }
  const updated = Date.parse(state.updatedAt)
  if (uncovered(input, updated, input.toleranceMs)) {
    return { name: 'behind', line: 'recap one turn behind: last turn interrupted' }
  }
  const pending = state.pending ?? 0
  if (pending > 0) return { name: 'waiting', line: `recap waiting on ${plural(pending, 'background job')}` }

  const expires = input.cacheExpiresAt
    ?? (state.lastCallAt ? Date.parse(state.lastCallAt) + state.ttlMinutes * 60_000 : Number.NaN)
  const left = (expires - now) / 60_000
  const other = input.recordSession !== undefined && state.sessionId !== undefined && input.recordSession !== state.sessionId
  const elsewhere = "this pane's recap belongs to another session"
  if (!(left > 0)) return { name: 'cold', line: `cache cold · ${other ? elsewhere : '/clear resumes from the recap'}` }
  // Rounded up, so a cache with seconds left reads "1 min", never 0 or less.
  const minutes = Math.max(1, Math.ceil(left))
  if (left <= margin) return { name: 'expiring', line: `cache expires in ${minutes} min · ${other ? elsewhere : '/clear now resumes from the recap'}` }
  return {
    name: 'current',
    line: `recap current (turn ended ${clockTime(updated)}) · ${Math.round(context / 1000)}k · cache warm, ${minutes} min left`,
  }
}

/** The newest turn entries in a transcript (see turnEntries), in ms. */
export interface TurnEntries { lastEntryAt?: number | undefined; lastUserEntryAt?: number | undefined }

/**
 * Whether the transcript holds conversation the recap written at `updated` does not cover. A user
 * entry (a typed prompt, an interruption marker) newer than the recap is a new turn whatever its
 * age. An assistant entry counts only past the tolerance: Claude Code can write the saved turn's
 * last reply just after the Stop hook read the transcript. An interrupted turn runs no Stop hook.
 */
export function uncovered(e: TurnEntries, updated: number, toleranceMs = TOLERANCE_MS): boolean {
  if (e.lastUserEntryAt !== undefined && e.lastUserEntryAt > updated) return true
  return e.lastEntryAt !== undefined && e.lastEntryAt > updated + toleranceMs
}

/**
 * The times of the last entry in a transcript's text that belongs to a turn, and of the last such
 * user entry. A turn entry is a main-thread assistant message, or a user message that is not a
 * local command (/note, /model and the like write those without a turn), a bash-mode command
 * (! in the prompt) or its output, or the /compact summary. Takes the tail of the file; a cut
 * first line is skipped. A field is absent when no such entry is found.
 */
export function turnEntries(text: string): TurnEntries {
  const found: TurnEntries = {}
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) continue
    let o: {
      type?: string; isSidechain?: boolean; isMeta?: boolean; isCompactSummary?: boolean;
      timestamp?: string; message?: { content?: unknown }
    }
    try { o = JSON.parse(line) } catch { continue }
    if (o.isSidechain || o.isMeta || o.isCompactSummary || (o.type !== 'user' && o.type !== 'assistant')) continue
    if (o.type === 'user' && isOutsideTurn(o.message?.content)) continue
    const at = Date.parse(o.timestamp ?? '')
    if (!Number.isFinite(at)) continue
    found.lastEntryAt ??= at
    if (o.type === 'user') { found.lastUserEntryAt = at; break }
  }
  return found
}

/** The time of the last turn entry in a transcript's text (see turnEntries), or undefined. */
export const lastTurnEntryAt = (text: string): number | undefined => turnEntries(text).lastEntryAt

function isOutsideTurn(content: unknown): boolean {
  const text = typeof content === 'string' ? content
    : Array.isArray(content) ? content.map((b) => (b && typeof b === 'object' && typeof b.text === 'string' ? b.text : '')).join('') : ''
  return /^\s*(<command-name>|<command-message>|<local-command-|<bash-(input|stdout|stderr)>|Caveat:)/.test(text)
}
