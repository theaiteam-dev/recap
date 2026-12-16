# recap-note

A Claude Code mod for recap. It shows one line under the prompt. Once context reaches `RECAP_IDLE_MIN`
(default 100000) the line says whether the recap is ready to clear to: current, one turn behind, waiting
on background jobs, cache about to expire, cache cold, or no recap. It is worked out each minute from
`<data dir>/sessions/<session>.json` and the end of the transcript by `hooks/status.ts`, which the recap
command's tests cover through `src/status.ts`. A session whose state names no herdr pane and no T3
thread gets no line: `/clear` loads no recap there. The mod also reads the pane record
`<data dir>/panes/<key>.json` (the key worked out as the hooks do), which `/clear` loads from. When it names
another session, the cache-cold and about-to-expire lines say "this pane's recap belongs to another session"
instead of "/clear resumes from the recap". After a session is cleared, by hand with `/clear` or by a
recap trigger when `RECAP_AUTOCLEAR=1` (unset or any other value: the triggers only notify), the line says
what the previous context was doing until the first prompt. `/note` opens the recap in a pane. Esc or `/note` again closes it.
The pane prints nothing into the conversation, so the recap costs no tokens to look at.

It reads `<data dir>/loaded/<session>.md`, written by `recap session-start`, and falls back to
`<data dir>/sessions/<session>.md`, the live recap of the current session. The data directory is
`RECAP_DIR` if set, else `~/.cache/recap`. For one release it also reads the old names: `SKIM_HANDOFF_DIR`,
and `~/.cache/skim-handoff` when `~/.cache/recap` holds no data yet. Load it with `CLAUDE_CODE_PLUGIN_DIRS`
or `claude --plugin-dir`.
