// @vitest-environment jsdom
/**
 * The file browser's tree renderer: the loading/error/empty/truncated rows, the
 * directory and file rows with their Git marks, folded package chains, ignored
 * entries, and the selection and expansion state each row reports.
 */
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { JSX, ReactNode } from 'react'
import { renderTree, type TreeCbs } from '../src/client/files-tree.tsx'
import { indexFilesGitStatus } from '../src/client/files-git-status.ts'
import { en } from '../src/client/locales.ts'
import { MENU_KIND } from '../src/client/menu-owners.ts'
import type { Loaded } from '../src/client/files-types.ts'
import type { DirEntry, GitChange } from '../src/client/types.ts'
import type { MenuTriggerHandlers } from '../src/client/menu-types.ts'

afterEach(cleanup)

const t = (key: keyof typeof en, params?: Record<string, string | number>): string => {
  const raw = en[key]
  if (params === undefined) return raw
  return raw.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? ''))
}

const ORIGIN = { key: '', gen: 0, root: '/repo', head: 'abc' as string | null | undefined }

function ready(entries: readonly DirEntry[], overrides: Partial<{ truncated: boolean; origin: typeof ORIGIN }> = {}): Loaded {
  return { status: 'ready', entries, truncated: overrides.truncated ?? false, origin: overrides.origin ?? ORIGIN }
}

const file = (name: string, extra: Partial<DirEntry> = {}): DirEntry => ({ name, dir: false, ...extra })
const dir = (name: string, extra: Partial<DirEntry> = {}): DirEntry => ({ name, dir: true, ...extra })

function draw(dirs: ReadonlyMap<string, Loaded>, overrides: Partial<TreeCbs> = {}, dirPath = '', depth = 0): JSX.Element {
  const cbs: TreeCbs = {
    dirs, open: new Set(['']), selected: null,
    toggleDir: () => {}, selectFile: () => {},
    gitStatus: null, statusRoot: undefined, statusHead: undefined, t,
    ...overrides,
  }
  return <div>{renderTree(dirPath, depth, cbs)}</div>
}

function drawIn(dirs: ReadonlyMap<string, Loaded>, overrides: Partial<TreeCbs> = {}, dirPath = '', depth = 0): HTMLElement {
  return render(draw(dirs, overrides, dirPath, depth)).container
}

const rows = (container: HTMLElement): HTMLElement[] => [...container.querySelectorAll<HTMLElement>('.gp-tree-row')]
const labels = (container: HTMLElement): (string | null)[] => rows(container).map(row => row.getAttribute('aria-label'))

it('centers a spinner row while the root listing is still in flight', () => {
  const container = drawIn(new Map())
  expect(container.querySelector('.gp-empty')?.textContent).toBe('Loading…')
  expect(container.querySelector('.gp-tree-row')).toBeNull()
})

it('indents the loading row of a child directory', () => {
  const container = render(draw(new Map(), {}, 'src', 2)).container
  const row = container.querySelector('.gp-tree-row') as HTMLElement
  expect(row.textContent).toBe('Loading…')
  expect(row.className).toBe('gp-tree-row gp-tree-row--muted')
  expect(row.style.paddingLeft).toBe('40px')
})

it('reports a listing that failed, indented like its siblings', () => {
  const container = drawIn(new Map([['src', { status: 'error' }]]), {}, 'src', 1)
  const row = container.querySelector('.gp-tree-row') as HTMLElement
  expect(row.textContent).toBe('Load failed')
  expect(row.style.paddingLeft).toBe('24px')
})

it('leaves the root blank when it lists nothing but stays quiet one level down', () => {
  const dirs = new Map([['', ready([])], ['src', ready([])]])
  expect(rows(drawIn(dirs))).toEqual([])
  const nested = render(draw(dirs, { open: new Set(['', 'src']) }, 'src', 1)).container
  expect(nested.querySelector('.gp-tree-row')?.textContent).toBe('Empty directory')
})

it('marks a truncated listing even when it carries entries', () => {
  const container = drawIn(new Map([['', ready([file('a.ts')], { truncated: true })]]))
  expect(rows(container).map(row => row.textContent)).toEqual(['a.ts', 'Too many entries — truncated'])
  expect(rows(container)[1]!.className).toBe('gp-tree-row gp-tree-row--muted')
})

it('renders a truncated listing with no entries as the truncation note alone', () => {
  const container = drawIn(new Map([['', ready([], { truncated: true })]]))
  expect(rows(container).map(row => row.textContent)).toEqual(['Too many entries — truncated'])
})

