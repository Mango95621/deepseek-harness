/**
 * markdown-toc: the numbers behind the reader's floating outline. The rows are
 * read off the rendered document, so what is pinned here is everything that
 * happens to them afterwards — label cleanup, indentation depth, which row is
 * current at a scroll position, and where a row's heading is scrolled to.
 *
 * The cap and the heading-less document are the two cases the DOM cannot tell
 * us about: a document with one heading has no outline worth drawing, and a
 * document with thousands has one worth truncating.
 */
import { expect, it } from 'vitest'

import type { TocEntry } from '../src/client/markdown-toc.ts'

import {
  normalizeHeadingText, tocIndent, tocEntries, activeTocIndex, tocScrollTarget,
  TOC_MAX_ENTRIES, TOC_MAX_DEPTH, TOC_ACTIVE_SLACK,
} from '../src/client/testkit.ts'

const row = (level: number, text: string, top: number): TocEntry => ({ level, text, top })

it('heading labels collapse whitespace and drop a trailing hash run', () => {
  expect(normalizeHeadingText('  Install\n  the  thing  ')).toBe('Install the thing')
  expect(normalizeHeadingText('Release notes ##')).toBe('Release notes')
  expect(normalizeHeadingText('C#')).toBe('C#')
  expect(normalizeHeadingText('C#  ')).toBe('C#')
  expect(normalizeHeadingText('#')).toBe('')
})

it('indent follows the heading depth and stops at the deepest drawn one', () => {
  expect(tocIndent(1)).toBe(0)
  expect(tocIndent(2)).toBe(1)
  expect(tocIndent(TOC_MAX_DEPTH)).toBe(TOC_MAX_DEPTH - 1)
  expect(tocIndent(6), 'h5/h6 share h4 depth instead of walking off the card').toBe(TOC_MAX_DEPTH - 1)
  expect(tocIndent(0), 'a level below h1 clamps rather than drawing a negative inset').toBe(0)
  expect(tocIndent(Number.NaN)).toBe(0)
})

it('label-less headings are dropped and labels are normalized in place', () => {
  const entries = tocEntries([row(1, 'Intro', 0), row(2, '   ', 40), row(2, 'Usage  ##', 120)])
  expect(entries).toEqual([row(1, 'Intro', 0), row(2, 'Usage', 120)])
})

it('a negative or unmeasured offset reads as the top of the document', () => {
  expect(tocEntries([row(1, 'A', -20), row(1, 'B', Number.NaN)])).toEqual([row(1, 'A', 0), row(1, 'B', 0)])
})

it('the outline is truncated, keeping the first entries in document order', () => {
  const many = Array.from({ length: TOC_MAX_ENTRIES + 25 }, (_, i) => row(2, `Section ${i}`, i * 40))
  const entries = tocEntries(many)
  expect(entries.length).toBe(TOC_MAX_ENTRIES)
  expect(entries[0]!.text).toBe('Section 0')
  expect(entries.at(-1)!.text).toBe(`Section ${TOC_MAX_ENTRIES - 1}`)
})

it('the very top of the document marks the first heading', () => {
  // The overview opens with something marked: at scrollTop 0 the reader is at
  // the document's beginning, which the first heading anchors.
  expect(activeTocIndex([120, 300, 640], 0)).toBe(0)
  expect(activeTocIndex([120, 300, 640], -3), 'a rubber-band overscroll still reads as the top').toBe(0)
})

it('a long preamble marks nothing until the first heading is reached', () => {
  const tops = [300, 640]
  expect(activeTocIndex(tops, 100), 'scrolled into the preamble, no section is current yet').toBe(-1)
  // The reading line is scrollTop + slack, so a heading becomes current once it
  // is that close to the top edge, not only when it touches it.
  expect(activeTocIndex(tops, 300 - TOC_ACTIVE_SLACK)).toBe(0)
  expect(activeTocIndex(tops, 300 - TOC_ACTIVE_SLACK - 1)).toBe(-1)
})

it('the current row is the last heading that passed the reading line', () => {
  const tops = [0, 120, 300, 640]
  expect(activeTocIndex(tops, 0)).toBe(0)
  expect(activeTocIndex(tops, 130)).toBe(1)
  // A heading becomes current while it is still a slack-width below the top
  // edge; one pixel earlier the previous section still is.
  expect(activeTocIndex(tops, 300 - TOC_ACTIVE_SLACK)).toBe(2)
  expect(activeTocIndex(tops, 300 - TOC_ACTIVE_SLACK - 1)).toBe(1)
  expect(activeTocIndex(tops, 10_000), 'past the end the final heading stays current').toBe(3)
  expect(activeTocIndex([], 400), 'an empty outline has no current row').toBe(-1)
})

it('a document shorter than the viewport is at the top, not at the end', () => {
  // maxScrollTop 0 means the box cannot scroll at all: it is at both ends at
  // once, and the top rule has to win — otherwise a short document opens with
  // its LAST section marked current. Real renderers commonly zero the first
  // heading's margin, which is what puts this on the opening screen.
  expect(activeTocIndex([16, 88, 153], 0, TOC_ACTIVE_SLACK, 0)).toBe(0)
  expect(activeTocIndex([16, 60], 0, TOC_ACTIVE_SLACK, 0)).toBe(0)
  // A one-pixel scroll (rubber band) still reads as the top of that box.
  expect(activeTocIndex([16, 88, 153], -2, TOC_ACTIVE_SLACK, 0)).toBe(0)
})

it('the bottom of the box marks the last heading', () => {
  const tops = [0, 120, 300, 640]
  // Scrolled to the maximum the box can reach, the last heading is on screen
  // but its top is below the reading line: the outline still has to point at
  // it, or it would stop a section short of where the reader is.
  expect(activeTocIndex(tops, 800, TOC_ACTIVE_SLACK, 800)).toBe(3)
  expect(activeTocIndex(tops, 799, TOC_ACTIVE_SLACK, 800), 'one pixel short still counts as the end').toBe(3)
  expect(activeTocIndex(tops, 600, TOC_ACTIVE_SLACK, 800), 'short of the end the reading line decides').toBe(2)
  expect(activeTocIndex(tops, 50, TOC_ACTIVE_SLACK, Number.POSITIVE_INFINITY), 'no maximum means no bottom pin').toBe(0)
  expect(activeTocIndex([], 0, TOC_ACTIVE_SLACK, 0), 'an empty outline marks nothing at either end').toBe(-1)
})

it('an unmeasured scroll position claims no section', () => {
  const tops = [0, 120]
  expect(activeTocIndex(tops, Number.NaN)).toBe(-1)
  expect(activeTocIndex(tops, -Infinity)).toBe(-1)
})

it('a row scrolls to its heading, clamped to what the box can actually scroll', () => {
  const tops = [0, 120, 980]
  expect(tocScrollTarget(tops, 1, 400), 'the heading lands at the top, minus its margin').toBe(112)
  expect(tocScrollTarget(tops, 2, 400), 'a heading near the end clamps to the scroll maximum').toBe(400)
  expect(tocScrollTarget(tops, 0, 400), 'the first heading cannot scroll above the top').toBe(0)
  expect(tocScrollTarget(tops, 99, 400), 'an index the outline does not have is a no-op').toBe(0)
  expect(tocScrollTarget(tops, 2, Number.NaN)).toBe(0)
})
