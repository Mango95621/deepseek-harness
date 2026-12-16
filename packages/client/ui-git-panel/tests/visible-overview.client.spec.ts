import { expect, it, onTestFinished } from 'vitest'

import { mount } from './hook-harness.ts'
import { useBranchTree, useHistory } from '../src/client/hookkit.ts'
import type { HistoryFilter } from '../src/client/overview-hooks.ts'
import type { GitPanelRemote } from '../src/client/rpc.ts'
import type { GitBranch, GitQuery, GitQueryRequest, GitQueryResponse, GraphCommit } from '../src/types.ts'

/** The filter every case starts from; a case spreads it to change one field. */
const F: HistoryFilter = { ref: null, search: '', author: '', since: '' }

/** One history row; these cases read its hash alone. */
function commitRow (hash: string): GraphCommit {
  return { hash, shortHash: hash.slice(0, 7), subject: hash, author: 'Tester', dateIso: '2026-01-01T00:00:00Z', parents: [], refs: [] }
}

function deferred<T> () {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((yes) => { resolve = yes })
  return { promise, resolve }
}

/** A remote whose `query` is the only reachable endpoint; the rest refuse. */
function remoteWith (query: GitPanelRemote['query']): GitPanelRemote {
  const unused = async (): Promise<never> => { throw new Error('this spec only reaches query') }
  return { snapshot: unused, run: unused, query, suggest: unused, version: unused, openFile: unused, writeFile: unused }
}

/** One history query, as the client sent it. */
type HistoryQuery = Extract<GitQuery, { kind: 'history' }>

/** A history query a case holds open: the request plus the resolver it releases. */
interface HeldQuery {
  readonly sessionId: string
  readonly query: HistoryQuery
  readonly resolve: (value: GitQueryResponse) => void
}

/** A remote answering history queries and holding each one open for the case. */
function heldRequests (requests: HeldQuery[]): GitPanelRemote {
  return historyRemote((q, request) => new Promise<GitQueryResponse>((resolve) => {
    requests.push({ sessionId: request.sessionId, query: q, resolve })
  }))
}

/** A remote whose `query` receives history queries alone, narrowed for the cases. */
function historyRemote (query: (q: HistoryQuery, request: GitQueryRequest) => Promise<GitQueryResponse>): GitPanelRemote {
  return remoteWith((request) => {
    if (request.query.kind !== 'history') throw new Error('this spec only scripts history queries')
    return query(request.query, request)
  })
}

/** The ref-list reply a query kind is answered with; `branch` names the current one. */
function refResult (kind: GitQuery['kind'], branch = 'main'): GitQueryResponse {
  if (kind === 'branches') return { ok: true, value: { kind, current: branch, defaultBranch: null, local: [], remote: [] } }
  if (kind === 'tags') return { ok: true, value: { kind, tags: [] } }
  return { ok: true, value: { kind: 'authors', authors: ['Tester'] } }
}

it('hidden overview coalesces ticks and resumes one current ref/history batch', async () => {
  const calls: GitQuery[] = []
  const remote = remoteWith(async ({ query: q }) => {
    calls.push(q)
    return q.kind === 'history' ? { ok: true, value: { kind: 'history', commits: [commitRow(q.ref ?? 'main')], total: 1 } } : refResult(q.kind)
  })
  const props = { visible: false, key: 0, filter: F }
  const h = mount(() => ({
    tree: useBranchTree(remote, 's', [props.key], props.visible),
    history: useHistory(remote, 's', props.filter, [props.key], () => {}, { visible: props.visible }),
  }))
  await h.settle()
  props.key = 1; h.rerender()
  props.key = 2; props.filter = { ...F, ref: 'feature' }; h.rerender()
  await h.settle()
  expect(calls.length).toBe(0)
  props.visible = true; h.rerender(); await h.settle()
  expect(calls.map(q => q.kind).sort()).toEqual(['authors', 'branches', 'history', 'tags'])
  expect(h.value.history.commits[0]!.hash).toBe('feature')
  h.unmount()
})

