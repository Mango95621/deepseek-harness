/**
 * The rest of the RPC facade: the connection lookup, the transport-envelope
 * unwrap, the per-method bindings, the query narrowing helper and the session
 * guard.
 *
 * The contract these pin is that one bad hop never becomes another kind of
 * truth: a hostile context, a `call` that is not a function, an abort, a
 * non-Error throw, and each malformed envelope must land on a typed failure
 * whose `code` says what actually went wrong — `cancelled` for an abort the
 * caller asked for, `transport` for everything else. The remote face is also
 * one object per context, so a React effect dependency on it does not refire.
 */
import { expect, it, describe } from 'vitest'

import { gitPanelRemoteOf, queryAs, hasSession, type ClientCtx, type GitPanelRemote } from '../src/client/rpc.ts'
import { failed } from './result-helpers.ts'
import type { GitQueryRequest, GitQueryResponse, GitQueryResult } from '../src/client/types.ts'

/** A context whose only service is `connection`, wired to `call`. */
function ctxWith(call: unknown): ClientCtx {
  return {
    get: (key: string) => (key === 'connection' ? { rpc: call === null ? undefined : { call } } : undefined),
    effect() {}, on() {}, inject() {},
    slots: { inject() {}, register() {} },
    locale: { register() {}, bind: () => (s: string) => s },
  }
}

/** A context whose `get` throws, as a torn-down or hostile one does. */
function ctxThatThrows(): ClientCtx {
  return {
    get: () => { throw new Error('no service store') },
    effect() {}, on() {}, inject() {},
    slots: { inject() {}, register() {} },
    locale: { register() {}, bind: () => (s: string) => s },
  }
}

describe('callerOf', () => {
  it('treats a context whose service read throws as having no connection', async () => {
    const res = await gitPanelRemoteOf(ctxThatThrows()).snapshot({ sessionId: 's' })
    expect(res.ok).toBe(false)
    expect(failed(res).error.code).toBe('transport')
  })

  it('treats a connection without a callable rpc.call as having none', async () => {
    const noCall = await gitPanelRemoteOf(ctxWith(undefined)).snapshot({ sessionId: 's' })
    expect(noCall.ok, 'a call-less rpc is not a working transport').toBe(false)
    const notFunction = await gitPanelRemoteOf(ctxWith('surely not')).snapshot({ sessionId: 's' })
    expect(notFunction.ok).toBe(false)
    expect(failed(notFunction).error.code).toBe('transport')
  })

  it('re-reads the connection on every call, so one arriving later is used', async () => {
    // The context is bound before the connection exists; the first call must
    // fail, and the next must go through the connection that appeared.
    const service: { connection?: unknown } = {}
    const ctx: ClientCtx = {
      get: (key: string) => (key === 'connection' ? service.connection : undefined),
      effect() {}, on() {}, inject() {},
      slots: { inject() {}, register() {} },
      locale: { register() {}, bind: () => (s: string) => s },
    }
    const remote = gitPanelRemoteOf(ctx)
    expect((await remote.snapshot({ sessionId: 's' })).ok).toBe(false)
    service.connection = { rpc: { call: async () => ({ ok: true, value: { fresh: true } }) } }
    const after = await remote.snapshot({ sessionId: 's' })
    expect(after).toEqual({ fresh: true })
  })
})

describe('the transport envelope', () => {
  it('rejects a null result as a malformed envelope, not as success', async () => {
    const res = await gitPanelRemoteOf(ctxWith(async () => null)).snapshot({ sessionId: 's' })
    expect(res.ok).toBe(false)
    expect(failed(res).error).toEqual({ code: 'transport', message: 'malformed rpc result' })
  })

  it('reports a failure envelope with no error object as a transport failure', async () => {
    const res = await gitPanelRemoteOf(ctxWith(async () => ({ ok: false }))).snapshot({ sessionId: 's' })
    expect(res.ok).toBe(false)
    expect(failed(res).error).toEqual({ code: 'transport' })
  })

  it('carries the envelope code and message through, and only a string message', async () => {
    const withMessage = await gitPanelRemoteOf(ctxWith(async () => ({ ok: false, error: { code: 'timeout', message: 'took too long' } }))).snapshot({ sessionId: 's' })
    expect(withMessage).toEqual({ ok: false, error: { code: 'timeout', message: 'took too long' } })
    const nonString = await gitPanelRemoteOf(ctxWith(async () => ({ ok: false, error: { code: 'timeout', message: 42 } }))).snapshot({ sessionId: 's' })
    expect(nonString, 'a non-string message is dropped rather than stringified').toEqual({ ok: false, error: { code: 'timeout' } })
  })

  it('unwraps a successful envelope to its inner value exactly once', async () => {
    const inner = { ok: true, value: { root: '/r' } }
    const res = await gitPanelRemoteOf(ctxWith(async () => ({ ok: true, value: inner }))).snapshot({ sessionId: 's' })
    expect(res).toEqual(inner)
  })
})

