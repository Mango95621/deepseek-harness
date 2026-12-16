/**
 * Changes-view row model: flat vs tree flattening, directory counts and the
 * directory-level policies the tab drives. Every expectation is about the row
 * list the virtualized list mounts, so the tests cover ordering, collapse,
 * truncation and what a directory action would name — not the DOM.
 */
import { expect, it } from 'vitest'

import { buildChangeRows, dirDiscardPaths, dirKey, dirStageAction, normalizeViewMode, visibleChangeGroups } from '../src/client/testkit.ts'
import type {
  ChangeDirRow, ChangeFileRow, ChangeGroupInput, ChangeGroupKey, ChangeHeadRow, ChangeListRow, ChangeRowsInput,
} from '../src/client/changes-tree.ts'
import type { GitChange } from '../src/types.ts'

/** One change entry; a caller varies only the fields the policy under test reads. */
const change = (path: string, over: Partial<GitChange> = {}): GitChange => ({
  status: 'modified', staged: false, isDirectory: false, ...over, path,
})

/** The one directory row a fixture tree holds. */
function dirRow (rows: readonly ChangeListRow[]): ChangeDirRow {
  const row = rows.find((r): r is ChangeDirRow => r.kind === 'dir')
  if (row === undefined) throw new Error('expected a directory row')
  return row
}

/** The one file row a fixture tree holds. */
function fileRow (rows: readonly ChangeListRow[]): ChangeFileRow {
  const row = rows.find((r): r is ChangeFileRow => r.kind === 'file')
  if (row === undefined) throw new Error('expected a file row')
  return row
}

/** The group header a fixture list holds at `index`. */
function headRow (rows: readonly ChangeListRow[], index = 0): ChangeHeadRow {
  const row = rows[index]
  if (row === undefined || row.kind !== 'head') throw new Error(`expected a group header at ${index}`)
  return row
}

/** A group as `visibleChangeGroups` takes it: only the key and the rows are read. */
type VisibleGroup = Pick<ChangeGroupInput, 'key' | 'items'>

/** Row shape the tab renders: kind plus the display name and tree depth. */
const shape = (rows: readonly ChangeListRow[]): string[] => rows.map((row) => {
  if (row.kind === 'head') return `head:${row.group}:${row.count}`
  if (row.kind === 'dir') return `dir:${row.name}@${row.depth}`
  return `file:${row.change.path.split('/').pop()}@${row.depth}`
})

const build = (groups: readonly ChangeGroupInput[], overrides: Partial<Omit<ChangeRowsInput, 'groups'>> = {}): ChangeListRow[] => buildChangeRows({
  groups,
  closedGroups: new Set(),
  mode: 'tree',
  collapsedDirs: new Set(),
  ...overrides,
})

it('flat mode lists one row per change, no directories', () => {
  const rows = build([{ key: 'unstaged', count: 2, items: [change('src/a.ts'), change('src/b.ts')] }], { mode: 'flat' })
  expect(shape(rows)).toEqual(['head:unstaged:2', 'file:a.ts@0', 'file:b.ts@0'])
})

it('tree mode nests changes under their directories and counts them', () => {
  const rows = build([{
    key: 'unstaged',
    count: 3,
    items: [change('src/client/a.ts'), change('src/client/b.ts'), change('readme.md')],
  }])
  expect(shape(rows)).toEqual([
    'head:unstaged:3',
    'dir:src/client@0',
    'file:a.ts@1',
    'file:b.ts@1',
    'file:readme.md@0',
  ])
  const dir = dirRow(rows)
  expect(dir.changes.length).toBe(2)
  expect(headRow(rows).truncated, 'an uncapped group is selectable').toBe(false)
})

it('tree mode collapses a single-child directory chain into one row', () => {
  const rows = build([{ key: 'staged', count: 1, items: [change('a/b/c/file.ts', { staged: true })] }])
  expect(shape(rows)).toEqual(['head:staged:1', 'dir:a/b/c@0', 'file:file.ts@1'])
})

