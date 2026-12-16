/**
 * The wrap caps decide whether a source view may leave its virtualized grid for
 * flow layout — the difference between mounting a screenful of rows and
 * mounting every line of a file. Both caps are conjunctive: either one exceeded
 * keeps the grid.
 */
import { expect, it } from 'vitest'

import { wrapCapOk, MAX_WRAP_LINES, MAX_WRAP_BYTES } from '../src/client/testkit.ts'

/** Content of `bytes` characters, all on one line. */
const contentOf = (bytes: number): string => 'x'.repeat(bytes)

it('wrapping needs both the line count and the size under their caps', () => {
  expect(wrapCapOk(contentOf(10), 10), 'an ordinary file wraps').toBe(true)
  expect(wrapCapOk(contentOf(10), MAX_WRAP_LINES), 'exactly at the line cap still wraps').toBe(true)
  expect(wrapCapOk(contentOf(MAX_WRAP_BYTES), 10), 'exactly at the byte cap still wraps').toBe(true)
  expect(wrapCapOk(contentOf(10), MAX_WRAP_LINES + 1), 'one line over the cap refuses — a long file would mount whole').toBe(false)
  expect(wrapCapOk(contentOf(MAX_WRAP_BYTES + 1), 10), 'one byte over refuses — 5000-char lines cost the same layout work').toBe(false)
})

it('a huge file that is also huge stays refused (no accidental escape)', () => {
  expect(wrapCapOk(contentOf(MAX_WRAP_BYTES + 1), MAX_WRAP_LINES + 1)).toBe(false)
})
