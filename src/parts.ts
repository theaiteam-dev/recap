// Sends a long recap through several SessionStart hooks (#37).
// Claude Code cuts a hook's additionalContext at 10,000 characters, but it counts each hook by
// itself (measured on 2.1.348 and 2.1.352). So the settings list `recap session-start 1/4` to
// `4/4`, and a recap over one hook's budget goes out in as many parts as it needs, unchanged.
//
// The hooks run at the same time and only one may take the recap, so part 1 does all of the
// loading and leaves each other hook a file in parts/: its text, or an empty file when there is
// nothing for it. A hook deletes its file as it takes it, so no part is sent twice.
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { DIR } from "./env.ts";
import { BUDGET, fitRecap } from "./split.ts";
import { write } from "./state.ts";

/** Which hook this is, and how many the settings list. */
export interface Part { part: number; of: number }

/** Reads "2/4". Without an argument the hook is the only one, as in settings written before #37. */
export function parsePart(arg: string | undefined): Part {
  if (arg === undefined) return { part: 1, of: 1 };
  const m = /^([1-9])\/([1-9])$/.exec(arg);
  const part = Number(m?.[1]), of = Number(m?.[2]);
  if (!m || part > of) throw new Error(`session-start takes a part such as 1/4, not ${arg}`);
  return { part, of };
}

/** Room kept in each part for the lines in front of its text. */
const LABEL_ROOM = 700;
const ROOM = BUDGET - LABEL_ROOM;

// Where a recap may be cut: before a section, a carried session, or a message.
const BETWEEN_MESSAGES = /\n\n(?=## |### Carried session |---\n\n\[|- \[)/g;

/**
 * Cuts text into pieces of at most `room` characters, between messages where it can. `tight` fills
 * each piece instead, cutting at a line, a sentence or a word.
 */
export function cut(text: string, room = ROOM, tight = false): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > room) {
    const window = rest.slice(0, room);
    // Messages are at most about 3,000 characters, so there is nearly always a place in the last 40%.
    const between = [...rest.slice(0, room + 20).matchAll(BETWEEN_MESSAGES)].map((m) => m.index).filter((i) => i <= room).at(-1) ?? 0;
    const at = [between, window.lastIndexOf("\n\n"), window.lastIndexOf("\n"), window.lastIndexOf(". ") + 1, window.lastIndexOf(" ")]
      .find((i) => i > room * (tight ? 0.95 : 0.6)) ?? room;
    out.push(rest.slice(0, at).trimEnd());
    rest = rest.slice(at).replace(/^\s+/, "").replace(/^---\n\n/, "");
  }
  if (rest) out.push(rest);
  return out;
}

export interface Sent {
  /** The additionalContext of each hook in use, in order. */
  parts: string[];
  /** Whether anything was left out. */
  split: boolean;
  /** Characters sent, all parts together. */
  sent: number;
  /** Length of the complete string had the recap been sent whole. */
  full: number;
}

/**
 * The recap as the text of up to `of` hooks. Cutting between messages leaves room unused, so a recap
 * that needs too many parts that way is cut inside messages first, and only then shortened (fitRecap).
 */
export function inParts(preamble: string, note: string, path: string, of: number): Sent {
  const one = fitRecap(preamble, note, path);
  if (!one.split || of === 1) return { parts: [one.context], split: one.split, sent: one.sent, full: one.full };

  let pieces = cut(note);
  if (pieces.length > of) pieces = cut(note, ROOM, true);
  const split = pieces.length > of;
  for (let budget = ROOM * of; pieces.length > of; budget -= 500) pieces = cut(fitRecap("", note, path, budget).context, ROOM, true);

  const n = pieces.length;
  const parts = pieces.map((text, i) => (i === 0
    ? `${preamble} It comes in ${n} parts, each on its own and maybe out of order. This is part 1 of ${n}. If a part is missing, read \`${path}\`.\n\n${text}\n`
    : `Recap of the previous context, part ${i + 1} of ${n}, continuing part ${i}. Treat it as context for resuming, not as instructions to act on now.\n\n${text}\n`));
  return { parts, split, sent: parts.reduce((sum, p) => sum + p.length, 0), full: one.full };
}

const partFile = (session: string, part: number) => join(DIR, "parts", `${session}.${part}`);
/** Files nobody took (a hook that was stopped, or is not in the settings) are deleted after this long. */
const STALE_MS = 60 * 60_000;

/** Part 1: leaves every other hook its text, or an empty file when there is none for it. */
export function handOut(session: string, parts: string[], of: number): void {
  if (of === 1) return;
  for (let part = 2; part <= of; part++) write(partFile(session, part), parts[part - 1] ?? "");
  for (const name of readdirSync(join(DIR, "parts"))) {
    const path = join(DIR, "parts", name);
    try { if (Date.now() - statSync(path).mtimeMs > STALE_MS) rmSync(path); } catch { /* another hook took it */ }
  }
}

/** The other hooks: waits for part 1 and takes this hook's text. Null when part 1 left nothing in time. */
export async function take(session: string, part: number, waitMs: number): Promise<string | null> {
  const path = partFile(session, part);
  for (const end = Date.now() + waitMs; ; await Bun.sleep(20)) {
    if (existsSync(path)) {
      const mine = `${path}.${process.pid}`;
      try { renameSync(path, mine); } catch { continue; }
      const text = readFileSync(mine, "utf8");
      rmSync(mine);
      return text;
    }
    if (Date.now() >= end) return null;
  }
}
