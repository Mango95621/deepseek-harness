/**
 * useSessionCheckouts: the standard slot projection feeding the shared checkout
 * lifecycle.
 *
 * A panel or pill supplies the platform's `useProjection` prop; this hook is the
 * one place that turns the session's `workingDirectory` slot into the directory
 * the checkout controller follows, so these cases pin that adaptation: the
 * projection is read on every render under the `workingDirectory` key, only a
 * non-empty string is a directory (an absent slot, an empty string or a value of
 * another type must never be followed as one), a caller that supplies no
 * projection follows nothing while still getting the shared discovery, and both
 * the discovery switch and the returned state come from that shared controller.
 */
import { expect, it, onTestFinished, vi } from 'vitest'

import { mount } from './hook-harness.ts'
import { bindContext, controllerFor, disposeAll, useGitView } from '../src/client/hookkit.ts'
import { useSessionCheckouts } from '../src/client/use-session-checkouts.ts'
import type { UseProjection } from '../src/client/follow-checkout.ts'
import type { ClientCtx } from '../src/client/rpc.ts'

/** The RPC caller this suite drives: the endpoints it answers and the request
 * each one carries. */
type RpcCall = (
  channel: string,
  endpoint: string,
  payload: { args: { request: { sessionId: string; repo?: string } } },
  signal?: AbortSignal,
) => Promise<unknown>

/** A client context whose only live endpoint is the RPC caller. */
function ctxWith (call: RpcCall): ClientCtx {
  return {
    get: () => ({ rpc: { call } }),
    effect: () => {},
    on: () => () => {},
    inject: () => {},
    slots: { inject: () => undefined, register: () => undefined },
    locale: { register: () => undefined, bind: () => () => '' },
  }
}

const drain = async (): Promise<void> => { for (let i = 0; i < 40; i++) await Promise.resolve() }
const transport = (value: unknown) => ({ ok: true, value })

const rootFor = (sessionId: string): string => `/repo/${sessionId}`
const selector = '.agents/worktrees/a'

/** The workspace checkout plus one linked worktree of it. */
function rowsFor (sessionId: string) {
  const root = rootFor(sessionId)
  return [
    { path: '', root, name: sessionId, kind: 'workspace', role: 'main' },
    { path: selector, root: `${root}/${selector}`, name: 'a', kind: 'nested', role: 'linked' },
  ]
}

let nextId = 0

/** A bound client context whose only endpoints are the snapshot and the list. */
function setup () {
  disposeAll()
  vi.useFakeTimers({ toFake: ['setTimeout'] })
  const prefix = `session-checkouts-${++nextId}`
  let clock = 0
  const queries: {
    request: { sessionId: string }
    resolve: (value: unknown) => void
  }[] = []
  const mounts: { unmount: () => void }[] = []
  const call = async (
    _channel: string,
    endpoint: string,
    { args: { request } }: { args: { request: { sessionId: string; repo?: string } } },
  ): Promise<unknown> => {
    if (endpoint === 'dbGitPanel/snapshot') {
      return transport({ ok: true, value: {
        root: request.repo ? `${rootFor(request.sessionId)}/${request.repo}` : rootFor(request.sessionId),
        checkedAt: ++clock, stateFingerprint: 'stable', refreshIntervalMs: 300_000,
        changes: [], detectCheckouts: true, repoLimit: 50, followSessionCheckout: true,
      } })
    }
    expect(endpoint).toBe('dbGitPanel/query')
    let resolve: (value: unknown) => void = () => {}
    const pending = new Promise<unknown>((yes) => { resolve = yes })
    queries.push({ request, resolve })
    return pending
  }
  bindContext(ctxWith(call))
  onTestFinished(() => {
    for (const h of mounts) h.unmount()
    disposeAll()
    vi.useRealTimers()
  })
  return {
    queries,
    sid: (name: string) => `${prefix}-${name}`,
    mount<T> (hook: () => T) { const h = mount(hook, { autoRender: true }); mounts.push(h); return h },
    async answer (index: number, sessionId: string, repos = rowsFor(sessionId)) {
      queries[index]!.resolve(transport({ ok: true, value: { kind: 'repo-list', cwd: rootFor(sessionId), repos, worktrees: 'ok' } }))
      await drain()
    },
  }
}

