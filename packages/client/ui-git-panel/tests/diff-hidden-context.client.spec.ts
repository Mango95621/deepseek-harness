/**
 * Hidden context between two hunks. Git prints a bounded number of context
 * lines around each change, so a file's unchanged middle is absent from the
 * diff text: the view has to offer it back as one gap row placed between the
 * hunks, carrying the hidden new-side start, its exact count, and the
 * old/new line delta that lets an expansion number the left column too.
 */
import { expect, it } from 'vitest'

import { buildSideBySide } from '../src/client/testkit.ts'

const HEADER = ['diff --git a/f b/f', 'index 1111111..2222222 100644', '--- a/f', '+++ b/f']

it('a gap between two hunks starts at the first hidden line and counts to the next hunk', () => {
  const rows = buildSideBySide(
    [
      ...HEADER,
      '@@ -1,2 +1,2 @@',
      ' a',
      '-b',
      '+B',
      '@@ -20,2 +30,2 @@',
      ' c',
      '-d',
      '+D',
    ].join('\n'),
    40,
  )
  const gaps = rows.filter(row => row.kind === 'gap')
  // Two gaps: the hidden middle, and the hidden tail the host's line count
  // reports (40 new-side lines, the last visible one being 32).
  expect(gaps.map(row => row.gap)).toEqual([
    // New lines 3..29 are hidden; left = right - 10 across the whole run.
    { rightStart: 3, count: 27, delta: -10, atStart: false },
    { rightStart: 32, count: 9, delta: -10, atStart: false },
  ])
  // The gap sits between the hunks, in row order.
  expect(rows.map(row => row.kind)).toEqual([
    'hunk', 'context', 'mod', 'gap', 'hunk', 'context', 'mod', 'gap',
  ])
})

it('hunks that touch end to end leave no gap between them', () => {
  const rows = buildSideBySide(
    [...HEADER, '@@ -1,2 +1,2 @@', ' a', ' b', '@@ -3,2 +3,2 @@', ' c', ' d'].join('\n'),
    4,
  )
  // The second hunk starts exactly where the first stopped, and the file ends
  // there too: nothing is hidden at either position.
  expect(rows.filter(row => row.kind === 'gap')).toEqual([])
})
