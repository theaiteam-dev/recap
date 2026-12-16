# handoff-note

A Claude Code mod for the skim context handoff (`docs/context-handoff.md`). After a session is cleared, it
shows one line under the prompt saying what the previous context was doing, and `/note` opens the handoff
note in a pane. Esc or `/note` again closes it. The pane prints nothing into the conversation, so the note
costs no tokens to look at.

It reads `~/.cache/skim-handoff/loaded/<session>.md`, written by `cp-handoff session-start`, and falls back
to `~/.cache/skim-handoff/sessions/<session>.md`, the live note of the current session. Load it with
`CLAUDE_CODE_PLUGIN_DIRS` or `claude --plugin-dir`.
