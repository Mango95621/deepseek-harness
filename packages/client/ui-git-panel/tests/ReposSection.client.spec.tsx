// @vitest-environment jsdom
/**
 * The docked repository list: what a row is allowed to print, the workspace-file
 * offer, the live query, the collapsing head and the copy line.
 *
 * The rule under test is the block's own: state on a row may only come from data
 * that row was sampled with. The checked row reports its snapshot, an own-family
 * row may repeat the branch git reported for free, and a scanned foreign
 * repository says nothing until it is checked.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ReposSection } from '../src/client/ReposSection.tsx'
import type { RepoChoice } from '../src/client/repo-list.ts'
import type { OpT } from '../src/client/ops-modals.tsx'
import { en } from '../src/client/locales.ts'
import type { GitRemote, GitSnapshot } from '../src/client/types.ts'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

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
    truncated: false, refreshIntervalMs: 0, showInputPill: false, defaultDiffView: 'split',
    graphStyle: 'compact', fontDelta: 0, suggestEnabled: false, checkedAt: 1,
    ...over,
  }
}

const WS: RepoChoice = { path: '', name: 'app', root: '/work/app', kind: 'workspace', role: 'main', branch: 'main' }
const PLAIN_WS: RepoChoice = { path: '', name: 'app', root: '/work/app', kind: 'workspace', branch: 'main' }
const WT: RepoChoice = { path: '.agents/worktrees/fix', name: 'fix', root: '/work/app/.agents/worktrees/fix', kind: 'worktree', role: 'linked', branch: 'fix/pill' }
const NESTED: RepoChoice = { path: 'packages/other', name: 'other', root: '/work/app/packages/other', kind: 'repo', branch: 'main' }
const EXT: RepoChoice = { path: '../outside', name: 'outside', root: '/work/outside', kind: 'external', branch: null }
/** A root the session's project declares: an absolute row, as the host lists a
 * root no relative selector reaches (ADR-0048). */
const PROJECT: RepoChoice = { path: '\\\\10.10.30.6\\work\\lib', name: 'lib', root: '\\\\10.10.30.6\\work\\lib', kind: 'external', certifiedBy: 'project', branch: 'main' }
/** The same directory as a list anchored at it carries it: a workspace row
 * addressed by its root, with no provenance left on the row (ADR-0048). */
const ANCHORED: RepoChoice = { path: '\\\\10.10.30.6\\work\\lib', name: 'lib', root: '\\\\10.10.30.6\\work\\lib', kind: 'workspace', branch: 'main' }
const GONE: RepoChoice = { path: 'gone', name: 'gone', root: '/work/gone', kind: 'repo', disabled: 'stale' }
const LOCKED: RepoChoice = { path: 'packages/locked', name: 'locked', root: '/work/app/packages/locked', kind: 'repo', role: 'linked', branch: 'topic', locked: true }

const DEEP: RepoChoice = { path: 'deep/thing', name: 'thing', root: '/srv/zzz/thing', kind: 'repo' }

const FAMILY: readonly RepoChoice[] = [WS, WT, NESTED, EXT]
// The disabled row sits between two choosable ones, so keyboard travel has to step over it.
const MANY: readonly RepoChoice[] = [WS, WT, NESTED, GONE, EXT]
const DETACHED_WT: RepoChoice = { ...WT, branch: null }

type Props = Parameters<typeof ReposSection>[0]

function open(over: Partial<Props> & { choices: readonly RepoChoice[] }): {
  readonly onChoose: ReturnType<typeof vi.fn>
  readonly view: ReturnType<typeof render>
  rerender: (next: Partial<Props>) => void
} {
  const onChoose = vi.fn()
  const withDefaults = (extra: Partial<Props>): Props => ({ current: '', snapshot: null, onChoose, t, ...over, ...extra })
  const element = (extra: Partial<Props> = {}): ReturnType<typeof render> => render(<ReposSection {...withDefaults(extra)} />)
  const view = element()
  return { onChoose, view, rerender: next => view.rerender(<ReposSection {...withDefaults(next)} />) }
}

const rowButtons = (): HTMLButtonElement[] => [...document.querySelectorAll<HTMLButtonElement>('.gp-repolist__item')]
const rowFor = (name: string): HTMLButtonElement => rowButtons().find(b => b.textContent?.includes(name))!
const searchBox = (): HTMLInputElement => screen.getByPlaceholderText(en['repos.searchPlaceholder'])
const listBox = (): HTMLDivElement => document.querySelector('.gp-repolist__list')!

