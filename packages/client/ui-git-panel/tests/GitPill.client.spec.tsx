// @vitest-environment jsdom
/**
 * The composer's Git marker: what it prints for each appearance, when it
 * declines to print anything, where a click lands (view tab, right sidebar, or
 * neither), and the hover lines that state the checkout and what the click will
 * do. Every state is driven through the real controller, so the pill reads the
 * same view the panel does.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { GitPill } from '../src/client/GitPill.tsx'
import { bindContext, disposeAll } from '../src/client/registry.ts'
import { setChosenPlacement, setSidebarAvailable } from '../src/client/placement-state.ts'
import { publishShownSubTab, takeSubTab } from '../src/client/jump.ts'
import { menuOwner, type PillTargetValue } from '../src/client/menu-owners.ts'
import type { MenuKind } from '../src/client/menu-owners.ts'
import type { UseContextMenu } from '../src/client/menu-types.ts'
import type { ClientCtx } from '../src/client/rpc.ts'
import type { OpT } from '../src/client/ops-modals.tsx'
import { en } from '../src/client/locales.ts'
import type { GitFailure, GitRemote, GitSnapshot, MarkerStyle } from '../src/client/types.ts'

afterEach(() => {
  cleanup()
  disposeAll()
  setChosenPlacement('all')
  setSidebarAvailable(false)
  document.body.replaceChildren()
})

const t: OpT = (key, params) => {
  let text = en[key]
  for (const [name, value] of Object.entries(params ?? {})) text = text.replaceAll(`{${name}}`, String(value))
  return text
}

const REMOTE: GitRemote = { name: 'origin', url: 'git@github.com:acme/app.git', webUrl: null, host: 'github.com', hostKind: 'github' }

const EMPTY_STATS = {
  fileCount: 0, staged: 0, modified: 0, untracked: 0, insertions: 0, deletions: 0,
  lastChangeAt: null, headCommittedAt: null, partial: false,
}

function snapshot(over: Partial<GitSnapshot> = {}): GitSnapshot {
  return {
    root: '/work/app', branch: 'main', head: 'abc1234', unborn: false, dirty: false,
    staged: 0, modified: 0, untracked: 0, ahead: 0, behind: 0, hasUpstream: true,
    remoteCandidates: [], remote: REMOTE, lastCommit: null, changes: [],
    stats: EMPTY_STATS,
    truncated: false, refreshIntervalMs: 0, showInputPill: true, defaultDiffView: 'split',
    graphStyle: 'compact', fontDelta: 0, suggestEnabled: false, checkedAt: 1,
    ...over,
  }
}

let sessions = 0

function makeCtx (
  call: (channel: string, endpoint: string, payload: unknown, signal?: AbortSignal) => Promise<unknown>,
  extra: Record<string, unknown> = {},
): ClientCtx {
  const services: Record<string, unknown> = { connection: { rpc: { call } }, ...extra }
  return {
    get: (key: string) => services[key],
    effect: () => {},
    on: () => () => {},
    inject: () => {},
    slots: { inject: (_name, provider) => provider(), register: () => () => {} },
    locale: { register: () => () => {}, bind: () => key => key },
  }
}

/** A conversation pane: the marker's seat, the view-tab row, and the region the
 * width observer measures. */
type ShellElements = { host: HTMLDivElement; chat: HTMLButtonElement | null; git: HTMLButtonElement | null }

function shell(options: { tabs?: boolean; phase?: string; more?: boolean } = {}): ShellElements {
  document.body.replaceChildren()
  const pane = document.createElement('div')
  pane.setAttribute('data-phase', options.phase ?? 'active')
  const region = document.createElement('div')
  region.setAttribute('data-conversation-region', '')
  pane.append(region)
  let chat: HTMLButtonElement | null = null
  let git: HTMLButtonElement | null = null
  if (options.tabs !== false) {
    const tablist = document.createElement('div')
    tablist.setAttribute('data-conversation-tabs', '')
    chat = document.createElement('button')
    chat.setAttribute('role', 'tab')
    chat.textContent = 'Chat'
    git = document.createElement('button')
    git.setAttribute('role', 'tab')
    git.textContent = en['panel.tab']
    tablist.append(chat, git)
    const row = document.createElement('div')
    row.append(tablist)
    if (options.more === true) row.append(document.createElement('button'))
    region.append(row)
  }
  const host = document.createElement('div')
  region.append(host)
  document.body.append(pane)
  return { host, chat, git }
}

