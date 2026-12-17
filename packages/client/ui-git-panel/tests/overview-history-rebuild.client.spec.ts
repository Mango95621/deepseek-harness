// @vitest-environment jsdom
/**
 * `useHistory` when the history moves under a loaded list, and when an append
 * cannot be proven against it.
 *
 * A poll that finds a different prefix cannot splice its new rows onto offsets
 * read from the old list: it rebuilds the loaded depth first, and every way that
 * rebuild can fail to prove itself — a failed page, a count that moved, a
 * boundary the page cannot see, a row repeated across offsets, a page refused
 * for a missing path capability — keeps the rows already on screen and reports
 * a refresh failure instead of publishing a list stitched from two histories.
 * Appending has the same rule from the other side: an append that contradicts
 * the loaded rows asks for a rebuild rather than guessing.
 */
import { expect, it, onTestFinished } from 'vitest'

import { mount } from './hook-harness.ts'
import { useBranchTree, useHistory } from '../src/client/hookkit.ts'
import type { GitPanelRemote } from '../src/client/rpc.ts'
import type { QueryKey } from '../src/client/query-key.ts'
import type { GitQuery, GitQueryResponse, GraphCommit } from '../src/types.ts'

const F = { ref: null, search: '', author: '', since: '' }
const PATH_F = { ref: null, search: '', pathSearch: 'src', author: '', since: '' }

/** One history row; the cases here read its hash. */
const row = (hash: string): GraphCommit => ({
  hash, shortHash: hash.slice(0, 7), subject: `subject ${hash}`, author: 'Tester',
  dateIso: '2026-01-01T00:00:00Z', parents: [], refs: [],
})

const page = (commits: readonly GraphCommit[], total: number, extra: Record<string, unknown> = {}): GitQueryResponse => ({
  ok: true, value: { kind: 'history', commits, total, ...extra },
})

/** The `history` member of a query: what these cases read and answer. */
type HistoryQuery = Extract<GitQuery, { kind: 'history' }>

/** A remote whose only live endpoint is `query`, as these hooks use it. */
function remoteOf (query: GitPanelRemote['query']): GitPanelRemote {
  const unused = (): never => { throw new Error('the history hooks reach only query') }
  return { query, snapshot: unused, run: unused, suggest: unused, openFile: unused, writeFile: unused }
}

/** A reply for a query kind this fixture does not model; the hooks here read
 * only `history`, `branches`, `tags` and `authors`. */
function unexpectedQuery (query: GitQuery): GitQueryResponse {
  return { ok: false, error: { code: 'invalid-name', message: `the fixture models no ${query.kind} query` } }
}

/** A history remote whose replies come from `reply`, with every query recorded. */
function historyRemote (
  reply: (query: HistoryQuery, call: number) => GitQueryResponse | Promise<GitQueryResponse>,
): GitPanelRemote & { readonly requests: HistoryQuery[] } {
  const requests: HistoryQuery[] = []
  const remote = remoteOf(async (request) => {
    const query = request.query
    if (query.kind !== 'history') return unexpectedQuery(query)
    requests.push(query)
    return reply(query, requests.length)
  })
  return { ...remote, requests }
}

it('a load-more whose rows already cover the history reads nothing', async () => {
  let reads = 0
  const remote = historyRemote(() => {
    reads += 1
    // The first read offers more; the retry that follows already covers the whole history.
    return reads === 1 ? page([row('a')], 4) : page([row('a')], 1)
  })
  const h = mount(() => useHistory(remote, 's', F, [0], () => {}))
  onTestFinished(() => h.unmount())
  await h.settle()
  expect(h.value.canLoadMore).toBe(true)
  // The scroll handler of the render that still saw a longer history; the
  // publication that arrived since already covers every row it could append.
  const staleLoadMore = h.value.loadMore
  await h.value.retry()
  await h.settle()
  expect(h.value.canLoadMore, 'the restored history has no page left').toBe(false)
  const before = remote.requests.length
  staleLoadMore()
  await h.settle()
  expect(remote.requests.length, 'the rows on screen are already the whole history').toBe(before)
})

it('an empty first page under a positive count is a refresh failure, not an empty history', async () => {
  const remote = historyRemote(() => page([], 5))
  const h = mount(() => useHistory(remote, 's', F, [0], () => {}))
  onTestFinished(() => h.unmount())
  await h.settle()
  expect(h.value.commits).toEqual([])
  expect(h.value.pageError).toBe('refresh')
})