it('renders nothing for a lone checkout with nothing to say about the workspace file', () => {
  const { view } = open({ choices: [WS] })
  expect(view.container.firstChild).toBeNull()
})

it('renders a lone checkout when a workspace file is sitting in the directory', () => {
  open({ choices: [WS], workspaceHint: { state: 'available', file: '/work/app/app.code-workspace' }, onEnableWorkspace: () => {} })
  expect(screen.getByText(en['repos.workspaceAvailable'].replace('{file}', 'app.code-workspace'))).not.toBeNull()
  expect(screen.getByRole('button', { name: en['repos.workspaceEnable'] })).not.toBeNull()
  // One checkout is still not a choice: the block exists for the offer alone.
  expect(rowButtons()).toHaveLength(1)
})

it('keeps the offer off the row when the settings service is unreachable', () => {
  open({ choices: [WS], workspaceHint: { state: 'available', file: '/work/app/app.code-workspace' } })
  expect(screen.getByText(en['repos.workspaceAvailable'].replace('{file}', 'app.code-workspace'))).not.toBeNull()
  expect(screen.queryByRole('button', { name: en['repos.workspaceEnable'] })).toBeNull()
})

it('states a workspace file that is configured but unusable', () => {
  open({ choices: FAMILY, workspaceHint: { state: 'invalid', file: '/work/app/x.code-workspace', reason: 'size' } })
  expect(screen.getByText(en['repos.workspaceInvalidSize'].replace('{file}', 'x.code-workspace'), { exact: false })).not.toBeNull()
  expect(screen.queryByRole('button', { name: en['repos.workspaceEnable'] })).toBeNull()
})

it('offers the retry that reads both discovery sources', () => {
  const onRetryWorkspace = vi.fn()
  open({ choices: FAMILY, worktreesFailed: true, onRetryWorkspace, workspaceWorking: true })
  const retry = screen.getByRole<HTMLButtonElement>('button', { name: en['repos.workspaceRetry'] })
  expect(retry.disabled, 'the retry reports its own progress').toBe(true)
  expect(screen.getByText(en['repos.worktreesFailed'])).not.toBeNull()
  fireEvent.click(retry)
  expect(onRetryWorkspace).not.toHaveBeenCalled()
})

it('states a refused switch and keeps the offer on the row', () => {
  open({ choices: FAMILY, workspaceFailed: true, workspaceHint: { state: 'available', file: 'a.code-workspace' }, onEnableWorkspace: () => {} })
  expect(screen.getByText(en['repos.workspaceEnableFailed'])).not.toBeNull()
})

it('turns the workspace setting on from the hint row', () => {
  const onEnableWorkspace = vi.fn()
  open({ choices: FAMILY, workspaceHint: { state: 'available', file: '/work/app/a.code-workspace' }, onEnableWorkspace, workspaceEnabling: true })
  const button = screen.getByRole<HTMLButtonElement>('button', { name: en['repos.workspaceEnabling'] })
  expect(button.disabled).toBe(true)
  fireEvent.click(button)
  expect(onEnableWorkspace).not.toHaveBeenCalled()
})

it('clicks the enable action when the write is idle', () => {
  const onEnableWorkspace = vi.fn()
  open({ choices: FAMILY, workspaceHint: { state: 'available', file: 'a.code-workspace' }, onEnableWorkspace })
  fireEvent.click(screen.getByRole('button', { name: en['repos.workspaceEnable'] }))
  expect(onEnableWorkspace).toHaveBeenCalledTimes(1)
})

it('says several workspace files at once without offering one', () => {
  open({ choices: FAMILY, workspaceHint: { state: 'available', file: 'a.code-workspace', count: 3 } })
  expect(screen.getByText(en['repos.workspaceMany'].replace('{n}', '3'))).not.toBeNull()
})

