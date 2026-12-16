// A repository switch must not wait for the checkout it is leaving: the sample
// in flight is abandoned, and a checkout read before reopens on its own sample
// instantly. Both are about the controller's single-flight slot, so they are
// asserted at the controller level rather than through the panel.
import { expect, it, onTestFinished, vi } from 'vitest'

import { GitController, createVisibilitySource } from '../src/client/testkit.ts'
import type { GitPanelRemote } from '../src/client/rpc.ts'
import type { GitView } from '../src/client/controller.ts'
import type { GitSnapshot, GitSnapshotRequest, GitSnapshotResult } from '../src/types.ts'

/** The transport failure the RPC layer produces for a broken wire: its code
 * sits outside `GitFailure`, which is why the controller reads it as a string. */
interface TransportFailure {
  readonly ok: false
  readonly error: { readonly code: 'transport'; readonly message?: string }
}

/** What one snapshot call may answer. */
type SnapshotReply = GitSnapshotResult | TransportFailure

/** One reply a case decides when to settle. */
interface Deferred {
  readonly promise: Promise<GitSnapshotResult>
  readonly resolve: (value: GitSnapshotResult) => void
}

/** One snapshot call, as the double recorded it. */
interface RecordedCall {
  readonly repo: string
  readonly signal: AbortSignal | undefined
}

const drain = async (): Promise<void> => { for (let i = 0; i < 20; i++) await Promise.resolve() }
const deferred = (): Deferred => {
  let resolve: Deferred['resolve'] = () => {}
  const promise = new Promise<GitSnapshotResult>((yes) => { resolve = yes })
  return { promise, resolve }
}
// `at` is the wall clock the read happened at, in milliseconds — the same unit
// the host reports. A fixed low number would read as a sample from 1970, which
// the cache is right to treat as stale.
const snapshot = (at: number, root: string, fingerprint = String(at)): GitSnapshot => ({
  root,
  branch: 'main',
  head: 'aaaaaaa',
  unborn: false,
  dirty: false,
  staged: 0,
  modified: 0,
  untracked: 0,
  ahead: 0,
  behind: 0,
  hasUpstream: false,
  remote: null,
  lastCommit: null,
  changes: [],
  stats: {
    fileCount: 0, staged: 0, modified: 0, untracked: 0, insertions: 0, deletions: 0,
    lastChangeAt: null, headCommittedAt: null, partial: false,
  },
  truncated: false,
  refreshIntervalMs: 30_000,
  showInputPill: true,
  defaultDiffView: 'unified',
  graphStyle: 'compact',
  fontDelta: 0,
  suggestEnabled: true,
  checkedAt: at,
  stateFingerprint: fingerprint,
})
const ok = (value: GitSnapshot): GitSnapshotResult => ({ ok: true, value })

/** Answers one snapshot call (n = 1 for the first). */
type SnapshotHandler = (n: number, request: GitSnapshotRequest, signal: AbortSignal | undefined) => Promise<SnapshotReply>

/** The controller's ready view; every case here reads one after a sample. */
function readyView (view: GitView): Extract<GitView, { state: 'ready' }> {
  if (view.state !== 'ready') throw new Error(`the controller is ${view.state}`)
  return view
}

function setup (_t: unknown, handler: SnapshotHandler) {
  const events = new Set<() => void>()
  const document = {
    hidden: false,
    addEventListener: (_type: 'visibilitychange', listener: () => void) => { events.add(listener) },
    removeEventListener: (_type: 'visibilitychange', listener: () => void) => { events.delete(listener) },
  }
  const visibility = createVisibilitySource(() => document)
  const calls: RecordedCall[] = []
  const unused = (): never => { throw new Error('unexpected remote call') }
  const remote: GitPanelRemote = {
    // A transport failure is a reply the wire produces and `GitSnapshotResult`
    // cannot name; `rpc.ts` casts its own transport replies through this face
    // for the same reason.
    snapshot: (request, signal) => {
      calls.push({ repo: request.repo ?? '', signal })
      return handler(calls.length, request, signal) as Promise<GitSnapshotResult>
    },
    run: unused,
    query: unused,
    suggest: unused,
    version: unused,
    openFile: unused,
    writeFile: unused,
  }
  const controller = new GitController(remote, 'repo-switch-cache', visibility, '')
  onTestFinished(() => controller.dispose())
  return { controller, calls }
}

