/**
 * OverviewTab data-hook tests (S1): drive the extracted hooks through a minimal
 * synchronous hook runtime (_hook-harness) with a scripted remote, locking the
 * fetch timing the e2e can't reach — generation guards, paging, total:-1, the
 * detail LRU, and tree-error recovery.
 */
import { expect, it, onTestFinished, vi } from 'vitest'

// The hover cases wait out a real ~300 ms debounce once per hovered commit
// (55 of them in the LRU case), far beyond the 5 s default.
vi.setConfig({ testTimeout: 60_000 })

import { mount } from './hook-harness.ts'
import { useBranchTree, useHistory, useCommitDetail } from '../src/client/hookkit.ts'
import type { GitPanelRemote } from '../src/client/rpc.ts'
import type { HistoryFilter } from '../src/client/overview-hooks.ts'
import type { QueryKey } from '../src/client/query-key.ts'
import type { GitGraphNode, GitQuery, GitQueryResponse, GraphCommit } from '../src/types.ts'

type HistoryQuery = Extract<GitQuery, { kind: 'history' }>
type ShowQuery = Extract<GitQuery, { kind: 'show' }>

/** A remote whose `query` is scripted; every other endpoint refuses. */
function remoteWith (query: GitPanelRemote['query']): GitPanelRemote {
  const unused = async (): Promise<never> => { throw new Error('this spec only reaches query') }
  return { snapshot: unused, run: unused, query, suggest: unused, version: unused, openFile: unused, writeFile: unused }
}

/** One scripted history page. */
interface ScriptedPage {
  commits: readonly GraphCommit[]
  total: number
  topology?: readonly GitGraphNode[] | undefined
  pathSearchSupported?: boolean | undefined
}

/** A commit row: the hash plus whatever the case decorates it with. */
function commit (hash: string, overrides: Partial<GraphCommit> = {}): GraphCommit {
  return { hash, shortHash: hash.slice(0, 7), subject: '', author: '', dateIso: '', parents: [], refs: [], ...overrides }
}

/** A query the test answers by hand. */
interface PendingQuery {
  query: HistoryQuery
  resolve: (res: GitQueryResponse) => void
  reject: (reason?: unknown) => void
}

/** A `show` read the test answers by hand, with the signal its reader passed. */
interface PendingShow {
  query: ShowQuery
  signal?: AbortSignal | undefined
  resolve: (res: GitQueryResponse) => void
  reject: (reason?: unknown) => void
}

/** One history publication the mounted hook made. */
interface Publication {
  commits: readonly GraphCommit[]
  topology: readonly GitGraphNode[] | undefined
  filter: HistoryFilter
}

const F: HistoryFilter = { ref: null, search: '', author: '', since: '' }

/** The props a history hook mounts with; a case mutates them in place. */
interface HistoryProps {
  remote: GitPanelRemote
  sid: string
  filter: HistoryFilter
  queryKey: QueryKey
}

function historyProps (remote: GitPanelRemote, overrides: Partial<Omit<HistoryProps, 'remote'>> = {}): HistoryProps {
  return { remote, sid: 's', filter: F, queryKey: [0], ...overrides }
}

function historyRemote (page: (query: HistoryQuery) => ScriptedPage): GitPanelRemote {
  return remoteWith(async (req) => {
    if (req.query.kind !== 'history') throw new Error(`this spec scripts history queries, not ${req.query.kind}`)
    const p = page(req.query)
    // Forward the optional field only when the scripted page sets it, so an
    // omitted topology models an unfiltered page or an older host.
    return { ok: true, value: { kind: 'history', commits: p.commits, total: p.total, ...(p.topology !== undefined ? { topology: p.topology } : {}), ...(p.pathSearchSupported === true ? { pathSearchSupported: true as const } : {}) } }
  })
}

/** A full object id, so topology fixtures read as real hashes. */
const H = (c: string): string => c.repeat(40)
/** The row element a preview anchors to; the card reads its rectangle itself. */
const ROW = { isConnected: true } as HTMLElement
const FILTERED: HistoryFilter = { ref: null, search: 'x', author: '', since: '' }

it('useHistory loads page 0 on mount and appends on loadMore', async () => {
  const remote = historyRemote(q => q.skip === 0
    ? { commits: [commit('a'), commit('b')], total: 4 }
    : { commits: [commit('c'), commit('d')], total: 4 })
  const props = historyProps(remote)
  const h = mount(() => useHistory(props.remote, props.sid, props.filter, props.queryKey, () => {}))
  await h.settle()
  expect(h.value.commits.map(c => c.hash)).toEqual(['a', 'b'])
  expect(h.value.total).toBe(4)
  expect(h.value.hasMore).toBe(true)
  h.value.loadMore()
  await h.settle()
  expect(h.value.commits.map(c => c.hash)).toEqual(['a', 'b', 'c', 'd'])
  expect(h.value.hasMore).toBe(false)
  h.unmount()
})

it('useHistory drops a stale in-flight page when the filter changes (generation guard)', async () => {
  let release: (() => void) | undefined
  const gate = new Promise<void>((r) => { release = r })
  let call = 0
  const remote = remoteWith(async (req) => {
    if (req.query.kind !== 'history') throw new Error(`this spec scripts history queries, not ${req.query.kind}`)
    call += 1
    if (call === 1) { await gate; return { ok: true, value: { kind: 'history', commits: [commit('stale')], total: 1 } } }
    return { ok: true, value: { kind: 'history', commits: [commit('fresh')], total: 1 } }
  })
  const props = historyProps(remote)
  const h = mount(() => useHistory(props.remote, props.sid, props.filter, props.queryKey, () => {}))
  props.filter = { ref: 'feature', search: '', author: '', since: '' }
  h.rerender()
  await h.settle()
  release!()
  await h.settle()
  expect(h.value.commits.map(c => c.hash)).toEqual(['fresh'])
  h.unmount()
})

it('useHistory treats total:-1 as always-more (hash-jump paging)', async () => {
  const remote = historyRemote(() => ({ commits: [commit('x')], total: -1 }))
  const props = historyProps(remote)
  const h = mount(() => useHistory(props.remote, props.sid, props.filter, props.queryKey, () => {}))
  await h.settle()
  expect(h.value.total).toBe(-1)
  expect(h.value.hasMore).toBe(true)
  h.unmount()
})

it('useHistory resets selection on a filter change but not on a plain poll refresh', async () => {
  let resets = 0
  const remote = historyRemote(() => ({ commits: [], total: 0 }))
  const props = historyProps(remote)
  const h = mount(() => useHistory(props.remote, props.sid, props.filter, props.queryKey, () => { resets += 1 }))
  await h.settle()
  // Mount keeps the initial filter → no reset (nothing selected yet either).
  expect(resets).toBe(0)
  // A content tick refreshes history while preserving the selected commit.
  props.queryKey = [1]
  h.rerender()
  await h.settle()
  expect(resets).toBe(0)
  // A genuine filter change may drop the selection from the new list → reset.
  props.filter = { ref: 'feature', search: '', author: '', since: '' }
  h.rerender()
  await h.settle()
  expect(resets).toBe(1)
  h.unmount()
})

