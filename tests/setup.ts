// Imported first by every test file, and preloaded by bunfig.toml when bun test runs from the
// repo root. The import makes it apply from any directory: tests never touch the live data
// directory, never reach a real herdr pane or T3 thread, and never inherit the auto-clear flag.
// It must run before any src module is loaded, because src/env.ts reads RECAP_DIR at load time.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Drop every inherited setting first: a test run from an agent's shell must not pick up its
// thread, pane, data directory or flags.
for (const name of Object.keys(process.env)) {
  if (/^(RECAP_|HERDR_|T3CODE_)/.test(name) || name === "CLAUDE_CODE_ENTRYPOINT") delete process.env[name];
}
// Linux: keep the tests' files in memory. On a machine whose disk stalls, a test that writes a few
// small files took over 30 seconds and timed out.
if (process.platform === "linux") {
  try {
    const dir = mkdtempSync("/dev/shm/recap-tests-");
    process.env.TMPDIR = dir;
    process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  } catch { /* no /dev/shm: the default stays */ }
}
process.env.RECAP_DIR = mkdtempSync(join(tmpdir(), "recap-test-data-"));
process.env.HERDR_BIN_PATH = "false";
process.env.RECAP_T3_BIN = join(import.meta.dir, "fixtures", "t3-stub.ts");
