// @vitest-environment jsdom
/**
 * The change-list row kinds and the stash-push dialog: what each row shows, the
 * controls it carries, and the callbacks a press produces. The row model is
 * built by `changes-tree` (covered separately); these specs hand the renderers
 * the same rows the tab does and read the result off the screen.
 */
import { createElement as h } from 'react'
import type { JSX } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import {
  renderChangeRow, renderDirRow, renderFileRow, renderStashRow, StashPushModal,
  type ChangeRowCtx, type DirRowActions, type RowActions,
} from '../src/client/changes-rows.tsx'
import type { ChangeListRow } from '../src/client/changes-tree.ts'
import type { GitChange, GitChangeStatus, StashEntry } from '../src/client/types.ts'
import { en } from '../src/client/locales.ts'
import type { GitKey } from '../src/client/locales.ts'

afterEach(cleanup)

const t = (key: GitKey, params?: Record<string, string | number>): string => {
  let s = en[key]
  for (const [name, value] of Object.entries(params ?? {})) s = s.replace(`{${name}}`, String(value))
  return s
}

function change(overrides: Partial<GitChange> = {}): GitChange {
  return { path: 'src/a.ts', status: 'modified', staged: false, isDirectory: false, ...overrides }
}

function rowActions(overrides: Partial<RowActions> = {}): RowActions {
  return {
    depth: 0, showDir: false, selected: false, active: false, busy: false, armed: false, tipResetKey: 0,
    onToggle: vi.fn(), onOpen: vi.fn(), onStage: vi.fn(), onDiscard: vi.fn(() => false),
    hideTip: vi.fn(), showTipNow: vi.fn(), t, ...overrides,
  }
}

function dirActions(overrides: Partial<DirRowActions> = {}): DirRowActions {
  return {
    path: 'src', name: 'src', depth: 0, collapsed: false, count: 3, pick: 'none', busy: false, tipResetKey: 0,
    stage: { label: 'Stage directory', tip: 'Stage 2 files', glyph: '+', onAct: vi.fn() },
    discard: { label: 'Discard directory', tip: 'Discard 2 files', onAct: vi.fn() },
    onToggle: vi.fn(), onTogglePick: vi.fn(), toggleTitle: 'Fold the directory',
    selectAllLabel: 'Select all 3 files in this directory', hideTip: vi.fn(), ...overrides,
  }
}

function ctx(overrides: Partial<ChangeRowCtx> = {}): ChangeRowCtx {
  return {
    showDir: false, selected: new Set<string>(), activePath: null, activeBase: null, busy: false,
    armedDiscard: null, tipResetKey: 0, t,
    hideTip: vi.fn(), showTipNow: vi.fn(),
    onToggleGroup: vi.fn(), onToggleDir: vi.fn(), onPick: vi.fn(), onToggleRow: vi.fn(),
    onOpenRow: vi.fn(), onStageRow: vi.fn(), onDiscardRow: vi.fn(() => false), onStageDir: vi.fn(),
    onOpenDirDiscard: vi.fn(), ...overrides,
  }
}

function show(node: JSX.Element): ReturnType<typeof render> {
  return render(h('div', null, node))
}

const button = (name: string | RegExp): HTMLButtonElement => screen.getByRole('button', { name }) as HTMLButtonElement

it('names a file beside its directory and indents it by depth', () => {
  const actions = rowActions({ depth: 2, showDir: true })
  const { container, getByText } = show(renderFileRow(change(), actions))
  expect(getByText('a.ts')).toBeTruthy()
  expect(getByText('src')).toBeTruthy()
  expect((container.querySelector('.gp-file-row') as HTMLElement).style.paddingLeft).toBe('48px')
  expect(container.querySelector('.gp-status-badge')?.textContent).toBe('M')
})

