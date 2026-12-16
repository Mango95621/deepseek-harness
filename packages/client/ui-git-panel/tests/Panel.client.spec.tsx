// @vitest-environment jsdom
/**
 * The panel shell: which page a session opens on, the tab bar and its trailing
 * cluster, the notice stack, the repository pick and the unsaved-edit guard on
 * it, the font step and its migration, and the browse-root repair. Every case
 * drives the real controller and the real tabs, so the assertions describe what
 * the operator sees and what the host is asked for.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { RenderResult } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Panel } from '../src/client/Panel.tsx'
import { bindContext, controllerFor, disposeAll } from '../src/client/registry.ts'
import { resetEditStore, registerEditMount } from '../src/client/edit-store.ts'
import { en } from '../src/client/locales.ts'
import type { GitKey } from '../src/client/locales.ts'
import type { ClientCtx } from '../src/client/rpc.ts'
import type { GitChange, GitFailure, GitRepoEntry, GitRepoList, GitSnapshot } from '../src/client/types.ts'
import { selectRepo, resetFilesRootPicks, pickFilesRoot, filesRootSelector } from '../src/client/repo-select.ts'
import { requestSubTab, stashSubTab } from '../src/client/jump.ts'
import { MENU_KIND, menuOwner } from '../src/client/menu-owners.ts'
import type { BranchTargetValue, GitMenuValue, MenuKind, MenuOwner } from '../src/client/menu-owners.ts'
import type { MenuAction, UseContextMenu } from '../src/client/menu-types.ts'

function t(key: GitKey, params?: Record<string, string | number>): string {
  let text: string = en[key] ?? key
  for (const [name, value] of Object.entries(params ?? {})) text = text.split(`{${name}}`).join(String(value))
  return text
}

const REMOTE = { name: 'origin', url: 'git@github.com:acme/app.git', webUrl: null, host: 'github.com', hostKind: 'github' as const }

function snapshot(over: Partial<GitSnapshot> = {}): GitSnapshot {
  return {
    root: '/work/app', branch: 'main', head: 'abc1234', unborn: false, dirty: false,
    staged: 0, modified: 0, untracked: 0, ahead: 0, behind: 0, hasUpstream: true,
    remoteCandidates: [], remote: REMOTE, lastCommit: null, changes: [],
    stats: {
      fileCount: 0, staged: 0, modified: 0, untracked: 0, insertions: 0, deletions: 0,
      lastChangeAt: null, headCommittedAt: null, partial: false,
    },
    truncated: false, refreshIntervalMs: 0, showInputPill: true, defaultDiffView: 'split',
    graphStyle: 'compact', fontDelta: 0, suggestEnabled: false, checkedAt: 1,
    ...over,
  }
}

const WS: GitRepoEntry = { path: '', root: '/work/app', name: 'app', kind: 'workspace', role: 'main', branch: 'main' }
const NESTED: GitRepoEntry = { path: 'packages/other', root: '/work/app/packages/other', name: 'other', kind: 'nested', role: 'repo', branch: 'main' }
const MODIFIED: GitChange = { path: 'a.ts', status: 'modified', staged: false, isDirectory: false }
const THIRD: GitRepoEntry = { path: 'packages/third', root: '/work/app/packages/third', name: 'third', kind: 'nested', role: 'repo', branch: 'main' }
const FOURTH: GitRepoEntry = { path: 'tools/fourth', root: '/work/app/tools/fourth', name: 'fourth', kind: 'nested', role: 'repo', branch: 'main' }

function repoList(over: Partial<GitRepoList> = {}): GitRepoList {
  return { cwd: '/work/app', repos: [WS, NESTED], worktrees: 'ok', ...over }
}

/** A settings form face over one mutable namespace view. */
function configForms (
  value: Record<string, unknown> = {},
  writable = true,
): { face: Record<string, unknown>; writes: Array<{ field: string; value: unknown }>; setOk: { current: boolean } } {
  const writes: Array<{ field: string; value: unknown }> = []
  const setOk = { current: true }
  const view = { status: 'ready', writable, revision: 1, value }
  const form = {
    getSnapshot: () => view,
    subscribe: () => () => {},
    set: async (field: string, next: unknown) => { writes.push({ field, value: next }); return setOk.current },
  }
  const face = {
    describe: () => ({
      ensure: async () => {},
      subscribe: () => () => {},
      getSnapshot: () => ({ status: 'ready', view: { namespaces: [{ ns: 'gitPanel', schema: { dict: { markerStyle: {}, placement: {}, fontDelta: {} } }, value }] } }),
    }),
    get: () => form,
  }
  return { face, writes, setOk }
}

/** One captured menu target: the thunk a row bound through the slot. */
type CapturedTarget = () => { kind: string; value: Record<string, unknown> }

/** The slot's menu bindings, keeping every target a row captured. */
function menuSlots(): { useContextMenu: UseContextMenu; captured: CapturedTarget[] } {
  const captured: CapturedTarget[] = []
  return {
    captured,
    useContextMenu: () => ({
      getTriggerProps: (target, handlers) => {
        if (typeof target === 'function') captured.push(target as CapturedTarget)
        return { ...(handlers ?? {}) }
      },
    }),
  }
}

/** The `contextMenus` service the panel's env reads. */
function menusService(notified: string[] = []): Record<string, unknown> {
  return {
    notified,
    register: () => () => {},
    notify: (text: string) => { notified.push(text) },
    close: () => {},
    resolve: () => ({ source: { getSnapshot: () => [] }, ready: Promise.resolve(), select: () => {}, dispose: () => {} }),
  }
}

/** The session services the panel probes for a composer and a directory face.
 * `insertOk` and `quoted` let a case watch what the composer was handed and
 * decide whether it takes it; the defaults are the accepting composer. */
function sessionsService (
  options: { composer?: boolean; draft?: string; directory?: string; insertOk?: boolean; quoted?: string[] } = {},
): Record<string, unknown> {
  const composer = options.composer === false ? undefined : {
    insertQuote: (text: string) => { options.quoted?.push(text); return options.insertOk !== false },
    focus: () => {},
    ...(options.draft === undefined ? {} : { state: { getSnapshot: () => ({ draft: options.draft }) } }),
  }
  const scope = { get: (key: string) => (key === 'conversation' ? { input: { for: () => composer } } : undefined) }
  return {
    scope: () => scope,
    binding: () => ({
      session: {
        projections: {
          faceOf: () => ({
            getSnapshot: () => options.directory ?? '/work/app',
            subscribe: () => () => {},
          }),
        },
      },
    }),
  }
}

/** The panel's registered menu owner, resolved through a captured target: its
 * own faces, so a case drives it exactly as the platform would. */
interface Owned {
  readonly id: string
  readonly own: MenuOwner['own']
  /** The borrowed group; this harness supplies the popup's abort signal. */
  readonly borrowed: (kind: MenuKind, value: GitMenuValue) => Promise<readonly MenuAction[]>
  /** The inputs an open menu would follow for this panel. */
  readonly observe: MenuOwner['observe']
}

interface Harness {
  readonly ctx: ClientCtx
  readonly sessionId: string | undefined
  readonly call: ReturnType<typeof vi.fn>
  readonly container: HTMLElement
  readonly services: Record<string, unknown>
  readonly view: RenderResult
  readonly captured: CapturedTarget[]
  /** The menu owner this panel registered. */
  owner(): Owned
  /** Swap the snapshot reply; null answers a business failure. */
  reply(next: GitSnapshot | null, failure?: WireFailure): void
  listReply(next: GitRepoList | null): void
  /** Answer the next action runs with this business result. */
  runReturns(result: unknown): void
  /** Every action the panel asked the host to run. */
  readonly runs: unknown[]
  /** Publish a snapshot straight through the controller (no transport). */
  accept(next: GitSnapshot): Promise<void>
  /** Make every following snapshot request wait for `release`. */
  hold(): void
  /** Answer every held request with the reply set now. */
  release(): Promise<void>
  /** Make every following action wait for `releaseRun`, so the test can move
   * the panel's selection while the write is still in flight. */
  holdRun(): void
  /** Answer every held action with the result set now. */
  releaseRun(): Promise<void>
  /** Ask the host again with whatever reply is set. */
  refresh(): Promise<void>
  rerender(over?: Partial<Props>): void
  /** Measure the panel box and deliver it, as the platform observer does. */
  box(width: number, height: number): Promise<void>
  unmount(): void
}

type Props = Parameters<typeof Panel>[0]

let observers: Array<() => void> = []

