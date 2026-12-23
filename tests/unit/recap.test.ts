import "../setup.ts"; // first: isolates the test from live data and real CLIs, from any directory
import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boxIsEmpty } from "../../src/herdr.ts";
import { buildNote, summaryLine } from "../../src/note.ts";
import { parseTranscript } from "../../src/transcript.ts";

let clock = 0;
const at = () => `2026-11-15T10:${String(clock++).padStart(2, "0")}:00.000Z`;
const user = (content: unknown, extra: Record<string, unknown> = {}) =>
  ({ type: "user", timestamp: at(), entrypoint: "cli", promptSource: "typed", cwd: "/repo", message: { role: "user", content }, ...extra });
const assistant = (content: unknown[], usage?: Record<string, unknown>) =>
  ({ type: "assistant", timestamp: at(), message: { id: `msg_${clock}`, role: "assistant", content, ...(usage ? { usage } : {}) } });
const use = (id: string, name: string, input: Record<string, unknown>) => ({ type: "tool_use", id, name, input });
const result = (id: string, content: string, isError = false) => user([{ type: "tool_result", tool_use_id: id, content, is_error: isError }], { promptSource: undefined });

function transcript(entries: unknown[]): string {
  const path = join(mkdtempSync(join(tmpdir(), "recap-")), "t.jsonl");
  writeFileSync(path, entries.map((e) => JSON.stringify(e)).join("\n"));
  return path;
}

test("typed messages keep pasted content and slash commands, and drop wrappers and compaction summaries", () => {
  const s = parseTranscript(transcript([
    user("first request"),
    user("<pasted_content id=\"x\">review notes</pasted_content> please apply these"),
    user("<command-name>/code-review</command-name>\n<command-args>ultra</command-args>"),
    user("<command-name>/clear</command-name>"),
    user("<local-command-stdout>ok</local-command-stdout>"),
    user("<task-notification><task-id>abc</task-id></task-notification>"),
    user("This session is being continued from a previous conversation", { isCompactSummary: true }),
    user("skill body", { isMeta: true }),
    user("[Request interrupted by user]"),
  ]));
  expect(s.typed.map((t) => t.text)).toEqual(["first request", "<pasted_content id=\"x\">review notes</pasted_content> please apply these", "/code-review ultra"]);
  expect(s.hasTypedPrompt).toBe(true);
});

test("messages from other sessions are not the user's, but still ask for a reply", () => {
  const tag = "<teammate-message teammate_id=\"review\" color=\"red\">\nDone.\n</teammate-message>";
  const last = user(`Another Claude session sent a message:\n${tag}`);
  const s = parseTranscript(transcript([
    user("first request"),
    user(tag),
    user("<teammate-message teammate_id=\"x\">I saw <command-name>/review</command-name> in the log</teammate-message>"),
    user("<agent-message from=\"x\">hi</agent-message>"),
    user("<cross-session-message from=\"x\">hi</cross-session-message>"),
    user("Another Claude session sent a message: what does that line mean?"),
    last,
  ]));
  expect(s.typed.map((t) => t.text)).toEqual(["first request", "Another Claude session sent a message: what does that line mean?"]);
  expect(s.askedAt).toBe(last.timestamp);
});

test("T3 Code's own notices are not the user's, but still ask for a reply", () => {
  const last = user("Delegated task node:delegated-task:command%3Amcp%3Aabc (Fix it (#1, #2)) in child thread thread:delegated-task:command%3Amcp%3Aabc [completed]:\nI opened one PR.", { entrypoint: "t3-code", promptSource: "sdk" });
  const typed = ["first request", "Update on pull request #7 when you can, please", "Delegated task node:x looks stuck, can you check it?",
    "Update on pull request #7 (https://github.com/o/r/pull/7), which T3 Code is watching for you: please explain this wording"];
  const s = parseTranscript(transcript([
    ...typed.map((t) => user(t)),
    user("Update on pull request #7 (https://github.com/o/r/pull/7), which T3 Code is watching for you:\n- All 6 checks passed on fef1c79.\n\nLook into each item."),
    last,
  ]));
  expect(s.typed.map((t) => t.text)).toEqual(typed);
  expect(s.askedAt).toBe(last.timestamp);
});

test("only messages the agent followed with another in the same turn are mid-turn", () => {
  const say = (text: string) => assistant([{ type: "text", text }]);
  const s = parseTranscript(transcript([
    user("go"), say("Looking."), assistant([use("t1", "Bash", { command: "ls" })]), result("t1", "a"), say("Done."),
    user("<task-notification><task-id>abc</task-id></task-notification>"), say("The build passed."),
    user("merge it"), say("Merging."), say("Merged."),
  ]));
  expect(s.said.map((m) => [m.text, Boolean(m.midTurn)])).toEqual([
    ["Looking.", true], ["Done.", false], ["The build passed.", false], ["Merging.", true], ["Merged.", false],
  ]);
});

