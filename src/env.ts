// Settings and the data directory.
// The old names from skim (SKIM_HANDOFF_* and ~/.cache/skim-handoff) are read for one
// release, so a machine that ran the skim hooks keeps its data and settings. Remove after that.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type Env = Record<string, string | undefined>;

/** RECAP_<name> when set, else the legacy SKIM_HANDOFF_<name>. */
export function setting(name: string, env: Env = process.env): string | undefined {
  return env[`RECAP_${name}`] ?? env[`SKIM_HANDOFF_${name}`];
}

/**
 * Where recaps, pane records and the ledger live: RECAP_DIR (or SKIM_HANDOFF_DIR) when set,
 * else ~/.cache/recap if it exists, else ~/.cache/skim-handoff if it exists, else ~/.cache/recap.
 * The old directory is used in place, not moved: the skim hooks may still write to it.
 */
export function dataDir(env: Env, home: string, exists: (path: string) => boolean): string {
  const explicit = setting("DIR", env);
  if (explicit) return explicit;
  const fresh = join(home, ".cache", "recap");
  const legacy = join(home, ".cache", "skim-handoff");
  if (exists(fresh)) return fresh;
  return exists(legacy) ? legacy : fresh;
}

export const DIR = dataDir(process.env, homedir(), existsSync);