it('useHistory publishes rows, topology and applied filter together across delayed and stale responses', async () => {
  const pending: PendingQuery[] = []
  const remote = remoteWith(req => new Promise<GitQueryResponse>((resolve, reject) => {
    if (req.query.kind !== 'history') throw new Error('this spec scripts history queries')
    pending.push({ query: req.query, resolve, reject })
  }))
  const a = commit(H('a'), { parents: [H('b')] })
  const b = commit(H('b'))
  const author = { ...F, author: '疯狂的 dabing' }
  const props = { filter: author }
  const publications: Publication[] = []
  const h = mount(() => {
    const result = useHistory(remote, 's', props.filter, [0], () => {})
    publications.push({ commits: result.commits, topology: result.topology, filter: result.appliedFilter })
    return result
  }, { autoRender: true })
  const respond = (request: PendingQuery, commits: readonly GraphCommit[], topology?: readonly GitGraphNode[]): void =>
    request.resolve({ ok: true, value: { kind: 'history', commits, total: 10, ...(topology ? { topology } : {}) } })
  respond(pending[0]!, [a], [a, b])
  await h.settle()
  const original = h.value
  props.filter = F
  h.rerender()
  await h.settle()
  expect(h.value.commits, 'pending request retains the old rows').toBe(original.commits)
  expect(h.value.topology, 'pending request retains their topology').toBe(original.topology)
  expect(h.value.appliedFilter, 'layout still uses the filter that produced the rows').toBe(author)
  const start = publications.length
  respond(pending[1]!, [a, b])
  await h.settle()
  for (const value of publications.slice(start)) {
    if (value.commits.length === 2) {
      expect(value.topology, 'new unfiltered rows never carry stale filtered topology').toBe(undefined)
      expect(value.filter, 'new layout policy is published with the new rows').toBe(F)
    }
  }
  expect(h.value.appliedFilter).toBe(F)
  props.filter = author
  h.rerender()
  const oldRequest = pending.at(-1)!
  const latestFilter = { ...F, author: 'xbzbing' }
  props.filter = latestFilter
  h.rerender()
  const latestRequest = pending.at(-1)!
  respond(latestRequest, [b], [b])
  await h.settle()
  respond(oldRequest, [a], [a, b])
  await h.settle()
  expect(h.value.commits).toEqual([b])
  expect(h.value.appliedFilter, 'stale response cannot change the applied filter').toBe(latestFilter)
  expect(h.value.topology).toEqual([{ hash: b.hash, parents: b.parents }])
  h.unmount()
})

it('useHistory cannot append the pending filter to retained rows after a failed replacement', async () => {
  const calls: HistoryQuery[] = []
  let fail = false
  const remote = remoteWith(async (req) => {
    if (req.query.kind !== 'history') throw new Error('this spec scripts history queries')
    calls.push(req.query)
    if (fail) return { ok: false, error: { code: 'git-error', message: 'failed' } }
    return { ok: true, value: { kind: 'history', commits: [commit(H('a'))], total: 10 } }
  })
  const props: { filter: HistoryFilter; key: QueryKey } = { filter: F, key: [0] }
  const h = mount(() => useHistory(remote, 's', props.filter, props.key, () => {}))
  await h.settle()
  fail = true
  props.filter = { ...F, author: '疯狂的 dabing' }
  h.rerender()
  await h.settle()
  expect(h.value.pageError).toBe('refresh')
  expect(h.value.appliedFilter).toBe(F)
  const count = calls.length
  h.value.loadMore()
  await h.settle()
  expect(calls.length, 'failed page 0 blocks appending the new filter at an old offset').toBe(count)
  fail = false
  props.key = [1]
  h.rerender()
  await h.settle()
  expect(h.value.appliedFilter).toBe(props.filter)
  h.value.loadMore()
  await h.settle()
  expect(calls.at(-1)!.skip, 'successful page 0 restores pagination').toBe(1)
  h.unmount()
})

/** A history remote that holds every query open for the test to answer. */
function controlledHistory (): { remote: GitPanelRemote; requests: PendingQuery[] } {
  const requests: PendingQuery[] = []
  const remote = remoteWith(request => new Promise<GitQueryResponse>((resolve, reject) => {
    if (request.query.kind !== 'history') throw new Error('this spec scripts history queries')
    requests.push({ query: request.query, resolve, reject })
  }))
  return { remote, requests }
}

function historyResult (
  commits: readonly GraphCommit[] = [],
  total: number = commits.length,
  capable = true,
  topology?: readonly GitGraphNode[],
): GitQueryResponse {
  return { ok: true, value: { kind: 'history', commits, total,
    ...(capable ? { pathSearchSupported: true as const } : {}),
    ...(topology !== undefined ? { topology } : {}),
  } }
}

it('history polling joins an in-flight append and keeps every loaded row on the same prefix', async () => {
  const { remote, requests } = controlledHistory()
  let tick = 0
  const h = mount(() => useHistory(remote, 's', F, [tick], () => {}))
  onTestFinished(() => h.unmount())
  const a = commit('a'), b = commit('b')
  requests[0]!.resolve(historyResult([a], 3)); await h.settle()
  h.value.loadMore()
  tick++; h.rerender(); tick++; h.rerender(); await h.settle()
  expect(requests.map(({ query }) => query.skip)).toEqual([0, 1])
  requests[1]!.resolve(historyResult([b], 3)); await h.settle()
  expect(h.value.commits).toEqual([a, b])
  expect(h.value.showLoading, 'a queued background refresh does not inherit the append indicator').toBe(false)
  const renamed = { ...a, subject: 'updated decoration' }
  requests[2]!.resolve(historyResult([renamed], 3)); await h.settle()
  expect(h.value.commits).toEqual([renamed, b])
  expect(requests.map(({ query }) => query.skip)).toEqual([0, 1, 0])
})

it('a changed history prefix rebuilds the loaded depth before changing visible rows', async () => {
  const { remote, requests } = controlledHistory()
  let tick = 0
  const h = mount(() => useHistory(remote, 's', F, [tick], () => {}))
  onTestFinished(() => h.unmount())
  const a = commit('a'), b = commit('b'), newer = commit('new')
  requests[0]!.resolve(historyResult([a], 3)); await h.settle()
  h.value.loadMore(); requests[1]!.resolve(historyResult([b], 3)); await h.settle()
  tick++; h.rerender(); requests[2]!.resolve(historyResult([newer], 4)); await h.settle()
  expect(h.value.commits, 'no intermediate one-page publication').toEqual([a, b])
  expect(requests[3]!.query.skip).toBe(1)
  requests[3]!.resolve(historyResult([a], 4)); await h.settle()
  expect(h.value.commits, 'no duplicated or stale offset').toEqual([newer, a])
})

it('a surviving page boundary hash cannot prove the cached tail is still contiguous', async () => {
  const { remote, requests } = controlledHistory()
  let head = 'a'
  const h = mount(() => useHistory(remote, 's', F, [0], () => {}, { revision: { head, refEpoch: 0 } }))
  onTestFinished(() => h.unmount())
  const a = commit('a'), b = commit('b'), c = commit('c'), d = commit('d'), inserted = commit('side')
  requests[0]!.resolve(historyResult([a, b], 4)); await h.settle()
  h.value.loadMore(); requests[1]!.resolve(historyResult([c, d], 4)); await h.settle()
  head = 'side'; h.rerender()
  requests[2]!.resolve(historyResult([a, b], 4)); await h.settle()
  expect(h.value.commits, 'the unchanged boundary cannot authorize early publication').toEqual([a, b, c, d])
  expect(requests[3]!.query.skip).toBe(2)
  requests[3]!.resolve(historyResult([inserted, c], 4)); await h.settle()
  expect(h.value.commits).toEqual([a, b, inserted, c])
})

it('append failure survives a good snapshot refresh and explicit retry resumes at the same offset', async () => {
  const { remote, requests } = controlledHistory()
  let tick = 0
  const h = mount(() => useHistory(remote, 's', F, [tick], () => {}))
  onTestFinished(() => h.unmount())
  const first = historyResult([commit('a')], 2)
  requests[0]!.resolve(first); await h.settle()
  h.value.loadMore(); requests[1]!.resolve({ ok: false, error: { code: 'timeout' } }); await h.settle()
  expect(h.value.pageError).toBe('append')
  h.value.loadMore(); expect(requests.length, 'scroll cannot retry forever').toBe(2)
  tick++; h.rerender(); requests[2]!.resolve(first); await h.settle()
  expect(h.value.pageError).toBe('append')
  const retry = h.value.retry()
  expect(requests[3]!.query.skip).toBe(1)
  requests[3]!.resolve(historyResult([commit('b')], 2)); await retry; await h.settle()
  expect(h.value.pageError).toBe(null)
  expect(h.value.hasMore).toBe(false)
})

