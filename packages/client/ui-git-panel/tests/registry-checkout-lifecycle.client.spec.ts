import { expect, it, onTestFinished, vi } from 'vitest'

import { mount, type HookDriver } from './hook-harness.ts'
import { bindContext, controllerFor, disposeAll, resyncAll, useCheckouts, useGitView, selectedRepo, selectRepo } from '../src/client/hookkit.ts'
import type { ClientCtx } from '../src/client/rpc.ts'
import type { GitErrorCode, GitQueryRequest, GitRepoEntry, GitSnapshotRequest } from '../src/client/types.ts'

const drain = async () => { for (let i = 0; i < 40; i++) await Promise.resolve() }
const IDLE_MS = 60_000
let nextId = 0
const rootFor = (sessionId: string): string => `/repo/${sessionId}`
const selector = (name: string): string => `.agents/worktrees/${name}`
function rowsFor (sessionId: string, names: readonly string[] = ['a', 'b']): GitRepoEntry[] {
  const root = rootFor(sessionId)
  return [
    { path: '', root, name: sessionId, kind: 'workspace', role: 'main' },
    ...names.map((name): GitRepoEntry => ({ path: selector(name), root: `${root}/${selector(name)}`, name, kind: 'nested', role: 'linked' })),
    { path: 'site', root: `${root}/site`, name: 'site', kind: 'nested', role: 'repo' },
  ]
}
/** The transport envelope: what the Remote endpoint answers with. */
const transport = <T>(value: T): { ok: true; value: T } => ({ ok: true, value })

/** The request either panel endpoint carries; the endpoint name picks the shape. */
type PanelRequest = GitSnapshotRequest | GitQueryRequest

/** One Remote call's payload: `args` is keyed by the method's parameter names. */
interface PanelCallPayload {
  readonly args: { readonly request: PanelRequest }
}

/** One panel read waiting for the case to answer it. */
interface PendingQuery {
  readonly request: GitQueryRequest
  readonly signal: AbortSignal | undefined
  resolve(value: unknown): void
}

function setup ({ snapshotError }: { snapshotError?: GitErrorCode } = {}) {
  disposeAll()
  vi.useFakeTimers({ toFake: ['setTimeout'] })
  const prefix = `registry-checkouts-${++nextId}`
  let clock = 0
  const snapshots: Array<{ request: PanelRequest; signal: AbortSignal | undefined }> = []
  const queries: PendingQuery[] = []
  const mounts: Array<HookDriver<unknown>> = []
  const ctx: ClientCtx = {
    get: () => ({ rpc: {
      call: async (_channel: string, endpoint: string, { args: { request } }: PanelCallPayload, signal?: AbortSignal) => {
        if (endpoint === 'dbGitPanel/snapshot') {
          snapshots.push({ request, signal })
          if (snapshotError !== undefined) return transport({ ok: false, error: { code: snapshotError, cwd: rootFor(request.sessionId) } })
          return transport({ ok: true, value: {
            root: request.repo ? `${rootFor(request.sessionId)}/${request.repo}` : rootFor(request.sessionId),
            checkedAt: ++clock, stateFingerprint: 'stable', refreshIntervalMs: 300_000,
            changes: [], detectCheckouts: true, repoLimit: 50, followSessionCheckout: true,
          } })
        }
        expect(endpoint).toBe('dbGitPanel/query')
        if (!('query' in request)) throw new Error('the query endpoint carries a query')
        expect(request.query.kind).toBe('repo-list')
        expect(request.repo, 'the shared list belongs to the session, not the selected checkout').toBe(undefined)
        const settler: { resolve?: (value: unknown) => void } = {}
        const pending = new Promise((resolve) => { settler.resolve = resolve })
        queries.push({ request, signal, resolve: (value) => { settler.resolve?.(value) } })
        return pending
      },
    } }),
    effect () {}, on () {}, inject () {},
    slots: { inject () {}, register () {} },
    locale: { register () {}, bind: () => (s: string) => s },
  }
  bindContext(ctx)
  onTestFinished(() => {
    for (const h of mounts) h.unmount()
    disposeAll()
    vi.useRealTimers()
  })
  return {
    snapshots, queries,
    sid: (name: string) => `${prefix}-${name}`,
    mount<T> (hook: () => T): HookDriver<T> { const h = mount(hook, { autoRender: true }); mounts.push(h); return h },
    async answer (index: number, names: readonly string[] = ['a', 'b'], repos?: readonly GitRepoEntry[]) {
      const q = queries[index]!
      q.resolve(transport({ ok: true, value: { kind: 'repo-list', cwd: rootFor(q.request.sessionId), repos: repos ?? rowsFor(q.request.sessionId, names), worktrees: 'ok' } }))
      await drain()
    },
    async advance (ms: number) { vi.advanceTimersByTime(ms); await drain() },
  }
}

function surface (sessionId: string, active: boolean, directory: string | null, discover: boolean) {
  const view = useGitView(sessionId)
  const checkouts = useCheckouts(sessionId, active, directory, discover)
  return { view, ...checkouts }
}