test("context, call time and cache lifetime come from the last main-thread call", () => {
  const s = parseTranscript(transcript([
    user("go"),
    assistant([{ type: "text", text: "one" }], { input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 500, cache_creation: { ephemeral_1h_input_tokens: 500, ephemeral_5m_input_tokens: 0 } }),
    assistant([{ type: "text", text: "two" }], { input_tokens: 5, cache_read_input_tokens: 150_000, cache_creation_input_tokens: 2000, cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 2000 } }),
    { ...assistant([{ type: "text", text: "side" }], { input_tokens: 999_999 }), isSidechain: true },
  ]));
  expect(s.context).toBe(152_005);
  expect(s.ttlMinutes).toBe(5);
  expect(s.said.map((m) => m.text)).toEqual(["one", "two"]);
});

test("background work is listed until a completion notice names it, in any entry type", () => {
  const s = parseTranscript(transcript([
    user("go"),
    assistant([use("t1", "Bash", { command: "sleep 100", run_in_background: true, description: "wait one" }),
               use("t2", "Bash", { command: "sleep 200", run_in_background: true, description: "wait two" }),
               use("t3", "Agent", { description: "review", prompt: "look" }),
               use("t4", "Bash", { command: "grep -c 'background with ID: zzz' log" })]),
    result("t1", "Command running in background with ID: aaa. Output is being written to: /tmp/aaa.output. You will be notified"),
    result("t2", "Command running in background with ID: bbb. Output is being written to: /tmp/bbb.output. You will be notified"),
    result("t3", "Async agent launched successfully."),
    result("t4", "the text 'Command running in background with ID: zzz' appears once"),
    { type: "queue-operation", operation: "enqueue", content: "<task-notification>\n<task-id>aaa</task-id>\n<status>completed</status>\n</task-notification>" },
  ]));
  expect(s.started.map((j) => `${j.kind}: ${j.what}`)).toEqual(["background command: wait two", "subagent: review"]);
  expect(s.started[0]!.output).toBe("/tmp/bbb.output");
});

test("opened pull requests carry what the session did to them afterwards", () => {
  const s = parseTranscript(transcript([
    user("go"),
    assistant([use("p1", "Bash", { command: "gh pr create --title \"Add the thing\" --body x" })]),
    result("p1", "https://github.com/acme/widgets/pull/12"),
    assistant([use("p2", "Bash", { command: "gh pr merge 12 --squash" })]),
    result("p2", "merged"),
    assistant([use("p3", "Bash", { command: "bun test" })]),
    result("p3", "3 pass\n1 fail", true),
  ]));
  expect(s.opened).toEqual([{ ts: expect.any(String), url: "https://github.com/acme/widgets/pull/12", title: "Add the thing", later: ["merge"] }]);
  expect(s.lastTest).toEqual({ command: "bun test", output: "3 pass\n1 fail", failed: true });
});

test("the note carries the first request, the last ten user and assistant messages, and clips long ones", () => {
  const entries: unknown[] = [];
  for (let i = 1; i <= 14; i++) { entries.push(user(i === 1 ? "/model" : `ask ${i}`)); entries.push(assistant([{ type: "text", text: i === 14 ? "x".repeat(5000) : `reply ${i}` }])); }
  const path = transcript(entries);
  const s = parseTranscript(path);
  const note = buildNote({ session: s, transcriptPath: path, cwd: "/repo", repo: { branch: "main", status: "## main\n M a.ts", unpushed: "" }, now: "2026-11-15T12:00:00.000Z" });
  expect(note).toMatch(/## The user's first request\n\n\[[^\]]+\] ask 2\n/);
  expect(note).toContain("## The user's last 10 messages, oldest first");
  expect(note).not.toContain("ask 4 ");
  expect(note).toContain("ask 5");
  expect(note).toContain("## Your last 10 messages to the user, oldest first");
  expect(note).not.toContain("reply 4");
  expect(note).toContain("reply 5");
  expect(note).toContain(`${"x".repeat(3000)} …[clipped]`);
  expect(note).toContain("## Repository state when this note was written");
  expect(note).not.toContain("## Started and not reported finished");
  expect(summaryLine(s)).toBe("ask 14");
});

const RULE = `\x1b[0m\x1b[38;5;244m${"─".repeat(60)}\x1b[0m\r`;
const screenWith = (box: string[]) => ["● some reply\r", RULE, ...box, RULE, "  [mod] status line\r", "  ⏵⏵ bypass permissions on"].join("\n");

test("the input box reads as empty only with nothing or a dim placeholder after the prompt mark", () => {
  expect(boxIsEmpty(screenWith(["❯ \r"]))).toBe(true);
  expect(boxIsEmpty(screenWith(["❯ \x1b[2mTry \"fix typecheck errors\"\x1b[0m\r"]))).toBe(true);
  expect(boxIsEmpty(screenWith(["❯ half typed message\r"]))).toBe(false);
  expect(boxIsEmpty(screenWith(["❯ \x1b[2mdim\x1b[0m then typed\r"]))).toBe(false);
  expect(boxIsEmpty(screenWith(["❯ \r", "  second line\r"]))).toBe(false);
  expect(boxIsEmpty("no rules on this screen")).toBe(null);
  expect(boxIsEmpty(screenWith(["Do you want to proceed?\r"]))).toBe(null);
});
