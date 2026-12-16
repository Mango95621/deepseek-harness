/**
 * The GitController's failure outcomes, repository switching, and teardown.
 *
 * Each host failure has its own view: a checkout outside a repository keeps the
 * pill and can say why, a missing git degrades to the file browser with the
 * filesystem probe's verdict, an invalid repository carries whether the refusal
 * could have been a door that never answered, and a transport break is not a
 * statement about the repository at all — the last good sample stays on screen,
 * flagged, and only a session with nothing read yet reports the failure.
 *
 * Switching checkouts is the other half: the sample of a checkout read before
 * is republished at once (a page turn, not a wait), a switch drops the read it
 * supersedes, and the per-checkout cache is bounded — the ninth checkout drops
 * the first, so a workspace that wanders cannot pin every change list it saw.
 */
import { expect, it, onTestFinished } from 'vitest'

import { GitController, createVisibilitySource } from '../src/client/testkit.ts'
import type { GitPanelRemote } from '../src/client/rpc.ts'
import type { VisibilitySource } from '../src/client/visibility.ts'
import type { GitSnapshot, GitSnapshotResult, MarkerStyle } from '../src/types.ts'

/** A failure code outside `GitFailure`: the host's fallback answers, which the
 * controller's last branch reads as they arrived. */
interface WireFailure {
  readonly ok: false
  readonly error: {
    readonly code: string
    readonly detail?: string
    readonly cwd?: string
    readonly showInputPill?: boolean
    readonly isGitRepo?: boolean
    readonly unverified?: true
  }
  readonly markerStyle?: MarkerStyle
}

/** What one snapshot call may answer. */
type SnapshotReply = GitSnapshotResult | WireFailure

/** The reply for call N, either way. */
type Response = (call: number) => SnapshotReply | Promise<SnapshotReply>

/** One scheduled timer, as the patched globals record it. */
interface Timer {
  readonly at: number
  readonly fn: () => void
}

const snapshot = (overrides: Partial<GitSnapshot> = {}): GitSnapshot => ({
  root: '/fixture',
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
  checkedAt: 1,
  stateFingerprint: 'same',
  ...overrides,
})
const ok = (value: GitSnapshot = snapshot()): GitSnapshotResult => ({ ok: true, value })
const drain = async (): Promise<void> => { for (let i = 0; i < 40; i++) await Promise.resolve() }

/**
 * A controller on patched timers and a test-visible DOM, so polling and
 * visibility are driven by the test rather than by the wall clock.
 * @param options.response - the reply for call N.
 * @param options.visibility - a stand-in source instead of the DOM one.
 * @param options.repo - the checkout the controller starts on.
 */
function setup(options: { response?: Response; repo?: string; visibility?: VisibilitySource } = {}) {
  let now = 0
  let id = 0
  let calls = 0
  let notifications = 0
  const requests: { repo?: string; repoRoot?: string; fullChanges?: boolean }[] = []
  const timers = new Map<number, Timer>()
  const originalSet = globalThis.setTimeout
  const originalClear = globalThis.clearTimeout
  // Patched through `defineProperty`: this double takes the callbacks the plugin
  // schedules, which is narrower than the global's own handler type.
  Object.defineProperty(globalThis, 'setTimeout', {
    value: (fn: () => void, delay = 0): number => {
      const timer = ++id
      timers.set(timer, { at: now + delay, fn })
      return timer
    },
    configurable: true,
    writable: true,
  })
  Object.defineProperty(globalThis, 'clearTimeout', {
    value: (timer: number): void => { timers.delete(timer) },
    configurable: true,
    writable: true,
  })
  const dom = { hidden: false }
  const events = new Set<() => void>()
  const visibility = options.visibility ?? createVisibilitySource(() => ({
    hidden: dom.hidden,
    addEventListener: (_type, listener) => { events.add(listener) },
    removeEventListener: (_type, listener) => { events.delete(listener) },
  }))
  const response = options.response ?? (() => ok())
  const unused = (): never => { throw new Error('unexpected remote call') }
  const remote: GitPanelRemote = {
    // The host's failure codes are wider than `GitSnapshotResult`; `rpc.ts`
    // widens its own replies through this face the same way.
    snapshot: async (request) => {
      calls += 1
      requests.push(request)
      return await response(calls) as GitSnapshotResult
    },
    run: unused,
    query: unused,
    suggest: unused,
    version: unused,
    openFile: unused,
    writeFile: unused,
  }
  const controller = new GitController(remote, 's', visibility, options.repo)
  controller.subscribe(() => { notifications += 1 })
  onTestFinished(() => {
    controller.dispose()
    globalThis.setTimeout = originalSet
    globalThis.clearTimeout = originalClear
  })
  return {
    controller,
    requests,
    get calls() { return calls },
    get notifications() { return notifications },
    get timers() { return timers.size },
    /** Deliver a DOM visibility notification to every subscribed source. */
    notify() { for (const listener of [...events]) listener() },
    /** Run every timer due within `ms`, awaiting the work each one starts. */
    async advance(ms: number) {
      const end = now + ms
      for (;;) {
        const next = [...timers.entries()].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
        if (next === undefined) break
        now = next[1].at
        timers.delete(next[0])
        next[1].fn()
        await drain()
      }
      now = end
    },
  }
}

