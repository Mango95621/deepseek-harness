/**
 * The ignored flag of one path, read off the browser's per-directory cache.
 *
 * The preview bar knows only the selected path while the tree reads the flag
 * off the entry it renders, so both ask this mapping. The load-bearing
 * properties: only a *ready* listing may answer (a loading or failed directory
 * must not claim a file is tracked), a directory this cache never listed
 * answers "not ignored" rather than throwing, and only an explicit `true`
 * counts — the field is absent outside a repository.
 */
import { expect, it } from 'vitest'

import { entryIgnored } from '../src/client/testkit.ts'
import type { DirEntry } from '../src/types.ts'
import type { FilesListedRoot } from '../src/client/files-git-status.ts'
import type { Loaded } from '../src/client/files-types.ts'

const ORIGIN: FilesListedRoot = { key: 'k', gen: 1, root: '/r', head: 'h' }

/** A settled listing of one directory. */
function ready(entries: readonly DirEntry[]): Loaded {
  return { status: 'ready', entries, truncated: false, origin: ORIGIN }
}

it('a ready listing marks the entry it names, and only that entry', () => {
  const dirs = new Map<string, Loaded>([
    ['src', ready([
      { name: 'a.ts', dir: false, ignored: true },
      { name: 'b.ts', dir: false, ignored: false },
      { name: 'c.ts', dir: false },
    ])],
  ])
  expect(entryIgnored(dirs, 'src/a.ts')).toBe(true)
  // An explicit false and an absent field both mean "not ignored": the field is
  // only sent by a host inside a repository.
  expect(entryIgnored(dirs, 'src/b.ts')).toBe(false)
  expect(entryIgnored(dirs, 'src/c.ts')).toBe(false)
  // A path the listing does not carry is not evidence of anything.
  expect(entryIgnored(dirs, 'src/missing.ts')).toBe(false)
})

it('a file at the repository root is looked up in the root listing', () => {
  const dirs = new Map<string, Loaded>([['', ready([{ name: 'a.ts', dir: false, ignored: true }])]])
  expect(entryIgnored(dirs, 'a.ts')).toBe(true)
  expect(entryIgnored(dirs, 'other.ts')).toBe(false)
})

it('only a settled listing answers; never listed, loading and failed answer "not ignored"', () => {
  const dirs = new Map<string, Loaded>([
    ['loading', { status: 'loading' }],
    ['error', { status: 'error' }],
  ])
  expect(entryIgnored(dirs, 'loading/a.ts')).toBe(false)
  expect(entryIgnored(dirs, 'error/a.ts')).toBe(false)
  // The cache holds directories only: an unlisted one is a miss, not a throw.
  expect(entryIgnored(dirs, 'absent/deep/a.ts')).toBe(false)
})

it('a nested path is attributed to its own directory, not to an ancestor listing', () => {
  const dirs = new Map<string, Loaded>([
    ['src', ready([{ name: 'a.ts', dir: false, ignored: true }])],
  ])
  // `src/sub/a.ts` is a different directory: the `src` listing says nothing
  // about the file of the same name below it.
  expect(entryIgnored(dirs, 'src/sub/a.ts')).toBe(false)
})

it('the directory is split at the last separator, so a deep path uses its own listing', () => {
  const dirs = new Map<string, Loaded>([
    ['a/b', ready([{ name: 'c.ts', dir: false, ignored: true }])],
  ])
  expect(entryIgnored(dirs, 'a/b/c.ts')).toBe(true)
  // The same file name in `a` is not the same entry.
  expect(entryIgnored(dirs, 'a/c.ts')).toBe(false)
})
