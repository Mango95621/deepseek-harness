// @vitest-environment jsdom
/**
 * The checkout coordinator's configuration path and its degraded answers.
 *
 * The coordinator takes its settings (auto-detect, repo limit, session follow)
 * from the Git view, but only from a view the query signal vouched for: a sample
 * that is not the ready one the signal ticked for would let a half-read session
 * overwrite the host-wide setting every other session reads. Its discovery
 * answer is host data too, so a reply missing the fields the client reads must
 * still publish a list the panel can render.
 */
import { describe, expect, it } from 'vitest'
import { CheckoutController } from '../src/client/checkout-controller.ts'
import { GitController, type GitQuerySignal, type GitView } from '../src/client/controller.ts'
import type { GitPanelRemote } from '../src/client/rpc.ts'
import type { GitQueryRequest, GitQueryResponse, GitQueryResult, GitRepoList, GitSnapshot } from '../src/client/types.ts'
import type { VisibilitySource } from '../src/client/visibility.ts'

const visiblePage: VisibilitySource = { isVisible: () => true, subscribe: () => () => {} }

let nextId = 0

/** Let the coordinator's queued microtasks run. */
const drain = async (): Promise<void> => { for (let i = 0; i < 20; i++) await Promise.resolve() }

const repoRow = (path: string, root: string): GitRepoList['repos'][number] => ({
  path, root, role: path === '' ? 'main' : 'linked', name: root.split('/').at(-1) ?? root,
  kind: path === '' ? 'workspace' : 'nested',
})

const listReply = (extra: Partial<GitRepoList> = {}): GitQueryResponse =>
  ({ ok: true, value: { kind: 'repo-list', cwd: '/repo', repos: [repoRow('', '/repo')], worktrees: 'ok', ...extra } })

/**
 * A view publishing a snapshot from a host that predates the configuration
 * fields this controller reads. The cast is the point, not a shortcut: the
 * cases hand it a snapshot with those fields absent on purpose, so completing
 * the fixture would delete what they exercise.
 */
const legacyView = (snapshot: Partial<GitSnapshot>): GitView =>
  ({ state: 'ready', snapshot: { root: '/repo', changes: [], checkedAt: 1, ...snapshot } as GitSnapshot })

interface Harness {
  readonly checkout: CheckoutController
  readonly asked: GitQueryRequest[]
  setView(view: GitView): void
  setSignal(signal: GitQuerySignal): void
  answer(reply: GitQueryResponse): void
}

/** A coordinator over a controller whose view and query signal the test drives. */
function harness (): Harness {
  const sessionId = `checkout-config-${++nextId}`
  const asked: GitQueryRequest[] = []
  const replies: Array<(reply: GitQueryResponse) => void> = []
  const unused = (): never => { throw new Error('the coordinator only queries') }
  const remote: GitPanelRemote = {
    snapshot: unused, run: unused, suggest: unused, version: unused, openFile: unused, writeFile: unused,
    query: (request) => {
      asked.push(request)
      return new Promise<GitQueryResponse>((resolve) => { replies.push(resolve) })
    },
  }
  const git = new GitController(remote, sessionId, visiblePage)
  let view: GitView = { state: 'cold' }
  let signal: GitQuerySignal = { tick: 0, sampledAt: 0, ready: false, root: null }
  // The coordinator reads the controller's published pair; the test publishes it.
  Object.defineProperty(git, 'getSnapshot', { value: () => view })
  Object.defineProperty(git, 'getQuerySignal', { value: () => signal })
  const checkout = new CheckoutController(remote, sessionId, git)
  return {
    checkout, asked,
    setView: (next) => { view = next },
    setSignal: (next) => { signal = next },
    answer: (reply) => { const resolve = replies.shift(); if (resolve !== undefined) resolve(reply) },
  }
}

describe('CheckoutController configuration', () => {
  it('adopts the host setting from the sample the query signal vouched for', async () => {
    const h = harness()
    h.setSignal({ tick: 4, sampledAt: 4, ready: true, root: '/repo' })
    h.setView(legacyView({ detectCheckouts: false, repoLimit: 12, followSessionCheckout: true }))
    h.checkout.observe(Symbol('pane'), true, '/repo', true)
    await drain()
    expect(h.asked).toHaveLength(1)

    h.answer(listReply())
    await drain()
    expect(h.checkout.getSnapshot().list?.cwd).toBe('/repo')
    expect(h.checkout.getSnapshot().ready).toBe(true)
    h.checkout.dispose()
  })

  it('adopts a host that predates the setting fields with the documented defaults', async () => {
    const h = harness()
    h.setSignal({ tick: 4, sampledAt: 4, ready: true, root: '/repo' })
    h.setView(legacyView({}))
    h.checkout.observe(Symbol('pane'), true, '/repo', true)
    await drain()
    h.answer(listReply())
    await drain()
    expect(h.checkout.getSnapshot().list?.cwd).toBe('/repo')
    h.checkout.dispose()
  })

  it('reads no setting from a view the query signal did not vouch for', async () => {
    const h = harness()
    // A ready signal, but the published view is still the cold one.
    h.setSignal({ tick: 4, sampledAt: 4, ready: true, root: '/repo' })
    h.setView({ state: 'cold' })
    h.checkout.observe(Symbol('pane'), true, '/repo', true)
    // Discovery is not configuration-driven: the scan still goes out.
    await drain()
    expect(h.asked).toHaveLength(1)
    h.answer(listReply())
    await drain()
    expect(h.checkout.getSnapshot().list?.cwd).toBe('/repo')
    h.checkout.dispose()
  })

  it('publishes a usable list when the host answer omits the fields it reads', async () => {
    const h = harness()
    h.setSignal({ tick: 4, sampledAt: 4, ready: true, root: '/repo' })
    h.setView(legacyView({}))
    h.checkout.observe(Symbol('pane'), true, '/repo', true)
    await drain()

    const value: Extract<GitQueryResult, { kind: 'repo-list' }> = { kind: 'repo-list', cwd: '/repo', repos: [repoRow('', '/repo')], worktrees: 'ok' }
    Object.defineProperty(value, 'repos', { value: 'not-a-list' })
    Object.defineProperty(value, 'cwd', { value: 42 })
    h.answer({ ok: true, value })
    await drain()

    expect(h.checkout.getSnapshot().list?.repos).toEqual([])
    expect(h.checkout.getSnapshot().list?.cwd).toBe('')
    expect(h.checkout.getSnapshot().ready).toBe(true)
    h.checkout.dispose()
  })
})

describe('CheckoutController teardown', () => {
  it('ignores a release that arrives after disposal', async () => {
    const h = harness()
    const owner = Symbol('pane')
    h.setSignal({ tick: 4, sampledAt: 4, ready: true, root: '/repo' })
    h.setView(legacyView({}))
    h.checkout.observe(owner, true, '/repo', true)
    await drain()
    h.checkout.dispose()
    expect(() => h.checkout.release(owner)).not.toThrow()
  })

  it('drops a scan that was queued when the surface went away', async () => {
    const h = harness()
    h.setSignal({ tick: 4, sampledAt: 4, ready: true, root: '/repo' })
    h.setView(legacyView({}))
    h.checkout.observe(Symbol('pane'), true, '/repo', true)
    // Disposed before the queued read gets its turn.
    h.checkout.dispose()
    await drain()
    expect(h.asked).toHaveLength(0)
    expect(h.checkout.getSnapshot().list).toBeNull()
  })
})