it('a checkout outside a repository carries its cwd and pill preference, or neither', async () => {
  const bare = setup({ response: () => ({ ok: false, error: { code: 'not-a-git-repo' } }) })
  bare.controller.ensure()
  await drain()
  expect(bare.controller.getSnapshot()).toEqual({ state: 'error', error: { code: 'not-a-git-repo' } })

  const located = setup({
    response: () => ({ ok: false, error: { code: 'not-a-git-repo', cwd: '/work', showInputPill: false }, markerStyle: 'plain' }),
  })
  located.controller.ensure()
  await drain()
  expect(located.controller.getSnapshot(), 'an explicit off is not the same as an absent preference').toEqual({
    state: 'error', error: { code: 'not-a-git-repo', cwd: '/work', showInputPill: false, markerStyle: 'plain' },
  })
})

it('a missing git degrades with the probe verdict that decides the notice', async () => {
  const plain = setup({ response: () => ({ ok: false, error: { code: 'git-unavailable', detail: 'spawn failed' } }) })
  plain.controller.ensure()
  await drain()
  expect(plain.controller.getSnapshot()).toEqual({ state: 'error', error: { code: 'git-unavailable', detail: 'spawn failed' } })

  const probed = setup({
    response: () => ({ ok: false, error: { code: 'git-unavailable', detail: 'spawn failed', cwd: '/work', isGitRepo: true }, markerStyle: 'color' }),
  })
  probed.controller.ensure()
  await drain()
  expect(probed.controller.getSnapshot(), 'inside a repository the notice is shown, outside it is not').toEqual({
    state: 'error', error: { code: 'git-unavailable', detail: 'spawn failed', cwd: '/work', isGitRepo: true, markerStyle: 'color' },
  })

  // The optional facts are optional on the wire too: a degraded host that names
  // the code alone must still produce a view the panel can render.
  const terse = setup({ response: () => ({ ok: false, error: { code: 'git-unavailable' } }) })
  terse.controller.ensure()
  await drain()
  expect(terse.controller.getSnapshot()).toEqual({ state: 'error', error: { code: 'git-unavailable' } })
})

it('an invalid repository keeps the remembered pick only while the refusal could be temporary', async () => {
  const unverified = setup({ response: () => ({ ok: false, error: { code: 'invalid-repo', unverified: true }, markerStyle: 'pill' }) })
  unverified.controller.ensure()
  await drain()
  expect(unverified.controller.getSnapshot()).toEqual({
    state: 'error', error: { code: 'invalid-repo', unverified: true, markerStyle: 'pill' },
  })

  const definitive = setup({ response: () => ({ ok: false, error: { code: 'invalid-repo' } }) })
  definitive.controller.ensure()
  await drain()
  expect(definitive.controller.getSnapshot()).toEqual({ state: 'error', error: { code: 'invalid-repo' } })
})