it('a filter change resets the selection and the list scroll position', async () => {
  const remote = historyRemote(() => page([row('a')], 1))
  const props = { filter: F }
  let resets = 0
  const h = mount(() => useHistory(remote, 's', props.filter, [0], () => { resets += 1 }))
  onTestFinished(() => h.unmount())
  await h.settle()
  expect(resets, 'mounting is not a filter change').toBe(0)

  props.filter = { ...F, search: 'x' }
  h.rerender()
  await h.settle()
  expect(resets).toBe(1)
  // jsdom's own `scrollTop` setter is a no-op, so the reset would be invisible
  // on a bare element; a real element with a defined accessor keeps 42 → 0 honest.
  const list = document.createElement('div')
  Object.defineProperty(list, 'scrollTop', { value: 42, writable: true })
  props.filter = { ...F, search: 'y' }
  h.value.listRef.current = list
  h.rerender()
  await h.settle()
  expect(resets).toBe(2)
  expect(list.scrollTop, 'the new filter starts at the top of the list').toBe(0)
})

it('a poll that finds a changed prefix rebuilds the loaded depth before publishing', async () => {
  let polled = false
  let secondPage = 0
  const remote = historyRemote((query) => {
    if (query.skip === 0) return polled ? page([row('x'), row('y')], 4) : page([row('a'), row('b')], 4)
    secondPage += 1
    return secondPage === 1 ? page([row('c'), row('d')], 4) : page([row('z'), row('w')], 4)
  })
  const props: { key: QueryKey } = { key: [0] }
  const h = mount(() => useHistory(remote, 's', F, props.key, () => {}))
  onTestFinished(() => h.unmount())
  await h.settle()
  h.value.loadMore()
  await h.settle()
  expect(h.value.commits.map(commit => commit.hash)).toEqual(['a', 'b', 'c', 'd'])

  polled = true
  props.key = [1]
  h.rerender()
  await h.settle()
  expect(h.value.commits.map(commit => commit.hash), 'the new prefix is refilled to the depth on screen').toEqual(['x', 'y', 'z', 'w'])
  expect(h.value.pageError).toBe(null)
})

it('a rebuild that cannot prove the history keeps the rows and reports a refresh failure', async () => {
  const cases: Array<[string, (query: HistoryQuery) => GitQueryResponse | Promise<GitQueryResponse>]> = [
    ['a failed older page', () => ({ ok: false, error: { code: 'git-error', message: 'transport' } })],
    ['a count that moved', () => page([row('z'), row('w')], 5)],
    ['an older page the page cannot see', () => page([], 4)],
    ['a row repeated at another offset', () => page([row('x'), row('w')], 4)],
  ]
  for (const [label, older] of cases) {
    let polled = false
    let secondPage = 0
    const remote = historyRemote((query) => {
      if (query.skip === 0) return polled ? page([row('x'), row('y')], 4) : page([row('a'), row('b')], 4)
      secondPage += 1
      return secondPage === 1 ? page([row('c'), row('d')], 4) : older(query)
    })
    const props: { key: QueryKey } = { key: [0] }
    const h = mount(() => useHistory(remote, 's', F, props.key, () => {}))
    await h.settle()
    h.value.loadMore()
    await h.settle()
    polled = true
    props.key = [1]
    h.rerender()
    await h.settle()
    expect(h.value.commits.map(commit => commit.hash), `${label}: the rows already on screen stay`).toEqual(['a', 'b', 'c', 'd'])
    expect(h.value.pageError, label).toBe('refresh')
    h.unmount()
  }
})

it('an unknown total lets a rebuild stop at the boundary the host reports', async () => {
  let polled = false
  let secondPage = 0
  const remote = historyRemote((query) => {
    if (query.skip === 0) return polled ? page([row('x'), row('y')], -1) : page([row('a'), row('b')], -1)
    secondPage += 1
    return secondPage === 1 ? page([row('c'), row('d')], -1) : page([], -1)
  })
  const props: { key: QueryKey } = { key: [0] }
  const h = mount(() => useHistory(remote, 's', F, props.key, () => {}))
  onTestFinished(() => h.unmount())
  await h.settle()
  h.value.loadMore()
  await h.settle()
  expect(h.value.commits.map(commit => commit.hash)).toEqual(['a', 'b', 'c', 'd'])

  polled = true
  props.key = [1]
  h.rerender()
  await h.settle()
  expect(h.value.commits.map(commit => commit.hash), 'the rebuild publishes the prefix it could reach').toEqual(['x', 'y'])
  expect(h.value.hasMore, 'and believes the host when it says there is nothing older').toBe(false)
  expect(h.value.pageError).toBe(null)
})

