// @vitest-environment jsdom
/**
 * usePillMenu: the input-bar pill's context menu.
 *
 * The pill is what opens the panel, so it cannot resolve through the panel's
 * owner: it registers its own owner under its instance id, and the target it
 * captures names that id. These cases pin the two promises that shape it — the
 * menu speaks for the checkout the pill shows right now (another session or
 * repository under an open menu empties it), and the remote check reports
 * through the platform toast, once per checkout at a time.
 *
 * The platform's `useContextMenu` arrives as an injected prop factory; the
 * stand-in captures the target it is handed and answers the same way the real
 * one does (the target is evaluated when the gesture runs).
 */
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ClientCtx } from '../src/client/rpc.ts'
import type { ContextMenusService, MenuAction, MenuTriggerHandlers, UseContextMenu } from '../src/client/menu-types.ts'
import type { GitMenuValue, PillTargetValue } from '../src/client/menu-owners.ts'
import { MENU_KIND, menuOwner } from '../src/client/menu-owners.ts'
import { controllerFor, disposeAll } from '../src/client/registry.ts'
import type { GitSnapshot } from '../src/client/types.ts'
import type { GitKey } from '../src/client/locales.ts'
import { usePillMenu, type PillSample } from '../src/client/use-pill-menu.ts'

const t = (key: GitKey): string => key

interface Notice {
  readonly text: string
  readonly success: boolean | undefined
}

/** A checkout sample the pill can show, with a remote worth asking about. */
const sample = (overrides: Partial<PillSample> = {}): PillSample =>
  ({ root: '/repo', branch: 'main', remote: true, ...overrides })

/** A snapshot the controller can publish, as an action's answer carries it. */
const snapshot = (): GitSnapshot => ({
  root: '/repo', branch: 'main', head: 'abc1234', unborn: false, dirty: false,
  staged: 0, modified: 0, untracked: 0, ahead: 0, behind: 0, hasUpstream: true,
  remote: { name: 'origin', url: 'https://example.invalid/repo.git', webUrl: null, host: null, hostKind: 'other' },
  lastCommit: null, changes: [], truncated: false,
  stats: {
    fileCount: 0, staged: 0, modified: 0, untracked: 0, insertions: 0, deletions: 0,
    lastChangeAt: null, headCommittedAt: null, partial: false,
  },
  refreshIntervalMs: 0, showInputPill: true, defaultDiffView: 'split', graphStyle: 'compact', fontDelta: 0,
  suggestEnabled: false, checkedAt: 1,
})

interface Harness {
  readonly notices: Notice[]
  readonly runs: unknown[]
  readonly openTabs: Array<'overview' | 'changes' | 'files'>
  readonly ctx: ClientCtx
  readonly useContextMenu: UseContextMenu | undefined
  /** The target the platform was handed, as it would be at gesture time. */
  target(): { readonly kind: string; readonly value: PillTargetValue }
}

function harness (options: { readonly menu?: boolean; readonly run?: unknown } = {}): Harness {
  const notices: Notice[] = []
  const runs: unknown[] = []
  const openTabs: Array<'overview' | 'changes' | 'files'> = []
  const menus: ContextMenusService = {
    register: () => () => {},
    resolve: () => { throw new Error('the pill registers no resolvable target') },
    notify: (text, success) => { notices.push({ text, success }) },
    close: () => {},
  }
  const ctx: ClientCtx = {
    get: (key: string) => {
      if (key === 'contextMenus') return menus
      if (key !== 'connection') return undefined
      return {
        rpc: {
          call: (_channel: string, endpoint: string, payload: unknown) => {
            if (endpoint === 'dbGitPanel/run') runs.push((payload as { args: { request: unknown } }).args.request)
            return Promise.resolve(options.run ?? { ok: false, error: { code: 'git-error', message: 'no remote' } })
          },
        },
      }
    },
    effect () {}, on () {}, inject () {},
    slots: { inject () {}, register () {} },
    locale: { register () {}, bind: () => (key: string) => key },
  }
  let captured: { kind: string; value: PillTargetValue } | undefined
  const useContextMenu: UseContextMenu = () => ({
    getTriggerProps: (target): MenuTriggerHandlers & { 'data-menu': string } => {
      if (target !== undefined) captured = (typeof target === 'function' ? target() : target) as { kind: string; value: PillTargetValue }
      return { 'data-menu': 'pill' }
    },
  })
  return {
    notices, runs, openTabs, ctx,
    useContextMenu: options.menu === false ? undefined : useContextMenu,
    target: () => {
      if (captured === undefined) throw new Error('the platform was handed no target')
      return captured
    },
  }
}

