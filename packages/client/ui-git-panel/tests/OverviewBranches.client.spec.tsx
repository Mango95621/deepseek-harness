// @vitest-environment jsdom
/**
 * The branch/ref surfaces of the overview: the scrolling list (folded refs, the
 * current and primary marks, per-row switch buttons, the history filter) and the
 * compact bottom sheet that carries the same list.
 *
 * One toggle serves every surface, so the tests drive folds through both a row
 * and a section head and check they report the same key. The sheet adds the
 * dialog contract on top: a labelled, focus-trapped overlay that a tap on its
 * blank area dismisses while Escape stays with whatever opened above it.
 */
import { createElement as h } from 'react'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { BranchScroll, renderBranchSheet, type BranchCbs, type BranchScrollProps, type BranchSheetCbs, type BranchTrees } from '../src/client/overview-branches.tsx'
import { buildBranchTree, buildLocalBranchSection, pinPrimaryFirst, primaryBranchName, primaryRemoteRef } from '../src/client/branch-tree.ts'
import { overlayDepth } from '../src/client/dialog-focus.ts'
import type { BranchOption } from '../src/client/branch-options.ts'
import type { BranchTree } from '../src/client/overview-hooks.ts'
import { en } from '../src/client/locales.ts'
import type { GitKey } from '../src/client/locales.ts'
import type { GitBranch } from '../src/client/types.ts'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const t = (key: GitKey, params?: Record<string, string | number>): string => {
  let s = en[key]
  for (const [name, value] of Object.entries(params ?? {})) s = s.replace(`{${name}}`, String(value))
  return s
}

const branch = (name: string, extra: Partial<GitBranch> = {}): GitBranch => ({ name, shortHash: 'abc1234', ...extra })

const LOCAL = [
  branch('main', { ahead: 2, behind: 1 }),
  branch('release'),
  branch('feat/a'),
  branch('feat/b', { behind: 3 }),
  branch('feat/nested/deep'),
]
const REMOTE = [branch('origin/main'), branch('origin/feat/a')]
const TAGS = [branch('v1', { ref: 'refs/tags/v1' })]

function tree(overrides: Partial<BranchTree> = {}): BranchTree {
  return { current: 'main', defaultBranch: 'main', local: LOCAL, remote: REMOTE, tags: TAGS, ...overrides }
}

/** The same folds OverviewTab builds, so the rows get real tree nodes. */
function treesOf(source: BranchTree): BranchTrees {
  const localPrimary = primaryBranchName(source.local, source.defaultBranch)
  const remotePrimary = primaryRemoteRef(source.remote, 'origin', source.defaultBranch)
  const localSection = buildLocalBranchSection(source.local, source.current, localPrimary)
  return {
    local: localSection.nodes,
    localNames: source.local.map(b => b.name),
    localPinned: localSection.pinned,
    localPrimary,
    remotePrimary,
    remote: buildBranchTree(pinPrimaryFirst(source.remote, remotePrimary)),
    tags: buildBranchTree(source.tags),
  }
}

function cbs(overrides: Partial<BranchCbs> = {}): BranchCbs {
  return {
    onFilter: vi.fn(), switchOptions: new Map<string, BranchOption>(), switchBusy: false,
    onSwitch: vi.fn(), onToggle: vi.fn(), onRetry: vi.fn(), busy: false, openFlow: vi.fn(), t,
    ...overrides,
  }
}

function view(source: BranchTree | null, cb: BranchCbs, overrides: Partial<BranchScrollProps> = {}) {
  return render(h(BranchScroll, {
    tree: source, treeError: false, activeRef: null, closed: new Set<string>(), cbs: cb,
    trees: treesOf(source ?? tree()), ...overrides,
  }))
}