it('an append that contradicts the loaded rows asks for a rebuild instead of splicing', async () => {
  const remote = historyRemote(query => query.skip === 0
    ? page([row('a'), row('b')], 4)
    : page([row('c'), row('d')], 9))
  const h = mount(() => useHistory(remote, 's', F, [0], () => {}))
  onTestFinished(() => h.unmount())
  await h.settle()
  h.value.loadMore()
  await h.settle()
  expect(h.value.commits.map(commit => commit.hash), 'the rows do not change').toEqual(['a', 'b'])
  expect(h.value.pageError).toBe('refresh')
})

it('an append that returns nothing while the host still counts rows is an append failure', async () => {
  const remote = historyRemote(query => query.skip === 0
    ? page([row('a'), row('b')], 6)
    : page([], 6))
  const h = mount(() => useHistory(remote, 's', F, [0], () => {}))
  onTestFinished(() => h.unmount())
  await h.settle()
  h.value.loadMore()
  await h.settle()
  expect(h.value.commits.map(commit => commit.hash)).toEqual(['a', 'b'])
  expect(h.value.pageError).toBe('append')
})

it('an append refused for a missing path capability stops pagination', async () => {
  const remote = historyRemote((query) => {
    if (query.skip === 0) return page([row('a'), row('b')], 6, { pathSearchSupported: true })
    // Every page past the first omits the capability: the host cannot promise
    // it for this filter, so the row list must not be extended on a guess.
    return page([row('c')], 6)
  })
  const h = mount(() => useHistory(remote, 's', PATH_F, [0], () => {}))
  onTestFinished(() => h.unmount())
  await h.settle()
  expect(h.value.commits.map(commit => commit.hash)).toEqual(['a', 'b'])
  h.value.loadMore()
  await h.settle()
  expect(h.value.commits.map(commit => commit.hash), 'a page the host cannot promise for this filter is not appended').toEqual(['a', 'b'])
  expect(h.value.pathSearchSupport).toBe('unsupported')
})

it('a throwing history read reports a refresh failure rather than an unhandled rejection', async () => {
  const remote = remoteOf(async () => { throw new Error('socket closed') })
  const h = mount(() => useHistory(remote, 's', F, [0], () => {}))
  onTestFinished(() => h.unmount())
  await h.settle()
  expect(h.value.commits).toEqual([])
  expect(h.value.pageError).toBe('refresh')
})

it('a throwing append reports an append failure that a later good refresh clears', async () => {
  let failing = true
  const remote = historyRemote((query) => {
    if (query.skip === 0) return page([row('a')], failing ? 3 : 1)
    return { ok: false, error: { code: 'git-error', message: 'transport' } }
  })
  const props: { key: QueryKey } = { key: [0] }
  const h = mount(() => useHistory(remote, 's', F, props.key, () => {}))
  onTestFinished(() => h.unmount())
  await h.settle()
  h.value.loadMore()
  await h.settle()
  expect(h.value.pageError).toBe('append')

  failing = false
  props.key = [1]
  h.rerender()
  await h.settle()
  expect(h.value.pageError, 'a refresh that covers the whole list clears the append failure').toBe(null)
  expect(h.value.commits.map(commit => commit.hash)).toEqual(['a'])
})

it('a scroll while a poll is in flight waits its turn instead of starting a second read', async () => {
  let release: (() => void) | undefined
  const gate = new Promise<void>((resolve) => { release = resolve })
  let polled = false
  const remote = historyRemote(async (query) => {
    if (polled && query.skip === 0) await gate
    if (query.skip === 0) return page([row('a')], polled ? 1 : 3)
    return page([row('b')], 3)
  })
  const props: { key: QueryKey } = { key: [0] }
  const h = mount(() => useHistory(remote, 's', F, props.key, () => {}))
  onTestFinished(() => h.unmount())
  await h.settle()
  expect(h.value.hasMore).toBe(true)

  polled = true
  props.key = [1]
  h.rerender()
  await h.settle()
  const reads = remote.requests.length
  h.value.loadMore()
  await h.settle()
  expect(remote.requests.length, 'the append joined the poll instead of starting its own read').toBe(reads)
  if (release === undefined) throw new Error('expected the pending read')
  release()
  await h.settle()
  expect(h.value.commits.map(commit => commit.hash), 'the poll published a complete list').toEqual(['a'])
  expect(h.value.pageError).toBe(null)
})