function mountPill (h: Harness, overrides: { readonly sessionId?: string | undefined; readonly sample?: PillSample | null } = {}) {
  return renderHook(() => usePillMenu({
    ctx: h.ctx,
    t,
    sessionId: 'sessionId' in overrides ? overrides.sessionId : 'sess',
    useContextMenu: h.useContextMenu,
    sample: 'sample' in overrides ? (overrides.sample ?? null) : sample(),
    openTab: (tab) => { h.openTabs.push(tab) },
  }))
}

/** The actions the registered owner offers for one captured target. */
const ownFor = (target: { readonly value: PillTargetValue }, value: GitMenuValue = target.value): readonly MenuAction[] => {
  const owner = menuOwner(target.value.owner)
  if (owner === undefined) throw new Error('no owner was registered for the pill')
  return owner.own(MENU_KIND.pill, value)
}

const idsOf = (actions: readonly MenuAction[]): string[] => actions.map(action => action.id)

beforeEach(() => { vi.useFakeTimers() })

afterEach(() => {
  cleanup()
  disposeAll()
  vi.useRealTimers()
})

it('a pill without a session or without the menu package hands its button nothing', () => {
  const noSession = harness()
  expect(mountPill(noSession, { sessionId: undefined }).result.current, 'the pill cannot raise a menu yet').toEqual({})
  expect(menuOwner, 'and registers no owner').toBeTypeOf('function')

  const noMenus = harness({ menu: false })
  const withoutPackage = mountPill(noMenus)
  expect(withoutPackage.result.current, 'a host without the menu package keeps the native menu').toEqual({})
})

it('the pill binds a target that names its own owner, session and sample', () => {
  const h = harness()
  const { result, rerender } = mountPill(h)
  expect(result.current, 'the platform props are handed through').toEqual({ 'data-menu': 'pill' })

  const target = h.target()
  expect(target.kind).toBe(MENU_KIND.pill)
  expect(target.value.sessionId).toBe('sess')
  expect(target.value.owner, 'the owner is the pill instance, not the panel').toBeTypeOf('string')
  expect(target.value.root).toBe('/repo')
  expect(target.value.branch).toBe('main')
  expect(target.value.repo, 'the pill mirrors the session controller').toBe(controllerFor('sess').getRepo())

  // The target is read at gesture time, so a sample that arrives later is what
  // the menu speaks for.
  const h2 = harness()
  const gated = renderHook((props: { sample: PillSample | null }) => usePillMenu({
    ctx: h2.ctx, t, sessionId: 'sess', useContextMenu: h2.useContextMenu,
    sample: props.sample, openTab: (tab) => { h2.openTabs.push(tab) },
  }), { initialProps: { sample: null as PillSample | null } })
  expect(h2.target().value.root, 'a pill with no sample claims no root').toBe('')
  expect(h2.target().value.branch).toBe(null)
  gated.rerender({ sample: sample({ root: '/other', branch: null }) })
  expect(h2.target().value.root).toBe('/other')
  expect(h2.target().value.branch).toBe(null)
  void rerender
})