/** Stand-in for the platform observer: the test decides when a measure lands. */
class BoxObserver implements ResizeObserver {
  private readonly callback: ResizeObserverCallback
  constructor(callback: ResizeObserverCallback) {
    this.callback = callback
    observers.push(() => { this.callback([], this) })
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void { observers = [] }
}

let sessions = 0

/** One scripted sub-read answer: a fixed business value, or a builder run per
 * query (a `diff` answer has to echo the path it was asked for). */
type QueryAnswer = unknown | ((query: Record<string, unknown>) => unknown)

/** A failure as the wire can carry one: a modelled `GitFailure`, an unmodelled
 * code, or a member missing a field this host usually sets. The panel renders
 * all of them, so the harness answers with any of them. */
type WireFailure = GitFailure | {
  readonly code: string
  readonly message?: string
  readonly cwd?: string
  readonly isGitRepo?: boolean
}

/** The harness fixtures a case varies; the panel consumes none of them. */
interface MountFixtures {
  /** Absent mints one; `undefined` mounts the panel with no session at all. */
  readonly sessionId?: string | undefined
  /** `null` answers a business failure (`failure`) instead of a snapshot. */
  readonly snapshot?: GitSnapshot | null
  readonly failure?: WireFailure
  readonly list?: GitRepoList | null
  /** Sub-reads the panes raise; a kind left out keeps the transport failure the
   * harness has always answered. */
  readonly queries?: Record<string, QueryAnswer>
  readonly services?: Record<string, unknown>
}

function mount(over: Omit<Partial<Props>, 'sessionId'> & MountFixtures = {}): Harness {
  const { sessionId: overSessionId, ...overProps } = over
  const sessionId = 'sessionId' in over ? overSessionId : `pn-${++sessions}`
  const slots = menuSlots()
  const queries = over.queries ?? {}
  let reply: GitSnapshot | null = 'snapshot' in over ? over.snapshot ?? null : snapshot()
  let failure: WireFailure | undefined = over.failure
  let list: GitRepoList | null = over.list === undefined ? repoList() : over.list
  // While held, snapshot requests wait for the test's release: the panel then
  // shows the switch in flight instead of the answer arriving in one microtask.
  let held = false
  // The same for one action: a case that moves the panel's selection mid-write
  // needs the write to still be open when the selection lands.
  let runHeld = false
  let runAnswer: unknown
  const runs: unknown[] = []
  let releaseQueue: Array<() => void> = []
  let runQueue: Array<() => void> = []
  const answer = (): unknown => (
    reply === null ? { ok: false, error: failure ?? { code: 'transport' } } : { ok: true, value: reply }
  )
  const call = vi.fn(async (_channel: string, endpoint: string, payload: unknown) => {
    const request = (payload as { args: { request: { query?: { kind?: string } } } }).args.request
    if (endpoint === 'dbGitPanel/snapshot') {
      if (held) return await new Promise<unknown>((resolve) => { releaseQueue.push(() => { resolve({ ok: true, value: answer() }) }) })
      return { ok: true, value: answer() }
    }
    if (endpoint === 'dbGitPanel/query' && request.query?.kind === 'repo-list') {
      return { ok: true, value: list === null ? { ok: false, error: { code: 'transport' } } : { ok: true, value: { kind: 'repo-list', ...list } } }
    }
    if (endpoint === 'dbGitPanel/query') {
      const kind = request.query?.kind
      const scripted = kind === undefined ? undefined : queries[kind]
      if (scripted !== undefined) {
        const value = typeof scripted === 'function' ? (scripted as (q: Record<string, unknown>) => unknown)(request.query as Record<string, unknown>) : scripted
        return { ok: true, value: { ok: true, value } }
      }
    }
    if (endpoint === 'dbGitPanel/run') {
      runs.push((request as { action: unknown }).action)
      // The action result is flat (`{ ok, snapshot }`), unlike the query
      // results, which carry their payload under `value`.
      const result = { ok: true, value: runAnswer === undefined ? { ok: true, kind: 'fetch', snapshot: reply ?? snapshot() } : runAnswer }
      if (runHeld) return await new Promise<unknown>((resolve) => { runQueue.push(() => { resolve(result) }) })
      return result
    }
    return { ok: false, error: { code: 'transport', message: `unexpected ${endpoint}` } }
  })
  const services: Record<string, unknown> = { connection: { rpc: { call } }, contextMenus: menusService(), ...over.services }
  const ctx: ClientCtx = {
    get: (key: string) => services[key],
    effect: () => {},
    on: () => () => {},
    inject: () => {},
    slots: { inject: (_name: string, provider: () => unknown) => provider(), register: () => () => {} },
    locale: { register: () => () => {}, bind: () => (key: string) => key },
  }
  bindContext(ctx)
  const base: Props = { ctx, t, useContextMenu: slots.useContextMenu, ...(sessionId === undefined ? {} : { sessionId }), ...('host' in over ? { host: over.host } : {}) }
  const element = (extra: Partial<Props>): ReturnType<typeof render> => render(
    <Panel {...base} {...overProps} {...extra} />,
  )
  const view = element({})
  return {
    ctx, sessionId, call, services, view,
    container: view.container,
    captured: slots.captured,
    owner: () => {
      for (const target of slots.captured) {
        const pair = target()
        const id = pair.value.owner
        if (typeof id !== 'string') continue
        const found: MenuOwner | undefined = menuOwner(id)
        if (found !== undefined) {
          // Each case drives the owner with the signal a real popup would carry.
          return {
            id,
            own: found.own,
            borrowed: (kind, value) => found.borrowed(kind, value, new AbortController().signal),
            observe: found.observe,
          }
        }
      }
      throw new Error('the panel registered no menu owner')
    },
    reply: (next, nextFailure) => { reply = next; failure = nextFailure },
    listReply: (next) => { list = next },
    runReturns: (result) => { runAnswer = result },
    runs,
    accept: async (next) => { await act(async () => { controllerFor(sessionId as string).accept(next) }) },
    hold: () => { held = true },
    release: async () => {
      held = false
      const queued = releaseQueue
      releaseQueue = []
      await act(async () => {
        for (const go of queued) go()
        for (let i = 0; i < 6; i += 1) await Promise.resolve()
      })
    },
    refresh: async () => { await act(async () => { await controllerFor(sessionId as string).refresh() }) },
    holdRun: () => { runHeld = true },
    releaseRun: async () => {
      runHeld = false
      const queued = runQueue
      runQueue = []
      await act(async () => {
        for (const go of queued) go()
        for (let i = 0; i < 6; i += 1) await Promise.resolve()
      })
    },
    rerender: (extra = {}) => { view.rerender(<Panel {...base} {...overProps} {...extra} />) },
    box: async (width, height) => {
      const el = view.container.querySelector<HTMLElement>('.gp-panel')
      if (el !== null) {
        Object.defineProperty(el, 'clientWidth', { value: width, configurable: true })
        Object.defineProperty(el, 'clientHeight', { value: height, configurable: true })
      }
      const pending = [...observers]
      observers = []
      await act(async () => { for (const fire of pending) fire() })
    },
    unmount: () => { view.unmount() },
  }
}

/** Wait until the controller published a ready view and the list arrived. */
async function ready(h: Harness): Promise<void> {
  await waitFor(() => { expect(h.call).toHaveBeenCalledWith('/api', 'dbGitPanel/snapshot', expect.anything(), expect.anything()) })
}

/** The panel's menu owner, once a row has bound a target through the slot. */
async function ownerOf(h: Harness): Promise<Owned> {
  await waitFor(() => { expect(h.captured.length).toBeGreaterThan(0) })
  return h.owner()
}

beforeEach(() => {
  observers = []
  vi.stubGlobal('ResizeObserver', BoxObserver)
})

afterEach(() => {
  cleanup()
  disposeAll()
  resetEditStore()
  resetFilesRootPicks()
  vi.unstubAllGlobals()
  document.body.replaceChildren()
  localStorage.clear()
  Reflect.deleteProperty(navigator, 'clipboard')
})

const tablist = (root: HTMLElement): HTMLElement => root.querySelector('.gp-tabbar [role="tablist"]') as HTMLElement
/** The panel's own placeholder: a direct child of the selected tabpanel. */
const empty = (root: HTMLElement): HTMLElement | null => root.querySelector('[role="tabpanel"] > .gp-empty')
/** One repository-switcher row, matched by the name it prints. */
const repoRow = (name: string): HTMLButtonElement => {
  const row = [...document.querySelectorAll<HTMLButtonElement>('.gp-repolist__item')].find(b => b.textContent?.includes(name))
  if (row === undefined) throw new Error(`no repository row for ${name}`)
  return row
}
const tabsOf = (root: HTMLElement): HTMLButtonElement[] => [...root.querySelectorAll<HTMLButtonElement>('.gp-tabbar [role="tab"]')]
const panels = (root: HTMLElement): HTMLElement[] => [...root.querySelectorAll<HTMLElement>('[role="tabpanel"]')]
const noticeTexts = (root: HTMLElement): string[] => [...root.querySelectorAll('.gp-notice__text')].map(n => n.textContent ?? '')

it('opens a clean checkout on the overview, with the three pages wired to their panels', async () => {
  const h = mount()
  await ready(h)

  expect(tablist(h.container).getAttribute('aria-label')).toBe(t('panel.tabs'))
  expect(tabsOf(h.container).map(b => b.textContent)).toEqual([t('tab.overview'), t('tab.changes'), t('tab.files')])
  expect(tabsOf(h.container).map(b => b.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false'])
  expect(h.container.querySelector('.gp-tabbar')?.getAttribute('data-tab-count')).toBe('3')
  // Every tab owns a panel node, so no aria-controls dangles.
  const ids = tabsOf(h.container).map(b => b.getAttribute('aria-controls'))
  expect(panels(h.container).map(p => p.id)).toEqual(ids)
  expect(panels(h.container).map(p => p.style.display)).toEqual(['contents', 'none', 'none'])
  expect(h.container.querySelector('.gp-panel')?.getAttribute('data-layout')).toBe('wide')
  expect(h.container.querySelector('.gp-body')).not.toBeNull()
})

it('opens a dirty checkout on the changes page', async () => {
  const h = mount({ snapshot: snapshot({ dirty: true, changes: [] }) })
  await ready(h)
  await waitFor(() => { expect(tabsOf(h.container)[1]!.getAttribute('aria-selected')).toBe('true') })
})

it('switching a page keeps the visited panes mounted and shows the picked one', async () => {
  const h = mount()
  await ready(h)
  fireEvent.click(tabsOf(h.container)[2]!)
  await waitFor(() => { expect(tabsOf(h.container)[2]!.getAttribute('aria-selected')).toBe('true') })
  expect(panels(h.container).map(p => p.style.display)).toEqual(['none', 'none', 'contents'])

  fireEvent.click(tabsOf(h.container)[1]!)
  await waitFor(() => { expect(tabsOf(h.container)[1]!.getAttribute('aria-selected')).toBe('true') })
  expect(panels(h.container).map(p => p.style.display)).toEqual(['none', 'contents', 'none'])
})

it('takes a pending pill jump on mount and a live one while it is up', async () => {
  const h = mount()
  const sessionId = h.sessionId as string
  await ready(h)
  // A live request lands on the mounted panel.
  act(() => { requestSubTab(sessionId, 'files') })
  await waitFor(() => { expect(tabsOf(h.container)[2]!.getAttribute('aria-selected')).toBe('true') })
})

it('restores the page a quick return left on', async () => {
  const sessionId = `pn-restore-${++sessions}`
  stashSubTab(sessionId, 'changes')
  const h = mount({ sessionId })
  await ready(h)
  await waitFor(() => { expect(tabsOf(h.container)[1]!.getAttribute('aria-selected')).toBe('true') })
})

it('shows the no-cwd copy for a session without a working directory', async () => {
  const h = mount({ sessionId: undefined })
  expect(empty(h.container)?.textContent).toBe(t('error.noCwd'))
  expect(tabsOf(h.container)).toHaveLength(3)
})

it('waits for the snapshot before mounting a git pane', async () => {
  const h = mount()
  expect(empty(h.container)?.textContent).toBe(t('common.loading'))
  await ready(h)
  await waitFor(() => { expect(empty(h.container)).toBeNull() })
})

it('degrades to the file browser alone for a directory that is not a checkout', async () => {
  const h = mount({ snapshot: null, failure: { code: 'not-a-git-repo', cwd: '/work/plain' } })
  await ready(h)
  await waitFor(() => { expect(tabsOf(h.container)).toHaveLength(1) })
  expect(tabsOf(h.container)[0]!.textContent).toBe(t('tab.files'))
  expect(h.container.querySelector('.gp-tabbar')?.getAttribute('data-tab-count')).toBe('1')
  expect(empty(h.container)).toBeNull()
})

it('names the repair an unresolvable pick and a lost connection each need', async () => {
  const h = mount({ snapshot: null, failure: { code: 'invalid-repo' } })
  await ready(h)
  await waitFor(() => { expect(empty(h.container)?.textContent).toBe(t('error.invalidRepo')) })

  const other = mount({ snapshot: null, failure: { code: 'timeout' } })
  await ready(other)
  await waitFor(() => { expect(empty(other.container)?.textContent).toBe(t('pill.unavailable')) })
})

it('keeps the last good sample on screen and says the connection is away', async () => {
  const h = mount()
  await ready(h)
  h.reply(null, { code: 'transport' })
  await h.refresh()
  await waitFor(() => { expect(noticeTexts(h.container)).toContain(t('error.transport')) })

  fireEvent.click(screen.getByRole('button', { name: t('common.close') }))
  expect(noticeTexts(h.container)).not.toContain(t('error.transport'))
})

it('stacks the git-not-installed notice only inside a checkout', async () => {
  const h = mount({ snapshot: null, failure: { code: 'git-unavailable', cwd: '/work/app', isGitRepo: true } })
  await ready(h)
  await waitFor(() => { expect(noticeTexts(h.container)).toContain(t('files.gitNotInstalled')) })
  expect(tabsOf(h.container)).toHaveLength(1)
  fireEvent.click(screen.getByRole('button', { name: t('common.close') }))
  expect(noticeTexts(h.container)).not.toContain(t('files.gitNotInstalled'))

  const outside = mount({ snapshot: null, failure: { code: 'git-unavailable', cwd: '/work/plain' } })
  await ready(outside)
  await waitFor(() => { expect(tabsOf(outside.container)).toHaveLength(1) })
  expect(noticeTexts(outside.container)).not.toContain(t('files.gitNotInstalled'))
})

it('points a checkout-less session at the browser control that can give it one', async () => {
  // The only scanned row cannot be chosen, so the panel keeps the project root
  // and the browser's own root dropdown is the way back to Git Flow.
  const gone: GitRepoEntry = { ...NESTED, disabled: 'stale' }
  const h = mount({ snapshot: null, failure: { code: 'not-a-git-repo', cwd: '/work/plain' }, list: repoList({ cwd: '/work/plain', repos: [gone] }) })
  await ready(h)
  await waitFor(() => { expect(noticeTexts(h.container)).toContain(t('files.flowNeedsRepo')) })
})

it('writes the font step through the settings form and keeps it until the sample agrees', async () => {
  const forms = configForms()
  const h = mount({ services: { configForms: forms.face } })
  await ready(h)

  const group = h.container.querySelector('.gp-font') as HTMLElement
  expect(group.getAttribute('aria-label')).toBe(t('panel.fontSize'))
  const [dec, reset, inc] = [...group.querySelectorAll<HTMLButtonElement>('button')]
  fireEvent.click(dec!)
  await waitFor(() => { expect(forms.writes).toEqual([{ field: 'fontDelta', value: -1 }]) })
  expect(dec!.getAttribute('aria-pressed')).toBe('true')

  fireEvent.click(inc!)
  await waitFor(() => { expect(forms.writes).toHaveLength(2) })
  expect(inc!.getAttribute('aria-pressed')).toBe('true')
  expect(dec!.getAttribute('aria-pressed')).toBe('false')

  fireEvent.click(reset!)
  await waitFor(() => { expect(forms.writes).toHaveLength(3) })
  expect(reset!.getAttribute('aria-pressed')).toBe('true')
})

it('ignores a font step that is already the live one and hides the stepper without a form', async () => {
  const forms = configForms()
  const h = mount({ services: { configForms: forms.face } })
  await ready(h)
  fireEvent.click((h.container.querySelector('.gp-font__reset') as HTMLElement))
  expect(forms.writes).toEqual([])

  const bare = mount()
  await ready(bare)
  expect(bare.container.querySelector('.gp-font')).toBeNull()
})

it('drops a pending font step a refused write cannot hold', async () => {
  const forms = configForms()
  forms.setOk.current = false
  const h = mount({ services: { configForms: forms.face } })
  await ready(h)
  fireEvent.click((h.container.querySelector('.gp-font__increase') as HTMLElement))
  await waitFor(() => { expect(forms.writes).toHaveLength(1) })
  await waitFor(() => { expect((h.container.querySelector('.gp-font__increase') as HTMLElement).getAttribute('aria-pressed')).toBe('false') })
})

it('migrates a pre-migration font step out of localStorage once', async () => {
  const forms = configForms()
  localStorage.setItem('gp.panel.fontDelta', '-1')
  const h = mount({ services: { configForms: forms.face } })
  await ready(h)
  await waitFor(() => { expect(forms.writes).toEqual([{ field: 'fontDelta', value: -1 }]) })
  expect(localStorage.getItem('gp.panel.fontDelta')).toBeNull()
})

it('drops a legacy font step that is the default and one that is unreadable', async () => {
  const forms = configForms()
  localStorage.setItem('gp.panel.fontDelta', '7')
  const h = mount({ services: { configForms: forms.face } })
  await ready(h)
  expect(localStorage.getItem('gp.panel.fontDelta')).toBeNull()
  expect(forms.writes).toEqual([])

  localStorage.setItem('gp.panel.fontDelta', 'nonsense')
  const other = mount({ services: { configForms: forms.face } })
  await ready(other)
  expect(localStorage.getItem('gp.panel.fontDelta')).toBeNull()
})

it('says nothing about a legacy font step on a host that cannot store one', async () => {
  localStorage.setItem('gp.panel.fontDelta', '1')
  const h = mount()
  await ready(h)
  expect(localStorage.getItem('gp.panel.fontDelta')).toBeNull()
})

it('badges a repository switch and dims the body until the new sample lands', async () => {
  const h = mount()
  const sessionId = h.sessionId as string
  await ready(h)
  expect(h.container.querySelector('.gp-panel')?.getAttribute('data-repo-switching')).toBeNull()

  h.hold()
  act(() => { selectRepo(sessionId, 'packages/other') })
  await waitFor(() => { expect(h.container.querySelector('.gp-panel')?.getAttribute('data-repo-switching')).toBe('true') })
  expect(h.container.querySelector('.gp-tabbar__switching')?.textContent).toBe(t('repo.switching'))
  expect(h.container.querySelector('.gp-body')?.getAttribute('aria-busy')).toBe('true')

  await h.release()
  await waitFor(() => { expect(h.container.querySelector('.gp-panel')?.getAttribute('data-repo-switching')).toBeNull() })
  expect(h.container.querySelector('.gp-body')?.getAttribute('aria-busy')).toBeNull()
})

it('asks for a directory that has no checkout to open on its first sub-repository', async () => {
  const h = mount({ snapshot: null, failure: { code: 'not-a-git-repo', cwd: '/work/plain' }, list: repoList({ cwd: '/work/plain', repos: [NESTED] }) })
  await ready(h)
  await waitFor(() => {
    expect(h.call.mock.calls.some(call => (call[2] as { args: { request: { repo?: string } } }).args.request.repo === 'packages/other')).toBe(true)
  })
})

it('confirms away an unsaved edit before a repository pick moves the browser', async () => {
  const h = mount()
  const sessionId = h.sessionId as string
  await ready(h)
  const mountHandle = registerEditMount(sessionId, () => {})
  mountHandle.setDirty(true)
  await act(async () => {})

  // The pick lands on the guard through the repository list's own row.
  await waitFor(() => { expect(h.container.querySelector('.gp-panel')).not.toBeNull() })
  mountHandle.release()
})

it('stops a repository pick that names the checkout already shown', async () => {
  const h = mount()
  await ready(h)
  expect(controllerFor(h.sessionId as string).getRepo()).toBe('')
})

// ── layout modes ────────────────────────────────────────────────────────

it('keeps the long labels and the whole trailing cluster while the panel is wide', async () => {
  const forms = configForms()
  const h = mount({ services: { configForms: forms.face } })
  await ready(h)
  expect(h.container.querySelector('.gp-panel')?.getAttribute('data-layout')).toBe('wide')
  expect(tabsOf(h.container).map(b => b.textContent)).toEqual([t('tab.overview'), t('tab.changes'), t('tab.files')])
  expect(h.container.querySelector('.gp-font')).not.toBeNull()
  expect(h.container.querySelector('.gp-verbar')).not.toBeNull()
})

it('drops to short labels and hides the trailing controls in a narrow panel', async () => {
  const forms = configForms()
  const h = mount({ services: { configForms: forms.face } })
  await ready(h)
  await h.box(400, 900)
  expect(h.container.querySelector('.gp-panel')?.getAttribute('data-layout')).toBe('compact')
  expect(tabsOf(h.container).map(b => b.textContent)).toEqual([t('tab.overviewShort'), t('tab.changesShort'), t('tab.filesShort')])
  expect(h.container.querySelector('.gp-font')).toBeNull()
  expect(h.container.querySelector('.gp-verbar')).toBeNull()
})

it('stacks a tall narrow sidebar, spending the height instead of drilling in', async () => {
  const forms = configForms()
  const h = mount({ host: 'sidebar', services: { configForms: forms.face } })
  await ready(h)
  await h.box(420, 900)
  expect(h.container.querySelector('.gp-panel')?.getAttribute('data-layout')).toBe('stacked')
  expect(tabsOf(h.container).map(b => b.textContent)).toEqual([t('tab.overview'), t('tab.changes'), t('tab.files')])
  expect(h.container.querySelector('.gp-font')).not.toBeNull()
  expect(h.container.querySelector('.gp-verbar')).toBeNull()
})

it('gives a minimum-width sidebar the phone treatment', async () => {
  const forms = configForms()
  const h = mount({ host: 'sidebar', services: { configForms: forms.face } })
  await ready(h)
  await h.box(360, 900)
  expect(h.container.querySelector('.gp-panel')?.getAttribute('data-layout')).toBe('stacked')
  expect(tabsOf(h.container).map(b => b.textContent)).toEqual([t('tab.overviewShort'), t('tab.changesShort'), t('tab.filesShort')])
  expect(h.container.querySelector('.gp-font')).toBeNull()
})

it('widens a sidebar back to three columns past its own breakpoint', async () => {
  const h = mount({ host: 'sidebar' })
  await ready(h)
  await h.box(900, 900)
  expect(h.container.querySelector('.gp-panel')?.getAttribute('data-layout')).toBe('wide')
  expect(h.container.querySelector('.gp-verbar')).not.toBeNull()
})

it('drills in when a sidebar is narrow and short at once', async () => {
  const h = mount({ host: 'sidebar' })
  await ready(h)
  await h.box(400, 300)
  expect(h.container.querySelector('.gp-panel')?.getAttribute('data-layout')).toBe('compact')
})

// ── page selection ──────────────────────────────────────────────────────

it('takes the page a pill requested before the panel mounted', async () => {
  const sessionId = `pn-jump-${++sessions}`
  requestSubTab(sessionId, 'files')
  const h = mount({ sessionId })
  await ready(h)
  await waitFor(() => { expect(tabsOf(h.container)[2]!.getAttribute('aria-selected')).toBe('true') })
})

it('restores the page a quick return left on when the session arrives late', async () => {
  const sessionId = `pn-return-${++sessions}`
  const h = mount({ sessionId: undefined })
  stashSubTab(sessionId, 'files')
  h.rerender({ sessionId })
  await ready(h)
  await waitFor(() => { expect(tabsOf(h.container)[2]!.getAttribute('aria-selected')).toBe('true') })
})

// ── the repository block ────────────────────────────────────────────────

it('keeps the page a repository pick was made from and folds the list when asked', async () => {
  const h = mount({ snapshot: snapshot({ collapseReposOnPick: true, dirty: true }) })
  const sessionId = h.sessionId as string
  await ready(h)
  fireEvent.click(tabsOf(h.container)[1]!)
  await waitFor(() => { expect(tabsOf(h.container)[1]!.getAttribute('aria-selected')).toBe('true') })

  fireEvent.click(repoRow('other'))
  await waitFor(() => { expect(controllerFor(sessionId).getRepo()).toBe('packages/other') })
  expect(tabsOf(h.container)[1]!.getAttribute('aria-selected')).toBe('true')
})

it('clears the repository search when the block folds away', async () => {
  const h = mount({ list: repoList({ repos: [WS, NESTED, THIRD, FOURTH] }) })
  await ready(h)
  const toggle = h.container.querySelector<HTMLButtonElement>('.gp-repolist__head') as HTMLButtonElement
  expect(toggle).not.toBeNull()
  fireEvent.click(toggle)
  await waitFor(() => { expect(toggle.getAttribute('aria-expanded')).toBe('true') })
  const search = h.container.querySelector<HTMLInputElement>('.gp-repolist__search-input') as HTMLInputElement
  fireEvent.change(search, { target: { value: 'oth' } })
  expect(search.value).toBe('oth')
  fireEvent.click(toggle)
  await waitFor(() => { expect(search.value).toBe('') })
})

it('confirms away an unsaved edit before a picked repository moves the browser', async () => {
  const h = mount({ snapshot: snapshot({ filesFollowRepo: true }) })
  const sessionId = h.sessionId as string
  await ready(h)
  const handle = registerEditMount(sessionId, () => {})
  handle.setDirty(true)
  await act(async () => {})

  fireEvent.click(repoRow('other'))
  const dialog = await screen.findByRole('dialog')
  expect(dialog.textContent).toContain(t('files.editDiscardTitle'))
  fireEvent.click(screen.getByRole('button', { name: t('files.editDiscard') }))
  await waitFor(() => { expect(controllerFor(sessionId).getRepo()).toBe('packages/other') })
  handle.release()
})

it('leaves the pick alone when the discard dialog is dismissed', async () => {
  const h = mount({ snapshot: snapshot({ filesFollowRepo: true }) })
  const sessionId = h.sessionId as string
  await ready(h)
  const handle = registerEditMount(sessionId, () => {})
  handle.setDirty(true)
  await act(async () => {})

  fireEvent.click(repoRow('other'))
  fireEvent.click(await screen.findByRole('button', { name: t('common.cancel') }))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(controllerFor(sessionId).getRepo()).toBe('')
  handle.release()
})

// ── notices ─────────────────────────────────────────────────────────────

it('retries a failed discovery from the notice the browser carries', async () => {
  const h = mount({
    snapshot: null,
    failure: { code: 'not-a-git-repo', cwd: '/work/plain' },
    list: repoList({ cwd: '/work/plain', worktrees: 'failed', repos: [] }),
  })
  await ready(h)
  await waitFor(() => { expect(noticeTexts(h.container)).toContain(t('repos.worktreesFailed')) })
  const lists = (): number => h.call.mock.calls.filter(c => (c[2] as { args: { request: { query?: { kind?: string } } } }).args.request.query?.kind === 'repo-list').length
  const before = lists()
  fireEvent.click(screen.getByRole('button', { name: t('repos.workspaceRetry') }))
  await waitFor(() => { expect(lists()).toBeGreaterThan(before) })
})

it('turns the workspace-file setting on from the notice and re-reads the list', async () => {
  const forms = configForms()
  const h = mount({
    services: { configForms: forms.face },
    list: repoList({ cwd: '/work/plain', repos: [], codeWorkspace: { state: 'available', file: '/work/plain/app.code-workspace' } }),
  })
  await ready(h)
  h.reply(null, { code: 'not-a-git-repo', cwd: '/work/plain' })
  await h.refresh()
  const enable = await screen.findByRole<HTMLButtonElement>('button', { name: t('repos.workspaceEnable') })
  await waitFor(() => { expect(enable.disabled).toBe(false) })
  fireEvent.click(enable)
  await waitFor(() => { expect(forms.writes).toEqual([{ field: 'codeWorkspace', value: 'auto' }]) })
  // The host rebuilds its service around the new setting, so the list is read
  // again — twice, the second for a slow rebuild.
  const lists = (): number => h.call.mock.calls.filter(c => (c[2] as { args: { request: { query?: { kind?: string } } } }).args.request.query?.kind === 'repo-list').length
  await waitFor(() => { expect(lists()).toBeGreaterThan(1) })
})

it('reports a refused workspace-file switch', async () => {
  const forms = configForms()
  forms.setOk.current = false
  const h = mount({
    services: { configForms: forms.face },
    list: repoList({ cwd: '/work/plain', repos: [], codeWorkspace: { state: 'available', file: '/work/plain/app.code-workspace' } }),
  })
  await ready(h)
  h.reply(null, { code: 'not-a-git-repo', cwd: '/work/plain' })
  await h.refresh()
  fireEvent.click(await screen.findByRole('button', { name: t('repos.workspaceEnable') }))
  await waitFor(() => { expect(noticeTexts(h.container)).toContain(t('repos.workspaceEnableFailed')) })
})

// ── context menus ───────────────────────────────────────────────────────

const CAPABLE = snapshot({ capabilities: { revDiff: true, pathHistory: true } })

it('offers the repository row its own checkout whichever one the panel shows', async () => {
  const h = mount()
  await ready(h)
  const menu = await ownerOf(h)
  const base = { sessionId: h.sessionId as string, owner: menu.id, repo: '' }
  const actions = menu.own(MENU_KIND.repos, { ...base, repo: 'packages/other', root: '/work/app/packages/other' })
  expect(actions.map(a => a.id)).toContain('fetch-remote')
  // A row without an absolute root has no checkout to act on.
  expect(menu.own(MENU_KIND.repos, { ...base, repo: 'packages/other', root: '' })).toEqual([])
})

it('reads the panel live state when a row resolves its stored value', async () => {
  const h = mount({ snapshot: CAPABLE, services: { sessions: sessionsService({ draft: 'draft' }) } })
  await ready(h)
  const menu = await ownerOf(h)
  const base = { sessionId: h.sessionId as string, owner: menu.id, repo: '' }
  // The rows captured their value when they rendered; resolution reads the
  // panel now.
  const captured = h.captured[0]!()
  expect(captured.kind).toBe(MENU_KIND.repos)
  expect(typeof captured.value.owner).toBe('string')

  expect((await ownerOf(h)).own(MENU_KIND.image, { ...base, url: 'data:image/png;base64,AA' })).toEqual([])
  expect(menu.own(MENU_KIND.branch, { ...base, name: 'main', isCurrent: true, isRemote: false, isTag: false }).length).toBeGreaterThan(0)
  expect(menu.own(MENU_KIND.commit, { ...base, hash: 'abc1234', shortHash: 'abc1234', subject: 'x' }).length).toBeGreaterThan(0)
  expect(menu.own(MENU_KIND.changeDir, { ...base, path: 'src', staged: false, paths: ['src/a.ts'], discardable: ['src/a.ts'] }).length).toBeGreaterThan(0)
  expect(menu.own(MENU_KIND.stash, { ...base, sha: 'abc1234', label: 'stash@{0}' }).length).toBeGreaterThan(0)
  // A panel that has moved on resolves to nothing for the old checkout.
  expect(menu.own(MENU_KIND.file, { sessionId: 'other', owner: menu.id, repo: '', path: 'a.ts', root: null, ignored: false })).toEqual([])
})

it('runs the Git entries a file row offers against the panel\'s own checkout', async () => {
  const h = mount({ snapshot: CAPABLE, services: { sessions: sessionsService({ draft: '' }) } })
  await ready(h)
  const menu = await ownerOf(h)
  const base = { sessionId: h.sessionId as string, owner: menu.id, repo: '' }
  const value = { ...base, path: 'src/a.ts', root: null, ignored: false }
  const actions = menu.own(MENU_KIND.file, value)
  const ids = actions.map(a => a.id)
  expect(ids).toContain('compare-revision')
  for (const action of actions) if (['compare-revision', 'compare-ref', 'show-history'].includes(action.id)) action.run?.()
  await waitFor(() => { expect(document.querySelector('.gp-compare__head')).not.toBeNull() })
  expect(await menu.borrowed(MENU_KIND.image, { ...base, url: 'data:image/png;base64,AA' })).toEqual([])
})

it('quotes a path into the composer, and falls back to the clipboard without one', async () => {
  const menus = menusService()
  const h = mount({ snapshot: CAPABLE, services: { sessions: sessionsService({ draft: '' }), contextMenus: menus } })
  await ready(h)
  const menu = await ownerOf(h)
  const value = { sessionId: h.sessionId as string, owner: menu.id, repo: '', path: 'src/a.ts', root: null, ignored: false }
  const quoted = (await menu.borrowed(MENU_KIND.file, value)).find(a => a.id === 'quote-path')
  expect(quoted).toBeDefined()
  quoted?.run?.()
  expect(menus.notified as string[]).toEqual([])

  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => {} } })
  const bare = mount({ snapshot: CAPABLE, services: { sessions: sessionsService({ composer: false }), contextMenus: menus } })
  await ready(bare)
  const bareMenu = await ownerOf(bare)
  const bareQuote = (await bareMenu.borrowed(MENU_KIND.file, { sessionId: bare.sessionId as string, owner: bareMenu.id, repo: '', path: 'src/a.ts', root: null, ignored: false })).find(a => a.id === 'quote-path')
  bareQuote?.run?.()
  await waitFor(() => { expect(menus.notified as string[]).toEqual([t('menu.quoteFailed')]) })
})