it('append retry remains explicit through refresh failures and can queue behind an active refresh', async () => {
  const { remote, requests } = controlledHistory()
  let tick = 0
  const h = mount(() => useHistory(remote, 's', F, [tick], () => {}))
  onTestFinished(() => h.unmount())
  const first = historyResult([commit('a')], 2)
  const failed: GitQueryResponse = { ok: false, error: { code: 'timeout' } }
  requests[0]!.resolve(first); await h.settle()
  h.value.loadMore(); requests[1]!.resolve(failed); await h.settle()
  tick++; h.rerender(); requests[2]!.resolve(failed); await h.settle()
  expect(h.value.pageError).toBe('refresh')
  tick++; h.rerender(); requests[3]!.resolve(first); await h.settle()
  expect(h.value.pageError).toBe('append')
  h.value.loadMore(); expect(requests.length, 'recovering page zero cannot retry the failed append implicitly').toBe(4)
  tick++; h.rerender(); void h.value.retry()
  requests[4]!.resolve(first); await h.settle()
  expect(requests.map(({ query }) => query.skip)).toEqual([0, 1, 0, 0, 0, 1])
  requests[5]!.resolve(historyResult([commit('b')], 2)); await h.settle()
  expect(h.value.pageError).toBe(null)
  expect(h.value.commits.length).toBe(2)
})

it('a scroll callback from before a failed append cannot start another request', async () => {
  const { remote, requests } = controlledHistory()
  const h = mount(() => useHistory(remote, 's', F, [0], () => {}))
  onTestFinished(() => h.unmount())
  requests[0]!.resolve(historyResult([commit('a')], 2)); await h.settle()
  const queuedScroll = h.value.loadMore
  queuedScroll()
  requests[1]!.resolve({ ok: false, error: { code: 'timeout' } }); await h.settle()
  expect(h.value.pageError).toBe('append')
  queuedScroll()
  expect(requests.length, 'the failure blocks an already queued scroll callback before a new render reaches it').toBe(2)
  const retry = h.value.retry()
  expect(requests[2]!.query.skip).toBe(1)
  requests[2]!.resolve(historyResult([commit('b')], 2)); await retry; await h.settle()
  expect(h.value.pageError).toBe(null)
})

it('an append with a changed total does not stamp old rows with the new offset baseline', async () => {
  const { remote, requests } = controlledHistory()
  const h = mount(() => useHistory(remote, 's', F, [0], () => {}))
  onTestFinished(() => h.unmount())
  const a = commit('a'), b = commit('b'), c = commit('c'), d = commit('d')
  requests[0]!.resolve(historyResult([a], 4)); await h.settle()
  h.value.loadMore(); requests[1]!.resolve(historyResult([b], 4)); await h.settle()
  h.value.loadMore(); requests[2]!.resolve(historyResult([d], 3)); await h.settle()
  expect(h.value.pageError).toBe('refresh')
  expect(h.value.total).toBe(4)
  expect(h.value.commits).toEqual([a, b])
  const retry = h.value.retry()
  requests[3]!.resolve(historyResult([a], 3)); await h.settle()
  expect(requests[4]!.query.skip).toBe(1)
  requests[4]!.resolve(historyResult([c], 3)); await retry; await h.settle()
  expect(h.value.commits).toEqual([a, c])
  expect(h.value.pageError).toBe(null)
})

it('unknown-total history stops after an empty append, including after a stable poll', async () => {
  const { remote, requests } = controlledHistory()
  let tick = 0
  const h = mount(() => useHistory(remote, 's', F, [tick], () => {}))
  onTestFinished(() => h.unmount())
  const first = historyResult([commit('a')], -1)
  requests[0]!.resolve(first); await h.settle()
  h.value.loadMore(); requests[1]!.resolve(historyResult([], -1)); await h.settle()
  expect(h.value.pageError).toBe(null)
  expect(h.value.hasMore).toBe(false)
  tick++; h.rerender(); requests[2]!.resolve(first); await h.settle()
  expect(h.value.hasMore).toBe(false)
  h.value.loadMore(); expect(requests.length).toBe(3)
})

it('a tick during the first-page request schedules exactly one catch-up for the latest tick', async () => {
  const { remote, requests } = controlledHistory()
  let tick = 0
  const h = mount(() => useHistory(remote, 's', F, [tick], () => {}))
  onTestFinished(() => h.unmount())
  tick++; h.rerender(); tick++; h.rerender(); await h.settle()
  expect(requests.length).toBe(1)
  requests[0]!.resolve(historyResult([commit('old')])); await h.settle()
  expect(requests.length).toBe(2)
  requests[1]!.resolve(historyResult([commit('latest')])); await h.settle()
  expect(requests.length).toBe(2)
  expect(h.value.commits[0]!.hash).toBe('latest')
})

it('a pending append gets its turn before the next coalesced refresh', async () => {
  const { remote, requests } = controlledHistory()
  let tick = 0
  const h = mount(() => useHistory(remote, 's', F, [tick], () => {}))
  onTestFinished(() => h.unmount())
  const a = commit('a'), b = commit('b'), first = historyResult([a], 2)
  requests[0]!.resolve(first); await h.settle()
  tick++; h.rerender(); h.value.loadMore()
  tick++; h.rerender(); h.value.loadMore()
  requests[1]!.resolve(first); await h.settle()
  expect(requests.map(({ query }) => query.skip)).toEqual([0, 0, 1])
  requests[2]!.resolve(historyResult([b], 2)); await h.settle()
  expect(h.value.commits).toEqual([a, b])
  expect(requests.map(({ query }) => query.skip)).toEqual([0, 0, 1, 0])
  requests[3]!.resolve(first); await h.settle()
  expect(h.value.showLoading).toBe(false)
})

it('explicit ref invalidation refreshes badges on older pages even with an unchanged prefix and count', async () => {
  const { remote, requests } = controlledHistory()
  let refEpoch = 0
  const h = mount(() => useHistory(remote, 's', F, [0], () => {}, { root: '/repo', revision: { head: 'a', refEpoch } }))
  onTestFinished(() => h.unmount())
  const first = historyResult([commit('a')], 2)
  requests[0]!.resolve(first); await h.settle()
  h.value.loadMore(); requests[1]!.resolve(historyResult([commit('b')], 2)); await h.settle()
  h.rerender()
  expect(requests.length, 'an equal revision object is not a new refresh signal').toBe(2)
  refEpoch++; h.rerender()
  requests[2]!.resolve(first); await h.settle()
  expect(requests[3]!.query.skip).toBe(1)
  requests[3]!.resolve(historyResult([commit('b', { refs: [{ kind: 'tag', name: 'older-tag', head: false }] })], 2)); await h.settle()
  expect(h.value.commits[1]!.refs).toEqual([{ kind: 'tag', name: 'older-tag', head: false }])
})

it('a resolved root change starts at page zero and discards the previous checkout append', async () => {
  const { remote, requests } = controlledHistory()
  let root = '/old'
  const h = mount(() => useHistory(remote, 's', F, [0], () => {}, { root }))
  onTestFinished(() => h.unmount())
  requests[0]!.resolve(historyResult([commit('old')], 2)); await h.settle()
  h.value.loadMore()
  root = '/new'; h.rerender()
  expect(requests.map(({ query }) => query.skip)).toEqual([0, 1, 0])
  requests[2]!.resolve(historyResult([commit('new')])); await h.settle()
  requests[1]!.resolve(historyResult([commit('old-tail')], 2)); await h.settle()
  expect(h.value.commits.map(({ hash }) => hash)).toEqual(['new'])
})

it('a poll queued before an overlapping append rebuilds an unchanged first page and total', async () => {
  const { remote, requests } = controlledHistory()
  let tick = 0
  const h = mount(() => useHistory(remote, 's', F, [tick], () => {}))
  onTestFinished(() => h.unmount())
  const a = commit('a'), b = commit('b'), replacement = commit('replacement')
  const first = historyResult([a], 3)
  requests[0]!.resolve(first); await h.settle()
  h.value.loadMore(); requests[1]!.resolve(historyResult([b], 3)); await h.settle()
  h.value.loadMore(); tick++; h.rerender()
  requests[2]!.resolve(historyResult([b], 3)); await h.settle()
  requests[3]!.resolve(first); await h.settle()
  expect(requests[4]!.query.skip, 'overlap invalidates reuse even when the queued poll saw no error yet').toBe(1)
  requests[4]!.resolve(historyResult([replacement], 3)); await h.settle()
  expect(h.value.commits).toEqual([a, replacement])
  expect(h.value.pageError).toBe(null)
})

