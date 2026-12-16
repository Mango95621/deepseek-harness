/**
 * Client RPC facade tests (T2): the two-envelope contract in gitPanelRemoteOf.
 * A missing connection, a thrown rpc.call, a malformed result, an outer
 * transport failure, and an inner business failure must each degrade to a
 * typed `{ ok:false, error }` — never a throw or an undefined leak.
 */
import { expect, it } from 'vitest'

import { gitPanelRemoteOf } from '../src/client/testkit.ts'
import type { ClientCtx } from '../src/client/rpc.ts'
import type { GitFailure } from '../src/client/types.ts'
import { failed, succeeded } from './result-helpers.ts'

/**
 * The message a transport failure carries. The business failure union does not
 * model it — the facade builds the transport envelope itself — so it is read
 * defensively rather than asserted into the union.
 */
function failureMessage (error: GitFailure): string | undefined {
  const message: unknown = 'message' in error ? error.message : undefined
  return typeof message === 'string' ? message : undefined
}

/** The connection RPC the facade drives; `null` stands in for an absent one. */
type RpcCall = (channel: string, endpoint: string, payload: unknown, signal?: AbortSignal) => Promise<unknown>

function ctxWith (call: RpcCall | null): ClientCtx {
  return {
    get: (k: string) => (k === 'connection' ? { rpc: call === null ? undefined : { call } } : undefined),
    effect () {}, on () {}, inject () {},
    slots: { inject () {}, register () {} },
    locale: { register () {}, bind: () => (s: string) => s },
  }
}

it('missing connection → typed transport failure (not "git missing")', async () => {
  const remote = gitPanelRemoteOf(ctxWith(null))
  const res = failed(await remote.snapshot({ sessionId: 's' }))
  expect(res.ok).toBe(false)
  expect(res.error.code).toBe('transport')
})

it('rpc.call throwing → typed failure, not a throw', async () => {
  const remote = gitPanelRemoteOf(ctxWith(async () => { throw new Error('boom') }))
  const res = failed(await remote.snapshot({ sessionId: 's' }))
  expect(res.ok).toBe(false)
  expect(res.error.code).toBe('transport')
  expect(failureMessage(res.error) ?? '').toMatch(/boom/)
})

it('malformed transport result → typed failure', async () => {
  const remote = gitPanelRemoteOf(ctxWith(async () => 42))
  const res = failed(await remote.snapshot({ sessionId: 's' }))
  expect(res.ok).toBe(false)
  expect(res.error.code).toBe('transport')
})

it('outer transport failure envelope surfaces its code', async () => {
  const remote = gitPanelRemoteOf(ctxWith(async () => ({ ok: false, error: { code: 'timeout' } })))
  const res = failed(await remote.snapshot({ sessionId: 's' }))
  expect(res.ok).toBe(false)
  expect(res.error.code).toBe('timeout')
})

it('transport-ok with no inner value → typed failure (no undefined leak)', async () => {
  const remote = gitPanelRemoteOf(ctxWith(async () => ({ ok: true })))
  const res = failed(await remote.snapshot({ sessionId: 's' }))
  expect(res.ok).toBe(false)
  expect(res.error.code).toBe('transport')
})

it('two-envelope success unwraps the inner business value', async () => {
  const snap = { root: '/r', dirty: false, kind: 'snap' }
  const remote = gitPanelRemoteOf(ctxWith(async (_ch, ep) => {
    expect(ep).toBe('dbGitPanel/snapshot')
    return { ok: true, value: { ok: true, value: snap } }
  }))
  const res = succeeded(await remote.snapshot({ sessionId: 's' }))
  // The inner business result (itself an { ok, value } snapshot result) is
  // returned verbatim; the transport layer is peeled once.
  expect(res.ok).toBe(true)
  expect(res.value).toEqual(snap)
})

it('inner business failure is returned as-is', async () => {
  const remote = gitPanelRemoteOf(ctxWith(async () => ({ ok: true, value: { ok: false, error: { code: 'invalid-name' } } })))
  const res = failed(await remote.query({ sessionId: 's', query: { kind: 'history', limit: 10, skip: 0 } }))
  expect(res.ok).toBe(false)
  expect(res.error.code).toBe('invalid-name')
})

it('an aborted call → cancelled, not a transport failure', async () => {
  const remote = gitPanelRemoteOf(ctxWith(async (_channel, _endpoint, _payload, signal) => {
    if (signal === undefined) throw new Error('the facade passes the caller signal through')
    await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))))
  }))
  const abort = new AbortController()
  const pending = remote.snapshot({ sessionId: 's' }, abort.signal)
  abort.abort()
  const res = failed(await pending)
  expect(res.ok).toBe(false)
  expect(res.error.code).toBe('cancelled')
})

it('inner business failure without a code → transport, not "git missing"', async () => {
  const remote = gitPanelRemoteOf(ctxWith(async () => ({ ok: false, error: { message: 'host bug' } })))
  const res = failed(await remote.snapshot({ sessionId: 's' }))
  expect(res.ok).toBe(false)
  expect(res.error.code, 'a malformed business envelope is a transport-layer truth').toBe('transport')
})