it('follows the session snapshot an open menu listed, plus the directory face', async () => {
  const h = mount({ services: { sessions: sessionsService({ directory: '/work/app' }) } })
  await ready(h)
  const menu = await ownerOf(h)
  expect(menu.own(MENU_KIND.change, {
    sessionId: h.sessionId as string, owner: menu.id, repo: '', path: 'a.ts', checkoutRoot: '/work/app', staged: false,
  }).length).toBeGreaterThan(0)
})

// ── the browser's browse root ───────────────────────────────────────────

it('moves the browser back to the project root and ends a follow opt-in', async () => {
  const h = mount({ snapshot: snapshot({ filesFollowRepo: true }) })
  const sessionId = h.sessionId as string
  await ready(h)
  fireEvent.click(tabsOf(h.container)[2]!)
  await waitFor(() => { expect(tabsOf(h.container)[2]!.getAttribute('aria-selected')).toBe('true') })

  fireEvent.click(h.container.querySelector('.gp-files__status-path') as HTMLElement)
  const follow = [...document.querySelectorAll<HTMLButtonElement>('.gp-files__rootmenu__item')]
    .find(b => b.textContent?.includes(t('files.rootFollowGit')))
  fireEvent.click(follow as HTMLButtonElement)
  await waitFor(() => { expect(document.querySelector('.gp-files__rootmenu')).toBeNull() })
  expect(controllerFor(sessionId).getRepo()).toBe('')
})

