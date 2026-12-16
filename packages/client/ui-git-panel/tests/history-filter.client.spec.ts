/**
 * The debounced search publish.
 *
 * The tick after a mount publishes the same empty text the filter already holds.
 * It must be a no-op: a file-history chip applied at mount is exclusive with the
 * search filter, so a publish that "writes the same thing" would take the chip
 * down and start an unfiltered history request behind it.
 */
import { expect, it } from 'vitest'

import { searchPublish } from '../src/client/testkit.ts'

const filter = (overrides = {}) => ({ ref: null, search: '', author: '', since: '', ...overrides })

it('an unchanged text publishes nothing', () => {
  expect(searchPublish(filter(), '', ''), 'the mount tick').toBe(null)
  expect(searchPublish(filter({ search: 'fix' }), 'fix', ''), 'a re-render with the same value').toBe(null)
})

it('an unchanged text keeps the chip', () => {
  // The scenario that matters: the chip is up and the search box publishes its
  // own unchanged value. Nothing is written, so the chip stays.
  expect(searchPublish(filter({ exactPath: 'src/a.ts' }), '', '')).toBe(null)
})

it('a changed text publishes and drops the chip', () => {
  expect(searchPublish(filter(), 'fix', '')).toEqual({ search: 'fix', pathSearch: '', dropsChip: false })
  expect(searchPublish(filter({ exactPath: 'src/a.ts' }), 'fix', '')).toEqual({ search: 'fix', pathSearch: '', dropsChip: true })
})

it('switching scope is a real change even with the same characters', () => {
  expect(searchPublish(filter({ search: 'abc' }), '', 'abc')).toEqual({ search: '', pathSearch: 'abc', dropsChip: false })
  expect(searchPublish(filter({ pathSearch: 'abc' }), 'abc', '')).toEqual({ search: 'abc', pathSearch: '', dropsChip: false })
})

it('a missing pathSearch reads as empty, not as a change', () => {
  // `exactPath` is absent rather than present-and-undefined: the filter type
  // declares it optional without `undefined`, and both read the same here.
  expect(searchPublish({ search: '' }, '', '')).toBe(null)
  expect(searchPublish({ search: '', pathSearch: 'x' }, '', '')).toEqual({ search: '', pathSearch: '', dropsChip: false })
})