it('opens the row on a press anywhere but its controls', () => {
  const actions = rowActions()
  const { container, getByText } = show(renderFileRow(change(), actions))
  fireEvent.click(getByText('a.ts'))
  expect(actions.onOpen).toHaveBeenCalledTimes(1)
  // The controls live inside the row, so neither may also open the diff.
  fireEvent.click(container.querySelector('.gp-file-row__actions') as Element)
  fireEvent.click(container.querySelector('.gp-check') as Element)
  expect(actions.onOpen).toHaveBeenCalledTimes(1)
  expect(actions.onToggle).toHaveBeenCalledTimes(1)
})

it('picks the row from its checkbox', () => {
  const actions = rowActions({ selected: true, busy: true })
  const { container } = show(renderFileRow(change(), actions))
  const box = container.querySelector('.gp-check') as HTMLInputElement
  expect(box.checked).toBe(true)
  expect(box.disabled).toBe(true)
})

it('names a renamed row after its source rather than repeating the directory', () => {
  const { container, getByText, queryByText } = show(renderFileRow(change({ oldPath: 'src/old.ts', staged: true }), rowActions({ showDir: true })))
  expect((container.querySelector('.gp-tree-name') as HTMLElement).title).toBe('src/old.ts → src/a.ts')
  expect(getByText('← src/old.ts')).toBeTruthy()
  // One "from" per row: the directory would name a second, wrong path.
  expect(queryByText('src')).toBeNull()
})

it('stages an unstaged row and unstages a staged one', () => {
  const staging = rowActions()
  show(renderFileRow(change(), staging))
  fireEvent.click(button(en['changes.stage']))
  expect(staging.hideTip).toHaveBeenCalledTimes(1)
  expect(staging.onStage).toHaveBeenCalledTimes(1)
  cleanup()
  const unstaging = rowActions()
  show(renderFileRow(change({ staged: true }), unstaging))
  expect(button(en['changes.unstage']).textContent).toBe('−')
  fireEvent.click(button(en['changes.unstage']))
  expect(unstaging.onStage).toHaveBeenCalledTimes(1)
})

it('offers no discard on an index-side row', () => {
  show(renderFileRow(change({ staged: true }), rowActions()))
  expect(screen.queryByRole('button', { name: en['changes.discard'] })).toBeNull()
})

it('arms the discard on the first press and executes on the second', () => {
  const arming = rowActions({ onDiscard: vi.fn(() => true) })
  show(renderFileRow(change(), arming))
  const control = button(en['changes.discard'])
  fireEvent.click(control)
  expect(arming.onDiscard).toHaveBeenCalledWith(0)
  // The arming press raises the confirmation itself rather than waiting for
  // another hover.
  expect(arming.showTipNow).toHaveBeenCalledWith(control, en['changes.discardTipArmed'])
  cleanup()
  const armed = rowActions({ armed: true, onDiscard: vi.fn(() => false) })
  const { container } = show(renderFileRow(change(), armed))
  const confirm = button(en['changes.discardConfirm'])
  expect(confirm.style.color).toBe('var(--dsw-alias-state-error-primary)')
  fireEvent.click(confirm)
  expect(armed.hideTip).toHaveBeenCalledTimes(1)
  expect(armed.onDiscard).toHaveBeenCalledWith(0)
  expect(armed.showTipNow).not.toHaveBeenCalled()
  expect(container.querySelector('.gp-file-row')?.className).toContain('gp-file-row')
})

it('leaves the armed tip alone when the press is the second of a double click', () => {
  const actions = rowActions({ armed: true })
  show(renderFileRow(change(), actions))
  fireEvent.click(button(en['changes.discardConfirm']), { detail: 2 })
  expect(actions.onDiscard).toHaveBeenCalledWith(2)
  // A double-click's second press must not withdraw the tip it just raised.
  expect(actions.hideTip).not.toHaveBeenCalled()
})