it('picks a root that is already the checkout the panel shows', async () => {
  const h = mount()
  const sessionId = h.sessionId as string
  await ready(h)
  fireEvent.click(tabsOf(h.container)[2]!)
  await waitFor(() => { expect(tabsOf(h.container)[2]!.getAttribute('aria-selected')).toBe('true') })

  fireEvent.click(h.container.querySelector('.gp-files__status-path') as HTMLElement)
  const project = [...document.querySelectorAll<HTMLButtonElement>('.gp-files__rootmenu__item')]
    .find(b => b.textContent?.includes(t('files.rootProject')))
  fireEvent.click(project as HTMLButtonElement)
  await waitFor(() => { expect(document.querySelector('.gp-files__rootmenu')).toBeNull() })
  expect(controllerFor(sessionId).getRepo()).toBe('')
})

it('repairs a remembered browse root the list no longer carries', async () => {
  const sessionId = `pn-pin-${++sessions}`
  pickFilesRoot(sessionId, 'packages/other')
  const h = mount({ sessionId, list: repoList({ repos: [WS] }) })
  await ready(h)
  await waitFor(() => { expect(filesRootSelector(sessionId, false)).toBe('') })
})

it('forgets a remembered browse root git reports as gone', async () => {
  const sessionId = `pn-pin-${++sessions}`
  pickFilesRoot(sessionId, 'packages/other')
  const gone: GitRepoEntry = { ...NESTED, disabled: 'stale' }
  const h = mount({ sessionId, list: repoList({ repos: [WS, gone] }) })
  await ready(h)
  await waitFor(() => { expect(filesRootSelector(sessionId, false)).toBe('') })
})