it('a retry of a refresh that is already in flight announces the loading state', async () => {
  let release: (() => void) | undefined
  const gate = new Promise<void>((resolve) => { release = resolve })
  let polled = false
  const remote = historyRemote(async (query) => {
    if (polled && query.skip === 0) await gate
    return page([row('a')], 1)
  })
  const props: { key: QueryKey } = { key: [0] }
  const h = mount(() => useHistory(remote, 's', F, props.key, () => {}))
  onTestFinished(() => h.unmount())
  await h.settle()
  expect(h.value.showLoading).toBe(false)

  polled = true
  props.key = [1]
  h.rerender()
  await h.settle()
  void h.value.retry()
  await h.settle()
  expect(h.value.showLoading, 'the user asked for a reload, so it is announced').toBe(true)
  if (release === undefined) throw new Error('expected the pending read')
  release()
  await h.settle()
  expect(h.value.showLoading).toBe(false)
})

it('a poll that re-reports a bounded walk keeps the merged projection inside its cap', async () => {
  const hiddenHash = (i: number) => `f${i.toString(16).padStart(39, '0')}`
  const walk = (offset: number) => Array.from({ length: 20_000 }, (_, i) => ({ hash: hiddenHash(i + offset), parents: [] }))
  let polled = false
  const remote = historyRemote(query => query.skip === 0
    ? page([row('a')], 1, { topology: polled ? walk(20_000) : walk(0) })
    : page([], 0))
  const props: { key: QueryKey } = { key: [0] }
  const h = mount(() => useHistory(remote, 's', F, props.key, () => {}))
  onTestFinished(() => h.unmount())
  await h.settle()
  expect(h.value.topology?.length, 'the visible commit plus the hidden walk budget').toBe(20_001)

  polled = true
  props.key = [1]
  h.rerender()
  await h.settle()
  const nodes = h.value.topology ?? []
  expect(nodes.length, 'two bounded walks merge into one bounded projection').toBe(20_001)
  expect(nodes.some(node => node.hash === 'a'), 'the visible commit is still never dropped').toBe(true)
  expect(nodes.some(node => node.hash === hiddenHash(39_999)), 'the newest hidden records are kept').toBe(true)
  expect(nodes.some(node => node.hash === hiddenHash(0)), 'the oldest are dropped past the cap').toBe(false)
})

it('a path-scoped history forwards exactly the filters it was given', async () => {
  const scoped = historyRemote(() => page([row('a')], 1, { pathSearchSupported: true }))
  const exact = mount(() => useHistory(scoped, 's', { ...F, exactPath: 'src/a.ts' }, [0], () => {}))
  onTestFinished(() => exact.unmount())
  await exact.settle()
  expect(scoped.requests[0], 'the exact file rides the request').toEqual({ kind: 'history', limit: 100, skip: 0, exactPath: 'src/a.ts' })

  const blank = historyRemote(() => page([row('a')], 1))
  const empty = mount(() => useHistory(blank, 's', { ...F, exactPath: '' }, [0], () => {}))
  onTestFinished(() => empty.unmount())
  await empty.settle()
  expect(blank.requests[0], 'an empty exact path is the absence of the filter').toEqual({ kind: 'history', limit: 100, skip: 0 })
})

it('a refresh that joins a running append stops when the panel is hidden in between', async () => {
  let release: (() => void) | undefined
  const gate = new Promise<void>((resolve) => { release = resolve })
  const remote = historyRemote((query) => {
    if (query.skip === 0) return page([row('a'), row('b')], 4)
    return gate.then(() => page([row('c'), row('d')], 4))
  })
  const props: { key: QueryKey; visible: boolean } = { key: [0], visible: true }
  const h = mount(() => useHistory(remote, 's', F, props.key, () => {}, { visible: props.visible }))
  onTestFinished(() => h.unmount())
  await h.settle()
  expect(h.value.commits.length).toBe(2)

  h.value.loadMore()
  props.key = [1]
  h.rerender()
  props.visible = false
  h.rerender()
  if (release === undefined) throw new Error('expected the pending read')
  release()
  await h.settle()
  expect(h.value.commits.map(commit => commit.hash), 'the joined append lands; the refresh behind it does not run').toEqual(['a', 'b', 'c', 'd'])
  expect(h.value.showLoading, 'a refresh that never ran cannot leave the list loading').toBe(false)
})