it('lists one section flat and both sections with their counts', () => {
  const { view } = open({ choices: [WS, PROJECT] })
  expect(view.container.querySelector('.gp-repolist__groups'), 'roots need no heading over them').toBeNull()
  expect(screen.getByRole('list', { name: en['tab.repos'] })).not.toBeNull()
  cleanup()
  const grouped = open({ choices: FAMILY, current: '' })
  expect(grouped.view.container.querySelector('.gp-repolist__groups')).not.toBeNull()
  expect(screen.getByRole('group', { name: en['repos.group.roots'] })).not.toBeNull()
  expect(screen.getByRole('group', { name: en['repos.group.checkouts'] })).not.toBeNull()
  expect(screen.getByRole('list', { name: en['repos.group.roots'] })).not.toBeNull()
})

it('counts the selectable rows of a section that holds a disabled one', () => {
  open({ choices: MANY })
  const checkouts = screen.getByRole('group', { name: en['repos.group.checkouts'] })
  const badge = checkouts.querySelector('.gp-repolist__groupcount')
  expect(badge?.textContent, 'three of the four checkouts can be chosen').toBe('3/4')
  expect(badge?.getAttribute('aria-label')).toBe(en['repos.countAria'].replace('{n}', '3').replace('{m}', '4'))
})

it('lifts a project root beside the session root, one click away', () => {
  // The layout rule: the roots the panel switches between share one section,
  // and picking a project root switches the panes to it in one click instead of
  // the click it took to reach the root's own row under the checkouts.
  const { onChoose } = open({ choices: [WS, PROJECT, NESTED], current: '' })
  const roots = screen.getByRole('group', { name: en['repos.group.roots'] })
  const rootRows = within(roots).getAllByRole('button')
  expect(within(rootRows[0]!).getByText('app'), 'the session checkout leads, in the host order').not.toBeNull()
  expect(within(rootRows[1]!).getByText('lib'), 'and the project root is its peer').not.toBeNull()
  expect(within(rootRows[0]!).getByText(en['repos.sessionTag']), 'the row the Session works in says so').not.toBeNull()
  expect(within(rootRows[1]!).getByText(en['repos.projectTag']), 'a declared root says what declares it').not.toBeNull()
  expect(within(rootRows[0]!).getByText(en['repos.mainTag'])).not.toBeNull()
  fireEvent.click(rootRows[1]!)
  expect(onChoose).toHaveBeenCalledExactlyOnceWith(PROJECT.path)
  // The checkout the session root carries sits below, under its own heading.
  const checkouts = screen.getByRole('group', { name: en['repos.group.checkouts'] })
  expect(within(checkouts).getAllByRole('button')).toHaveLength(1)
  expect(within(checkouts).getByText('other (packages/other)')).not.toBeNull()
})

it('keeps an anchored root beside the session root instead of dropping it into the checkouts', () => {
  // A list anchored at a project root lists that root as a workspace row
  // addressed by its own path, and the row carries no `certifiedBy` any more
  // (ADR-0048). It stays where the same directory sat before the pick, so
  // switching to a root never moves its row into another section.
  open({ choices: [WS, ANCHORED, NESTED], current: ANCHORED.path })
  const roots = screen.getByRole('group', { name: en['repos.group.roots'] })
  const rootRows = within(roots).getAllByRole('button')
  expect(rootRows).toHaveLength(2)
  expect(within(rootRows[0]!).getByText('app'), 'the session root the anchored list still carries').not.toBeNull()
  expect(rootRows[1]!.getAttribute('aria-current'), 'the anchored root is the one the panes act on').toBe('true')
  expect(within(rootRows[1]!).getByText('lib')).not.toBeNull()
  const checkouts = screen.getByRole('group', { name: en['repos.group.checkouts'] })
  expect(within(checkouts).getAllByRole('button'), 'and what the anchored root carries sits below it').toHaveLength(1)
})

it('marks the checked row and picks another one on click', () => {
  const { onChoose } = open({ choices: FAMILY, current: '' })
  expect(rowFor('app').getAttribute('aria-current')).toBe('true')
  expect(rowFor('fix/pill').getAttribute('aria-current')).toBeNull()
  fireEvent.click(rowFor('fix/pill'))
  expect(onChoose).toHaveBeenCalledWith('.agents/worktrees/fix')
  fireEvent.click(rowFor('app'))
  expect(onChoose, 'picking the checkout the panes already act on is a no-op').toHaveBeenCalledTimes(1)
})

it('states why a row cannot be chosen and refuses the click', () => {
  const { onChoose } = open({ choices: MANY })
  const gone = rowFor('gone')
  expect(gone.disabled).toBe(true)
  expect(screen.getByText(en['repos.disabled.stale'])).not.toBeNull()
  fireEvent.click(gone)
  expect(onChoose).not.toHaveBeenCalled()
  expect(gone.getAttribute('aria-current')).toBeNull()
})

