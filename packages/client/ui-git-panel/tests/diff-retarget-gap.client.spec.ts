/**
 * Re-deriving the trailing gap from a freshly reported line count. The caller
 * holds rows whose last hidden region was counted against an older file; when
 * the file grew or shrank, only that region can be stale, and the recount must
 * never invent one from rows that carry no usable last line.
 */
import { expect, it } from 'vitest'

import { buildSideBySide, retargetTrailingGap } from '../src/client/testkit.ts'

/** A hunk whose last visible new-side line is 3, with 5 lines in the file. */
const TEXT = ['@@ -1,2 +1,2 @@', ' a', '-b', '+c'].join('\n')

it('rows with nothing to count against are returned untouched', () => {
  const rows = buildSideBySide(TEXT, 5)
  expect(rows.at(-1)!.kind, 'the fixture ends with the trailing gap').toBe('gap')

  // No rows at all: there is no last line to measure a tail from, so the caller
  // keeps exactly what it had (and re-renders nothing).
  const empty: readonly ReturnType<typeof buildSideBySide>[number][] = []
  expect(retargetTrailingGap(empty, 40)).toBe(empty)

  // A single row without a right-hand line number is the same statement: a
  // deletion-only tail cannot say what follows it.
  const tail = [{ kind: 'del' as const, leftNo: 3, rightNo: null, leftText: 'b', rightText: null }]
  expect(retargetTrailingGap(tail, 40)).toBe(tail)
})

it('an unknown new-side count removes the trailing gap rather than guessing one', () => {
  const rows = buildSideBySide(TEXT, 5)
  const retargeted = retargetTrailingGap(rows, Number.POSITIVE_INFINITY)
  // A non-finite count (the host did not report one) has no region to describe:
  // the control is dropped instead of holding a stale or invented count.
  expect(retargeted!.some(row => row.kind === 'gap')).toBe(false)
  expect(retargeted!.map(row => row.kind)).toEqual(['hunk', 'context', 'mod'])
})

it('a grown file keeps the gap where it is and enlarges it in place', () => {
  const rows = buildSideBySide(TEXT, 5)
  const before = rows.find(row => row.kind === 'gap')!.gap!
  // The count did not move: the same array comes back, so nothing re-renders.
  expect(retargetTrailingGap(rows, 5)).toBe(rows)

  const retargeted = retargetTrailingGap(rows, 12)!
  const after = retargeted.find(row => row.kind === 'gap')!.gap!
  const lastVisible = retargeted[retargeted.length - 2]!.rightNo!
  // The address is derived from the last visible line and the count follows the
  // newly reported file length; the delta is carried over unchanged.
  expect(after).toEqual({ rightStart: lastVisible + 1, count: 12 - lastVisible, delta: before.delta, atStart: false })
  expect(retargeted.map(row => row.kind)).toEqual(rows.map(row => row.kind))
})
