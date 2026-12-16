// Whether the recap is ready to clear to: the one line the recap-note mod shows under the prompt.
// Pure functions with no Node or engine imports, so the mod (which may import only files under its
// own folder) and the recap command (src/status.ts re-exports this file) run the same code.

/** The fields of sessions/<id>.json (SessionState in src/state.ts) that the line reads. */
export interface RecapState {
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
  /** Time of the last turn entry in the transcript (see lastTurnEntryAt), in ms. */
  lastEntryAt?: number | undefined;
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
  /** How much later than the recap a transcript entry may be and still count as the same turn, in ms. */
  toleranceMs?: number;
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
  if (input.lastEntryAt !== undefined && input.lastEntryAt > updated + (input.toleranceMs ?? 2000)) {
    return { name: 'behind', line: 'recap one turn behind: last turn interrupted' }
  }
  const pending = state.pending ?? 0
  if (pending > 0) return { name: 'waiting', line: `recap waiting on ${plural(pending, 'background job')}` }

  const expires = input.cacheExpiresAt
    ?? (state.lastCallAt ? Date.parse(state.lastCallAt) + state.ttlMinutes * 60_000 : Number.NaN)
  const left = (expires - now) / 60_000
  if (!(left > 0)) return { name: 'cold', line: 'cache cold · /clear resumes from the recap' }
  // Rounded up, so a cache with seconds left reads "1 min", never 0 or less.
  const minutes = Math.max(1, Math.ceil(left))
  if (left <= margin) return { name: 'expiring', line: `cache expires in ${minutes} min · /clear now resumes from the recap` }
  return {
    name: 'current',
    line: `recap current (turn ended ${clockTime(updated)}) · ${Math.round(context / 1000)}k · cache warm, ${minutes} min left`,
  }
}

/**
 * The time of the last entry in a transcript's text that belongs to a turn: a main-thread assistant
 * message, or a user message that is not a local command (/note, /model and the like write those
 * without a turn), a bash-mode command (! in the prompt) or its output, or the /compact summary.
 * Takes the tail of the file; a cut first line is skipped. Undefined when none.
 */
export function lastTurnEntryAt(text: string): number | undefined {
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
    if (Number.isFinite(at)) return at
  }
  return undefined
}

function isOutsideTurn(content: unknown): boolean {
  const text = typeof content === 'string' ? content
    : Array.isArray(content) ? content.map((b) => (b && typeof b === 'object' && typeof b.text === 'string' ? b.text : '')).join('') : ''
  return /^\s*(<command-name>|<command-message>|<local-command-|<bash-(input|stdout|stderr)>|Caveat:)/.test(text)
}