it('prints the branch a row reports, and says so when HEAD is detached', () => {
  open({ choices: [WS, DETACHED_WT] })
  expect(screen.getByText(en['pill.detached'])).not.toBeNull()
  expect(rowFor('app').querySelector('.gp-repolist__branch')?.textContent).toBe('main')
})

it('reports the checked row from its snapshot, not from the scan', () => {
  open({ choices: [WS, WT], current: '.agents/worktrees/fix', snapshot: snapshot({ root: '/work/app/.agents/worktrees/fix', branch: 'fix/pill' }) })
  // The label already states the branch, so the chip has nothing to add.
  expect(rowFor('fix/pill').querySelector('.gp-repolist__branch')).toBeNull()
})

it('tags the session root, the main worktree and a locked checkout', () => {
  open({ choices: [WS, LOCKED] })
  const tags = [...document.querySelectorAll('.gp-repolist__tag')].map(n => n.textContent)
  expect(tags, 'the row the Session works in says so beside its other facts').toEqual([en['repos.sessionTag'], en['repos.mainTag'], en['repos.lockedTag']])
})

it('tags a repository the session project configures', () => {
  // The row comes from the deployment's configuration rather than from
  // anything under the workspace, which the path line alone cannot say.
  open({ choices: [WS, { ...EXT, certifiedBy: 'project' }, { ...EXT, path: '../file', name: 'file', root: '/work/file', certifiedBy: 'code-workspace' }] })
  const tags = [...document.querySelectorAll('.gp-repolist__tag')].map(n => n.textContent)
  expect(tags, 'only the project-certified row is tagged').toEqual([en['repos.sessionTag'], en['repos.mainTag'], en['repos.projectTag']])
  expect(rowFor('outside').querySelector('.gp-repolist__tag')?.textContent).toBe(en['repos.projectTag'])
  expect(rowFor('file').querySelector('.gp-repolist__tag'), 'the workspace file speaks for itself').toBeNull()
})

it('badges the checked row with its uncommitted file count', () => {
  open({ choices: [WS, WT], current: '', snapshot: snapshot({ staged: 2, modified: 1, untracked: 3 }) })
  const count = document.querySelector('.gp-repolist__count')
  expect(count?.textContent).toBe('6')
  expect(count?.getAttribute('aria-label')).toBe(en['repos.changedCount'].replace('{n}', '6'))
})

it('leaves the count off every unchecked row', () => {
  open({ choices: [WS, WT], current: '', snapshot: snapshot({ staged: 1 }) })
  expect(rowFor('app').querySelector('.gp-repolist__count')?.textContent).toBe('1')
  expect(rowFor('fix/pill').querySelector('.gp-repolist__count'), 'only the sampled checkout may report a count').toBeNull()
})

it('states the session tag on the one row with no path line', () => {
  open({ choices: [PLAIN_WS, WT] })
  expect(rowFor('app').querySelector('.gp-repolist__meta')?.textContent).toBe(en['repos.sessionTag'])
  expect(rowFor('app').querySelector('.gp-repolist__path')).toBeNull()
  expect(rowFor('fix/pill').querySelector('.gp-repolist__path')?.textContent).toBe('.agents/worktrees/fix')
})

it('hands right-click props to a choosable row only', () => {
  const rowMenu = vi.fn((choice: RepoChoice) => ({ 'data-menu': choice.path }))
  open({ choices: MANY, rowMenu })
  expect(rowFor('app').hasAttribute('data-menu')).toBe(true)
  expect(rowFor('gone').hasAttribute('data-menu'), 'a disabled row offers nothing to act on').toBe(false)
  expect(rowMenu).not.toHaveBeenCalledWith(GONE)
  cleanup()
  open({ choices: FAMILY })
  expect(rowFor('app').hasAttribute('data-menu')).toBe(false)
})

it('shows the search box only from four rows up, and keeps a live one on a short list', () => {
  open({ choices: [WS, WT] , onQueryChange: () => {} })
  expect(screen.queryByPlaceholderText(en['repos.searchPlaceholder'])).toBeNull()
  cleanup()
  open({ choices: FAMILY, onQueryChange: () => {} })
  expect(searchBox()).not.toBeNull()
  cleanup()
  open({ choices: [WS, WT], query: 'fix', onQueryChange: () => {} })
  expect(searchBox().value).toBe('fix')
})