it('useHistory learns capability only from successful current queries, including empty histories', async () => {
  const { remote, requests } = controlledHistory()
  const props = { key: 0 }
  const h = mount(() => useHistory(remote, 's', F, [props.key], () => {}))
  onTestFinished(() => h.unmount())
  expect(h.value.pathSearchSupport).toBe('unknown')
  requests[0]!.resolve({ ok: false, error: { code: 'git-error' } })
  await h.settle()
  expect(h.value.pathSearchSupport, 'failure does not identify an old host').toBe('unknown')
  props.key++; h.rerender()
  requests[1]!.resolve(historyResult([], 0, false))
  await h.settle()
  expect(h.value.pathSearchSupport).toBe('unsupported')
  expect(h.value.pathSearchUnsupported, 'ordinary queries do not show a refused-path notice').toBe(false)
  props.key++; h.rerender()
  requests[2]!.resolve(historyResult())
  await h.settle()
  expect(h.value.pathSearchSupport, 'empty success declares support').toBe('supported')
  props.key++; h.rerender()
  requests[3]!.reject(new Error('disconnected'))
  await h.settle()
  expect(h.value.pathSearchSupport, 'rejection preserves known capability').toBe('supported')
})

it('useHistory reissues unchanged query on remote rebuild and drops old capability responses', async () => {
  const old = controlledHistory(), fresh = controlledHistory()
  const props = { remote: old.remote, key: 0 }
  const h = mount(() => useHistory(props.remote, 's', F, [props.key], () => {}))
  onTestFinished(() => h.unmount())
  old.requests[0]!.resolve(historyResult([commit('original')], 5))
  await h.settle()
  expect(h.value.pathSearchSupport).toBe('supported')
  props.key++; h.rerender()
  props.remote = fresh.remote; h.rerender()
  expect(fresh.requests.length, 'remote identity must change the serialized request key').toBe(1)
  expect(h.value.pathSearchSupport, 'new remote has no inherited capability').toBe('unknown')
  const previous = h.value.commits
  old.requests[1]!.resolve(historyResult([commit('stale')], 1, false))
  await h.settle()
  expect(h.value.pathSearchSupport, 'old success cannot identify the new remote').toBe('unknown')
  expect(h.value.commits).toBe(previous)
  expect(h.value.showLoading, 'stale completion cannot clear the new first-page indicator').toBe(true)
  fresh.requests[0]!.resolve(historyResult([], 0, false))
  await h.settle()
  expect(h.value.pathSearchSupport).toBe('unsupported')
  expect(h.value.commits).toEqual([])
})

for (const staleCapable of [false, true]) {
  it(`useHistory ignores stale ${staleCapable ? 'supported' : 'unsupported'} capability after a newer response`, async () => {
    const { remote, requests } = controlledHistory()
    const props = { filter: F }
    const h = mount(() => useHistory(remote, 's', props.filter, [0], () => {}))
    onTestFinished(() => h.unmount())
    props.filter = { ...F, search: 'current' }; h.rerender()
    requests[1]!.resolve(historyResult([commit('current')], 1, !staleCapable))
    await h.settle()
    const expectedSupport = staleCapable ? 'unsupported' : 'supported'
    expect(h.value.pathSearchSupport).toBe(expectedSupport)
    requests[0]!.resolve(historyResult([commit('stale')], 1, staleCapable))
    await h.settle()
    expect(h.value.pathSearchSupport).toBe(expectedSupport)
    expect(h.value.commits.map(commit => commit.hash)).toEqual(['current'])
    expect(h.value.pathSearchUnsupported).toBe(false)
  })
}

it('useHistory restarts at page zero on only pathSearch changes and forwards all filters to pagination', async () => {
  const calls: HistoryQuery[] = []
  const remote = remoteWith(async (req) => {
    if (req.query.kind !== 'history') throw new Error('this spec scripts history queries')
    calls.push(req.query)
    return historyResult([commit(`${req.query.pathSearch}:${req.query.skip}`)], 3)
  })
  const props = { filter: { ...F, ref: 'feature', pathSearch: 'src/', author: 'Tester', since: '2020-01-01' } }
  let resets = 0
  const h = mount(() => useHistory(remote, 's', props.filter, [0], () => { resets++ }))
  onTestFinished(() => h.unmount())
  await h.settle()
  h.value.loadMore(); await h.settle()
  expect(calls.map(q => [q.pathSearch, q.skip])).toEqual([['src/', 0], ['src/', 1]])
  expect(calls[1]!.search).toBe(undefined)
  expect(calls[1]!.ref).toBe('feature')
  expect(calls[1]!.author).toBe('Tester')
  expect(calls[1]!.since).toBe('2020-01-01')
  props.filter = { ...props.filter, pathSearch: 'abcdef1' }; h.rerender(); await h.settle()
  expect(calls.at(-1)!.skip).toBe(0)
  expect(calls.at(-1)!.pathSearch, 'hex-shaped paths stay in the path field').toBe('abcdef1')
  expect(h.value.appliedFilter).toBe(props.filter)
  expect(h.value.commits.map(c => c.hash)).toEqual(['abcdef1:0'])
  expect(resets).toBe(1)
  h.value.loadMore(); await h.settle()
  expect(calls.at(-1)).toEqual({ kind: 'history', limit: 100, skip: 1, ref: 'feature', pathSearch: 'abcdef1', author: 'Tester', since: '2020-01-01' })
})

it('useHistory rejects every path response missing capability and blocks further pagination', async () => {
  const { remote, requests } = controlledHistory()
  const props = { filter: F, key: 0 }
  const h = mount(() => useHistory(remote, 's', props.filter, [props.key], () => {}))
  onTestFinished(() => h.unmount())
  requests[0]!.resolve(historyResult([commit('original')], 10))
  await h.settle()
  const previous = h.value
  props.filter = { ...F, pathSearch: 'src/' }; h.rerender()
  requests[1]!.resolve(historyResult([commit('unfiltered')], 100, false))
  await h.settle()
  expect(h.value.pathSearchSupport).toBe('unsupported')
  expect(h.value.pathSearchUnsupported).toBe(true)
  expect(h.value.pageError).toBe(null)
  expect(h.value.commits).toBe(previous.commits)
  expect(h.value.appliedFilter).toBe(F)
  expect(h.value.total).toBe(previous.total)
  expect(h.value.hasMore).toBe(false)
  h.value.loadMore(); await h.value.retry(); await h.settle()
  expect(requests.length).toBe(2)
  props.key++; h.rerender()
  requests[2]!.resolve(historyResult([commit('match')], 10, true, [commit('hidden')]))
  await h.settle()
  expect(h.value.pathSearchUnsupported).toBe(false)
  expect(h.value.pathSearchSupport).toBe('supported')
  const pathPage = h.value
  h.value.loadMore()
  requests[3]!.resolve(historyResult([commit('unfiltered-append')], 100, false))
  await h.settle()
  expect(h.value.commits).toBe(pathPage.commits)
  expect(h.value.topology).toBe(pathPage.topology)
  expect(h.value.total).toBe(pathPage.total)
  expect(h.value.appliedFilter).toBe(props.filter)
  expect(h.value.pathSearchUnsupported, 'every append also requires capability').toBe(true)
  expect(h.value.pageError).toBe(null)
  h.value.loadMore(); await h.settle()
  expect(requests.length, 'missing capability revokes append readiness even after a valid page zero').toBe(4)
})

