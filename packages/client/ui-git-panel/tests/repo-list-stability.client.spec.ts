/**
 * Writing a live HEAD onto the scanned rows: the list is returned unchanged
 * whenever nothing moved, so a panel that re-renders on every poll does not
 * rebuild rows it has already rendered.
 */
import { expect, it } from 'vitest'

import type { RepoChoice } from '../src/client/repo-list.ts'
import { repoChoicesWithBranch } from '../src/client/testkit.ts'

/** The scanned rows the sample is written onto. */
const rows: readonly RepoChoice[] = [
  { path: '', name: 'repo', root: '/work/repo', kind: 'workspace', branch: 'main' },
  { path: 'side', name: 'side', root: '/work/side', kind: 'worktree', branch: 'feat/x' },
]

it('a sample names no row, so the list is handed back as it is', () => {
  expect(repoChoicesWithBranch(rows, '/elsewhere', 'main')).toBe(rows)
})

it('a row that already reports that branch is left alone', () => {
  expect(repoChoicesWithBranch(rows, '/work/repo', 'main')).toBe(rows)
})

it('only the checkout the sample was taken in is rewritten', () => {
  const next = repoChoicesWithBranch(rows, '/work/repo', 'next')
  expect(next).not.toBe(rows)
  expect(next.map(r => r.branch)).toEqual(['next', 'feat/x'])
  expect(rows[0]!.branch, 'the caller\'s rows are not mutated').toBe('main')
})

it('a detached HEAD is a value like any other', () => {
  expect(repoChoicesWithBranch(rows, '/work/side', null).map(r => r.branch)).toEqual(['main', null])
})

it('a sample that reports no branch says nothing about the list', () => {
  expect(repoChoicesWithBranch(rows, '/work/repo', undefined)).toBe(rows)
  expect(repoChoicesWithBranch(rows, null, 'main')).toBe(rows)
  expect(repoChoicesWithBranch(rows, '', 'main')).toBe(rows)
})