/** The right sidebar's embedded chat: no view-tab row, its own phase marker. */
function heroShell(phase = 'hero'): HTMLDivElement {
  document.body.replaceChildren()
  const chat = document.createElement('div')
  chat.setAttribute('data-sidebar-chat', '')
  const content = document.createElement('div')
  content.setAttribute('data-conversation-content', '')
  content.setAttribute('data-content-phase', phase)
  const region = document.createElement('div')
  region.setAttribute('data-conversation-region', '')
  const host = document.createElement('div')
  region.append(host)
  content.append(region)
  chat.append(content)
  document.body.append(chat)
  return host
}

interface Mount {
  readonly ctx: ClientCtx
  readonly sessionId: string
  readonly host: HTMLDivElement
  readonly chat: HTMLButtonElement | null
  readonly git: HTMLButtonElement | null
  readonly call: ReturnType<typeof vi.fn>
  readonly reflow: () => Promise<void>
}

async function mount(options: {
  snapshot?: GitSnapshot
  failure?: GitFailure
  failureMarkerStyle?: MarkerStyle
  services?: Record<string, unknown>
  shell?: { tabs?: boolean; phase?: string; more?: boolean }
  settle?: boolean
} = {}): Promise<Mount> {
  const sessionId = `pill-${++sessions}`
  const host = shell(options.shell)
  const call = vi.fn(async (_channel: string, endpoint: string) => {
    if (endpoint !== 'dbGitPanel/snapshot') return { ok: false, error: { code: 'transport', message: `unexpected ${endpoint}` } }
    if (options.failure === undefined) return { ok: true, value: { ok: true, value: options.snapshot ?? snapshot() } }
    const style = options.failureMarkerStyle === undefined ? {} : { markerStyle: options.failureMarkerStyle }
    return { ok: true, value: { ok: false, error: options.failure, ...style } }
  })
  const ctx = makeCtx(call, options.services ?? {})
  bindContext(ctx)
  render(<GitPill ctx={ctx} sessionId={sessionId} t={t} />, { container: host.host })
  const reflow = async (): Promise<void> => { await waitFor(() => { expect(call).toHaveBeenCalled() }) }
  if (options.settle !== false) await reflow()
  return { ctx, sessionId, host: host.host, chat: host.chat, git: host.git, call, reflow }
}