it('a capability refusal survives a poll whose reply is pending or has failed', async () => {
  const { remote, requests } = controlledHistory()
  const props = { filter: F, key: 0 }
  const h = mount(() => useHistory(remote, 's', props.filter, [props.key], () => {}))
  onTestFinished(() => h.unmount())
  requests[0]!.resolve(historyResult([commit('original')], 10))
  await h.settle()
  const retained = h.value.commits
  props.filter = { ...F, pathSearch: 'src/' }; h.rerender()
  requests[1]!.resolve(historyResult([], 100, false))
  await h.settle()
  expect(h.value.pathSearchUnsupported).toBe(true)
  props.key++; h.rerender()
  await h.settle()
  expect(h.value.pathSearchUnsupported, 'the refusal stays while the same path query is retried').toBe(true)
  requests[2]!.reject(new Error('transport'))
  await h.settle()
  expect(h.value.pathSearchUnsupported, 'a failed retry must not drop the explanation').toBe(true)
  expect(h.value.pageError, 'a later transport error does not offer a retry for a known unsupported query').toBe(null)
  expect(h.value.commits, 'the retained rows stay on screen').toEqual(retained)
  props.filter = { ...F }; props.key++; h.rerender()
  requests[3]!.resolve(historyResult([], 0))
  await h.settle()
  expect(h.value.pathSearchUnsupported, 'leaving path mode clears the refusal').toBe(false)
})

it('history exposes loading for the first read and explicit retry but not for a background refresh', async () => {
  const { remote, requests } = controlledHistory()
  let tick = 0
  const h = mount(() => useHistory(remote, 's', F, [tick], () => {}))
  onTestFinished(() => h.unmount())
  await h.settle()
  expect(h.value.showLoading).toBe(true)
  const loaded = historyResult([commit('a')])
  requests[0]!.resolve(loaded); await h.settle()
  tick++; h.rerender(); await h.settle()
  expect(h.value.showLoading).toBe(false)
  requests[1]!.reject(new Error('transport')); await h.settle()
  expect(h.value.pageError).toBe('refresh')
  const retry = h.value.retry()
  await h.settle()
  expect(h.value.showLoading).toBe(true)
  requests[2]!.resolve(loaded); await retry; await h.settle()
  expect(h.value.showLoading).toBe(false)
  expect(h.value.pageError).toBe(null)
})

it('polling after a failed first read keeps the error and does not announce loading again', async () => {
  const { remote, requests } = controlledHistory()
  let tick = 0
  const h = mount(() => useHistory(remote, 's', F, [tick], () => {}))
  onTestFinished(() => h.unmount())
  requests[0]!.reject(new Error('transport')); await h.settle()
  tick++; h.rerender(); await h.settle()
  expect(h.value.showLoading).toBe(false)
  expect(h.value.pageError).toBe('refresh')
  requests[1]!.resolve(historyResult()); await h.settle()
  expect(h.value.pageError).toBe(null)
})

it('message filters never send a path field', async () => {
  const { remote, requests } = controlledHistory()
  const h = mount(() => useHistory(remote, 's', { ...F, search: 'needle', pathSearch: '' }, [0], () => {}))
  onTestFinished(() => h.unmount())
  expect(Object.hasOwn(requests[0]!.query, 'pathSearch')).toBe(false)
  h.unmount()
})

it('useHistory publishes path filters atomically and rejects stale path pages and capability changes', async () => {
  const { remote, requests } = controlledHistory()
  const props = { filter: { ...F, pathSearch: 'old' } }
  const publications: Publication[] = []
  const h = mount(() => {
    const result = useHistory(remote, 's', props.filter, [0], () => {})
    publications.push({ commits: result.commits, topology: result.topology, filter: result.appliedFilter })
    return result
  }, { autoRender: true })
  onTestFinished(() => h.unmount())
  const first = commit(H('a'))
  requests[0]!.resolve(historyResult([first], 5, true, [first]))
  await h.settle()
  h.value.loadMore()
  props.filter = { ...F, pathSearch: 'new' }; h.rerender()
  await h.settle()
  expect(h.value.commits).toEqual([first])
  expect(h.value.appliedFilter.pathSearch).toBe('old')
  requests[1]!.resolve(historyResult([commit('stale')], 20, false))
  await h.settle()
  expect(h.value.showLoading).toBe(true)
  expect(h.value.pathSearchSupport).toBe('supported')
  expect(h.value.pathSearchUnsupported).toBe(false)
  const fresh = commit(H('b'))
  const start = publications.length
  requests[2]!.resolve(historyResult([fresh], 1, true, [fresh]))
  await h.settle()
  for (const publication of publications.slice(start)) {
    if (publication.commits[0]?.hash !== fresh.hash) continue
    expect(publication.filter).toBe(props.filter)
    expect(publication.topology).toEqual([{ hash: fresh.hash, parents: fresh.parents }])
  }
  expect(h.value.commits).toEqual([fresh])
  expect(h.value.appliedFilter).toBe(props.filter)
  expect(h.value.total).toBe(1)
})

// ── filtered-graph topology ───────────────────────────────────────────────

it('useHistory accumulates topology across pages of one generation', async () => {
  const remote = historyRemote(q => q.skip === 0
    ? {
      commits: [commit(H('a'), { parents: [H('b')] })], total: 2,
      topology: [commit(H('a'), { parents: [H('b')] }), commit(H('b'))],
    }
    : { commits: [commit(H('c'))], total: 2, topology: [commit(H('c'))] })
  const props = historyProps(remote, { filter: FILTERED })
  const h = mount(() => useHistory(props.remote, props.sid, props.filter, props.queryKey, () => {}))
  await h.settle()
  expect(h.value.topology!.map(n => n.hash)).toEqual([H('a'), H('b')])
  h.value.loadMore()
  await h.settle()
  expect(h.value.topology!.map(n => n.hash).sort(), 'later pages merge by hash').toEqual([H('a'), H('b'), H('c')].sort())
  h.unmount()
})

it('useHistory leaves topology undefined when the host omits the field', async () => {
  // An unfiltered page, and equally an older host: no field, no projection.
  const remote = historyRemote(() => ({ commits: [commit(H('a'))], total: 1 }))
  const props = historyProps(remote)
  const h = mount(() => useHistory(props.remote, props.sid, props.filter, props.queryKey, () => {}))
  await h.settle()
  expect(h.value.topology).toBe(undefined)
  h.unmount()
})

it('useHistory resets topology when the filter is cleared', async () => {
  const remote = historyRemote(q => q.search === 'x'
    ? { commits: [commit(H('a'))], total: 1, topology: [commit(H('a'))] }
    : { commits: [commit(H('a'))], total: 1 })
  const props = historyProps(remote, { filter: FILTERED })
  const h = mount(() => useHistory(props.remote, props.sid, props.filter, props.queryKey, () => {}))
  await h.settle()
  expect(h.value.topology?.length).toBe(1)
  props.filter = F
  h.rerender()
  await h.settle()
  expect(h.value.topology, 'a fresh unfiltered generation drops the projection').toBe(undefined)
  h.unmount()
})

it('useHistory drops a stale page topology together with its commits', async () => {
  let release: (() => void) | undefined
  const gate = new Promise<void>((r) => { release = r })
  let call = 0
  const remote = remoteWith(async (req) => {
    if (req.query.kind !== 'history') throw new Error('this spec scripts history queries')
    call += 1
    if (call === 1) {
      await gate
      return { ok: true, value: { kind: 'history', commits: [commit(H('s'))], total: 1, topology: [commit(H('s'))] } }
    }
    return { ok: true, value: { kind: 'history', commits: [commit(H('f'))], total: 1, topology: [commit(H('f'))] } }
  })
  const props = historyProps(remote)
  const h = mount(() => useHistory(props.remote, props.sid, props.filter, props.queryKey, () => {}))
  props.filter = { ref: 'feature', search: '', author: '', since: '' }
  h.rerender()
  await h.settle()
  release!()
  await h.settle()
  expect(h.value.commits.map(c => c.hash)).toEqual([H('f')])
  expect(h.value.topology!.map(n => n.hash), 'stale topology cannot leak into the new generation').toEqual([H('f')])
  h.unmount()
})