/** The panel's shape: the view that keeps the controller alive plus the hook. */
function surface (sessionId: string | undefined, active: boolean, useProjection?: UseProjection, discover?: boolean) {
  const view = useGitView(sessionId)
  const checkouts = discover === undefined
    ? useSessionCheckouts(sessionId, active, useProjection)
    : useSessionCheckouts(sessionId, active, useProjection, discover)
  return { view, ...checkouts }
}

it('reads the session\'s workingDirectory projection on every render', async () => {
  const f = setup(), sid = f.sid('key')
  const keys: string[] = []
  const projection: UseProjection = (key) => { keys.push(key); return undefined }
  const h = f.mount(() => surface(sid, true, projection))
  await drain()
  expect(keys.slice(0, 1), 'the slot is named, not guessed').toEqual(['workingDirectory'])
  h.rerender()
  expect(keys.length, 'a projection is a live read, not a cached one').toBeGreaterThan(1)
  expect(new Set(keys), 'no other slot is read').toEqual(new Set(['workingDirectory']))
})

it('follows the checkout the projected directory names', async () => {
  const f = setup(), sid = f.sid('follow')
  const projection: UseProjection = () => `${rootFor(sid)}/${selector}`
  const h = f.mount(() => surface(sid, true, projection))
  await drain()
  expect(f.queries, 'a visible panel discovers its repositories').toHaveLength(1)
  await f.answer(0, sid)
  expect(controllerFor(sid).getRepo(), 'the panel moved to the session\'s checkout').toBe(selector)
  expect(h.value.ready).toBe(true)
})

it('does not follow the enclosing checkout when the projection names nothing', async () => {
  // The session's directory is unknown: following the workspace row would claim
  // the panel knows where the session works.
  const f = setup(), sid = f.sid('empty')
  const projection: UseProjection = () => ''
  f.mount(() => surface(sid, true, projection))
  await drain()
  await f.answer(0, sid)
  expect(controllerFor(sid).getRepo()).toBe('')
})

it('does not follow a projection value that is not a string', async () => {
  const f = setup(), sid = f.sid('typed')
  const projection: UseProjection = () => 42
  f.mount(() => surface(sid, true, projection))
  await drain()
  await f.answer(0, sid)
  expect(controllerFor(sid).getRepo(), 'only a path can be followed').toBe('')
})

it('does not follow anything for a caller that supplies no projection', async () => {
  const f = setup(), sid = f.sid('absent')
  const h = f.mount(() => surface(sid, true))
  await drain()
  await f.answer(0, sid)
  expect(controllerFor(sid).getRepo()).toBe('')
  expect(h.value.ready, 'the shared discovery still serves the caller').toBe(true)
  expect(h.value.list?.repos, 'the rows are the workspace and its worktree').toHaveLength(2)
})

it('hands the caller the shared controller\'s state and refetch', async () => {
  const f = setup(), sid = f.sid('shared')
  const h = f.mount(() => surface(sid, true, () => rootFor(sid)))
  await drain()
  await f.answer(0, sid)
  const first = h.value.list
  h.value.refetch()
  await drain()
  expect(f.queries, 'the refetch reads the list again on the same owner').toHaveLength(2)
  expect(h.value.list, 'the previous rows stay visible until the new read lands').toBe(first)
  await f.answer(1, sid)
  expect(h.value.ready).toBe(true)
})

it('keeps discovery off the wire while the caller is hidden', async () => {
  const f = setup(), sid = f.sid('hidden')
  const h = f.mount(() => surface(sid, false, () => `${rootFor(sid)}/${selector}`))
  await drain()
  expect(f.queries, 'a hidden surface reads nothing').toHaveLength(0)
  expect(h.value.ready).toBe(false)
})

it('accepts an explicit discovery switch without changing the projection it reads', async () => {
  const f = setup(), sid = f.sid('switch')
  const keys: string[] = []
  const projection: UseProjection = (key) => { keys.push(key); return `${rootFor(sid)}/${selector}` }
  const h = f.mount(() => surface(sid, true, projection, false))
  await drain()
  expect(keys.length).toBeGreaterThan(0)
  expect(h.value.refetch, 'a pill without discovery still shares the lifecycle').toBeTypeOf('function')
})
