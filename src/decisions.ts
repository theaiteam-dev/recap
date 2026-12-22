// The user's earlier decisions, word for word (#34). Off unless RECAP_DECISIONS=1.
//
// The recap keeps the last ten typed messages. In a long session this module lists what the user
// decided before those. A small model only picks line ids and says which picked ideas are finished;
// the script copies the text, so the list cannot misquote the user. Two calls:
//   pass 1  every line of the older messages, after the text it answers -> the ids worth keeping
//   pass 2  each picked idea, with that text and the agent's reply -> KEEP <kind> or CUT <reason>
// An idea pass 2 does not answer for stays, and so does one "replaced" by nothing later.
//
// No file or process access here; decide.ts runs the model and writes the files.
import { clip, oneLine, stamp, USER_MESSAGES } from "./note.ts";
import type { Said, Session, Typed } from "./transcript.ts";

/** Messages that leave the last ten before the list is made again. */
export const REFRESH = 5;
/** The most characters of older messages shown word for word (all of them until a list exists). */
const VERBATIM_MAX = 20_000;
/** The most of one message, pasted text aside, that is split into lines. */
const MESSAGE_MAX = 20_000;

export type Kind = "RULE" | "OPEN" | "PREF";
export interface Idea { id: string; ts: string; text: string; answers?: string }
export interface Kept extends Idea { kind: Kind }
export interface Cut extends Idea { why: string }
export interface Decisions { kept: Kept[]; cut: Cut[] }

export type Ask = (system: string, input: string) => Promise<string>;

/** `raw`: the text as typed, its number included. `num`: the question it answers. */
interface Line { id: string; msg: number; text: string; raw: string; num?: string | undefined }

/** Typed messages that are not the user's words: another T3 thread's agent, or a scheduled task (withoutT3Note). */
const NOT_THE_USER = /^\[from (T3 thread|a T3 scheduled task)/;

/**
 * Text a person pasted in is not their decision; it is only marked. An opening tag needs a closing
 * tag with its own id, so a tag the user typed does not take their words with it.
 */
export function withoutPaste(text: string): string {
  const open = /<pasted_content(?: id="([^"]*)")?>/g;
  const missing = new Set<string>(); // closing tags known not to come, so each is searched for once
  let out = "";
  let from = 0;
  for (let m = open.exec(text); m; m = open.exec(text)) {
    const close = [...(m[1] === undefined ? [] : [`</pasted_content id="${m[1]}">`]), "</pasted_content>"].find((c) => {
      if (missing.has(c)) return false;
      if (text.indexOf(c, open.lastIndex) >= 0) return true;
      missing.add(c);
      return false;
    });
    if (!close) continue;
    out += `${text.slice(from, m.index)}[pasted text]`;
    from = open.lastIndex = text.indexOf(close, open.lastIndex) + close.length;
  }
  return (out + text.slice(from)).trim();
}

/** "/model opus", but not a message that starts with a file path. */
const SLASH_COMMAND = /^\/[\w:-]+(\s|$)/;

const usersWords = (t: Typed) => !SLASH_COMMAND.test(t.text) && !NOT_THE_USER.test(t.text) && withoutPaste(t.text) !== "[pasted text]";

/** The user's messages older than the ones the recap shows, without slash commands. */
export function olderMessages(s: Session): Typed[] {
  return s.typed.slice(0, -USER_MESSAGES).filter(usersWords);
}

/** The older messages sent after `through`, which the list does not cover. */
export const notCovered = (s: Session, through: string): Typed[] => olderMessages(s).filter((t) => t.ts > through);

/** A line that is only paths or links says nothing by itself. */
const ONLY_LINKS = /^(?:(?:\/|https?:)\S+(?:\s+and)?(?:\s+|$))+$/i;