describe('a failed call', () => {
  it('types a thrown AbortError as cancelled even without an aborted signal', async () => {
    const remote = gitPanelRemoteOf(ctxWith(async () => {
      throw Object.assign(new Error('aborted by the sender'), { name: 'AbortError' })
    }))
    const res = await remote.snapshot({ sessionId: 's' })
    expect(res.ok).toBe(false)
    expect(failed(res).error.code).toBe('cancelled')
  })

  it('types an aborted signal as cancelled without waiting for the throw', async () => {
    const controller = new AbortController()
    const remote = gitPanelRemoteOf(ctxWith(async (_c: string, _e: string, _p: unknown, signal?: AbortSignal) => {
      controller.abort()
      expect(signal?.aborted, 'the caller\'s signal reaches the transport').toBe(true)
      throw new Error('socket closed')
    }))
    const res = await remote.snapshot({ sessionId: 's' }, controller.signal)
    expect(res.ok).toBe(false)
    expect(failed(res).error.code).toBe('cancelled')
  })

  it('stringifies a non-Error throw instead of losing the reason', async () => {
    const remote = gitPanelRemoteOf(ctxWith(async () => { throw 'flat string' }))
    const res = await remote.snapshot({ sessionId: 's' })
    expect(res.ok).toBe(false)
    expect(failed(res).error).toEqual({ code: 'transport', message: 'flat string' })
  })
})

describe('the remote face', () => {
  it('is one object per context, so effect dependencies stay stable', () => {
    const ctx = ctxWith(async () => ({ ok: true, value: {} }))
    expect(gitPanelRemoteOf(ctx)).toBe(gitPanelRemoteOf(ctx))
    const other = ctxWith(async () => ({ ok: true, value: {} }))
    expect(gitPanelRemoteOf(other), 'a different context is a different face').not.toBe(gitPanelRemoteOf(ctx))
  })

  it('addresses every host endpoint under the plugin namespace', async () => {
    const seen: string[] = []
    const remote: GitPanelRemote = gitPanelRemoteOf(ctxWith(async (_channel: string, endpoint: string) => {
      seen.push(endpoint)
      return { ok: true, value: { endpoint } }
    }))
    // Every binding must exist and forward its own method name; a missing or
    // misnamed one is invisible until that feature is used.
    await remote.snapshot({ sessionId: 's' })
    await remote.run({ sessionId: 's', action: { kind: 'fetch' } })
    await remote.query({ sessionId: 's', query: { kind: 'history', limit: 1, skip: 0 } } satisfies GitQueryRequest)
    await remote.suggest({ sessionId: 's' })
    await remote.version({})
    await remote.openFile({ sessionId: 's', path: 'a.txt' })
    await remote.writeFile({ sessionId: 's', path: 'a.txt', content: 'x', baseSha256: 'beef' })
    expect(seen).toEqual([
      'dbGitPanel/snapshot', 'dbGitPanel/run', 'dbGitPanel/query', 'dbGitPanel/suggest',
      'dbGitPanel/version', 'dbGitPanel/openFile', 'dbGitPanel/writeFile',
    ])
  })

  it('sends the request as the single named wire argument', async () => {
    let payload: unknown
    const remote = gitPanelRemoteOf(ctxWith(async (_c: string, _e: string, p: unknown) => {
      payload = p
      return { ok: true, value: {} }
    }))
    const request: GitQueryRequest = { sessionId: 's', query: { kind: 'history', limit: 1, skip: 0 } }
    await remote.query(request)
    expect(payload, 'the typert gateway binds args by parameter name').toEqual({ args: { request } })
  })
})

describe('queryAs', () => {
  it('returns the value only for the kind that was asked for', () => {
    const history: GitQueryResult = { kind: 'history', commits: [], total: 0 }
    const answered: GitQueryResponse = { ok: true, value: history }
    expect(queryAs(answered, 'history')).toBe(history)
    expect(queryAs(answered, 'branches'), 'a different kind is not a match').toBe(null)
  })

  it('returns nothing for a failed query', () => {
    const refused: GitQueryResponse = { ok: false, error: { code: 'timeout' } }
    expect(queryAs(refused, 'history')).toBe(null)
  })
})

describe('hasSession', () => {
  it('accepts only a non-empty id', () => {
    expect(hasSession('s1')).toBe(true)
    expect(hasSession(''), 'the host answers host-level queries with an empty id').toBe(false)
    expect(hasSession(undefined)).toBe(false)
  })
})
