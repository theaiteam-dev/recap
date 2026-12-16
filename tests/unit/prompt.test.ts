// Runs the real UserPromptSubmit hook (bin/recap.ts prompt) against a scratch data directory
// and checks the JSON it prints.
import "../setup.ts"; // first: isolates the test from live data and real CLIs, from any directory
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../../bin/recap.ts", import.meta.url));
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const SESSION = "s-cold";
const PANE = { HERDR_SESSION: "test", HERDR_PANE_ID: "p1" };
const PANE_FILE = "test--p1.json";
/** A T3 Code thread outside herdr: the env T3 gives its Claude sessions. */
const THREAD = { CLAUDE_CODE_ENTRYPOINT: "t3-code", T3CODE_THREAD_ID: "mcp:recap-prompt-thread" };
const THREAD_FILE = "t3--mcp_recap-prompt-thread.json";
const TOOLS_LINE = "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]";

interface Setup { idleMinutes?: number; ttlMinutes?: number; pane?: "same" | "other" | "consumed" | "loaded" | "none"; recordFile?: string }

/** A data directory with a session idle for `idleMinutes`, its recap, its transcript and (optionally) its pane record. */
function setup({ idleMinutes = 120, ttlMinutes = 60, pane = "same", recordFile = PANE_FILE }: Setup = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "recap-prompt-"));
  dirs.push(dir);
  mkdirSync(join(dir, "sessions"), { recursive: true });
  mkdirSync(join(dir, "panes"), { recursive: true });
  const lastCallAt = new Date(Date.now() - idleMinutes * 60_000).toISOString();
  const transcript = join(dir, "t.jsonl");
  writeFileSync(transcript, JSON.stringify({ type: "assistant", timestamp: lastCallAt, message: { content: [] } }));
  const t = new Date(lastCallAt); utimesSync(transcript, t, t);
  const note = join(dir, "sessions", `${SESSION}.md`);
  writeFileSync(note, "recap");
  writeFileSync(join(dir, "sessions", `${SESSION}.json`), JSON.stringify({
    sessionId: SESSION, root: SESSION, transcript, cwd: dir, pane: "p1", context: 150_000, lastCallAt, ttlMinutes,
    summary: "", updatedAt: lastCallAt, seq: 1,
  }));
  if (pane !== "none") {
    writeFileSync(join(dir, "panes", recordFile), JSON.stringify({
      sessionId: pane === "other" ? "s-other" : SESSION, root: SESSION, note: pane === "loaded" ? "" : note, summary: "", at: lastCallAt,
      reason: pane === "loaded" ? "clear" : "manual",
      ...(pane === "consumed" ? { consumed: true } : {}), ...(pane === "loaded" ? { loadedFrom: "s-old" } : {}),
    }));
  }
  return dir;
}

function run(dir: string, input: Record<string, unknown>, block = true, place: Record<string, string> = PANE): unknown {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !/^(RECAP_|HERDR_|T3_|T3CODE_|CLAUDE_CODE_ENTRYPOINT$)/.test(k)) env[k] = v;
  }
  Object.assign(env, place, { RECAP_DIR: dir }, block ? { RECAP_BLOCK_COLD: "1" } : {});
  const p = Bun.spawnSync(["bun", BIN, "prompt"], { env, stdin: new TextEncoder().encode(JSON.stringify({ session_id: SESSION, ...input })) });
  const out = p.stdout.toString();
  return out ? JSON.parse(out) : null;
}

const NOTICE = { systemMessage: "recap: the cache is cold (120 min idle) and this session holds 150k tokens. This prompt re-caches all of it. /clear resumes from the recap instead." };
/** The notice when /clear would load nothing here. */
const NOTICE_NO_CLEAR = { systemMessage: "recap: the cache is cold (120 min idle) and this session holds 150k tokens. This prompt re-caches all of it." };

test("a typed prompt to an expired cache with a current recap and pane record is blocked", () => {
  const out = run(setup(), { source: "user", prompt: "fix the login bug" }) as { decision: string; reason: string; hookSpecificOutput: unknown };
  expect(out.decision).toBe("block");
  expect(out.reason).toContain("/clear");
  expect(out.reason.endsWith("Your prompt:\nfix the login bug")).toBe(true);
  expect(out.hookSpecificOutput).toEqual({ hookEventName: "UserPromptSubmit", suppressOriginalPrompt: true });
});

