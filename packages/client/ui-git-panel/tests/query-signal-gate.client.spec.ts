/**
 * useControllerQueryGate / useControllerQuerySignal: what a query leaf is
 * allowed to read, and when.
 *
 * The gate is the panel's answer to "may this surface query now", so the
 * promises are: an inactive surface is gated even while its controller holds a
 * ready signal, a surface whose controller has published nothing yet is gated,
 * a signal sampled for another checkout is gated (a store notification can
 * render a leaf before its parent supplies the new root), the query key always
 * names the sampled root and tick so a query can never be paired with the wrong
 * checkout, and activation reads the controller synchronously instead of
 * waiting for the subscription effect, which is the gap that would otherwise let
 * an old hidden key query once more.
 */
import { expect, it, onTestFinished } from 'vitest'

import { mount } from './hook-harness.ts'
import { GitController, useControllerQueryGate, useControllerQuerySignal } from '../src/client/hookkit.ts'
import type { GitPanelRemote } from '../src/client/rpc.ts'
import type { GitSnapshot } from '../src/types.ts'
import type { VisibilitySource } from '../src/client/visibility.ts'

/** The query signal a controller publishes before any sample has arrived. */
const COLD = { tick: 0, sampledAt: 0, ready: false, root: null }

/** A complete snapshot; these cases read only the fields they set. */
function snapshotFixture (overrides: Partial<GitSnapshot> = {}): GitSnapshot {
  return {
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
    hasUpstream: true,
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
  }
}

/** A page that is always visible; the controller polls while it is. */
const visiblePage: VisibilitySource = { isVisible: () => true, subscribe: () => () => {} }

const drain = async (): Promise<void> => { for (let i = 0; i < 30; i++) await Promise.resolve() }

let nextSession = 0

/** A controller whose only exercised endpoint is `snapshot`. */
function coldController (root: string): GitController {
  const unused = (): never => { throw new Error('unexpected remote call') }
  const remote: GitPanelRemote = {
    snapshot: async () => ({ ok: true, value: snapshotFixture({ root, checkedAt: 1, stateFingerprint: 'stable' }) }),
    run: unused,
    query: unused,
    suggest: unused,
    version: unused,
    openFile: unused,
    writeFile: unused,
  }
  const controller = new GitController(remote, `query-gate-${++nextSession}`, visiblePage)
  onTestFinished(() => controller.dispose())
  return controller
}

/** A controller that has published one ready sample for `root`. */
async function readyController (root: string): Promise<GitController> {
  const controller = coldController(root)
  controller.ensure()
  await drain()
  return controller
}

it('an inactive surface is gated even with a ready signal', async () => {
  const controller = await readyController('/repo')
  const driver = mount(() => useControllerQueryGate(controller, false, '/repo'))
  onTestFinished(() => driver.unmount())
  expect(driver.value.signal.root).toBe('/repo')
  expect(driver.value.signal.ready).toBe(true)
  expect(driver.value.queryVisible, 'a hidden surface must not query').toBe(false)
})

it('a surface whose controller has published nothing is gated', () => {
  const controller = coldController('/repo')
  const driver = mount(() => useControllerQueryGate(controller, true, '/repo'))
  onTestFinished(() => driver.unmount())
  expect(driver.value.signal.ready).toBe(false)
  expect(driver.value.queryVisible).toBe(false)
})

it('a signal sampled for another checkout is gated', async () => {
  // The leaf can render one commit before its parent supplies the new root.
  const controller = await readyController('/repo')
  const driver = mount(() => useControllerQueryGate(controller, true, '/other'))
  onTestFinished(() => driver.unmount())
  expect(driver.value.signal.root).toBe('/repo')
  expect(driver.value.queryVisible, 'the sampled checkout is not the expected one').toBe(false)
  expect(driver.value.queryKey, 'the key still names what was actually sampled').toEqual(['/repo', driver.value.signal.tick])
})

it('an active surface on the sampled, expected checkout is let through', async () => {
  const controller = await readyController('/repo')
  const driver = mount(() => useControllerQueryGate(controller, true, '/repo'))
  onTestFinished(() => driver.unmount())
  expect(driver.value.queryVisible).toBe(true)
  expect(driver.value.queryKey).toEqual(['/repo', 1])
})

it('a new sample advances the query key', async () => {
  const controller = await readyController('/repo')
  const driver = mount(() => useControllerQueryGate(controller, true, '/repo'))
  onTestFinished(() => driver.unmount())
  const before = driver.value.queryKey
  controller.accept(snapshotFixture({ root: '/repo', checkedAt: 2, stateFingerprint: 'changed' }))
  driver.rerender()
  expect(driver.value.queryKey).not.toEqual(before)
  expect(driver.value.queryKey).toEqual(['/repo', 2])
  expect(driver.value.queryVisible).toBe(true)
})

it('activation reads the controller synchronously, before the effect subscribes', async () => {
  const controller = await readyController('/repo')
  let visible = false
  const driver = mount(() => useControllerQuerySignal(controller, visible))
  onTestFinished(() => driver.unmount())
  const sampled = driver.value
  expect(sampled.ready).toBe(true)
  // Hidden: the surface keeps the signal it sampled and does not follow the
  // controller (no subscription while inactive).
  controller.accept(snapshotFixture({ root: '/repo', checkedAt: 9, stateFingerprint: 'later' }))
  driver.rerender()
  expect(driver.value).toBe(sampled)
  // The render that activates reads the live signal, so an old hidden key can
  // never query once more before the subscription effect catches up.
  visible = true
  driver.rerender()
  expect(driver.value).toEqual(controller.getQuerySignal())
  expect(driver.value.sampledAt).toBe(9)
})

it('an activated surface with no controller answers the cold signal', () => {
  const driver = mount(() => useControllerQuerySignal(undefined, true))
  onTestFinished(() => driver.unmount())
  expect(driver.value).toEqual(COLD)
})

it('a surface mounted without a controller starts cold', () => {
  const driver = mount(() => useControllerQuerySignal(undefined, false))
  onTestFinished(() => driver.unmount())
  expect(driver.value).toEqual(COLD)
})

it('a controller that disappears while hidden resets the signal to cold', async () => {
  const controller = await readyController('/repo')
  let current: GitController | undefined = controller
  const driver = mount(() => useControllerQuerySignal(current, false))
  onTestFinished(() => driver.unmount())
  expect(driver.value.ready).toBe(true)
  current = undefined
  driver.rerender()
  driver.rerender()
  expect(driver.value, 'a surface whose session is gone must query nothing').toEqual(COLD)
})

it('a hidden surface subscribes to nothing and keeps what it sampled', async () => {
  const controller = await readyController('/repo')
  let subscribers = 0
  const subscribe = controller.subscribeQueries.bind(controller)
  controller.subscribeQueries = (listener) => {
    subscribers++
    const off = subscribe(listener)
    return () => { subscribers--; off() }
  }
  const driver = mount(() => useControllerQuerySignal(controller, false))
  onTestFinished(() => driver.unmount())
  expect(subscribers).toBe(0)
  controller.accept(snapshotFixture({ root: '/repo', checkedAt: 9, stateFingerprint: 'later' }))
  driver.rerender()
  expect(driver.value.sampledAt, 'a hidden leaf is not woken by a sample').toBe(1)
  expect(subscribers).toBe(0)
})
