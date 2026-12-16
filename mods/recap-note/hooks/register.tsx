import type { Register } from 'claude-code'

const PANE = 'recap-note'

type Found = { path: string; summary: string; isLoaded: boolean }

// The data directory, in the same order as dataDir() in src/env.ts: RECAP_DIR, then the legacy
// SKIM_HANDOFF_DIR (empty counts as unset), then ~/.cache/recap if it holds data (ledger.jsonl,
// sessions/, panes/ or loaded/), else ~/.cache/skim-handoff if it exists, else ~/.cache/recap.
// The old names are read for one release.
const dataDir = async ($: any): Promise<string> => {
  const explicit = (await $.env.get('RECAP_DIR')) || (await $.env.get('SKIM_HANDOFF_DIR'))
  if (explicit) return explicit
  const cache = `${await $.env.get('HOME')}/.cache`
  for (const entry of ['ledger.jsonl', 'sessions', 'panes', 'loaded']) {
    if (await $.fs.exists(`${cache}/recap/${entry}`)) return `${cache}/recap`
  }
  return (await $.fs.exists(`${cache}/skim-handoff`)) ? `${cache}/skim-handoff` : `${cache}/recap`
}

// The recap this session started from after a clear, or else its own live recap.
const find = async ($: any): Promise<Found | undefined> => {
  const dir = await dataDir($)
  const id = await $.session.id()
  const loaded = `${dir}/loaded/${id}`
  if (await $.fs.exists(`${loaded}.md`)) {
    let summary = ''
    try { summary = JSON.parse(await $.fs.read(`${loaded}.json`)).summary ?? '' } catch { /* no summary */ }
    return { path: `${loaded}.md`, summary, isLoaded: true }
  }
  const live = `${dir}/sessions/${id}.md`
  return (await $.fs.exists(live)) ? { path: live, summary: '', isLoaded: false } : undefined
}

// The status entry shows only between a clear and the first prompt after it.
const showStatus = async ($: any) => {
  const note = await find($)
  if (!note?.isLoaded || (await $.session.turns()) > 0) return $.ui.status(undefined)
  $.ui.status(`cleared · was: ${note.summary.slice(0, 70) || 'see the recap'} · /note`)
}

// The SessionStart hook writes the recap a moment after the session starts, so look again.
const watch = ($: any) => {
  void showStatus($)
  for (const ms of [1500, 4000, 9000]) $.clock.after(ms, () => void showStatus($))
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'note', description: 'Show the recap for this session' })
    watch($)
    return next(e)
  })

  on('command.run', { command: 'clear' }, async ($, e, next) => {
    const ran = await next(e)
    watch($)
    return ran
  })

  on('prompt.submit', async ($, e, next) => {
    $.ui.status(undefined)
    return next(e)
  })

  // Answers with no text: a text answer from a mod is sent to the model on the
  // next request (tested 2026-11-15), and a pane is not.
  on('command.run', { command: 'note' }, async $ => {
    const open = (await $.ui.panes()).some((p: { id: string }) => p.id === PANE)
    if (open) await $.ui.close({ id: PANE })
    else {
      const note = await find($)
      const title = note?.isLoaded ? 'Recap (Esc closes)' : 'Recap of this session so far (Esc closes)'
      await $.ui.open({ id: PANE, title, focus: true, closeOnEscape: true })
    }
    return {}
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const note = await find($)
    const lines = note ? (await $.fs.read(note.path)).split('\n') : ['No recap for this session yet. One is written at the end of each turn.']
    const room = Math.max(1, (e.viewport?.rows ?? 24) - 2)
    return (
      <Box flexDirection="column">
        {lines.slice(0, room).map((l: string) => <Text>{l || ' '}</Text>)}
      </Box>
    )
  })
}
