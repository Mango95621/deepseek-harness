import { expect, it, onTestFinished } from 'vitest'

import { mount } from './hook-harness.ts'
import { GitController, useControllerQueryGate, usePageVisibility, useBranchTree, useHistory, useChangesData, useImageDiff } from '../src/client/hookkit.ts'
import type { GitPanelRemote } from '../src/client/rpc.ts'
import type { GitDiffPayload } from '../src/client/types.ts'
import type { GitQuery, GitQueryResponse, GitQueryResult, GitSnapshot, GitSnapshotResult } from '../src/types.ts'

/** A complete snapshot; these cases read only the fields they set. */
function snapshotFixture (overrides: Partial<GitSnapshot> = {}): GitSnapshot {
  return {
    root: '/fixture', branch: 'main', head: 'aaaaaaa', unborn: false, dirty: false,
    staged: 0, modified: 0, untracked: 0, ahead: 0, behind: 0, hasUpstream: true,
    remote: null, lastCommit: null, changes: [],
    stats: {
      fileCount: 0, staged: 0, modified: 0, untracked: 0, insertions: 0, deletions: 0,
      lastChangeAt: null, headCommittedAt: null, partial: false,
    },
    truncated: false, refreshIntervalMs: 30_000, showInputPill: false, defaultDiffView: 'unified',
    graphStyle: 'compact', fontDelta: 0, suggestEnabled: false,
    checkedAt: 1, stateFingerprint: 'same',
    ...overrides,
  }
}

const initial = snapshotFixture({
  changes: [
    { path: 'a.txt', status: 'modified', staged: false, isDirectory: false },
    { path: 'img.png', status: 'modified', staged: false, isDirectory: false },
  ],
})
const F = { ref: null, search: '', author: '', since: '' }

/** Only the endpoints a case exercises are wired; any other call is a bug. */
function remoteOf (overrides: Partial<GitPanelRemote>): GitPanelRemote {
  const unused = (): never => { throw new Error('unexpected remote call') }
  return Object.assign({
    snapshot: unused, run: unused, query: unused, suggest: unused, version: unused, openFile: unused, writeFile: unused,
  }, overrides)
}

function deferred<T> () {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((yes) => { resolve = yes })
  return { promise, resolve }
}

/** The published snapshot; the controller is refreshed before every read here. */
function publishedSnapshot (controller: GitController): GitSnapshot {
  const view = controller.getSnapshot()
  if (view.state !== 'ready') throw new Error(`the controller published no snapshot (${view.state})`)
  return view.snapshot
}

type ChangesData = ReturnType<typeof useChangesData>

/** The loaded diff; every call site settles one request before reading it. */
function loadedDiff (data: ChangesData): GitDiffPayload {
  if (data.diffData === null) throw new Error('no diff is loaded')
  return data.diffData
}

type ImageState = ReturnType<typeof useImageDiff>

/** The loaded image sides; every call site asserts `kind === 'ready'` first. */
function readyImage (state: ImageState): Extract<ImageState, { kind: 'ready' }> {
  if (state.kind !== 'ready') throw new Error(`the image stage is ${state.kind}, not ready`)
  return state
}