const rootOf = (controller: GitController): string => {
  const view = controller.getSnapshot()
  return view.state === 'ready' ? view.snapshot.root : view.state
}

it('switching back republishes that checkout sample before the reply lands', async (t) => {
  const h = setup(t, async n => ok(snapshot(Date.now(), n === 2 ? '/ws/site' : '/ws')))
  h.controller.ensure()
  await drain()
  expect(rootOf(h.controller)).toBe('/ws')

  await h.controller.setRepo('site')
  expect(rootOf(h.controller)).toBe('/ws/site')

  const back = h.controller.setRepo('')
  // The cached sample is the one read at the start: the panel turns the page
  // immediately instead of showing the other checkout while the refresh runs.
  expect(rootOf(h.controller), 'the switch back is not a blank wait').toBe('/ws')
  await back
  expect(h.calls.length, 'the cached sample is still calibrated by a refresh').toBe(3)
  expect(rootOf(h.controller)).toBe('/ws')
})

it('a switch abandons the sample in flight instead of queueing behind it', async (t) => {
  const first = deferred()
  const h = setup(t, async n => (n === 1 ? first.promise : ok(snapshot(Date.now(), '/ws/site'))))
  h.controller.ensure()
  await drain()
  expect(h.calls.length).toBe(1)

  const switching = h.controller.setRepo('site')
  expect(h.calls.length, 'the new checkout is read without waiting for the old answer').toBe(2)
  expect(h.calls[0]!.signal!.aborted, 'the abandoned sample is aborted').toBe(true)
  expect(h.calls[1]!.repo).toBe('site')
  await switching
  expect(rootOf(h.controller)).toBe('/ws/site')

  first.resolve(ok(snapshot(Date.now(), '/ws')))
  await drain()
  expect(rootOf(h.controller), 'a late answer cannot overwrite the new checkout').toBe('/ws/site')
})

it('the sample cache keeps only the most recent checkouts', async (t) => {
  const h = setup(t, async (_n, request) => ok(snapshot(Date.now(), request.repo ? `/${request.repo}` : '/ws')))
  h.controller.ensure()
  await drain()
  // Eight slots, and the cwd's own sample holds the first one: the eighth nested
  // checkout pushes it out.
  for (let i = 1; i <= 8; i++) await h.controller.setRepo(`r${i}`)
  expect(rootOf(h.controller)).toBe('/r8')

  const back = h.controller.setRepo('')
  // The cwd's own sample fell out of the cache, so there is no page turn to
  // make: the view stays on the checkout being left until the answer arrives.
  expect(rootOf(h.controller)).toBe('/r8')
  await back
  expect(rootOf(h.controller)).toBe('/ws')
})

it('a sample older than one poll interval is not republished', async (t) => {
  vi.useFakeTimers({ toFake: ['Date'], now: 1_700_000_000_000 })
  const h = setup(t, async n => ok(snapshot(Date.now(), n === 2 ? '/ws/site' : '/ws')))
  h.controller.ensure()
  await drain()
  expect(rootOf(h.controller)).toBe('/ws')

  await h.controller.setRepo('site')
  expect(rootOf(h.controller)).toBe('/ws/site')

  // One poll interval later the cached sample can no longer speak for the work
  // tree: the panes keep the checkout being left until the reply lands, rather
  // than briefly showing a list that may already be a minute old.
  vi.advanceTimersByTime(30_001)
  const back = h.controller.setRepo('')
  expect(rootOf(h.controller), 'a stale sample is not shown before the reply').toBe('/ws/site')
  await back
  expect(rootOf(h.controller)).toBe('/ws')
})

