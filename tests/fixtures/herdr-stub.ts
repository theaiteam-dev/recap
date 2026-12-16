#!/usr/bin/env bun
// Stands in for the herdr CLI in tests. Records every call in $HERDR_STUB_LOG (one JSON array per line).
// `agent get` reports an idle, unfocused pane holding session $HERDR_STUB_SESSION; `agent read`
// shows an empty input box; every other command succeeds and prints nothing.
import { appendFileSync } from "node:fs";

const args = process.argv.slice(2);
if (process.env.HERDR_STUB_LOG) appendFileSync(process.env.HERDR_STUB_LOG, `${JSON.stringify(args)}\n`);
const rule = "─".repeat(40);
if (args[0] === "agent" && args[1] === "get") {
  process.stdout.write(JSON.stringify({ result: { agent: { agent_status: "idle", focused: false, agent_session: { value: process.env.HERDR_STUB_SESSION ?? "" } } } }));
} else if (args[0] === "agent" && args[1] === "read") {
  process.stdout.write(JSON.stringify({ result: { text: `reply\n${rule}\n❯ \n${rule}\n` } }));
}
