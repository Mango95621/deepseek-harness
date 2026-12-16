/**
 * Gap expansion walk: one "expand all" click must chain host-sized batches
 * until the gap is consumed (the loop is generation-guarded by the diff seed,
 * not by the row list — a rows-keyed guard would abort after the first batch,
 * because every splice mints a new rows array), and a refused reveal must
 * surface its reason instead of swallowing it.
 */
import { expect, it } from 'vitest'

import React from 'react'
import { mount } from './hook-harness.ts'
import { useGapExpander } from '../src/client/hookkit.ts'
import { buildSideBySide } from '../src/client/testkit.ts'
import type { SideRow } from '../src/client/diff.ts'
import type { GitPanelRemote } from '../src/client/rpc.ts'

const TEXT = ['@@ -1,3 +1,3 @@', ' a', '-b', '+c', ' d'].join('\n')
const FILE_LINES = 100

/** A remote stand-in whose only live endpoint is `query`; the expander reaches
 * no other one, and one that answers anyway would be a bug in it. */
function queryOnly (query: GitPanelRemote['query']): GitPanelRemote {
  const unused = (): never => { throw new Error('unexpected remote call') }
  return {
    query,
    snapshot: unused,
    run: unused,
    suggest: unused,
    version: unused,
    openFile: unused,
    writeFile: unused,
  }
}

/** Host stand-in that answers every request with at most 20 lines — a bounded
 * reply the way FILE_LINES_MAX_LINES bounds the real one. */
function batchRemote (log: number[]): GitPanelRemote {
  return queryOnly(async (request) => {
    const query = request.query
    if (query.kind !== 'file-lines') throw new Error('the expander asks only for file-lines')
    log.push(query.start)
    const start = query.start
    const last = Math.min(start + 19, FILE_LINES)
    const lines: string[] = []
    for (let i = start; i <= last; i++) lines.push(`L${i}`)
    return { ok: true, value: { kind: 'file-lines', path: query.path, start, lines, eof: last >= FILE_LINES } }
  })
}

function mountExpander (remote: GitPanelRemote) {
  const rows0 = buildSideBySide(TEXT, FILE_LINES)
  return mount(() => {
    const [rows, setRows] = React.useState<readonly SideRow[]>(rows0)
    return { rows, gap: useGapExpander(setRows, remote, 's', 'a.txt', 'commit', 'abc123', TEXT, FILE_LINES) }
  }, { autoRender: true })
}

it('one expand-all click walks the whole gap in bounded batches', async () => {
  const log: number[] = []
  const h = mountExpander(batchRemote(log))
  await h.settle()
  const gap = h.value.rows.find(r => r.kind === 'gap')
  expect(gap, 'the fixture starts with a trailing gap').toBeTruthy()
  expect(gap!.gap!.count > 20, 'a gap larger than one batch is the point of the walk').toBeTruthy()

  h.value.gap.run(gap!.gap!, 'all')
  await h.settle()

  expect(log.length >= 4, `one click must chain batches (requests: ${JSON.stringify(log)})`).toBeTruthy()
  expect([...log].sort((a, b) => a - b), 'the walk moves forward only').toEqual(log)
  expect(!h.value.rows.some(r => r.kind === 'gap'), 'the whole gap is revealed in one gesture').toBeTruthy()
  expect(h.value.gap.busy, 'the walk settles its own busy state').toBe(null)
  expect(h.value.gap.failed).toBe(null)
  h.unmount()
})

it('a refused reveal surfaces the reason and leaves the gap in place', async () => {
  const remote = queryOnly(async () => ({ ok: false, error: { code: 'git-error', message: 'worktree file exceeds the read limit: big.txt' } }))
  const h = mountExpander(remote)
  await h.settle()
  const gap = h.value.rows.find(r => r.kind === 'gap')

  h.value.gap.run(gap!.gap!, 'all')
  await h.settle()

  expect(h.value.gap.failed).toBe('worktree file exceeds the read limit: big.txt')
  expect(h.value.gap.busy, 'a failure still releases the busy state').toBe(null)
  expect(h.value.rows.some(r => r.kind === 'gap'), 'the gap is not silently consumed').toBeTruthy()
  h.unmount()
})