it('an append superseded while its read is in flight reports nothing', async () => {
  let fail: ((error: Error) => void) | undefined
  const held = new Promise<GitQueryResponse>((_resolve, reject) => { fail = reject })
  const remote = historyRemote(query => query.skip === 0 ? page([row('a')], 3) : held)
  const props: { filter: typeof F; visible: boolean } = { filter: F, visible: true }
  const h = mount(() => useHistory(remote, 's', props.filter, [0], () => {}, { visible: props.visible }))
  onTestFinished(() => h.unmount())
  await h.settle()
  expect(h.value.canLoadMore).toBe(true)

  h.value.loadMore()
  await Promise.resolve()
  // The panel is hidden and the toolbar moves on while the append's read is
  // still out: its rows belong to a generation that is no longer on screen.
  props.visible = false
  props.filter = { ...F, search: 'x' }
  h.rerender()
  if (fail === undefined) throw new Error('expected the pending append read')
  fail(new Error('the connection dropped'))
  await h.settle()
  expect(h.value.pageError, 'a superseded append reports no failure').toBe(null)
  expect(h.value.commits.map(commit => commit.hash), 'and publishes none of its rows').toEqual(['a'])
})

it('a retry joins the read already in flight instead of forcing the spinner', async () => {
  let openFirst: (() => void) | undefined
  const firstRead = new Promise<void>((resolve) => { openFirst = resolve })
  let openAppend: (() => void) | undefined
  const appended = new Promise<void>((resolve) => { openAppend = resolve })
  let calls = 0
  const remote = historyRemote((query) => {
    calls += 1
    if (query.skip === 0) {
      return calls === 1 ? page([row('a'), row('b')], 4) : firstRead.then(() => page([row('a'), row('b')], 4))
    }
    return appended.then(() => page([row('c'), row('d')], 4))
  })
  const props: { key: QueryKey } = { key: [0] }
  const h = mount(() => useHistory(remote, 's', F, props.key, () => {}))
  onTestFinished(() => h.unmount())
  await h.settle()
  expect(h.value.canLoadMore).toBe(true)

  // A new query key restarts the read, and a scroll during it queues an append
  // the refresh itself runs before it settles.
  props.key = [1]
  h.rerender()
  h.value.loadMore()
  openFirst?.()
  await h.settle()
  const reads = remote.requests.length
  expect(h.value.showLoading, 'the queued append is reading').toBe(true)

  const pending = h.value.retry()
  expect(remote.requests.length, 'a retry joins the read in flight instead of starting one').toBe(reads)
  expect(h.value.showLoading, 'the append it joined already owns the spinner').toBe(true)
  openAppend?.()
  await pending
  await h.settle()
  expect(h.value.commits.map(commit => commit.hash)).toEqual(['a', 'b', 'c', 'd'])
})

it('a rebuild stops at an older page the host cannot promise for this filter', async () => {
  let polled = false
  let call = 0
  const remote = historyRemote((query) => {
    call += 1
    const capable = call !== 4
    const extra = capable ? { pathSearchSupported: true } : {}
    if (query.skip === 0) return polled ? page([row('x'), row('y')], 4, extra) : page([row('a'), row('b')], 4, extra)
    return call === 2 ? page([row('c'), row('d')], 4, extra) : page([row('z'), row('w')], 4, extra)
  })
  const props: { key: QueryKey } = { key: [0] }
  const h = mount(() => useHistory(remote, 's', PATH_F, props.key, () => {}))
  onTestFinished(() => h.unmount())
  await h.settle()
  h.value.loadMore()
  await h.settle()
  expect(h.value.commits.length).toBe(4)

  polled = true
  props.key = [1]
  h.rerender()
  await h.settle()
  expect(h.value.commits.map(commit => commit.hash), 'the rows on screen are kept, not half-replaced').toEqual(['a', 'b', 'c', 'd'])
  expect(h.value.pathSearchSupport).toBe('unsupported')
})