it('composes the accessible name from the entry and every mark on it', () => {
  const changes: GitChange[] = [
    { path: 'a.ts', status: 'modified', staged: false, isDirectory: false },
    { path: 'skip.log', status: 'untracked', staged: false, isDirectory: false },
  ]
  const gitStatus = indexFilesGitStatus(changes)
  const container = drawIn(new Map([['', ready([
    file('a.ts'), file('skip.log', { ignored: true }), file('plain.ts'),
  ])]]), { gitStatus, statusRoot: '/repo', statusHead: 'abc' })
  expect(labels(container)).toEqual(['a.ts (Modified)', 'skip.log (Ignored by Git)', 'plain.ts'])
})

it('marks a changed and an open directory, and expands the open one in place', () => {
  const gitStatus = indexFilesGitStatus([{ path: 'src/a.ts', status: 'added', staged: false, isDirectory: false }])
  const dirs = new Map([
    ['', ready([dir('src'), dir('docs')])],
    ['src', ready([file('a.ts')])],
  ])
  const container = drawIn(dirs, { gitStatus, statusRoot: '/repo', statusHead: 'abc', open: new Set(['', 'src']) })
  expect(labels(container)).toEqual(['src (Contains Git changes)', 'a.ts (New file)', 'docs'])
  const src = rows(container)[0]!
  expect(src.getAttribute('aria-expanded')).toBe('true')
  expect(src.className).toBe('gp-tree-row gp-files__entry gp-files__entry--dir')
  expect(src.querySelector('.gp-files__git-status--dir')).not.toBeNull()
  expect(rows(container)[2]!.getAttribute('aria-expanded')).toBe('false')
  expect(rows(container)[2]!.querySelector('.gp-files__git-status--dir')).toBeNull()
})

it('treats a change naming the folder itself as a directory change', () => {
  const gitStatus = indexFilesGitStatus([{ path: 'vendor', status: 'modified', staged: false, isDirectory: false }])
  const container = drawIn(new Map([['', ready([dir('vendor')])]]), { gitStatus, statusRoot: '/repo', statusHead: 'abc' })
  expect(labels(container)).toEqual(['vendor (Contains Git changes)'])
})

it('drops every Git mark when the listing came from another root or commit', () => {
  const gitStatus = indexFilesGitStatus([{ path: 'a.ts', status: 'modified', staged: false, isDirectory: false }])
  const stale = ready([file('a.ts')], { origin: { key: '', gen: 0, root: '/repo', head: 'older' } })
  const container = drawIn(new Map([['', stale]]), { gitStatus, statusRoot: '/repo', statusHead: 'abc' })
  expect(labels(container)).toEqual(['a.ts'])
  expect(rows(container)[0]!.getAttribute('data-git-status')).toBeNull()
})

it('never marks an ignored entry even when a change names its path', () => {
  const gitStatus = indexFilesGitStatus([{ path: 'build', status: 'untracked', staged: false, isDirectory: true }])
  const container = drawIn(new Map([['', ready([dir('build', { ignored: true })])]]), {
    gitStatus, statusRoot: '/repo', statusHead: 'abc',
  })
  expect(labels(container)).toEqual(['build (Ignored by Git)'])
  expect(rows(container)[0]!.className).toContain('gp-tree-row--ignored')
})

it('carries the file status letter on the row and in its data attribute', () => {
  const gitStatus = indexFilesGitStatus([
    { path: 'gone.ts', status: 'deleted', staged: false, isDirectory: false },
    { path: 'conflict.ts', status: 'conflicted', staged: false, isDirectory: false },
  ])
  const container = drawIn(new Map([['', ready([file('gone.ts'), file('conflict.ts')])]]), {
    gitStatus, statusRoot: '/repo', statusHead: 'abc',
  })
  expect(rows(container).map(row => row.getAttribute('data-git-status'))).toEqual(['deleted', 'conflicted'])
  expect([...container.querySelectorAll('.gp-files__git-status')].map(badge => badge.textContent)).toEqual(['D', '!'])
})

it('keeps a changed file unmarked when no sample matches the listed root', () => {
  const container = drawIn(new Map([['', ready([file('a.ts')])]]))
  expect(rows(container)[0]!.getAttribute('data-git-status')).toBeNull()
  expect(container.querySelector('.gp-files__git-status')).toBeNull()
})

