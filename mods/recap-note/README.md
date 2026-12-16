# recap-note

A Claude Code mod for recap. After a session is cleared, by hand with `/clear` or by a recap trigger
when `RECAP_AUTOCLEAR=1` (unset or any other value: the triggers only notify), it shows one line under
the prompt saying what the previous context was doing, and `/note` opens the recap in a pane. Esc or `/note` again closes it.
The pane prints nothing into the conversation, so the recap costs no tokens to look at.

It reads `<data dir>/loaded/<session>.md`, written by `recap session-start`, and falls back to
`<data dir>/sessions/<session>.md`, the live recap of the current session. The data directory is
`RECAP_DIR` if set, else `~/.cache/recap`. For one release it also reads the old names: `SKIM_HANDOFF_DIR`,
and `~/.cache/skim-handoff` when `~/.cache/recap` does not exist. Load it with `CLAUDE_CODE_PLUGIN_DIRS`
or `claude --plugin-dir`.