it('useHistory fills visible commits the bounded walk missed or truncated', async () => {
  // The walk dropped a seed under its budget and reported a shallow boundary
  // with no parents; the page's own %P still has them.
  const remote = historyRemote(() => ({
    commits: [
      commit(H('a'), { parents: [H('b')] }),
      commit(H('c'), { parents: [H('d')] }),
    ],
    total: 2,
    topology: [commit(H('a'))],
  }))
  const props = historyProps(remote, { filter: FILTERED })
  const h = mount(() => useHistory(props.remote, props.sid, props.filter, props.queryKey, () => {}))
  await h.settle()
  const byHash = new Map(h.value.topology!.map(n => [n.hash, n.parents]))
  expect(byHash.get(H('a')), 'a parentless node is repaired from the visible commit').toEqual([H('b')])
  expect(byHash.get(H('c')), 'a seed missing from the walk is added from the visible commit').toEqual([H('d')])
  h.unmount()
})

it('useHistory lets a visible commit override the walk for the same hash', async () => {
  // The walk reported a shallow boundary (no parents) for a commit the page
  // shows with real parents: the visible %P must win, not merely fill a gap.
  const remote = historyRemote(() => ({
    commits: [commit(H('a'), { parents: [H('b')] })],
    total: 1,
    topology: [commit(H('a'), { parents: [H('x')] }), commit(H('x'))],
  }))
  const props = historyProps(remote, { filter: FILTERED })
  const h = mount(() => useHistory(props.remote, props.sid, props.filter, props.queryKey, () => {}))
  await h.settle()
  const byHash = new Map(h.value.topology!.map(n => [n.hash, n.parents]))
  expect(byHash.get(H('a')), 'the visible commit is authoritative for its own hash').toEqual([H('b')])
  expect(byHash.get(H('x')), 'a hidden node with a different hash still rides along').toEqual([])
  expect(h.value.topology!.filter(n => n.hash === H('a')).length, 'no duplicate node for a visible hash').toBe(1)
  h.unmount()
})

it('useHistory caps the hidden topology cache without dropping a visible commit', async () => {
  const hidden = (i: number): string => `f${i.toString(16).padStart(39, '0')}`
  const many = Array.from({ length: 20050 }, (_, i) => (commit(hidden(i))))
  const remote = historyRemote(() => ({
    commits: [commit(H('a'))],
    total: 1,
    topology: [commit(H('a')), ...many],
  }))
  const props = historyProps(remote, { filter: FILTERED })
  const h = mount(() => useHistory(props.remote, props.sid, props.filter, props.queryKey, () => {}))
  await h.settle()
  const nodes = h.value.topology!
  expect(nodes.length, 'visible node + the 20000 hidden budget').toBe(20001)
  expect(nodes.some(n => n.hash === H('a')), 'the visible commit is never dropped').toBe(true)
  expect(new Set(nodes.map(n => n.hash)).size, 'no duplicate hashes').toBe(nodes.length)
  expect(nodes.some(n => n.hash === hidden(20049)), 'newest hidden node kept').toBe(true)
  expect(nodes.some(n => n.hash === hidden(0)), 'oldest hidden node dropped past the cap').toBe(false)
  h.unmount()
})

it('useHistory lets a newer hidden record replace an earlier empty one', async () => {
  // Page 0 can only see a shallow boundary for 'b' (no parents); page 1 has the
  // real links. A first-wins merge would freeze the empty record and truncate
  // the path.
  const remote = historyRemote(q => q.skip === 0
    ? {
      commits: [commit(H('a'), { parents: [H('b')] })], total: 2,
      topology: [commit(H('a'), { parents: [H('b')] }), commit(H('b'))],
    }
    : { commits: [commit(H('c'))], total: 2, topology: [commit(H('b'), { parents: [H('d')] })] })
  const props = historyProps(remote, { filter: FILTERED })
  const h = mount(() => useHistory(props.remote, props.sid, props.filter, props.queryKey, () => {}))
  await h.settle()
  expect(new Map(h.value.topology!.map(n => [n.hash, n.parents])).get(H('b')), 'page 0 saw a boundary').toEqual([])
  h.value.loadMore()
  await h.settle()
  const byHash = new Map(h.value.topology!.map(n => [n.hash, n.parents]))
  expect(byHash.get(H('b')), 'the newer page completes the path').toEqual([H('d')])
  expect(h.value.topology!.filter(n => n.hash === H('b')).length, 'still a single node for the hash').toBe(1)
  h.unmount()
})

/** A `show` remote that answers every read with the same short body. */
function showRemote (counter: { n: number }): GitPanelRemote {
  return remoteWith(async (req) => {
    if (req.query.kind !== 'show') throw new Error(`this spec scripts show queries, not ${req.query.kind}`)
    counter.n += 1
    return { ok: true, value: { kind: 'show', ref: req.query.ref, commit: commit(req.query.ref), body: 'b', stats: [], insertions: 0, deletions: 0 } }
  })
}

it('useCommitDetail caches show per hash and re-selection hits the cache', async () => {
  const counter = { n: 0 }
  const remote = showRemote(counter)
  const h = mount(() => useCommitDetail(remote, 's', 'unified'))
  h.value.select(commit('a1'))
  await h.settle()
  expect(h.value.detail!.body).toBe('b')
  expect(counter.n).toBe(1)
  h.value.select(commit('a2')); await h.settle()
  h.value.select(commit('a1')); await h.settle()
  expect(counter.n, 're-selecting a1 does not refetch').toBe(2)
  h.unmount()
})

/** A `show` remote that holds every read open for the test to answer. */
function controlledShow (): { remote: GitPanelRemote; requests: PendingShow[]; reply: (request: PendingShow, body?: string) => void } {
  const requests: PendingShow[] = []
  const remote = remoteWith((request, signal) => new Promise<GitQueryResponse>((resolve, reject) => {
    if (request.query.kind !== 'show') throw new Error('this spec scripts show queries')
    requests.push({ query: request.query, ...(signal === undefined ? {} : { signal }), resolve, reject })
  }))
  const reply = (request: PendingShow, body = 'current'): void => request.resolve({ ok: true, value: {
    kind: 'show', ref: request.query.ref, commit: commit(request.query.ref),
    body, stats: [], insertions: 0, deletions: 0,
  } })
  return { remote, requests, reply }
}

it('useCommitDetail visible preview and selection share one show and one cache', async () => {
  const { remote, requests, reply } = controlledShow()
  const h = mount(() => useCommitDetail(remote, 's', 'unified'))
  onTestFinished(() => h.unmount())
  expect(requests.length, 'mount alone must not read any show').toBe(0)
  const preview = h.value.readPreview('same')
  h.value.select(commit('same'))
  expect(requests.length, 'selection joins the preview already in flight').toBe(1)
  expect(requests[0]!.query).toEqual({ kind: 'show', ref: 'same' })
  reply(requests[0]!, 'shared body')
  expect(await preview).toBe('shared body')
  await h.settle()
  expect(h.value.detail!.body).toBe('shared body')
  expect(await h.value.readPreview('same')).toBe('shared body')
  h.value.select(commit('same')); await h.settle()
  expect(requests.length, 'both consumers reuse the completed record').toBe(1)
})

for (const switchScope of ['remote', 'session']) {
  it(`useCommitDetail ${switchScope} switch rejects old same-hash answer, callback and cache`, async () => {
    const old = controlledShow(), fresh = controlledShow()
    const props = { remote: old.remote, sid: 'old' }
    const h = mount(() => useCommitDetail(props.remote, props.sid, 'unified'))
    onTestFinished(() => h.unmount())
    const staleRead = h.value.readPreview
    const oldAnswer = staleRead('same')
    h.value.select(commit('same'))
    if (switchScope === 'remote') props.remote = fresh.remote
    else props.sid = 'new'
    h.rerender()
    const active = switchScope === 'remote' ? fresh : old
    const currentAnswer = h.value.readPreview('same')
    h.value.select(commit('same'))
    const currentRequest = active.requests.at(-1)!
    expect(currentRequest, 'new scope never joins old pending show').not.toBe(old.requests[0]!)
    old.reply(old.requests[0]!, 'stale')
    expect(await oldAnswer).toBe(null)
    await h.settle()
    expect(h.value.detail, 'old selection completion cannot populate the new pane').toBe(null)
    expect(await staleRead('other'), 'old callback cannot start queries in the new scope').toBe(null)
    active.reply(currentRequest, 'fresh')
    expect(await currentAnswer).toBe('fresh')
    await h.settle()
    expect(h.value.detail!.body).toBe('fresh')
    const count = active.requests.length
    expect(await h.value.readPreview('same')).toBe('fresh')
    expect(active.requests.length, 'new-scope cache holds only the fresh reply').toBe(count)
  })
}

