// The data directory.
import { homedir } from "node:os";
import { join } from "node:path";

type Env = Record<string, string | undefined>;

/** Where recaps, pane records and the ledger live: RECAP_DIR when set and non-empty, else ~/.cache/recap. */
export function dataDir(env: Env, home: string): string {
  return env.RECAP_DIR || join(home, ".cache", "recap");
}

export const DIR = dataDir(process.env, homedir());
