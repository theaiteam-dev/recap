// When the Stop hook schedules a trigger, and what the idle notice says.
// Pure functions of the session's numbers and the clock, so tests need no timer or herdr.

/** Minutes before the cache lifetime ends at which the cache is treated as cold. */
export const MARGIN_MIN = 5;

export interface Timer { reason: "size" | "idle"; delaySeconds: number }
/** A timer to schedule, or none. `skip` says why an idle session got no timer. */
export interface Plan { timer: Timer | null; skip?: string }

export interface PlanInput {
  context: number;
  lastCallAt: string;
  ttlMinutes: number;
  now: number;
  /** Context at which a session is cleared as soon as its turn ends. */
  size: number;
  /** Context above which an idle session is cleared before its cache expires. */
  idleMin: number;
}

/** Minutes until the cache written by the last call expires. Negative once it has. */
export function minutesLeft(lastCallAt: string, ttlMinutes: number, now: number): number {
  return ttlMinutes - (now - Date.parse(lastCallAt)) / 60_000;
}

/**
 * Size: 5 s after the turn. Idle: MARGIN_MIN minutes before the 1-hour cache expires.
 * An idle trigger whose time has already passed is not scheduled: firing at once would
 * notify or clear a cache that is cold or about to be, and the prompt hook covers a cold cache.
 */
export function plan(p: PlanInput): Plan {
  if (p.context >= p.size) return { timer: { reason: "size", delaySeconds: 5 } };
  const last = Date.parse(p.lastCallAt);
  if (p.context < p.idleMin || p.ttlMinutes < 60 || !Number.isFinite(last)) return { timer: null };
  const left = minutesLeft(p.lastCallAt, p.ttlMinutes, p.now);
  if (left <= 0) return { timer: null, skip: "cache already expired" };
  if (left <= MARGIN_MIN) return { timer: null, skip: "idle trigger time already passed" };
  return { timer: { reason: "idle", delaySeconds: (left - MARGIN_MIN) * 60 } };
}

/**
 * The idle trigger's notice, from the minutes left when it fires, not the planned margin.
 * A timer can fire late (a suspended machine, a slow herdr), so once the cache has expired the
 * notice says so instead of counting down.
 */
export function idleNotice(lastCallAt: string, ttlMinutes: number, now: number, size: string): string {
  const left = minutesLeft(lastCallAt, ttlMinutes, now);
  if (!(left > 0)) return `Cache has expired at ${size}. The next prompt re-caches all of it; /clear resumes from the recap instead.`;
  return `Cache expires in ${Math.ceil(left)} min at ${size}. /clear resumes from the recap.`;
}