it('locks both row controls while an operation runs', () => {
  show(renderFileRow(change(), rowActions({ busy: true })))
  expect(button(en['changes.stage']).disabled).toBe(true)
  expect(button(en['changes.discard']).disabled).toBe(true)
})

it('repeats no directory for a file at the repository root', () => {
  const actions = rowActions({ showDir: true })
  const { queryByText, getByText } = show(renderFileRow(change({ path: 'README.md' }), actions))
  expect(getByText('README.md')).toBeTruthy()
  expect(queryByText('src')).toBeNull()
})

it('badges a status this build has no letter for rather than leaving the cell empty', () => {
  // The badge table is deliberately open (`Record<string, string>`), and a host
  // is another process that may report a status this build predates:
  // `statusClass` documents the same fallback for the class.
  const unknown = 'submodule' as GitChangeStatus
  const { container } = show(renderFileRow(change({ status: unknown }), rowActions()))
  expect(container.querySelector('.gp-status-badge')?.textContent).toBe('?')
})

it('reads a press that carries no click detail as a single press', () => {
  // Only a real mouse or pointer sequence carries detail; an activation
  // dispatched without it is one press, so an armed control confirms.
  const actions = rowActions({ armed: true })
  show(renderFileRow(change(), actions))
  fireEvent(button(en['changes.discardConfirm']), new Event('click', { bubbles: true }))
  expect(actions.onDiscard).toHaveBeenCalledWith(1)
  expect(actions.hideTip).toHaveBeenCalledTimes(1)
})

it('marks the row whose diff is open', () => {
  const { container } = show(renderFileRow(change(), rowActions({ active: true })))
  expect((container.querySelector('.gp-file-row') as HTMLElement).className).toContain('gp-file-row--active')
})

it('counts a directory, folds it, and picks the whole subtree', () => {
  const actions = dirActions({ pick: 'partial' })
  const { container, getByText } = show(renderDirRow(actions))
  expect(getByText('3')).toBeTruthy()
  const toggle = container.querySelector('.gp-dir-row__toggle') as HTMLButtonElement
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  fireEvent.click(toggle)
  expect(actions.onToggle).toHaveBeenCalledTimes(1)
  const box = container.querySelector('.gp-check') as HTMLInputElement
  expect(box.indeterminate).toBe(true)
  expect(box.checked).toBe(false)
  expect(box.getAttribute('aria-label')).toBe(actions.selectAllLabel)
  fireEvent.click(box)
  expect(actions.onTogglePick).toHaveBeenCalledTimes(1)
  // The pick must not also fold the directory it sits in.
  expect(actions.onToggle).toHaveBeenCalledTimes(1)
})

it('reads a folded directory as collapsed', () => {
  const actions = dirActions({ collapsed: true })
  const { container } = show(renderDirRow(actions))
  expect((container.querySelector('.gp-dir-row__toggle') as HTMLElement).getAttribute('aria-expanded')).toBe('false')
  expect((container.querySelector('.gp-dir-row') as HTMLElement).className).toContain('gp-dir-row--collapsed')
})

it('offers the stage and discard the caller gave it', () => {
  const actions = dirActions()
  show(renderDirRow(actions))
  fireEvent.click(button('Stage directory'))
  expect(actions.hideTip).toHaveBeenCalledTimes(1)
  expect(actions.stage?.onAct).toHaveBeenCalledTimes(1)
  fireEvent.click(button('Discard directory'))
  expect(actions.discard?.onAct).toHaveBeenCalledTimes(1)
})

it('drops a directory control that has nothing to act on, and locks the rest while busy', () => {
  const { queryByRole } = show(renderDirRow(dirActions({ stage: null, discard: null })))
  expect(queryByRole('button', { name: 'Stage directory' })).toBeNull()
  cleanup()
  const busy = dirActions({ busy: true })
  const { container } = show(renderDirRow(busy))
  expect(button('Stage directory').disabled).toBe(true)
  expect(button('Discard directory').disabled).toBe(true)
  expect((container.querySelector('.gp-check') as HTMLInputElement).disabled).toBe(true)
})

