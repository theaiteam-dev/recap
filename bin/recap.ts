#!/usr/bin/env bun
// Recap. Hooks read their JSON input on stdin and never fail the session.
//   recap stop            Stop hook
//   recap stop-late <json>                started by the Stop hook when the turn's reply was not on disk yet
//   recap session-start [n/of]   SessionStart hook (acts on "clear", and "startup" in T3); n/of when several share a long recap
//   recap prompt          UserPromptSubmit hook
//   recap fire <session> <seq> <size|idle>   scheduled by the Stop hook
//   recap decide <session>                  started by the Stop hook: list the user's earlier decisions (RECAP_DECISIONS=1)
//   recap note <transcript.jsonl>            print the recap for a transcript
// The triggers notify unless RECAP_AUTOCLEAR=1, which lets them
// clear the pane or T3 thread. Unset, 0 or any other value means notify.
import { decide } from "../src/decide.ts";
import { buildNote, repoState } from "../src/note.ts";
import { parsePart } from "../src/parts.ts";
import { fire, type LateStop, prompt, sessionStart, stop, stopLate } from "../src/run.ts";
import { log } from "../src/state.ts";
import { parseTranscript } from "../src/transcript.ts";

const [command, ...args] = process.argv.slice(2);

async function input(): Promise<Record<string, unknown>> {
  try { return JSON.parse(await Bun.stdin.text()) as Record<string, unknown>; } catch { return {}; }
}

try {
  if (command === "stop") await stop(await input());
  else if (command === "stop-late") await stopLate(JSON.parse(args[0] ?? "{}") as LateStop);
  else if (command === "session-start") await sessionStart(await input(), parsePart(args[0]));
  else if (command === "prompt") prompt(await input());
  else if (command === "fire") await fire(args[0] ?? "", Number(args[1]), args[2] ?? "");
  else if (command === "decide") await decide(args[0] ?? "");
  else if (command === "note") {
    const s = parseTranscript(args[0] ?? "");
    const cwd = s.cwd || process.cwd();
    process.stdout.write(buildNote({ session: s, transcriptPath: args[0] ?? "", cwd, repo: repoState(cwd), now: new Date().toISOString() }));
  } else {
    console.error("usage: recap stop|stop-late <json>|session-start [n/of]|prompt|fire <session> <seq> <reason>|decide <session>|note <transcript>\n" +
      "The triggers notify unless RECAP_AUTOCLEAR=1, which lets them clear the pane or T3 thread.");
    process.exit(2);
  }
} catch (error) {
  log("error", { command, message: error instanceof Error ? error.message : String(error) });
}