it('an unnamed host failure still reaches the panel, with whatever detail it sent', async () => {
  const detailed = setup({ response: () => ({ ok: false, error: { code: 'git-error', detail: 'boom' }, markerStyle: 'off' }) })
  detailed.controller.ensure()
  await drain()
  expect(detailed.controller.getSnapshot()).toEqual({ state: 'error', error: { code: 'git-error', detail: 'boom', markerStyle: 'off' } })

  const plain = setup({ response: () => ({ ok: false, error: { code: 'git-error' } }) })
  plain.controller.ensure()
  await drain()
  expect(plain.controller.getSnapshot()).toEqual({ state: 'error', error: { code: 'git-error' } })
})

it('a transport break keeps the last good sample flagged, and reports itself when nothing was read', async () => {
  const never = setup({ response: () => ({ ok: false, error: { code: 'transport' } }) })
  never.controller.ensure()
  await drain()
  expect(never.controller.getSnapshot(), 'there is nothing to keep on screen').toEqual({ state: 'error', error: { code: 'transport' } })

  const broken = setup({ response: call => call === 1 ? ok(snapshot({ root: '/kept' })) : { ok: false, error: { code: 'transport' } } })
  broken.controller.ensure()
  await drain()
  expect(broken.controller.getSnapshot().state).toBe('ready')
  await broken.advance(30_000)
  const flagged = broken.controller.getSnapshot()
  expect(flagged.state === 'ready' && flagged.stale, 'the sample is the last good read, flagged').toBe(true)
  expect(flagged.state === 'ready' && flagged.snapshot.root).toBe('/kept')

  const notified = broken.notifications
  await broken.advance(30_000)
  expect(broken.controller.getSnapshot(), 'a second failed tick republishes the same flagged view').toBe(flagged)
  expect(broken.notifications, 'so the panel is not rerendered again').toBe(notified)
})

it('a thrown read is reported like a transport break, with the throw as its detail', async () => {
  const failure = setup({ response: () => { throw new Error('socket closed') } })
  failure.controller.ensure()
  await drain()
  expect(failure.controller.getSnapshot()).toEqual({ state: 'error', error: { code: 'transport', detail: 'socket closed' } })

  const thrownString = setup({ response: () => { throw 'socket closed' } })
  thrownString.controller.ensure()
  await drain()
  expect(thrownString.controller.getSnapshot(), 'a rejection that is not an Error still names what happened').toEqual({
    state: 'error', error: { code: 'transport', detail: 'socket closed' },
  })

  const kept = setup({ response: (call) => { if (call === 1) return ok(snapshot({ root: '/kept' })); throw new Error('socket closed') } })
  kept.controller.ensure()
  await drain()
  await kept.advance(30_000)
  const view = kept.controller.getSnapshot()
  expect(view.state === 'ready' && view.stale, 'a good read already exists, so the panes keep working').toBe(true)
})

it('a host that reports no polling interval falls back to the default cadence', async () => {
  const h = setup({ response: () => ok(snapshot({ refreshIntervalMs: 0 })) })
  h.controller.ensure()
  await drain()
  expect(h.calls).toBe(1)
  await h.advance(29_999)
  expect(h.calls, 'the default interval is a cadence, not a stop').toBe(1)
  await h.advance(1)
  expect(h.calls).toBe(2)
})

it('a checkout no relative selector reaches rides the sample as its absolute root', async () => {
  // The host refuses an absolute path in `repo` by design, so a selection the
  // list states by its absolute root has to reach the sample in the field that
  // admits one (ADR-0048).
  const root = String.raw`\\10.10.30.6\work\app`
  const h = setup({ repo: root, response: () => ok(snapshot({ root })) })
  h.controller.ensure()
  await drain()
  expect(h.requests[0]).toEqual({ sessionId: 's', repoRoot: root })
  expect(h.requests[0]?.repo, 'never as a relative selector').toBe(undefined)
})