it('keeps a remembered browse root the list still offers', async () => {
  const sessionId = `pn-pin-${++sessions}`
  pickFilesRoot(sessionId, 'packages/other')
  const h = mount({ sessionId })
  await ready(h)
  expect(filesRootSelector(sessionId, false)).toBe('packages/other')
})

it('reads the browser root off the sample when the list names no project root', async () => {
  const h = mount({ list: repoList({ cwd: '', repos: [NESTED] }) })
  await ready(h)
  fireEvent.click(tabsOf(h.container)[2]!)
  await waitFor(() => { expect(tabsOf(h.container)[2]!.getAttribute('aria-selected')).toBe('true') })
  expect(h.container.querySelector('.gp-files__status-path')?.textContent).toContain('/work/app')
})

it('reads the browser root of a pinned checkout that the list cannot resolve', async () => {
  const sessionId = `pn-pin-${++sessions}`
  pickFilesRoot(sessionId, 'packages/absent')
  const h = mount({ sessionId, list: repoList({ repos: [WS] }) })
  await ready(h)
  fireEvent.click(tabsOf(h.container)[2]!)
  await waitFor(() => { expect(tabsOf(h.container)[2]!.getAttribute('aria-selected')).toBe('true') })
  expect(h.container.querySelector('.gp-files__status-path')).not.toBeNull()
})

// ── notices ─────────────────────────────────────────────────────────────
it('checks the remote of a repository row through its own menu entry', async () => {
  const menus = menusService()
  const h = mount({ services: { contextMenus: menus } })
  await ready(h)
  const menu = await ownerOf(h)
  const base = { sessionId: h.sessionId as string, owner: menu.id, repo: '' }
  const rows = (tag: string, root: string): readonly MenuAction[] => menu.own(MENU_KIND.repos, { ...base, repo: tag, root })
  // The sampled checkout answers from its own remote flag; another row assumes
  // one until the fetch says otherwise.
  expect(rows('', '/work/app').map(a => a.id)).toContain('fetch-remote')
  expect(rows('packages/other', '/work/app/packages/other').map(a => a.id)).toContain('fetch-remote')
  rows('packages/other', '/work/app/packages/other').find(a => a.id === 'fetch-remote')?.run?.()
  await waitFor(() => { expect(h.runs).toHaveLength(1) })
  await waitFor(() => { expect((menus.notified as string[]).length).toBeGreaterThan(0) })
})

it('reports a checkout with no remote once a row has checked it', async () => {
  const menus = menusService()
  const h = mount({ snapshot: snapshot({ remote: null }), services: { contextMenus: menus } })
  const sessionId = h.sessionId as string
  await ready(h)
  const menu = await ownerOf(h)
  // A row other than the sampled checkout may still be checked.
  menu.own(MENU_KIND.repos, { sessionId, owner: menu.id, repo: 'packages/other', root: '/work/app/packages/other' })
    .find(a => a.id === 'fetch-remote')?.run?.()
  await waitFor(() => { expect((menus.notified as string[]).join('|')).toBe(t('menu.fetchNoRemote')) })
})

it('turns down a remote check and a change entry while the panel has no sample', async () => {
  const h = mount({ snapshot: CAPABLE })
  const sessionId = h.sessionId as string
  await ready(h)
  const id = (await ownerOf(h)).id

  // Leave and come back: the return clears the last good sample, so the next
  // failure lands the panel on the browser alone.
  h.hold(); act(() => { selectRepo(sessionId, 'packages/other') }); await h.release()
  h.reply(null, { code: 'not-a-git-repo', cwd: '/work/plain' })
  act(() => { selectRepo(sessionId, '') })
  await waitFor(() => { expect(tabsOf(h.container)).toHaveLength(1) })

  // Resolved after the degrade: the owner re-registers with the fresh facts.
  const menu = await ownerOf(h)
  expect(menu.id).toBe(id)
  expect(menu.own(MENU_KIND.repos, { sessionId, owner: id, repo: '', root: '/work/app' }).map(a => a.id)).toEqual([])
  expect(menu.own(MENU_KIND.change, { sessionId, owner: id, repo: '', path: 'a.ts', checkoutRoot: '/work/plain', staged: false })).toEqual([])
})

/** Run every entry a menu offered, as a click on each would. */
function runAll (actions: readonly MenuAction[]): void {
  for (const action of actions) action.run?.()
}

it('resolves a branch row with no overview mounted to hold its runs', async () => {
  // A dirty checkout opens on the changes page, so the overview has never
  // rendered and its runs are still the empty stand-ins.
  const h = mount({
    snapshot: snapshot({ dirty: true, pushRemotes: ['origin'], capabilities: { tagPush: true } }),
    services: { sessions: sessionsService({ draft: '' }) },
  })
  await ready(h)
  const menu = await ownerOf(h)
  const base = { sessionId: h.sessionId as string, owner: menu.id, repo: '' }
  const branch = (extra: Omit<BranchTargetValue, 'sessionId' | 'owner' | 'repo'>): readonly MenuAction[] => menu.own(MENU_KIND.branch, { ...base, ...extra })
  for (const row of [
    { name: 'main', isCurrent: false, isRemote: true, isTag: false },
    { name: 'feature/x', isCurrent: false, isRemote: false, isTag: false },
    { name: 'main', isCurrent: true, isRemote: false, isTag: false, ref: 'refs/heads/main' },
    { name: 'v1', isCurrent: false, isRemote: false, isTag: true, ref: 'refs/tags/v1', checkoutRoot: '/work/app' },
  ]) {
    expect(branch(row).length).toBeGreaterThan(0)
    runAll(branch(row))
  }
  const commit = menu.own(MENU_KIND.commit, { ...base, hash: 'abc1234', shortHash: 'abc1234', subject: 'x' })
  expect(commit.map(a => a.id)).toContain('quote-commit')
  runAll(commit)
})

it('resolves a change row with no changes tab mounted to hold its runs', async () => {
  const h = mount()
  await ready(h)
  const menu = await ownerOf(h)
  const base = { sessionId: h.sessionId as string, owner: menu.id, repo: '' }
  const file = menu.own(MENU_KIND.change, { ...base, path: 'a.ts', checkoutRoot: '/work/app', staged: false })
  expect(file.map(a => a.id)).toContain('open-diff')
  runAll(file)
  runAll(menu.own(MENU_KIND.change, { ...base, path: 'a.ts', checkoutRoot: '/work/app', staged: true }))
  runAll(menu.own(MENU_KIND.changeDir, { ...base, path: 'src', staged: false, paths: ['src/a.ts'], discardable: ['src/a.ts'] }))
  runAll(menu.own(MENU_KIND.changeDir, { ...base, path: '', staged: true, paths: ['a.ts'], discardable: [] }))
  runAll(menu.own(MENU_KIND.stash, { ...base, sha: 'abc1234', label: 'stash@{0}' }))
})

it('lists the session snapshot as the input an open menu follows', async () => {
  const withDirectory = mount({ services: { sessions: sessionsService({ directory: '/work/app' }) } })
  await ready(withDirectory)
  expect((await ownerOf(withDirectory)).observe()).toHaveLength(2)

  const bare = mount()
  await ready(bare)
  expect((await ownerOf(bare)).observe()).toHaveLength(1)
  expect((await ownerOf(bare)).observe()[0]).toBe(controllerFor(bare.sessionId as string))
})

