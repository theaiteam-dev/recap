// Fits the loaded recap under Claude Code's hook output cap (#25).
// Claude Code replaces any additionalContext over 10,000 characters with its file path and a
// 2,000-character preview, and does not ask the model to read the file. So the loader sends the
// recap whole when the complete string fits in BUDGET, and otherwise builds the inline part
// itself, in this order: the header (working directory, branch, transcript, first request), the
// session state (git, last test or build, files edited, work not reported finished, issues and
// pull requests opened), then the messages (#37): the user's first request, the newest message and
// the newest reply, the user's newest message, the reply before the newest, the user's other
// messages, the agent's other replies. The last two go newest first. A message that does not fit is
// passed over, and a line marks each place where messages were left out. Then the files read, then
// the blocks carried from earlier sessions (#28), newest first, whole blocks only, while they fit.
// A last line points at the full recap and says when the newest left-out message was sent.

import { CARRY_HEADING } from "./note.ts";

/** The label line of a block in the carried section (src/carry.ts): the session it came from and when it ended. */
export const CARRIED_BLOCK = /^### Carried session (\S+), ended (.+)$/;

/** The blocks of a carried section's body (the text after its heading), each starting with its label line. */
export function carriedBlocks(body: string): string[] {
  const blocks: string[][] = [];
  for (const line of body.split("\n")) {
    if (CARRIED_BLOCK.test(line)) blocks.push([]);
    blocks[blocks.length - 1]?.push(line);
  }
  return blocks.map((b) => b.join("\n").trim());
}

/** The most characters sent: under the 10,000 cap with room to spare. */
export const BUDGET = 9500;

export interface Fitted {
  /** The complete additionalContext string. */
  context: string;
  split: boolean;
  /** context.length. */
  sent: number;
  /** Length of the complete string had the recap been sent whole. */
  full: number;
  /** Stamp of the newest message left out ("2026-12-16 10:05Z"), when any was. */
  leftOutFrom?: string;
}

interface Section { heading: string; body: string }
interface Message { ts: string; who: "User" | "You"; text: string; order: number }

const USER_HEADING = "## The user's last";
const ASSISTANT_HEADING = "## Your last";
const STATE_HEADINGS = [
  "## Repository state",
  "## Last test or build",
  "## Started and not reported finished",
  "## Files edited",
  "## Issues and pull requests",
];
const LOW_HEADINGS = ["## Files read"];
/** Every heading buildNote writes (src/note.ts). */
const HEADINGS = ["## The user's first request", USER_HEADING, ASSISTANT_HEADING, ...STATE_HEADINGS, ...LOW_HEADINGS];
const STAMP = /^\[(\d{4}-\d\d-\d\d \d\d:\d\dZ|no time)\] /;

/** Splits the note at the headings buildNote writes, ignoring ``` blocks (git status starts with "## "). */
function sections(note: string): { head: string; sections: Section[] } {
  const parts: string[][] = [[]];
  let fenced = false;
  let inAssistant = false; // the assistant section comes late, and its messages may hold "## " lines of their own
  let inCarried = false; // the carried section is last and holds whole recaps, with their own headings
  for (const line of note.split("\n")) {
    if (line.startsWith("```")) fenced = !fenced;
    // A recap's own part never holds this exact line (src/carry.ts indents it), so it is the carried section.
    if (!inCarried && line === CARRY_HEADING) {
      parts.push([]);
      inCarried = true;
    } else if (!fenced && !inAssistant && !inCarried && HEADINGS.some((h) => line.startsWith(h))) {
      parts.push([]);
      inAssistant = line.startsWith(ASSISTANT_HEADING);
    }
    parts[parts.length - 1]!.push(line);
  }
  const [head, ...rest] = parts.map((p) => p.join("\n"));
  return { head: head!, sections: rest.map((p) => ({ heading: p.split("\n", 1)[0]!, body: p })) };
}

