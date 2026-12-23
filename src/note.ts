// Builds the recap from a parsed transcript. The form is the one the
// needed-facts test scored (skim's private spec, docs/context-handoff.md): no model call, the last
// ten typed user messages and the last ten assistant messages.
import { spawnSync } from "node:child_process";
import type { Said, Session } from "./transcript.ts";

/**
 * Heading of the last section of a recap: the recap the session was loaded with, carried forward
 * (#28, src/carry.ts). The label in parentheses is the whole rule for values a newer message changed.
 */
export const CARRY_HEADING = "## Carried from earlier sessions (older: where a newer message above says otherwise, the newer one holds)";

export const USER_MESSAGES = 10;
export const ASSISTANT_MESSAGES = 10;
export const USER_CLIP = 1200;
const ASSISTANT_CLIP = 3000;
/** A mid-turn message this short, on one line, only says what the agent is doing ("Merged. Now I'll check the deploy."). */
const PROGRESS_MAX = 200;
/** Budget for the assistant section; older messages are dropped past it, never below five. */
const ASSISTANT_BUDGET = 32_000;

export function stamp(ts: string): string { return ts ? `[${ts.slice(0, 10)} ${ts.slice(11, 16)}Z]` : "[no time]"; }
export function clip(text: string, n: number): string { const t = text.trim(); return t.length <= n ? t : `${t.slice(0, n)} …[clipped]`; }
export function oneLine(text: string): string { return text.replace(/\s*\n\s*/g, " "); }

/** A progress note, which takes no place among the last ten messages (#37). A turn's last message never is one. */
export function isProgress(m: Said): boolean {
  const t = m.text.trim();
  return Boolean(m.midTurn) && t.length <= PROGRESS_MAX && !t.includes("\n");
}

export interface RepoState { branch: string; status: string; unpushed: string }

/** Live repository state for the note. Empty strings outside a git repository. */
export function repoState(cwd: string): RepoState {
  const git = (...args: string[]) => {
    const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 3000 });
    return r.status === 0 ? r.stdout.trim() : "";
  };
  const branch = git("rev-parse", "--abbrev-ref", "HEAD");
  if (!branch) return { branch: "", status: "", unpushed: "" };
  const lines = git("status", "--short", "--branch").split("\n");
  const status = lines.length > 25 ? [...lines.slice(0, 25), `… ${lines.length - 25} more lines`].join("\n") : lines.join("\n");
  return { branch, status, unpushed: git("log", "--oneline", "-10", "@{upstream}..HEAD") };
}

export interface NoteInput {
  session: Session; transcriptPath: string; cwd: string; repo: RepoState; now: string;
  /** Files with the user's earlier decisions (decide.ts), newest session first. */
  decisions?: string[];
}

export function buildNote({ session: s, transcriptPath, cwd, repo, now, decisions = [] }: NoteInput): string {
  const out: string[] = [];
  out.push("# Recap of the previous context", "");
  out.push(`Working directory: ${cwd}.${repo.branch ? ` Branch: ${repo.branch}.` : ""} Note written ${stamp(now)}.`, "");
  out.push(`The full transcript of the previous context is at ${transcriptPath} (JSONL). If you need a detail this note does not give (an exact figure, an earlier decision, a command's output), grep that file for it rather than guessing or redoing the work.`, "");
  if (decisions.length) {
    out.push(`What the user decided before the messages below is in ${decisions.map((f) => `\`${f}\``).join(", then for the sessions before this one ")}. Read ${decisions.length > 1 ? "these files" : "this file"} before you continue the work.`, "");
  }

  const first = s.typed.find((t) => !t.text.startsWith("/"));
  if (first && !s.typed.slice(-USER_MESSAGES).includes(first)) {
    out.push("## The user's first request", "", `${stamp(first.ts)} ${clip(first.text, USER_CLIP)}`, "");
  }
  if (s.typed.length) {
    out.push(`## The user's last ${Math.min(USER_MESSAGES, s.typed.length)} messages, oldest first`, "");
    for (const t of s.typed.slice(-USER_MESSAGES)) out.push(`- ${stamp(t.ts)} ${oneLine(clip(t.text, USER_CLIP))}`, "");
  }

  if (s.edited.size) {
    out.push("## Files edited in this session (edit count)", "");
    for (const [file, n] of [...s.edited].slice(-20)) out.push(`- ${file} (${n})`);
    out.push("");
  }
  if (s.read.size) {
    out.push("## Files read", "", [...s.read.keys()].slice(-15).map((f) => `- ${f}`).join("\n"), "");
  }
  if (s.lastTest) {
    const tail = s.lastTest.output.trim().split("\n").slice(-12).join("\n");
    out.push(`## Last test or build${s.lastTest.failed ? " (failed)" : ""}`, "", `\`${oneLine(clip(s.lastTest.command, 300))}\``, "", "```", clip(tail, 800), "```", "");
  }

  if (repo.status) {
    out.push("## Repository state when this note was written", "", "```", repo.status, "```", "");
    if (repo.unpushed) out.push("Commits not pushed:", "", "```", repo.unpushed, "```", "");
  }
  if (s.started.length) {
    out.push("## Started and not reported finished", "");
    for (const j of s.started) out.push(`- ${stamp(j.ts)} ${j.kind}: ${j.what}. \`${oneLine(clip(j.command, 200))}\`${j.output ? ` Output file: ${j.output}` : ""}`);
    out.push("");
  }
  if (s.opened.length) {
    out.push("## Issues and pull requests this session opened", "");
    for (const o of s.opened) out.push(`- ${stamp(o.ts)} ${o.url} ${o.title}. In this session afterwards: ${o.later.join(", ") || "no merge or close command"}.`);
    out.push("");
  }

  let said = s.said.filter((m) => !isProgress(m)).slice(-ASSISTANT_MESSAGES).map((m) => `${stamp(m.ts)} ${clip(m.text, ASSISTANT_CLIP)}`);
  while (said.length > 5 && said.reduce((n, m) => n + m.length, 0) > ASSISTANT_BUDGET) said = said.slice(1);
  if (said.length) {
    out.push(`## Your last ${said.length} messages to the user, oldest first`, "", said.join("\n\n---\n\n"), "");
  }
  return out.join("\n");
}

/** One line for a status bar: what the session was last asked to do. */
export function summaryLine(s: Session): string {
  const last = [...s.typed].reverse().find((t) => !t.text.startsWith("/")) ?? s.typed[s.typed.length - 1];
  return last ? oneLine(clip(last.text, 70)) : "";
}
