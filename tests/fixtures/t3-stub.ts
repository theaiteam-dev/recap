#!/usr/bin/env bun
// Stands in for the t3 CLI in tests. Records every call in $T3_STUB_LOG (one JSON array per line).
// `thread show` prints $T3_STUB_SHOW. `thread send` succeeds and, when $T3_STUB_CONSUME names a
// record file, marks it consumed the way the new session's loader would. $T3_STUB_SLEEP_MS delays `thread show`.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
if (process.env.T3_STUB_LOG) appendFileSync(process.env.T3_STUB_LOG, `${JSON.stringify(args)}\n`);
if (args[0] === "thread" && args[1] === "show") {
  if (process.env.T3_STUB_SLEEP_MS) Bun.sleepSync(Number(process.env.T3_STUB_SLEEP_MS));
  if (!process.env.T3_STUB_SHOW) process.exit(1);
  process.stdout.write(readFileSync(process.env.T3_STUB_SHOW, "utf8"));
} else if (args[0] === "thread" && args[1] === "send") {
  const record = process.env.T3_STUB_CONSUME;
  if (record) writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, "utf8")), consumed: true }));
} else process.exit(2);
