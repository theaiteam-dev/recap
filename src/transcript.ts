// Reads a Claude Code transcript (JSONL) into the parts the recap and
// the clear triggers need. No model call anywhere in this module.
import { readFileSync } from "node:fs";

export interface Typed { ts: string; text: string }
export interface Said {
  ts: string; text: string;
  /** The agent said something else later in the same turn, so this was not the turn's answer. */
  midTurn?: true;
}
export interface Started {
  ts: string; kind: "background command" | "subagent"; what: string; command: string; output?: string;
  /** A team member ("Spawned successfully"): it reports through teammate messages and never sends a <task-notification>. */
  teammate?: true;
}
export interface Opened { ts: string; url: string; title: string; later: string[] }

export interface Session {
  typed: Typed[];
  /** Time of the last message that asked for a reply: typed, or sent by another session or T3 Code. */
  askedAt: string;
  said: Said[];
  edited: Map<string, number>;
  read: Map<string, number>;
  lastTest: { command: string; output: string; failed: boolean } | null;
  started: Started[];
  opened: Opened[];
  /** Context of the last main-thread call: input + cache read + cache write. */
  context: number;
  /** The highest context of any main-thread call. A compaction lowers `context`, not this. */
  peak: number;
  /** Time of the last main-thread assistant call, ISO. */
  lastCallAt: string;
  /** Cache lifetime of that call in minutes: 60, or 5 when only the 5-minute cache was written. */
  ttlMinutes: number;
  entrypoint: string;
  isTeammate: boolean;
  hasTypedPrompt: boolean;
  cwd: string;
}

const TEST_RE = /\b(test|tsc|pytest|vitest|jest|build|typecheck|lint|check)\b/;
// Wrappers Claude Code writes around things the user did not type as a prompt.
const NOT_TYPED = /^(<local-command-|<command-message>|<task-notification|<system-reminder|<bash-(input|stdout|stderr)|\[Request interrupted|Caveat:)/;

// A message from another session: a tag, often with a line in front of it.
const OTHER_SESSION = /^(Another Claude session sent a message:\s*)?<(teammate|agent|cross-session)-message[\s>]/;

// What T3 Code sends into a thread by itself, as a user turn: news of a pull request it watches,
// and the result of a delegated task (#36, #37). The whole opening is matched, so a message the
// user typed that only starts the same way is kept.
const T3_NOTICE = /^(Update on pull request #\d+ \(https?:\/\/\S+\), which T3 Code is watching for you:(?=\s*(?:\n|$|- ))|Delegated task node:\S+ \(.*\) in child thread thread:\S+ \[\w+\]:(?=\s*(?:\n|$)))/;

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b) => (b && typeof b === "object" && (b as { type?: string }).type === "text" ? String((b as { text?: string }).text ?? "") : "")).filter(Boolean).join("\n");
}

// T3 Code puts a note in front of messages that a person did not type in the thread
// (orchestrationV2.ts withMessageSenderNote): sent through its tools or CLI, by another
// thread's agent, or by a scheduled task. The tools note is dropped, since a person usually
// sent it; a note naming another sender is kept in short form.
const T3_NOTE = /^\[T3 Code: ([^\]]*)\]\s*/;

function withoutT3Note(text: string): string {
  const m = T3_NOTE.exec(text);
  if (!m) return text;
  const body = text.slice(m[0].length);
  const agent = /^the agent in T3 thread ("[^"]*")/.exec(m[1]!);
  const from = m[1]!.startsWith("this message came through T3 Code's tools") ? ""
    : agent ? `[from T3 thread ${agent[1]}]`
    : m[1]!.startsWith("scheduled task") ? "[from a T3 scheduled task]"
    : m[0].trim();
  return `${from} ${body}`.trim();
}

/** A slash command as the user typed it, or null. */
function slashCommand(text: string): string | null {
  const name = /<command-name>\s*(\/[^<\s]+)\s*<\/command-name>/.exec(text);
  if (!name) return null;
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text);
  return `${name[1]} ${args?.[1]?.trim() ?? ""}`.trim();
}

