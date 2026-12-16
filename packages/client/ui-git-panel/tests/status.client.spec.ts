/**
 * isUntrackedPath: Git's tracking state for one browser path. The snapshot now
 * runs `--untracked-files=all`, so ordinary untracked files carry their own
 * entry; the ancestor rule still covers the entries that stay directory-level —
 * nested repositories/submodules, and the collapsed fallback for an untracked
 * tree too large to expand — whose files must not be mislabeled as tracked.
 */
import { expect, it } from 'vitest'

import { isUntrackedPath } from '../src/client/testkit.ts'
import type { GitChange, GitChangeStatus } from '../src/types.ts'

function change (path: string, status: GitChangeStatus, staged: boolean, isDirectory = false): GitChange {
  return { path, status, staged, isDirectory }
}

it('isUntrackedPath matches an exact untracked file entry', () => {
  const changes = [change('a.txt', 'untracked', false)]
  expect(isUntrackedPath(changes, 'a.txt')).toBe(true)
  expect(isUntrackedPath(changes, 'b.txt')).toBe(false)
})

it('isUntrackedPath recognises files inside a directory-level untracked entry', () => {
  const changes = [change('new-dir', 'untracked', false, true)]
  expect(isUntrackedPath(changes, 'new-dir/a.txt')).toBe(true)
  expect(isUntrackedPath(changes, 'new-dir/sub/deep.txt')).toBe(true)
  // A sibling whose name merely shares the prefix is not inside the directory.
  expect(isUntrackedPath(changes, 'new-dir-2/a.txt')).toBe(false)
})

it('isUntrackedPath ignores directories and tracked statuses', () => {
  const changes = [
    change('src', 'modified', false, true),
    change('a.txt', 'modified', false),
    change('b.txt', 'modified', false),
  ]
  expect(isUntrackedPath(changes, 'src/a.txt')).toBe(false)
  expect(isUntrackedPath(changes, 'a.txt')).toBe(false)
  expect(isUntrackedPath([], 'a.txt')).toBe(false)
})

it('isUntrackedPath is not fooled by a staged-add directory', () => {
  // A staged new directory lists its files individually; the directory entry is
  // not untracked, so its children stay their own facts.
  const changes = [change('new-dir', 'added', true, true), change('new-dir/a.txt', 'added', true)]
  expect(isUntrackedPath(changes, 'new-dir/a.txt')).toBe(false)
  expect(isUntrackedPath(changes, 'new-dir/other.txt')).toBe(false)
})