it('branch completion after hide cannot start authors; restore at the same key retries the batch', async () => {
  const gate = deferred<GitQueryResponse>()
  const calls: string[] = []
  const remote = remoteWith(async ({ query: q }) => {
    calls.push(q.kind)
    if (q.kind === 'branches' && calls.filter(k => k === 'branches').length === 1) return gate.promise
    return refResult(q.kind)
  })
  let visible = true
  const h = mount(() => useBranchTree(remote, 's', [1], visible))
  visible = false; h.rerender()
  gate.resolve(refResult('branches'))
  await h.settle()
  expect(calls).toEqual(['branches', 'tags'])
  visible = true; h.rerender(); await h.settle()
  expect(calls.filter(k => k === 'authors').length).toBe(1)
  expect(h.value.tree!.current).toBe('main')
  h.unmount()
})

it('hide/restore with an unchanged request in flight reuses that request', async () => {
  const gate = deferred<GitQueryResponse>()
  let branches = 0
  const remote = remoteWith(async ({ query: q }) => {
    if (q.kind === 'branches') { branches++; return gate.promise }
    return refResult(q.kind)
  })
  let visible = true
  const h = mount(() => useBranchTree(remote, 's', [1], visible))
  visible = false; h.rerender()
  visible = true; h.rerender()
  expect(branches).toBe(1)
  gate.resolve(refResult('branches'))
  await h.settle()
  expect(h.value.authors).toEqual(['Tester'])
  h.unmount()
})

it('stale tree response cannot overwrite a new session or refresh generation', async () => {
  const gate = deferred<GitQueryResponse>()
  let sid = 'old'
  const remote = remoteWith(async ({ sessionId, query: q }) => q.kind === 'branches' && sessionId === 'old' ? gate.promise : refResult(q.kind, sessionId))
  const h = mount(() => useBranchTree(remote, sid, [1], true))
  sid = 'new'; h.rerender(); await h.settle()
  gate.resolve(refResult('branches', 'old'))
  await h.settle()
  expect(h.value.tree!.current).toBe('new')
  h.unmount()
})

for (const failedKind of ['tags', 'authors']) {
  it(`${failedKind} failure leaves successful branches visible and recovers on the next tick`, async () => {
    let key = 1, fail = true
    const remote = remoteWith(async ({ query: q }) => q.kind === failedKind && fail
      ? { ok: false, error: { code: 'git-error' } } : refResult(q.kind))
    const h = mount(() => useBranchTree(remote, 's', [key], true))
    onTestFinished(() => h.unmount())
    await h.settle()
    expect(h.value.treeError).toBe(false)
    expect(h.value.tree!.current).toBe('main')
    expect(h.value.tree!.tags).toEqual([])
    expect(h.value.authors).toEqual(failedKind === 'authors' ? [] : ['Tester'])
    fail = false; key++; h.rerender(); await h.settle()
    expect(h.value.treeError).toBe(false)
    expect(h.value.authors).toEqual(['Tester'])
  })
}

it('secondary refresh failures preserve loaded tags without hiding fresh branches or stale author options', async () => {
  let key = 1, fail = false
  const tags: GitBranch[] = [{ name: 'v1', shortHash: null }]
  const remote = remoteWith(async ({ query: q }) => {
    if (fail && q.kind !== 'branches') return { ok: false, error: { code: 'git-error' } }
    return q.kind === 'tags' ? { ok: true, value: { kind: 'tags', tags } } : refResult(q.kind, `branch-${key}`)
  })
  const h = mount(() => useBranchTree(remote, 's', [key], true))
  onTestFinished(() => h.unmount())
  await h.settle()
  expect(h.value.tree!.tags).toEqual(tags)
  expect(h.value.authors).toEqual(['Tester'])
  fail = true; key++; h.rerender(); await h.settle()
  expect(h.value.treeError).toBe(false)
  expect(h.value.tree!.current).toBe('branch-2')
  expect(h.value.tree!.tags).toEqual(tags)
  expect(h.value.authors).toEqual([])
  fail = false; key++; h.rerender(); await h.settle()
  expect(h.value.treeError).toBe(false)
  expect(h.value.authors).toEqual(['Tester'])
})