for (const gate of ['visible', 'menuOpen', 'previewEnabled', 'page'] as const) {
  it(`useCommitDetail ${gate} gates previews before show and rejects mid-request answers`, async () => {
    const listeners = new Set<() => void>()
    const originalDocument = globalThis.document
    const doc = {
      hidden: false,
      addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
    }
    // A visibility stand-in, installed through the same writable property the
    // platform exposes so the teardown assignment below can restore it.
    Object.defineProperty(globalThis, 'document', { value: doc, writable: true, configurable: true })
    const { remote, requests, reply } = controlledShow()
    const props = { visible: true, menuOpen: false, previewEnabled: true }
    const h = mount(() => useCommitDetail(remote, 's', 'unified', props.visible, props.menuOpen, props.previewEnabled))
    onTestFinished(() => { h.unmount(); globalThis.document = originalDocument })
    const close = () => {
      if (gate === 'page') { doc.hidden = true; for (const listener of [...listeners]) listener() }
      else { props[gate] = gate === 'menuOpen'; h.rerender() }
    }
    const open = () => {
      if (gate === 'page') { doc.hidden = false; for (const listener of [...listeners]) listener() }
      else { props[gate] = gate !== 'menuOpen'; h.rerender() }
    }
    close()
    expect(await h.value.readPreview('blocked')).toBe(null)
    expect(requests.length, 'closed gate starts no show').toBe(0)
    open()
    const pending = h.value.readPreview('in-flight')
    expect(requests.length).toBe(1)
    close(); open()
    reply(requests[0]!, 'finished while closed')
    expect(await pending, 'closing and reopening cannot revive the old visible-content consumer').toBe(null)
    expect(await h.value.readPreview('in-flight'), 'immutable show remains reusable in the same checkout').toBe('finished while closed')
    expect(requests.length).toBe(1)
  })
}

it('useCommitDetail empty body is distinct from failure, and failed show can retry', async () => {
  const { remote, requests, reply } = controlledShow()
  const h = mount(() => useCommitDetail(remote, 's', 'unified'))
  onTestFinished(() => h.unmount())
  const empty = h.value.readPreview('empty')
  reply(requests[0]!, '')
  expect(await empty, 'no message is not a failed read').toBe('')
  const failure = h.value.readPreview('failure')
  requests[1]!.reject(new Error('disconnected'))
  expect(await failure).toBe(null)
  const retry = h.value.readPreview('failure')
  expect(requests.length, 'failure is not a cached terminal record').toBe(3)
  reply(requests[2]!, 'recovered')
  expect(await retry).toBe('recovered')
})

it('useCommitDetail unmount invalidates an in-flight preview and retained callbacks', async () => {
  const { remote, requests, reply } = controlledShow()
  const h = mount(() => useCommitDetail(remote, 's', 'unified'))
  const retained = h.value.readPreview
  const pending = retained('pending')
  h.unmount()
  reply(requests[0]!, 'late')
  expect(await pending).toBe(null)
  expect(await retained('new')).toBe(null)
  expect(requests.length, 'unmounted callback cannot start another show').toBe(1)
})

it('useCommitDetail direct preview writes share the 50-entry cache with selection', async () => {
  const counter = { n: 0 }
  const h = mount(() => useCommitDetail(showRemote(counter), 's', 'unified'))
  onTestFinished(() => h.unmount())
  for (let i = 0; i < 55; i++) expect(await h.value.readPreview('p' + i)).toBe('b')
  expect(counter.n).toBe(55)
  h.value.select(commit('p54')); await h.settle()
  expect(counter.n, 'selection hits a preview-populated cache').toBe(55)
  expect(await h.value.readPreview('p0')).toBe('b')
  expect(counter.n, 'oldest preview record was evicted').toBe(56)
})

it('useCommitDetail evicts the oldest entries past the 50 cap', async () => {
  const counter = { n: 0 }
  const remote = showRemote(counter)
  const h = mount(() => useCommitDetail(remote, 's', 'unified'))
  for (let i = 0; i < 55; i++) { h.value.select(commit('c' + i)); await h.settle() }
  expect(counter.n).toBe(55)
  h.value.select(commit('c0')); await h.settle()
  expect(counter.n, 'evicted entry refetches').toBe(56)
  h.unmount()
})

it('useCommitDetail hover writes go through the same LRU cap (no unbounded growth)', async () => {
  const counter = { n: 0 }
  const remote = showRemote(counter)
  const h = mount(() => useCommitDetail(remote, 's', 'unified'))
  // 55 hovers each fetch once and populate the cache via the hover path. The
  // hover fetch is debounced (~260ms), so wait past it before settling.
  const past = () => new Promise(r => setTimeout(r, 300))
  for (let i = 0; i < 55; i++) {
    h.value.onHoverEnter(commit('h' + i), ROW)
    await past()
    await h.settle()
    h.value.onHoverLeave()
    await h.settle()
  }
  expect(counter.n).toBe(55)
  // The most recent hover (h54) stays cached → no refetch on select.
  h.value.select(commit('h54')); await h.settle()
  expect(counter.n, 'recent hover entry is cached').toBe(55)
  // The oldest hover (h0) must have been evicted by the cap → it refetches,
  // proving the hover path shares the bounded cache instead of growing it.
  h.value.select(commit('h0')); await h.settle()
  expect(counter.n, 'oldest hover entry was evicted past the cap').toBe(56)
  h.unmount()
})

it('useCommitDetail raises no hover card while a menu is open', async () => {
  const remote = showRemote({ n: 0 })
  const state = { menuOpen: false }
  const h = mount(() => useCommitDetail(remote, 's', 'unified', true, state.menuOpen))
  const past = () => new Promise(r => setTimeout(r, 300))
  h.value.onHoverEnter(commit(H('a')), ROW)
  await past(); await h.settle()
  expect(h.value.hover, 'the card is up before any menu opens').toBeTruthy()

  state.menuOpen = true
  h.rerender(); await h.settle()
  expect(h.value.hover, 'opening a menu drops the card already shown').toBe(null)

  h.value.onHoverEnter(commit(H('b')), ROW)
  await past(); await h.settle()
  expect(h.value.hover, 'a row hovered under an open menu raises nothing').toBe(null)

  state.menuOpen = false
  h.rerender(); await h.settle()
  h.value.onHoverEnter(commit(H('b')), ROW)
  await past(); await h.settle()
  expect(h.value.hover, 'the card returns once the menu closes').toBeTruthy()
  h.unmount()
})

it('useCommitDetail cancels a pending hover when the menu opens mid-debounce', async () => {
  const remote = showRemote({ n: 0 })
  const state = { menuOpen: false }
  const h = mount(() => useCommitDetail(remote, 's', 'unified', true, state.menuOpen))
  h.value.onHoverEnter(commit(H('c')), ROW)
  // Past the enter but well inside the 260ms debounce: the right-click that
  // opens the menu lands in this window.
  await new Promise(r => setTimeout(r, 100))
  state.menuOpen = true
  h.rerender(); await h.settle()
  await new Promise(r => setTimeout(r, 300))
  await h.settle()
  expect(h.value.hover, 'the timer must not raise a card behind the menu').toBe(null)
  h.unmount()
})

