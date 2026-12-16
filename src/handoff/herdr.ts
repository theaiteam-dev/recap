// Thin wrapper over the herdr CLI: pane status, the input box, /clear and notifications.
import { spawnSync } from "node:child_process";

const BIN = process.env.HERDR_BIN_PATH ?? "herdr";

function herdr(args: string[], timeout = 5000): { ok: boolean; out: string } {
  const r = spawnSync(BIN, args, { encoding: "utf8", timeout });
  return { ok: r.status === 0, out: r.stdout ?? "" };
}

export interface PaneAgent { status: string; sessionId: string; focused: boolean }

export function paneAgent(pane: string): PaneAgent | null {
  const r = herdr(["agent", "get", pane]);
  if (!r.ok) return null;
  try {
    const agent = (JSON.parse(r.out) as { result: { agent: { agent_status?: string; focused?: boolean; agent_session?: { value?: string } } } }).result.agent;
    return { status: agent.agent_status ?? "unknown", sessionId: agent.agent_session?.value ?? "", focused: Boolean(agent.focused) };
  } catch { return null; }
}

function screen(pane: string): string | null {
  const r = herdr(["agent", "read", pane, "--source", "visible", "--ansi"]);
  if (!r.ok) return null;
  try {
    const result = (JSON.parse(r.out) as { result: Record<string, unknown> }).result;
    const text = result.text ?? result.output ?? result.content;
    return typeof text === "string" ? text : r.out;
  } catch { return r.out; }
}

const ANSI = /\x1b\[[0-9;]*m/g;

/**
 * Whether Claude Code's input box is empty on a screen snapshot.
 * The box is the lines between the last two horizontal rules and starts at "❯".
 * Empty means nothing after the "❯", or only dim (SGR 2) placeholder text.
 * Returns null when the box cannot be found, which callers treat as not empty.
 */
export function boxIsEmpty(snapshot: string): boolean | null {
  const lines = snapshot.split("\n").map((l) => l.replace(/\r$/, ""));
  const rules: number[] = [];
  lines.forEach((l, i) => { if (/^─{20,}$/.test(l.replace(ANSI, "").trim())) rules.push(i); });
  if (rules.length < 2) return null;
  const box = lines.slice(rules[rules.length - 2]! + 1, rules[rules.length - 1]!);
  if (!box.length || !box[0]!.replace(ANSI, "").trimStart().startsWith("❯")) return null;
  if (box.length > 1 && box.slice(1).some((l) => l.replace(ANSI, "").trim())) return false;
  const raw = box[0]!.slice(box[0]!.indexOf("❯") + 1);
  // Walk the line keeping track of the dim attribute; any visible character that is not dim was typed.
  let dim = false;
  for (const part of raw.split(/(\x1b\[[0-9;]*m)/)) {
    if (part.startsWith("\x1b[")) {
      const codes = part.slice(2, -1).split(";").filter(Boolean);
      if (!codes.length || codes.includes("0") || codes.includes("22")) dim = false;
      if (codes.includes("2")) dim = true;
    } else if (part.replace(/[\s ]/g, "") && !dim) return false;
  }
  return true;
}

export function paneBoxEmpty(pane: string): boolean {
  const snapshot = screen(pane);
  return snapshot !== null && boxIsEmpty(snapshot) === true;
}

export function sendClear(pane: string): boolean { return herdr(["agent", "prompt", pane, "/clear"]).ok; }

export function notify(title: string, body: string): void {
  herdr(["notification", "show", title, "--body", body, "--sound", "none"]);
}
