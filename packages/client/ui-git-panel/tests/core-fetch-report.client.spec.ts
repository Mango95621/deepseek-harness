/**
 * "Check the remote" as the repository rows and the input-bar pill run it.
 *
 * The surface that asks is not always the checkout it samples — a row names
 * its own root — so the fetch runs under that checkout's tag and the reply may
 * only be published to a controller that still shows the same tag. The report
 * goes through the platform toast, so a page without one reports nothing
 * rather than keeping the answer to itself; a repeat click while the same
 * checkout's fetch is in flight is dropped, and the claim is released whatever
 * the outcome.
 */
import { afterEach, expect, it, describe, onTestFinished, vi } from 'vitest'

import { runRemoteFetch } from '../src/client/fetch-report.ts'
import { bindContext, controllerFor, disposeAll } from '../src/client/registry.ts'
import type { ClientCtx } from '../src/client/rpc.ts'
import type { GitKey } from '../src/client/locales.ts'

/** Lets a case make the remote layer itself throw, which the typed transport
 * cannot: every failure it reports is a value, so only an unexpected throw
 * reaches the fetch's own error handling. */
const control = vi.hoisted(() => ({ runThrows: null as Error | string | null }))

vi.mock('../src/client/repo-select.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/client/repo-select.ts')>()
  return {
    ...actual,
    withRepo: (remote: Parameters<typeof actual.withRepo>[0], repo: string) => {
      const scoped = actual.withRepo(remote, repo)
      if (control.runThrows === null) return scoped
      return { ...scoped, run: () => { throw control.runThrows } }
    },
  }
})

/** A dictionary stand-in: the key plus the params it was called with. */
const t = (key: GitKey, params?: Record<string, string | number>): string =>
  params === undefined ? key : `${key}(${JSON.stringify(params)})`

/** A host sample as it arrives over the wire: the transport is untyped here. */
function snap(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    root: '/repo', branch: 'main', head: 'abc1234', unborn: false, dirty: false,
    staged: 0, modified: 0, untracked: 0, ahead: 0, behind: 0, hasUpstream: true,
    remote: { name: 'origin', url: 'https://example.test/r.git' }, lastCommit: null,
    changes: [], truncated: false, refreshIntervalMs: 0, showInputPill: true,
    defaultDiffView: 'unified', graphStyle: 'parallel', fontDelta: 0, suggestEnabled: false,
    checkedAt: 1_700_000_000_000, stateFingerprint: 'stable',
    ...overrides,
  }
}

const drain = async (): Promise<void> => { for (let i = 0; i < 20; i++) await Promise.resolve() }

interface Harness {
  readonly ctx: ClientCtx
  readonly notices: Array<{ text: string; success: boolean | undefined }>
  readonly requests: Array<Record<string, unknown>>
  readonly claims: Set<string>
  /** Answer the fetch reply the transport is holding. */
  answer(reply: unknown): Promise<void>
  ready(): boolean
}

/** A context whose `run` endpoint answers when the test says so. */
function harness(options: { menus?: boolean; refuse?: boolean } = {}): Harness {
  disposeAll()
  control.runThrows = null
  const notices: Harness['notices'] = []
  const requests: Harness['requests'] = []
  let release: ((value: unknown) => void) | undefined
  const pending = new Promise((resolve) => { release = resolve })
  const ctx: ClientCtx = {
    get: (key: string) => {
      if (key === 'connection') {
        return { rpc: { call: (_channel: string, endpoint: string, payload: { args: { request: Record<string, unknown> } }) => {
          expect(endpoint, 'a fetch is an action, not a query').toBe('dbGitPanel/run')
          requests.push(payload.args.request)
          if (options.refuse === true) throw new Error('socket closed')
          return pending.then(reply => ({ ok: true, value: reply }))
        } } }
      }
      if (key === 'contextMenus' && options.menus !== false) {
        return { register: () => () => {}, notify: (text: string, success?: boolean) => { notices.push({ text, success }) } }
      }
      return undefined
    },
    effect: () => {}, on: () => () => {}, inject: () => {},
    slots: { inject: () => undefined, register: () => undefined },
    locale: { register: () => () => {}, bind: () => (key: string) => key },
  }
  bindContext(ctx)
  onTestFinished(() => { disposeAll() })
  return {
    ctx, notices, requests, claims: new Set<string>(),
    async answer(reply: unknown) { release?.(reply); await drain() },
    ready: () => controllerFor('s').getSnapshot().state === 'ready',
  }
}

afterEach(() => { control.runThrows = null; disposeAll() })

describe('a successful fetch', () => {
  it('reports how far the checkout diverged from its upstream', async () => {
    const h = harness()
    runRemoteFetch(h.ctx, t, 's', '', h.claims)
    await h.answer({ ok: true, snapshot: snap({ ahead: 2, behind: 3 }) })
    expect(h.notices).toEqual([{ text: 'menu.fetchDone({"ahead":2,"behind":3})', success: true }])
    expect(h.ready(), 'the reply is the sample the fetch produced').toBe(true)
  })

  it('says so when the checkout has no remote at all', async () => {
    const h = harness()
    runRemoteFetch(h.ctx, t, 's', '', h.claims)
    await h.answer({ ok: true, snapshot: snap({ remote: null, hasUpstream: false }) })
    expect(h.notices).toEqual([{ text: 'menu.fetchNoRemote', success: true }])
  })

  it('says so when the branch tracks no upstream', async () => {
    const h = harness()
    runRemoteFetch(h.ctx, t, 's', '', h.claims)
    await h.answer({ ok: true, snapshot: snap({ hasUpstream: false }) })
    expect(h.notices).toEqual([{ text: 'menu.fetchNoUpstream', success: true }])
  })
})

