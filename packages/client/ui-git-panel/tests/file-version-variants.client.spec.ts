/**
 * The post-change read's wire mapping, one reply variant at a time. Every
 * variant the host can answer with has to reach the file view as itself: a
 * binary blob and an oversized blob are not errors (the view explains them),
 * an absent file is not empty content, and a size the host did not send reads
 * as unknown rather than as zero bytes.
 */
import { expect, it } from 'vitest'

import { fileVersionQuery, fileVersionStateOf } from '../src/client/hookkit.ts'
import type { GitQueryResult } from '../src/types.ts'

type FileVersionResult = Extract<GitQueryResult, { kind: 'file-version' }>

/** One reply of the given variant, with the optional fields a case varies. */
function reply(variant: FileVersionResult['variant'], extra: Partial<FileVersionResult> = {}): FileVersionResult {
  return { kind: 'file-version', path: 'src/a.ts', variant, ...extra }
}

it('the request names the commit base only for a commit comparison', () => {
  expect(fileVersionQuery({ path: 'src/a.ts', base: 'worktree' }))
    .toEqual({ kind: 'file-version', path: 'src/a.ts', base: 'worktree' })
  expect(fileVersionQuery({ path: 'src/a.ts', base: 'staged' }))
    .toEqual({ kind: 'file-version', path: 'src/a.ts', base: 'staged' })
  expect(fileVersionQuery({ path: 'src/a.ts', base: 'commit', commit: 'abc123' }))
    .toEqual({ kind: 'file-version', path: 'src/a.ts', base: 'commit', commit: 'abc123' })
  // A commit comparison without a commit is asked for as an empty commit name:
  // the host then refuses it, which the view reports, rather than the client
  // guessing a revision.
  expect(fileVersionQuery({ path: 'src/a.ts', base: 'commit' }))
    .toEqual({ kind: 'file-version', path: 'src/a.ts', base: 'commit', commit: '' })
})

it('a text reply carries the host size, defaulting to zero bytes only when it is known to be empty', () => {
  expect(fileVersionStateOf(reply('text', { content: 'one\ntwo\n', size: 8 })))
    .toEqual({ kind: 'ready', content: 'one\ntwo\n', size: 8 })
  // A text variant with no size: the body is still there, and the byte count is
  // reported as 0 rather than as unknown (the view's copy format uses it).
  expect(fileVersionStateOf(reply('text', { content: '' }))).toEqual({ kind: 'ready', content: '', size: 0 })
})

it('tooLarge and binary carry the size the host knew, and stay sizeless when it did not', () => {
  expect(fileVersionStateOf(reply('tooLarge', { size: 4_000_000 }))).toEqual({ kind: 'tooLarge', size: 4_000_000 })
  expect(fileVersionStateOf(reply('tooLarge'))).toEqual({ kind: 'tooLarge' })
  expect(fileVersionStateOf(reply('binary', { size: 12 }))).toEqual({ kind: 'binary', size: 12 })
  // A binary blob of unknown length: the view must not print "0 bytes" for it.
  expect(fileVersionStateOf(reply('binary'))).toEqual({ kind: 'binary' })
})

it('an absent file is its own state, not an empty body', () => {
  expect(fileVersionStateOf(reply('absent'))).toEqual({ kind: 'absent' })
})
