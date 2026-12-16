/**
 * The alias pass of the file-status index. Git and the browser can spell the
 * same path two ways (case, unicode normalization); a row is decorated only
 * when the host proved the spelling, and when two different host paths claim
 * the same row the index says nothing rather than picking one of them — a wrong
 * badge is worse than none, because the row's own actions read it too.
 */
import { expect, it } from 'vitest'

import { indexFilesGitStatus } from '../src/client/testkit.ts'
import type { GitChange, GitChangeStatus } from '../src/types.ts'

function change(path: string, status: GitChangeStatus): GitChange {
  return { path, status, staged: false, isDirectory: false }
}

it('two host spellings that both have changes leave the merged row unmarked', () => {
  const changes = [change('One.txt', 'modified'), change('ONE.txt', 'deleted')]
  const status = indexFilesGitStatus(changes, [
    { gitPath: 'One.txt', worktreePath: 'one.txt' },
    { gitPath: 'ONE.txt', worktreePath: 'one.txt' },
  ])
  // Each path keeps its own status; the alias row carries none, because either
  // answer would be a guess about which spelling the tree actually shows.
  expect(status.files.get('One.txt')).toBe('modified')
  expect(status.files.get('ONE.txt')).toBe('deleted')
  expect(status.files.has('one.txt')).toBe(false)
})

it('the same spelling repeated keeps the resolution it proved', () => {
  const status = indexFilesGitStatus([change('One.txt', 'modified')], [
    { gitPath: 'One.txt', worktreePath: 'one.txt' },
    { gitPath: 'One.txt', worktreePath: 'one.txt' },
  ])
  // A repetition is not a conflict: it is the same host path twice.
  expect(status.files.get('one.txt')).toBe('modified')
})

it('a spelling whose own path was never reported reports nothing', () => {
  const status = indexFilesGitStatus([change('reported.txt', 'modified')], [
    { gitPath: 'gone.txt', worktreePath: 'gone-alias.txt' },
  ])
  expect(status.files.has('gone-alias.txt')).toBe(false)
  expect(status.files.get('reported.txt')).toBe('modified')
})

it('an exact row wins over an alias that would also claim it', () => {
  const status = indexFilesGitStatus([change('a.txt', 'modified'), change('A.txt', 'added')], [
    { gitPath: 'a.txt', worktreePath: 'A.txt' },
  ])
  // `A.txt` is reported by git itself: the alias must not overwrite the status
  // the host gave for that exact path.
  expect(status.files.get('A.txt')).toBe('added')
  expect(status.files.get('a.txt')).toBe('modified')
})

it('a directory spelling carries its alias into the directory set', () => {
  // Git reported the collapsed `?? Src/` entry: the rows under it are unmarked
  // by that fact alone, so the listing is partial — and the alias spelling of
  // the same directory must be marked too, or its rows would look unchanged.
  const status = indexFilesGitStatus([{ ...change('Src', 'untracked'), isDirectory: true }], [
    { gitPath: 'Src', worktreePath: 'src' },
  ])
  expect(status.directories.has('Src')).toBe(true)
  expect(status.directories.has('src')).toBe(true)
  expect(status.partial).toBe(true)
})