it('freshness is measured on this client clock, not the host checkedAt', async (t) => {
  vi.useFakeTimers({ toFake: ['Date'], now: 1_700_000_000_000 })
  // Per call, how far the host clock reads from the browser's: 400 s ahead on
  // the first sample, 40 s behind on the third. Neither may decide freshness.
  const skew = [400_000, 0, -40_000, 0]
  const h = setup(t, async n => ok(snapshot(Date.now() + skew[n - 1]!, n % 2 === 0 ? '/ws/site' : '/ws')))
  h.controller.ensure()
  await drain()
  await h.controller.setRepo('site')

  vi.advanceTimersByTime(30_001)
  const stale = h.controller.setRepo('')
  expect(rootOf(h.controller), 'a sample received a poll interval ago is not replayed, however late the host clock reads').toBe('/ws/site')
  await stale
  await h.controller.setRepo('site')

  const fresh = h.controller.setRepo('')
  expect(rootOf(h.controller), 'a sample received just now is replayed, however early the host clock reads').toBe('/ws')
  expect(h.controller.sampledRepo(), 'the published view was read from the replayed checkout').toBe('')
  await fresh
})

it('a replayed sample does not start the sub-queries; the calibrating one does, once', async (t) => {
  const reply: { current?: Deferred } = {}
  const h = setup(t, async n => (n === 3 ? reply.current!.promise : ok(snapshot(Date.now(), n === 2 ? '/ws/site' : '/ws'))))
  h.controller.ensure()
  await drain()
  await h.controller.setRepo('site')
  const before = h.controller.getQuerySignal()

  reply.current = deferred()
  const back = h.controller.setRepo('')
  expect(rootOf(h.controller), 'the page turns on the replayed sample').toBe('/ws')
  expect(h.controller.sampledRepo(), 'the replay is published for the new checkout').toBe('')
  const replayed = h.controller.getQuerySignal()
  expect(replayed.tick, 'the replay does not advance the query tick').toBe(before.tick)
  expect(replayed.ready, 'queries wait for the calibrating sample').toBe(false)

  reply.current!.resolve(ok(snapshot(Date.now(), '/ws')))
  await back
  const calibrated = h.controller.getQuerySignal()
  expect(calibrated.tick, 'one batch of queries for the whole switch').toBe(before.tick + 1)
  expect(calibrated.ready).toBe(true)
  expect(calibrated.root).toBe('/ws')
})

it('a resync drops every remembered sample', async (t) => {
  const h = setup(t, async (_n, request) => ok(snapshot(Date.now(), request.repo ? '/ws/site' : '/ws')))
  h.controller.ensure()
  await drain()
  await h.controller.setRepo('site')
  // A config write (or a reconnect) resyncs: the sample remembered for the cwd
  // carries the old host-wide settings and must not come back.
  h.controller.resync()
  await drain()

  const back = h.controller.setRepo('')
  expect(rootOf(h.controller), 'no replay after a resync').toBe('/ws/site')
  expect(h.controller.sampledRepo(), 'the published view still belongs to the checkout being left').toBe('site')
  await back
  expect(rootOf(h.controller)).toBe('/ws')
})