const STASH: StashEntry = { index: 0, sha: 'abcdef1', message: 'WIP on main', branch: 'main', relTime: '2m ago' }

function stashActions(overrides: Record<string, unknown> = {}) {
  return { busy: false, onApply: vi.fn(), onPop: vi.fn(), onDrop: vi.fn(), t, ...overrides }
}

it('shows a stash with the branch it was taken on and its age', () => {
  const { getByText } = show(renderStashRow(STASH, stashActions()))
  expect(getByText('WIP on main')).toBeTruthy()
  expect(getByText(en['stash.onBranch'].replace('{branch}', 'main'))).toBeTruthy()
  expect(getByText('2m ago')).toBeTruthy()
})

it('leaves out a branch or an age the host could not determine', () => {
  show(renderStashRow({ ...STASH, branch: null, relTime: '' }, stashActions()))
  expect(screen.queryByText(/on branch/u)).toBeNull()
  expect(screen.queryByText('2m ago')).toBeNull()
})

it('applies, pops and drops a stash', () => {
  const actions = stashActions()
  show(renderStashRow(STASH, actions))
  fireEvent.click(button(en['stash.apply']))
  fireEvent.click(button(en['stash.pop']))
  fireEvent.click(button(en['stash.drop']))
  expect([actions.onApply, actions.onPop, actions.onDrop].map(fn => (fn as ReturnType<typeof vi.fn>).mock.calls.length)).toEqual([1, 1, 1])
})

it('locks a stash row while the stack is being written', () => {
  show(renderStashRow(STASH, stashActions({ busy: true })))
  expect(button(en['stash.apply']).disabled).toBe(true)
  expect(button(en['stash.pop']).disabled).toBe(true)
  expect(button(en['stash.drop']).disabled).toBe(true)
})

it('hangs the caller menu props on the row', () => {
  const { container } = show(renderStashRow(STASH, stashActions({ menu: () => ({ 'data-menu-sha': STASH.sha }) })))
  expect((container.querySelector('.gp-stash-row') as HTMLElement).getAttribute('data-menu-sha')).toBe('abcdef1')
})

it('labels the group header with its honest count and folds it', () => {
  const context = ctx()
  const row: ChangeListRow = { kind: 'head', group: 'unstaged', count: 2, items: [change(), change({ path: 'b.ts' })], truncated: false, collapsible: true, frame: false, collapsed: false }
  const { getByText } = show(renderChangeRow(row, context, 40))
  expect(getByText(`${en['changes.groupUnstaged']} (2)`)).toBeTruthy()
  fireEvent.click(getByText(`${en['changes.groupUnstaged']} (2)`))
  expect(context.onToggleGroup).toHaveBeenCalledWith('unstaged')
})

it('shows the group header as checked when every loaded row is picked', () => {
  const context = ctx({ selected: new Set(['src/a.ts:w', 'b.ts:w']) })
  const row: ChangeListRow = { kind: 'head', group: 'unstaged', count: 2, items: [change(), change({ path: 'b.ts' })], truncated: false, collapsible: true, frame: false, collapsed: true }
  const { container } = show(renderChangeRow(row, context, 0))
  const box = container.querySelector('.gp-check') as HTMLInputElement
  expect(box.checked).toBe(true)
  expect(box.getAttribute('aria-label')).toBe(en['changes.selectAllGroup'].replace('{group}', en['changes.groupUnstaged']))
  fireEvent.click(box)
  expect(context.onPick).toHaveBeenCalledWith(row.items)
  // Picking from the header must not fold the group.
  expect(context.onToggleGroup).not.toHaveBeenCalled()
})