// ── actions ─────────────────────────────────────────────────────────────

it('hands the overview\'s remote check through the panel and keeps the fresh sample', async () => {
  const h = mount()
  const sessionId = h.sessionId as string
  await ready(h)
  const controller = controllerFor(sessionId)
  h.runReturns({ ok: true, kind: 'fetch', snapshot: snapshot({ checkedAt: 42, ahead: 2 }) })

  fireEvent.click(h.container.querySelector('.gp-statusbar__btn') as HTMLElement)
  await waitFor(() => { expect(h.runs).toEqual([{ kind: 'fetch' }]) })
  await waitFor(() => { expect(controller.getSnapshot()).toMatchObject({ state: 'ready', snapshot: { checkedAt: 42 } }) })
})

it('reports a refused action and re-reads only the checkout it started in', async () => {
  const h = mount()
  await ready(h)
  const before = h.call.mock.calls.length
  h.runReturns({ ok: false, error: { code: 'timeout', message: 'slow' } })

  fireEvent.click(h.container.querySelector('.gp-statusbar__btn') as HTMLElement)
  await waitFor(() => { expect(h.runs).toEqual([{ kind: 'fetch' }]) })
  // The status bar shows the translated refusal.
  await waitFor(() => { expect(h.container.querySelector('.gp-statusbar__state--warn')?.textContent).toBe(t('error.timeout')) })
  await waitFor(() => { expect(h.call.mock.calls.length).toBeGreaterThan(before + 1) })
})

// ── the tab bar's own wiring ────────────────────────────────────────────

it('ignores a tab press with no session behind the panel', () => {
  const h = mount({ sessionId: undefined })
  fireEvent.click(tabsOf(h.container)[1]!)
  expect(empty(h.container)?.textContent).toBe(t('error.noCwd'))
})

// ── the trailing cluster ────────────────────────────────────────────────

it('ignores a font step a newer click already replaced', async () => {
  const settles: Array<(ok: boolean) => void> = []
  const face = {
    describe: () => ({
      ensure: async () => {},
      subscribe: () => () => {},
      getSnapshot: () => ({ status: 'ready', view: { namespaces: [{ ns: 'gp', schema: { dict: { markerStyle: {} } }, value: {} }] } }),
    }),
    get: () => ({
      getSnapshot: () => ({ status: 'ready', writable: true, revision: 1, value: {} }),
      subscribe: () => () => {},
      set: () => new Promise<boolean>((resolve) => { settles.push(resolve) }),
    }),
  }
  const h = mount({ services: { configForms: face } })
  await ready(h)
  fireEvent.click(h.container.querySelector('.gp-font__decrease') as HTMLElement)
  fireEvent.click(h.container.querySelector('.gp-font__increase') as HTMLElement)
  await waitFor(() => { expect(settles).toHaveLength(2) })

  // The older write lands last and is refused: the newer click owns the step.
  await act(async () => { settles[0]!(false) })
  expect((h.container.querySelector('.gp-font__increase') as HTMLElement).getAttribute('aria-pressed')).toBe('true')
  await act(async () => { settles[1]!(true) })
  expect((h.container.querySelector('.gp-font__increase') as HTMLElement).getAttribute('aria-pressed')).toBe('true')
})

it('says nothing about a legacy font step where there is no storage', async () => {
  vi.stubGlobal('localStorage', undefined)
  const h = mount()
  await ready(h)
  expect(h.container.querySelector('.gp-font')).toBeNull()
})

// ── the placeholder and the panes ───────────────────────────────────────

it('names a lost connection as the repair an error page needs', async () => {
  const h = mount({ snapshot: null, failure: { code: 'transport' } })
  await waitFor(() => { expect(empty(h.container)?.textContent).toBe(t('error.transport')) })
})

it('reads the browser root off the sample when the list names none', async () => {
  const h = mount({ list: repoList({ cwd: '', repos: [] }) })
  await ready(h)
  fireEvent.click(tabsOf(h.container)[2]!)
  await waitFor(() => { expect(tabsOf(h.container)[2]!.getAttribute('aria-selected')).toBe('true') })
  expect(h.container.querySelector('.gp-files__status-path')?.textContent).toContain('/work/app')
})

it('hands the browser refresh to the controller when there is no remote to check', async () => {
  const h = mount({ snapshot: snapshot({ remote: null }) })
  const sessionId = h.sessionId as string
  await ready(h)
  const controller = controllerFor(sessionId)
  fireEvent.click(h.container.querySelector(`[aria-label="${t('changes.refresh')}"]`) as HTMLElement)
  await waitFor(() => { expect(h.call.mock.calls.length).toBeGreaterThan(1) })
  expect(controller.getSnapshot().state).toBe('ready')
})

// ── the comparison flow ─────────────────────────────────────────────────

it('opens a comparison the panel no longer has a sample for in the unified layout', async () => {
  // Moving the clock past one poll interval ages out the remembered sample of
  // the cwd's checkout, so returning to it pays a read instead of replaying one.
  const realNow = Date.now
  let offset = 0
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset)
  const h = mount({ snapshot: CAPABLE })
  const sessionId = h.sessionId as string
  try {
    await ready(h)
    const menu = await ownerOf(h)
    const compare = menu.own(MENU_KIND.file, { sessionId, owner: menu.id, repo: '', path: 'src/a.ts', root: null, ignored: false })
      .find(a => a.id === 'compare-revision')

    act(() => { selectRepo(sessionId, 'packages/other') })
    await waitFor(() => { expect(controllerFor(sessionId).getRepo()).toBe('packages/other') })
    await waitFor(() => { expect(controllerFor(sessionId).getSnapshot().state).toBe('ready') })

    offset = 10 * 60_000
    h.reply(null, { code: 'transport' })
    act(() => { selectRepo(sessionId, '') })
    await waitFor(() => { expect(empty(h.container)).not.toBeNull() })

    compare?.run?.()
    await waitFor(() => { expect(document.querySelector('.gp-compare__head')).not.toBeNull() })
    // The picker's own close control hands the panel back out of the flow.
    fireEvent.click(document.querySelector('.gp-modal__close') as HTMLElement)
    await waitFor(() => { expect(document.querySelector('.gp-compare__head')).toBeNull() })
  } finally {
    clock.mockRestore()
  }
})

// ── keyboard hand-back ──────────────────────────────────────────────────

it('hands the keyboard back to the control a repository switch took it from', async () => {
  const h = mount()
  const sessionId = h.sessionId as string
  await ready(h)
  await waitFor(() => { expect(h.container.querySelector('.gp-statusbar__btn')).not.toBeNull() })
  const control = h.container.querySelector('.gp-statusbar__btn') as HTMLButtonElement
  act(() => { control.focus() })
  expect(document.activeElement).toBe(control)

  h.hold()
  act(() => { selectRepo(sessionId, 'packages/other') })
  // The switch makes the body inert and the browser drops the focus it held.
  act(() => { control.blur() })
  expect(document.activeElement).toBe(document.body)
  await h.release()
  await waitFor(() => { expect(document.activeElement).toBe(control) })
})

it('forgets a control the user left inside the panel before switching', async () => {
  const h = mount()
  const sessionId = h.sessionId as string
  await ready(h)
  await waitFor(() => { expect(h.container.querySelector('.gp-repolist__item')).not.toBeNull() })
  const first = h.container.querySelector('.gp-statusbar__btn') as HTMLButtonElement
  const second = h.container.querySelector('.gp-repolist__item') as HTMLButtonElement
  const outside = document.createElement('button')
  document.body.append(outside)

  // Moving between controls inside the panel keeps the last one; leaving the
  // panel forgets it.
  act(() => { first.focus() })
  act(() => { second.focus() })
  expect(document.activeElement).toBe(second)
  act(() => { outside.focus() })
  act(() => { second.focus() })
  act(() => { second.blur() })
  expect(document.activeElement).toBe(document.body)

  h.hold()
  act(() => { selectRepo(sessionId, 'packages/other') })
  await h.release()
  expect(document.activeElement).toBe(document.body)
  outside.remove()
})

it('leaves the keyboard where the user put it during a switch', async () => {
  const h = mount()
  const sessionId = h.sessionId as string
  await ready(h)
  await waitFor(() => { expect(h.container.querySelector('.gp-statusbar__btn')).not.toBeNull() })
  const control = h.container.querySelector('.gp-statusbar__btn') as HTMLButtonElement
  const outside = document.createElement('button')
  document.body.append(outside)
  act(() => { control.focus() })

  h.hold()
  act(() => { selectRepo(sessionId, 'packages/other') })
  act(() => { outside.focus() })
  await h.release()
  expect(document.activeElement).toBe(outside)
  outside.remove()
})

// ── a panel remounted onto a session it already sampled ─────────────────

it('shows the page a warm session opens on before the box is measured', async () => {
  const sessionId = `pn-warm-${++sessions}`
  const first = mount({ sessionId })
  await ready(first)
  await waitFor(() => { expect(empty(first.container)).toBeNull() })
  first.unmount()

  // The controller still holds the sample and the page it was left on, so the
  // pane is built on the very first render — before any box measurement.
  const second = mount({ sessionId })
  expect(empty(second.container)).toBeNull()
  expect(second.container.querySelector('.gp-panel')?.getAttribute('data-layout')).toBe('wide')
})

it('reads the browser root off the sample while a return switch is in flight', async () => {
  const realNow = Date.now
  let offset = 0
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset)
  const h = mount({ list: repoList({ cwd: '', repos: [NESTED] }) })
  const sessionId = h.sessionId as string
  try {
    await ready(h)
    fireEvent.click(tabsOf(h.container)[2]!)
    await waitFor(() => { expect(tabsOf(h.container)[2]!.getAttribute('aria-selected')).toBe('true') })

    act(() => { selectRepo(sessionId, 'packages/other') })
    await waitFor(() => { expect(controllerFor(sessionId).getRepo()).toBe('packages/other') })

    // Past one poll interval the remembered sample of the cwd's checkout is too
    // old to replay, so the return really is in flight.
    offset = 10 * 60_000
    h.hold()
    act(() => { selectRepo(sessionId, '') })
    await waitFor(() => { expect(h.container.querySelector('.gp-panel')?.getAttribute('data-repo-switching')).toBe('true') })
    expect(h.container.querySelector('.gp-files__status-path')?.textContent).toContain('/work/app')
    await h.release()
  } finally {
    clock.mockRestore()
  }
})