it('marks the selected file and leaves the others plain', () => {
  const container = drawIn(new Map([['', ready([file('a.ts'), file('b.ts', { dir: false })])]]), { selected: 'b.ts' })
  const a = rows(container)[0]!, b = rows(container)[1]!
  expect(a.className).toBe('gp-tree-row gp-files__entry')
  expect(a.getAttribute('aria-current')).toBeNull()
  expect(b.className).toBe('gp-tree-row gp-files__entry gp-tree-row--active')
  expect(b.getAttribute('aria-current')).toBe('true')
})

it('reports selection and expansion through the callbacks the rows own', () => {
  const toggleDir = vi.fn()
  const selectFile = vi.fn()
  const container = drawIn(new Map([['', ready([dir('src'), file('a.ts')])]]), { toggleDir, selectFile })
  const src = rows(container)[0]!, a = rows(container)[1]!
  expect(src.querySelector('.gp-tree-ic svg')).not.toBeNull()
  fireEvent.click(src)
  fireEvent.click(a)
  expect(toggleDir).toHaveBeenCalledExactlyOnceWith('src')
  expect(selectFile).toHaveBeenCalledExactlyOnceWith('a.ts')
})

it('addresses a folded package chain by its deepest directory', () => {
  const toggleDir = vi.fn()
  const selectFile = vi.fn()
  const container = drawIn(new Map([['packages', ready([
    dir('core', { chain: { path: 'packages/core', label: 'core' } }),
    file('index.ts', { chain: { path: 'packages/core/index.ts', label: 'core.index' } }),
  ])]]), { toggleDir, selectFile, open: new Set(['', 'packages']) }, 'packages', 1)
  const chainDir = rows(container)[0]!, chainFile = rows(container)[1]!
  expect(chainDir.textContent).toContain('core')
  expect(chainDir.getAttribute('title')).toBe('packages/core')
  fireEvent.click(chainDir)
  expect(toggleDir).toHaveBeenCalledExactlyOnceWith('packages/core')
  expect(chainFile.textContent).toContain('core.index')
  expect(chainFile.getAttribute('title')).toBeNull()
  fireEvent.click(chainFile)
  expect(selectFile).toHaveBeenCalledExactlyOnceWith('packages/core/index.ts')
})

it('composes nested child paths from the directory being rendered', () => {
  const selectFile = vi.fn()
  const dirs = new Map([
    ['', ready([dir('src')])],
    ['src', ready([file('deep.ts')])],
  ])
  const container = drawIn(dirs, { selectFile, open: new Set(['', 'src']) })
  fireEvent.click(rows(container)[1]!)
  expect(selectFile).toHaveBeenCalledExactlyOnceWith('src/deep.ts')
  expect(rows(container)[1]!.style.paddingLeft).toBe('24px')
})

it('binds the platform menu onto both row kinds with the ignored flag', () => {
  const bindMenu = vi.fn((): MenuTriggerHandlers & { 'data-menu-bound': string } => ({ 'data-menu-bound': 'yes' }))
  const container = drawIn(new Map([['', ready([dir('src', { ignored: true }), file('a.ts')])]]), { bindMenu })
  expect(bindMenu).toHaveBeenNthCalledWith(1, 'src', MENU_KIND.directory, true)
  expect(bindMenu).toHaveBeenNthCalledWith(2, 'a.ts', MENU_KIND.file, false)
  expect(rows(container).map(row => row.getAttribute('data-menu-bound'))).toEqual(['yes', 'yes'])
})

it('renders without a menu binder when the host ships none', () => {
  const container = drawIn(new Map([['', ready([file('a.ts')])]]))
  expect(rows(container)[0]!.getAttribute('data-menu-bound')).toBeNull()
})

it('renders a directory row and a file row under their own markup', () => {
  const container = drawIn(new Map([['', ready([dir('src'), file('a.ts')])]]))
  const src = rows(container)[0]!, a = rows(container)[1]!
  expect(src.querySelector('.gp-tree-name')?.textContent).toBe('src')
  expect(a.querySelector('.gp-tree-name')?.textContent).toBe('a.ts')
  expect(a.querySelector('.gp-tree-ic')).not.toBeNull()
})

it('renders an unexpanded directory closed', () => {
  const container = drawIn(new Map([['', ready([dir('src')])]]))
  const icon = rows(container)[0]!.querySelector('.gp-tree-ic') as ReactNode
  expect(icon).not.toBeNull()
  expect(rows(container)[0]!.getAttribute('aria-expanded')).toBe('false')
})