it('checkout refresh waits for its fresh sample and preserves the other checkout cache', async (t) => {
  const older = deferred()
  const fresh = deferred()
  const ownSample = snapshot(Date.now(), '/ws')
  const otherSample = snapshot(Date.now(), '/ws/site')
  const h = setup(t, n => n === 3 ? older.promise : n === 4 ? fresh.promise : Promise.resolve(ok(n === 2 ? otherSample : ownSample)))
  await h.controller.refresh()
  await h.controller.setRepo('site')
  const before = h.controller.getSnapshot()
  const tick = h.controller.getQuerySignal().tick

  const poll = h.controller.refresh()
  let settled = false
  const refreshing = h.controller.refreshRepo().then(() => { settled = true })
  older.resolve(ok(snapshot(Date.now(), '/ws/site', 'superseded-poll')))
  await poll
  await drain()
  expect(h.calls.map(({ repo }) => repo)).toEqual(['', 'site', 'site', 'site'])
  expect(settled, 'the preceding poll cannot settle a click-triggered refresh').toBe(false)
  expect(h.controller.getSnapshot()).toBe(before)
  expect(h.controller.getQuerySignal().tick, 'the superseded poll publishes no query tick').toBe(tick)

  fresh.resolve(ok({ ...otherSample, checkedAt: otherSample.checkedAt + 1 }))
  await refreshing
  expect(h.controller.getSnapshot(), 'unchanged fingerprint does not repaint the snapshot').toBe(before)
  expect(h.controller.getQuerySignal().tick, 'unchanged fingerprint still refreshes the queries').toBe(tick + 1)
  const back = h.controller.setRepo('')
  expect(rootOf(h.controller), 'the unrelated checkout still replays before its server reply').toBe('/ws')
  await back
})

// A broken transport says nothing about the repository. The last good sample
// must stay on screen (flagged), not be replaced by the "git missing" error the
// panel degrades on — that path also retires the user's repository pick.
it('a transport failure keeps the last good sample instead of erroring', async (t) => {
  const { controller } = setup(t, async (n) => {
    if (n === 1) return ok(snapshot(Date.now(), '/repo'))
    return { ok: false, error: { code: 'transport', message: 'Failed to fetch' } }
  })
  await controller.refresh()
  await drain()
  expect(controller.getSnapshot().state).toBe('ready')
  await controller.refresh()
  await drain()
  const view = readyView(controller.getSnapshot())
  expect(view.state, 'the panes keep their data').toBe('ready')
  expect(view.stale, 'and say the numbers are not current').toBe(true)
  expect(view.snapshot.root).toBe('/repo')
})

// The recovery path must repaint the view: an idle checkout keeps its
// fingerprint across an outage, so the same-identity fast path would otherwise
// carry `stale` over into the recovered session forever.
it('a recovered sample clears the stale flag even when the fingerprint is unchanged', async (t) => {
  const at = Date.now()
  const { controller } = setup(t, async (n) => {
    if (n === 2) return { ok: false, error: { code: 'transport', message: 'down' } }
    return ok(snapshot(at, '/repo', 'idle-fp'))
  })
  await controller.refresh(); await drain()
  expect(controller.getSnapshot().state).toBe('ready')
  await controller.refresh(); await drain()
  const stale = readyView(controller.getSnapshot())
  expect(stale.state, 'the panes keep their data').toBe('ready')
  expect(stale.stale, 'and say the numbers are not current').toBe(true)
  await controller.refresh(); await drain()
  const recovered = readyView(controller.getSnapshot())
  expect(recovered.state).toBe('ready')
  expect(recovered.stale, 'recovery must drop the outage flag').toBe(undefined)
  expect(recovered.snapshot.root).toBe('/repo')
})

// A dead host keeps polling: every failing cycle must reuse the one flagged
// view instead of minting a new object (which would rerender the panel each
// poll tick).
it('one object per outage: repeat failures reuse the same view', async (t) => {
  const at = Date.now()
  const { controller } = setup(t, async (n) => {
    if (n === 2 || n === 3) return { ok: false, error: { code: 'transport', message: 'down' } }
    return ok(snapshot(at, '/repo', 'idle-fp'))
  })
  await controller.refresh(); await drain()
  await controller.refresh(); await drain()
  const first = readyView(controller.getSnapshot())
  expect(first.stale).toBe(true)
  await controller.refresh(); await drain()
  const second = readyView(controller.getSnapshot())
  expect(second.stale).toBe(true)
  expect(second, 'the outage is one view object, not one per poll').toBe(first)
})