it('the observer follows the session controller and is empty until it has a sample', () => {
  const h = harness()
  mountPill(h)
  const owner = menuOwner(h.target().value.owner)
  expect(owner?.observe(), 'a cold controller has nothing to follow').toEqual([])

  controllerFor('sess').accept(snapshot())
  expect(owner?.observe(), 'a ready controller is what an open menu follows').toEqual([controllerFor('sess')])
})

it('the pill offers its pages, its answers and the remote check for the checkout it shows', async () => {
  const h = harness()
  mountPill(h)
  const actions = ownFor(h.target())
  expect(idsOf(actions)).toEqual(['open-overview', 'open-changes', 'open-files', 'copy-branch', 'copy-root', 'fetch-remote'])
  expect(actions.every(action => action.label.length > 0), 'every entry is labelled').toBe(true)

  actions.find(action => action.id === 'open-changes')?.run?.()
  expect(h.openTabs).toEqual(['changes'])

  const fetch = actions.find(action => action.id === 'fetch-remote')
  await act(async () => { await fetch?.run?.() })
  expect(h.runs, 'the check runs for the checkout the pill shows').toEqual([{ sessionId: 'sess', action: { kind: 'fetch' } }])
  expect(h.notices, 'the answer is reported where a dismissed popup cannot hide it').toEqual([
    { text: 'no remote', success: false },
  ])
})

it('a second remote check for the same checkout is dropped while one is in flight', async () => {
  const h = harness()
  mountPill(h)
  const fetch = ownFor(h.target()).find(action => action.id === 'fetch-remote')
  const first = fetch?.run?.()
  await fetch?.run?.()
  await act(async () => { await first })
  expect(h.runs, 'one checkout has one check at a time').toHaveLength(1)
})

it('a detached pill offers no branch to copy', () => {
  const h = harness()
  mountPill(h, { sample: sample({ branch: null }) })
  expect(idsOf(ownFor(h.target()))).toEqual(['open-overview', 'open-changes', 'open-files', 'copy-root', 'fetch-remote'])
})

it('a checkout with no remote offers no remote check', () => {
  const h = harness()
  mountPill(h, { sample: sample({ remote: false }) })
  expect(idsOf(ownFor(h.target()))).toEqual(['open-overview', 'open-changes', 'open-files', 'copy-branch', 'copy-root'])
})

it('a target that no longer names the pill\'s checkout resolves to nothing', () => {
  const h = harness()
  mountPill(h)
  const target = h.target()
  const cases: ReadonlyArray<readonly [string, PillTargetValue]> = [
    ['another root', { ...target.value, root: '/elsewhere' }],
    ['another session', { ...target.value, sessionId: 'other' }],
    ['another repository', { ...target.value, repo: 'linked' }],
  ]
  for (const [label, value] of cases) {
    expect(ownFor(target, value), label).toEqual([])
  }

  // A pill with nothing on screen captures the empty root; two empty strings
  // must not compare equal, so the empty sample is checked first.
  const empty = harness()
  mountPill(empty, { sample: null })
  expect(ownFor(empty.target()), 'a cold pill offers nothing').toEqual([])

  const noRoot = harness()
  mountPill(noRoot, { sample: sample({ root: '' }) })
  expect(ownFor(noRoot.target()), 'a pill with no root offers nothing').toEqual([])
})

it('an owner that has been unregistered resolves to no actions', () => {
  const h = harness()
  const mounted = mountPill(h)
  const id = h.target().value.owner
  expect(menuOwner(id)).not.toBeUndefined()
  mounted.unmount()
  expect(menuOwner(id), 'a menu outliving the pill finds no owner').toBeUndefined()
})

it('the pill borrows nothing from the platform', async () => {
  const h = harness()
  mountPill(h)
  const owner = menuOwner(h.target().value.owner)
  expect(await owner?.borrowed(MENU_KIND.pill, h.target().value, new AbortController().signal), 'the pill is its own family').toEqual([])
})