it('a checkout read before is republished at once when it is selected again', async () => {
  const h = setup({ response: call => ok(snapshot({ root: `/repo-${call}`, checkedAt: call })) })
  h.controller.ensure()
  await drain()
  await h.controller.setRepo('nested/other')
  await drain()
  expect(h.controller.getRepo()).toBe('nested/other')
  expect(h.requests[h.requests.length - 1], 'the checkout rides every sample request').toEqual({ sessionId: 's', repo: 'nested/other' })

  const calibrating = h.controller.setRepo('')
  const replayed = h.controller.getSnapshot()
  expect(replayed.state === 'ready' && replayed.snapshot.root, 'the remembered sample is published before the read').toBe('/repo-1')
  await calibrating
  await drain()
  const calibrated = h.controller.getSnapshot()
  expect(calibrated.state === 'ready' && calibrated.snapshot.root, 'the calibrating read then proves it').toBe('/repo-3')
  expect(h.requests[h.requests.length - 1], 'the cwd checkout needs no tag').toEqual({ sessionId: 's' })
})

it('the checkout cache keeps the last eight, so a wandering workspace pays one read', async () => {
  const h = setup({ response: call => ok(snapshot({ root: `/repo-${call}`, checkedAt: call })) })
  for (let i = 1; i <= 9; i++) {
    await h.controller.setRepo(`repo-${i}`)
    await drain()
  }
  const evicted = h.controller.setRepo('repo-1')
  const beforeRead = h.controller.getSnapshot()
  expect(beforeRead.state === 'ready' && beforeRead.snapshot.root, 'the oldest checkout is no longer remembered').toBe('/repo-9')
  await evicted
  await drain()

  const recalibrating = h.controller.setRepo('repo-9')
  const kept = h.controller.getSnapshot()
  expect(kept.state === 'ready' && kept.snapshot.root, 'the newest checkouts still replay').toBe('/repo-9')
  await recalibrating
})

it('selecting the checkout the controller already follows is a no-op', async () => {
  const h = setup({ repo: 'nested' })
  h.controller.ensure()
  await drain()
  const before = h.calls
  await h.controller.setRepo('nested')
  expect(h.calls, 'no read is issued for the same checkout').toBe(before)
})

it('a switch drops the read it supersedes instead of queueing behind it', async () => {
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => { release = resolve })
  const h = setup({
    response: async (call) => { if (call === 1) await gate; return ok(snapshot({ root: `/repo-${call}`, checkedAt: call })) },
  })
  h.controller.ensure()
  const switched = h.controller.setRepo('other')
  release()
  await switched
  await drain()
  const view = h.controller.getSnapshot()
  expect(view.state === 'ready' && view.snapshot.root, 'the abandoned read cannot publish').toBe('/repo-2')
  expect(h.calls, 'and it is not followed by a queued third read').toBe(2)
})

it('expand-all asks the host for the complete change list on every later sample', async () => {
  const h = setup({ response: call => ok(snapshot({ checkedAt: call })) })
  h.controller.ensure()
  await drain()
  expect(h.requests[0], 'a normal sample takes the host slice').toEqual({ sessionId: 's' })

  await h.controller.setFullChanges(true)
  await drain()
  expect(h.requests[1], 'the mode rides the request').toEqual({ sessionId: 's', fullChanges: true })
  await h.advance(30_000)
  expect(h.requests[2], 'and every poll after it').toEqual({ sessionId: 's', fullChanges: true })
})

it('a disposed controller ignores late work, late notifications, and every entry point', async () => {
  const listeners = new Set<() => void>()
  // A source whose unsubscribe cannot reach a notification already queued on
  // it: the controller, not the source, must refuse to publish after disposal.
  const stubborn: VisibilitySource = {
    subscribe: (listener: () => void) => { listeners.add(listener); return () => {} },
    isVisible: () => true,
  }
  const h = setup({ visibility: stubborn })
  h.controller.ensure()
  await drain()
  const notifications = h.notifications
  h.controller.dispose()
  for (const listener of [...listeners]) listener()
  expect(h.notifications, 'a disposed controller never publishes').toBe(notifications)

  const calls = h.calls
  await h.controller.refresh()
  await h.controller.refreshRepo()
  await h.controller.setFullChanges(true)
  await h.controller.setRepo('elsewhere')
  expect(h.calls, 'every entry point is already settled').toBe(calls)
  expect(h.controller.getSnapshot(), 'the view it had is the view it keeps').toEqual({ state: 'ready', snapshot: snapshot() })
  expect(h.timers).toBe(0)
})
