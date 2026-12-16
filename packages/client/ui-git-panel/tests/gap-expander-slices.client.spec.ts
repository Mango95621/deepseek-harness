/**
 * Gap expansion beyond the happy walk: which new-side window each direction
 * asks the host for, which diff base the request mirrors, how a reply that
 * over-delivers, returns nothing, or arrives after the rows were reseeded is
 * handled, and which of the four optional inputs makes the control inert.
 */
import { expect, it } from 'vitest'

import React from 'react'
import { mount } from './hook-harness.ts'
import { useGapExpander } from '../src/client/hookkit.ts'
import { buildSideBySide, GAP_STEP } from '../src/client/testkit.ts'
import type { SideRow } from '../src/client/diff.ts'
import type { GitPanelRemote } from '../src/client/rpc.ts'
import type { DiffBase } from '../src/client/views/diff/diff-types.ts'
import type { GitQuery, GitQueryResponse } from '../src/types.ts'

const FILE_LINES = 200

/** A hunk at line 41 with a leading gap above it and a trailing one below. */
const TEXT = ['@@ -41,3 +41,3 @@', ' a41', '-b42', '+c42', ' a43'].join('\n')

/** The remote stand-in: `query` answers, every other endpoint is a bug if reached. */
function remoteOf(query: GitPanelRemote['query']): GitPanelRemote {
  const unused = (): never => { throw new Error('unexpected remote call') }
  return { query, snapshot: unused, run: unused, suggest: unused, version: unused, openFile: unused, writeFile: unused }
}

/** The one query kind the expander issues; every log below records exactly it. */
type FileLinesQuery = Extract<GitQuery, { kind: 'file-lines' }>

/** Answers the requested new-side range with `L<n>` lines, never claiming EOF. */
function linesRemote(log: FileLinesQuery[], overdeliver = 0): GitPanelRemote {
  return remoteOf(async (request) => {
    const query = request.query
    if (query.kind !== 'file-lines') throw new Error('the expander asks only for file-lines')
    log.push(query)
    const lines: string[] = []
    for (let i = query.start; i <= query.end + overdeliver; i++) lines.push(`L${i}`)
    return { ok: true, value: { kind: 'file-lines', path: query.path, start: query.start, lines, eof: false } }
  })
}

/** The hook's inputs, each omittable so a case can withhold exactly one. */
interface Props {
  remote?: GitPanelRemote | undefined
  sessionId?: string | undefined
  path?: string | undefined
  base?: DiffBase | undefined
  commit?: string | undefined
  text?: string | undefined
  newLines?: number | undefined
}

function mountRows(props: Props) {
  const text = props.text ?? TEXT
  const newLines = props.newLines ?? FILE_LINES
  const initial = buildSideBySide(text, newLines)
  return mount(() => {
    const [rows, setRows] = React.useState<readonly SideRow[]>(initial)
    return {
      rows,
      gap: useGapExpander(
        setRows, props.remote, props.sessionId, props.path, props.base, props.commit,
        props.text ?? text, props.newLines ?? newLines,
      ),
    }
  }, { autoRender: true })
}

function withDefaults(props: Props = {}): Props {
  return { remote: linesRemote([]), sessionId: 's', path: 'a.txt', base: 'commit', commit: 'abc123', ...props }
}

it('a click is inert unless the remote, session, path and base are all known', async () => {
  const gap = { rightStart: 1, count: 40, delta: 0, atStart: true }
  for (const missing of ['remote', 'sessionId', 'path', 'base'] as const) {
    const log: FileLinesQuery[] = []
    const h = mountRows({ ...withDefaults({ remote: linesRemote(log) }), [missing]: undefined })
    await h.settle()
    h.value.gap.run(gap, 'all')
    await h.settle()
    expect(log, `no request stands in for the missing ${missing}`).toEqual([])
    expect(h.value.gap.busy, `${missing}: nothing was started`).toBe(null)
    h.unmount()
  }
})