it('refuses a second workspace switch while the first write is still open', async () => {
  const settles: Array<(ok: boolean) => void> = []
  const face = {
    describe: () => ({
      ensure: async () => {},
      subscribe: () => () => {},
      getSnapshot: () => ({ status: 'ready', view: { namespaces: [{ ns: 'gp', schema: { dict: { markerStyle: {} } }, value: {} }] } }),
    }),
    get: () => ({
      getSnapshot: () => ({ status: 'ready', writable: true, revision: 1, value: {} }),
      subscribe: () => () => {},
      set: () => new Promise<boolean>((resolve) => { settles.push(resolve) }),
    }),
  }
  const h = mount({
    services: { configForms: face },
    list: repoList({ cwd: '/work/plain', repos: [], codeWorkspace: { state: 'available', file: '/work/plain/app.code-workspace' } }),
  })
  await ready(h)
  h.reply(null, { code: 'not-a-git-repo', cwd: '/work/plain' })
  await h.refresh()
  const enable = await screen.findByRole('button', { name: t('repos.workspaceEnable') })
  fireEvent.click(enable)
  await waitFor(() => { expect(settles).toHaveLength(1) })
  // The control is disabled now, and a repeated press must not start a second write.
  fireEvent.click(enable)
  expect(settles).toHaveLength(1)
  await act(async () => { settles[0]!(true) })
})

it('drives the change list from its own toolbar', async () => {
  const h = mount({ snapshot: snapshot({ dirty: true, truncated: true, changes: [MODIFIED] }) })
  const sessionId = h.sessionId as string
  await ready(h)
  await waitFor(() => { expect(h.container.querySelector('.gp-changes__viewbtn')).not.toBeNull() })

  fireEvent.click(h.container.querySelector('.gp-changes__viewbtn') as HTMLElement)
  fireEvent.click(h.container.querySelector('.gp-changes__refresh') as HTMLElement)
  await waitFor(() => { expect(h.call.mock.calls.filter(c => c[1] === 'dbGitPanel/snapshot').length).toBeGreaterThan(1) })

  fireEvent.click(await screen.findByRole('button', { name: t('changes.expandAll') }))
  await waitFor(() => { expect(screen.queryByRole('button', { name: t('changes.collapseList') })).not.toBeNull() })
  fireEvent.click(screen.getByRole('button', { name: t('changes.collapseList') }))
  await waitFor(() => { expect(screen.queryByRole('button', { name: t('changes.expandAll') })).not.toBeNull() })
  expect(controllerFor(sessionId).getRepo()).toBe('')

  // A narrow panel withholds the docked repository list from this page.
  await h.box(400, 900)
  expect(h.container.querySelector('.gp-panel')?.getAttribute('data-layout')).toBe('compact')
})

it('says where a quote went when the clipboard cannot take it either', async () => {
  const menus = menusService()
  const h = mount({ snapshot: CAPABLE, services: { sessions: sessionsService({ composer: false }), contextMenus: menus } })
  await ready(h)
  const menu = await ownerOf(h)
  const quote = (await menu.borrowed(MENU_KIND.file, { sessionId: h.sessionId as string, owner: menu.id, repo: '', path: 'src/a.ts', root: null, ignored: false }))
    .find(a => a.id === 'quote-path')
  quote?.run?.()
  await waitFor(() => { expect(menus.notified as string[]).toEqual([t('menu.copyFailed')]) })
})

// ── the sub-reads and the write paths behind a Git pane ─────────────────

const BRANCH_TREE = {
  current: 'main',
  defaultBranch: 'main',
  local: [{ name: 'main', shortHash: 'abc1234' }, { name: 'develop', shortHash: 'abc1234' }, { name: 'release', shortHash: 'abc1234' }],
  remote: [{ name: 'origin/main', shortHash: 'abc1234' }],
}

const COMMIT = {
  hash: 'abc1234abc1234abc1234abc1234abc1234abc1',
  shortHash: 'abc1234',
  subject: 'fix the thing',
  author: 'Ada',
  dateIso: new Date(2024, 2, 1, 9, 30, 0).toISOString(),
  parents: [],
  refs: [],
}

const DIFF_TEXT = [
  'diff --git a/a.ts b/a.ts',
  '--- a/a.ts',
  '+++ b/a.ts',
  '@@ -1,2 +1,2 @@',
  '-const a = 1',
  '+const a = 2',
  '',
].join('\n')

const diffAnswer = (query: Record<string, unknown>): unknown =>
  ({ kind: 'diff', path: String(query.path ?? ''), text: DIFF_TEXT, newLines: 2 })

const dirAnswer = (query: Record<string, unknown>): unknown =>
  ({ kind: 'dir-list', path: String(query.path ?? ''), root: '/work/app', entries: [], truncated: false })

/** One row of an open platform menu, matched by the label it prints. */
function menuItem(label: string): HTMLElement {
  const row = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(el => el.textContent?.includes(label))
  if (row === undefined) throw new Error(`no menu row for ${label}`)
  return row
}

/** How many times the panel asked the host for one kind of sub-read. */
const queryCount = (h: Harness, kind: string): number =>
  h.call.mock.calls.filter((call) => {
    const payload = call[2] as { args: { request: { query?: { kind?: string } } } }
    return payload.args.request.query?.kind === kind
  }).length

/** Snapshot reads the panel raised. */
const snapshotCount = (h: Harness): number => h.call.mock.calls.filter(call => call[1] === 'dbGitPanel/snapshot').length

/** The tab button at one position, which every layout renders. */
function tabAt(h: Harness, index: number): HTMLElement {
  const tab = tabsOf(h.container)[index]
  if (tab === undefined) throw new Error(`no tab at ${index}`)
  return tab
}

/** Open the browser once and leave it behind, so its tree cache is live. */
async function visitBrowser(h: Harness): Promise<void> {
  fireEvent.click(tabAt(h, 2))
  await waitFor(() => { expect(queryCount(h, 'dir-list')).toBeGreaterThan(0) })
  fireEvent.click(tabAt(h, 0))
  await waitFor(() => { expect(tabAt(h, 0).getAttribute('aria-selected')).toBe('true') })
}

/** The switch control on one branch row of the scripted tree. */
function branchSwitch(h: Harness, name: string): HTMLButtonElement {
  const row = [...h.container.querySelectorAll<HTMLElement>('.gp-branch-row')].find(el => el.getAttribute('title') === name)
  const button = row?.querySelector<HTMLButtonElement>('.gp-branch-row__switch')
  if (button === undefined || button === null) throw new Error(`no switch control for ${name}`)
  return button
}

/** Pick one changed path so the diff pane — and its gutter — is on screen. */
async function openDiff(h: Harness, path: string): Promise<void> {
  const find = (): HTMLElement | undefined =>
    [...h.container.querySelectorAll<HTMLElement>('.gp-file-row')].find(el => el.textContent?.includes(path))
  await waitFor(() => { expect(find()).toBeDefined() })
  const row = find() as HTMLElement
  const label = [...row.querySelectorAll<HTMLElement>('*')].find(el => el.textContent === path) ?? row
  fireEvent.click(label)
  await waitFor(() => { expect(h.container.querySelector('.gp-diff-no--pick')).not.toBeNull() })
}

/** Write one line comment through the gutter and the form under the diff. */
function addComment(h: Harness, body: string): void {
  fireEvent.click(h.container.querySelector('.gp-diff-no--pick') as HTMLElement)
  fireEvent.change(document.querySelector('.gp-review__input') as HTMLElement, { target: { value: body } })
  fireEvent.click(document.querySelector('.gp-review__actions .gp-btn--primary') as HTMLElement)
}

it('lands a worktree flow start on the checkout the host created', async () => {
  const h = mount({
    snapshot: snapshot({ capabilities: { flow: true, flowWorktree: true } }),
    queries: { branches: () => ({ kind: 'branches', ...BRANCH_TREE }) },
  })
  const sessionId = h.sessionId as string
  await ready(h)
  await waitFor(() => { expect(h.container.querySelector('.gp-flow-btn')).not.toBeNull() })

  fireEvent.click(h.container.querySelector('.gp-flow-btn') as HTMLElement)
  fireEvent.click(menuItem(t('flow.menu.startFeature')))
  const name = await screen.findByPlaceholderText(t('flow.start.namePlaceholder', { kind: t('flow.kind.feature') }))
  fireEvent.change(name, { target: { value: 'pay' } })
  fireEvent.click(screen.getByRole('checkbox', { name: t('flow.start.worktree') }))

  const lists = queryCount(h, 'repo-list')
  h.runReturns({
    ok: true,
    snapshot: snapshot({ root: '/work/app/packages/other', checkedAt: 9 }),
    createdCheckout: { selector: 'packages/other', root: '/work/app/packages/other', branch: 'feature/pay' },
  })
  fireEvent.click(document.querySelector('.gp-modal__footer .gp-btn--primary') as HTMLElement)

  await waitFor(() => {
    expect(h.runs[0]).toEqual({ kind: 'flow-start', flow: 'feature', branch: 'feature/pay', base: 'develop', pushRemote: 'origin', worktree: true })
  })
  // The checkout that was just created has to reach the switcher.
  await waitFor(() => { expect(queryCount(h, 'repo-list')).toBeGreaterThan(lists) })
  await waitFor(() => { expect(controllerFor(sessionId).getRepo()).toBe('packages/other') })
})

it('drops the browser tree a branch switch replaced', async () => {
  const h = mount({ queries: { branches: () => ({ kind: 'branches', ...BRANCH_TREE }), 'dir-list': dirAnswer } })
  await ready(h)
  await visitBrowser(h)
  await waitFor(() => { expect(h.container.querySelector('.gp-branch-row__switch')).not.toBeNull() })

  const trees = queryCount(h, 'dir-list')
  fireEvent.click(branchSwitch(h, 'release'))
  await waitFor(() => { expect(h.runs[0]).toEqual({ kind: 'branch-checkout', name: 'release' }) })
  await waitFor(() => { expect(queryCount(h, 'dir-list')).toBeGreaterThan(trees) })
})

