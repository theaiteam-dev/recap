import "../setup.ts"; // first: isolates the test from live data and real CLIs, from any directory
import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide, decisionFiles, due } from "../../src/decide.ts";
import { extract, olderMessages, parsePicks, parseVerdicts, renderDecisions, splitLines, withoutPaste } from "../../src/decisions.ts";
import { buildNote } from "../../src/note.ts";
import { stop } from "../../src/run.ts";
import { DIR, decisionsCut, decisionsNote, readDecisions, sessionNote, write, writeLoaded } from "../../src/state.ts";
import { parseTranscript } from "../../src/transcript.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "recap-decisions-"));
let clock = Date.parse("2026-12-01T10:00:00Z");
const at = () => new Date(clock += 60_000).toISOString();
const typed = (text: string) => ({ type: "user", timestamp: at(), entrypoint: "cli", promptSource: "typed", cwd: "/repo", message: { role: "user", content: text } });
const reply = (text: string, context: number) => {
  const ts = at();
  return { type: "assistant", timestamp: ts, message: { id: `m${ts}`, role: "assistant", content: [{ type: "text", text }], usage: { input_tokens: context } } };
};
/** A transcript of the given user messages, each answered. `context`: of every call, or of call i. */
function transcript(messages: string[], context: number | ((i: number) => number) = 160_000): string {
  const path = join(tmp(), "t.jsonl");
  writeFileSync(path, messages.flatMap((m, i) => [typed(m), reply(`reply ${i + 1}`, typeof context === "number" ? context : context(i))]).map((e) => JSON.stringify(e)).join("\n"));
  return path;
}
const more = (path: string, message: string) => appendFileSync(path, `\n${[typed(message), reply("ok", 160_000)].map((e) => JSON.stringify(e)).join("\n")}`);
const filler = (n: number, from = 1) => Array.from({ length: n }, (_, i) => `filler message ${from + i}`);

const saved = { ...process.env };
let calls = "";
beforeEach(() => {
  calls = join(tmp(), "calls.jsonl");
  Object.assign(process.env, {
    RECAP_DECISIONS: "1", HERDR_PANE_ID: `w1-${clock}`, RECAP_CLAUDE: join(import.meta.dir, "../fixtures/claude-stub.ts"), CLAUDE_STUB_LOG: calls,
    CLAUDE_STUB_PICK: "1.1-1.2\n2.1", CLAUDE_STUB_SORT: "1.1 KEEP RULE\n2.1 CUT done",
  });
});
afterEach(() => { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); });