function documentFixture () {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const listeners = new Set<() => void>()
  const document = { hidden: false,
    addEventListener: (_: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => listeners.delete(fn) }
  Object.defineProperty(globalThis, 'document', { configurable: true, value: document })
  onTestFinished(() => {
    if (descriptor) Object.defineProperty(globalThis, 'document', descriptor)
    else Reflect.deleteProperty(globalThis, 'document')
  })
  return (hidden: boolean) => { document.hidden = hidden; for (const fn of [...listeners]) fn() }
}

function queryResult (q: GitQuery): GitQueryResponse {
  const value = q.kind === 'branches' ? { kind: q.kind, current: 'main', defaultBranch: null, local: [], remote: [] }
    : q.kind === 'tags' ? { kind: q.kind, tags: [] }
      : q.kind === 'authors' ? { kind: q.kind, authors: [] }
        : q.kind === 'history' ? { kind: q.kind, commits: [], total: 0 }
          : q.kind === 'stash-list' ? { kind: q.kind, entries: [] }
            : q.kind === 'image-diff' ? { kind: q.kind, path: q.path, mime: null }
              : diffReply(q)
  return { ok: true, value }
}

/** The diff reply the remaining kinds get; the hooks mounted here issue no
 * other one. */
function diffReply (q: GitQuery): Extract<GitQueryResult, { kind: 'diff' }> {
  if (q.kind !== 'diff') throw new Error(`the scripted reply has no ${q.kind} case`)
  return { kind: 'diff', path: q.path, text: q.path, newLines: 1 }
}

for (const activeTab of ['overview', 'changes']) {
  it(`page restore waits for the current snapshot before one ${activeTab} catch-up batch`, async () => {
    const hide = documentFixture()
    const gate = deferred<GitSnapshotResult>()
    const calls: string[] = []
    let snapshots = 0
    const remote = remoteOf({
      snapshot: async () => { calls.push('snapshot'); return ++snapshots === 1 ? { ok: true, value: initial } : gate.promise },
      query: async ({ query }) => { calls.push(query.kind); return queryResult(query) },
    })
    const controller = new GitController(remote, 's')
    const h = mount(() => {
      const pageVisible = usePageVisibility()
      const view = controller.getSnapshot()
      const snapshot = view.state === 'ready' ? view.snapshot : initial
      const { queryVisible: visible, queryKey } = useControllerQueryGate(controller, pageVisible, snapshot.root)
      useBranchTree(remote, 's', queryKey, visible && activeTab === 'overview')
      useHistory(remote, 's', F, queryKey, () => {}, { visible: visible && activeTab === 'overview' })
      return useChangesData(remote, 's', snapshot, visible && activeTab === 'changes', () => expect.fail('stash failed'), queryKey)
    })
    onTestFinished(() => { h.unmount(); controller.dispose() })
    controller.ensure(); await h.settle()
    const beforeRestore = controller.getSnapshot()
    let businessNotifications = 0
    controller.subscribe(() => businessNotifications++)
    if (activeTab === 'changes') { h.value.showDiff('a.txt', 'worktree'); await h.settle() }
    hide(true); h.rerender()
    calls.length = 0
    hide(false); h.rerender(); await h.settle()
    expect(calls, 'old snapshot must not trigger an early child batch').toEqual(['snapshot'])
    gate.resolve({ ok: true, value: { ...initial, checkedAt: 2 } })
    await h.settle()
    expect(controller.getSnapshot(), 'same fingerprint restore retains the business view').toBe(beforeRestore)
    expect(businessNotifications, 'query gate wakes independently of Panel business listeners').toBe(0)
    expect(calls.slice(1).sort()).toEqual(activeTab === 'overview'
      ? ['authors', 'branches', 'history', 'tags'] : ['diff', 'stash-list'])
    h.rerender(); await h.settle()
    expect(calls.length).toBe(activeTab === 'overview' ? 5 : 3)
  })
}

for (const tab of ['overview', 'changes']) {
  it(`same-fingerprint ticks refresh visible ${tab} without business notifications and defer hidden subscription`, async () => {
    const calls: string[] = []
    let samples = 0
    const stash = (index: number) => ({ index, sha: `sha${index}`, message: `WIP ${index}`, branch: 'main', relTime: 'now' })
    const remote = remoteOf({
      snapshot: async () => { samples++; return { ok: true, value: { ...initial } } },
      query: async ({ query }) => {
        calls.push(query.kind)
        if (query.kind === 'diff') return { ok: true, value: { kind: 'diff', path: query.path, text: `sample-${samples}`, newLines: 1 } }
        if (query.kind === 'stash-list') return { ok: true, value: { kind: 'stash-list', entries: samples === 1 ? [stash(0), stash(1)] : [stash(0)] } }
        return queryResult(query)
      },
    })
    const controller = new GitController(remote, 's')
    await controller.refresh()
    const view = controller.getSnapshot()
    let businessNotifications = 0, subscriptions = 0, active = true
    controller.subscribe(() => businessNotifications++)
    const subscribe = controller.subscribeQueries.bind(controller)
    controller.subscribeQueries = (listener) => {
      subscriptions++
      const unsubscribe = subscribe(listener)
      return () => { subscriptions--; unsubscribe() }
    }
    const h = mount(() => {
      const snapshot = publishedSnapshot(controller)
      const { signal, queryVisible: visible, queryKey } = useControllerQueryGate(controller, active, snapshot.root)
      useBranchTree(remote, 's', queryKey, visible && tab === 'overview')
      useHistory(remote, 's', F, queryKey, () => {}, { visible: visible && tab === 'overview' })
      const data = useChangesData(remote, 's', snapshot, visible && tab === 'changes', () => expect.fail('stash failed'), queryKey)
      return { data, signal }
    })
    onTestFinished(() => { h.unmount(); controller.dispose() })
    await h.settle()
    if (tab === 'changes') { h.value.data.showDiff('a.txt', 'worktree'); await h.settle() }
    const batch = tab === 'overview' ? ['authors', 'branches', 'history', 'tags'] : ['diff', 'stash-list']
    calls.length = 0
    await controller.refresh(); await h.settle()
    expect(controller.getSnapshot()).toBe(view)
    expect(businessNotifications).toBe(0)
    expect(calls.sort()).toEqual(batch)
    expect(h.value.signal.tick, 'same checkedAt still advances an independent tick').toBe(2)
    if (tab === 'changes') {
      expect(h.value.data.stashes.length, 'non-tip deletion is visible without business snapshot changes').toBe(1)
      expect(loadedDiff(h.value.data).text).toBe('sample-2')
    }
    calls.length = 0
    controller.accept({ ...initial }); await h.settle()
    expect(calls.sort(), 'accept atomically advances one query key and triggers one batch').toEqual(batch)
    expect(h.value.signal.tick).toBe(3)
    expect(businessNotifications, 'accept deliberately publishes its action snapshot').toBe(1)
    const acceptedView = controller.getSnapshot()
    calls.length = 0
    controller.resync(); await h.settle()
    expect(controller.getSnapshot(), 'same-business resync retains the accepted view').toBe(acceptedView)
    expect(businessNotifications).toBe(1)
    expect(h.value.signal.tick).toBe(4)
    expect(calls.sort(), 'resync refreshes one batch even when fingerprint and sampling time stay the same').toEqual(batch)
    active = false; h.rerender()
    expect(subscriptions).toBe(0)
    calls.length = 0
    await controller.refresh(); await controller.refresh(); await h.settle()
    expect(calls.length).toBe(0)
    active = true; h.rerender(); await h.settle()
    expect(calls.sort(), 'activation catches up to the newest key exactly once').toEqual(batch)
    expect(subscriptions).toBe(1)
    active = false; h.rerender()
    expect(subscriptions).toBe(0)
  })
}

for (const tab of ['overview', 'changes']) {
  it(`${tab} uses the shared root gate while old parent props trail a new controller snapshot`, async () => {
    const calls: string[] = []
    const remote = remoteOf({
      snapshot: async () => ({ ok: true, value: initial }),
      query: async ({ query }) => {
        calls.push(query.kind)
        return queryResult(query)
      },
    })
    const controller = new GitController(remote, 's')
    await controller.refresh()
    let snapshot = initial
    const h = mount(() => {
      const { queryVisible, queryKey } = useControllerQueryGate(controller, true, snapshot.root)
      useBranchTree(remote, 's', queryKey, queryVisible && tab === 'overview')
      useHistory(remote, 's', F, queryKey, () => {}, { visible: queryVisible && tab === 'overview' })
      return { queryVisible, data: useChangesData(remote, 's', snapshot, queryVisible && tab === 'changes',
        () => expect.fail('stash failed'), queryKey) }
    })
    onTestFinished(() => { h.unmount(); controller.dispose() })
    await h.settle()
    if (tab === 'changes') { h.value.data.showDiff('a.txt', 'worktree'); await h.settle() }
    calls.length = 0
    const next = { ...initial, root: '/other', stateFingerprint: 'other' }
    controller.accept(next)
    await h.settle()
    expect(controller.getQuerySignal().ready).toBe(true)
    expect(h.value.queryVisible, 'a ready store from a different root cannot query against old props').toBe(false)
    expect(calls).toEqual([])
    snapshot = next; h.rerender(); await h.settle()
    expect(h.value.queryVisible).toBe(true)
    expect(calls.sort()).toEqual(tab === 'overview' ? ['authors', 'branches', 'history', 'tags'] : ['diff', 'stash-list'])
    h.rerender(); await h.settle()
    expect(calls.length).toBe(tab === 'overview' ? 4 : 2)
  })
}

it('an old in-flight response after hide/show cannot release the catch-up gate', async () => {
  const hide = documentFixture()
  const old = deferred<GitSnapshotResult>(), fresh = deferred<GitSnapshotResult>()
  let requests = 0
  const controller = new GitController(remoteOf({ snapshot: () => ++requests === 1 ? old.promise : fresh.promise }), 's')
  onTestFinished(() => controller.dispose())
  controller.ensure()
  hide(true); hide(false)
  old.resolve({ ok: true, value: initial })
  for (let i = 0; i < 20; i++) await Promise.resolve()
  expect(requests).toBe(2)
  expect(controller.getQuerySignal().ready).toBe(false)
  fresh.resolve({ ok: true, value: { ...initial, checkedAt: 2 } })
  for (let i = 0; i < 20; i++) await Promise.resolve()
  expect(controller.getQuerySignal().ready).toBe(true)
})

it('a pending binary diff completed hidden cannot start its image-diff stage', async () => {
  const gate = deferred<GitQueryResponse>()
  const calls: string[] = []
  const remote = remoteOf({ query: async ({ query: q }) => {
    calls.push(q.kind)
    return q.kind === 'diff' ? gate.promise : queryResult(q)
  } })
  let visible = true
  const h = mount(() => {
    const data = useChangesData(remote, 's', initial, visible, () => expect.fail('stash failed'), [1])
    const ready = data.diffData !== null && data.diffPath !== null
    const diffPath = ready ? data.diffPath : null
    const image = useImageDiff(ready ? remote : undefined, ready ? 's' : undefined,
      diffPath === null ? undefined : diffPath.path, diffPath === null ? undefined : diffPath.base, undefined, undefined, visible)
    return { ...data, image }
  })
  h.value.showDiff('img.png', 'worktree'); h.rerender()
  visible = false; h.rerender()
  gate.resolve({ ok: true, value: { kind: 'diff', path: 'img.png', text: 'Binary files a/img.png and b/img.png differ\n', newLines: 0 } })
  await h.settle()
  expect(loadedDiff(h.value).text.startsWith('Binary')).toBe(true)
  expect(calls.filter(k => k === 'image-diff').length).toBe(0)
  visible = true; h.rerender(); await h.settle()
  expect(calls.filter(k => k === 'image-diff').length).toBe(1)
  h.unmount()
})

it('image results retain the current image on hide/restore and reject stale paths', async () => {
  const old = deferred<GitQueryResponse>()
  let path = 'old.png', visible = true
  const remote = remoteOf({ query: async ({ query: q }) => 'path' in q && q.path === 'old.png' ? old.promise : queryResult(q) })
  const h = mount(() => useImageDiff(remote, 's', path, 'worktree', undefined, undefined, visible))
  path = 'new.png'; h.rerender(); await h.settle()
  old.resolve(queryResult({ kind: 'image-diff', path: 'old.png', base: 'worktree' }))
  await h.settle()
  expect(h.value.kind).toBe('ready')
  expect(readyImage(h.value).res.path).toBe('new.png')
  visible = false; h.rerender()
  expect(readyImage(h.value).res.path).toBe('new.png')
  visible = true; h.rerender()
  expect(h.value.kind, 'activation must not blank an already-loaded image').toBe('ready')
  await h.settle()
  h.unmount()
})