it('useBranchTree surfaces treeError when branches fail, and reload recovers', async () => {
  let ok = false
  const remote = remoteWith(async (req) => {
    if (req.query.kind === 'branches') {
      return ok
        ? { ok: true, value: { kind: 'branches', current: 'main', defaultBranch: null, local: [], remote: [] } }
        : { ok: false, error: { code: 'git-error' } }
    }
    if (req.query.kind === 'tags') return { ok: true, value: { kind: 'tags', tags: [] } }
    if (req.query.kind === 'authors') return { ok: true, value: { kind: 'authors', authors: [] } }
    throw new Error(`this spec scripts tree queries, not ${req.query.kind}`)
  })
  const h = mount(() => useBranchTree(remote, 's', [0]))
  await h.settle()
  expect(h.value.treeError).toBe(true)
  expect(h.value.tree).toBe(null)
  ok = true
  h.value.reload()
  await h.settle()
  expect(h.value.treeError).toBe(false)
  expect(h.value.tree?.current).toBe('main')
  h.unmount()
})

it('useCommitDetail keeps the host truncation flag through select and cache', async () => {
  const remote = remoteWith(async (req) => {
    if (req.query.kind !== 'show') throw new Error(`this spec scripts show queries, not ${req.query.kind}`)
    return { ok: true, value: { kind: 'show', ref: req.query.ref, commit: commit(req.query.ref), body: 'b', stats: [], insertions: 0, deletions: 0, truncated: true } }
  })
  const h = mount(() => useCommitDetail(remote, 's', 'unified'))
  h.value.select(commit('a1'))
  await h.settle()
  expect(h.value.detail!.truncated, 'the pane can say the numbers are partial').toBe(true)
  h.value.select(commit('a2')); await h.settle()
  h.value.select(commit('a1')); await h.settle()
  expect(h.value.detail!.truncated, 'the cached record keeps the flag too').toBe(true)
  h.unmount()
})

it('useCommitDetail bounds preview bursts and cancels queued card consumers', async () => {
  const { remote, requests, reply } = controlledShow()
  const h = mount(() => useCommitDetail(remote, 's', 'unified'))
  onTestFinished(() => h.unmount())
  const controllers = Array.from({ length: 80 }, () => new AbortController())
  const reads = controllers.map((controller, index) => h.value.readPreview('p' + index, controller.signal))
  expect(requests.length, 'only two preview-origin show requests start').toBe(2)
  for (const controller of controllers.slice(2)) controller.abort()
  reply(requests[0]!, 'a'); reply(requests[1]!, 'b')
  expect((await Promise.all(reads)).slice(0, 2)).toEqual(['a', 'b'])
  expect(requests.length, 'closed queued cards never reach the remote').toBe(2)
})

it('useCommitDetail reserves selection capacity and prioritizes its queued intent', async () => {
  const { remote, requests, reply } = controlledShow()
  const h = mount(() => useCommitDetail(remote, 's', 'unified'))
  onTestFinished(() => h.unmount())
  h.value.readPreview('p0'); h.value.readPreview('p1'); h.value.readPreview('queued')
  h.value.select(commit('s0'))
  expect(requests.length).toBe(3)
  expect(requests[2]!.query.ref).toBe('s0')
  h.value.select(commit('s1'))
  reply(requests[0]!, 'p0'); await h.settle()
  expect(requests[3]!.query.ref, 'selection precedes queued previews').toBe('s1')
  reply(requests[3]!, 'selected'); await h.settle()
  expect(h.value.detail!.body).toBe('selected')
})

it('useCommitDetail aborting preview does not cancel a shared selected show', async () => {
  const { remote, requests, reply } = controlledShow()
  const h = mount(() => useCommitDetail(remote, 's', 'unified'))
  onTestFinished(() => h.unmount())
  const controller = new AbortController()
  const preview = h.value.readPreview('same', controller.signal)
  h.value.select(commit('same'))
  controller.abort()
  expect(await preview).toBe(null)
  expect(requests.length).toBe(1)
  expect(requests[0]!.signal!.aborted, 'a remaining selected consumer owns the active read').toBe(false)
  reply(requests[0]!, 'selected'); await h.settle()
  expect(h.value.detail!.body).toBe('selected')
})

it('useCommitDetail A-B-A selection cannot publish a cancelled same-hash error', async () => {
  const { remote, requests, reply } = controlledShow()
  const h = mount(() => useCommitDetail(remote, 's', 'unified'))
  onTestFinished(() => h.unmount())
  h.value.select(commit('a')); h.value.select(commit('b')); h.value.select(commit('a'))
  await h.settle()
  expect(h.value.detailError, 'cancelled first A does not become the latest A error').toBe(false)
  expect(h.value.detail).toBe(null)
  expect(requests.length, 'latest A still joins its immutable active show').toBe(2)
  reply(requests[1]!, 'b'); await h.settle()
  expect(h.value.detail).toBe(null)
  reply(requests[0]!, 'current a'); await h.settle()
  expect(h.value.detail!.body).toBe('current a')
  expect(h.value.detailError).toBe(false)
  h.value.clearSelection(); h.value.select(commit('a')); await h.settle()
  expect(h.value.detail!.body, 'cache hits retain the latest intent identity').toBe('current a')
})

it('useCommitDetail closed preview gates discard queued demand before any drain', async () => {
  const { remote, requests, reply } = controlledShow()
  const props = { visible: true }
  const h = mount(() => useCommitDetail(remote, 's', 'unified', props.visible))
  onTestFinished(() => h.unmount())
  const reads = ['p0', 'p1', 'never-start'].map(hash => h.value.readPreview(hash))
  h.value.select(commit('selected'))
  props.visible = false; h.rerender()
  expect(await Promise.all(reads)).toEqual([null, null, null])
  reply(requests[0]!, 'old preview'); reply(requests[1]!, 'old preview'); reply(requests[2]!, 'selected')
  await h.settle()
  expect(requests.length, 'a completed active read cannot drain hidden preview work').toBe(3)
  expect(h.value.detail!.body, 'hiding preview consumers never cancels selection').toBe('selected')
})

it('useCommitDetail keeps a failed preview read separate from an empty message', async () => {
  let fail = true
  const remote = remoteWith(async (req) => {
    if (req.query.kind !== 'show') throw new Error(`this spec scripts show queries, not ${req.query.kind}`)
    return fail
      ? { ok: false, error: { code: 'timeout' } }
      : { ok: true, value: { kind: 'show', ref: req.query.ref, commit: commit(req.query.ref), body: '', stats: [], insertions: 0, deletions: 0 } }
  })
  const h = mount(() => useCommitDetail(remote, 's', 'unified'))
  const past = () => new Promise(r => setTimeout(r, 300))
  h.value.onHoverEnter(commit(H('f')), ROW)
  await past(); await h.settle()
  expect(h.value.hover, 'the card is up').toBeTruthy()
  expect(h.value.hoverBody, 'a failed read publishes no body').toBe(null)
  expect(h.value.hoverError, 'the failure is not rendered as an empty message').toBe(true)
  h.value.onHoverLeave(); await h.settle()
  expect(h.value.hoverError, 'dismissing the card clears the failure').toBe(false)
  // A successful read of a commit without a body is a different state: no error,
  // an empty body, and the card says so itself.
  fail = false
  h.value.onHoverEnter(commit(H('g')), ROW)
  await past(); await h.settle()
  expect(h.value.hoverBody, 'an empty body is published as an empty string').toBe('')
  expect(h.value.hoverError, 'an empty message is not a read failure').toBe(false)
  h.unmount()
})

it('useCommitDetail cancels the dwell when its row is gone before the card opens', async () => {
  const remote = showRemote({ n: 0 })
  const h = mount(() => useCommitDetail(remote, 's', 'unified'))
  const row = { isConnected: true }
  h.value.onHoverEnter(commit(H('d')), row as HTMLElement)
  // The virtual window slid the row out during the dwell: the timer must not
  // open a card anchored to a node that is no longer in the document.
  row.isConnected = false
  await new Promise(r => setTimeout(r, 300))
  await h.settle()
  expect(h.value.hover, 'a detached row raises no card').toBe(null)
  h.unmount()
})