it('keeps a capped group header static and its select-all hidden', () => {
  const context = ctx()
  const row: ChangeListRow = { kind: 'head', group: 'untracked', count: 40, items: [change({ path: 'u.ts' })], truncated: true, collapsible: true, frame: false, collapsed: false }
  const { container, getByText } = show(renderChangeRow(row, context, 0))
  expect(getByText(`${en['changes.groupUntracked']} (40)`)).toBeTruthy()
  // The count covers rows the list never fetched; a checked box would lie.
  expect(container.querySelector('.gp-check')).toBeNull()
})

it('renders the empty frame of a group with no rows as a header that still folds', () => {
  const context = ctx()
  const row: ChangeListRow = { kind: 'head', group: 'staged', count: 0, items: [], truncated: false, collapsible: false, frame: true, collapsed: false }
  const { container } = show(renderChangeRow(row, context, 0))
  const head = container.querySelector('.gp-group-head') as HTMLElement
  expect(head.className).toContain('gp-group-head--frame')
  expect(head.className).not.toContain('gp-group-head--static')
  expect(container.querySelector('.gp-group-head__chev-spacer')).toBeNull()
  fireEvent.click(head)
  expect(context.onToggleGroup).toHaveBeenCalledWith('staged')
  expect(container.querySelector('.gp-check')).not.toBeNull()
})

it('renders a static header for a group whose rows all fell past the cap', () => {
  const context = ctx()
  const row: ChangeListRow = { kind: 'head', group: 'untracked', count: 0, items: [], truncated: false, collapsible: false, frame: false, collapsed: false }
  const { container } = show(renderChangeRow(row, context, 0))
  const head = container.querySelector('.gp-group-head') as HTMLElement
  expect(head.className).toContain('gp-group-head--static')
  fireEvent.click(head)
  expect(context.onToggleGroup).not.toHaveBeenCalled()
  expect(container.querySelector('.gp-group-head__chev-spacer')).not.toBeNull()
})

it('gives a directory row the actions its subtree supports', () => {
  const context = ctx()
  const row: ChangeListRow = {
    kind: 'dir', group: 'unstaged', path: 'src', name: 'src', depth: 1, collapsed: false,
    changes: [change(), change({ path: 'src/b.ts' })],
  }
  const { container } = show(renderChangeRow(row, context, 26))
  fireEvent.click(button(en['changes.dirStage']))
  expect(context.onStageDir).toHaveBeenCalledWith({ kind: 'stage', paths: ['src/a.ts', 'src/b.ts'] })
  fireEvent.click(button(en['changes.dirDiscard']))
  expect(context.onOpenDirDiscard).toHaveBeenCalledWith('unstaged', 'src')
  fireEvent.click(container.querySelector('.gp-dir-row__toggle') as Element)
  expect(context.onToggleDir).toHaveBeenCalledWith('unstaged', 'src')
  expect((container.querySelector('.gp-check') as HTMLElement).getAttribute('aria-label')).toBe(context.t('changes.selectAllDir', { n: 2 }))
})

it('offers a directory no control its subtree cannot support', () => {
  // A group whose rows all sit on the other side: nothing to stage, nothing to
  // discard (the working-tree command would have no path to act on).
  const context = ctx()
  const row: ChangeListRow = {
    kind: 'dir', group: 'unstaged', path: 'src', name: 'src', depth: 0, collapsed: false,
    changes: [change({ staged: true })],
  }
  const { queryByRole } = show(renderChangeRow(row, context, 0))
  expect(queryByRole('button', { name: en['changes.dirStage'] })).toBeNull()
  expect(queryByRole('button', { name: en['changes.dirDiscard'] })).toBeNull()
})

