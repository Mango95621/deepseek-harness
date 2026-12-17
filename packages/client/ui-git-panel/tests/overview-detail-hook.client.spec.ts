// @vitest-environment jsdom
/**
 * `useCommitDetail`: the commit detail pane, its file-diff overlay, and the
 * hover card.
 *
 * The promises pinned here are the ones a reader of the panel depends on:
 * a failed `show` reports a failure instead of an empty message; a history
 * reload swaps the selected row object without refetching its detail; the
 * file-diff overlay keeps the text on screen while the context of the *same*
 * file is switched and starts from the loading state for any other open; Escape
 * closes it; and the hover card follows the row it belongs to — dropped when
 * that row's own pane scrolls, kept when another pane does.
 */
import { expect, it, onTestFinished } from 'vitest'

import { mount } from './hook-harness.ts'
import { useCommitDetail } from '../src/client/hookkit.ts'
import type { GitPanelRemote } from '../src/client/rpc.ts'
import type { GitCommit, GitQuery, GitQueryRequest, GitQueryResponse, GraphCommit } from '../src/types.ts'

/** The `diff` member of a query: what the overlay's reads are handed. */
type DiffQuery = Extract<GitQuery, { kind: 'diff' }>

/** A remote whose only live endpoint is `query`, as this hook uses it. */
function remoteOf (query: GitPanelRemote['query']): GitPanelRemote {
  const unused = (): never => { throw new Error('the detail hook reaches only query') }
  return { query, snapshot: unused, run: unused, suggest: unused, openFile: unused, writeFile: unused }
}

/** The commit a `show` reply carries. */
function gitCommit (hash: string): GitCommit {
  return { hash, shortHash: hash.slice(0, 7), subject: `subject ${hash}`, author: 'Tester', dateIso: '2026-01-01T00:00:00Z' }
}

/** A commit row; the cases here read its hash. */
function graphCommit (hash: string, overrides: Partial<GraphCommit> = {}): GraphCommit {
  return { ...gitCommit(hash), parents: [], refs: [], ...overrides }
}

/** A failed reply for a query kind this fixture does not model; the hook reads
 * only `show` and `diff`, so reaching one is a fixture mistake. */
function unexpectedQuery (query: GitQuery): GitQueryResponse {
  return { ok: false, error: { code: 'invalid-name', message: `the fixture models no ${query.kind} query` } }
}

/** A read that failed on the transport, as the client reports one. */
const TRANSPORT_FAILURE: GitQueryResponse = { ok: false, error: { code: 'git-error', message: 'transport' } }

/** A show/diff remote: `show` answers every hash, `diff` records its requests. */
function diffRemote (options: { diffs?: (query: DiffQuery) => GitQueryResponse } = {}) {
  const requests: GitQuery[] = []
  const remote = remoteOf(async (request: GitQueryRequest) => {
    const query = request.query
    requests.push(query)
    if (query.kind === 'show') {
      return { ok: true, value: { kind: 'show', ref: query.ref, commit: gitCommit(query.ref), body: 'body', stats: [], insertions: 0, deletions: 0 } }
    }
    if (query.kind === 'diff') return options.diffs?.(query) ?? { ok: true, value: { kind: 'diff', path: query.path, text: 'text', newLines: 2 } }
    return unexpectedQuery(query)
  })
  return { remote, requests }
}

/** Past the hover dwell, then rendered. */
const past = () => new Promise(resolve => setTimeout(resolve, 320))

/** The row every selection case here works on. */
const commitA = graphCommit('a')

it('a failed detail read reports the failure instead of an empty message', async () => {
  const remote = remoteOf(async (request: GitQueryRequest) => request.query.kind === 'show'
    ? TRANSPORT_FAILURE
    : unexpectedQuery(request.query))
  const h = mount(() => useCommitDetail(remote, 's', 'unified'))
  onTestFinished(() => h.unmount())
  h.value.select(commitA)
  await h.settle()
  expect(h.value.detail, 'a failure is not an empty commit message').toBe(null)
  expect(h.value.detailError).toBe(true)
})

