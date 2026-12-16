/**
 * The outline's bottom pin. A box scrolled to its maximum has every remaining
 * heading on screen even though none of them passed the reading line: without
 * the pin the outline stops a section or two short of where the reader is.
 * What separates the pin from "the top rule already decided" is that the last
 * heading was NOT already current.
 */
import { expect, it } from 'vitest'

import { activeTocIndex } from '../src/client/testkit.ts'
import { TOC_ACTIVE_SLACK } from '../src/client/markdown-toc.ts'

it('a heading still below the reading line becomes current once the box is at its end', () => {
  const tops = [0, 120, 300, 640, 900]
  // Reading line 832 (800 + slack): the last heading has not passed it, but the
  // box cannot scroll any further, so everything left is on screen.
  expect(activeTocIndex(tops, 800, TOC_ACTIVE_SLACK, 800)).toBe(4)
  // One pixel short of the end the reading line decides again.
  expect(activeTocIndex(tops, 700, TOC_ACTIVE_SLACK, 800)).toBe(3)
  // The pin never moves the answer backwards.
  expect(activeTocIndex(tops, 900, TOC_ACTIVE_SLACK, 900)).toBe(4)
})

it('an unmeasured box with no headings answers nothing at either end', () => {
  // No rows and a scrollable box: there is no heading to pin to.
  expect(activeTocIndex([], 200, TOC_ACTIVE_SLACK, 400)).toBe(-1)
  expect(activeTocIndex([], 0, TOC_ACTIVE_SLACK, 400)).toBe(-1)
})