it('real registry hooks share one discovery and do not rescan on projection rerenders', async () => {
  const f = setup(), sid = f.sid('shared')
  let directory = `${rootFor(sid)}/${selector('a')}`
  const pill = f.mount(() => surface(sid, true, directory, false))
  const panel = f.mount(() => surface(sid, true, directory, true))
  const sidebar = f.mount(() => surface(sid, true, directory, true))
  await drain()
  expect(f.snapshots.length, 'all views share the initial GitController sample').toBe(1)
  expect(f.queries.length, 'all checkout hooks join the same initial list read').toBe(1)
  await f.answer(0)
  expect(pill.value.list).toBe(panel.value.list)
  expect(panel.value.list).toBe(sidebar.value.list)
  expect(pill.value.ready).toBe(true)
  expect(selectedRepo(sid)).toBe(selector('a'))
  expect(controllerFor(sid).getRepo()).toBe(selector('a'))
  directory = `${rootFor(sid)}/${selector('b')}`
  pill.rerender(); panel.rerender(); sidebar.rerender()
  await drain()
  expect(selectedRepo(sid)).toBe(selector('b'))
  expect(controllerFor(sid).getRepo()).toBe(selector('b'))
  for (let i = 0; i < 4; i++) { pill.rerender(); panel.rerender(); sidebar.rerender() }
  await controllerFor(sid).refresh()
  await drain()
  expect(f.queries.length, 'the observer is retained across directory and snapshot changes').toBe(1)
  directory = rootFor(sid)
  pill.rerender(); panel.rerender(); sidebar.rerender()
  await drain()
  expect(controllerFor(sid).getRepo()).toBe('')
  expect(f.queries.length).toBe(1)
})

it('a hidden retained copy cannot overwrite the visible hook projection', async () => {
  const f = setup(), sid = f.sid('hidden')
  let hiddenDirectory = `${rootFor(sid)}/${selector('b')}`
  const pill = f.mount(() => surface(sid, true, `${rootFor(sid)}/${selector('a')}`, false))
  const hidden = f.mount(() => surface(sid, false, hiddenDirectory, true))
  await drain()
  await f.answer(0)
  hiddenDirectory = rootFor(sid); hidden.rerender()
  await drain()
  expect(selectedRepo(sid)).toBe(selector('a'))
  expect(pill.value.list, 'the hidden copy still subscribes to the shared result').toBe(hidden.value.list)
  expect(f.queries.length).toBe(1)
})

it('resync invalidates the live checkout owner and old session replies cannot reach the replacement', async () => {
  const f = setup(), old = f.sid('old'), next = f.sid('next')
  let sid = old
  const h = f.mount(() => surface(sid, true, `${rootFor(sid)}/${selector('a')}`, false))
  await drain()
  expect(f.queries.length).toBe(1)
  const oldRefetch = h.value.refetch
  sid = next; h.rerender(); await drain()
  expect(f.queries.length).toBe(2)
  expect(f.queries[0]!.signal?.aborted, 'releasing the old observer cancels its scan').toBe(true)
  resyncAll(); await drain()
  expect(f.queries.length, 'only the currently observed session performs the replacement discovery').toBe(3)
  expect(f.queries[2]!.request.sessionId).toBe(next)
  expect(f.queries[1]!.signal?.aborted, 'resync supersedes the pending live read').toBe(true)
  expect(h.value.ready).toBe(false)
  await f.answer(0)
  await f.answer(1)
  expect(h.value.list, 'neither released nor superseded results publish').toBe(null)
  expect(selectedRepo(old)).toBe('')
  expect(selectedRepo(next)).toBe('')
  await f.answer(2)
  expect(h.value.ready).toBe(true)
  expect(h.value.list?.cwd).toBe(rootFor(next))
  expect(selectedRepo(next)).toBe(selector('a'))
  oldRefetch(); await drain()
  expect(f.queries.length, 'a saved old-session refetch callback cannot invalidate the current owner').toBe(3)
})

it('a registry resync keeps old rows visible but non-authoritative until the new list succeeds', async () => {
  const f = setup(), sid = f.sid('resync')
  const h = f.mount(() => surface(sid, true, `${rootFor(sid)}/${selector('a')}`, false))
  await drain(); await f.answer(0)
  const oldList = h.value.list
  resyncAll(); await drain()
  expect(f.queries.length).toBe(2)
  expect(h.value.list).toBe(oldList)
  expect(h.value.ready).toBe(false)
  selectRepo(sid, 'site')
  f.queries[1]!.resolve(transport({ ok: false, error: { code: 'transport' } }))
  await drain()
  expect(h.value.list).toBe(oldList)
  expect(h.value.ready).toBe(false)
  expect(selectedRepo(sid), 'a failed reconnect read cannot repair or overwrite a new manual pick').toBe('site')
  h.value.refetch(); await drain()
  await f.answer(2)
  expect(h.value.ready).toBe(true)
  expect(selectedRepo(sid)).toBe('site')
  expect(controllerFor(sid).getRepo()).toBe('site')
})