it('a history reload swaps the selected row without refetching its detail', async () => {
  const { remote, requests } = diffRemote()
  const h = mount(() => useCommitDetail(remote, 's', 'unified'))
  onTestFinished(() => h.unmount())
  h.value.select(commitA)
  await h.settle()
  expect(h.value.selected).toEqual(commitA)
  const reads = requests.filter(query => query.kind === 'show').length

  const fresh = graphCommit('a', { refs: [{ kind: 'tag', name: 'v1', head: false }] })
  h.value.resyncSelected(fresh)
  await h.settle()
  expect(h.value.selected, 'the fresh row object replaces the stale one').toBe(fresh)
  expect(requests.filter(query => query.kind === 'show').length, 'the detail body is keyed by hash, so nothing is reread').toBe(reads)

  h.value.resyncSelected(graphCommit('b'))
  await h.settle()
  expect(h.value.selected, 'a row for another commit cannot replace the selection').toBe(fresh)
})

it('opening a file of a commit loads its diff, and a context switch keeps the text until the new one lands', async () => {
  let expanded = 0
  const { remote, requests } = diffRemote({
    diffs: (query) => {
      expanded += 1
      return { ok: true, value: { kind: 'diff', path: query.path, text: `text-${expanded}`, newLines: 2, ...(query.context === undefined ? {} : { truncated: true }) } }
    },
  })
  const h = mount(() => useCommitDetail(remote, 's', 'unified'))
  onTestFinished(() => h.unmount())

  h.value.openFileDiff('src/a.ts', 'a', 'a1')
  await h.settle()
  expect(h.value.fileDiff).toEqual({ path: 'src/a.ts', hash: 'a', shortHash: 'a1' })
  expect(h.value.fileDiffData).toEqual({ text: 'text-1', newLines: 2 })
  expect(h.value.fileDiffExpanded).toBe(false)
  expect(h.value.fileDiffDataExpanded).toBe(false)

  h.value.openFileDiff('src/a.ts', 'a', 'a1', true, true)
  expect(h.value.fileDiffData, 'the open file keeps its text while the wider context loads').toEqual({ text: 'text-1', newLines: 2 })
  await h.settle()
  expect(h.value.fileDiffData).toEqual({ text: 'text-2', newLines: 2, truncated: true })
  expect(h.value.fileDiffExpanded).toBe(true)
  expect(h.value.fileDiffDataExpanded, 'the text on screen was read with the expanded context').toBe(true)
  expect(requests.filter(query => query.kind === 'diff').at(-1)?.context, 'the wider context is asked of the host').toBeTypeOf('number')

  h.value.openFileDiff('src/b.ts', 'a', 'a1', false, true)
  h.rerender()
  expect(h.value.fileDiffData, 'another file starts from the loading state, context switch or not').toBe(null)
  await h.settle()
  expect(h.value.fileDiffExpanded).toBe(false)
})

it('a failed or superseded diff read never lands on the overlay', async () => {
  const failing = diffRemote({ diffs: () => TRANSPORT_FAILURE })
  const failed = mount(() => useCommitDetail(failing.remote, 's', 'unified'))
  onTestFinished(() => failed.unmount())
  failed.value.openFileDiff('src/a.ts', 'a', 'a1')
  await failed.settle()
  expect(failed.value.fileDiffData).toBe(null)
  expect(failed.value.fileDiffError).toBe(true)

  let release: (() => void) | undefined
  const gate = new Promise<void>((resolve) => { release = resolve })
  const slow = diffRemote()
  const gated = remoteOf(async (request: GitQueryRequest) => {
    if (request.query.kind === 'diff') await gate
    return slow.remote.query(request)
  })
  const closed = mount(() => useCommitDetail(gated, 's', 'unified'))
  onTestFinished(() => closed.unmount())
  closed.value.openFileDiff('src/a.ts', 'a', 'a1')
  closed.value.closeFileDiff()
  expect(closed.value.fileDiff).toBe(null)
  if (release === undefined) throw new Error('expected the pending diff read')
  release()
  await closed.settle()
  expect(closed.value.fileDiffData, 'a reply for a closed overlay is dropped').toBe(null)
  expect(closed.value.fileDiffError).toBe(false)
})