for (const rejected of [false, true]) {
  it(`branches ${rejected ? 'rejection' : 'failure'} still shows the retry error and manual retry recovers`, async () => {
    let fail = true
    const remote = remoteWith(async ({ query: q }) => {
      if (q.kind === 'branches' && fail) {
        if (rejected) throw new Error('disconnected')
        return { ok: false, error: { code: 'git-error' } }
      }
      return refResult(q.kind)
    })
    const h = mount(() => useBranchTree(remote, 's', [1], true))
    onTestFinished(() => h.unmount())
    await h.settle()
    expect(h.value.treeError).toBe(true)
    expect(h.value.tree).toBe(null)
    fail = false; await h.value.reload(); await h.settle()
    expect(h.value.treeError).toBe(false)
    expect(h.value.tree!.current).toBe('main')
    expect(h.value.authors).toEqual(['Tester'])
  })
}

it('hidden history blocks pagination, then resumes current filter without poll selection resets', async () => {
  const calls: GitQuery[] = []
  const props = { visible: true, filter: F, key: 0 }
  let resets = 0
  const remote = historyRemote(async (q) => {
    calls.push(q)
    return { ok: true, value: { kind: 'history', commits: [commitRow(q.ref ?? 'main')], total: 5 } }
  })
  const h = mount(() => useHistory(remote, 's', props.filter, [props.key], () => { resets++ }, { visible: props.visible }))
  await h.settle()
  props.visible = false; h.rerender()
  h.value.loadMore()
  props.filter = { ...F, ref: 'new' }; props.key++; h.rerender()
  await h.settle()
  expect(calls.length).toBe(1)
  props.visible = true; h.rerender(); await h.settle()
  expect(calls.length).toBe(2)
  expect(h.value.commits[0]!.hash).toBe('new')
  expect(resets).toBe(1)
  props.key++; h.rerender(); await h.settle()
  expect(resets).toBe(1)
  h.unmount()
})

it('hidden path changes coalesce into one page zero and reject the old response capability', async () => {
  const requests: HeldQuery[] = []
  const remote = heldRequests(requests)
  const props = { visible: true, filter: { ...F, pathSearch: 'old' }, key: 0 }
  const h = mount(() => useHistory(remote, 's', props.filter, [props.key], () => {}, { visible: props.visible }))
  onTestFinished(() => h.unmount())
  props.visible = false; h.rerender()
  props.filter = { ...F, pathSearch: 'middle' }; props.key++; h.rerender()
  props.filter = { ...F, pathSearch: 'current' }; props.key++; h.rerender()
  requests[0]!.resolve({ ok: true, value: { kind: 'history', commits: [commitRow('unfiltered')], total: 5 } })
  await h.settle()
  expect(requests.length).toBe(1)
  expect(h.value.pathSearchSupport, 'hidden stale response cannot establish capability').toBe('unknown')
  expect(h.value.pathSearchUnsupported).toBe(false)
  expect(h.value.commits).toEqual([])
  h.value.loadMore(); await h.settle()
  expect(requests.length).toBe(1)
  props.visible = true; h.rerender()
  expect(requests.length).toBe(2)
  expect(requests[1]!.query.pathSearch).toBe('current')
  expect(requests[1]!.query.skip).toBe(0)
  requests[1]!.resolve({ ok: true, value: { kind: 'history', commits: [commitRow('current')], total: 5, pathSearchSupported: true } })
  await h.settle()
  expect(h.value.pathSearchSupport).toBe('supported')
  expect(h.value.appliedFilter).toBe(props.filter)
  props.visible = false; h.rerender()
  h.value.loadMore(); await h.settle()
  expect(requests.length, 'hidden path results cannot start pagination').toBe(2)
  props.visible = true; h.rerender()
  expect(requests.length, 'restore starts one replacement rather than an append').toBe(3)
  expect(requests[2]!.query.skip).toBe(0)
})