test("a prompt with the marker goes through with a note to the model", () => {
  const out = run(setup(), { source: "user", prompt: "++ fix it" }) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
  expect(Object.keys(out)).toEqual(["hookSpecificOutput"]);
  expect(out.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
  expect(out.hookSpecificOutput.additionalContext).toContain("Ignore the marker");
});

test("with the setting off, the prompt gets the old notice", () => {
  expect(run(setup(), { source: "user", prompt: "fix it" }, false)).toEqual(NOTICE);
});

test("machine-sent prompts get the notice, not a block", () => {
  for (const source of ["system", "loop_wakeup", "schedule_wakeup", "sdk"]) {
    expect(run(setup(), { source, prompt: "check the deploy" })).toEqual(NOTICE);
  }
  expect(run(setup(), { prompt: "<task-notification>\n<task-id>a</task-id>\n</task-notification>" })).toEqual(NOTICE);
});

test("a prompt with no source and no harness tag is blocked", () => {
  expect((run(setup(), { prompt: "fix it" }) as { decision?: string }).decision).toBe("block");
});

test("without a pane record /clear would load, the prompt gets the notice without the /clear advice", () => {
  for (const block of [true, false]) {
    expect(run(setup({ pane: "none" }), { source: "user", prompt: "fix it" }, block)).toEqual(NOTICE_NO_CLEAR);
    expect(run(setup({ pane: "other" }), { source: "user", prompt: "fix it" }, block)).toEqual(NOTICE_NO_CLEAR);
    expect(run(setup({ pane: "consumed" }), { source: "user", prompt: "fix it" }, block)).toEqual(NOTICE_NO_CLEAR);
  }
});

test("outside a herdr pane or T3 thread the notice does not name /clear: the loader loads nothing there", () => {
  expect(run(setup(), { source: "user", prompt: "fix it" }, false, {})).toEqual(NOTICE_NO_CLEAR);
});

test("the record the loader wrote for this session after a clear (no recap of its own yet) does not count", () => {
  // sessionStart writes { sessionId: <new>, note: "", loadedFrom: <old> }: a /clear now would say "already loaded once".
  expect(run(setup({ pane: "loaded" }), { source: "user", prompt: "fix it" })).toEqual(NOTICE_NO_CLEAR);
});

test("a record from more than a day ago still counts: /clear loads a recap of any age", () => {
  expect((run(setup({ idleMinutes: 3 * 24 * 60 }), { source: "user", prompt: "fix it" }) as { decision?: string }).decision).toBe("block");
});

test("a 1-hour cache in its last 5 minutes gets the notice, not a block", () => {
  const out = run(setup({ idleMinutes: 57 }), { source: "user", prompt: "fix it" }) as { systemMessage?: string; decision?: string };
  expect(out.decision).toBeUndefined();
  expect(out.systemMessage).toContain("57 min idle");
});

test("a 5-minute cache is not blocked seconds after the reply, and is blocked once expired", () => {
  const early = run(setup({ idleMinutes: 0.2, ttlMinutes: 5 }), { source: "user", prompt: "fix it" }) as { decision?: string } | null;
  expect(early?.decision).toBeUndefined();
  expect((run(setup({ idleMinutes: 6, ttlMinutes: 5 }), { source: "user", prompt: "fix it" }) as { decision?: string }).decision).toBe("block");
});

// Since #12, /clear typed in T3's composer (a fresh-context run, source "startup") loads the
// thread's recap, like the CLI clear. The hook still never blocks in a T3 thread.
test("in a T3 thread, a prompt typed in the composer (source sdk) to an expired cache with a thread record gets the notice with /clear, never a block", () => {
  expect(run(setup({ recordFile: THREAD_FILE }), { source: "sdk", prompt: "fix it" }, true, THREAD)).toEqual(NOTICE);
  expect(run(setup({ recordFile: THREAD_FILE }), { source: "sdk", prompt: "fix it" }, false, THREAD)).toEqual(NOTICE);
});

test("a T3 thread found by its thread id alone (entrypoint unset): no /clear advice, since the startup loader needs the t3-code entrypoint", () => {
  const place = { T3CODE_THREAD_ID: THREAD.T3CODE_THREAD_ID };
  expect(run(setup({ recordFile: THREAD_FILE }), { source: "sdk", prompt: "fix it" }, true, place)).toEqual(NOTICE_NO_CLEAR);
});

test("in a T3 thread, a prompt sent through T3's tools gets the notice", () => {
  const out = run(setup({ recordFile: THREAD_FILE }), { source: "sdk", prompt: `${TOOLS_LINE}\n\nfix it` }, true, THREAD);
  expect(out).toEqual(NOTICE);
});

test("in a T3 thread, a herdr pane record does not count: /clear in the thread would not load it", () => {
  expect(run(setup(), { source: "sdk", prompt: "fix it" }, true, THREAD)).toEqual(NOTICE_NO_CLEAR);
});
