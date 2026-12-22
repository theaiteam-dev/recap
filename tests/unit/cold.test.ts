import "../setup.ts"; // first: isolates the test from live data and real CLIs, from any directory
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { coldPrompt, MARKER, recapCurrent, stripT3Prefix, typedByUser, type ColdPromptInput } from "../../src/cold.ts";

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const cold: ColdPromptInput = {
  block: true, context: 150_000, idleMin: 100_000, idleMinutes: 120, ttlMinutes: 60, marginMinutes: 5,
  recapCurrent: true, paneReady: true, fromUser: true, prompt: "fix the login bug",
};
const NOTICE = "recap: the cache is cold (120 min idle) and this session holds 150k tokens. This prompt re-caches all of it. /clear resumes from the recap instead.";
/** The notice when /clear would not load a recap here: it does not point at /clear. */
const NOTICE_NO_CLEAR = "recap: the cache is cold (120 min idle) and this session holds 150k tokens. This prompt re-caches all of it.";

test("a cold cache with a current recap blocks, and the reason names the idle time, the size, /clear and the prompt", () => {
  const d = coldPrompt(cold);
  expect(d.action).toBe("block");
  if (d.action !== "block") return;
  expect(d.reason).toContain("120 min idle");
  expect(d.reason).toContain("150k tokens");
  expect(d.reason).toContain("/clear");
  expect(d.reason).toContain("start it with ++");
  expect(d.reason.endsWith("Your prompt:\nfix the login bug")).toBe(true);
});

test("a warm cache does not block or warn", () => {
  expect(coldPrompt({ ...cold, idleMinutes: 30 }).action).toBe("none");
  expect(coldPrompt({ ...cold, idleMinutes: 55 }).action).toBe("none");
});

test("in the last 5 minutes of the cache lifetime the prompt gets the notice, not a block: the cache is still warm", () => {
  expect(coldPrompt({ ...cold, idleMinutes: 56 }).action).toBe("notice");
  expect(coldPrompt({ ...cold, idleMinutes: 60 }).action).toBe("notice");
  expect(coldPrompt({ ...cold, idleMinutes: 60.1 }).action).toBe("block");
});

test("a 5-minute cache is not blocked seconds after the reply, only after it has expired", () => {
  const five = { ...cold, ttlMinutes: 5 };
  expect(coldPrompt({ ...five, idleMinutes: 0.1 }).action).not.toBe("block");
  expect(coldPrompt({ ...five, idleMinutes: 4.9 }).action).not.toBe("block");
  expect(coldPrompt({ ...five, idleMinutes: 6 }).action).toBe("block");
});

test("a context under the idle minimum does not block or warn", () => {
  expect(coldPrompt({ ...cold, context: 99_000 }).action).toBe("none");
});

test("no current recap, or no pane record /clear would load, falls back to the notice", () => {
  expect(coldPrompt({ ...cold, recapCurrent: false })).toEqual({ action: "notice", message: NOTICE });
  expect(coldPrompt({ ...cold, paneReady: false })).toEqual({ action: "notice", message: NOTICE_NO_CLEAR });
});

test("the notice names /clear only when /clear would load the recap", () => {
  for (const block of [true, false]) {
    expect(coldPrompt({ ...cold, block, paneReady: false, fromUser: false })).toEqual({ action: "notice", message: NOTICE_NO_CLEAR });
    expect(coldPrompt({ ...cold, block, paneReady: true, fromUser: false })).toEqual({ action: "notice", message: NOTICE });
  }
});

test("in a T3 thread the hook never blocks; the notice names /clear only when the thread record would load (#12)", () => {
  for (const block of [true, false]) {
    expect(coldPrompt({ ...cold, block, t3: true })).toEqual({ action: "notice", message: NOTICE });
    expect(coldPrompt({ ...cold, block, t3: true, prompt: `${MARKER} x` })).toEqual({ action: "notice", message: NOTICE });
    expect(coldPrompt({ ...cold, block, t3: true, paneReady: false })).toEqual({ action: "notice", message: NOTICE_NO_CLEAR });
  }
});

test("a prompt not typed by the user gets the notice, not a block", () => {
  expect(coldPrompt({ ...cold, fromUser: false })).toEqual({ action: "notice", message: NOTICE });
  expect(coldPrompt({ ...cold, fromUser: false, prompt: `${MARKER} x` }).action).toBe("notice");
});

