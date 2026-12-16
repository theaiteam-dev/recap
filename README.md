# Recap

When the prompt cache goes cold, don't reopen the whole season. Start the next episode with a cold open.

Recap is a set of Claude Code hooks. After every turn it writes a short recap of the session from the transcript, with no model call. Before the prompt cache expires, or when the context grows past a size limit, it can clear the session, and the next session starts from the recap instead of the full history.

Why: when a long session sits idle past the cache lifetime, the next prompt pays to cache the whole context again. Clearing costs nothing until the next prompt, and the recap is a few thousand tokens.

Status: early. It runs on Linux with [herdr](https://herdr.dev) panes. T3 Code, Codex and Antigravity support is planned.

## Goals

1. **Clear before the cache goes cold.** A long session that sits idle is cleared shortly before its prompt cache expires, and one that grows past the size limit is cleared once the turn ends, so the next prompt starts from a recap of a few thousand tokens instead of re-caching the whole context.
2. **Work where the agents run.** herdr panes first, then T3 Code threads, then Codex and Antigravity. The recap, the triggers and the loader are shared; each environment gets a small adapter for how it names a session, clears it and shows a message.
3. **Always show whether the recap is ready.** Before a clear, you can see whether the recap is current, one turn behind, waiting on background work, or missing, and how long the cache has left. After a clear, the new session always says what it loaded, or that it loaded nothing and how to resume the old session.
4. **Never lose work quietly.** A clear is refused when it would drop something: text in the input box, a turn in progress, background work that has not reported back. A prompt sent to a large session whose cache has already expired can be stopped before it re-caches everything.
5. **Measure it.** Every decision is logged, so the savings and the cases where it stood down can be counted.

Work is tracked in the [Recap v1 milestone](https://github.com/theaiteam-dev/recap/milestones); [#1](https://github.com/theaiteam-dev/recap/issues/1) is the overview.

## What the recap holds

Built by a script from the transcript:

- working directory, branch and transcript path
- the first request and the last ten messages the user typed
- files edited and read, and the last test or build command with the tail of its output
- `git status` and unpushed commits
- background commands and subagents that never reported back
- issues and pull requests the session opened
- the last ten assistant messages, each clipped at 3,000 characters, 32,000 in total

In a replay of 39 sessions cut at 200k tokens, a blind judge scored continuations that started from this note the same as continuations with the full context. A two-pass model summary scored no better and was the only form that introduced wrong facts.

## How it works

| Hook | What it does |
|---|---|
| `Stop` | Rewrites the recap for the session (about 40 ms on a 3.9 MB transcript). Schedules a size or idle trigger. |
| `SessionStart` (matcher `clear`) | Loads the recap saved for this pane into the new session, once. |
| `UserPromptSubmit` | Tells you when a prompt will re-cache a large context whose cache has gone cold. With `RECAP_BLOCK_COLD=1`, blocks a typed prompt to an expired cache instead, when `/clear` would load a current recap (see below). |

Triggers, inside herdr panes only:

- **Size:** context at or above 200k tokens. Waits until the turn is over and the pane is not focused, then clears.
- **Idle:** context between 100k and 200k on the 1-hour cache. Clears 5 minutes before the cache expires. If that time has already passed when the turn ends, no trigger is scheduled and the ledger logs `skip idle` with the reason; the `UserPromptSubmit` notice covers a cold cache.

The triggers clear only when `RECAP_AUTOCLEAR=1`. Unset, or set to anything else, they send a herdr notification instead: "Recap ready", with the minutes left before the cache expires, or that it has expired.

A clear is refused, with a herdr notification instead, when the input box holds text (read twice), a background command or subagent has not reported back, the pane is working or blocked, or herdr reports a different session in the pane.

Blocking prompts to a cold cache (off by default, `RECAP_BLOCK_COLD=1` turns it on): a prompt is not sent, and makes no model call, when all of these hold:

- you typed it (the hook's `source` is `user`, or there is no `source` and the prompt does not start with a tag Claude Code puts on its own turns, such as `<task-notification>`). Loop and scheduled wakeups, background task reports and messages from other sessions are never blocked;
- the cache has expired (idle longer than the cache lifetime);
- the context is at least `RECAP_IDLE_MIN`;
- the recap is current (the Stop hook wrote it and no message reached the transcript since; local commands such as `/context` do not count);
- `/clear` in this pane would load it (the pane record names this session and has not been used).

Otherwise the prompt gets the notice, which shows from 5 minutes before the cache lifetime ends. The block message says how long the session was idle and how large it is, that `/clear` starts a new session from the recap, and repeats your prompt so you can send it again. A prompt that starts with `++` goes through anyway. The hook cannot rewrite a prompt, so the `++` reaches the model with it; the hook tells the model to ignore it. The marker is not `!!` because `!` at the start of the input box switches Claude Code to shell mode. A leading T3 Code line (`[T3 Code: this message came through T3 Code's tools, ...]`) is ignored for the marker and left out of the repeated prompt.

Only prompts a person typed are blocked. Claude Code marks each prompt with a source; turns it sends itself (background task reports, `/loop` and scheduled wakeups, messages from other sessions) only get the notice, so they are never lost. T3 Code runs Claude through the Agent SDK, so a prompt typed in a T3 thread arrives with source `sdk`; in a T3 session such a prompt counts as typed unless it starts with T3's tools line (a message from another agent or script). How T3 Code shows a block is not confirmed: in one earlier test it was recorded as a `system_notice` in the thread activity.

Only interactive sessions are handled. Teammate sessions, headless `claude -p` runs and subagents are skipped.

## Install

Requires [Bun](https://bun.sh), Claude Code and herdr.

```sh
git clone https://github.com/theaiteam-dev/recap ~/recap
```

Add the hooks to `~/.claude/settings.json`:

```json
{
  "hooks": {
    "Stop": [{ "hooks": [{ "type": "command", "command": "f=~/recap/bin/recap.ts; [ -f \"$f\" ] && bun \"$f\" stop || true" }] }],
    "SessionStart": [{ "matcher": "clear", "hooks": [{ "type": "command", "command": "f=~/recap/bin/recap.ts; [ -f \"$f\" ] && bun \"$f\" session-start || true" }] }],
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "f=~/recap/bin/recap.ts; [ -f \"$f\" ] && bun \"$f\" prompt || true" }] }]
  }
}
```

Automatic clearing is off by default; the triggers notify instead. Turn it on with `RECAP_AUTOCLEAR=1` in the hook environment. Any other value, including `0`, leaves it off.

Optional: the `mods/recap-note` mod shows one line under the prompt after a clear, and `/note` opens the recap in a pane without sending it to the model. Load it with `claude --plugin-dir ~/recap/mods/recap-note` or `CLAUDE_CODE_PLUGIN_DIRS`.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `RECAP_AUTOCLEAR` | unset | `1` lets the triggers clear. Unset or any other value notifies only. |
| `RECAP_SIZE` | `200000` | Size trigger, in context tokens. |
| `RECAP_IDLE_MIN` | `100000` | Smallest context the idle trigger and the cold-prompt notice or block act on. |
| `RECAP_BLOCK_COLD` | unset | `1` blocks a typed prompt sent to an expired cache when `/clear` would load a current recap. Anything else only shows the notice. Start a prompt with `++` to send it anyway. |
| `RECAP_DIR` | `~/.cache/recap` | Where recaps, pane records and the ledger are kept. |
| `RECAP_SPLIT` | unset | `1` assigns each chain of sessions to clear or control, for measuring. |

For one release, the old names from skim are still read: each `SKIM_HANDOFF_*` variable is used when its `RECAP_*` name is unset, and `~/.cache/skim-handoff` is used in place when `~/.cache/recap` does not exist and no directory is set.

## Files and privacy

Everything stays on your machine. Under the data directory: `sessions/` holds each session's recap and state, `panes/` maps herdr panes to sessions, `loaded/` holds the recap a cleared session started from, and `ledger.jsonl` records every decision. Recaps contain your conversation text, so treat the directory like your transcripts.

### Ledger

One JSON object per line, with `at` and `event`. A `fire` line's `outcome` says what the trigger did: `cleared`, `notify only`, `user returned` (a turn started or ended after the trigger was scheduled, so it stood down), `input box not empty`, and others. Ledgers written before v1 use two names for `user returned`: `superseded` and `turn in progress`. Count them together, for example:

```sh
jq -r 'select(.event=="fire") | .outcome | if .=="superseded" or .=="turn in progress" then "user returned" else . end' ledger.jsonl | sort | uniq -c
```

In code, `outcomeName()` in `src/ledger.ts` does the same mapping.

## Commands

```sh
bun bin/recap.ts note <transcript.jsonl>   # print the recap for any transcript
```

`stop`, `session-start` and `prompt` are the hooks; `fire` is scheduled by the Stop hook.

## Known limits

- Only herdr panes are cleared. Elsewhere the recap is written but nothing is scheduled.
- A manual `/clear` loads whatever recap exists. If the last turn was interrupted, the recap is one turn behind, and if there is none the new session starts empty without saying so.
- A headless `claude -p` run inside a pane reports its own session id to herdr, which blocks the clear until the pane reports again.
- A session that ever started a teammate is never cleared automatically.

## Development

```sh
bun install
bun run check
```

## License

MIT