it('expand-down asks for one step from the top of the gap; a short gap is asked for whole', async () => {
  const log: FileLinesQuery[] = []
  const h = mountRows(withDefaults({ remote: linesRemote(log) }))
  await h.settle()
  // New lines 44..200 are hidden below the hunk: far more than one step.
  const trail = h.value.rows.find(row => row.kind === 'gap' && row.gap?.rightStart === 44)
  expect(trail).toBeTruthy()

  h.value.gap.run(trail!.gap!, 'down')
  await h.settle()

  expect(log).toEqual([{ kind: 'file-lines', path: 'a.txt', base: 'commit', commit: 'abc123', start: 44, end: 44 + GAP_STEP - 1 }])
  // The revealed lines land at the top of the gap and the rest stays below.
  expect(h.value.rows.find(row => row.kind === 'gap' && row.gap?.rightStart === 64)?.gap?.count).toBe(200 - 64 + 1)
  h.unmount()
})

it('a gap no larger than one step is requested whole, whichever way it is expanded', async () => {
  for (const direction of ['up', 'down'] as const) {
    const log: FileLinesQuery[] = []
    const h = mountRows(withDefaults({ remote: linesRemote(log), text: '', newLines: 3 }))
    await h.settle()
    const gap = { rightStart: 1, count: GAP_STEP, delta: 4, atStart: true }
    h.value.gap.run(gap, direction)
    await h.settle()
    expect(log, `${direction} on a one-step gap`).toEqual([
      { kind: 'file-lines', path: 'a.txt', base: 'commit', commit: 'abc123', start: 1, end: GAP_STEP },
    ])
    h.unmount()
  }
})

it('the request mirrors the diff base: a revision compares the work tree, staged reads the index', async () => {
  const cases: Array<{ base: DiffBase; commit?: string | undefined; expect: Partial<GitQuery> }> = [
    { base: 'rev', expect: { base: 'worktree' } },
    { base: 'staged', expect: { base: 'staged' } },
    { base: 'worktree', expect: { base: 'worktree' } },
    // A commit diff without a commit cannot name one: the work tree is the
    // only side left, and the host refuses nothing it was not asked for.
    { base: 'commit', commit: undefined, expect: { base: 'worktree' } },
  ]
  for (const row of cases) {
    const log: FileLinesQuery[] = []
    const h = mountRows(withDefaults({ remote: linesRemote(log), base: row.base, commit: row.commit }))
    await h.settle()
    h.value.gap.run({ rightStart: 1, count: 5, delta: 0, atStart: true }, 'all')
    await h.settle()
    expect(log[0], `${row.base}/${row.commit ?? 'no commit'}`).toMatchObject({ kind: 'file-lines', path: 'a.txt', ...row.expect })
    h.unmount()
  }
})

it('a walk that consumed the gap stops even when the host never claims EOF', async () => {
  const log: FileLinesQuery[] = []
  // Three hidden lines (a trailing gap of 3 for a 3-line answer no host marks
  // as the end): the next step would start past the gap, so the walk ends.
  const short = ['@@ -1,2 +1,2 @@', ' a', '-b', '+c'].join('\n')
  const h = mountRows(withDefaults({ remote: linesRemote(log), text: short, newLines: 5 }))
  await h.settle()
  const gap = h.value.rows.find(row => row.kind === 'gap')
  expect(gap!.gap).toEqual({ rightStart: 3, count: 3, delta: 0, atStart: false })

  h.value.gap.run(gap!.gap!, 'all')
  await h.settle()

  expect(log.map(query => [query.start, query.end])).toEqual([[3, 5]])
  expect(h.value.rows.some(row => row.kind === 'gap'), 'the gap is consumed').toBe(false)
  expect(h.value.gap.busy).toBe(null)
  h.unmount()
})