/** The older messages as lines with ids (`message.line`), with the number of the question a line answers. */
export function splitLines(s: Session): Line[] {
  const older = olderMessages(s);
  // A long message sent twice counts once, the later time. A repeated "yes, do that" answers something else.
  const last = new Map(older.map((t) => [t.text, t]));
  const lines: Line[] = [];
  s.typed.forEach((t, i) => {
    if (!older.includes(t) || (t.text.length >= 40 && last.get(t.text) !== t)) return;
    const text = withoutPaste(t.text).slice(0, MESSAGE_MAX);
    if (ONLY_LINKS.test(text)) return;
    // "1. yes 2) no": mark each number, then split at numbers, sentence ends and line breaks.
    const marked = text.replace(/(^|[.!?]\s+|\n)(\d{1,2})[.:)]\s+/g, (_, lead: string, n: string) => `${lead}\u0001${n}\u0002`);
    let num: string | undefined;
    let k = 0;
    for (const raw of marked.split(/(?=\u0001)|(?<=[.!?])\s+|\n+/)) {
      const head = /^\u0001(\d+)\u0002/.exec(raw);
      if (head) num = head[1];
      const line = raw.replace(/^\u0001\d+\u0002/, "").trim();
      if (!line) continue;
      // "On 5, merge it", "option 2". Not "yes, for 2 weeks".
      const inline = (/^(?:on|for)\s#?(\d{1,2})(?=[:),]|\.?$)/i.exec(line) ?? /\b(?:option|item|number)\s#?(\d{1,2})\b/i.exec(line))?.[1];
      lines.push({ id: `${i + 1}.${++k}`, msg: i, text: line, raw: head ? `${head[1]}. ${line}` : line, num: inline ?? num });
    }
  });
  return lines;
}