it('non-Git and unavailable-Git panels can rediscover external rows after resync without a ready snapshot', async () => {
  for (const code of ['not-a-git-repo', 'git-unavailable'] as const) {
    await (async () => {
      const f = setup( { snapshotError: code }), sid = f.sid('non-git')
      const external: GitRepoEntry = { path: '../external', root: `/external/${sid}`, name: 'external', kind: 'external', role: 'repo' }
      const h = f.mount(() => surface(sid, true, external.root, true))
      await drain()
      expect(h.value.view.state).toBe('error')
      const failedView = h.value.view
      if (failedView.state !== 'error') throw new Error('a failed snapshot publishes an error view')
      expect(failedView.error.code).toBe(code)
      expect(controllerFor(sid).getQuerySignal().ready).toBe(false)
      expect(f.queries.length, 'panel discovery does not require a successful Git snapshot').toBe(1)
      await f.answer(0, [], [external])
      expect(h.value.ready).toBe(true)
      expect(h.value.list?.repos).toEqual([external])
      const oldList = h.value.list
      resyncAll(); await drain()
      expect(f.queries.length, 'resync still invalidates and reloads a visible non-Git panel').toBe(2)
      expect(h.value.list, 'old external rows stay visible during rediscovery').toBe(oldList)
      expect(h.value.ready).toBe(false)
      await f.answer(1, [], [external])
      expect(h.value.ready).toBe(true)
      expect(h.value.list?.repos).toEqual([external])
      h.value.refetch(); await drain()
      expect(f.queries.length, 'an explicit selector refetch cannot become a permanent no-op').toBe(3)
      const added = { ...external, path: '../external-added', root: `${external.root}-added`, name: 'external-added' }
      await f.answer(2, [], [external, added])
      expect(h.value.ready).toBe(true)
      expect(h.value.list?.repos).toEqual([external, added])
      expect(h.value.view.state).toBe('error')
      const stillFailed = h.value.view
      if (stillFailed.state !== 'error') throw new Error('discovery does not forge a ready Git snapshot')
      expect(stillFailed.error.code, 'discovery does not forge a ready Git snapshot').toBe(code)
      expect(controllerFor(sid).getQuerySignal().ready).toBe(false)
      expect(selectedRepo(sid), 'foreign rows are never automatically followed').toBe('')
      expect(controllerFor(sid).getRepo()).toBe('')
    })
  }
})

it('last checkout hook release disposes the idle owner and a late reply cannot affect its replacement', async () => {
  const f = setup(), sid = f.sid('idle')
  const h = f.mount(() => surface(sid, true, `${rootFor(sid)}/${selector('a')}`, false))
  await drain()
  const old = controllerFor(sid)
  h.unmount()
  expect(f.queries[0]!.signal?.aborted).toBe(true)
  await f.advance(IDLE_MS - 1)
  expect(controllerFor(sid)).toBe(old)
  await f.advance(1)
  const replacement = controllerFor(sid)
  expect(replacement).not.toBe(old)
  const current = f.mount(() => surface(sid, true, `${rootFor(sid)}/${selector('b')}`, false))
  await drain()
  expect(f.queries.length).toBe(2)
  await f.answer(1)
  const newList = current.value.list
  await f.answer(0, ['a'])
  expect(current.value.list, 'disposed checkout cannot publish over its successor').toBe(newList)
  expect(selectedRepo(sid)).toBe(selector('b'))
  expect(controllerFor(sid)).toBe(replacement)
  expect(controllerFor(sid).getRepo()).toBe(selector('b'))
})

it('teardown clears old idle callbacks and stale checkout-hook cleanup cannot release a replacement', async () => {
  const f = setup(), sid = f.sid('stale'), idleSid = f.sid('old-idle')
  // Discovery alone retains one reference; a second business hook must not mask an incorrect decrement.
  const stale = f.mount(() => useCheckouts(sid, true, rootFor(sid), true))
  const idle = f.mount(() => useCheckouts(idleSid, true, rootFor(idleSid), true))
  await drain()
  expect(f.queries.length).toBe(2)
  idle.unmount()
  disposeAll()
  const current = f.mount(() => useCheckouts(sid, true, rootFor(sid), true))
  await drain()
  const replacement = controllerFor(sid)
  expect(f.queries.length).toBe(3)
  stale.unmount()
  await f.advance(IDLE_MS * 2)
  expect(controllerFor(sid), 'stale cleanup must not decrement the new owner reference').toBe(replacement)
  await f.answer(0)
  await f.answer(1)
  expect(current.value.list, 'old teardown replies remain ignored').toBe(null)
  await f.answer(2)
  expect(current.value.list?.cwd).toBe(rootFor(sid))
  expect(current.value.ready).toBe(true)
  current.value.refetch(); await drain()
  expect(f.queries.length, 'the replacement checkout remains live beyond the idle deadline').toBe(4)
  await f.answer(3)
})