it('a collapsed directory hides its rows but keeps them as its target', () => {
  const rows = build([{ key: 'unstaged', count: 2, items: [change('src/a.ts'), change('src/b.ts')] }], {
    collapsedDirs: new Set([dirKey('unstaged', 'src')]),
  })
  expect(shape(rows)).toEqual(['head:unstaged:2', 'dir:src@0'])
  const dir = dirRow(rows)
  expect(dir.collapsed).toBe(true)
  expect(dir.changes.map(c => c.path)).toEqual(['src/a.ts', 'src/b.ts'])
})

it('collapse state is per group: the same directory folds independently', () => {
  const groups: ChangeGroupInput[] = [
    { key: 'staged', count: 1, items: [change('src/a.ts', { staged: true })] },
    { key: 'unstaged', count: 1, items: [change('src/a.ts')] },
  ]
  const rows = build(groups, { collapsedDirs: new Set([dirKey('staged', 'src')]) })
  expect(shape(rows)).toEqual([
    'head:staged:1',
    'dir:src@0',
    'head:unstaged:1',
    'dir:src@0',
    'file:a.ts@1',
  ])
})

it('a closed group keeps its header and drops every row', () => {
  const groups: ChangeGroupInput[] = [{ key: 'unstaged', count: 1, items: [change('src/a.ts')] }]
  const collapsed = build(groups, { closedGroups: new Set(['unstaged']) })
  expect(shape(collapsed)).toEqual(['head:unstaged:1'])
  expect(headRow(collapsed).collapsed, 'the header reads as folded').toBe(true)
  expect(shape(build(groups, { mode: 'flat', closedGroups: new Set(['unstaged']) }))).toEqual(['head:unstaged:1'])
})

it('an empty group keeps its header at (0) and its controls', () => {
  // The staged / unstaged frame stays on screen when the work tree is clean
  // (issue #135): the tab passes both groups, so the builder must not swallow a
  // zero one. The header keeps the group controls; it just has no rows to fold.
  const rows = build([{ key: 'staged', count: 0, items: [] }, { key: 'unstaged', count: 0, items: [] }])
  expect(shape(rows)).toEqual(['head:staged:0', 'head:unstaged:0'])
  expect(headRow(rows).frame).toBe(true)
  expect(headRow(rows).collapsible).toBe(false)
  expect(headRow(rows).truncated, 'a zero count is not a capped prefix').toBe(false)
})

const visible = (
  groups: readonly VisibleGroup[],
  counts: Record<ChangeGroupKey, number> = { staged: 0, unstaged: 0, untracked: 0 },
  truncated = false,
): ChangeGroupKey[] => visibleChangeGroups(groups, counts, truncated).map(group => group.key)

it('the staged / unstaged frame is always supplied to the row list', () => {
  // A clean tree still hands both frame groups over: their (0) headers are what
  // tells "nothing staged" from "no such section" (issue #135).
  const clean: VisibleGroup[] = [{ key: 'staged', items: [] }, { key: 'unstaged', items: [] }, { key: 'untracked', items: [] }]
  expect(visible(clean)).toEqual(['staged', 'unstaged'])
})

it('an untracked group appears with rows or a capped count, never empty', () => {
  const withRows: VisibleGroup[] = [
    { key: 'staged', items: [] },
    { key: 'unstaged', items: [change('a.txt')] },
    { key: 'untracked', items: [change('b.txt', { status: 'untracked' })] },
  ]
  expect(visible(withRows, { staged: 0, unstaged: 1, untracked: 1 })).toEqual(['staged', 'unstaged', 'untracked'])
  // Its rows fell past the cap: the honest count keeps the header visible.
  expect(visible([{ key: 'untracked', items: [] }], { staged: 0, unstaged: 0, untracked: 9 }, true)).toEqual(['untracked'])
  expect(visible([{ key: 'untracked', items: [] }], { staged: 0, unstaged: 0, untracked: 9 })).toEqual([])
})