export function parseTranscript(path: string): Session {
  const s: Session = {
    typed: [], askedAt: "", said: [], edited: new Map(), read: new Map(), lastTest: null, started: [], opened: [],
    context: 0, peak: 0, lastCallAt: "", ttlMinutes: 60, entrypoint: "", isTeammate: false, hasTypedPrompt: false, cwd: "",
  };
  const uses = new Map<string, { name: string; input: Record<string, unknown>; ts: string }>();
  const order: string[] = [];
  const results = new Map<string, { text: string; error: boolean }>();
  const finished = new Set<string>();
  const seenCalls = new Set<string>();
  let answering = false; // the last message in `said` belongs to the turn being read

  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line) continue;
    // Completion notices are stored in several entry types (user messages, queue operations,
    // attachments), so they are read from the raw line.
    if (line.includes("<task-notification>")) {
      for (const id of line.matchAll(/<(?:tool-use-id|task-id)>([^<]+)</g)) finished.add(id[1]!.trim());
    }
    if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) continue;
    let o: Record<string, unknown>;
    try { o = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    if (o.isSidechain) continue;
    const message = o.message as { id?: string; content?: unknown; usage?: Record<string, unknown> } | undefined;
    if (!message || typeof message !== "object") continue;
    const ts = String(o.timestamp ?? "");
    if (typeof o.entrypoint === "string") s.entrypoint = o.entrypoint;
    if (o.agentName || o.teamName) s.isTeammate = true;
    // T3 Code sends every prompt through the SDK, so its prompts are "sdk", not "typed".
    if (o.promptSource === "typed" || (o.promptSource === "sdk" && o.entrypoint === "t3-code")) s.hasTypedPrompt = true;
    if (typeof o.cwd === "string") s.cwd = o.cwd;
    const blocks: Record<string, unknown>[] = Array.isArray(message.content)
      ? (message.content as Record<string, unknown>[]) : [{ type: "text", text: message.content ?? "" }];

    if (o.type === "user") {
      for (const b of blocks) {
        if (b?.type === "tool_result") results.set(String(b.tool_use_id), { text: textOf(b.content), error: Boolean(b.is_error) });
      }
      const text = withoutT3Note(textOf(message.content).trim());
      if (!text || o.isMeta || o.isCompactSummary || o.isVisibleInTranscriptOnly) continue;
      answering = false;
      if (OTHER_SESSION.test(text) || T3_NOTICE.test(text)) { s.askedAt = ts; continue; }
      const slash = slashCommand(text);
      if (slash) { if (slash !== "/clear") { s.typed.push({ ts, text: slash }); s.askedAt = ts; } continue; }
      if (NOT_TYPED.test(text)) continue;
      s.typed.push({ ts, text }); s.askedAt = ts;
      continue;
    }

    // assistant
    const usage = message.usage;
    if (usage && message.id && !seenCalls.has(message.id)) {
      seenCalls.add(message.id);
      const n = (k: string) => Number(usage[k] ?? 0);
      const context = n("input_tokens") + n("cache_read_input_tokens") + n("cache_creation_input_tokens");
      if (context > 0) {
        s.context = context; s.peak = Math.max(s.peak, context); s.lastCallAt = ts;
        const cc = usage.cache_creation as Record<string, number> | undefined;
        if (cc) s.ttlMinutes = (cc.ephemeral_1h_input_tokens ?? 0) === 0 && (cc.ephemeral_5m_input_tokens ?? 0) > 0 ? 5 : 60;
      }
    }
    const said = blocks.filter((b) => b?.type === "text").map((b) => String(b.text ?? "")).join(" ").trim();
    if (said) {
      if (answering) s.said[s.said.length - 1]!.midTurn = true;
      s.said.push({ ts, text: said });
      answering = true;
    }
    for (const b of blocks) {
      if (b?.type !== "tool_use") continue;
      const input = (b.input ?? {}) as Record<string, unknown>;
      uses.set(String(b.id), { name: String(b.name), input, ts }); order.push(String(b.id));
      if (b.name === "TaskStop") finished.add(String(input.task_id ?? ""));
      const file = typeof input.file_path === "string" ? input.file_path : "";
      if (file && (b.name === "Edit" || b.name === "Write" || b.name === "NotebookEdit")) s.edited.set(file, (s.edited.get(file) ?? 0) + 1);
      if (file && b.name === "Read") s.read.set(file, (s.read.get(file) ?? 0) + 1);
    }
  }

  const bash: { ts: string; command: string; result: { text: string; error: boolean } }[] = [];
  for (const id of order) {
    const u = uses.get(id)!; const r = results.get(id) ?? { text: "", error: false };
    const command = typeof u.input.command === "string" ? u.input.command : "";
    if (u.name === "Bash") bash.push({ ts: u.ts, command, result: r });
    const taskId = /^Command running in background with ID: (\w+)/.exec(r.text)?.[1];
    const isAgent = u.name === "Agent" || u.name === "Task";
    const teammate = isAgent && /^Spawned successfully/.test(r.text);
    const background = Boolean(u.input.run_in_background) || Boolean(taskId) || teammate || (isAgent && /^Async agent launched/.test(r.text));
    if (background && !finished.has(id) && !(taskId && finished.has(taskId))) {
      const output = /written to: (\S+?)\.? /.exec(r.text)?.[1];
      s.started.push({
        ts: u.ts, kind: isAgent ? "subagent" : "background command",
        what: String(u.input.description ?? u.input.name ?? ""), command: command || String(u.input.prompt ?? ""),
        ...(output ? { output } : {}),
        ...(teammate ? { teammate: true as const } : {}),
      });
    }
    if (u.name === "Bash" && /\bgh (issue|pr) create\b/.test(command) && !r.error) {
      for (const url of new Set(r.text.match(/https:\/\/github\.com\/\S+\/(?:issues|pull)\/\d+/g) ?? [])) {
        const title = /--title[ =]("[^"]*"|'[^']*')/.exec(command)?.[1]?.slice(1, -1) ?? "";
        s.opened.push({ ts: u.ts, url, title, later: [] });
      }
    }
  }
  for (const o of s.opened) {
    const num = o.url.split("/").pop()!; const kind = o.url.includes("/pull/") ? "pr" : "issue";
    const re = new RegExp(`\\bgh ${kind} (merge|close|reopen|ready)\\b[^|;&]*\\b${num}\\b`);
    for (const b of bash) { const m = b.ts > o.ts && !b.result.error ? re.exec(b.command) : null; if (m) o.later.push(m[1]!); }
  }
  for (let i = bash.length - 1; i >= 0; i--) {
    const b = bash[i]!;
    if (TEST_RE.test(b.command)) { s.lastTest = { command: b.command, output: b.result.text, failed: b.result.error }; break; }
  }
  return s;
}

/**
 * Background jobs that will report back with a <task-notification> and have not yet: what the
 * status line waits on. Teammates are left out, since they never send one.
 */
export function pendingJobs(s: Session): number {
  return s.started.filter((j) => !j.teammate).length;
}
