/**
 * The changes tab's diff read in its failure shapes: a host that refuses the
 * read, a read the host cut short, a transport that rejects, and a stash answer
 * that arrives after the panel has already moved to another query. None of them
 * may leave stale text on screen or take the tab down with them.
 */
import { expect, it } from 'vitest'

import { mount } from './hook-harness.ts'
import { useChangesData } from '../src/client/hookkit.ts'
import type { GitQuery, GitQueryRequest, GitQueryResponse, GitSnapshot, StashEntry } from '../src/types.ts'

/** A complete snapshot; these cases read `changes` and the query tick only. */
function snapshotFixture (overrides: Partial<GitSnapshot> = {}): GitSnapshot {
  return {
    root: '/fixture',
    branch: 'main',
    head: 'aaaaaaa',
    unborn: false,
    dirty: true,
    staged: 0,
    modified: 1,
    untracked: 0,
    ahead: 0,
    behind: 0,
    hasUpstream: true,
    remote: null,
    lastCommit: null,
    changes: [{ path: 'a.txt', status: 'modified', staged: false, isDirectory: false }],
    stats: {
      fileCount: 1, staged: 0, modified: 1, untracked: 0, insertions: 0, deletions: 0,
      lastChangeAt: null, headCommittedAt: null, partial: false,
    },
    truncated: false,
    refreshIntervalMs: 30_000,
    showInputPill: true,
    defaultDiffView: 'unified',
    graphStyle: 'compact',
    fontDelta: 0,
    suggestEnabled: true,
    checkedAt: 1,
    ...overrides,
  }
}

const initial = snapshotFixture()

/** A promise the case settles by hand. */
function deferred<T> (): { promise: Promise<T>; resolve: (value: T) => void } {
  let settle: ((value: T) => void) | undefined
  const promise = new Promise<T>((resolve) => { settle = resolve })
  return { promise, resolve: value => settle!(value) }
}

/** One stash entry; these cases read only its message. */
function stashEntry (message: string): StashEntry {
  return { index: 0, sha: 'a'.repeat(40), message, branch: 'main', relTime: 'now' }
}

/** A remote that answers `query` from `respond`; every other endpoint is unused. */
function remoteFixture (respond: (query: GitQuery) => GitQueryResponse | Promise<GitQueryResponse>) {
  const calls: GitQuery[] = []
  const unused = () => { throw new Error('unexpected remote call') }
  return {
    calls,
    query: async ({ query }: GitQueryRequest) => { calls.push(query); return respond(query) },
    snapshot: unused, run: unused, suggest: unused, version: unused, openFile: unused, writeFile: unused,
  }
}

const stashList = (entries: StashEntry[]): GitQueryResponse => ({ ok: true, value: { kind: 'stash-list', entries } })

it('a diff the host refuses leaves an empty pane rather than the previous text', async () => {
  const remote = remoteFixture(q => (q.kind === 'diff' ? { ok: false, error: { code: 'git-error' } } : stashList([])))
  const h = mount(() => useChangesData(remote, 's', initial, true, () => {}, [1]))
  h.value.showDiff('a.txt', 'worktree')
  await h.settle()
  expect(h.value.diffData).toEqual({ text: '', newLines: 0 })
  expect(h.value.diffExpanded).toBe(false)
  h.unmount()
})

it('a diff the host cut short says so', async () => {
  const remote = remoteFixture(q => (q.kind === 'diff'
    ? { ok: true, value: { kind: 'diff', path: q.path, text: 'partial', newLines: 3, truncated: true } }
    : stashList([])))
  const h = mount(() => useChangesData(remote, 's', initial, true, () => {}, [1]))
  h.value.showDiff('a.txt', 'worktree', true)
  await h.settle()
  expect(h.value.diffData).toEqual({ text: 'partial', newLines: 3, truncated: true })
  expect(h.value.diffExpanded, 'the text on screen carries the context it was read with').toBe(true)
  h.unmount()
})

it('a rejected diff read clears the pane instead of throwing', async () => {
  const remote = remoteFixture(q => (q.kind === 'diff' ? Promise.reject(new Error('transport')) : stashList([])))
  const h = mount(() => useChangesData(remote, 's', initial, true, () => {}, [1]))
  h.value.showDiff('a.txt', 'worktree')
  await h.settle()
  expect(h.value.diffData).toEqual({ text: '', newLines: 0 })
  h.unmount()
})

it('a stash answer that arrives after the query moved on is dropped', async () => {
  const gate = deferred<GitQueryResponse>()
  let stashCalls = 0
  const remote = remoteFixture((q) => {
    if (q.kind === 'stash-list') return ++stashCalls === 1 ? gate.promise : stashList([stashEntry('fresh')])
    if (q.kind !== 'diff') throw new Error(`this spec scripts no ${q.kind} query`)
    return { ok: true, value: { kind: 'diff', path: q.path, text: '', newLines: 0 } }
  })
  let tick = 1
  const h = mount(() => useChangesData(remote, 's', initial, true, () => {}, [tick]))
  tick = 2
  h.rerender()
  await h.settle()
  expect(h.value.stashes.map(s => s.message)).toEqual(['fresh'])
  gate.resolve(stashList([stashEntry('stale')]))
  await h.settle()
  expect(h.value.stashes.map(s => s.message), 'the superseded answer cannot replace the current one').toEqual(['fresh'])
  h.unmount()
})