/** The numbered item `num` of a reply, or "". */
function numberedItem(text: string, num: string): string {
  const start = new RegExp(`^[ \\t]*(?:#+ |[-*] )?(?:\\*\\*)?${num}[.)]`);
  const next = /^[ \t]*(?:#+ |[-*] )?(?:\*\*)?\d{1,2}[.)] /;
  const lines = text.split("\n");
  // The last list in a reply is the one the user answers.
  let at = lines.length - 1;
  while (at >= 0 && !start.test(lines[at]!)) at--;
  if (at < 0) return "";
  let end = at + 1;
  while (end < lines.length && !next.test(lines[end]!) && !(lines[end] === "" && /^\S/.test(lines[end + 1] ?? ""))) end++;
  return lines.slice(at, end).join("\n").trim().slice(0, 500);
}

/** The part of the agent's text a line answers: the item with its number, else the end of the last reply. */
function answered(before: Said[], num: string | undefined): string {
  const last = before.at(-1);
  const prior = before.at(-2);
  if (!last) return "";
  if (num) for (const said of [last, prior]) { const item = said ? numberedItem(said.text, num) : ""; if (item) return item; }
  // A short last message ("Logged and pushed.") seldom holds the question.
  const lead = last.text.length < 300 && prior ? `...${prior.text.slice(-400)}\n` : "";
  return `${lead}...${last.text.slice(-500)}`;
}

export const PICK = `Below are lines the user typed in a long working session with an AI agent, each with an id, after the part of the agent's message it answers. Find the ideas in the user's lines that may hold something a new session would need: a decision, approval, rejection, preference, constraint, standing rule, permission, assignment of who does what, or something put on hold. Include short answers such as "yes, do that". Pick generously; a second pass filters. Skip plain questions, status notes and one-time merge or deploy orders.
An idea is one line, or several lines in a row from the same message that belong together. Keep a permission with its limit, a decision with its reason or exception, and an answer with the sentence that explains it. Lines about different subjects, or with different (numbers), are different ideas.
Output one idea per line: the id, or first and last id joined by a hyphen, such as 12.3-12.5. Nothing else.`;

export const SORT = `Below are ideas the user typed in a working session, in time order. Each has an id, the part of the conversation it answers, and how the agent replied. Decide what a new session taking over this work must be told.
Output one line per idea, nothing else, in one of these forms:
ID CUT done            a one-time action or request that was carried out and sets no lasting rule or design
ID CUT replaced BY ID2 a later idea in this list changed or cancelled it; ID2 is that later idea
ID CUT talk            a question, a status note or thinking aloud that never became a decision
ID KEEP kind           everything else, and anything you are not sure about
A choice about how something should work is still needed after it is built. Permission limited to one named item is done once used; permission for a whole kind of work still stands. Something put off until later is still needed.
kind is RULE (standing rule, permission or limit), OPEN (decided or put off, and not finished), or PREF (preference or design choice).`;

function pickInput(s: Session, lines: Line[]): string {
  const out: string[] = [];
  let msg = -1;
  let num: string | undefined;
  for (const l of lines) {
    if (l.msg !== msg || (l.num && l.num !== num)) out.push("", `[agent said] ${answered(before(s, l.msg), l.num).slice(-350)}`);
    msg = l.msg; num = l.num;
    out.push(`${l.id} User: ${l.num ? `(${l.num}) ` : ""}${l.text}`);
  }
  return out.join("\n");
}

const before = (s: Session, msg: number) => s.said.filter((a) => a.ts < s.typed[msg]!.ts);

/** The agent's last message before the user's next one. */
function replyTo(s: Session, msg: number): string {
  const next = s.typed[msg + 1]?.ts ?? "9999";
  return s.said.filter((a) => a.ts > s.typed[msg]!.ts && a.ts < next).at(-1)?.text ?? "";
}

/**
 * Pass 1's answer as groups of lines. An unknown id is ignored; a range that is backwards or crosses
 * messages keeps its first line. A group is split where a line is already used or answers another number,
 * so joined text always stood together.
 */
export function parsePicks(out: string, lines: Line[]): Line[][] {
  const at = new Map(lines.map((l, i) => [l.id, i]));
  const used = new Set<string>();
  const groups: Line[][] = [];
  for (const m of out.matchAll(/^[\s*`-]*(\d+\.\d+)(?:[`*]*[ \t]*[-–][ \t]*[`*]*(\d+\.\d+))?/gm)) {
    const a = at.get(m[1]!);
    if (a === undefined) continue;
    let b = at.get(m[2] ?? m[1]!) ?? a;
    if (b < a || lines[a]!.msg !== lines[b]!.msg) b = a;
    let group: Line[] = [];
    for (const l of lines.slice(a, b + 1)) {
      const free = !used.has(l.id);
      if (group.length && (!free || l.num !== group[0]!.num)) { groups.push(group); group = []; }
      if (free) { group.push(l); used.add(l.id); }
    }
    if (group.length) groups.push(group);
  }
  return groups.sort((x, y) => at.get(x[0]!.id)! - at.get(y[0]!.id)!);
}

type Verdict = { kind: Kind } | { why: string };

/** Pass 2's answer by idea. Anything unclear is kept: an idea without a verdict, or replaced by nothing later, or by a mere question. */
export function parseVerdicts(out: string, groups: Line[][]): Verdict[] {
  const said = new Map<string, Verdict>();
  const replaced: { i: number; id: string; by: number }[] = [];
  const TALK = "a question, a status note or thinking aloud";
  const index = (id: string) => groups.findIndex((g) => g.some((l) => l.id === id));
  for (const m of out.matchAll(/^[\s*`-]*(\d+\.\d+)\S*\s+(CUT|KEEP)\s+(\w+)(.*)$/gm)) {
    const i = index(m[1]!);
    if (i < 0) continue;
    const id = groups[i]![0]!.id;
    if (m[2] === "KEEP") said.set(id, { kind: m[3] === "RULE" || m[3] === "OPEN" ? m[3] : "PREF" });
    else if (m[3] === "done" || m[3] === "talk") said.set(id, { why: m[3] === "done" ? "finished" : TALK });
    else if (m[3] === "replaced") replaced.push({ i, id, by: index(/BY\s+(\d+\.\d+)/.exec(m[4]!)?.[1] ?? "") });
  }
  for (const { i, id, by } of replaced) {
    if (by <= i) continue;
    const target = said.get(groups[by]![0]!.id);
    if (target && "why" in target && target.why === TALK) continue;
    said.set(id, { why: `replaced by: ${clip(groups[by]!.map((l) => l.text).join(" "), 200)}` });
  }
  return groups.map((g) => said.get(g[0]!.id) ?? { kind: "PREF" });
}

const ANSWER = /^(yes|yeah|yep|ok|okay|sure|no|nah|go|do|agreed|makes sense|sounds|i like it|let'?s|on \d|we should (fix|stamp|do) (this|that|it)|we can|we will|\d\w?\.)\b/i;
/** Whether a short line says little without the text it answers. */
const needsAnswered = (raw: string, text = raw.replace(/^\d+\. /, "")) => text.length < 100 && (ANSWER.test(text) || (text.length < 60 && /\b(this|that|it|those|these)\b/i.test(text)));

/** Runs both passes over the user's older messages. */
export async function extract(s: Session, ask: Ask): Promise<Decisions> {
  const lines = splitLines(s);
  if (!lines.length) return { kept: [], cut: [] };
  const groups = parsePicks(await ask(PICK, pickInput(s, lines)), lines);
  // A long session with nothing at all to pick is far less likely than an answer that could not be read.
  // As a failure it keeps the last list and the messages word for word.
  if (!groups.length) throw new Error("no line ids in the first answer");
  const ideas = groups.map((g) => ({
    id: g[0]!.id, ts: s.typed[g[0]!.msg]!.ts, text: g.map((l) => l.raw).join(" "),
    context: answered(before(s, g[0]!.msg), g.find((l) => l.num)?.num), reply: replyTo(s, g[0]!.msg).slice(0, 300),
  }));
  const out = await ask(SORT, ideas.map((i) => `[agent said] ${i.context}\n${i.id} User: ${i.text}\n[agent replied] ${i.reply}`).join("\n\n"));
  const verdicts = parseVerdicts(out, groups);
  const result: Decisions = { kept: [], cut: [] };
  ideas.forEach(({ id, ts, text, context }, i) => {
    // A numbered item starts with what it is about; the end of a reply holds the question.
    const answers = needsAnswered(text) && context ? { answers: oneLine(context.startsWith("...") ? `...${context.slice(-160)}` : clip(context, 160)) } : {};
    const v = verdicts[i]!;
    if ("kind" in v) result.kept.push({ id, ts, text, ...answers, kind: v.kind });
    else result.cut.push({ id, ts, text, ...answers, why: v.why });
  });
  return result;
}

const SECTIONS: [Kind, string][] = [
  ["RULE", "## Standing rules, permissions and limits"],
  ["OPEN", "## Decided or put off, not finished"],
  ["PREF", "## Preferences and design choices"],
];

const item = (i: Idea) => `- ${stamp(i.ts)} ${oneLine(i.text)}${i.answers ? ` (answering: "${i.answers}")` : ""}`;

/** The file a new session reads: the list, then every older message the list does not cover, word for word. */
export function renderDecisions(list: Decisions | null, uncovered: Typed[], cutPath: string): string {
  const out = ["# What the user decided earlier in this session", ""];
  if (list) out.push("The user's own words, oldest first in each section. A model picked the lines and a script copied them, so something may be missing.");
  out.push("Where a newer message from the user says otherwise, the newer one holds.", "");
  for (const [kind, heading] of SECTIONS) {
    const ideas = (list?.kept ?? []).filter((k) => k.kind === kind);
    if (ideas.length) out.push(heading, "", ...ideas.map(item), "");
  }
  if (uncovered.length) {
    let shown = uncovered.map((t) => `- ${stamp(t.ts)} ${oneLine(clip(withoutPaste(t.text), VERBATIM_MAX))}`);
    while (shown.length > 1 && shown.join("\n").length > VERBATIM_MAX) shown = shown.slice(1);
    out.push(list ? "## Messages since this list was made, word for word" : "## Earlier messages, word for word", "");
    if (shown.length < uncovered.length) out.push(`${uncovered.length - shown.length} older messages are left out here. They are in the transcript the recap names.`, "");
    out.push(...shown, "");
  }
  if (list?.cut.length) out.push(`${list.cut.length} lines were left out as finished, replaced or not a decision. They are in \`${cutPath}\`, each with the reason.`, "");
  return out.join("\n");
}

/** What pass 2 cut, each with its reason. */
export function renderCut(cut: Cut[]): string {
  return ["# Left out of the decision list", "", ...cut.map((c) => `${item(c)}\n  Left out: ${oneLine(c.why)}`), ""].join("\n");
}
