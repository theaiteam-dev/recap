// Reading ledger.jsonl lines written by older versions.

/**
 * Before v1 the trigger logged two outcomes for a user who came back before it fired:
 * "superseded" (a later Stop had run) and "turn in progress" (the transcript had moved).
 * Both are now logged as "user returned". Map old names when counting outcomes.
 */
const RENAMED: Record<string, string> = { superseded: "user returned", "turn in progress": "user returned" };

export function outcomeName(outcome: string): string {
  return RENAMED[outcome] ?? outcome;
}