it('hidden remote and session changes reset capability immediately and query on activation', async () => {
  const requests: HeldQuery[] = []
  const makeRemote = (): GitPanelRemote => heldRequests(requests)
  const props = { remote: makeRemote(), sid: 'old', visible: true, key: 0 }
  const h = mount(() => useHistory(props.remote, props.sid, F, [props.key], () => {}, { visible: props.visible }))
  onTestFinished(() => h.unmount())
  requests[0]!.resolve({ ok: true, value: { kind: 'history', commits: [commitRow('old')], total: 5, pathSearchSupported: true } })
  await h.settle()
  expect(h.value.pathSearchSupport).toBe('supported')
  props.key++; h.rerender()
  props.visible = false; h.rerender()
  props.remote = makeRemote(); h.rerender()
  expect(h.value.pathSearchSupport).toBe('unknown')
  requests[1]!.resolve({ ok: true, value: { kind: 'history', commits: [commitRow('stale')], total: 1 } })
  await h.settle()
  expect(h.value.pathSearchSupport).toBe('unknown')
  expect(h.value.commits[0]!.hash).toBe('old')
  props.visible = true; h.rerender()
  expect(requests.length, 'new remote has a new key even when hidden during replacement').toBe(3)
  requests[2]!.resolve({ ok: true, value: { kind: 'history', commits: [], total: 0 } })
  await h.settle()
  expect(h.value.pathSearchSupport).toBe('unsupported')
  props.visible = false; h.rerender()
  props.sid = 'new'; h.rerender()
  expect(h.value.pathSearchSupport, 'session change starts a distinct capability scope').toBe('unknown')
  props.visible = true; h.rerender()
  expect(requests.length).toBe(4)
  expect(requests[3]!.sessionId).toBe('new')
  requests[3]!.resolve({ ok: false, error: { code: 'git-error' } })
  await h.settle()
  expect(h.value.pathSearchSupport, 'failed activation does not mark the new session unsupported').toBe('unknown')
})

it('path replacement failure preserves supported capability and blocks retained-list paging', async () => {
  const calls: GitQuery[] = []
  const props = { filter: { ...F, pathSearch: 'old' }, key: 0 }
  const remote = historyRemote(async (query) => {
    calls.push(query)
    return query.pathSearch === 'old'
      ? { ok: true, value: { kind: 'history', commits: [commitRow('old')], total: 5, pathSearchSupported: true } }
      : { ok: false, error: { code: 'git-error' } }
  })
  const h = mount(() => useHistory(remote, 's', props.filter, [props.key], () => {}))
  onTestFinished(() => h.unmount())
  await h.settle()
  props.filter = { ...F, pathSearch: 'new' }; h.rerender(); await h.settle()
  expect(h.value.pathSearchSupport).toBe('supported')
  expect(h.value.pathSearchUnsupported, 'query failure does not imply unsupported path search').toBe(false)
  expect(h.value.pageError).toBe('refresh')
  expect(h.value.commits[0]!.hash).toBe('old')
  expect(h.value.appliedFilter.pathSearch).toBe('old')
  h.value.loadMore(); await h.settle()
  expect(calls.length).toBe(2)
})

it('old pagination cannot clear the loading guard of a new first-page request', async () => {
  const oldMore = deferred<GitQueryResponse>(), newPage = deferred<GitQueryResponse>()
  let filter: HistoryFilter = F
  const remote = historyRemote(async q => q.ref === 'new' ? newPage.promise : q.skip > 0 ? oldMore.promise
    : { ok: true, value: { kind: 'history', commits: [commitRow('old')], total: 10 } })
  const h = mount(() => useHistory(remote, 's', filter, [1], () => {}))
  await h.settle()
  h.value.loadMore()
  filter = { ...F, ref: 'new' }; h.rerender()
  oldMore.resolve({ ok: true, value: { kind: 'history', commits: [commitRow('stale')], total: 10 } })
  await h.settle()
  expect(h.value.showLoading).toBe(true)
  newPage.resolve({ ok: true, value: { kind: 'history', commits: [commitRow('new')], total: 1 } })
  await h.settle()
  expect(h.value.commits.map(c => c.hash)).toEqual(['new'])
  expect(h.value.showLoading).toBe(false)
  h.unmount()
})