test("a prompt starting with the marker goes through", () => {
  expect(coldPrompt({ ...cold, prompt: `${MARKER} send it anyway` }).action).toBe("marker");
  expect(coldPrompt({ ...cold, prompt: `  ${MARKER}send it anyway` }).action).toBe("marker");
  expect(coldPrompt({ ...cold, prompt: `send it ${MARKER}` }).action).toBe("block");
});

test("with the setting off, a cold prompt gets the same notice as before blocking existed", () => {
  expect(coldPrompt({ ...cold, block: false })).toEqual({ action: "notice", message: NOTICE });
  expect(coldPrompt({ ...cold, block: false, prompt: `${MARKER} x` })).toEqual({ action: "notice", message: NOTICE });
});

const T3 = "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n\n";

test("the T3 Code prefix line is removed before the marker check and from the echoed prompt", () => {
  expect(stripT3Prefix(`${T3}fix the login bug`)).toBe("fix the login bug");
  expect(stripT3Prefix("fix the login bug")).toBe("fix the login bug");
  expect(coldPrompt({ ...cold, prompt: `${T3}${MARKER} go` }).action).toBe("marker");
  const d = coldPrompt({ ...cold, prompt: `${T3}fix the login bug` });
  expect(d.action === "block" && d.reason).toContain("Your prompt:\nfix the login bug");
  expect(d.action === "block" && d.reason).not.toContain("T3 Code:");
});

test("a T3 session found by its thread id alone (entrypoint unset) counts sdk prompts as typed, as the key logic does", () => {
  const env = { T3CODE_THREAD_ID: "mcp:recap-unit-thread" };
  expect(typedByUser("sdk", "fix it", env)).toBe(true);
  expect(typedByUser("sdk", `${T3}fix it`, env)).toBe(false);
  expect(typedByUser("sdk", "fix it", { HERDR_PANE_ID: "w1-2" })).toBe(false);
});

test("a prompt counts as typed by the user only when the source says user, or no source is given and it has no harness tag", () => {
  expect(typedByUser("user", "fix it")).toBe(true);
  for (const source of ["system", "loop_wakeup", "schedule_wakeup", "sdk", "poll_event"]) expect(typedByUser(source, "fix it")).toBe(false);
  expect(typedByUser(undefined, "fix it")).toBe(true);
  // T3 Code: composer prompts arrive as "sdk"; messages through T3's tools carry the prefix.
  const t3 = { CLAUDE_CODE_ENTRYPOINT: "t3-code" };
  expect(typedByUser("sdk", "fix it", t3)).toBe(true);
  expect(typedByUser("sdk", `${T3}fix it`, t3)).toBe(false);
  expect(typedByUser("sdk", "<task-notification>\n</task-notification>", t3)).toBe(false);
  expect(typedByUser("sdk", "fix it", { CLAUDE_CODE_ENTRYPOINT: "sdk-ts" })).toBe(false);
  expect(typedByUser(undefined, "<task-notification>\n<task-id>a</task-id>\n</task-notification>")).toBe(false);
  expect(typedByUser(undefined, "<teammate-message teammate_id=\"x\">hi</teammate-message>")).toBe(false);
  expect(typedByUser("sdk", "Another Claude session sent a message:\n<teammate-message teammate_id=\"x\">hi</teammate-message>", t3)).toBe(false);
  expect(typedByUser(undefined, "<agent-message from=\"x\">hi</agent-message>")).toBe(false);
  expect(typedByUser(undefined, "<cross-session-message from=\"x\">hi</cross-session-message>")).toBe(false);
  expect(typedByUser(undefined, "<channel source=\"x\">hi</channel>")).toBe(false);
});

function files(noteExists: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "recap-cold-"));
  dirs.push(dir);
  const note = join(dir, "s.md");
  const transcript = join(dir, "t.jsonl");
  if (noteExists) writeFileSync(note, "recap");
  writeFileSync(transcript, "{}");
  return { note, transcript };
}
const setMtime = (path: string, iso: string) => { const t = new Date(iso); utimesSync(path, t, t); };

test("the recap is current when the note exists and the transcript was not written after the Stop hook", () => {
  const { note, transcript } = files(true);
  setMtime(transcript, "2026-12-16T10:00:01.000Z");
  expect(recapCurrent(note, transcript, "2026-12-16T10:00:00.000Z")).toBe(true);
});