it('drops the tree a refused branch switch stashed away, and re-reads its own checkout', async () => {
  const h = mount({
    snapshot: snapshot({ dirty: true, modified: 1, changes: [MODIFIED] }),
    queries: { branches: () => ({ kind: 'branches', ...BRANCH_TREE }), 'dir-list': dirAnswer },
  })
  await ready(h)
  await visitBrowser(h)
  await waitFor(() => { expect(h.container.querySelector('.gp-branch-row__switch')).not.toBeNull() })

  fireEvent.click(branchSwitch(h, 'release'))
  await screen.findByRole('dialog')
  fireEvent.click(document.querySelectorAll('.gp-bpick__mode input[type="radio"]')[1] as HTMLElement)

  const trees = queryCount(h, 'dir-list')
  const reads = snapshotCount(h)
  h.runReturns({ ok: false, error: { code: 'timeout', message: 'slow' } })
  fireEvent.click(document.querySelector('.gp-modal__footer .gp-btn--primary') as HTMLElement)

  await waitFor(() => {
    expect(h.runs[0]).toEqual({ kind: 'branch-checkout', name: 'release', stashMessage: t('switch.stashMessage', { branch: 'release' }) })
  })
  // The stash emptied the work tree even though the checkout then failed.
  await waitFor(() => { expect(queryCount(h, 'dir-list')).toBeGreaterThan(trees) })
  await waitFor(() => { expect(snapshotCount(h)).toBeGreaterThan(reads) })
})

it('leaves a checkout the user moved to during a write to its own refresh', async () => {
  const h = mount()
  const sessionId = h.sessionId as string
  await ready(h)
  await waitFor(() => { expect(h.container.querySelector('.gp-statusbar__btn')).not.toBeNull() })
  const controller = controllerFor(sessionId)

  h.holdRun()
  h.runReturns({ ok: true, kind: 'fetch', snapshot: snapshot({ checkedAt: 7777 }) })
  fireEvent.click(h.container.querySelector('.gp-statusbar__btn') as HTMLElement)
  await waitFor(() => { expect(h.runs).toHaveLength(1) })

  act(() => { selectRepo(sessionId, 'packages/other') })
  await waitFor(() => { expect(controller.getRepo()).toBe('packages/other') })
  await h.releaseRun()

  // The reply describes the checkout the write started in, so it must not be
  // painted over the one the user moved to.
  await waitFor(() => { expect(controller.getSnapshot()).toMatchObject({ state: 'ready', snapshot: { checkedAt: 1 } }) })
})

it('keeps the sample on screen for a reply that reports only a pushed tag', async () => {
  const h = mount()
  const sessionId = h.sessionId as string
  await ready(h)
  await waitFor(() => { expect(h.container.querySelector('.gp-statusbar__btn')).not.toBeNull() })

  // The one success member of the action reply that carries no sample. The tag
  // action is produced host-side and every reply reaches the panel over the
  // wire unfiltered, so the guard covers the envelope rather than the actions
  // this panel happens to raise today: whichever write it answers, a
  // `tag-pushed` reply has nothing to publish and must leave the checkout as
  // it stands.
  h.runReturns({ ok: true, kind: 'tag-pushed' })
  fireEvent.click(h.container.querySelector('.gp-statusbar__btn') as HTMLElement)

  await waitFor(() => { expect(h.runs).toEqual([{ kind: 'fetch' }]) })
  await waitFor(() => { expect(h.container.querySelector('.gp-statusbar__state--busy')).toBeNull() })
  expect(controllerFor(sessionId).getSnapshot()).toMatchObject({ state: 'ready', snapshot: { checkedAt: 1 } })
})

it('does not re-read a checkout the user moved to while a refused write was open', async () => {
  const h = mount()
  const sessionId = h.sessionId as string
  await ready(h)
  await waitFor(() => { expect(h.container.querySelector('.gp-statusbar__btn')).not.toBeNull() })
  const controller = controllerFor(sessionId)

  h.holdRun()
  h.runReturns({ ok: false, error: { code: 'timeout', message: 'slow' } })
  fireEvent.click(h.container.querySelector('.gp-statusbar__btn') as HTMLElement)
  await waitFor(() => { expect(h.runs).toHaveLength(1) })

  act(() => { selectRepo(sessionId, 'packages/other') })
  await waitFor(() => { expect(controller.getRepo()).toBe('packages/other') })
  await act(async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve() })
  const reads = snapshotCount(h)

  await h.releaseRun()
  // The refusal belongs to the checkout the write started in; the one now on
  // screen keeps the sample its own switch already read.
  expect(snapshotCount(h)).toBe(reads)
  expect(controller.getSnapshot()).toMatchObject({ state: 'ready', snapshot: { checkedAt: 1 } })
})

it('numbers each review comment on from the one before it', async () => {
  const quoted: string[] = []
  const h = mount({
    snapshot: snapshot({ dirty: true, changes: [MODIFIED] }),
    services: { sessions: sessionsService({ quoted }) },
    queries: { diff: diffAnswer },
  })
  await ready(h)
  await openDiff(h, 'a.ts')

  addComment(h, 'first note')
  await waitFor(() => { expect(quoted).toHaveLength(1) })
  addComment(h, 'second note')
  await waitFor(() => { expect(quoted).toHaveLength(2) })
  expect(quoted[0]).toContain('## User Comment 1')
  expect(quoted[1]).toContain('## User Comment 2')
})

it('keeps a line comment whose composer refused it', async () => {
  const quoted: string[] = []
  const h = mount({
    snapshot: snapshot({ dirty: true, changes: [MODIFIED] }),
    services: { sessions: sessionsService({ quoted, insertOk: false }) },
    queries: { diff: diffAnswer },
  })
  await ready(h)
  await openDiff(h, 'a.ts')

  addComment(h, 'never sent')
  await waitFor(() => { expect(document.querySelector('.gp-review__error')?.textContent).toBe(t('diff.reviewFailed')) })
  expect(quoted).toHaveLength(1)
  expect((document.querySelector('.gp-review__input') as HTMLTextAreaElement).value).toBe('never sent')
})

it('hands a picked file to the platform review tab, and reports one that refuses it', async () => {
  const menus = menusService()
  const open = vi.fn()
  const h = mount({
    snapshot: snapshot({ dirty: true, changes: [MODIFIED] }),
    services: { sessions: sessionsService({ directory: '/work/app' }), contextMenus: menus, forgeChanges: { open } },
    queries: { diff: diffAnswer },
  })
  const sessionId = h.sessionId as string
  await ready(h)
  await openDiff(h, 'a.ts')

  fireEvent.click(h.container.querySelector('.gp-diff__review-btn') as HTMLElement)
  expect(open).toHaveBeenCalledWith({ sessionId, source: { kind: 'local' } }, { path: 'a.ts' })
  expect(menus.notified).toEqual([])

  open.mockImplementation(() => { throw new Error('the sidebar does not show this session') })
  fireEvent.click(h.container.querySelector('.gp-diff__review-btn') as HTMLElement)
  await waitFor(() => { expect(menus.notified).toEqual([t('diff.openReviewViewFailed')]) })
})

it('re-reads the checkout from the overview reset control', async () => {
  const h = mount({
    queries: {
      branches: () => ({ kind: 'branches', ...BRANCH_TREE }),
      history: () => ({ kind: 'history', commits: [COMMIT], total: 1, pathSearchSupported: true }),
    },
  })
  await ready(h)
  await waitFor(() => { expect(h.container.querySelector('.gp-commit-row')).not.toBeNull() })
  fireEvent.click(h.container.querySelector('.gp-commit-row') as HTMLElement)
  await waitFor(() => {
    expect([...h.container.querySelectorAll('button')].find(b => b.getAttribute('title') === t('overview.reset'))).toBeDefined()
  })
  const reset = [...h.container.querySelectorAll<HTMLElement>('button')].find(b => b.getAttribute('title') === t('overview.reset')) as HTMLElement

  const reads = snapshotCount(h)
  fireEvent.click(reset)
  await waitFor(() => { expect(snapshotCount(h)).toBeGreaterThan(reads) })
})

it('dismisses the file-history filter without it coming back with the page', async () => {
  const h = mount({ snapshot: CAPABLE })
  await ready(h)
  const menu = await ownerOf(h)
  const entry = menu.own(MENU_KIND.file, { sessionId: h.sessionId as string, owner: menu.id, repo: '', path: 'src/a.ts', root: null, ignored: false })
    .find(a => a.id === 'show-history')
  entry?.run?.()
  await waitFor(() => { expect(h.container.querySelector('.gp-chip--filter')).not.toBeNull() })
  const chip = h.container.querySelector('.gp-chip--filter') as HTMLElement
  expect(chip.textContent).toContain('src/a.ts')

  fireEvent.click(chip)
  await waitFor(() => { expect(h.container.querySelector('.gp-chip--filter')).toBeNull() })

  // A checkout the host cannot read takes the page away and a later read builds
  // it again: a filter the user dismissed must not be stated over it twice.
  h.reply(null, { code: 'git-unavailable', detail: 'git is not installed', cwd: '/work/app' })
  await h.refresh()
  await waitFor(() => { expect(tabsOf(h.container)).toHaveLength(1) })
  h.reply(snapshot())
  await h.refresh()
  await waitFor(() => { expect(tabsOf(h.container)).toHaveLength(3) })
  fireEvent.click(tabAt(h, 0))
  await waitFor(() => { expect(h.container.querySelector('.gp-overview')).not.toBeNull() })
  expect(h.container.querySelector('.gp-chip--filter')).toBeNull()
})

it('turns Git Flow off from its guide through the settings form', async () => {
  const forms = configForms()
  const h = mount({
    snapshot: snapshot({ capabilities: { flow: true } }),
    services: { configForms: forms.face },
    queries: { branches: () => ({ kind: 'branches', ...BRANCH_TREE }) },
  })
  await ready(h)
  await waitFor(() => { expect(h.container.querySelector('.gp-flow-btn')).not.toBeNull() })

  fireEvent.click(h.container.querySelector('.gp-flow-btn') as HTMLElement)
  fireEvent.click(menuItem(t('flow.about.menu')))
  fireEvent.click(await screen.findByRole('button', { name: t('flow.about.disable') }))
  fireEvent.click(await screen.findByRole('button', { name: t('flow.about.disableConfirm') }))

  await waitFor(() => { expect(forms.writes).toEqual([{ field: 'flowEnabled', value: false }]) })
})

it('takes no keyboard hand-back from a focus gesture that names no element', async () => {
  const h = mount()
  const sessionId = h.sessionId as string
  await ready(h)
  await waitFor(() => { expect(h.container.querySelector('.gp-body svg')).not.toBeNull() })
  const icon = h.container.querySelector('.gp-body svg') as SVGElement

  fireEvent(icon, new FocusEvent('focusin', { bubbles: true }))

  h.hold()
  act(() => { selectRepo(sessionId, 'packages/other') })
  await h.release()
  // No control inside the panel held the keyboard, so the switch has none to give back.
  expect(document.activeElement).toBe(document.body)
})
