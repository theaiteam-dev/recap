#!/usr/bin/env bun
// Stands in for `claude -p` in the decision list's tests. It logs each call to CLAUDE_STUB_LOG and
// answers from CLAUDE_STUB_PICK and CLAUDE_STUB_SORT. CLAUDE_STUB_FAIL=1 ends with an error.
import { appendFileSync } from "node:fs";
const input = await Bun.stdin.text();
const system = process.argv[process.argv.indexOf("--system-prompt") + 1] ?? "";
const pass = system.startsWith("Below are lines") ? "pick" : "sort";
const { T3CODE_THREAD_ID: thread, CLAUDE_CODE_ENTRYPOINT: entrypoint } = process.env;
appendFileSync(process.env.CLAUDE_STUB_LOG!, `${JSON.stringify({ pass, input, thread, entrypoint, args: process.argv.slice(2).filter((a) => a !== system) })}\n`);
await Bun.sleep(Number(process.env.CLAUDE_STUB_MS ?? 0));
if (process.env.CLAUDE_STUB_FAIL === "1") { console.log(JSON.stringify({ is_error: true, result: "limit reached" })); process.exit(1); }
console.log(JSON.stringify({ is_error: false, result: process.env[pass === "pick" ? "CLAUDE_STUB_PICK" : "CLAUDE_STUB_SORT"] ?? "" }));
