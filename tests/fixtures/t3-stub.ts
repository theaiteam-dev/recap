#!/usr/bin/env bun
// Stands in for the t3 CLI in tests. Records every call in $T3_STUB_LOG (one JSON array per line).
// `thread show` prints $T3_STUB_SHOW. $T3_STUB_SLEEP_MS delays `thread show`.
// `thread send <thread> /clear` succeeds and, when $T3_STUB_NEW_SESSION is set, runs the real
// SessionStart hook (bin/recap.ts session-start, source "clear") for that new session id, as T3
// does when the clear starts a new Claude session in the thread. $T3_STUB_NEW_TRANSCRIPT is its transcript.
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
if (process.env.T3_STUB_LOG) appendFileSync(process.env.T3_STUB_LOG, `${JSON.stringify(args)}\n`);
if (args[0] === "thread" && args[1] === "show") {
  if (process.env.T3_STUB_SLEEP_MS) Bun.sleepSync(Number(process.env.T3_STUB_SLEEP_MS));
  if (!process.env.T3_STUB_SHOW) process.exit(1);
  process.stdout.write(readFileSync(process.env.T3_STUB_SHOW, "utf8"));
} else if (args[0] === "thread" && args[1] === "send") {
  const fresh = process.env.T3_STUB_NEW_SESSION;
  if (fresh && args[3] === "/clear") {
    const bin = join(import.meta.dir, "..", "..", "bin", "recap.ts");
    const input = JSON.stringify({ session_id: fresh, source: "clear", transcript_path: process.env.T3_STUB_NEW_TRANSCRIPT ?? "", cwd: "/repo" });
    spawnSync("bun", [bin, "session-start"], { input, stdio: ["pipe", "ignore", "inherit"] });
  }
} else process.exit(2);