it('a group that fell past the list cap keeps its honest count', () => {
  // The host capped the list before this group's rows: header only, full total.
  const rows = build([{ key: 'unstaged', count: 9, items: [] }])
  expect(shape(rows)).toEqual(['head:unstaged:9'])
  expect(headRow(rows).collapsible).toBe(false)
  expect(headRow(rows).frame, 'a capped prefix is not the empty frame').toBe(false)
  expect(headRow(rows).truncated, 'the header knows it is only a prefix').toBe(true)
  // A partially loaded group is capped too — that is what hides its select-all.
  const partial = build([{ key: 'unstaged', count: 9, items: [change('src/a.ts')] }])
  expect(headRow(partial).truncated).toBe(true)
})

it('an untracked directory entry stays a leaf row', () => {
  // Nested repositories and the collapsed untracked fallback arrive as one
  // directory entry; the tree groups its row by path but never invents children
  // for it, so the path itself stays the action target.
  const rows = build([{ key: 'untracked', count: 1, items: [change('vendor/lib', { status: 'untracked', isDirectory: true })] }])
  expect(shape(rows)).toEqual(['head:untracked:1', 'dir:vendor@0', 'file:lib@1'])
  const leaf = fileRow(rows)
  expect(leaf.change.path).toBe('vendor/lib')
  expect(dirDiscardPaths(dirRow(rows).changes)).toEqual(['vendor/lib'])
})

it('the same path on both sides produces one row per group', () => {
  const groups: ChangeGroupInput[] = [
    { key: 'staged', count: 1, items: [change('a.txt', { staged: true })] },
    { key: 'unstaged', count: 1, items: [change('a.txt')] },
  ]
  const rows = build(groups, { mode: 'flat' })
  expect(shape(rows)).toEqual(['head:staged:1', 'file:a.txt@0', 'head:unstaged:1', 'file:a.txt@0'])
})

it('the staged side stages nothing and unstages its rows', () => {
  const staged = [change('src/a.ts', { staged: true }), change('src/b.ts', { staged: true })]
  expect(dirStageAction('staged', staged)).toEqual({ kind: 'unstage', paths: ['src/a.ts', 'src/b.ts'] })
  // Nothing to unstage on a working-tree list.
  expect(dirStageAction('staged', [change('src/a.ts')])).toBe(null)
})

it('a work-tree directory stages its own rows, sorted and deduped', () => {
  const changes = [change('src/b.ts'), change('src/a.ts'), change('src/a.ts')]
  expect(dirStageAction('unstaged', changes)).toEqual({ kind: 'stage', paths: ['src/a.ts', 'src/b.ts'] })
  expect(dirStageAction('untracked', [change('notes/x.md', { status: 'untracked' })])).toEqual({
    kind: 'stage', paths: ['notes/x.md'],
  })
})

it('discard names the working-tree rows only', () => {
  expect(dirDiscardPaths([change('src/a.ts'), change('src/b.ts', { staged: true })])).toEqual(['src/a.ts'])
  // An index-only directory has nothing to discard.
  expect(dirDiscardPaths([change('src/a.ts', { staged: true })])).toEqual([])
  // A nested repository entry is passed as itself: the host's own guard decides.
  expect(dirDiscardPaths([change('vendor/lib', { status: 'untracked', isDirectory: true })])).toEqual(['vendor/lib'])
})

it('collapse keys separate the groups and any stored view value reads as flat unless it is tree', () => {
  expect(dirKey('staged', 'src')).not.toBe(dirKey('unstaged', 'src'))
  expect(normalizeViewMode('tree')).toBe('tree')
  expect(normalizeViewMode('flat')).toBe('flat')
  expect(normalizeViewMode(null)).toBe('flat')
  expect(normalizeViewMode(undefined), 'an older host that omits the preference reads flat').toBe('flat')
  expect(normalizeViewMode('nonsense')).toBe('flat')
})