it('a host that bounds its reply makes one click chain batches until the gap is gone', async () => {
  const log: FileLinesQuery[] = []
  const remote = remoteOf(async (request) => {
    const query = request.query as Extract<GitQuery, { kind: 'file-lines' }>
    log.push(query)
    const stop = Math.min(query.end, query.start + 19)
    const lines: string[] = []
    for (let i = query.start; i <= stop; i++) lines.push(`L${i}`)
    return { ok: true, value: { kind: 'file-lines', path: query.path, start: query.start, lines, eof: false } }
  })
  const h = mountRows(withDefaults({ remote }))
  await h.settle()
  const trail = h.value.rows.find(row => row.kind === 'gap' && row.gap?.rightStart === 44)
  expect(trail!.gap).toEqual({ rightStart: 44, count: FILE_LINES - 44 + 1, delta: 0, atStart: false })

  h.value.gap.run(trail!.gap!, 'all')
  await h.settle()

  // Each reply is a window of the gap, so the walk advances by what it got
  // rather than asking for the same range again.
  expect(log.length, 'the walk chains past the first batch').toBeGreaterThan(1)
  expect(log.map(query => query.start), 'the requests move forward only').toEqual(
    log.map(query => query.start).slice().sort((a, b) => a - b),
  )
  // Only the untouched leading gap above the hunk is left.
  expect(h.value.rows.filter(row => row.kind === 'gap').map(row => row.gap?.rightStart)).toEqual([1])
  expect(h.value.rows[h.value.rows.length - 1]?.rightNo, 'down to the last line of the file').toBe(FILE_LINES)
  expect(h.value.gap.busy).toBe(null)
  h.unmount()
})

it('a host that returns more lines than the gap holds ends the walk, not the frame', async () => {
  const log: FileLinesQuery[] = []
  const short = ['@@ -1,2 +1,2 @@', ' a', '-b', '+c'].join('\n')
  const h = mountRows(withDefaults({ remote: linesRemote(log, 10), text: short, newLines: 5 }))
  await h.settle()
  const gap = h.value.rows.find(row => row.kind === 'gap')

  h.value.gap.run(gap!.gap!, 'all')
  await h.settle()

  expect(log).toHaveLength(1)
  expect(h.value.gap.busy).toBe(null)
  h.unmount()
})

it('an empty reply consumes a stale gap instead of re-offering the same buttons', async () => {
  const log: FileLinesQuery[] = []
  const remote = remoteOf(async (request) => {
    if (request.query.kind !== 'file-lines') throw new Error('the expander asks only for file-lines')
    log.push(request.query)
    return { ok: true, value: { kind: 'file-lines', path: 'a.txt', start: 1, lines: [], eof: false } }
  })
  const h = mountRows(withDefaults({ remote }))
  await h.settle()
  h.value.gap.run({ rightStart: 1, count: 40, delta: 0, atStart: true }, 'up')
  await h.settle()

  expect(log).toHaveLength(1)
  expect(h.value.gap.busy).toBe(null)
  expect(h.value.gap.failed).toBe(null)
  expect(h.value.rows.some(row => row.kind === 'gap' && row.gap?.rightStart === 1), 'the stale leading gap is gone').toBe(false)
  h.unmount()
})

it('an EOF reply ends the walk on the batch that reported it', async () => {
  const log: FileLinesQuery[] = []
  const remote = remoteOf(async (request) => {
    const query = request.query as Extract<GitQuery, { kind: 'file-lines' }>
    log.push(query)
    return { ok: true, value: { kind: 'file-lines', path: query.path, start: query.start, lines: [`L${query.start}`], eof: true } }
  })
  const h = mountRows(withDefaults({ remote }))
  await h.settle()
  h.value.gap.run({ rightStart: 1, count: 400, delta: 0, atStart: true }, 'all')
  await h.settle()

  expect(log, 'one batch, then the walk stops').toHaveLength(1)
  expect(h.value.gap.busy).toBe(null)
  h.unmount()
})

