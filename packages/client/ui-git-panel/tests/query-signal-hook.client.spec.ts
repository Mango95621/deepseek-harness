import { expect, it, onTestFinished } from 'vitest'

import { mount } from './hook-harness.ts'
import { GitController, useControllerQuerySignal } from '../src/client/hookkit.ts'
import type { GitPanelRemote } from '../src/client/rpc.ts'
import type { GitSnapshot } from '../src/types.ts'
import type { VisibilitySource } from '../src/client/visibility.ts'

/** A complete snapshot; the suites here read only the fields they set. */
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

const value = snapshotFixture()
const visiblePage: VisibilitySource = { isVisible: () => true, subscribe: () => () => {} }
const drain = async (): Promise<void> => { for (let i = 0; i < 30; i++) await Promise.resolve() }

/** Only `snapshot` is exercised; the controller's other endpoints never run here. */
function remote (root: string): GitPanelRemote {
  const unused = (): never => { throw new Error('unexpected remote call') }
  return {
    snapshot: async () => ({ ok: true, value: snapshotFixture({ root }) }),
    run: unused,
    query: unused,
    suggest: unused,
    version: unused,
    openFile: unused,
    writeFile: unused,
  }
}

function fixture (root = '/fixture') {
  const controller = new GitController(remote(root), 's', visiblePage)
  let subscribers = 0
  const subscribe = controller.subscribeQueries.bind(controller)
  controller.subscribeQueries = (fn) => {
    subscribers++
    const off = subscribe(fn)
    return () => { subscribers--; off() }
  }
  onTestFinished(() => controller.dispose())
  return { controller, get subscribers () { return subscribers } }
}

it('query hook subscribes only while enabled and activation consumes the latest signal', async () => {
  const f = fixture()
  let enabled = false
  const h = mount(() => useControllerQuerySignal(f.controller, enabled))
  onTestFinished(() => h.unmount())
  f.controller.ensure(); await drain(); await h.settle()
  expect(f.subscribers).toBe(0)
  enabled = true; h.rerender()
  expect(f.subscribers).toBe(1)
  expect(h.value.tick).toBe(1)
  expect(h.value.ready).toBe(true)
  enabled = false; h.rerender()
  expect(f.subscribers).toBe(0)
  f.controller.accept({ ...value, checkedAt: 2 })
  enabled = true; h.rerender()
  expect(h.value.sampledAt).toBe(2)
  expect(h.value.tick).toBe(2)
  expect(f.subscribers).toBe(1)
  enabled = false; h.rerender()
  expect(f.subscribers).toBe(0)
})

it('a query notification schedules a leaf render without manual rerender or settle', async () => {
  const f = fixture()
  f.controller.ensure(); await drain()
  let renders = 0
  const h = mount(() => {
    renders++
    return useControllerQuerySignal(f.controller, true)
  }, { autoRender: true })
  onTestFinished(() => h.unmount())
  const before = renders
  f.controller.accept({ ...value, checkedAt: 7 })
  await drain()
  expect(renders).toBe(before + 1)
  expect(h.value.sampledAt).toBe(7)
  expect(h.value.tick).toBe(2)
  h.unmount()
  f.controller.accept({ ...value, checkedAt: 8 })
  await drain()
  expect(renders, 'unmounted subscribers do not render').toBe(before + 1)
})

it('query hook reads the new controller synchronously on session switch', async () => {
  const old = fixture('/old'), next = fixture('/next')
  old.controller.ensure(); next.controller.ensure(); await drain()
  let controller: GitController | undefined = old.controller
  const h = mount(() => useControllerQuerySignal(controller, true))
  onTestFinished(() => h.unmount())
  expect(h.value.root).toBe('/old')
  controller = next.controller; h.rerender()
  expect(h.value.root).toBe('/next')
  expect(old.subscribers).toBe(0)
  expect(next.subscribers).toBe(1)
  controller = undefined; h.rerender()
  expect(h.value.ready).toBe(false)
  expect(h.value.root).toBe(null)
  expect(next.subscribers).toBe(0)
})

it('query hook closes the render-to-subscribe gap without leaking listeners', async () => {
  const f = fixture()
  f.controller.ensure(); await drain()
  const subscribe = f.controller.subscribeQueries.bind(f.controller)
  let injected = false
  f.controller.subscribeQueries = (fn) => {
    if (!injected) {
      injected = true
      f.controller.accept({ ...value, checkedAt: 99 })
    }
    return subscribe(fn)
  }
  const h = mount(() => useControllerQuerySignal(f.controller, true), { autoRender: true })
  await drain()
  expect(h.value.sampledAt).toBe(99)
  expect(h.value.tick).toBe(2)
  expect(f.subscribers).toBe(1)
  h.unmount()
  expect(f.subscribers).toBe(0)
})
