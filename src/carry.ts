// Carries the recap a session was loaded with into the session's own recap (#28), so a fact
// survives more than one clear. Without it, session B loads A's recap, B's recap covers only B's
// transcript, and C, loading B's recap, has lost A.
//
// The carried section is the last section of the recap, under CARRY_HEADING. It holds one block
// per earlier session, newest first, each labeled "### Carried session <id>, ended <time>": the
// loaded recap's own part, then the blocks that recap carried itself. At most CARRY_HOPS blocks
// are kept, and whole blocks are dropped, oldest first, until the section is CARRY_MAX characters
// or less. A newest block that is over the limit on its own is shortened the way a long recap is
// for loading (fitRecap: header, state, newest messages) and names its full copy in loaded/.
import { CARRY_HEADING } from "./note.ts";
import { fitRecap } from "./split.ts";

/** The most earlier sessions carried. */
export const CARRY_HOPS = 3;
/** The most characters in the carried section, heading included. */
export const CARRY_MAX = 20_000;

const BLOCK = /^### Carried session \S+, ended .+$/;
const TITLE = "# Recap of the previous context";
const WRITTEN = /Note written \[(\d{4}-\d\d-\d\d \d\d:\d\dZ)\]/;

export interface Carried {
  /** The section, ending in a newline; empty when the session loaded no recap. */
  section: string;
  /** Number of earlier sessions in it. */
  hops: number;
  /** section.length. */
  chars: number;
}

/** A recap the session started from: the session it came from, its text, and its copy in loaded/. */
export interface LoadedRecap { from: string; text: string; path: string }

/**
 * A recap's own part and the blocks of its carried section. The carried section starts at the first
 * line equal to CARRY_HEADING; composeNote indents any such line in a recap's own part, so a message
 * that quotes the heading does not start one.
 */
export function splitCarried(note: string): { own: string; blocks: string[] } {
  const lines = note.split("\n");
  const at = lines.indexOf(CARRY_HEADING);
  if (at < 0) return { own: note, blocks: [] };
  const blocks: string[][] = [];
  for (const line of lines.slice(at + 1)) {
    if (BLOCK.test(line)) blocks.push([]);
    blocks[blocks.length - 1]?.push(line);
  }
  return { own: lines.slice(0, at).join("\n").trimEnd(), blocks: blocks.map((b) => b.join("\n").trim()) };
}

/** Indents lines of a recap's own part that would read as the carried heading or a block label. */
function escapeOwn(own: string): string {
  return own.replace(/^(## Carried from earlier sessions|### Carried session )/gm, " $1");
}

const render = (blocks: string[]) => `${CARRY_HEADING}\n\n${blocks.join("\n\n")}\n`;

/** The carried section for a session that loaded `loaded`, or an empty one when it loaded nothing. */
export function carrySection(loaded: LoadedRecap | null): Carried {
  if (!loaded) return { section: "", hops: 0, chars: 0 };
  const { own, blocks: older } = splitCarried(loaded.text);
  const ended = WRITTEN.exec(own)?.[1] ?? "at an unknown time";
  const label = `### Carried session ${loaded.from}, ended ${ended}`;
  const body = own.startsWith(TITLE) ? own.slice(TITLE.length).trim() : own.trim();
  let blocks = [`${label}\n\n${body}`, ...older].slice(0, CARRY_HOPS);
  while (blocks.length > 1 && render(blocks).length > CARRY_MAX) blocks = blocks.slice(0, -1);
  if (render(blocks).length > CARRY_MAX) {
    // Only the newest block is left and it does not fit: keep its header, state and newest messages.
    const room = CARRY_MAX - render([""]).length;
    blocks = [fitRecap(label, body, loaded.path, room).context.trim()];
  }
  const section = render(blocks);
  return { section, hops: blocks.length, chars: section.length };
}

/** A session's recap: its own part, then the carried section when it loaded a recap. */
export function composeNote(own: string, loaded: LoadedRecap | null): { note: string; carried: Carried } {
  const mine = escapeOwn(own);
  const carried = carrySection(loaded);
  return { note: carried.section ? `${mine.trimEnd()}\n\n${carried.section}` : mine, carried };
}