const rows = (container: HTMLElement): HTMLElement[] => [...container.querySelectorAll('.gp-branch-row')] as HTMLElement[]
function rowByName(container: HTMLElement, name: string): HTMLElement {
  const found = rows(container).find(el => el.getAttribute('title') === name)
  if (found === undefined) throw new Error(`no branch row for ${name}: ${rows(container).map(el => el.getAttribute('title')).join(', ')}`)
  return found
}
function hasRow(container: HTMLElement, name: string): boolean {
  return rows(container).some(el => el.getAttribute('title') === name)
}
function sectionHead(container: HTMLElement, key: string): HTMLElement {
  const label = t(`overview.${key}` as GitKey)
  const found = [...container.querySelectorAll('.gp-branch-group__head')].find(el => el.textContent?.startsWith(label))
  if (found === undefined) throw new Error(`no ${key} section head`)
  return found as HTMLElement
}

it('shows the retry affordance when the ref list could not be read', () => {
  const cb = cbs()
  const { container } = view(null, cb, { treeError: true })
  expect(container.querySelector('.gp-empty span')?.textContent).toBe(en['overview.branchesError'])
  fireEvent.click(container.querySelector('.gp-empty button')!)
  expect(cb.onRetry).toHaveBeenCalledTimes(1)
})

it('shows a loader until the ref list arrives', () => {
  const { container } = view(null, cbs())
  expect(container.querySelector('.gp-empty')?.textContent).toBe(en['common.loading'])
})

