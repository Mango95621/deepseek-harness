/**
 * Whether a comment written on a diff still describes what is on screen, for a
 * range picked on the old side and for a frozen window that no longer fits the
 * hunk now covering it. A comment that is not current keeps its frozen snippet;
 * these cases pin when that verdict is `current` and when it is `changed`.
 */
import { expect, it } from 'vitest'

import { parseReviewHunks, reviewSnippet, reviewSnippetState } from '../src/client/testkit.ts'
import type { ReviewHunk, ReviewLineRange, ReviewSide, ReviewSnippet } from '../src/client/review-quote.ts'

/** A diff of `lines` under one hunk header; the body lines keep their patch marks. */
const diff = (...lines: string[]): ReviewHunk[] => parseReviewHunks(lines.join('\n'))

/** A range on one side, anchored on its own first line. */
const range = (side: ReviewSide, start: number, end = start): ReviewLineRange => ({ side, anchor: start, start, end })

/** The frozen snippet this panel would store for a range, as the picker builds it. */
const snippetOf = (hunks: readonly ReviewHunk[], at: ReviewLineRange): ReviewSnippet => {
  const snippet = reviewSnippet(hunks, at, () => undefined)
  if (snippet === null) throw new Error('expected a frozen snippet')
  return snippet
}

it('a stray file header ends the hunk, and a non-patch line is not read as body text', () => {
  const parsed = diff('@@ -1,1 +1,1 @@', ' kept', 'not a patch line', 'diff --git a/b.ts b/b.ts', ' dropped')
  expect(parsed).toEqual([{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [' kept'] }])
})

it('a window on the old side stays current while the hunk now covering it reads the same', () => {
  const frozen = diff('@@ -1,4 +1,4 @@', ' a', ' b', ' c', ' d')
  const at = range('L', 2)
  const snippet = snippetOf(frozen, at)
  const wider = diff('@@ -1,6 +1,6 @@', ' a', ' b', ' c', ' d', ' e', ' f')
  expect(reviewSnippetState(snippet, wider, at, () => undefined)).toBe('current')
})

it('a frozen line the hunk no longer carries is changed', () => {
  // The snippet claims a window the hunk it came from does not hold, which is
  // what a section rewritten past the picked line looks like.
  const snippet: ReviewSnippet = { kind: 'hunk', text: '@@ -1,1 +1,1 @@\n a' }
  const now = diff('@@ -1,3 +1,3 @@', ' a', ' b', ' c')
  expect(reviewSnippetState(snippet, now, range('L', 2), () => undefined)).toBe('changed')
})

it('a window pushed past the end of the hunk now covering it is changed', () => {
  const frozen = diff('@@ -1,3 +1,3 @@', ' a', ' b', ' c')
  const at = range('L', 2, 3)
  const snippet = snippetOf(frozen, at)
  // The refreshed hunk states the same numbers but shifted by an addition above
  // the picked line, so the window's last line falls off its body.
  const shifted = diff('@@ -1,3 +1,3 @@', ' a', '+b', ' b')
  expect(reviewSnippetState(snippet, shifted, at, () => undefined)).toBe('changed')
})

it('a window whose other side is empty keeps its own numbers', () => {
  // A deleted file names no line on the new side; there is no number there to
  // keep aligned.
  const frozen = diff('@@ -1,2 +0,0 @@', '-a', '-b')
  const at = range('L', 1)
  const snippet = snippetOf(frozen, at)
  const grown = diff('@@ -1,3 +0,0 @@', '-a', '-b', '-c')
  expect(reviewSnippetState(snippet, grown, at, () => undefined)).toBe('current')
})

it('lines no longer inside any hunk are compared as the text on screen', () => {
  const frozen = diff('@@ -1,2 +1,0 @@', '-a', '-b')
  const at = range('L', 1, 2)
  const snippet = snippetOf(frozen, at)
  const rendered = (side: ReviewSide, line: number): string | undefined => (side === 'L' ? ['a', 'b'][line - 1] : undefined)
  expect(reviewSnippetState(snippet, [], at, rendered)).toBe('current')
  expect(reviewSnippetState(snippet, [], at, () => 'rewritten'), 'the same lines, other text').toBe('changed')
})

it('a frozen hunk that parses no header at all is not current', () => {
  const snippet: ReviewSnippet = { kind: 'hunk', text: 'the hunk this comment quoted is gone' }
  expect(reviewSnippetState(snippet, [], range('R', 1), () => 'anything')).toBe('changed')
})