it('filters the rows, highlights the terms and counts the matches', () => {
  open({ choices: MANY, query: 'other', onQueryChange: () => {} })
  expect(rowButtons().map(b => b.textContent)).toHaveLength(1)
  const hit = document.querySelector('.gp-repolist__hit')
  expect(hit?.textContent, 'the term is marked in the label it matched').toBe('other')
  expect(document.querySelector('.gp-repolist__groupcount'), 'the one surviving group needs no header').toBeNull()
  expect(screen.getByRole('img', { name: en['repos.searchCount'].replace('{n}', '1') })).not.toBeNull()
  expect(screen.getByRole('button', { name: en['repos.searchClear'] })).not.toBeNull()
})

it('keeps both sections while the query leaves a row in each', () => {
  open({ choices: MANY, query: 'work', onQueryChange: () => {} })
  const roots = screen.getByRole('group', { name: en['repos.group.roots'] }).querySelector('.gp-repolist__groupcount')
  expect(roots?.textContent, 'the session root survived the query').toBe('1')
  const badge = screen.getByRole('group', { name: en['repos.group.checkouts'] }).querySelector('.gp-repolist__groupcount')
  expect(badge?.textContent, 'each header counts what the query left').toBe('3/4')
  expect(rowButtons()).toHaveLength(5)
})

it('shows a fragment of the absolute root when the terms match it alone', () => {
  open({ choices: [WS, DEEP], query: 'zzz', onQueryChange: () => {} })
  const path = document.querySelector('.gp-repolist__path')
  expect(path?.textContent, 'a row that matched must show where from').toBe('/srv/zzz/thing')
  expect(document.querySelector('.gp-repolist__hit')?.textContent).toBe('zzz')
})

it('states a query that matches nothing, with the way out', () => {
  const onQueryChange = vi.fn()
  open({ choices: MANY, query: 'zzz-none', onQueryChange })
  expect(screen.getByRole('status').textContent).toBe(en['repos.searchEmpty'])
  expect(screen.queryByRole('list')).toBeNull()
  fireEvent.click(document.querySelector('.gp-repolist__empty-clear')!)
  expect(onQueryChange).toHaveBeenCalledWith('')
})

it('never highlights a disabled row: its terms matched the reason, not the name', () => {
  open({ choices: MANY, query: 'stale', onQueryChange: () => {} })
  expect(rowFor('gone')).not.toBeNull()
  expect(document.querySelector('.gp-repolist__hit')).toBeNull()
})

it('clears the query and hands focus back to the box that filters', () => {
  const onQueryChange = vi.fn()
  open({ choices: FAMILY, query: 'fix', onQueryChange })
  fireEvent.click(screen.getByRole('button', { name: en['repos.searchClear'] }))
  expect(onQueryChange).toHaveBeenCalledWith('')
  expect(document.activeElement).toBe(searchBox())
})

it('hands focus to the head line when the list is too short for the box', () => {
  const onQueryChange = vi.fn()
  open({ choices: [WS, WT], query: 'fix', onQueryChange })
  fireEvent.click(screen.getByRole('button', { name: en['repos.searchClear'] }))
  expect(onQueryChange).toHaveBeenCalledWith('')
  expect(document.activeElement).toBe(document.querySelector('.gp-repolist__head'))
})

it('types into the query and steps into the results on ArrowDown', () => {
  const onQueryChange = vi.fn()
  open({ choices: MANY, query: 'a', onQueryChange })
  fireEvent.change(searchBox(), { target: { value: 'other' } })
  expect(onQueryChange).toHaveBeenCalledWith('other')
  fireEvent.keyDown(searchBox(), { key: 'ArrowDown' })
  expect(document.activeElement, 'the first choosable row takes the caret').toBe(rowButtons()[0])
})

it('ignores an arrow key pressed on a row that cannot be chosen', () => {
  open({ choices: MANY })
  const gone = rowButtons()[3]!
  fireEvent.keyDown(gone, { key: 'ArrowDown' })
  expect(document.activeElement, 'an unreachable row is not a position in the walk').not.toBe(gone)
})