it('unstages a staged directory instead of staging it', () => {
  const context = ctx()
  const row: ChangeListRow = {
    kind: 'dir', group: 'staged', path: 'src', name: 'src', depth: 0, collapsed: false,
    changes: [change({ staged: true }), change({ path: 'src/b.ts', staged: true })],
  }
  const { container } = show(renderChangeRow(row, context, 0))
  const unstage = button(en['changes.dirUnstage'])
  expect(unstage.textContent).toBe('−')
  fireEvent.click(unstage)
  expect(context.onStageDir).toHaveBeenCalledWith({ kind: 'unstage', paths: ['src/a.ts', 'src/b.ts'] })
  // An index-side subtree has nothing to discard.
  expect(container.querySelector('.gp-dir-row__actions')?.children.length).toBe(1)
})

it('hangs the row and directory menu props the tab wired up', () => {
  const context = ctx({
    menuDir: v => ({ 'data-menu-dir': v.path, 'data-menu-count': String(v.paths.length), 'data-menu-discardable': v.discardable.join(',') }),
  })
  const dirRow: ChangeListRow = { kind: 'dir', group: 'unstaged', path: 'src', name: 'src', depth: 0, collapsed: false, changes: [change()] }
  const { container } = show(renderChangeRow(dirRow, context, 0))
  const dir = container.querySelector('.gp-changes__vrow') as HTMLElement
  expect(dir.getAttribute('data-menu-dir')).toBe('src')
  expect(dir.getAttribute('data-menu-count')).toBe('1')
  expect(dir.getAttribute('data-menu-discardable')).toBe('src/a.ts')
  cleanup()
  const fileCtx = ctx({ menuRow: v => ({ 'data-menu-row': v.path, 'data-menu-staged': String(v.staged) }) })
  const fileRow: ChangeListRow = { kind: 'file', change: change(), depth: 0 }
  const { container: fileBox } = show(renderChangeRow(fileRow, fileCtx, 0))
  const wrapper = fileBox.querySelector('.gp-changes__vrow') as HTMLElement
  expect(wrapper.getAttribute('data-menu-row')).toBe('src/a.ts')
  expect(wrapper.getAttribute('data-menu-staged')).toBe('false')
  expect(wrapper.style.top).toBe('0px')
})

it('reads the file row active only on the matching side', () => {
  const context = ctx({ activePath: 'src/a.ts', activeBase: 'staged', selected: new Set(['src/a.ts:w']) })
  const fileRow: ChangeListRow = { kind: 'file', change: change(), depth: 3 }
  const { container } = show(renderChangeRow(fileRow, context, 0))
  expect((container.querySelector('.gp-file-row') as HTMLElement).className).not.toContain('gp-file-row--active')
  expect((container.querySelector('.gp-changes__vrow') as HTMLElement).style.height).toBe('28px')
  cleanup()
  const staged = ctx({ activePath: 'src/a.ts', activeBase: 'worktree' })
  const { container: box } = show(renderChangeRow(fileRow, staged, 0))
  const row = box.querySelector('.gp-file-row') as HTMLElement
  expect(row.className).toContain('gp-file-row--active')
  fireEvent.click(button(en['changes.stage']))
  expect(staged.onStageRow).toHaveBeenCalledWith(fileRow.change)
})

it('routes a row press, a pick and a discard to the tab', () => {
  const context = ctx({ armedDiscard: 'src/a.ts:w', onDiscardRow: vi.fn(() => true), showTipNow: vi.fn() })
  const fileRow: ChangeListRow = { kind: 'file', change: change(), depth: 0 }
  const { container } = show(renderChangeRow(fileRow, context, 0))
  fireEvent.click(button(en['changes.discardConfirm']))
  expect(context.onDiscardRow).toHaveBeenCalledWith('src/a.ts:w', 0)
  const head = container.querySelector('.gp-changes__vrow') as HTMLElement
  expect(head.style.height).toBe('28px')
  fireEvent.click(button(en['changes.stage']))
  expect(context.hideTip).toHaveBeenCalled()
  // The row key carries the side, so acting on one side never lights the other.
  fireEvent.click(container.querySelector('.gp-check') as Element)
  expect(context.onToggleRow).toHaveBeenCalledWith('src/a.ts:w')
})

