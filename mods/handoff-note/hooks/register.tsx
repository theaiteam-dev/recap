import type { Register } from 'claude-code'

const PANE = 'handoff-note'

type Found = { path: string; summary: string; isLoaded: boolean }

// The note this session started from after a clear, or else its own live note.
const find = async ($: any): Promise<Found | undefined> => {
  const dir = (await $.env.get('SKIM_HANDOFF_DIR')) ?? `${await $.env.get('HOME')}/.cache/skim-handoff`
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
  $.ui.status(`cleared · was: ${note.summary.slice(0, 70) || 'see the note'} · /note`)
}

// The SessionStart hook writes the note a moment after the session starts, so look again.
const watch = ($: any) => {
  void showStatus($)
  for (const ms of [1500, 4000, 9000]) $.clock.after(ms, () => void showStatus($))
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'note', description: 'Show the handoff note for this session' })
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
      const title = note?.isLoaded ? 'Handoff note (Esc closes)' : 'Note for this session so far (Esc closes)'
      await $.ui.open({ id: PANE, title, focus: true, closeOnEscape: true })
    }
    return {}
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const note = await find($)
    const lines = note ? (await $.fs.read(note.path)).split('\n') : ['No handoff note for this session yet. One is written at the end of each turn.']
    const room = Math.max(1, (e.viewport?.rows ?? 24) - 2)
    return (
      <Box flexDirection="column">
        {lines.slice(0, room).map((l: string) => <Text>{l || ' '}</Text>)}
      </Box>
    )
  })
}
