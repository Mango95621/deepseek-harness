import { expect, it, onTestFinished } from 'vitest'
import type { TestContext } from 'vitest'

import { GitController, createVisibilitySource } from '../src/client/testkit.ts'
import type { GitQuerySignal, GitView } from '../src/client/controller.ts'
import type { GitPanelRemote } from '../src/client/rpc.ts'
import type { GitSnapshot, GitSnapshotResult } from '../src/types.ts'

/** A complete snapshot; these cases read only the fields they set. No
 * `stateFingerprint`: a host that predates it republishes every sample, and the
 * cases that want the fingerprint suppression set it themselves. */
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
    checkedAt: 1,
    ...overrides,
  }
}

const snapshot = snapshotFixture()
const ok = (value: GitSnapshot = snapshot): GitSnapshotResult => ({ ok: true, value })
const drain = async (): Promise<void> => { for (let i = 0; i < 20; i++) await Promise.resolve() }
const deferred = () => {
  let resolve!: (value: GitSnapshotResult) => void, reject!: (reason?: unknown) => void
  const promise = new Promise<GitSnapshotResult>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

/** Only the endpoint these cases drive is wired; any other call is a bug. */
function remoteOf (overrides: Partial<GitPanelRemote>): GitPanelRemote {
  const unused = (): never => { throw new Error('unexpected remote call') }
  return Object.assign({
    snapshot: unused, run: unused, query: unused, suggest: unused, version: unused, openFile: unused, writeFile: unused,
  }, overrides)
}

/** The published view of a controller these cases have already refreshed. */
function readyView (controller: GitController): Extract<GitView, { state: 'ready' }> {
  const view = controller.getSnapshot()
  if (view.state !== 'ready') throw new Error(`the controller published ${view.state}, not a snapshot`)
  return view
}

const publishedSnapshot = (controller: GitController): GitSnapshot => readyView(controller).snapshot

/** The setup every case shares. The `TestContext` is what `it` hands the body;
 * cleanup runs through `onTestFinished`, which needs no context of its own. */
function setup (_t: TestContext, hidden = false, response: (call: number) => Promise<GitSnapshotResult> = async () => ok()) {
  let now = 0, id = 0, calls = 0, notifications = 0
  const timers = new Map<number, { at: number; fn: () => void }>()
  const events = new Set<() => void>()
  const originalSet = globalThis.setTimeout
  const originalClear = globalThis.clearTimeout
  // Installed as data properties, not assignments: the platform's `setTimeout`
  // carries a `__promisify__` member a plain function does not.
  Object.defineProperty(globalThis, 'setTimeout', {
    configurable: true,
    writable: true,
    value: (fn: () => void, delay = 0): number => {
      const timer = ++id
      timers.set(timer, { at: now + delay, fn })
      return timer
    },
  })
  Object.defineProperty(globalThis, 'clearTimeout', {
    configurable: true,
    writable: true,
    value: (timer: number): void => { timers.delete(timer) },
  })
  const document = {
    hidden,
    addEventListener: (_: string, listener: () => void) => events.add(listener),
    removeEventListener: (_: string, listener: () => void) => events.delete(listener),
  }
  const visibility = createVisibilitySource(() => document)
  const remote = remoteOf({ snapshot: () => { calls++; return response(calls) } })
  const controller = new GitController(remote, 's', visibility)
  controller.subscribe(() => { notifications++ })
  onTestFinished(() => {
    controller.dispose()
    globalThis.setTimeout = originalSet
    globalThis.clearTimeout = originalClear
  })
  return {
    controller, visibility, remote,
    get calls() { return calls },
    get notifications() { return notifications },
    get timers() { return timers.size },
    get eventListeners() { return events.size },
    hide() { document.hidden = true; for (const listener of [...events]) listener() },
    show() { document.hidden = false; for (const listener of [...events]) listener() },
    async advance (ms: number) {
      const end = now + ms
      while (true) {
        const next = [...timers.entries()].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
        if (!next) break
        now = next[1].at
        timers.delete(next[0])
        next[1].fn()
        await drain()
      }
      now = end
    },
  }
}

it('controller defers initial hidden ensure/resync and restores with one request', async (t) => {
  const h = setup(t, true)
  h.controller.ensure()
  h.controller.resync()
  h.controller.resync()
  await h.advance(90_000)
  expect(h.calls).toBe(0)
  expect(h.timers).toBe(0)
  expect(h.controller.getSnapshot().state).toBe('cold')
  h.show()
  await drain()
  expect(h.calls).toBe(1)
  expect(h.controller.getSnapshot().state).toBe('ready')
  expect(h.timers).toBe(1)
  h.show() // Duplicate DOM notification is not another catch-up.
  await drain()
  expect(h.calls).toBe(1)
})

it('controller polls after completion, clears pending timers on manual resync and on hide', async (t) => {
  const h = setup(t)
  h.controller.ensure()
  await drain()
  await h.advance(30_000)
  expect(h.calls).toBe(2)
  h.controller.resync()
  await drain()
  expect(h.calls).toBe(3)
  expect(h.timers).toBe(1)
  h.hide()
  await h.advance(90_000)
  expect(h.calls).toBe(3)
  expect(h.timers).toBe(0)
  h.show()
  await drain()
  expect(h.calls).toBe(4)
})

it('controller does not start a queued trailing refresh when the in-flight request completes hidden', async (t) => {
  const gate = deferred()
  const h = setup(t, false, n => n === 1 ? gate.promise : Promise.resolve(ok()))
  h.controller.ensure()
  h.controller.resync()
  h.controller.resync()
  h.hide()
  gate.resolve(ok())
  await drain()
  expect(h.calls).toBe(1)
  expect(h.timers).toBe(0)
  expect(h.controller.getSnapshot().state, 'superseded initial request waits for fresh catch-up').toBe('loading')
  h.show()
  await drain()
  expect(h.calls).toBe(2)
  expect(h.timers).toBe(1)
})

it('manual refresh waits for the trailing sample when a poll is already in flight', async (t) => {
  const poll = deferred(), trailing = deferred()
  const h = setup(t, false, n => n === 1 ? poll.promise : trailing.promise)
  h.controller.ensure()
  let completed = false
  const manual = h.controller.refresh().then(() => { completed = true })
  expect(h.calls, 'manual request shares the active poll').toBe(1)
  poll.resolve(ok())
  await drain()
  expect(h.calls, 'one catch-up sample starts after the old poll').toBe(2)
  expect(completed, 'manual refresh is still busy during catch-up').toBe(false)
  const fresh = { ...snapshot, checkedAt: 2 }
  trailing.resolve(ok(fresh))
  await manual
  expect(completed).toBe(true)
  expect(publishedSnapshot(h.controller)).toBe(fresh)
  expect(h.calls).toBe(2)
})

it('controller coalesces restore during an old in-flight request into one trailing catch-up', async (t) => {
  const gate = deferred()
  const h = setup(t, false, n => n === 1 ? gate.promise : Promise.resolve(ok()))
  h.controller.ensure()
  h.hide()
  h.show()
  h.controller.resync()
  expect(h.calls).toBe(1)
  gate.resolve(ok())
  await drain()
  expect(h.calls).toBe(2)
  expect(h.timers).toBe(1)
})

it('accept publishes while hidden without scheduling or fetching', async (t) => {
  const h = setup(t, true)
  const accepted = { ...snapshot, checkedAt: 2 }
  h.controller.accept(accepted)
  expect(publishedSnapshot(h.controller)).toBe(accepted)
  expect(h.calls).toBe(0)
  expect(h.timers).toBe(0)
  h.show()
  await drain()
  expect(h.calls).toBe(1)
})

it('hidden transport failure does not restart polling and recovers when visible', async (t) => {
  const gate = deferred()
  const h = setup(t, false, n => n === 1 ? gate.promise : Promise.resolve(ok()))
  h.controller.ensure()
  h.hide()
  gate.reject(new Error('connection lost'))
  await drain()
  expect(h.controller.getSnapshot().state).toBe('error')
  expect(h.timers).toBe(0)
  h.show()
  await drain()
  expect(h.controller.getSnapshot().state).toBe('ready')
  expect(h.calls).toBe(2)
})

it('no-cwd and cancelled responses do not escape visibility gating', async (t) => {
  const results: GitSnapshotResult[] = [
    { ok: false, error: { code: 'cwd-unavailable', sessionId: 's' } },
    { ok: false, error: { code: 'cancelled' } },
    ok(),
  ]
  const h = setup(t, false, async () => {
    const next = results.shift()
    if (next === undefined) throw new Error('no scripted snapshot left')
    return next
  })
  h.controller.ensure()
  await drain()
  expect(h.controller.getSnapshot().state).toBe('no-cwd')
  h.hide()
  h.controller.ensure()
  await h.advance(120_000)
  expect(h.calls).toBe(1)
  h.show()
  await drain()
  expect(h.calls).toBe(2)
  await h.advance(60_000)
  expect(h.calls).toBe(3)
  expect(h.controller.getSnapshot().state).toBe('ready')
})

it('dispose clears visibility/timer subscriptions and ignores in-flight completion', async (t) => {
  const gate = deferred()
  const h = setup(t, false, () => gate.promise)
  h.controller.ensure()
  h.controller.resync()
  const before = h.notifications
  h.controller.dispose()
  h.hide()
  h.show()
  gate.resolve(ok())
  await drain()
  await h.advance(120_000)
  h.controller.resync()
  h.controller.accept(snapshot)
  expect(h.calls).toBe(1)
  expect(h.notifications).toBe(before)
  expect(h.timers).toBe(0)
  expect(h.eventListeners).toBe(0)
})

it('visibility source shares one DOM listener and releases it after the last controller', async (t) => {
  const h = setup(t)
  const second = new GitController(h.remote, 'other', h.visibility)
  onTestFinished(() => second.dispose())
  expect(h.eventListeners).toBe(1)
  second.dispose()
  expect(h.eventListeners).toBe(1)
  h.controller.dispose()
  expect(h.eventListeners).toBe(0)
})

it('equal fingerprints preserve business references while advancing independent query tick and sampling time', async (t) => {
  const h = setup(t, false, async n => ok({ ...snapshot, stateFingerprint: 'same', checkedAt: n }))
  const signals: GitQuerySignal[] = []
  h.controller.subscribeQueries(() => signals.push(h.controller.getQuerySignal()))
  h.controller.ensure(); await drain()
  const view = readyView(h.controller), notifications = h.notifications
  await h.advance(30_000)
  expect(h.controller.getSnapshot()).toBe(view)
  expect(publishedSnapshot(h.controller)).toBe(view.snapshot)
  expect(h.notifications).toBe(notifications)
  expect(signals.map(({ tick, sampledAt, ready }) => ({ tick, sampledAt, ready }))).toEqual([
    { tick: 1, sampledAt: 1, ready: true },
    { tick: 2, sampledAt: 2, ready: true },
  ])
})

it('multiple ensure callers do not queue a trailing refresh while the initial snapshot is loading', async (t) => {
  const gate = deferred()
  const h = setup(t, false, () => gate.promise)
  h.controller.ensure(); h.controller.ensure(); h.controller.ensure()
  expect(h.calls).toBe(1)
  gate.resolve(ok(snapshot)); await drain()
  expect(h.calls).toBe(1)
  expect(h.controller.getQuerySignal().tick).toBe(1)
  expect(h.timers).toBe(1)
})

it('legacy snapshots without fingerprints still publish every successful sample', async (t) => {
  const h = setup(t, false, async n => ok({ ...snapshot, checkedAt: n }))
  h.controller.ensure(); await drain()
  const before = h.controller.getSnapshot(), notifications = h.notifications
  await h.advance(30_000)
  expect(h.controller.getSnapshot()).not.toBe(before)
  expect(h.notifications).toBe(notifications + 1)
  expect(h.controller.getQuerySignal().tick).toBe(2)
})

it('hidden resync coalesces refreshes and advances tick only after catch-up succeeds', async (t) => {
  const h = setup(t, false, async n => ok({ ...snapshot, stateFingerprint: 'same', checkedAt: n }))
  h.controller.ensure(); await drain()
  h.hide()
  const signal = h.controller.getQuerySignal()
  h.controller.resync(); h.controller.resync()
  expect(h.controller.getQuerySignal()).toBe(signal)
  expect(signal.tick).toBe(1)
  h.show(); await drain()
  expect(h.calls).toBe(2)
  expect(h.controller.getQuerySignal()).toEqual({ tick: 2, sampledAt: 2, ready: true, root: '/fixture' })
})

it('accept invalidates an older in-flight poll without publishing its response or advancing its tick', async (t) => {
  const stale = deferred()
  const h = setup(t, false, n => n === 2 ? stale.promise : Promise.resolve(ok({ ...snapshot, stateFingerprint: 'old' })))
  h.controller.ensure(); await drain()
  void h.controller.refresh()
  const accepted: GitSnapshot = { ...snapshot, stateFingerprint: 'new', checkedAt: 3, changes: [{ path: 'new.txt', status: 'modified', staged: false, isDirectory: false }] }
  h.controller.accept(accepted)
  const view = h.controller.getSnapshot(), signal = h.controller.getQuerySignal()
  expect(signal.tick).toBe(2)
  stale.resolve(ok({ ...snapshot, stateFingerprint: 'old', checkedAt: 2 })); await drain()
  expect(h.controller.getSnapshot()).toBe(view)
  expect(h.controller.getQuerySignal()).toBe(signal)
  expect(h.calls).toBe(2)
})

it('resync during a poll ignores the old completion and emits one forced query batch for the trailing sample', async (t) => {
  const stale = deferred(), fresh = deferred()
  const h = setup(t, false, n => n === 1 ? Promise.resolve(ok(snapshot)) : n === 2 ? stale.promise : fresh.promise)
  h.controller.ensure(); await drain()
  let notifications = 0
  h.controller.subscribeQueries(() => notifications++)
  void h.controller.refresh()
  h.controller.resync(); h.controller.resync()
  stale.resolve(ok({ ...snapshot, checkedAt: 2 })); await drain()
  expect(h.calls).toBe(3)
  expect(h.controller.getQuerySignal().tick).toBe(1)
  expect(notifications).toBe(0)
  fresh.resolve(ok({ ...snapshot, checkedAt: 3 })); await drain()
  expect(h.controller.getQuerySignal()).toEqual({ tick: 2, sampledAt: 3, ready: true, root: '/fixture' })
  expect(notifications).toBe(1)
})

it('error recovery publishes one query tick and subscriptions stop after unsubscribe or dispose', async (t) => {
  // `timeout` is the business failure that reaches the controller's generic
  // error branch: not terminal, and not a cancellation.
  const h = setup(t, false, async n => n === 2 ? { ok: false, error: { code: 'timeout' } }
    : ok({ ...snapshot, stateFingerprint: 'same', checkedAt: n }))
  h.controller.ensure(); await drain()
  await h.advance(30_000)
  expect(h.controller.getQuerySignal().ready).toBe(false)
  expect(h.controller.getQuerySignal().tick).toBe(1)
  let notifications = 0
  const unsubscribe = h.controller.subscribeQueries(() => notifications++)
  await h.advance(30_000)
  expect(h.controller.getQuerySignal()).toEqual({ tick: 2, sampledAt: 3, ready: true, root: '/fixture' })
  expect(notifications).toBe(1)
  unsubscribe()
  await h.advance(30_000)
  expect(notifications).toBe(1)
  const signal = h.controller.getQuerySignal()
  h.controller.dispose(); h.controller.accept(snapshot); h.controller.resync()
  expect(h.controller.getQuerySignal()).toBe(signal)
})

for (const rejected of [false, true]) {
  it(`accept shields its snapshot and tick from an older poll ${rejected ? 'rejection' : 'failure'}`, async (t) => {
    const stale = deferred()
    const h = setup(t, false, n => n === 2 ? stale.promise : Promise.resolve(ok(snapshot)))
    h.controller.ensure(); await drain()
    void h.controller.refresh()
    h.controller.accept({ ...snapshot, checkedAt: 3 })
    const view = h.controller.getSnapshot(), signal = h.controller.getQuerySignal()
    if (rejected) stale.reject(new Error('old connection failed'))
    else stale.resolve({ ok: false, error: { code: 'timeout' } })
    await drain()
    expect(h.controller.getSnapshot()).toBe(view)
    expect(h.controller.getQuerySignal()).toBe(signal)
  })
}

it('resync after accept still fetches a fresh sample after the superseded poll settles', async (t) => {
  const stale = deferred(), fresh = deferred()
  const h = setup(t, false, n => n === 1 ? Promise.resolve(ok(snapshot)) : n === 2 ? stale.promise : fresh.promise)
  h.controller.ensure(); await drain()
  void h.controller.refresh()
  h.controller.resync()
  h.controller.accept({ ...snapshot, checkedAt: 2 })
  expect(h.controller.getQuerySignal().tick).toBe(2)
  h.controller.resync()
  stale.resolve(ok(snapshot)); await drain()
  expect(h.calls).toBe(3)
  expect(h.controller.getQuerySignal().tick).toBe(2)
  fresh.resolve(ok({ ...snapshot, checkedAt: 3 })); await drain()
  expect(h.controller.getQuerySignal()).toEqual({ tick: 3, sampledAt: 3, ready: true, root: '/fixture' })
})

it('business and query listeners observe one atomically updated view and signal on root change', async (t) => {
  const h = setup(t)
  h.controller.ensure(); await drain()
  const observed: Array<[string, string | null, number]> = []
  const read = () => observed.push([
    publishedSnapshot(h.controller).root, h.controller.getQuerySignal().root, h.controller.getQuerySignal().tick,
  ])
  h.controller.subscribe(read)
  h.controller.subscribeQueries(read)
  h.controller.accept({ ...snapshot, root: '/other', checkedAt: 2 })
  expect(observed).toEqual([['/other', '/other', 2], ['/other', '/other', 2]])
})

it('visibility source without document remains visible and subscribes safely', () => {
  const source = createVisibilitySource(() => undefined)
  expect(source.isVisible()).toBe(true)
  const unsubscribe = source.subscribe(() => expect.fail('no DOM events'))
  unsubscribe()
  unsubscribe()
})