it('clears the history filter from the head row and reports the ref a row carries', () => {
  const cb = cbs()
  const { container, rerender } = view(tree(), cb, { activeRef: 'feat/a' })
  const all = container.querySelector('.gp-branch-head__filter') as HTMLButtonElement
  expect(all.getAttribute('aria-pressed')).toBe('false')
  fireEvent.click(all)
  expect(cb.onFilter).toHaveBeenCalledWith(null)
  rerender(h(BranchScroll, {
    tree: tree(), treeError: false, activeRef: null, closed: new Set<string>(), cbs: cb, trees: treesOf(tree()),
  }))
  expect((container.querySelector('.gp-branch-head__filter') as HTMLButtonElement).getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(rowByName(container, 'feat/a'))
  expect(cb.onFilter).toHaveBeenCalledWith('feat/a')
})

it('toggles the filter back off when the active row is picked again', () => {
  const cb = cbs()
  const { container } = view(tree(), cb, { activeRef: 'feat/a' })
  const row = rowByName(container, 'feat/a')
  expect(row.className).toContain('gp-branch-row--active')
  expect(row.getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(row)
  expect(cb.onFilter).toHaveBeenCalledWith(null)
})

it('picks a ref from the keyboard without swallowing a key the row menu handled', () => {
  const menuKey = vi.fn((event: { key: string; preventDefault: () => void }) => {
    if (event.key === 'Enter') event.preventDefault()
  })
  const menu = vi.fn(() => ({ onKeyDown: menuKey, 'data-gp-menu': 'branch' }))
  const cb = cbs({ menu })
  const { container } = view(tree(), cb)
  const row = rowByName(container, 'main')
  expect(menu).toHaveBeenCalledWith({ name: 'main', isCurrent: true, isRemote: false, isTag: false })
  expect(row.getAttribute('data-gp-menu')).toBe('branch')
  // Every key on the row is offered to its menu first.
  fireEvent.keyDown(row, { key: 'Tab' })
  expect(menuKey).toHaveBeenCalledTimes(1)
  expect(cb.onFilter).not.toHaveBeenCalled()
  fireEvent.keyDown(row, { key: 'Enter' })
  expect(menuKey).toHaveBeenCalledTimes(2)
  expect(cb.onFilter, 'the row menu claimed Enter').not.toHaveBeenCalled()
  fireEvent.keyDown(container.querySelector('.gp-tree-name')!, { key: ' ' })
  expect(cb.onFilter, 'a key from inside the row belongs to the child').not.toHaveBeenCalled()
  fireEvent.keyDown(row, { key: ' ' })
  expect(cb.onFilter).toHaveBeenCalledWith('main')
  cleanup()
  const active = cbs()
  const { container: filtered } = view(tree(), active, { activeRef: 'main' })
  fireEvent.keyDown(rowByName(filtered, 'main'), { key: 'Enter' })
  expect(active.onFilter, 'the same key clears the filter the row is already carrying').toHaveBeenCalledWith(null)
})

it('marks the current branch and names its role for assistive tech', () => {
  const source = tree({ current: 'release', defaultBranch: 'main', local: [branch('main'), branch('release')], remote: [], tags: [] })
  const { container } = view(source, cbs())
  const current = rowByName(container, 'release')
  expect(current.getAttribute('data-current')).toBe('true')
  expect(current.getAttribute('data-primary')).toBeNull()
  const icon = current.querySelector('.gp-branch-row__ic')!
  expect(icon.className).toContain('gp-branch-row__ic--current')
  expect(icon.getAttribute('title')).toBe(en['overview.currentBranch'])
  expect(current.querySelector('.gp-branch-row__head')?.textContent).toBe('HEAD')
})

it('marks the primary branch of both the local and the remote section', () => {
  const { container } = view(tree(), cbs())
  const plain = rowByName(container, 'release')
  expect(plain.getAttribute('data-primary')).toBeNull()
  expect(rows(container).find(el => el.getAttribute('title') === 'origin/main')!
    .querySelector('.gp-branch-row__ic')?.getAttribute('title')).toBe(en['overview.primaryBranch'])
  // The current branch of this tree is also its primary: both roles are named.
  expect(rowByName(container, 'main').querySelector('.gp-branch-row__ic')?.getAttribute('title'))
    .toBe(`${en['overview.currentBranch']} · ${en['overview.primaryBranch']}`)
})

it('shows the ahead and behind counts of a tracking branch and nothing when it is level', () => {
  const { container } = view(tree(), cbs())
  const main = rowByName(container, 'main')
  const track = [...main.querySelectorAll('.gp-branch-row__sync')]
  expect(track.map(el => [el.getAttribute('aria-label'), el.textContent])).toEqual([
    [en['overview.branchAhead'].replace('{n}', '2'), '2'],
    [en['overview.branchBehind'].replace('{n}', '1'), '1'],
  ])
  expect(rowByName(container, 'feat/a').querySelector('.gp-branch-row__track')).toBeNull()
  cleanup()
  const { container: behindOnly } = view(tree({ local: [branch('only', { behind: 3 })] }), cbs())
  expect(behindOnly.querySelectorAll('.gp-branch-row__sync')).toHaveLength(1)
})

it('folds a section from its head and reports the same key the rows use', () => {
  const cb = cbs()
  // Remote and tags start folded in the panel; the head is where that shows.
  const { container } = view(tree(), cb, { closed: new Set(['remote', 'tags']) })
  const head = sectionHead(container, 'local')
  expect(head.getAttribute('aria-expanded')).toBe('true')
  expect(head.textContent).toBe(`${en['overview.local']} (5)`)
  expect(sectionHead(container, 'remote').getAttribute('aria-expanded')).toBe('false')
  expect(sectionHead(container, 'tags').getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(head)
  expect(cb.onToggle).toHaveBeenCalledWith('local')
  fireEvent.keyDown(head, { key: 'x' })
  fireEvent.keyDown(head, { key: 'Enter' })
  expect(cb.onToggle).toHaveBeenCalledTimes(2)
})

it('hides the rows of a folded section and shows them again when it unfolds', () => {
  const { container } = view(tree(), cbs(), { closed: new Set(['tags']) })
  expect(hasRow(container, 'v1')).toBe(false)
  cleanup()
  const open = view(tree(), cbs(), { closed: new Set() })
  expect(rowByName(open.container, 'v1').getAttribute('title')).toBe('v1')
})

it('folds a deep directory closed until it is asked for, and opens the top level', () => {
  const cb = cbs()
  const { container } = view(tree(), cb)
  const nested = [...container.querySelectorAll('.gp-branch-row--dir')].find(el => el.getAttribute('title') === 'feat/nested')!
  const top = [...container.querySelectorAll('.gp-branch-row--dir')].find(el => el.getAttribute('title') === 'feat')!
  expect(top.getAttribute('aria-expanded')).toBe('true')
  expect(nested.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(nested)
  expect(cb.onToggle).toHaveBeenCalledWith('local:feat/nested')
  fireEvent.keyDown(nested, { key: 'Tab' })
  expect(cb.onToggle).toHaveBeenCalledTimes(1)
  fireEvent.keyDown(nested, { key: 'Enter' })
  expect(cb.onToggle).toHaveBeenLastCalledWith('local:feat/nested')
  fireEvent.keyDown(top, { key: ' ' })
  expect(cb.onToggle).toHaveBeenLastCalledWith('local:feat')
})

it('unfolds a directory the caller recorded as toggled away from its default', () => {
  const { container } = view(tree(), cbs(), { closed: new Set(['local:feat']) })
  const top = [...container.querySelectorAll('.gp-branch-row--dir')].find(el => el.getAttribute('title') === 'feat')!
  expect(top.getAttribute('aria-expanded')).toBe('false')
  expect(hasRow(container, 'feat/a')).toBe(false)
})

it('renders a branch whose name is its directory in full', () => {
  const source = tree({ local: [branch('feat/a'), branch('feat/a/deep')], remote: [], tags: [] })
  const { container } = view(source, cbs())
  const dir = [...container.querySelectorAll('.gp-branch-row--dir')].find(el => el.getAttribute('title') === 'feat/a')!
  expect(dir.getAttribute('aria-expanded')).toBe('true')
  expect(rowByName(container, 'feat/a')).toBeDefined()
  expect(rowByName(container, 'feat/a/deep')).toBeDefined()
})

it('offers a switch button only for a row that has a target', () => {
  const local: BranchOption = {
    key: 'local:release', group: 'local', label: 'release', name: 'release', reused: false, shortHash: null,
  }
  const fromRemote: BranchOption = {
    key: 'remote:origin/feat/a', group: 'remote', label: 'origin/feat/a', name: 'feat/a',
    createFrom: 'origin/feat/a', reused: false, shortHash: null,
  }
  const switchOptions = new Map([[local.key, local], [fromRemote.key, fromRemote]])
  // The nested remote directory starts folded; unfolding it is what puts the row on screen.
  const closed = new Set(['remote:origin/feat'])
  const busy = view(tree(), cbs({ switchOptions, switchBusy: true }), { closed })
  expect(rowByName(busy.container, 'main').querySelector('.gp-branch-row__switch')).toBeNull()
  const plain = rowByName(busy.container, 'release').querySelector('.gp-branch-row__switch') as HTMLButtonElement
  expect(plain.getAttribute('title'))
    .toBe(en['switch.rowTitle'].replace('{name}', 'release').replace('{ref}', 'release'))
  expect(plain.disabled, 'a checkout already in flight locks every row').toBe(true)
  expect(plain.getAttribute('aria-busy')).toBe('true')
  cleanup()
  const cb = cbs({ switchOptions })
  const { container } = view(tree(), cb, { closed })
  const tracking = rowByName(container, 'origin/feat/a')
    .querySelector('.gp-branch-row__switch') as HTMLButtonElement
  expect(tracking.disabled).toBe(false)
  expect(tracking.getAttribute('title'))
    .toBe(en['switch.rowTitleTrack'].replace('{name}', 'feat/a').replace('{ref}', 'origin/feat/a'))
  fireEvent.click(tracking)
  expect(cb.onSwitch).toHaveBeenCalledWith(fromRemote)
  expect(cb.onFilter, 'switching never also applies the history filter').not.toHaveBeenCalled()
})

it('carries the full ref into the row menu when the host reported one', () => {
  const menu = vi.fn(() => ({}))
  const source = tree({ tags: [branch('v1', { ref: 'refs/tags/v1' })] })
  const { container } = view(source, cbs({ menu }), { closed: new Set() })
  expect(menu).toHaveBeenCalledWith({ name: 'v1', isCurrent: false, isRemote: false, isTag: true, ref: 'refs/tags/v1' })
  cleanup()
  view(tree(), cbs({ menu }))
  expect(menu).toHaveBeenCalledWith({ name: 'origin/main', isCurrent: false, isRemote: true, isTag: false })
  expect(container.querySelector('.gp-flow')).toBeNull()
})

it('offers the Git Flow entry only where the host implements it', () => {
  const cb = cbs({ flowSupported: true })
  const { container } = view(tree(), cb)
  const trigger = container.querySelector('.gp-flow-btn') as HTMLButtonElement
  expect(trigger).not.toBeNull()
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
  expect(trigger.getAttribute('title')).toBe(en['flow.button'])
})

it('renders no branch rows while a section stays folded, only its head', () => {
  const { container } = view(tree(), cbs(), { closed: new Set(['local', 'remote', 'tags']) })
  expect(rows(container)).toHaveLength(0)
  expect(container.querySelectorAll('.gp-branch-group__head')).toHaveLength(3)
})

// ── the compact bottom sheet ─────────────────────────────────────────────────

function sheetCbs(overrides: Partial<BranchSheetCbs> = {}): BranchSheetCbs {
  return { ...cbs(), onClose: vi.fn(), ...overrides }
}

/** The sheet is portaled to the page, so its parts are read from `document.body`. */
const page = (selector: string): HTMLElement => {
  const found = document.body.querySelector(selector)
  if (found === null) throw new Error(`no ${selector} on the page`)
  return found as HTMLElement
}

function sheet(source: BranchTree | null, cb: BranchSheetCbs, options: { lead?: boolean; closed?: ReadonlySet<string> } = {}): void {
  const element = renderBranchSheet(
    source, false, null, options.closed ?? new Set<string>(), cb, treesOf(source ?? tree()),
    options.lead === false ? null : h('div', { key: 'lead', className: 'gp-sheet-lead' }, 'repositories'),
  )!
  render(element)
}

it('refuses to render a sheet where there is no document to portal into', () => {
  vi.stubGlobal('document', undefined)
  expect(renderBranchSheet(tree(), false, null, new Set(), sheetCbs(), treesOf(tree()), null)).toBeNull()
})

it('opens the sheet as a labelled dialog over the panel, leading with the repository list', () => {
  sheet(tree(), sheetCbs())
  const dialog = page('.gp-sheet')
  expect(dialog.getAttribute('role')).toBe('dialog')
  expect(dialog.getAttribute('aria-modal')).toBe('true')
  expect(dialog.querySelector('.gp-sheet__title')?.textContent).toBe(en['overview.filterBranch'])
  expect(page('.gp-sheet-lead')).not.toBeNull()
  expect(dialog.querySelector('.gp-branch-row')).not.toBeNull()
  // The backdrop carries the overlay identity, so a dialog opened from inside wins Escape.
  expect(overlayDepth()).toBe(1)
})

it('dismisses the sheet from its backdrop and its close control', () => {
  const cb = sheetCbs()
  sheet(tree(), cb)
  fireEvent.click(page('.gp-sheet'))
  expect(cb.onClose).not.toHaveBeenCalled()
  fireEvent.click(page('.gp-sheet-backdrop'))
  expect(cb.onClose).toHaveBeenCalledTimes(1)
  const close = page('.gp-sheet__close') as HTMLButtonElement
  expect(close.getAttribute('aria-label')).toBe(en['common.close'])
  fireEvent.click(close)
  expect(cb.onClose).toHaveBeenCalledTimes(2)
})

it('drops the leading repository list on a surface that has none', () => {
  sheet(tree(), sheetCbs(), { lead: false })
  expect(document.body.querySelector('.gp-sheet-lead')).toBeNull()
  expect(page('.gp-branch-row')).not.toBeNull()
})

it('leaves Escape to the dialog that opened over the sheet', () => {
  const cb = sheetCbs()
  sheet(tree(), cb)
  fireEvent.keyDown(page('.gp-sheet'), { key: 'Escape' })
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(cb.onClose).not.toHaveBeenCalled()
})