const line = (type: string, timestamp: string, extra: Record<string, unknown> = {}, content: unknown = "x") =>
  JSON.stringify({ type, timestamp, message: { content }, ...extra });

test("the recap stays current when only bookkeeping or a blocked-prompt line was written after the Stop hook", () => {
  const { note, transcript } = files(true);
  writeFileSync(transcript, [line("user", "2026-12-16T09:59:00.000Z"), line("assistant", "2026-12-16T09:59:30.000Z"),
    JSON.stringify({ type: "system", subtype: "informational", timestamp: "2026-12-16T10:05:00.000Z", content: "UserPromptSubmit operation blocked by hook" }),
    JSON.stringify({ type: "mode" })].join("\n"));
  setMtime(transcript, "2026-12-16T10:05:00.000Z");
  expect(recapCurrent(note, transcript, "2026-12-16T10:00:00.000Z")).toBe(true);
});

test("the recap stays current after a local command such as /context while idle", () => {
  const { note, transcript } = files(true);
  writeFileSync(transcript, [line("assistant", "2026-12-16T09:59:30.000Z"),
    line("user", "2026-12-16T10:05:00.000Z", { isMeta: true }, "<local-command-caveat>Caveat: ...</local-command-caveat>"),
    line("user", "2026-12-16T10:05:00.100Z", {}, "<command-name>/context</command-name>\n<command-message>context</command-message>\n<command-args></command-args>"),
    line("user", "2026-12-16T10:05:00.200Z", {}, "<local-command-stdout>Context usage 150k</local-command-stdout>"),
  ].join("\n"));
  setMtime(transcript, "2026-12-16T10:05:00.200Z");
  expect(recapCurrent(note, transcript, "2026-12-16T10:00:00.000Z")).toBe(true);
});

test("the recap is behind when a user or assistant entry was written after the Stop hook", () => {
  const { note, transcript } = files(true);
  writeFileSync(transcript, [line("assistant", "2026-12-16T09:59:30.000Z"), line("user", "2026-12-16T10:05:00.000Z")].join("\n"));
  setMtime(transcript, "2026-12-16T10:05:00.000Z");
  expect(recapCurrent(note, transcript, "2026-12-16T10:00:00.000Z")).toBe(false);
});

test("the recap is missing when the note file does not exist or no Stop hook ran", () => {
  const { note, transcript } = files(false);
  setMtime(transcript, "2026-12-16T10:00:00.000Z");
  expect(recapCurrent(note, transcript, "2026-12-16T10:00:00.000Z")).toBe(false);
  const other = files(true);
  expect(recapCurrent(other.note, other.transcript, "")).toBe(false);
});

test("the recap is behind when a prompt and an interruption land inside the 2 s tolerance", () => {
  const { note, transcript } = files(true);
  writeFileSync(transcript, [line("assistant", "2026-12-16T09:59:30.000Z"), line("user", "2026-12-16T10:00:00.500Z", {}, "now add tests"),
    line("user", "2026-12-16T10:00:01.000Z", {}, [{ type: "text", text: "[Request interrupted by user]" }])].join("\n"));
  setMtime(transcript, "2026-12-16T10:00:01.000Z");
  expect(recapCurrent(note, transcript, "2026-12-16T10:00:00.000Z")).toBe(false);
});

test("the recap is behind when a prompt inside the tolerance is followed only by a partial reply", () => {
  const { note, transcript } = files(true);
  writeFileSync(transcript, [line("assistant", "2026-12-16T09:59:30.000Z"), line("user", "2026-12-16T10:00:00.500Z", {}, "now add tests"),
    line("assistant", "2026-12-16T10:00:01.500Z")].join("\n"));
  setMtime(transcript, "2026-12-16T10:00:01.500Z");
  expect(recapCurrent(note, transcript, "2026-12-16T10:00:00.000Z")).toBe(false);
});

test("the recap stays current when only the saved turn's assistant tail lands inside the tolerance", () => {
  const { note, transcript } = files(true);
  writeFileSync(transcript, [line("user", "2026-12-16T09:59:00.000Z"), line("assistant", "2026-12-16T10:00:01.500Z")].join("\n"));
  setMtime(transcript, "2026-12-16T10:00:01.500Z");
  expect(recapCurrent(note, transcript, "2026-12-16T10:00:00.000Z")).toBe(true);
});
