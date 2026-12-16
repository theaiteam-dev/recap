// Loaded before every test file (bunfig.toml). Tests never touch the live data directory,
// never reach a real herdr pane or T3 thread, and never inherit the auto-clear flag.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.RECAP_DIR = mkdtempSync(join(tmpdir(), "recap-test-data-"));
delete process.env.SKIM_HANDOFF_DIR;
process.env.HERDR_BIN_PATH = "false";
process.env.RECAP_T3_BIN = join(import.meta.dir, "fixtures", "t3-stub.ts");
for (const name of ["T3CODE_THREAD_ID", "HERDR_PANE_ID", "HERDR_SESSION", "RECAP_AUTOCLEAR", "SKIM_HANDOFF_AUTOCLEAR", "CLAUDE_CODE_ENTRYPOINT"]) delete process.env[name];
