
import { expect, it } from 'vitest'
import { filesStatusSnapshot, indexFilesGitStatus, parkedTreeMatches } from '../src/client/testkit.ts'
import type { GitChange, GitChangeStatus, GitSnapshot } from '../src/types.ts'
import type { FilesListedRoot } from '../src/client/files-git-status.ts'

/** One change entry; `extra` carries the fields a case varies. */
const change = (path: string, status: GitChangeStatus, extra: Partial<GitChange> = {}): GitChange =>
  ({ path, status, staged: false, isDirectory: false, ...extra })

/** A snapshot of `root` at `head`; only those two fields matter to the readers here. */
function snapshotAt (root: string, head: string | null): GitSnapshot {
  return {
    root,
    checkedAt: 0,
    branch: 'main',
    head,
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
    refreshIntervalMs: 0,
    showInputPill: true,
    defaultDiffView: 'unified',
    graphStyle: 'compact',
    fontDelta: 0,
    suggestEnabled: false,
  }
}

it('one file badge represents both Git status columns regardless of input order', () => {
  // Every pair here is what `git status --porcelain=v1` emits for one path:
  // an index column plus a work-tree column, or the two entries a path leaves
  // behind when it is dropped from the index but kept on disk.
  const entries = [
    change('m', 'modified', { staged: true }), change('m', 'modified'),
    change('new', 'added', { staged: true }), change('new', 'modified'),
    change('moved', 'renamed', { staged: true, oldPath: 'old' }), change('moved', 'modified'),
    change('recreated', 'deleted', { staged: true }), change('recreated', 'untracked'),
    change('type', 'modified', { staged: true }), change('type', 'typechange'),
    change('conflict', 'conflicted'),
  ]
  const expected = new Map([
    ['m', 'modified'], ['new', 'added'], ['moved', 'renamed'],
    ['recreated', 'untracked'], ['type', 'typechange'], ['conflict', 'conflicted'],
  ])
  expect(indexFilesGitStatus(entries).files).toEqual(expected)
  expect(indexFilesGitStatus(entries.toReversed()).files).toEqual(expected)
})

it('ancestors include removed and renamed entries but not copies or unreported descendants', () => {
  const status = indexFilesGitStatus([
    change('a/deep/file', 'deleted'),
    change('a/deep/other', 'modified'),
    change('new/name', 'renamed', { oldPath: 'before/moved/name' }),
    change('new/copy', 'added', { oldPath: 'copy/source' }),
    change('bulk/output', 'untracked', { isDirectory: true }),
    change('bulk/another/file', 'untracked'),
  ])
  expect(status.directories).toEqual(new Set(['a/deep', 'a', 'new', 'before/moved', 'before', 'bulk', 'bulk/output', 'bulk/another']))
  expect(status.files.has('before/moved/name')).toBe(false)
  expect(status.files.has('bulk/output')).toBe(false)
  expect(status.files.has('bulk/output/file')).toBe(false)
  expect(status.files.get('bulk/another/file')).toBe('untracked')
})

it('a list that names a directory is partial; a list of files is not', () => {
  expect(indexFilesGitStatus([change('a.txt', 'modified')]).partial).toBe(false)
  expect(indexFilesGitStatus([change('a.txt', 'modified'), change('nested', 'untracked', { isDirectory: true })]).partial).toBe(true)
})

it('only host-proven spellings match; exact rows win and ambiguous aliases do not mark files', () => {
  const changes = [change('Src/Café.ts', 'modified'), change('Src/Old.ts', 'deleted'), change('CASE.txt', 'added'),
    change('case.txt', 'untracked'), change('OTHER.txt', 'modified'), change('Other.txt', 'deleted')]
  const dirPath = 'src/cafe\u0301.ts'
  const exact = indexFilesGitStatus(changes)
  expect(exact.files.has(dirPath)).toBe(false)
  expect(exact.directories.has('src')).toBe(false)
  const merged = indexFilesGitStatus(changes, [
    { gitPath: 'Src', worktreePath: 'src' },
    { gitPath: 'Src/Café.ts', worktreePath: dirPath },
    { gitPath: 'CASE.txt', worktreePath: 'case.txt' },
    { gitPath: 'OTHER.txt', worktreePath: 'other.txt' },
    { gitPath: 'Other.txt', worktreePath: 'other.txt' },
  ])
  expect(merged.files.get(dirPath)).toBe('modified')
  expect(merged.directories.has('src')).toBe(true)
  expect(merged.files.get('case.txt')).toBe('untracked')
  expect(merged.files.get('CASE.txt')).toBe('added')
  expect(merged.files.has('other.txt')).toBe(false)
})

it('statuses decorate rows only for a sample of the root they were listed from', () => {
  const listed: FilesListedRoot = { key: '', gen: 2, root: '/repo', head: 'abc123' }
  const root = { key: '', gen: 2 }
  const snapshot = snapshotAt('/repo', 'abc123')
  expect(filesStatusSnapshot(listed, root, snapshot, '/repo')).toBe(snapshot)
  expect(filesStatusSnapshot(null, root, snapshot, '/repo'), 'no root listing has landed yet').toBe(null)
  expect(filesStatusSnapshot(listed, { key: 'sub', gen: 2 }, snapshot, '/repo'), 'the rows belong to another selector').toBe(null)
  expect(filesStatusSnapshot(listed, { key: '', gen: 3 }, snapshot, '/repo'), 'the rows belong to the checkout being switched away from').toBe(null)
  expect(filesStatusSnapshot(listed, root, null, '/repo'), 'there is no sample').toBe(null)
  expect(filesStatusSnapshot(listed, root, snapshot, '/other'), 'the sample describes another root').toBe(null)
  expect(filesStatusSnapshot(listed, root, snapshot, null), 'the browser root is unknown').toBe(null)
  expect(filesStatusSnapshot({ ...listed, root: '/elsewhere' }, root, snapshot, '/repo'), 'the same selector resolved to another root when the rows were read').toBe(null)
  expect(filesStatusSnapshot({ ...listed, root: null }, root, snapshot, '/repo'), 'an older host did not prove the root').toBe(null)
  expect(filesStatusSnapshot({ ...listed, head: undefined }, root, snapshot, '/repo'), 'no sample established the HEAD when listing started').toBe(null)
  expect(filesStatusSnapshot(listed, root, { ...snapshot, head: 'def456' }, '/repo'), 'the old listing cannot be painted with the newer HEAD').toBe(null)
})

it('a parked tree is restored only for the root and commit it was read from', () => {
  const parked: Pick<FilesListedRoot, 'root' | 'head'> = { root: '/repo', head: 'abc123' }
  expect(parkedTreeMatches(parked, { root: '/repo', head: 'abc123' })).toBe(true)
  expect(parkedTreeMatches(parked, { root: '/other', head: 'abc123' }), 'the browse root moved while the tree was parked').toBe(false)
  expect(parkedTreeMatches(parked, { root: '/repo', head: 'def456' }), 'a commit landed while the tree was parked').toBe(false)
  expect(parkedTreeMatches(parked, { root: null, head: 'abc123' }), 'the browse root is not known yet').toBe(false)
  expect(parkedTreeMatches({ root: '/repo', head: null }, { root: '/repo', head: null }), 'an unborn HEAD is known').toBe(true)
  expect(parkedTreeMatches({ root: '/repo', head: undefined }, { root: '/repo', head: undefined }), 'two unknown HEADs do not prove cache validity').toBe(false)
  expect(parkedTreeMatches({ root: null, head: null }, { root: null, head: null }), 'two unknown roots do not prove cache validity').toBe(false)
})
