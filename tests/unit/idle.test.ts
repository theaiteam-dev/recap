import "../setup.ts"; // first: isolates the test from live data and real CLIs, from any directory
import { expect, test } from "bun:test";
import { idleNotice, minutesLeft, plan } from "../../src/idle.ts";
import { outcomeName } from "../../src/ledger.ts";

const NOW = Date.parse("2026-12-15T22:55:33.540Z");
const minutesAgo = (m: number) => new Date(NOW - m * 60_000).toISOString();
const base = { context: 150_000, ttlMinutes: 60, now: NOW, size: 200_000, idleMin: 100_000 };

test("a last call older than the cache lifetime gets no timer", () => {
  // The 2026-12-15 case: the Stop hook read a last call 64 minutes old and scheduled -539 s.
  const p = plan({ ...base, lastCallAt: minutesAgo(64) });
  expect(p.timer).toBeNull();
  expect(p.skip).toBe("cache already expired");
});

test("a due time in the past with the cache still warm gets no timer", () => {
  const p = plan({ ...base, lastCallAt: minutesAgo(57) });
  expect(p.timer).toBeNull();
  expect(p.skip).toBe("idle trigger time already passed");
});

test("a due time in the future gets an idle timer at 5 minutes before the cache expires", () => {
  const p = plan({ ...base, lastCallAt: minutesAgo(10) });
  expect(p.skip).toBeUndefined();
  expect(p.timer).toEqual({ reason: "idle", delaySeconds: 45 * 60 });
});

test("the size trigger fires 5 s after the turn whatever the call time", () => {
  expect(plan({ ...base, context: 200_000, lastCallAt: minutesAgo(10) }).timer).toEqual({ reason: "size", delaySeconds: 5 });
  expect(plan({ ...base, context: 250_000, lastCallAt: minutesAgo(90) }).timer).toEqual({ reason: "size", delaySeconds: 5 });
});

test("small contexts, the 5-minute cache and a missing call time get no timer and no skip", () => {
  for (const p of [
    plan({ ...base, context: 99_999, lastCallAt: minutesAgo(10) }),
    plan({ ...base, ttlMinutes: 5, lastCallAt: minutesAgo(1) }),
    plan({ ...base, lastCallAt: "" }),
    plan({ ...base, lastCallAt: "not a date" }),
  ]) expect(p).toEqual({ timer: null });
});

test("minutes left counts down from the last call and goes negative once the cache has expired", () => {
  expect(minutesLeft(minutesAgo(55), 60, NOW)).toBe(5);
  expect(minutesLeft(minutesAgo(69), 60, NOW)).toBe(-9);
});

test("the idle notice never says the cache expires in zero or fewer minutes", () => {
  const texts = [0, 30, 54.5, 55, 59, 59.9, 60, 60.1, 64, 69, 300].map((ago) => idleNotice(minutesAgo(ago), 60, NOW, "185k tokens"));
  for (const t of texts) expect(t).not.toMatch(/expires in (0|-\d+)/);
  expect(texts[3]).toBe("Cache expires in 5 min at 185k tokens. /clear resumes from the recap.");
  expect(texts[5]).toBe("Cache expires in 1 min at 185k tokens. /clear resumes from the recap.");
  expect(texts[6]).toBe("Cache has expired at 185k tokens. The next prompt re-caches all of it; /clear resumes from the recap instead.");
  expect(texts[9]).toBe(texts[6]);
});

test("old ledger outcomes for a user who came back read as the new name", () => {
  expect(outcomeName("turn in progress")).toBe("user returned");
  expect(outcomeName("superseded")).toBe("user returned");
  expect(outcomeName("user returned")).toBe("user returned");
  expect(outcomeName("notify only")).toBe("notify only");
});