it('opens the picked row on the side it belongs to', () => {
  const context = ctx()
  const fileRow: ChangeListRow = { kind: 'file', change: change({ staged: true }), depth: 0 }
  const { getByText } = show(renderChangeRow(fileRow, context, 0))
  fireEvent.click(getByText('a.ts'))
  expect(context.onOpenRow).toHaveBeenCalledWith('src/a.ts', 'staged')
  cleanup()
  const worktree = ctx()
  const { getByText: text } = show(renderChangeRow({ kind: 'file', change: change(), depth: 0 }, worktree, 0))
  fireEvent.click(text('a.ts'))
  expect(worktree.onOpenRow).toHaveBeenCalledWith('src/a.ts', 'worktree')
})

it('picks a whole directory subtree from its own row', () => {
  const context = ctx()
  const row: ChangeListRow = { kind: 'dir', group: 'unstaged', path: 'src', name: 'src', depth: 0, collapsed: false, changes: [change(), change({ path: 'src/b.ts' })] }
  const { container } = show(renderChangeRow(row, context, 0))
  fireEvent.click(container.querySelector('.gp-check') as Element)
  expect(context.onPick).toHaveBeenCalledWith(row.changes)
})

it('collects a stash message and pushes it', () => {
  const onStash = vi.fn()
  show(<StashPushModal onClose={vi.fn()} onStash={onStash} error={null} t={t} />)
  const field = screen.getByRole('textbox') as HTMLInputElement
  expect(field.getAttribute('placeholder')).toBe(en['stash.messagePlaceholder'])
  fireEvent.change(field, { target: { value: 'wip: rows' } })
  fireEvent.keyDown(field, { key: 'a' })
  expect(onStash).not.toHaveBeenCalled()
  fireEvent.keyDown(field, { key: 'Enter' })
  expect(onStash).toHaveBeenCalledWith('wip: rows')
})

it('pushes one stash for one gesture, even on a doubled Enter', async () => {
  let release = (): void => {}
  const onStash = vi.fn(() => new Promise<void>((resolve) => { release = resolve }))
  show(<StashPushModal onClose={vi.fn()} onStash={onStash} error={null} t={t} />)
  const field = screen.getByRole('textbox')
  fireEvent.keyDown(field, { key: 'Enter' })
  expect(onStash).toHaveBeenCalledTimes(1)
  // The field stays focusable while the write runs, so a second Enter reaches
  // the form again — the guard, not the disabled button, is what refuses it.
  fireEvent.keyDown(field, { key: 'Enter' })
  expect(onStash).toHaveBeenCalledTimes(1)
  expect((screen.getByRole('button', { name: en['stash.save'] }) as HTMLButtonElement).disabled).toBe(true)
  await act(async () => { release(); await Promise.resolve() })
  expect((screen.getByRole('button', { name: en['stash.save'] }) as HTMLButtonElement).disabled).toBe(false)
})

it('saves from the confirm button and closes with cancel', () => {
  const onStash = vi.fn()
  const onClose = vi.fn()
  show(<StashPushModal onClose={onClose} onStash={onStash} error={null} t={t} />)
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'note' } })
  fireEvent.click(screen.getByRole('button', { name: en['stash.save'] }))
  expect(onStash).toHaveBeenCalledWith('note')
  fireEvent.click(screen.getByRole('button', { name: en['common.cancel'] }))
  expect(onClose).toHaveBeenCalledTimes(1)
})

it('shows a failed push without closing the dialog', () => {
  const onClose = vi.fn()
  show(<StashPushModal onClose={onClose} onStash={vi.fn()} error={en['error.generic']} t={t} />)
  expect(screen.getByText(en['error.generic'])).toBeTruthy()
  expect(screen.getByRole('dialog').getAttribute('aria-label')).toBe(en['stash.title'])
  expect(onClose).not.toHaveBeenCalled()
})