it('a history read that throws after the panel is gone reports nothing', async () => {
  let release: (() => void) | undefined
  const gate = new Promise<void>((resolve) => { release = resolve })
  const remote = historyRemote(async () => {
    await gate
    throw new Error('socket closed')
  })
  const h = mount(() => useHistory(remote, 's', F, [0], () => {}))
  await h.settle()
  h.unmount()
  if (release === undefined) throw new Error('expected the pending read')
  release()
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(h.value.commits).toEqual([])
})

it('a throwing append read reports an append failure', async () => {
  const remote = historyRemote((query) => {
    if (query.skip === 0) return page([row('a')], 3)
    throw new Error('socket closed')
  })
  const h = mount(() => useHistory(remote, 's', F, [0], () => {}))
  onTestFinished(() => h.unmount())
  await h.settle()
  h.value.loadMore()
  await h.settle()
  expect(h.value.commits.map(commit => commit.hash)).toEqual(['a'])
  expect(h.value.pageError).toBe('append')
})

it('a branch tree abandoned while its authors load publishes nothing', async () => {
  let release: (() => void) | undefined
  const gate = new Promise<void>((resolve) => { release = resolve })
  const remote = remoteOf(async (request) => {
    const query = request.query
    if (query.kind === 'branches') return { ok: true, value: { kind: 'branches', current: 'main', defaultBranch: 'main', local: [], remote: [] } }
    if (query.kind === 'tags') return { ok: true, value: { kind: 'tags', tags: [] } }
    await gate
    return { ok: true, value: { kind: 'authors', authors: ['someone'] } }
  })
  const h = mount(() => useBranchTree(remote, 's', [0]))
  await h.settle()
  expect(h.value.tree?.current).toBe('main')
  h.unmount()
  if (release === undefined) throw new Error('expected the pending read')
  release()
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(h.value.authors, 'a released panel holds no authors').toEqual([])
})

/**
 * Six rows loaded over three reads, then a poll whose prefix changed. The
 * rebuild's second older page waits on `gate`, which is where a test can leave
 * or hide the panel; `polled` switches page zero to the new prefix.
 */
function rebuildFixture() {
  let release: (() => void) | undefined
  const gate = new Promise<void>((resolve) => { release = resolve })
  const state = { polled: false, gated: false }
  const seen = new Map<number, number>()
  const remote = historyRemote((query) => {
    if (query.skip === 0) return state.polled ? page([row('x'), row('y')], 6) : page([row('a'), row('b')], 6)
    const ordinal = (seen.get(query.skip) ?? 0) + 1
    seen.set(query.skip, ordinal)
    const loaded = query.skip === 2 ? [row('c'), row('d')] : [row('e'), row('f')]
    if (ordinal === 1 || !state.gated) return page(loaded, 6)
    return gate.then(() => page(loaded, 6))
  })
  return { remote, state, start: () => { state.gated = true }, release: () => release?.() }
}

it('a hidden panel stops a rebuild between its pages', async () => {
  const fixture = rebuildFixture()
  const props: { key: QueryKey; visible: boolean } = { key: [0], visible: true }
  const h = mount(() => useHistory(fixture.remote, 's', F, props.key, () => {}, { visible: props.visible }))
  onTestFinished(() => h.unmount())
  await h.settle()
  h.value.loadMore()
  await h.settle()
  h.value.loadMore()
  await h.settle()
  expect(h.value.commits.length).toBe(6)

  fixture.state.polled = true
  fixture.start()
  props.key = [1]
  h.rerender()
  await h.settle()
  props.visible = false
  h.rerender()
  fixture.release()
  await h.settle()
  expect(h.value.commits.map(commit => commit.hash), 'the rebuild stops where it was, without publishing the prefix alone').toEqual(['a', 'b', 'c', 'd', 'e', 'f'])
})

it('a panel that unmounts mid-rebuild publishes nothing further', async () => {
  const fixture = rebuildFixture()
  const props: { key: QueryKey } = { key: [0] }
  const h = mount(() => useHistory(fixture.remote, 's', F, props.key, () => {}))
  await h.settle()
  h.value.loadMore()
  await h.settle()
  h.value.loadMore()
  await h.settle()
  expect(h.value.commits.length).toBe(6)

  fixture.state.polled = true
  fixture.start()
  props.key = [1]
  h.rerender()
  await h.settle()
  const before = h.value.commits.map(commit => commit.hash)
  h.unmount()
  fixture.release()
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(h.value.commits.map(commit => commit.hash), 'the abandoned page cannot reach a released panel').toEqual(before)
})
