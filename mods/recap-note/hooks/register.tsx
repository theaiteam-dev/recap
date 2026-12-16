import type { Register } from 'claude-code'
import { isTurnRunning, readiness, recordKey, turnEntries, type RecapState, type TurnEntries } from './status'

const PANE = 'recap-note'

type Found = { path: string; summary: string; isLoaded: boolean; loadedAt?: number }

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
const find = async ($: any, dir?: string, sessionId?: string): Promise<Found | undefined> => {
  dir ??= await dataDir($)
  const id = sessionId ?? await $.session.id()
  const loaded = `${dir}/loaded/${id}`
  if (await $.fs.exists(`${loaded}.md`)) {
    let summary = ''
    let loadedAt: number | undefined
    try {
      const l = JSON.parse(await $.fs.read(`${loaded}.json`))
      summary = l.summary ?? ''
      loadedAt = Date.parse(l.at)
    } catch { /* no summary */ }
    return { path: `${loaded}.md`, summary, isLoaded: true, loadedAt }
  }
  const live = `${dir}/sessions/${id}.md`
  return (await $.fs.exists(live)) ? { path: live, summary: '', isLoaded: false } : undefined
}

// RECAP_IDLE_MIN as the recap command reads it (src/run.ts): the line shows at or above it.
const idleMin = async ($: any): Promise<number> => {
  const v = Number((await $.env.get('RECAP_IDLE_MIN')) ?? (await $.env.get('SKIM_HANDOFF_IDLE_MIN')))
  return Number.isFinite(v) && v > 0 ? v : 100_000
}

// The tail of the transcript is enough to find the last turn entries.
const TAIL = 256 * 1024
const lastEntries = async ($: any, path: string): Promise<TurnEntries> => {
  if (!path) return {}
  try {
    const { size } = await $.fs.stat(path)
    const offset = Math.max(0, size - TAIL)
    return turnEntries(await $.fs.read(path, { offset, length: size - offset }))
  } catch { return {} }
}

// The session the pane's record names (panes/<key>.json, the file the loader reads on /clear),
// with the key worked out as the hooks do. Undefined when there is no key or no readable record.
const recordSession = async ($: any, dir: string): Promise<string | undefined> => {
  const names = ['CLAUDE_CODE_ENTRYPOINT', 'T3CODE_THREAD_ID', 'HERDR_PANE_ID', 'HERDR_SESSION']
  const values = await Promise.all(names.map((n) => $.env.get(n)))
  const key = recordKey(Object.fromEntries(names.map((n, i) => [n, values[i] ?? undefined])))
  if (!key) return undefined
  try {
    const id = JSON.parse(await $.fs.read(`${dir}/panes/${key}.json`)).sessionId
    return typeof id === 'string' ? id : undefined
  } catch { return undefined }
}

// One line under the prompt: between a clear and the first prompt after it, what the previous
// context was doing; otherwise, once context reaches the idle minimum, whether the recap is ready.
// Runs from timers, so it never throws: on any error the line is cleared.
const showStatus = async ($: any) => {
  try {
    const [dir, id] = await Promise.all([dataDir($), $.session.id()])
    const note = await find($, dir, id)
    const [usage, info, now, min] = await Promise.all([$.session.usage(), $.session.info(), $.clock.now(), idleMin($)])
    const transcript: string = info.transcriptPath ?? ''
    // $.session.turns() counts the /clear itself, so "no prompt yet" is: no turn entry since the load.
    if (note?.isLoaded) {
      const last = (await lastEntries($, transcript)).lastEntryAt
      if (last === undefined || !(last > (note.loadedAt ?? 0))) {
        return $.ui.status(`cleared · was: ${note.summary.slice(0, 70) || 'see the recap'} · /note`)
      }
    }
    let state: RecapState | null = null
    try { state = JSON.parse(await $.fs.read(`${dir}/sessions/${id}.json`)) } catch { /* none yet */ }
    const context: number | undefined = usage.context?.tokens
    // Under the idle minimum there is no line, so the transcript is not read.
    if ((context ?? state?.context ?? 0) < min) return $.ui.status(undefined)
    const status = readiness({
      state,
      context,
      ...(await lastEntries($, transcript)),
      recordSession: await recordSession($, dir),
      busy: isTurnRunning(info.state?.status),
      cacheExpiresAt: usage.promptCache?.expiresAt,
      now,
      inPaneOrThread: Boolean((await $.env.get('HERDR_PANE_ID')) || (await $.env.get('T3CODE_THREAD_ID'))),
      idleMin: min,
    })
    $.ui.status(status?.line)
  } catch {
    try { $.ui.status(undefined) } catch { /* nothing more to do */ }
  }
}

// The cache countdown moves each minute. Started from the first event that calls watch(), and again
// after a hot reload, which stops the old copy's timers.
let ticking = false

// The Stop and SessionStart hooks write their files a moment after the event, so look again.
const watch = ($: any) => {
  if (!ticking) { ticking = true; $.clock.every(60_000, () => void showStatus($)) }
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

  // A turn starts or ends: the recap is written when it ends.
  on('session.state', async ($, e, next) => {
    watch($)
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
