# Recap

When the prompt cache goes cold, don't reopen the whole season. Start the next episode with a cold open.

Recap is a set of Claude Code hooks. After every turn it writes a short recap of the session from the transcript, with no model call (one optional part, [earlier decisions](#earlier-decisions-off-by-default), uses one). Before the prompt cache expires, or when the context grows past a size limit, it can clear the session, and the next session starts from the recap instead of the full history.

Why: when a long session sits idle past the cache lifetime, the next prompt pays to cache the whole context again. Clearing costs nothing until the next prompt, and the recap is a few thousand tokens.

Status: early. It runs on Linux and macOS with [herdr](https://herdr.dev) panes and [T3 Code](https://t3.codes) threads (tested on T3 0.1.16). Codex and Antigravity support is planned.

## Goals

1. **Clear before the cache goes cold.** A long session that sits idle is cleared shortly before its prompt cache expires, and one that grows past the size limit is cleared once the turn ends, so the next prompt starts from a recap of a few thousand tokens instead of re-caching the whole context.
2. **Work where the agents run.** herdr panes first, then T3 Code threads, then Codex and Antigravity. The recap, the triggers and the loader are shared; each environment gets a small adapter for how it names a session, clears it and shows a message.
3. **Always show whether the recap is ready.** Before a clear, you can see whether the recap is current, one turn behind, waiting on background work, or missing, and how long the cache has left. After a clear, the new session always says what it loaded, or that it loaded nothing and how to resume the old session.
4. **Never lose work quietly.** A clear is refused when it would drop something: text in the input box (herdr panes only; see the T3 section), a turn in progress, background work that has not reported back. A prompt sent to a large session whose cache has already expired can be stopped before it re-caches everything.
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
- the last ten assistant messages, without progress notes (one line of up to 200 characters that is not the turn's last message), each clipped at 3,000 characters, 32,000 in total
- last, when the session started from a recap: that recap, under "Carried from earlier sessions" (see below)

In a replay of 39 sessions cut at 200k tokens, a blind judge scored continuations that started from this note the same as continuations with the full context. A two-pass model summary scored no better and was the only form that introduced wrong facts.

### Carried from earlier sessions

A session that started from a recap ends its own recap with that recap ([#28](https://github.com/theaiteam-dev/recap/issues/28)), so a fact survives more than one clear: session C loads B's recap, which still holds A's. The section's heading says how to read it: `## Carried from earlier sessions (older: where a newer message above says otherwise, the newer one holds)`. Recap does not look for conflicting values itself.

The section holds one block per earlier session, newest first, each headed `### Carried session <id>, ended <time>`. A loaded recap's own carried blocks come along, up to 3 sessions back. Whole blocks are dropped, oldest first, until the section is 20,000 characters or less. A newest block over 20,000 characters on its own is shortened the way a long recap is (below) and ends with a line naming its full copy in `loaded/`. The block's text comes from `loaded/<session>.md`, the exact recap the session started from. The ledger's `stop` line records `carried_hops` (blocks) and `carried_chars` (the section's length), both 0 when the session loaded nothing.

### Earlier decisions (off by default)

The recap shows the user's last ten messages. With `RECAP_DECISIONS=1`, a long session also gets a list of what the user decided before those, in the user's own words ([#34](https://github.com/theaiteam-dev/recap/issues/34)). This is the only part of recap that calls a model, and it does so through your own Claude login.

It runs in a herdr pane or T3 thread once the session's context has reached `RECAP_DECISIONS_MIN` (150k) at any point, a later compaction included, and the user has typed more than ten messages. The Stop hook starts it in the background and never waits for it. It runs again each time five more messages have left the last ten.

1. A script splits the older messages into lines with ids. Text the user pasted, slash commands, and messages from other agents or scheduled tasks are left out.
2. Haiku picks the ids of lines that may hold a decision. It sees the part of the agent's message each line answers.
3. Haiku then keeps each picked idea or cuts it as finished, replaced by a later idea, or not a decision. An idea it gives no clear answer for stays.
4. The script copies the text of what is left. The model never writes any of it.

The list is `sessions/<session>.decisions.md` under the data directory. The recap's header names it, along with the lists of up to 3 sessions before it, and tells the new session to read it. Older messages the list does not cover yet are in the same file word for word, up to 20,000 characters, so the file is complete while the model runs and when a call fails. What was cut is in `sessions/<session>.decisions-cut.md`, each with the reason.

On four long threads, three runs each, it kept 34 of 36 decisions that the last ten messages do not cover. A run takes about 20 to 60 seconds and costs roughly 1 to 2 cents at API prices.

### Long recaps

Claude Code caps a hook's `additionalContext` at 10,000 characters. Over that, it saves the text to a file and gives the model only the path and a 2,000-character preview ([#25](https://github.com/theaiteam-dev/recap/issues/25)). The cap applies to each hook by itself, so the settings list several `SessionStart` hooks, `session-start 1/4` to `session-start 4/4`, and a recap over 9,500 characters goes out in as many parts as it needs, each at most 9,500 characters.

- Claude Code runs the hooks at the same time. Hook 1 loads the recap, cuts it between messages (inside one only when the parts would not hold it otherwise), prints the first part and leaves the others in `parts/`. The other hooks wait for theirs, up to 8 seconds, and delete the file as they take it.
- Each part says which it is, counting only the parts in use ("part 2 of 3"), since they can arrive in any order. Part 1 names the full recap in `loaded/`.
- A hook with nothing to send prints nothing and exits normally. So a short recap comes from hook 1 alone, and nothing is added when no recap loads.

A recap too long for all the hooks together is shortened until it fits. It keeps, in this order:

1. the header: working directory, branch, transcript path and the first request;
2. the state: `git status` and unpushed commits, the last test or build, work not reported finished, files edited, and issues and pull requests opened;
3. the messages, shown oldest first in one section ([#37](https://github.com/theaiteam-dev/recap/issues/37)). They are chosen in this order: the user's first request, the newest message and the newest reply, the user's newest message, the reply before the newest one, the user's other messages, the agent's other replies, the last two newest first. A message that does not fit is passed over and older ones are still tried. Only the newest message and the last two replies are ever clipped; the second of those gets the room the user's messages leave. A line such as `[2 messages left out here]` marks each place where messages are missing;
4. the files read, if there is room;
5. the blocks carried from earlier sessions, newest first, whole blocks only, while they fit, under the section's heading. An older block never goes in without the newer ones. The last line names each block left out by session and end time ("carried session <id> (ended 2026-12-16 10:05Z)"); the full recap always holds them.

The last line names the full recap, `loaded/<new session>.md` under the data directory, and the time of the newest message left out: "Older detail is in `<path>`. Read it if you need the messages left out here, the newest from 2026-12-16 10:17Z." A recap that fits is sent whole.

## How it works

| Hook | What it does |
|---|---|
| `Stop` | Rewrites the recap for the session (about 40 ms on a 3.9 MB transcript). Schedules a size or idle trigger. |
| `SessionStart` (matcher `clear\|startup`) | On `clear`, and on `startup` in a T3 thread when T3 started a fresh context (see below), loads the recap saved for this pane or T3 thread into the new session, once, and shows `Loaded recap from 14:02: <summary>` (with the date, `Dec 12 17:00`, when the recap is from another day; a recap of any age loads). When it loads none it says why (none written, already loaded once, session was skipped, or no link to the old session) and gives `claude --resume <old session id>` where it knows the id. Outside a herdr pane or T3 thread it loads nothing and says nothing. T3 does not show this message (see Known limits). |
| `UserPromptSubmit` | Tells you when a prompt will re-cache a large context whose cache has gone cold, and that `/clear` resumes from the recap when `/clear` in this herdr pane would load it. With `RECAP_BLOCK_COLD=1`, blocks a typed prompt to an expired cache instead, when `/clear` would load a current recap (see below). In a T3 thread it only gives the notice, without the `/clear` advice (see below). |

Triggers. The Stop hook schedules one per turn, as a detached process that sleeps until it is due. A new turn in the same session kills the previous turn's trigger if it is still sleeping (the ledger logs it as `user returned` with `cancelled: true`), and a trigger that wakes after a newer turn stands down.

- **Size:** context at or above `RECAP_SIZE` (200k tokens).
  - herdr pane: fires 5 seconds after the turn, then waits while the pane is focused, so a reply being read is not cleared. It stops waiting 5 minutes before the cache expires.
  - T3 thread: fires `RECAP_T3_SIZE_DELAY_MIN` minutes (10) after the turn. T3 reports no focus, so the delay is what leaves time to read the reply. It stands down if any turn ran in the thread since.
- **Idle:** context between `RECAP_IDLE_MIN` (100k) and `RECAP_SIZE` on the 1-hour cache. Fires 5 minutes before the cache expires, in herdr and T3 alike. If that time has already passed when the turn ends, no trigger is scheduled and the ledger logs `skip idle` with the reason; the `UserPromptSubmit` notice covers a cold cache.

The triggers clear only when `RECAP_AUTOCLEAR=1`. Unset, or set to anything else:

- herdr pane: a herdr notification, "Recap ready", with the minutes left before the cache expires, or that it has expired.
- T3 thread: nothing is sent to the thread and no `t3` command runs, in the Stop hook or the trigger; the outcome goes to the ledger only. Any message to a thread starts a paid turn, and T3 shows no hook notice outside a turn.

In a herdr pane, a clear is refused, with a herdr notification instead, when the input box holds text (read twice), a background command or subagent has not reported back, the pane is working or blocked, or herdr reports a different session in the pane.

In a T3 Code thread (`T3CODE_THREAD_ID` set, or `CLAUDE_CODE_ENTRYPOINT=t3-code`), the thread is the session's key and the trigger's target, also when T3 itself runs inside a herdr pane: every thread there shares the pane's `HERDR_PANE_ID`. The clear is `t3 thread send <thread> "/clear"`, which T3 runs as a local command with no model call. With `RECAP_AUTOCLEAR=1`, the Stop hook reads the thread's run count with `t3 thread show` (about 0.3 s); if that takes more than 1.5 s, it schedules nothing and logs `skip arm`, so a slow `t3` cannot hold up the end of a turn. The clear is refused, with the reason in the ledger, when:

- a background command or subagent has not reported back;
- the thread is archived or snoozed;
- the thread works for another agent (`worker thread`): a subagent thread, a thread delegated from another thread, or a thread an agent created (for example through T3's MCP launch tool);
- the thread has a run in progress, a question waiting, background work, or waits on another thread;
- the thread ran another turn since the Stop hook (its run count changed: `user returned`), or the run count was not recorded (`no run count`);
- a clear already started a later session of the same chain in the thread (`user returned`, with `holder`). A Stop hook that finds this does not write the record or schedule a trigger (`skip arm`), and the trigger checks it again right before it writes the record and sends `/clear`. The herdr trigger does the same.

The T3 trigger does not check for unsent text in T3's composer before it sends `/clear`. The input-box check above applies to herdr panes only.

The loader finds the cleared session from the pane or thread record. It also reads the new transcript's `derived-from` entry (`via: "clear"`) and prefers it when present, but in a T3 thread on Claude Code 2.1.348 that entry reached the file only after the SessionStart hooks returned, so there the record is what is used.

Only interactive sessions are handled: Claude Code in a terminal (`cli`) and T3 Code threads (`t3-code`). Teammate sessions, headless `claude -p` runs and subagents are skipped. In the recap, every prompt in a T3 thread counts as a typed message, and the note T3 puts in front of messages sent through its tools ("[T3 Code: this message came through T3 Code's tools...]") is dropped from the recap; messages from another thread's agent or a scheduled task keep a short "[from T3 thread ...]" or "[from a T3 scheduled task]" tag.

Blocking prompts to a cold cache (off by default, `RECAP_BLOCK_COLD=1` turns it on): a prompt is not sent, and makes no model call, when all of these hold:

- you typed it (the hook's `source` is `user`, or there is no `source` and the prompt does not start with a tag Claude Code puts on its own turns, such as `<task-notification>`). Loop and scheduled wakeups, background task reports and messages from other sessions are never blocked;
- the cache has expired (idle longer than the cache lifetime);
- the context is at least `RECAP_IDLE_MIN`;
- the recap is current: the Stop hook wrote it, no prompt or interruption marker reached the transcript after it, and no assistant entry more than 2 s after it (the saved turn's last reply can land just after the hook). Local commands such as `/context` do not count;
- `/clear` in this pane would load it (the pane record names this session and its recap);
- the session is not in a T3 thread.

Otherwise the prompt gets the notice, which shows from 5 minutes before the cache lifetime ends. The block message says how long the session was idle and how large it is, that `/clear` starts a new session from the recap, and repeats your prompt so you can send it again. A prompt that starts with `++` goes through anyway. The hook cannot rewrite a prompt, so the `++` reaches the model with it; the hook tells the model to ignore it. The marker is not `!!` because `!` at the start of the input box switches Claude Code to shell mode. A leading T3 Code line (`[T3 Code: this message came through T3 Code's tools, ...]`) is ignored for the marker and left out of the repeated prompt.

Only prompts a person typed are blocked. Claude Code marks each prompt with a source; turns it sends itself (background task reports, `/loop` and scheduled wakeups, messages from other sessions) only get the notice, so they are never lost. T3 Code runs Claude through the Agent SDK, so a prompt typed in a T3 thread arrives with source `sdk`; in a T3 session (`T3CODE_THREAD_ID` set, or `CLAUDE_CODE_ENTRYPOINT=t3-code`, the same test that picks the thread as the key) such a prompt counts as typed unless it starts with T3's tools line (a message from another agent or script).

In a T3 thread the hook never blocks (blocking there is a separate decision). Its notice says that `/clear` resumes from the recap when the thread record would load it, as in a herdr pane.

T3's own resets (`/clear` typed in the composer, Start fresh, a `freshContext` send) reach Claude as a new session with source `startup`, not `clear` ([#12](https://github.com/theaiteam-dev/recap/issues/12)). T3 also starts sessions with `startup` that already hold the thread's earlier context in their first prompt (the first switch to Claude after another provider, a rewind to the thread's start, recovery of a lost conversation), and for a scheduled task's side run. Loading there would put the same work into the session twice. So on `startup` the loader acts only when:

- `CLAUDE_CODE_ENTRYPOINT` is `t3-code` and `T3CODE_THREAD_ID` is set, and the session is not a subagent;
- the thread record names an earlier session;
- T3's state database (`$T3CODE_HOME/userdata/statev2.sqlite`, default `~/.t3/userdata/statev2.sqlite`, opened read-only) shows the thread's run in progress (status `starting` or `running`) with `freshContext: true`, and its message was not sent by a scheduled task;
- the same database lists the new session as one T3 started for the thread (see below).

Anything else, including a missing database or a schema it does not recognize, loads nothing, and the ledger gets `no load` with `source: "startup"` and the reason: `t3 state unreadable`, `no run in progress`, `not a fresh start`, `scheduled task` or `not the thread's own session`. A fresh start then loads the way a clear does, through the thread record, with the same size limit (see Long recaps). The `load` and `no load` lines keep the T3 run id (`run`).

In a T3 thread, recap acts only for the thread's own Claude sessions. A `claude -p` run from the agent's shell inherits `CLAUDE_CODE_ENTRYPOINT=t3-code` and `T3CODE_THREAD_ID`, and without this check it loaded the thread's recap on a fresh start, wrote the thread record, and could make the next fresh start load its own recap instead of the thread's work. T3 starts each Claude session of a thread with a session id it chose and keeps it in the state database (`orchestration_v2_projection_provider_threads`, `nativeThreadRef.nativeId`). A session that no row of the thread names gets nothing from recap: its `startup` loads nothing, and its Stop writes no recap, no record and no trigger (ledger `skip`, `why: "not the thread's own session"`). After a `/clear` typed in a live session T3 lists the new id only once the session reports it, after SessionStart and before the turn's Stop, so a `clear` checks the session it was cleared from instead. An unreadable database fails closed in all three places (`t3 state unreadable`).

A second `/clear` or fresh start can come before the session the first one started ever reached a Stop (no turn ended, or its first turn was interrupted). That session is gone, and the new one starts empty, so the loader loads the same recap again, from that session's copy in `loaded/`, and logs `via: "retry"`. This applies to `clear` and to a fresh `startup` alike. "Already loaded once" is left for a record that names a session with no recap of its own after it reached a Stop (in practice only records written before v1 marked `consumed`), or when the loaded copy and the original recap are both gone. The table of every T3 event that starts a session, and which ones load, is in [#12](https://github.com/theaiteam-dev/recap/issues/12).

## Install

Requires [Bun](https://bun.sh), Claude Code, and herdr or T3 Code.

```sh
git clone https://github.com/theaiteam-dev/recap ~/recap
```

Add the hooks to `~/.claude/settings.json`:

```json
{
  "hooks": {
    "Stop": [{ "hooks": [{ "type": "command", "command": "f=~/recap/bin/recap.ts; [ -f \"$f\" ] && bun \"$f\" stop || true" }] }],
    "SessionStart": [{ "matcher": "clear|startup", "hooks": [
      { "type": "command", "command": "f=~/recap/bin/recap.ts; [ -f \"$f\" ] && bun \"$f\" session-start 1/4 || true", "timeout": 10 },
      { "type": "command", "command": "f=~/recap/bin/recap.ts; [ -f \"$f\" ] && bun \"$f\" session-start 2/4 || true", "timeout": 10 },
      { "type": "command", "command": "f=~/recap/bin/recap.ts; [ -f \"$f\" ] && bun \"$f\" session-start 3/4 || true", "timeout": 10 },
      { "type": "command", "command": "f=~/recap/bin/recap.ts; [ -f \"$f\" ] && bun \"$f\" session-start 4/4 || true", "timeout": 10 }
    ] }],
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "f=~/recap/bin/recap.ts; [ -f \"$f\" ] && bun \"$f\" prompt || true" }] }]
  }
}
```

The four `SessionStart` entries share a long recap (see Long recaps). For another number of hooks, list `1/N` to `N/N`, up to 9. A single entry with plain `session-start` also works: it sends one part of at most 9,500 characters.

Automatic clearing is off by default; the triggers notify instead. Turn it on with `RECAP_AUTOCLEAR=1` in the hook environment. Any other value, including `0`, leaves it off.

Optional: the `mods/recap-note` mod shows one line under the prompt. Once context reaches `RECAP_IDLE_MIN` it says whether the recap is ready, refreshed each minute. It shows no line for a session outside a herdr pane and a T3 thread, where `/clear` loads no recap:

- `recap current (turn ended 14:02) · 184k · cache warm, 23 min left`
- `recap one turn behind: last turn interrupted` (an interrupted turn runs no Stop hook, so the transcript is newer than the recap)
- `recap waiting on 2 background jobs` (teammates are not counted: they never report back as a background job)
- `cache expires in 4 min · /clear now resumes from the recap`
- `cache cold · /clear resumes from the recap`
- `cache cold · this pane's recap belongs to another session` (also after `cache expires in 4 min`): the pane record, which `/clear` loads from, names another session, so `/clear` here would not load this session's recap
- `no recap for this session` (none written yet, or the session was skipped)
- `recap updates when this turn ends` (a turn is running, including one waiting on a permission prompt or a question)

After a clear it shows what the previous context was doing until the first prompt, and `/note` opens the recap in a pane without sending it to the model. Load it with `claude --plugin-dir ~/recap/mods/recap-note` or `CLAUDE_CODE_PLUGIN_DIRS`. The mod runs in Claude Code's terminal UI and reads the session's own state by session id, and the pane record (`panes/<key>.json`, with the key the hooks use) to check that `/clear` would load this session's recap; T3 Code threads do not show mod UI.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `RECAP_AUTOCLEAR` | unset | `1` lets the triggers clear. Unset or any other value notifies only. |
| `RECAP_SIZE` | `200000` | Size trigger, in context tokens. |
| `RECAP_IDLE_MIN` | `100000` | Smallest context the idle trigger and the cold-prompt notice or block act on, and the context at which the mod shows its status line. |
| `RECAP_BLOCK_COLD` | unset | `1` blocks a typed prompt sent to an expired cache when `/clear` would load a current recap. Anything else only shows the notice. Start a prompt with `++` to send it anyway. |
| `RECAP_DIR` | `~/.cache/recap` | Where recaps, pane records and the ledger are kept. |
| `RECAP_SPLIT` | unset | `1` assigns each chain of sessions to clear or control, for measuring. |
| `RECAP_T3_SIZE_DELAY_MIN` | `10` | Minutes after the turn at which a T3 thread's size trigger fires. |
| `RECAP_DECISIONS` | unset | `1` lists the user's earlier decisions in long sessions. Sends the user's messages and parts of the agent's replies to Haiku through your Claude login. |
| `RECAP_DECISIONS_MIN` | `150000` | Highest context a session must have reached before the list is made. |
| `RECAP_IDLE_DELAY_S` | unset | Test only. Fires the idle trigger this many seconds after the turn instead of 5 minutes before the cache expires. The size trigger keeps its delay. |
| `RECAP_T3_BIN` | `t3` | Test only. The T3 Code CLI to run; the unit tests point it at a stub. |
| `RECAP_CLAUDE` | `claude` | The Claude Code CLI the decision list runs. Set it to a full path if the hooks do not have `claude` on their `PATH`. |

## Files and privacy

Everything stays on your machine, unless you turn on `RECAP_DECISIONS`: that sends the user's messages and parts of the agent's replies to Haiku through your Claude login. Under the data directory: `sessions/` holds each session's recap and state, `panes/` maps herdr panes and T3 threads (`t3--<thread>`) to sessions, `loaded/` holds the recap a cleared session started from, `parts/` briefly holds the parts of a long recap, and `ledger.jsonl` records every decision. Recaps contain your conversation text, so treat the directory like your transcripts.

### Ledger

One JSON object per line, with `at` and `event`, in `ledger.jsonl` under the data directory: `RECAP_DIR` when set, else `~/.cache/recap`. A `fire` line's `outcome` says what the trigger did: `cleared`, `notify only`, `user returned` (a turn started or ended after the trigger was scheduled, or a later session holds the pane or thread record, so it stood down; `cancelled: true` when the next Stop hook killed it while it slept), `input box not empty`, `worker thread`, `no run count`, and others. A `load` line records `chars` (the recap's length), `full` (the length of the complete string had it been sent whole), `sent` (the length actually sent, all parts together), `parts` (how many hooks it took) and `split` (`true` when the recap was shortened; see Long recaps). A `part missing` line means a hook waited 8 seconds and hook 1 left it nothing. Ledgers written before v1 use two names for `user returned`: `superseded` and `turn in progress`. Count them together, for example:

```sh
jq -r 'select(.event=="fire") | .outcome | if .=="superseded" or .=="turn in progress" then "user returned" else . end' \
  "${RECAP_DIR:-$HOME/.cache/recap}/ledger.jsonl" | sort | uniq -c
```

In code, `outcomeName()` in `src/ledger.ts` does the same mapping.

Claude Code can run the Stop hook before the turn's reply reaches the transcript. The hook waits up to 1.8 s for it. If the reply is still missing, the hook writes nothing, logs `stale read` (with the turn-old `context` and `lastCallAt` it parsed), and starts a detached `recap stop-late`, so the turn ends without waiting. The late Stop polls the transcript for up to 30 s and logs `stale reread` with one of these outcomes:

- `reply landed`: it writes the recap, state and record, logs the turn's `stop` line with `late: true`, and plans the trigger from the new reply's context and call time.
- `reply never landed` (an aborted or crashed turn): it does the same from what is on disk, and takes the call as made when the hook ran, since a Stop always follows a model call.
- `next turn started` or `superseded` (a later prompt or Stop now owns the session): it writes nothing, and the later turn's Stop writes the recap.

It runs the same checks as the hook (eligibility and the T3 own-session check) before it writes, and it leaves the pane or thread record alone if another session wrote it after the hook ran (`keep record`). The hook cancels the previous turn's sleeping trigger itself, without waiting for the late Stop. Each turn ends with at most one `stop` line, so a `stop` that repeats the previous turn's context for the same session has a `stale reread` line before it.

## Commands

```sh
bun bin/recap.ts note <transcript.jsonl>   # print the recap for any transcript
```

`stop`, `session-start` and `prompt` are the hooks; `fire` is scheduled by the Stop hook, and `stop-late` is started by it when the turn's reply was not on disk yet. `decide` is started by it to list the user's earlier decisions.

## Known limits

- Only herdr panes and T3 threads are cleared. Elsewhere the recap is written but nothing is scheduled.
- A T3 reset (`/clear` in the composer, Start fresh, `freshContext`) is recognized by reading T3's internal state database (T3 0.1.16 schema). If a T3 update changes that schema, the loader loads nothing on these resets and logs `t3 state unreadable`; the CLI clear still loads. Asking T3 to pass the reset reason to Claude would remove this dependency.
- The cold-prompt hook never blocks in a T3 thread.
- The T3 trigger does not check for unsent text in T3's composer before it sends `/clear`.
- T3 does not show the loader's SessionStart `systemMessage` after a CLI clear, and drops a Stop hook's `systemMessage` on purpose, so a T3 thread gets no "recap ready" or "recap loaded" notice yet.
- T3's own idle compaction can act on the same thread; set it to "never" when Recap clears T3 threads.
- A pane record can outlive its session. Start a fresh `claude` in a pane that held an earlier session, `/clear` before any turn of the new session ends, and the loader loads the earlier session's recap. The "Loaded recap from Dec 12 17:00: ..." message names the recap's date and summary, so an old, unrelated recap is visible. A fix needs a SessionStart hook for `startup` and `resume` that writes the new session into the record.
- The decision list can miss a decision, most often one phrased as a question. In long threads it also keeps some finished items.
- A message sent through T3's tools or CLI counts as the user's, in the recap and in the decision list, even when an agent sent it: T3's note does not say who did.
- The decision list is outside the project, so a new session that asks before reading files elsewhere asks once for it.
- A manual `/clear` loads whatever recap exists. If the last turn was interrupted, the recap is one turn behind; the mod's status line shows this before the clear.
- A headless `claude -p` run inside a pane reports its own session id to herdr, which blocks the clear until the pane reports again.
- In a T3 thread every Stop and every load reads T3's state database (T3 0.1.16 schema). If a T3 update changes that schema, recap does nothing in T3 threads and logs `t3 state unreadable`.
- A session that ever started a teammate is never cleared automatically.
- T3 threads that are subagents, delegated, or created by an agent (`createdBy: "agent"`, which includes threads launched through T3's MCP tools) are never cleared automatically.
- The T3 trigger does not check that the thread still holds the session that scheduled it. A T3 fresh start that takes over the thread record makes an armed trigger stand down (`user returned`, with `holder`). A `startup` the loader does not act on (for example a rewind to the thread's start) leaves the record alone, so a trigger armed before it could still clear the new session. The run-count and transcript checks cover every case that includes a turn. `t3 thread show --json` (T3 0.1.16) reports no field that names the thread's current Claude session.
- A prompt that arrives between the T3 trigger's status check and its `/clear` makes T3 queue the clear after that turn.
- Thread ids are turned into file names by replacing characters outside `A-Za-z0-9_.-`, so two ids that differ only in those characters share a record. Real ids are about 75 characters and do not collide in practice.

## Development

```sh
bun install
bun run check
```

Every test file imports `tests/setup.ts` first. It points `RECAP_DIR` at a temporary directory, stubs the herdr and `t3` CLIs, and drops inherited `RECAP_*`, `HERDR_*`, `T3CODE_*` and `CLAUDE_CODE_ENTRYPOINT` variables, so a test run from any directory or from inside a T3 thread never touches live data or a real thread.

`bun run test` sets a 30-second per-test timeout. Some tests start a dozen bun processes in turn (the hooks, the `t3` stub), and on a loaded machine each start can take a second or more, past bun's default of 5 seconds. Tests that measure time assert their own limits.

## License

MIT