describe('what the fetch asks for', () => {
  it('names the checkout it was asked about, and nothing for the cwd\'s own', async () => {
    const h = harness()
    runRemoteFetch(h.ctx, t, 's', 'site', h.claims)
    runRemoteFetch(h.ctx, t, 's', '', h.claims)
    await drain()
    expect(h.requests.map(r => r.repo)).toEqual(['site', undefined])
    expect(h.requests.every(r => r.sessionId === 's')).toBe(true)
    expect(h.requests.every(r => JSON.stringify(r.action) === '{"kind":"fetch"}')).toBe(true)
  })

  it('publishes the reply only to the controller still showing that checkout', async () => {
    // The user switched repositories while the fetch was in flight: the reply
    // describes the one they left, so it must not paint over the current one.
    const h = harness()
    runRemoteFetch(h.ctx, t, 's', 'site', h.claims)
    await h.answer({ ok: true, snapshot: snap({ root: '/repo/site' }) })
    expect(h.ready(), 'the controller is on the cwd checkout, not this one').toBe(false)
    expect(h.notices, 'the report is still delivered').toHaveLength(1)
  })
})

describe('a fetch that does not succeed', () => {
  it('reports the host\'s typed failure through the shared operation text', async () => {
    const h = harness()
    runRemoteFetch(h.ctx, t, 's', '', h.claims)
    await h.answer({ ok: false, error: { code: 'not-a-git-repo' } })
    expect(h.notices).toEqual([{ text: 'error.notARepo', success: false }])
  })

  it('refuses to read a shared-tag push as a fetch result', async () => {
    // The action channel answers `tag-pushed` for the tag families; a fetch
    // that somehow returned one carries no snapshot to report.
    const h = harness()
    runRemoteFetch(h.ctx, t, 's', '', h.claims)
    await h.answer({ ok: true, kind: 'tag-pushed' })
    expect(h.notices).toEqual([{ text: 'common.operationFailed', success: false }])
  })

  it('keeps a refused transport\'s own message rather than a generic one', async () => {
    // A dropped connection reaches the client as a value, not a throw, so it
    // must be reported as a failed check — never as "checked, up to date".
    const h = harness({ refuse: true })
    expect(controllerFor('s').getSnapshot().state).toBe('cold')
    runRemoteFetch(h.ctx, t, 's', '', h.claims)
    await drain()
    expect(h.notices).toEqual([{ text: 'socket closed', success: false }])
    expect(controllerFor('s').getSnapshot().state, 'nothing was published').toBe('cold')
  })

  it('reports an unexpected throw by its message', async () => {
    const h = harness()
    control.runThrows = new Error('run blew up')
    runRemoteFetch(h.ctx, t, 's', '', h.claims)
    await drain()
    expect(h.notices).toEqual([{ text: 'run blew up', success: false }])
  })

  it('falls back to the operation text for a non-Error throw', async () => {
    const h = harness()
    control.runThrows = 'not an error'
    runRemoteFetch(h.ctx, t, 's', '', h.claims)
    await drain()
    expect(h.notices).toEqual([{ text: 'common.operationFailed', success: false }])
  })
})

describe('the in-flight claim', () => {
  it('drops a repeat click for the same checkout while a fetch is running', async () => {
    const h = harness()
    runRemoteFetch(h.ctx, t, 's', 'site', h.claims)
    runRemoteFetch(h.ctx, t, 's', 'site', h.claims)
    await drain()
    expect(h.requests, 'the second click is dropped rather than queued').toHaveLength(1)
    expect(h.claims.has('site')).toBe(true)
    await h.answer({ ok: true, snapshot: snap() })
    expect(h.claims.has('site'), 'the claim is released so the next click works').toBe(false)
    runRemoteFetch(h.ctx, t, 's', 'site', h.claims)
    await drain()
    expect(h.requests).toHaveLength(2)
  })

  it('lets a different checkout fetch at the same time', async () => {
    const h = harness()
    runRemoteFetch(h.ctx, t, 's', 'site', h.claims)
    runRemoteFetch(h.ctx, t, 's', 'other', h.claims)
    await drain()
    expect(h.requests.map(r => r.repo)).toEqual(['site', 'other'])
  })

  it('releases the claim even when the fetch did not succeed', async () => {
    const h = harness()
    control.runThrows = new Error('run blew up')
    runRemoteFetch(h.ctx, t, 's', '', h.claims)
    await drain()
    expect(h.claims.size).toBe(0)
  })
})

describe('a page with no toast service', () => {
  it('still runs the fetch and keeps its answer to itself', async () => {
    const h = harness({ menus: false })
    runRemoteFetch(h.ctx, t, 's', '', h.claims)
    await h.answer({ ok: true, snapshot: snap() })
    expect(h.notices).toEqual([])
    expect(h.ready(), 'the sample still reaches the controller').toBe(true)
    expect(h.claims.size).toBe(0)
  })
})
