import "../setup.ts"; // first: isolates the test from live data and real CLIs, from any directory
import { describe, expect, test } from "bun:test";
import { buildNote } from "../../src/note.ts";
import { BUDGET, fitRecap } from "../../src/split.ts";
import type { Session } from "../../src/transcript.ts";

// #25: Claude Code replaces any additionalContext over 10,000 characters with a 2 KB preview.
// The loader sends the recap whole when the full string is 9,500 characters or less, and
// otherwise builds the inline part itself: header, state, then the newest messages.

const PREAMBLE = "The previous context of this session was cleared. The recap below is the saved state of that work.";
const PATH = "/data/loaded/bbbb2222.md";

function ts(minute: number): string {
  return new Date(Date.UTC(2026, 11, 16, 10, minute)).toISOString();
}

/** A session with `n` user/assistant exchanges, one minute apart; assistant replies `size` characters each. */
function session(n: number, size: number): Session {
  const typed = Array.from({ length: n }, (_, i) => ({ ts: ts(2 * i), text: `user message ${i} about step ${i}` }));
  const said = Array.from({ length: n }, (_, i) => ({ ts: ts(2 * i + 1), text: `reply ${i}: ${"x".repeat(size)}` }));
  return {
    typed, said,
    edited: new Map([["src/a.ts", 3]]),
    read: new Map([["src/b.ts", 1]]),
    lastTest: { command: "bun run check", output: "167 pass\n0 fail", failed: false },
    started: [{ ts: ts(5), kind: "background command", what: "a long build", command: "make all", output: "" }],
    opened: [],
  } as unknown as Session;
}

function note(n: number, size: number): string {
  return buildNote({
    session: session(n, size), transcriptPath: "/t/old.jsonl", cwd: "/repo",
    repo: { branch: "feat/x", status: "## feat/x...origin/feat/x\n M src/a.ts", unpushed: "abc123 wip" }, now: ts(59),
  });
}

describe("fitRecap", () => {
  test("a recap under the budget loads whole and unchanged", () => {
    const n = note(3, 200);
    const out = fitRecap(PREAMBLE, n, PATH);
    expect(out.split).toBe(false);
    expect(out.context).toBe(`${PREAMBLE}\n\n${n}`);
    expect(out.sent).toBe(out.context.length);
    expect(out.full).toBe(out.context.length);
  });

  test("exactly at the budget still loads whole", () => {
    const base = `${PREAMBLE}\n\n`;
    const n = `# Recap of the previous context\n\n${"y".repeat(BUDGET - base.length - 33)}`;
    expect((base + n).length).toBe(BUDGET);
    expect(fitRecap(PREAMBLE, n, PATH).split).toBe(false);
  });

  describe("a recap over the budget", () => {
    const full = note(12, 2500); // the last ten replies of ~2,500 characters each: well over 9,500
    const out = fitRecap(PREAMBLE, full, PATH);

    test("is split, and the whole string is 9,500 characters or less", () => {
      expect(`${PREAMBLE}\n\n${full}`.length).toBeGreaterThan(10_000);
      expect(out.split).toBe(true);
      expect(out.context.length).toBeLessThanOrEqual(BUDGET);
      expect(out.sent).toBe(out.context.length);
      expect(out.full).toBe(`${PREAMBLE}\n\n${full}`.length);
    });

    test("starts with the preamble and keeps the header", () => {
      expect(out.context.startsWith(`${PREAMBLE}\n\n# Recap of the previous context`)).toBe(true);
      expect(out.context).toContain("Working directory: /repo. Branch: feat/x.");
      expect(out.context).toContain("The user's first request");
      expect(out.context).toContain("user message 0 about step 0");
    });

    test("keeps the git and test state and the work not reported finished", () => {
      expect(out.context).toContain("## Repository state when this note was written");
      expect(out.context).toContain("M src/a.ts");
      expect(out.context).toContain("## Last test or build");
      expect(out.context).toContain("167 pass");
      expect(out.context).toContain("## Started and not reported finished");
    });

    test("keeps the newest messages, drops the oldest first, and shows them in time order", () => {
      expect(out.context).toContain("user message 11 about step 11");
      expect(out.context).toContain("reply 11: ");
      expect(out.context).toContain("reply 10: ");
      expect(out.context).not.toContain("reply 2: ");
      expect(out.context).not.toContain("reply 3: ");
      const kept = [...out.context.matchAll(/reply (\d+): /g)].map((m) => Number(m[1]));
      expect(kept).toEqual([...kept].sort((a, b) => a - b));
      expect(out.context.indexOf("user message 11 about")).toBeLessThan(out.context.indexOf("reply 11: "));
    });

    test("trims whole messages: every kept reply is complete", () => {
      for (const m of out.context.matchAll(/reply \d+: (x+)/g)) expect(m[1]!.length).toBe(2500);
    });

    test("ends with the pointer line naming the full recap and the newest message left out", () => {
      const last = out.context.trimEnd().split("\n").at(-1)!;
      expect(last).toStartWith(`Older detail is in \`${PATH}\`. Read it if you need anything from `);
      // The newest message left out is the oldest kept message's predecessor in time.
      const kept = [...out.context.matchAll(/reply (\d+): /g)].map((m) => Number(m[1]));
      const oldestKeptReply = Math.min(...kept);
      expect(last).toContain("2026-12-16 10:");
      expect(out.leftOutFrom).toBeDefined();
      expect(out.leftOutFrom! < ts(2 * oldestKeptReply)).toBe(true);
    });
  });

  test("a single newest message larger than the room left is clipped, not dropped", () => {
    const n = `# Recap of the previous context\n\nWorking directory: /repo.\n\n## Your last 1 messages to the user, oldest first\n\n[2026-12-16 10:01Z] reply 1: ${"w".repeat(12_000)}\n`;
    const out = fitRecap(PREAMBLE, n, PATH);
    expect(out.split).toBe(true);
    expect(out.context.length).toBeLessThanOrEqual(BUDGET);
    expect(out.context).toContain("[2026-12-16 10:01Z] You: reply 1: www");
    expect(out.context).toContain("…[clipped]");
  });

  test("a recap with no message sections over the budget is cut to fit", () => {
    const n = `# Recap of the previous context\n\n${"z".repeat(20_000)}`;
    const out = fitRecap(PREAMBLE, n, PATH);
    expect(out.split).toBe(true);
    expect(out.context.length).toBeLessThanOrEqual(BUDGET);
    expect(out.context).toContain(PATH);
  });

  test("a reply that holds its own ## heading stays one message", () => {
    const sess = session(12, 2500);
    sess.said[sess.said.length - 1]!.text = "reply 11: ## Plan\n\nstep one\n\n## Risks\n\nnone";
    const n = buildNote({ session: sess, transcriptPath: "/t/old.jsonl", cwd: "/repo", repo: { branch: "", status: "", unpushed: "" }, now: ts(59) });
    const out = fitRecap(PREAMBLE, n, PATH);
    expect(out.split).toBe(true);
    expect(out.context).toContain("You: reply 11: ## Plan\n\nstep one\n\n## Risks\n\nnone");
    expect(out.context).not.toContain("sections left out here: Plan");
  });
});