// A hunk at line 41 of a 100-line file: a leading gap (new lines 1..40) above
// it and a trailing one below. Neither reply has to reach EOF to be spliced.
const LEAD_TEXT = ['@@ -41,3 +41,3 @@', ' a41', '-b42', '+c42', ' a43'].join('\n')

/** Host stand-in that answers exactly the requested range and reports EOF only
 * when that range reached the last line — the mid-file shape the walk lives in. */
function rangeRemote (log: Array<{ start: number; end: number }>, fileLines: number): GitPanelRemote {
  return queryOnly(async (request) => {
    const query = request.query
    if (query.kind !== 'file-lines') throw new Error('the expander asks only for file-lines')
    log.push({ start: query.start, end: query.end })
    const stop = Math.min(query.end, fileLines)
    const lines: string[] = []
    for (let i = query.start; i <= stop; i++) lines.push(`L${i}`)
    return { ok: true, value: { kind: 'file-lines', path: query.path, start: query.start, lines, eof: stop >= fileLines } }
  })
}

function mountRows (text: string, remote: GitPanelRemote, fileLines: number) {
  const rows0 = buildSideBySide(text, fileLines)
  return mount(() => {
    const [rows, setRows] = React.useState<readonly SideRow[]>(rows0)
    return { rows, gap: useGapExpander(setRows, remote, 's', 'a.txt', 'commit', 'abc123', text, fileLines) }
  }, { autoRender: true })
}

it('a leading gap expands all of its lines, not just the ones below the first hunk', async () => {
  const log: Array<{ start: number; end: number }> = []
  const h = mountRows(LEAD_TEXT, rangeRemote(log, FILE_LINES), FILE_LINES)
  await h.settle()
  const lead = h.value.rows.find(r => r.kind === 'gap' && r.gap?.rightStart === 1)
  expect(lead, 'the fixture starts with the 40 hidden lines above the first hunk').toBeTruthy()

  h.value.gap.run(lead!.gap!, 'all')
  await h.settle()

  expect(log, 'the hidden region above the hunk is what gets asked for').toEqual([{ start: 1, end: 40 }])
  expect(h.value.rows[0]?.kind, 'the revealed lines take the gap’s place at the top').toBe('context')
  expect(h.value.rows[0]?.rightNo, 'starting at line 1 of the file').toBe(1)
  expect(!h.value.rows.some(r => r.kind === 'gap' && r.gap?.rightStart === 1), 'the leading gap is consumed').toBeTruthy()
  expect(h.value.rows.some(r => r.kind === 'gap' && r.gap?.rightStart === 44), 'the trailing gap is untouched').toBeTruthy()
  h.unmount()
})

it('expand-up addresses the gap, not the slice it asks for', async () => {
  const log: Array<{ start: number; end: number }> = []
  const h = mountRows(LEAD_TEXT, rangeRemote(log, FILE_LINES), FILE_LINES)
  await h.settle()
  // The gap below the hunk: new lines 44..100.
  const trail = h.value.rows.find(r => r.kind === 'gap' && r.gap?.rightStart === 44)
  expect(trail, 'the fixture ends with a gap larger than one step').toBeTruthy()

  h.value.gap.run(trail!.gap!, 'up')
  await h.settle()

  expect(log, 'the bottom window of the gap is requested').toEqual([{ start: 81, end: 100 }])
  const last = h.value.rows[h.value.rows.length - 1]
  expect(last?.rightNo, 'the revealed lines reach the last line of the file').toBe(100)
  const residual = h.value.rows.find(r => r.kind === 'gap' && r.gap?.rightStart === 44)
  expect(residual, 'the rest of the gap stays clickable above the revealed tail, under the same rightStart').toBeTruthy()
  expect(residual!.gap!.count, 'with only the revealed twenty lines taken off').toBe(100 - 44 + 1 - 20)
  h.unmount()
})