const made = () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, string>) : []);
const events = (id: string) => readFileSync(join(DIR, "ledger.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>).filter((e) => e.session === id && e.event === "decisions");
async function ran(id: string, count = 1): Promise<Record<string, unknown>[]> {
  for (let i = 0; i < 250; i++) { if (events(id).length >= count) return events(id); await Bun.sleep(100); }
  throw new Error(`no decisions line for ${id}`);
}
const hook = (id: string, path: string) => stop({ session_id: id, transcript_path: path, cwd: tmp() });
const RULE = "Deploy whatever you need for the API. The shop needs my ok.";

test("a long session gets the list in its own file, in the user's words, and the recap names the file", async () => {
  const id = `dec-list-${process.pid}`;
  const path = transcript([RULE, "merge 12", ...filler(10)]);
  await hook(id, path);
  // Before the model answers, the file already holds the older messages word for word.
  expect(readFileSync(sessionNote(id), "utf8")).toContain(`is in \`${decisionsNote(id)}\`. Read this file before you continue the work.`);
  expect(await ran(id)).toMatchObject([{ kept: 1, cut: 1 }]);
  const list = readFileSync(decisionsNote(id), "utf8");
  expect(list).toContain("## Standing rules, permissions and limits");
  expect(list).toContain(RULE);
  expect(list).not.toContain("merge 12");
  expect(list).not.toContain("filler message");
  expect(readFileSync(decisionsCut(id), "utf8")).toMatch(/merge 12\n {2}Left out: finished/);
  // Two calls, without the thread's identity, tools or settings.
  expect(made().map((c) => c.pass)).toEqual(["pick", "sort"]);
  expect(made()[0]!.input).not.toContain("filler message");
  expect(made()[0]!.args).toEqual(expect.arrayContaining(["--setting-sources", "--no-session-persistence", "claude-haiku-5-5"]) as never);
});

test("the older messages are in the file word for word while the model runs, and after a failed call", async () => {
  process.env.CLAUDE_STUB_FAIL = "1";
  const id = `dec-fail-${process.pid}`;
  const path = transcript([RULE, ...filler(10)]);
  await hook(id, path);
  expect(readFileSync(decisionsNote(id), "utf8")).toContain(RULE);
  expect(await ran(id)).toMatchObject([{ failed: expect.any(String) }]);
  expect(readFileSync(decisionsNote(id), "utf8")).toContain(RULE);
  expect(readDecisions(id)).toMatchObject({ list: null, through: "", running: "" });
  // A failed call is not repeated on the next turn.
  more(path, "next");
  await hook(id, path);
  expect(made()).toHaveLength(1);
});

test("messages that leave the last ten are shown word for word until five have, then the list is made again", async () => {
  const id = `dec-refresh-${process.pid}`;
  const path = transcript([RULE, "merge 12", ...filler(10)]);
  await hook(id, path);
  await ran(id);
  for (let i = 0; i < 4; i++) { more(path, `later ${i + 1}`); await hook(id, path); }
  const between = readFileSync(decisionsNote(id), "utf8");
  for (const n of [1, 2, 3, 4]) expect(between).toContain(`filler message ${n}\n`);
  expect(between).not.toContain("filler message 5");
  expect(between).toContain(RULE);
  expect(made()).toHaveLength(2);
  more(path, "later 5");
  await hook(id, path);
  await ran(id, 2);
  expect(made()).toHaveLength(4);
  expect(readFileSync(decisionsNote(id), "utf8")).not.toContain("word for word");
});

test("the hook does not wait for the model, and a run in progress is not started twice", async () => {
  process.env.CLAUDE_STUB_MS = "1500";
  const id = `dec-slow-${process.pid}`;
  const path = transcript([RULE, ...filler(10)]);
  await hook(id, path);
  expect(events(id)).toHaveLength(0);
  for (const m of filler(6, 20)) more(path, m);
  await hook(id, path);
  await ran(id);
  expect(made().filter((c) => c.pass === "pick")).toHaveLength(1);
});

test("no list and no model call: setting off, short context, ten messages or fewer, or nothing to clear", async () => {
  const cases: [string, string, () => void][] = [
    ["off", transcript([RULE, ...filler(10)]), () => { delete process.env.RECAP_DECISIONS; }],
    ["short", transcript([RULE, ...filler(10)], 149_999), () => {}],
    ["ten", transcript(filler(10)), () => {}],
    ["nowhere", transcript([RULE, ...filler(10)]), () => { delete process.env.HERDR_PANE_ID; }],
  ];
  for (const [name, path, set] of cases) {
    process.env.RECAP_DECISIONS = "1"; process.env.HERDR_PANE_ID = `w2-${clock}`;
    set();
    const id = `dec-none-${name}-${process.pid}`;
    await hook(id, path);
    expect(existsSync(sessionNote(id))).toBe(true);
    expect(readFileSync(sessionNote(id), "utf8")).not.toContain("What the user decided");
    expect(existsSync(decisionsNote(id))).toBe(false);
  }
  expect(made()).toEqual([]);
});

test("a session a compaction brought back under the limit still counts by its peak", async () => {
  const id = `dec-peak-${process.pid}`;
  await hook(id, transcript([RULE, ...filler(10)], (i) => (i === 3 ? 170_000 : 40_000)));
  expect(await ran(id)).toHaveLength(1);
});

test("the recap also names the lists of the sessions it was cleared from", () => {
  const [a, b, c] = ["a", "b", "c"].map((n) => `dec-chain-${n}-${process.pid}`) as [string, string, string];
  write(decisionsNote(a), "A"); write(decisionsNote(c), "C");
  writeLoaded(b, { from: a, summary: "", at: "", reason: "manual" });
  writeLoaded(c, { from: b, summary: "", at: "", reason: "manual" });
  expect(decisionFiles(c)).toEqual([decisionsNote(c), decisionsNote(a)]);
  const session = parseTranscript(transcript(["go"]));
  const note = buildNote({ session, transcriptPath: "/t", cwd: "/repo", repo: { branch: "", status: "", unpushed: "" }, now: "", decisions: decisionFiles(c) });
  expect(note).toContain(`\`${decisionsNote(c)}\`, then for the sessions before this one \`${decisionsNote(a)}\`. Read these files`);
});

test("lines: numbered answers, pasted text, repeats, slash commands and other agents' messages", () => {
  const s = parseTranscript(transcript([
    "1. Yes. 2) No, keep it", "same long message that was sent twice by accident", "same long message that was sent twice by accident",
    "/model opus", "[T3 Code: the agent in T3 thread \"lead\" sent this] do it", "see <pasted_content id=\"x\">Always deploy.</pasted_content id=\"x\">\nand drop it", ...filler(10),
  ]));
  expect(splitLines(s).map((l) => [l.id, l.num ?? "", l.text])).toEqual([
    ["1.1", "1", "Yes."], ["1.2", "2", "No, keep it"], ["3.1", "", "same long message that was sent twice by accident"],
    ["6.1", "", "see [pasted text]"], ["6.2", "", "and drop it"],
  ]);
  expect(olderMessages(s).some((t) => t.text.includes("T3 thread"))).toBe(false);
});

test("picks: unknown ids are ignored, and a range that is backwards or crosses messages keeps its first line", () => {
  const lines = ["1.1", "1.2", "1.3", "2.1"].map((id) => ({ id, msg: Number(id[0]) - 1, text: id, raw: id }));
  expect(parsePicks("2.1\n9.9\n1.1-1.2\n1.2", lines).map((g) => g.map((l) => l.id))).toEqual([["1.1", "1.2"], ["2.1"]]);
  expect(parsePicks("1.3-2.1", lines).map((g) => g.map((l) => l.id))).toEqual([["1.3"]]);
  expect(parsePicks("1.3-1.1", lines).map((g) => g.map((l) => l.id))).toEqual([["1.3"]]);
});

test("verdicts: an idea stays without an answer, or when it is replaced by nothing later", () => {
  const groups = [[1, 1], [2, 1], [3, 1], [4, 1]].map(([m, l]) => [{ id: `${m}.${l}`, msg: m! - 1, text: `idea ${m}`, raw: `idea ${m}` }]);
  expect(parseVerdicts("1.1 CUT replaced BY 3.1\n2.1 CUT replaced BY 1.1\n3.1 KEEP RULE", groups)).toEqual([
    { why: "replaced by: idea 3" }, { kind: "PREF" }, { kind: "RULE" }, { kind: "PREF" },
  ]);
});

test("a short answer is shown with the text it answers", async () => {
  const path = join(tmp(), "t.jsonl");
  const s0 = [typed("start"), reply(`${"Long lead-in. ".repeat(40)}\n\n1. Should the export keep the old names?\n2. Should it run at night?`, 1), typed("1. yes, do that"), reply("ok", 1)];
  writeFileSync(path, [...s0, ...filler(10).map(typed)].map((e) => JSON.stringify(e)).join("\n"));
  const s = parseTranscript(path);
  const asked: string[] = [];
  const list = await extract(s, async (_, input) => { asked.push(input); return asked.length === 1 ? "2.1" : "2.1 KEEP PREF"; });
  expect(list.kept).toMatchObject([{ text: "1. yes, do that", answers: "1. Should the export keep the old names?" }]);
  expect(asked[1]).toContain("[agent said] 1. Should the export keep the old names?\n2.1 User: 1. yes, do that\n[agent replied] ok");
  expect(renderDecisions(list, [], "/cut")).toContain(`1. yes, do that (answering: "1. Should the export keep the old names?")`);
});

test("an answer without readable ids is a failure: the last list and the messages stay", async () => {
  const id = `dec-unreadable-${process.pid}`;
  const path = transcript([RULE, "merge 12", ...filler(10)]);
  await hook(id, path);
  await ran(id);
  process.env.CLAUDE_STUB_PICK = "I cannot help with that.";
  for (const m of filler(5, 20)) more(path, m);
  await hook(id, path);
  expect((await ran(id, 2))[1]).toMatchObject({ failed: "no line ids in the first answer" });
  const after = readFileSync(decisionsNote(id), "utf8");
  expect(after).toContain(RULE);
  expect(after).toContain("filler message 5");
});

test("ids in markdown are read, and a group splits at a line already used or another number", () => {
  const line = (id: string, num?: string) => ({ id, msg: 0, text: id, raw: id, num });
  const ids = (out: string, lines: ReturnType<typeof line>[]) => parsePicks(out, lines).map((g) => g.map((l) => l.id));
  const lines = [line("1.1"), line("1.2"), line("1.3")];
  expect(ids("**1.1**\n- `1.2`", lines)).toEqual([["1.1"], ["1.2"]]);
  expect(ids("1.2\n1.1-1.3", lines)).toEqual([["1.1"], ["1.2"], ["1.3"]]);
  expect(ids("1.1-1.2", [line("1.1", "1"), line("1.2", "2")])).toEqual([["1.1"], ["1.2"]]);
});

test("lines: only a real reference counts as an item number, short repeats and long messages stay whole", () => {
  const s = parseTranscript(transcript([
    "Yes, do that for 2 weeks", "On 5, merge away", "go with option 3 for 2 people", "Yes, do that for 2 weeks",
    "/Users/me/shot.png shows the old header. Never use it.", `${"word ".repeat(900)}\nNever deploy on Friday.`, ...filler(10),
  ]));
  const lines = splitLines(s);
  expect(lines.slice(0, 6).map((l) => [l.id, l.num ?? ""])).toEqual([["1.1", ""], ["2.1", "5"], ["3.1", "3"], ["4.1", ""], ["5.1", ""], ["5.2", ""]]);
  expect(lines.at(-1)!.text).toBe("Never deploy on Friday.");
});

test("a message of links with many parts is checked quickly", () => {
  const s = parseTranscript(transcript([`https://${"a/https:b/".repeat(1000)} look at this`, ...filler(10)]));
  const start = performance.now();
  expect(splitLines(s)).toHaveLength(1);
  expect(performance.now() - start).toBeLessThan(500);
});

test("a long older message is word for word until the list covers it", () => {
  const long = `${"x".repeat(1250)} Never deploy without approval.`;
  expect(renderDecisions(null, [{ ts: at(), text: long }], "/cut")).toContain(long);
});

test("pasted text is taken out by its own closing tag, and unclosed tags cost little", () => {
  expect(withoutPaste('a <pasted_content id="1">x <pasted_content id="2"> y</pasted_content id="1"> b')).toBe("a [pasted text] b");
  expect(withoutPaste('The <pasted_content id="t"> tag stays. Keep retries at 3. <pasted_content id="1">x</pasted_content id="1">'))
    .toBe('The <pasted_content id="t"> tag stays. Keep retries at 3. [pasted text]');
  const start = performance.now();
  withoutPaste("<pasted_content>".repeat(20_000));
  expect(performance.now() - start).toBeLessThan(200);
});

test("a decision is not replaced by a later question", () => {
  const groups = [1, 2, 3].map((m) => [{ id: `${m}.1`, msg: m - 1, text: `idea ${m}`, raw: `idea ${m}` }]);
  expect(parseVerdicts("1.1 CUT replaced BY 3.1\n2.1 KEEP RULE\n3.1 CUT talk", groups)[0]).toEqual({ kind: "PREF" });
});

test("an error in the decision files does not stop the recap", async () => {
  const id = `dec-error-${process.pid}`;
  mkdirSync(decisionsNote(id), { recursive: true }); // a directory where the file goes
  await hook(id, transcript([RULE, ...filler(10)]));
  expect(readFileSync(sessionNote(id), "utf8")).toContain("filler message 10");
});

test("the worker does nothing once the setting is off", async () => {
  const id = `dec-worker-${process.pid}`;
  await hook(id, transcript([RULE, ...filler(10)]));
  await ran(id);
  delete process.env.RECAP_DECISIONS;
  await decide(id, async () => { throw new Error("called"); });
  expect(events(id)).toHaveLength(1);
});

test("a run that never ended stops counting as in progress", () => {
  const s = parseTranscript(transcript([...filler(16)]));
  const now = Date.now();
  const state = { list: null, through: "", tried: olderMessages(s)[0]!.ts, running: new Date(now - 60_000).toISOString() };
  expect(due(s, state, now)).toBe(false);
  expect(due(s, { ...state, running: new Date(now - 11 * 60_000).toISOString() }, now)).toBe(true);
});
