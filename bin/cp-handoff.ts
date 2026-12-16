#!/usr/bin/env bun
// Context handoff. Hooks read their JSON input on stdin and never fail the session.
//   cp-handoff stop            Stop hook
//   cp-handoff session-start   SessionStart hook (acts on source "clear")
//   cp-handoff prompt          UserPromptSubmit hook
//   cp-handoff fire <session> <seq> <size|idle>   scheduled by the Stop hook
//   cp-handoff note <transcript.jsonl>            print the note for a transcript
import { buildNote, repoState } from "../src/handoff/note.ts";
import { fire, prompt, sessionStart, stop } from "../src/handoff/run.ts";
import { log } from "../src/handoff/state.ts";
import { parseTranscript } from "../src/handoff/transcript.ts";

const [command, ...args] = process.argv.slice(2);

async function input(): Promise<Record<string, unknown>> {
  try { return JSON.parse(await Bun.stdin.text()) as Record<string, unknown>; } catch { return {}; }
}

try {
  if (command === "stop") await stop(await input());
  else if (command === "session-start") sessionStart(await input());
  else if (command === "prompt") prompt(await input());
  else if (command === "fire") await fire(args[0] ?? "", Number(args[1]), args[2] ?? "");
  else if (command === "note") {
    const s = parseTranscript(args[0] ?? "");
    const cwd = s.cwd || process.cwd();
    process.stdout.write(buildNote({ session: s, transcriptPath: args[0] ?? "", cwd, repo: repoState(cwd), now: new Date().toISOString() }));
  } else {
    console.error("usage: cp-handoff stop|session-start|prompt|fire <session> <seq> <reason>|note <transcript>");
    process.exit(2);
  }
} catch (error) {
  log("error", { command, message: error instanceof Error ? error.message : String(error) });
}