it('Escape closes the file-diff overlay and any other key leaves it alone', async () => {
  const { remote } = diffRemote()
  const h = mount(() => useCommitDetail(remote, 's', 'unified'))
  onTestFinished(() => h.unmount())
  h.value.openFileDiff('src/a.ts', 'a', 'a1')
  await h.settle()
  expect(h.value.fileDiff).not.toBe(null)

  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }))
  await h.settle()
  expect(h.value.fileDiff, 'only Escape closes the overlay').not.toBe(null)

  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
  await h.settle()
  expect(h.value.fileDiff).toBe(null)
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
  await h.settle()
  expect(h.value.fileDiff, 'the listener is gone with the overlay').toBe(null)
})

it('the hover card follows its row: only that row\'s own pane scrolling drops it', async () => {
  const { remote } = diffRemote()
  const h = mount(() => useCommitDetail(remote, 's', 'unified'))
  onTestFinished(() => h.unmount())
  const scroller = document.createElement('div')
  const row = document.createElement('div')
  scroller.appendChild(row)
  const other = document.createElement('div')
  document.body.append(scroller, other)

  h.value.onHoverEnter(commitA, row)
  await past()
  await h.settle()
  expect(h.value.hover?.commit.hash).toBe('a')

  other.dispatchEvent(new Event('scroll', { bubbles: true }))
  await h.settle()
  expect(h.value.hover, 'scrolling another pane must not dismiss the card').not.toBe(null)

  scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
  await h.settle()
  expect(h.value.hover, 'the row moved out from under the card').toBe(null)
})

it('a released panel opens neither a commit nor a file diff', async () => {
  const { remote, requests } = diffRemote()
  const h = mount(() => useCommitDetail(remote, 's', 'unified'))
  h.value.select(commitA)
  await h.settle()
  const reads = requests.length
  h.unmount()

  h.value.select(graphCommit('b'))
  h.value.openFileDiff('src/b.ts', 'b', 'b1')
  await Promise.resolve()
  await Promise.resolve()
  expect(requests.length, 'a released panel cannot start a read').toBe(reads)
})

it('a card dismissed while its preview is still reading drops the late body', async () => {
  let release: (() => void) | undefined
  const gate = new Promise<void>((resolve) => { release = resolve })
  const { remote, requests } = diffRemote()
  const gated = remoteOf(async (request: GitQueryRequest) => {
    if (request.query.kind === 'show') await gate
    return remote.query(request)
  })
  const h = mount(() => useCommitDetail(gated, 's', 'unified'))
  onTestFinished(() => h.unmount())
  const row = document.createElement('div')
  document.body.appendChild(row)
  h.value.onHoverEnter(commitA, row)
  await past()
  await h.settle()
  expect(h.value.hover?.commit.hash, 'the card is open and waiting for its body').toBe('a')
  expect(h.value.hoverBody).toBe(null)

  h.value.onHoverLeave()
  await h.settle()
  release?.()
  await h.settle()
  expect(h.value.hover, 'a card the reader dismissed stays dismissed').toBe(null)
  expect(h.value.hoverBody, 'the body read for the dismissed card never lands').toBe(null)
  expect(requests.filter(query => query.kind === 'show').length, 'the show was still read for the card').toBe(1)
})

it('the dwell reuses a show that is already cached instead of reading it again', async () => {
  const counter = { reads: 0 }
  const { remote } = diffRemote()
  const counted = remoteOf(async (request: GitQueryRequest) => {
    if (request.query.kind === 'show') counter.reads += 1
    return remote.query(request)
  })
  const h = mount(() => useCommitDetail(counted, 's', 'unified'))
  onTestFinished(() => h.unmount())
  h.value.select(graphCommit('cached'))
  await h.settle()
  counter.reads = 0

  const row = document.createElement('div')
  document.body.appendChild(row)
  h.value.onHoverEnter(graphCommit('cached'), row)
  await past()
  await h.settle()
  expect(h.value.hoverBody, 'the card shows the cached body').toBe('body')
  expect(counter.reads, 'a cached commit is not read again for the card').toBe(0)
})
