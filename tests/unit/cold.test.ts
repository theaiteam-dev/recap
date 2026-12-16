import { expect, test } from "bun:test";
import { mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { coldPrompt, MARKER, recapCurrent, type ColdPromptInput } from "../../src/cold.ts";

const cold: ColdPromptInput = {
  block: true, context: 150_000, idleMin: 100_000, idleMinutes: 120, ttlMinutes: 60, marginMinutes: 5, recapCurrent: true, prompt: "fix the login bug",
};

test("a cold cache with a current recap blocks, and the reason names the idle time, the size, /clear and the prompt", () => {
  const d = coldPrompt(cold);
  expect(d.action).toBe("block");
  if (d.action !== "block") return;
  expect(d.reason).toContain("120 min idle");
  expect(d.reason).toContain("150k tokens");
  expect(d.reason).toContain("/clear");
  expect(d.reason).toContain("fix the login bug");
  expect(d.reason).toContain(MARKER);
  expect(MARKER.startsWith("!")).toBe(false); // "!" opens shell mode in Claude Code, so it cannot start a typed prompt
});

test("a warm cache does not block or warn", () => {
  expect(coldPrompt({ ...cold, idleMinutes: 30 }).action).toBe("none");
  // The cache counts as cold from 5 minutes before the lifetime ends.
  expect(coldPrompt({ ...cold, idleMinutes: 55 }).action).toBe("none");
  expect(coldPrompt({ ...cold, idleMinutes: 56 }).action).toBe("block");
});

test("a context under the idle minimum does not block or warn", () => {
  expect(coldPrompt({ ...cold, context: 99_000 }).action).toBe("none");
});

test("no current recap falls back to the notice", () => {
  expect(coldPrompt({ ...cold, recapCurrent: false }).action).toBe("notice");
});

test("a prompt starting with the marker goes through", () => {
  expect(coldPrompt({ ...cold, prompt: `${MARKER} send it anyway` }).action).toBe("marker");
  expect(coldPrompt({ ...cold, prompt: `  ${MARKER}send it anyway` }).action).toBe("marker");
  expect(coldPrompt({ ...cold, prompt: `send it ${MARKER}` }).action).toBe("block");
});

test("with the setting off, a cold prompt gets the notice only", () => {
  const d = coldPrompt({ ...cold, block: false });
  expect(d.action).toBe("notice");
  if (d.action === "notice") expect(d.message).toContain("/clear");
});

function files(noteExists: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "recap-cold-"));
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

const line = (type: string, timestamp: string) => JSON.stringify({ type, timestamp, message: { content: "x" } });

test("the recap stays current when only bookkeeping or a blocked-prompt line was written after the Stop hook", () => {
  const { note, transcript } = files(true);
  writeFileSync(transcript, [line("user", "2026-12-16T09:59:00.000Z"), line("assistant", "2026-12-16T09:59:30.000Z"),
    JSON.stringify({ type: "system", subtype: "informational", timestamp: "2026-12-16T10:05:00.000Z", content: "UserPromptSubmit operation blocked by hook" }),
    JSON.stringify({ type: "mode" })].join("\n"));
  setMtime(transcript, "2026-12-16T10:05:00.000Z");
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