it('a refused reveal reports the host message, or an empty reason when it carries none', async () => {
  const answers: Array<{ response: GitQueryResponse; failed: string | null }> = [
    { response: { ok: false, error: { code: 'git-error', message: 'file exceeds the read limit' } }, failed: 'file exceeds the read limit' },
    { response: { ok: false, error: { code: 'git-error', message: '' } }, failed: '' },
    { response: { ok: false, error: { code: 'git-error' } }, failed: '' },
    // A reply of the wrong kind is as unusable as a refusal: the caller must
    // not splice rows it did not ask for.
    {
      response: { ok: true, value: { kind: 'branches', current: null, defaultBranch: null, local: [], remote: [] } },
      failed: '',
    },
  ]
  for (const answer of answers) {
    const h = mountRows(withDefaults({ remote: remoteOf(async () => answer.response) }))
    await h.settle()
    h.value.gap.run({ rightStart: 1, count: 40, delta: 0, atStart: true }, 'all')
    await h.settle()
    expect(h.value.gap.failed, JSON.stringify(answer.response)).toBe(answer.failed)
    expect(h.value.gap.busy, 'a refusal still releases the busy state').toBe(null)
    expect(h.value.rows.some(row => row.kind === 'gap'), 'the gap stays clickable').toBe(true)
    h.unmount()
  }
})

it('a rejected request reports an empty reason rather than an unhandled rejection', async () => {
  const h = mountRows(withDefaults({ remote: remoteOf(async () => { throw new Error('transport dropped') }) }))
  await h.settle()
  h.value.gap.run({ rightStart: 1, count: 40, delta: 0, atStart: true }, 'all')
  await h.settle()

  expect(h.value.gap.failed).toBe('')
  expect(h.value.gap.busy).toBe(null)
  h.unmount()
})

it('a rejection from a walk the view has moved past leaves the current walk alone', async () => {
  // Two walks can be in flight across a reseed: the older one settles into the
  // catch, which must not clear the state the newer one is still setting.
  const pending: Array<{ resolve: (response: GitQueryResponse) => void; reject: (error: Error) => void }> = []
  const remote = remoteOf(() => new Promise<GitQueryResponse>((resolve, reject) => { pending.push({ resolve, reject }) }))
  const props = withDefaults({ remote })
  const h = mountRows(props)
  await h.settle()

  h.value.gap.run({ rightStart: 1, count: 40, delta: 0, atStart: true }, 'all')
  await h.settle()
  expect(pending).toHaveLength(1)

  // The diff text changes: the reseed bumps the generation and clears the state
  // the first walk had set.
  props.text = `${TEXT}\n`
  h.rerender()
  await h.settle()

  // The second walk is current and waits on its own reply.
  h.value.gap.run({ rightStart: 1, count: 40, delta: 0, atStart: true }, 'all')
  await h.settle()
  expect(pending).toHaveLength(2)
  expect(h.value.gap.busy, 'the current walk is running').toBe('1:all')

  pending[0]!.reject(new Error('transport dropped'))
  await h.settle()
  expect(h.value.gap.busy, 'the stale rejection does not stop the current walk').toBe('1:all')
  expect(h.value.gap.failed, 'nor does it report a failure for it').toBe(null)

  pending[1]!.resolve({ ok: true, value: { kind: 'file-lines', path: 'a.txt', start: 1, lines: ['L1'], eof: true } })
  await h.settle()
  expect(h.value.gap.busy, 'the walk that owns the state clears it').toBe(null)
  expect(h.value.gap.failed).toBe(null)
  h.unmount()
})

it('reseeding the diff drops a reply the walk has moved past', async () => {
  const log: FileLinesQuery[] = []
  let release: (() => void) | null = null
  const gate = new Promise<void>((resolve) => { release = resolve })
  const remote = remoteOf(async (request) => {
    if (request.query.kind !== 'file-lines') throw new Error('the expander asks only for file-lines')
    log.push(request.query)
    await gate
    return { ok: true, value: { kind: 'file-lines', path: 'a.txt', start: 1, lines: ['L1'], eof: false } }
  })
  const props = withDefaults({ remote })
  const h = mountRows(props)
  await h.settle()
  const before = h.value.rows
  h.value.gap.run({ rightStart: 1, count: 40, delta: 0, atStart: true }, 'all')

  // The diff text changes while the request is in flight: its answer belongs to
  // the rows the view has already replaced.
  props.text = `${TEXT}\n`
  h.rerender()
  release!()
  await h.settle()

  expect(log, 'the stale walk does not continue').toHaveLength(1)
  expect(h.value.rows, 'and splices nothing into the new rows').toBe(before)
  expect(h.value.gap.busy, 'the reseed already cleared the busy state').toBe(null)
  h.unmount()
})