it('leaves an ordinary keystroke to the input', () => {
  const onQueryChange = vi.fn()
  open({ choices: MANY, query: '', onQueryChange })
  const event = new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true })
  searchBox().dispatchEvent(event)
  expect(event.defaultPrevented).toBe(false)
  expect(onQueryChange).not.toHaveBeenCalled()
})

it('leaves the caret in the box when the query leaves no choosable row', () => {
  open({ choices: MANY, query: 'stale', onQueryChange: () => {} })
  searchBox().focus()
  fireEvent.keyDown(searchBox(), { key: 'ArrowDown' })
  expect(document.activeElement, 'the only surviving row is disabled').toBe(searchBox())
})

it('moves the caret to the head when typing the query away removes the box', () => {
  const onQueryChange = vi.fn()
  open({ choices: [WS, WT], query: 'x', onQueryChange })
  fireEvent.change(searchBox(), { target: { value: '' } })
  expect(onQueryChange).toHaveBeenCalledWith('')
  expect(document.activeElement).toBe(document.querySelector('.gp-repolist__head'))
})

it('lets Escape clear a live query and stop there', () => {
  const onQueryChange = vi.fn()
  open({ choices: MANY, query: 'fix', onQueryChange })
  const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  searchBox().dispatchEvent(event)
  expect(event.defaultPrevented, 'the keystroke cannot also close the sheet holding the list').toBe(true)
  expect(onQueryChange).toHaveBeenCalledWith('')
})

it('leaves Escape to the surface holding the list when the query is empty', () => {
  open({ choices: FAMILY, onQueryChange: () => {} })
  const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  searchBox().dispatchEvent(event)
  expect(event.defaultPrevented).toBe(false)
})

it('leaves an Escape that only cancels an IME candidate list alone', () => {
  const onQueryChange = vi.fn()
  open({ choices: MANY, query: 'fix', onQueryChange })
  searchBox().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }))
  expect(onQueryChange).not.toHaveBeenCalled()
})

it('walks the choosable rows with the arrow keys and skips a disabled one', () => {
  open({ choices: MANY })
  const rows = rowButtons()
  const enabled = rows.filter(b => !b.disabled)
  expect(rows.map(b => b.disabled)).toEqual([false, false, false, true, false])
  fireEvent.keyDown(rows[2]!, { key: 'ArrowDown' })
  expect(document.activeElement, 'the disabled row is not a stop').toBe(enabled[3])
  fireEvent.keyDown(enabled[3]!, { key: 'ArrowUp' })
  expect(document.activeElement, 'walking back up steps over it too').toBe(rows[2])
  fireEvent.keyDown(rows[2]!, { key: 'Enter' })
  expect(document.activeElement, 'Enter types, it never picks').toBe(rows[2])
  fireEvent.keyDown(listBox(), { key: 'ArrowDown' })
  expect(document.activeElement, 'the box itself is not a row').toBe(rows[2])
  fireEvent.keyDown(enabled[enabled.length - 1]!, { key: 'ArrowDown' })
  expect(document.activeElement, 'the last row is the end of the walk').toBe(rows[2])
})

it('folds and unfolds through the head line, which stays a button', () => {
  const onToggleCollapse = vi.fn()
  open({ choices: FAMILY, collapsed: true, onToggleCollapse })
  const head = document.querySelector<HTMLButtonElement>('.gp-repolist__head')
  expect(head?.getAttribute('aria-expanded')).toBe('false')
  expect(head?.getAttribute('aria-controls')).toBe(listBox().id)
  expect(head?.getAttribute('aria-label')).toBe(`${en['repos.expand']}: ${en['tab.repos']} (4) app`)
  fireEvent.click(head!)
  expect(onToggleCollapse).toHaveBeenCalledTimes(1)
  expect(document.querySelector('.gp-repolist__body')?.getAttribute('data-collapsed')).toBe('true')
})

it('unfolds to the full label, the count and no selected chip', () => {
  open({ choices: MANY, collapsed: false, onToggleCollapse: () => {} })
  const head = document.querySelector('.gp-repolist__head')
  expect(head?.getAttribute('aria-expanded')).toBe('true')
  expect(head?.textContent).toContain(en['tab.repos'])
  expect(head?.textContent).toContain('4/5')
  expect(document.querySelector('.gp-repolist__selected')).toBeNull()
  expect(document.querySelector('.gp-repolist__labeltext')?.textContent).toBe(en['tab.repos'])
  const countLabel = en['repos.countAria'].replace('{n}', '4').replace('{m}', '5')
  expect(head?.getAttribute('aria-label'), 'a count of every row hides which are unselectable').toBe(`${en['repos.collapse']}: ${en['tab.repos']} (${countLabel}) app`)
})