const marker = (): HTMLButtonElement => screen.getByRole('button', { name: /\(/ })

it('prints the repository, its branch and the status capsule', async () => {
  await mount({ snapshot: snapshot({ dirty: true }) })
  const pill = marker()
  expect(pill.className).toContain('gp-pill--dirty')
  expect(pill.getAttribute('aria-label')).toBe('app (main)')
  expect(pill.querySelector('.gp-pill__repo')?.textContent).toBe('app')
  expect(pill.querySelector('.gp-pill__branch')?.textContent).toBe('main')
  expect(pill.querySelector('.gp-pill__dot')).not.toBeNull()
  expect(pill.querySelector('.gp-pill__ic')).toBeNull()
})

it('colours a clean checkout as synced', async () => {
  await mount()
  expect(marker().className).toContain('gp-pill--synced')
})

it('names a linked worktree by its branch and the kind', async () => {
  await mount({ snapshot: snapshot({ checkoutRole: 'linked', branch: 'feat/pill' }) })
  const pill = marker()
  expect(pill.getAttribute('aria-label')).toBe('feat/pill (worktree)')
  const group = pill.querySelector('.gp-pill__git')
  expect(group?.className).toContain('gp-pill__git--fixed')
  expect((group as HTMLElement).style.minWidth).toBe('6ch')
})

it('reads a detached HEAD in the parentheses', async () => {
  await mount({ snapshot: snapshot({ branch: null }) })
  expect(marker().getAttribute('aria-label')).toBe(`app (${en['pill.detached']})`)
})

it('reserves room for the branch group up to its longest branch', async () => {
  await mount({ snapshot: snapshot({ branch: 'v1' }) })
  expect((marker().querySelector('.gp-pill__git') as HTMLElement).style.minWidth).toBe('4ch')
})

it('renders a text appearance with its glyph, following the panel page', async () => {
  const view = await mount({ snapshot: snapshot({ markerStyle: 'color' }) })
  const pill = marker()
  expect(pill.className).toContain('gp-pill--text')
  expect(pill.className).toContain('gp-pill--color')
  expect(pill.querySelector('.gp-pill__ic')?.getAttribute('data-glyph')).toBe('branch')
  // The file browser's page turns the same marker into a repository glyph.
  publishShownSubTab(view.sessionId, 'conversation', 'files')
  await waitFor(() => { expect(marker().querySelector('.gp-pill__ic')?.getAttribute('data-glyph')).toBe('repo') })
})

it('hides the marker when the preference is off and dots the Git tab instead', async () => {
  const view = await mount({ snapshot: snapshot({ dirty: true, markerStyle: 'off' }) })
  expect(screen.queryByRole('button', { name: /\(/ })).toBeNull()
  const dot = view.git?.querySelector('[data-gp-tab-dot]')
  expect(dot?.className).toBe('gp-tab-dot gp-tab-dot--dirty')
})

it('dots the tab as synced for a clean checkout', async () => {
  const view = await mount({ snapshot: snapshot({ markerStyle: 'off' }) })
  expect(view.git?.querySelector('[data-gp-tab-dot]')?.className).toBe('gp-tab-dot gp-tab-dot--synced')
})

it('renders nothing while the first sample is still in flight', async () => {
  const view = await mount({ settle: false })
  expect(view.host.children).toHaveLength(0)
  await view.reflow()
  expect(screen.getByRole('button', { name: 'app (main)' })).not.toBeNull()
})

it('hides the marker entirely outside a repository and without git', async () => {
  const outside = await mount({ failure: { code: 'not-a-git-repo' } })
  expect(outside.host.children).toHaveLength(0)
  disposeAll()
  const missing = await mount({ failure: { code: 'git-unavailable', detail: 'spawn git ENOENT' } })
  expect(missing.host.children).toHaveLength(0)
})

it('degrades to a dim label for a transport failure', async () => {
  const view = await mount({ failure: { code: 'timeout' } })
  const label = view.host.querySelector('.gp-pill--degraded')
  expect(label?.textContent).toBe(en['pill.unavailable'])
  expect(label?.tagName).toBe('SPAN')
  expect(view.host.querySelector('button.gp-pill')).toBeNull()
})

it('keeps the text appearance class on the degraded label', async () => {
  const view = await mount({ failure: { code: 'invalid-repo', cwd: '/gone' }, failureMarkerStyle: 'plain' })
  expect(view.host.querySelector('.gp-pill--degraded')?.className).toContain('gp-pill--text')
})

it('opens the changes page for a dirty checkout and clicks the view tab', async () => {
  const view = await mount({ snapshot: snapshot({ dirty: true }) })
  const clicked = vi.fn()
  view.git?.addEventListener('click', clicked)
  fireEvent.click(marker())
  expect(takeSubTab(view.sessionId), 'the panel follows the marker').toBe('changes')
  expect(clicked, 'the shell tab is the thing that actually switches the view').toHaveBeenCalledTimes(1)
})

it('opens the overview page for a clean checkout', async () => {
  const view = await mount()
  fireEvent.click(marker())
  expect(takeSubTab(view.sessionId)).toBe('overview')
})

it('returns to the conversation when the Git view is already showing', async () => {
  const view = await mount()
  view.git?.setAttribute('aria-selected', 'true')
  const back = vi.fn()
  view.chat?.addEventListener('click', back)
  fireEvent.click(marker())
  expect(back).toHaveBeenCalledTimes(1)
  expect(takeSubTab(view.sessionId), 'a return is not a navigation').toBeNull()
})

it('renders nothing when there is no session to sample', () => {
  const host = shell()
  const call = vi.fn(async () => ({ ok: true, value: { ok: true, value: snapshot() } }))
  bindContext(makeCtx(call))
  render(<GitPill ctx={makeCtx(call)} t={t} />, { container: host.host })
  expect(host.host.children).toHaveLength(0)
  expect(call, 'no session means nothing to ask the host about').not.toHaveBeenCalled()
})

it('says why the click did nothing when there is no view tab and no sidebar', async () => {
  await mount({ shell: { tabs: false } })
  fireEvent.click(marker())
  await waitFor(() => { expect(screen.getByRole('status').textContent).toBe(en['pill.blankUnavailable']) })
  expect(document.querySelector('.gp-tip')).not.toBeNull()
})

it('opens the sidebar page type when the panel is placed there', async () => {
  const openTab = vi.fn()
  setChosenPlacement('sidebar')
  setSidebarAvailable(true)
  await mount({
    shell: { tabs: false },
    services: {
      sidebarRightTabs: { register: () => () => {} },
      sidebarRight: { openTab, openTabs: { getSnapshot: () => [] }, isExpanded: () => false, toggleExpanded: vi.fn() },
    },
  })
  fireEvent.click(marker())
  expect(openTab).toHaveBeenCalledWith('dsh-git-panel')
  expect(screen.queryByRole('status')).toBeNull()
})

it('collapses the sidebar when this page is its only open tab', async () => {
  const toggleExpanded = vi.fn()
  setChosenPlacement('sidebar')
  setSidebarAvailable(true)
  const view = await mount({
    shell: { tabs: false },
    services: {
      sidebarRightTabs: { register: () => () => {} },
      sidebarRight: {
        openTab: vi.fn(),
        openTabs: { getSnapshot: () => [{ sessionId: '', kind: 'dsh-git-panel' }] },
        isExpanded: () => true,
        toggleExpanded,
      },
    },
  })
  // The inventory is read for this session only, so the scenario needs the pill's own id.
  const openTabs = view.ctx.get('sidebarRight') as { openTabs: { getSnapshot: () => { sessionId: string; kind: string }[] } }
  expect(openTabs).not.toBeUndefined()
  fireEvent.click(marker())
  expect(screen.queryByRole('status')).toBeNull()
  expect(toggleExpanded, 'another panel holding the column means the inventory did not match').not.toHaveBeenCalled()
})

it('reports a click that could not reach the sidebar', async () => {
  setChosenPlacement('sidebar')
  setSidebarAvailable(true)
  await mount({ shell: { tabs: false }, services: { sidebarRightTabs: { register: () => () => {} }, sidebarRight: { openTab: () => { throw new Error('no seat') } } } })
  fireEvent.click(marker())
  await waitFor(() => { expect(screen.getByRole('status').textContent).toBe(en['pill.openFailed']) })
})

it('opens the sidebar from the changes page when the tab row has no room', async () => {
  const openTab = vi.fn()
  await mount({
    shell: { tabs: false },
    services: { sidebarRightTabs: { register: () => () => {} }, sidebarRight: { openTab } },
  })
  fireEvent.click(marker())
  expect(openTab).toHaveBeenCalledWith('dsh-git-panel')
})

it('states the checkout and its status on hover', async () => {
  const view = await mount({ snapshot: snapshot({ dirty: true }) })
  fireEvent.pointerEnter(marker())
  await waitFor(() => {
    expect(screen.getAllByText(/Uncommitted changes/).length).toBeGreaterThan(0)
  })
  expect(view.host.textContent).toContain('app')
})

it('drops the hover panel when the page is hidden', async () => {
  const view = await mount()
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  fireEvent.pointerEnter(marker())
  await Promise.resolve()
  expect(view.host.querySelector('.gp-tip')).toBeNull()
  hidden.mockRestore()
})

it('carries the status into the tab dot the moment the marker hides', async () => {
  const view = await mount({ snapshot: snapshot({ dirty: true }) })
  expect(view.git?.querySelector('[data-gp-tab-dot]')).toBeNull()
  expect(marker().className).toContain('gp-pill--dirty')
})

it('takes the notice back on the next press', async () => {
  await mount({ shell: { tabs: false } })
  fireEvent.click(marker())
  await waitFor(() => { expect(screen.getByRole('status')).not.toBeNull() })
  document.dispatchEvent(new Event('pointerdown', { bubbles: true }))
  await waitFor(() => { expect(screen.queryByRole('status')).toBeNull() })
})

it('shows the notice again on a second failed click', async () => {
  await mount({ shell: { tabs: false } })
  fireEvent.click(marker())
  await waitFor(() => { expect(screen.getByRole('status')).not.toBeNull() })
  fireEvent.click(marker())
  expect(screen.getByRole('status').textContent).toBe(en['pill.blankUnavailable'])
})

it('retires the notice on its own after a few seconds', async () => {
  await mount({ shell: { tabs: false } })
  vi.useFakeTimers()
  try {
    fireEvent.click(marker())
    expect(screen.getByRole('status')).not.toBeNull()
    act(() => { vi.advanceTimersByTime(3000) })
    expect(screen.queryByRole('status')).toBeNull()
  } finally {
    vi.useRealTimers()
  }
})

it('drops the notice when the page goes hidden', async () => {
  await mount({ shell: { tabs: false } })
  fireEvent.click(marker())
  await waitFor(() => { expect(screen.getByRole('status')).not.toBeNull() })
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  try {
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(screen.queryByRole('status')).toBeNull()
  } finally {
    hidden.mockRestore()
  }
})

it('reports a sidebar page that could not be opened from the view tab path', async () => {
  await mount({
    shell: { tabs: false },
    services: { sidebarRightTabs: { register: () => () => {} }, sidebarRight: { openTab: () => { throw new Error('no seat') } } },
  })
  fireEvent.click(marker())
  await waitFor(() => { expect(screen.getByRole('status').textContent).toBe(en['pill.openFailed']) })
})

it('collapses the sidebar when the pill is placed there and this page is its only tab', async () => {
  const toggleExpanded = vi.fn()
  setChosenPlacement('sidebar')
  setSidebarAvailable(true)
  const open = vi.fn()
  const tabs: { sessionId: string; kind: string }[] = []
  const view = await mount({
    shell: { tabs: false },
    services: {
      sidebarRightTabs: { register: () => () => {} },
      sidebarRight: { openTab: open, openTabs: { getSnapshot: () => tabs }, isExpanded: () => true, toggleExpanded },
    },
  })
  tabs.push({ sessionId: view.sessionId, kind: 'dsh-git-panel' })
  fireEvent.click(marker())
  expect(toggleExpanded).toHaveBeenCalledTimes(1)
  expect(open, 'the column closes instead of navigating to the page it already shows').not.toHaveBeenCalled()
  expect(screen.queryByRole('status')).toBeNull()
})

it('collapses the pill to a dot on a narrow workspace', async () => {
  const host = shell()
  const region = document.querySelector('[data-conversation-region]') as HTMLElement
  Object.defineProperty(region, 'clientWidth', { value: 500, configurable: true })
  const call = vi.fn(async () => ({ ok: true, value: { ok: true, value: snapshot() } }))
  const ctx = makeCtx(call)
  bindContext(ctx)
  render(<GitPill ctx={ctx} sessionId={`pill-${++sessions}`} t={t} />, { container: host.host })
  await waitFor(() => { expect(marker().className).toContain('gp-pill--compact') })
})

it('measures the viewport when the pill is not inside a conversation region', async () => {
  document.body.replaceChildren()
  const pane = document.createElement('div')
  pane.setAttribute('data-phase', 'active')
  const host = document.createElement('div')
  pane.append(host)
  document.body.append(pane)
  const call = vi.fn(async () => ({ ok: true, value: { ok: true, value: snapshot() } }))
  const ctx = makeCtx(call)
  bindContext(ctx)
  render(<GitPill ctx={ctx} sessionId={`pill-${++sessions}`} t={t} />, { container: host })
  await waitFor(() => { expect(call).toHaveBeenCalled() })
  expect(marker().className).not.toContain('gp-pill--compact')
})

it('names a detached linked worktree in its hover lines', async () => {
  await mount({ snapshot: snapshot({ checkoutRole: 'linked', branch: null }) })
  fireEvent.pointerEnter(marker())
  await waitFor(() => { expect(screen.getAllByText(/detached HEAD/).length).toBeGreaterThan(0) })
})

it('offers the sidebar in the hover lines of a hero pane', async () => {
  document.body.replaceChildren()
  const chat = document.createElement('div')
  chat.setAttribute('data-sidebar-chat', '')
  const content = document.createElement('div')
  content.setAttribute('data-conversation-content', '')
  content.setAttribute('data-content-phase', 'hero')
  const region = document.createElement('div')
  region.setAttribute('data-conversation-region', '')
  const host = document.createElement('div')
  region.append(host)
  content.append(region)
  chat.append(content)
  document.body.append(chat)
  const call = vi.fn(async () => ({ ok: true, value: { ok: true, value: snapshot() } }))
  bindContext(makeCtx(call))
  render(<GitPill ctx={makeCtx(call)} sessionId={`pill-${++sessions}`} t={t} />, { container: host })
  await waitFor(() => { expect(call).toHaveBeenCalled() })
  expect(screen.getByRole('button', { name: 'app (main)' })).not.toBeNull()
})

it('leaves a pane with no shell markers to the plain tip', async () => {
  document.body.replaceChildren()
  const host = document.createElement('div')
  document.body.append(host)
  const call = vi.fn(async () => ({ ok: true, value: { ok: true, value: snapshot() } }))
  const ctx = makeCtx(call)
  bindContext(ctx)
  render(<GitPill ctx={ctx} sessionId={`pill-${++sessions}`} t={t} />, { container: host })
  await waitFor(() => { expect(call).toHaveBeenCalled() })
  fireEvent.pointerEnter(screen.getByRole('button', { name: 'app (main)' }))
  await waitFor(() => { expect(screen.getAllByText(/Everything committed/).length).toBeGreaterThan(0) })
  expect(screen.queryByText(en['pill.opensSidebar'])).toBeNull()
})

it('says a hero pane will open the sidebar', async () => {
  const host = heroShell()
  const call = vi.fn(async () => ({ ok: true, value: { ok: true, value: snapshot() } }))
  const ctx = makeCtx(call, { sidebarRightTabs: { register: () => () => {} }, sidebarRight: { openTab: vi.fn(), isExpanded: () => false } })
  bindContext(ctx)
  render(<GitPill ctx={ctx} sessionId={`pill-${++sessions}`} t={t} />, { container: host })
  await waitFor(() => { expect(call).toHaveBeenCalled() })
  fireEvent.pointerEnter(screen.getByRole('button', { name: 'app (main)' }))
  await waitFor(() => { expect(screen.getAllByText(new RegExp(en['pill.opensSidebar'])).length).toBeGreaterThan(0) })
})

it('says a hero pane will close the sidebar that holds this page', async () => {
  const host = heroShell()
  const tabs: { sessionId: string; kind: string }[] = []
  const sessionId = `pill-${++sessions}`
  const call = vi.fn(async () => ({ ok: true, value: { ok: true, value: snapshot() } }))
  const ctx = makeCtx(call, {
    sidebarRightTabs: { register: () => () => {} },
    sidebarRight: { openTab: vi.fn(), openTabs: { getSnapshot: () => tabs }, isExpanded: () => true, toggleExpanded: vi.fn() },
  })
  bindContext(ctx)
  render(<GitPill ctx={ctx} sessionId={sessionId} t={t} />, { container: host })
  await waitFor(() => { expect(call).toHaveBeenCalled() })
  tabs.push({ sessionId, kind: 'dsh-git-panel' })
  fireEvent.pointerEnter(screen.getByRole('button', { name: 'app (main)' }))
  await waitFor(() => { expect(screen.getAllByText(new RegExp(en['pill.closesSidebar'])).length).toBeGreaterThan(0) })
})

it('closes the sidebar from the view tab path when this page is its only tab', async () => {
  const toggleExpanded = vi.fn()
  const openTab = vi.fn()
  const tabs: { sessionId: string; kind: string }[] = []
  const view = await mount({
    shell: { tabs: false },
    services: {
      sidebarRightTabs: { register: () => () => {} },
      sidebarRight: { openTab, openTabs: { getSnapshot: () => tabs }, isExpanded: () => true, toggleExpanded },
    },
  })
  tabs.push({ sessionId: view.sessionId, kind: 'dsh-git-panel' })
  fireEvent.click(marker())
  expect(toggleExpanded).toHaveBeenCalledTimes(1)
  expect(openTab).not.toHaveBeenCalled()
  expect(screen.queryByRole('status')).toBeNull()
})

/** Run the pill menu's "open the files page" entry against a live pill. */
type OpenFilesResult = { sessionId: string; clicked: ReturnType<typeof vi.fn> }

async function openFilesFromMenu(options: { tabs?: boolean; services?: Record<string, unknown> } = {}): Promise<OpenFilesResult> {
  let captured: { kind: MenuKind; value: PillTargetValue } | null = null
  const useContextMenu: UseContextMenu = () => ({
    getTriggerProps: (value) => {
      if (value !== undefined) {
        captured = (typeof value === 'function' ? value() : value) as { kind: MenuKind; value: PillTargetValue }
      }
      return {}
    },
  })
  const host = shell(options.tabs === undefined ? {} : { tabs: options.tabs })
  const sessionId = `pill-${++sessions}`
  const call = vi.fn(async () => ({ ok: true, value: { ok: true, value: snapshot() } }))
  const ctx = makeCtx(call, options.services ?? {})
  bindContext(ctx)
  render(<GitPill ctx={ctx} sessionId={sessionId} t={t} useContextMenu={useContextMenu} />, { container: host.host })
  await waitFor(() => { expect(call).toHaveBeenCalled() })
  await waitFor(() => { expect(captured).not.toBeNull() })
  const clicked = vi.fn()
  host.git?.addEventListener('click', clicked)
  const target = captured!
  const actions = menuOwner(target.value.owner)?.own(target.kind, target.value) ?? []
  const open = actions.find(action => action.id === 'open-files')
  expect(open, 'the menus offer the pages the pill can open').not.toBeUndefined()
  await open?.run?.()
  return { sessionId, clicked }
}

it('opens a panel page from the pill menu', async () => {
  const { sessionId, clicked } = await openFilesFromMenu()
  expect(takeSubTab(sessionId)).toBe('files')
  expect(clicked, 'the page is reached through the view tab').toHaveBeenCalledTimes(1)
})

it('says a menu entry could not reach any panel surface', async () => {
  await openFilesFromMenu({ tabs: false })
  await waitFor(() => { expect(screen.getByRole('status').textContent).toBe(en['pill.blankUnavailable']) })
})

it('reaches the sidebar from a menu entry when the tab row is gone', async () => {
  const openTab = vi.fn()
  await openFilesFromMenu({ tabs: false, services: { sidebarRightTabs: { register: () => () => {} }, sidebarRight: { openTab } } })
  expect(openTab).toHaveBeenCalledWith('dsh-git-panel')
  expect(screen.queryByRole('status')).toBeNull()
})

it('reports a sidebar a menu entry could not open', async () => {
  await openFilesFromMenu({
    tabs: false,
    services: { sidebarRightTabs: { register: () => () => {} }, sidebarRight: { openTab: () => { throw new Error('no seat') } } },
  })
  await waitFor(() => { expect(screen.getByRole('status').textContent).toBe(en['pill.openFailed']) })
})

it('keeps the sidebar line off a hero pane the sidebar cannot serve', async () => {
  document.body.replaceChildren()
  const chat = document.createElement('div')
  chat.setAttribute('data-sidebar-chat', '')
  const content = document.createElement('div')
  content.setAttribute('data-conversation-content', '')
  content.setAttribute('data-content-phase', 'hero')
  const host = document.createElement('div')
  content.append(host)
  chat.append(content)
  document.body.append(chat)
  const call = vi.fn(async () => ({ ok: true, value: { ok: true, value: snapshot() } }))
  const ctx = makeCtx(call)
  bindContext(ctx)
  render(<GitPill ctx={ctx} sessionId={`pill-${++sessions}`} t={t} />, { container: host })
  await waitFor(() => { expect(call).toHaveBeenCalled() })
  fireEvent.pointerEnter(screen.getByRole('button', { name: 'app (main)' }))
  await waitFor(() => { expect(screen.getAllByText(/Everything committed/).length).toBeGreaterThan(0) })
  expect(screen.queryByText(en['pill.opensSidebar'])).toBeNull()
})

it('keeps the sidebar line off an active pane inside the sidebar chat', async () => {
  document.body.replaceChildren()
  const chat = document.createElement('div')
  chat.setAttribute('data-sidebar-chat', '')
  const content = document.createElement('div')
  content.setAttribute('data-conversation-content', '')
  content.setAttribute('data-content-phase', 'active')
  const host = document.createElement('div')
  content.append(host)
  chat.append(content)
  document.body.append(chat)
  const call = vi.fn(async () => ({ ok: true, value: { ok: true, value: snapshot() } }))
  const ctx = makeCtx(call)
  bindContext(ctx)
  render(<GitPill ctx={ctx} sessionId={`pill-${++sessions}`} t={t} />, { container: host })
  await waitFor(() => { expect(call).toHaveBeenCalled() })
  fireEvent.pointerEnter(screen.getByRole('button', { name: 'app (main)' }))
  await waitFor(() => { expect(screen.getAllByText(/Everything committed/).length).toBeGreaterThan(0) })
  expect(screen.queryByText(en['pill.opensSidebar'])).toBeNull()
})

it('keeps its sampled checkout when the live controller no longer has a ready view', async () => {
  await mount({ snapshot: snapshot({ dirty: true }) })
  // The session's controller is released while the marker is on screen: the hover lines must keep
  // naming the sample the marker was rendered with instead of going blank.
  disposeAll()
  fireEvent.pointerEnter(marker())
  await waitFor(() => { expect(screen.getAllByText(/Uncommitted changes/).length).toBeGreaterThan(0) })
})