function messages(secs: Section[]): Message[] {
  const out: Message[] = [];
  let order = 0;
  for (const s of secs) {
    if (s.heading.startsWith(USER_HEADING)) {
      for (const line of s.body.split("\n")) {
        if (!line.startsWith("- [")) continue;
        const m = STAMP.exec(line.slice(2));
        if (m) out.push({ ts: m[1]!, who: "User", text: line.slice(2 + m[0].length), order: order++ });
      }
    } else if (s.heading.startsWith(ASSISTANT_HEADING)) {
      const body = s.body.slice(s.body.indexOf("\n") + 1).trim();
      for (const item of body.split(/\n\n---\n\n(?=\[(?:\d{4}-|no time))/)) {
        const m = STAMP.exec(item);
        if (m) out.push({ ts: m[1]!, who: "You", text: item.slice(m[0].length).trimEnd(), order: order++ });
      }
    }
  }
  // Time order; within the same minute the user's message comes before the reply.
  const key = (m: Message) => (m.ts === "no time" ? "" : m.ts);
  return out.sort((a, b) => key(a).localeCompare(key(b)) || (a.who === b.who ? a.order - b.order : a.who === "User" ? -1 : 1));
}

/** The kept messages in time order, with a line where messages between or before them were left out. */
function renderMessages(kept: Message[], all: Message[]): string {
  if (!kept.length) return "";
  const items: string[] = [];
  let left = 0;
  const gap = () => { if (left) items.push(`[${left} message${left === 1 ? "" : "s"} left out here]`); left = 0; };
  for (const m of all) {
    if (!kept.includes(m)) { left++; continue; }
    gap();
    items.push(`[${m.ts}] ${m.who}: ${m.text}`);
  }
  gap();
  return `## The most recent messages, oldest first\n\n${items.join("\n\n---\n\n")}\n`;
}

/** `leftOut`: names of the sections and carried blocks left out, as the pointer line gives them. */
function pointer(path: string, leftOutFrom: string | undefined, leftOut: string[]): string {
  const from = leftOutFrom ? ` Read it if you need the messages left out here, the newest from ${leftOutFrom}` : " Read it if you need more detail";
  const secs = leftOut.length ? `, or the sections left out here: ${leftOut.join("; ")}` : "";
  return `Older detail is in \`${path}\`.${from}${secs}.`;
}

/** How the pointer line names a carried block: "carried session <id> (ended <time>)". */
function blockName(block: string): string {
  const m = CARRIED_BLOCK.exec(block.split("\n", 1)[0]!);
  return m ? `carried session ${m[1]} (ended ${m[2]})` : "a carried session";
}

function clipTo(text: string, n: number): string {
  const mark = " …[clipped]";
  return text.length <= n ? text : `${text.slice(0, Math.max(0, n - mark.length))}${mark}`;
}

/**
 * The additionalContext for a loaded recap: `${preamble}\n\n${note}` when that fits in `budget`
 * characters, otherwise a shortened recap that does, ending with a line that names `path`.
 */
export function fitRecap(preamble: string, note: string, path: string, budget = BUDGET): Fitted {
  const whole = `${preamble}\n\n${note}`;
  if (whole.length <= budget) return { context: whole, split: false, sent: whole.length, full: whole.length };

  const { head, sections: secs } = sections(note);
  const first = secs.filter((s) => s.heading.startsWith("## The user's first request"));
  const state = STATE_HEADINGS.flatMap((h) => secs.filter((s) => s.heading.startsWith(h)));
  // Lowest priority: files read, then each block carried from earlier sessions, newest first.
  const low = LOW_HEADINGS.flatMap((h) => secs.filter((s) => s.heading.startsWith(h)));
  const carried = secs.filter((s) => s.heading === CARRY_HEADING);
  const blocks = carried.flatMap((s) => carriedBlocks(s.body.slice(s.body.indexOf("\n") + 1)));
  let all = messages(secs);
  // The first request has its own section only when it is older than the last ten messages. In a
  // shorter thread it is among them, and is kept there.
  const firstTyped = first.length ? undefined : all.find((m) => m.who === "User" && !m.text.startsWith("/"));
  const must = firstTyped ? [firstTyped] : [];
  const known = new Set([...first, ...state, ...low, ...carried]);
  const other = secs.filter((s) => !known.has(s) && !s.heading.startsWith(USER_HEADING) && !s.heading.startsWith(ASSISTANT_HEADING));

  const build = (st: Section[], kept: Message[], lw: Section[], cb: string[] = [], among = all) => {
    const dropped = among.filter((m) => !kept.includes(m));
    const leftOutFrom = dropped.length ? dropped[dropped.length - 1]!.ts : undefined;
    const leftOut = [
      ...[...state, ...low, ...other].filter((s) => !st.includes(s) && !lw.includes(s)).map((s) => s.heading.replace(/^## /, "")),
      ...blocks.filter((b) => !cb.includes(b)).map(blockName),
    ];
    const carriedText = cb.length ? `${CARRY_HEADING}\n\n${cb.join("\n\n")}` : "";
    const body = [head.trimEnd(), ...first.map((s) => s.body.trimEnd()), ...st.map((s) => s.body.trimEnd()), renderMessages(kept, among).trimEnd(), ...lw.map((s) => s.body.trimEnd()), carriedText]
      .filter(Boolean).join("\n\n");
    const context = `${preamble}\n\n${body}\n\n${pointer(path, leftOutFrom, leftOut)}\n`;
    return { context, leftOutFrom };
  };
  const fits = (r: { context: string }) => r.context.length <= budget;

  // The state, dropping sections from the least needed end until the header and state fit.
  let st = [...state];
  while (st.length && !fits(build(st, must, []))) st = st.slice(0, -1);

  // The messages, by what the next turn is most likely to need (#37). One that does not fit is passed over.
  let kept: Message[] = [...must];
  const add = (m: Message | undefined) => {
    if (!m || kept.includes(m)) return;
    const next = all.filter((x) => x === m || kept.includes(x));
    if (fits(build(st, next, []))) kept = next;
  };
  const newestFirst = [...all].reverse();
  const [reply, replyBefore] = newestFirst.filter((m) => m.who === "You");
  /** Adds the start of a message that does not fit whole, when there is room for more than `min` characters of it. */
  const addStart = (m: Message | undefined, min: number) => {
    if (!m || kept.includes(m)) return;
    const at = all.indexOf(m);
    const withText = (text: string) => { const c = [...all]; c[at] = { ...m, text }; return c; };
    const empty = withText("");
    const room = budget - build(st, empty.filter((x, i) => i === at || kept.includes(x)), [], [], empty).context.length;
    if (room <= min) return;
    all = withText(clipTo(m.text, room));
    kept = all.filter((x, i) => i === at || kept.includes(x));
  };
  // The newest message and the newest reply, as much of them as there is room for.
  for (const m of [newestFirst[0], reply]) { add(m); addStart(m, 200); }
  // The user's newest message and the reply before the newest one, which often holds work still open.
  add(newestFirst.find((m) => m.who === "User"));
  add(replyBefore);
  for (const m of newestFirst) if (m.who === "User") add(m);
  // A reply opens with its result, so the start of a long one is worth more than an older one.
  addStart(replyBefore, 500);
  for (const m of newestFirst) if (m.who === "You") add(m);

  // Then the files read, if there is room.
  let lw: Section[] = [];
  for (const s of low) if (fits(build(st, kept, [...lw, s]))) lw = [...lw, s];
  // Then the carried blocks, newest first, while whole blocks fit: an older block never goes in without the newer ones.
  let cb: string[] = [];
  for (const b of blocks) {
    if (!fits(build(st, kept, lw, [...cb, b]))) break;
    cb = [...cb, b];
  }

  let { context, leftOutFrom } = build(st, kept, lw, cb);
  if (context.length > budget) {
    // Only the header and the pointer are left, and they do not fit: cut the header.
    const tail = `\n\n${pointer(path, leftOutFrom, [])}\n`;
    context = `${clipTo(context.slice(0, context.length - tail.length), budget - tail.length)}${tail}`;
  }
  const full = whole.length;
  return { context, split: true, sent: context.length, full, ...(leftOutFrom ? { leftOutFrom } : {}) };
}