it('keeps the head as a static line when there is nothing to toggle', () => {
  open({ choices: FAMILY, collapsed: true })
  expect(document.querySelector('button.gp-repolist__head')).toBeNull()
  expect(document.querySelector('.gp-repolist__head--static')).not.toBeNull()
})

it('counts the whole list in the head badge, disabled rows included', () => {
  open({ choices: MANY, current: 'gone' })
  const badge = document.querySelector('.gp-repolist__badge')
  expect(badge?.textContent).toBe('4/5')
  expect(badge?.getAttribute('role')).toBe('img')
  expect(badge?.getAttribute('aria-label')).toBe(en['repos.countAria'].replace('{n}', '4').replace('{m}', '5'))
})

it('names the checkout the panes act on, and its path, on the copy line', () => {
  open({ choices: FAMILY, current: 'packages/other' })
  const root = document.querySelector<HTMLButtonElement>('.gp-repolist__root')
  expect(root?.getAttribute('aria-label')).toBe(en['repos.copyRoot'])
  expect(root?.textContent).toContain('/work/app/packages/other')
  expect(document.querySelector('.gp-repolist__selected')).toBeNull()
})

it('names the checked checkout in the collapsed head', () => {
  open({ choices: FAMILY, current: 'packages/other', collapsed: true, onToggleCollapse: () => {} })
  expect(document.querySelector('.gp-repolist__selected')?.textContent).toBe('other (packages/other)')
  expect(document.querySelector('.gp-repolist__labeltext')).toBeNull()
  expect(document.querySelector('.gp-repolist__label')?.getAttribute('aria-label')).toBe(en['tab.repos'])
})

it('names no checkout when the panes act on one the list does not carry', () => {
  open({ choices: FAMILY, current: 'gone-from-list', collapsed: true, onToggleCollapse: () => {} })
  expect(document.querySelector('.gp-repolist__selected')).toBeNull()
  expect(document.querySelector('.gp-repolist__badge')?.textContent).toBe('4')
  expect(document.querySelector('.gp-repolist__badge')?.getAttribute('role')).toBeNull()
  const head = document.querySelector('.gp-repolist__head')
  expect(head?.getAttribute('aria-label')).toBe(`${en['repos.expand']}: ${en['tab.repos']} (4)`)
})

it('copies the checkout path and confirms it in place', async () => {
  const writeText = vi.fn(async () => {})
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
  open({ choices: FAMILY, current: '' })
  fireEvent.click(document.querySelector('.gp-repolist__root')!)
  await waitFor(() => { expect(screen.getByText(en['repos.rootCopied'])).not.toBeNull() })
  expect(writeText).toHaveBeenCalledWith('/work/app')
  const root = document.querySelector('.gp-repolist__root')
  expect(root?.getAttribute('aria-label')).toBe(en['repos.rootCopied'])
  expect(root?.getAttribute('hidden'), 'a folded block hides the path line').toBeNull()
})

it('offers no copy line for a checkout with no absolute root', () => {
  open({ choices: [{ ...WS, root: '' }, WT] })
  expect(document.querySelector('.gp-repolist__root')).toBeNull()
})

it('hides the copy line while the block is folded', () => {
  open({ choices: FAMILY, current: '', collapsed: true, onToggleCollapse: () => {} })
  expect(document.querySelector('.gp-repolist__root')?.hasAttribute('hidden')).toBe(true)
})

it('states that the host stopped at the worktree ceiling', () => {
  open({ choices: FAMILY, truncated: true })
  expect(screen.getByText(en['repos.truncated'])).not.toBeNull()
  cleanup()
  open({ choices: FAMILY })
  expect(screen.queryByText(en['repos.truncated'])).toBeNull()
})

it('re-measures the fill when the checked row moves to a filtered row', () => {
  const { rerender } = open({ choices: MANY, current: '' })
  expect(document.querySelector('.gp-repolist__item--active')?.textContent).toContain('app')
  rerender({ current: 'packages/other' })
  expect(document.querySelector('.gp-repolist__item--active')?.textContent).toContain('other')
})
