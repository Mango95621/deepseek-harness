/**
 * Placement and text budget of the read-only commit preview. These are the
 * numbers the card cannot get right by CSS alone: the side of the row it opens
 * on, the height cap that keeps it off its own row, and the body prefix it owns
 * while the detail pane keeps the complete message.
 */
import { expect, it } from 'vitest'

import {
  PREVIEW_CAP_RATIO, PREVIEW_GAP, PREVIEW_MARGIN, PREVIEW_MAX_CHARS, PREVIEW_MAX_LINES, PREVIEW_MIN_HEIGHT, PREVIEW_MIN_WIDTH,
  clipPreviewBody, fitPreview,
} from '../src/client/testkit.ts'
import type { PreviewBand, PreviewPlacement, PreviewRect, PreviewViewport } from '../src/client/preview-fit.ts'

const VIEWPORT = { width: 1000, height: 800 }
const BAND = { top: 0, bottom: 800 }
const row = (top: number, height = 30, left = 10, width = 400): PreviewRect =>
  ({ left, top, right: left + width, bottom: top + height, width })

/** The placement for a case whose fixture has room for a card. */
function placementOf (anchor: PreviewRect, height: number, viewport: PreviewViewport, band: PreviewBand): PreviewPlacement {
  const fit = fitPreview(anchor, height, viewport, band)
  if (fit === null) throw new Error('the fixture has room for a card')
  return fit
}

it('a row with room below opens the card under it at its own width', () => {
  const fit = placementOf(row(100), 200, VIEWPORT, BAND)
  expect(fit.side).toBe('below')
  expect(fit.top).toBe(100 + 30 + PREVIEW_GAP)
  expect(fit.maxHeight, 'the cap is the viewport share, not the row').toBe(Math.round(VIEWPORT.height * PREVIEW_CAP_RATIO))
  expect(fit.width, 'the card is narrower than its row by the side inset').toBe(400 - 24 * 2)
  expect(fit.left).toBe(10 + 24)
})

it('a row near the bottom opens the card above and keeps it off the row', () => {
  const anchor = row(740, 30)
  const fit = placementOf(anchor, 200, VIEWPORT, BAND)
  expect(fit.side).toBe('above')
  expect(fit.top + 200 <= anchor.top - PREVIEW_GAP, `card ends above the row (${fit.top} + 200 <= ${anchor.top - PREVIEW_GAP})`).toBeTruthy()
  expect(fit.top >= PREVIEW_MARGIN, 'the card stays inside the viewport margin').toBeTruthy()
})

it('a card too tall for both sides grows away from its row instead of over it', () => {
  // A long body in a middle row: the roomier side wins and the height cap clips
  // there, so the card grows toward the band edge instead of over its row.
  const anchor = row(396, 30)
  const fit = placementOf(anchor, 900, VIEWPORT, BAND)
  const room = fit.side === 'above' ? anchor.top - PREVIEW_GAP - PREVIEW_MARGIN : BAND.bottom - PREVIEW_MARGIN - anchor.bottom - PREVIEW_GAP
  expect(fit.maxHeight <= room, 'the cap never exceeds the room on the chosen side').toBeTruthy()
  expect(fit.side === 'below' ? fit.top >= anchor.bottom + PREVIEW_GAP : fit.top + Math.min(900, fit.maxHeight) <= anchor.top - PREVIEW_GAP, 'the card grows away from the row, never over it').toBeTruthy()
  expect(fit.top >= BAND.top + PREVIEW_MARGIN, 'the card starts inside the band').toBeTruthy()
})

it('placement never covers the row it describes', () => {
  for (let top = 120; top <= 660; top += 20) {
    for (const height of [60, 200, 380, 700]) {
      const anchor = row(top)
      const fit = placementOf(anchor, height, VIEWPORT, BAND)
      const bottom = fit.top + Math.min(height, fit.maxHeight)
      expect(fit.side === 'below' ? fit.top >= anchor.bottom + PREVIEW_GAP : bottom <= anchor.top - PREVIEW_GAP, `row ${top} height ${height}: ${fit.side} placement does not overlap the row`).toBeTruthy()
      expect(fit.top >= BAND.top + PREVIEW_MARGIN && bottom <= BAND.bottom, `row ${top} height ${height}: the card stays in the band`).toBeTruthy()
    }
  }
})

it('the band is the panel, not the viewport: a card never paints over the chrome above it', () => {
  const band = { top: 120, bottom: 820 }
  const fit = placementOf(row(140, 30), 300, { width: 1000, height: 860 }, band)
  expect(fit.top >= band.top + PREVIEW_MARGIN, 'the panel top is the ceiling').toBeTruthy()
  expect(fit.top + Math.min(300, fit.maxHeight) <= band.bottom, 'the panel bottom is the floor').toBeTruthy()
})

it('a panel too short for either side draws no card', () => {
  // A panel that cannot hold the minimum card must not fall back to a card that
  // covers its own row (or paints outside the panel): there is simply no preview.
  expect(fitPreview(row(300, 30), 400, { width: 600, height: 340 }, { top: 300, bottom: 340 })).toBe(null)
  expect(fitPreview(row(96, 30), 400, { width: 1000, height: 220 }, { top: 0, bottom: 220 }), 'a short panel with a middle row and a long body has no preview').toBe(null)
  // A body that fits its small room is shown, not dropped.
  const small = fitPreview(row(96, 30), 40, { width: 1000, height: 220 }, { top: 0, bottom: 220 })
  expect(small !== null && small.maxHeight >= 40, 'a card that fits is shown even in a small room').toBeTruthy()
  // One side exactly at the minimum is enough for a long body.
  const tight = fitPreview(row(320, 30), 400, { width: 600, height: 600 }, { top: 0, bottom: 600 })
  expect(tight !== null && tight.maxHeight >= PREVIEW_MIN_HEIGHT).toBeTruthy()
})

it('width follows the row but never leaves the viewport', () => {
  const wide = placementOf(row(100, 30, 0, 900), 100, { width: 1000, height: 800 }, BAND)
  expect(wide.width).toBe(900 - 24 * 2)
  expect(wide.left + wide.width <= 1000 - PREVIEW_MARGIN).toBeTruthy()
  const narrow = placementOf(row(100, 30, 0, 300), 100, { width: 260, height: 800 }, BAND)
  expect(narrow.width <= 260 - PREVIEW_MARGIN * 2, 'a viewport narrower than the minimum wins').toBeTruthy()
  expect(narrow.left >= PREVIEW_MARGIN).toBeTruthy()
  expect(narrow.left + narrow.width <= 260 - PREVIEW_MARGIN).toBeTruthy()
  const tiny = placementOf(row(100, 30, 0, 300), 100, { width: 120, height: 800 }, BAND)
  expect(tiny.width >= 0 && tiny.left + tiny.width <= 120, 'a phone-width viewport still keeps the card inside').toBeTruthy()
})

it('a row narrower than the minimum width keeps a usable card', () => {
  const fit = placementOf(row(100, 30, 0, 120), 100, VIEWPORT, BAND)
  expect(fit.width).toBe(PREVIEW_MIN_WIDTH)
})

it('the body is clipped to a character and line budget', () => {
  expect(clipPreviewBody('')).toEqual({ text: '', clipped: false })
  expect(clipPreviewBody('fix: one line')).toEqual({ text: 'fix: one line', clipped: false })
  const exact = Array.from({ length: PREVIEW_MAX_LINES }, (_, i) => `line ${i + 1}`).join('\n')
  expect(clipPreviewBody(exact), 'exactly the budget is not clipped').toEqual({ text: exact, clipped: false })
  const longer = Array.from({ length: PREVIEW_MAX_LINES + 4 }, (_, i) => `line ${i + 1}`).join('\n')
  const clipped = clipPreviewBody(longer)
  expect(clipped.clipped).toBe(true)
  expect(clipped.text.split('\n').length).toBe(PREVIEW_MAX_LINES)
  expect(clipped.text.startsWith('line 1\n') && clipped.text.endsWith(`line ${PREVIEW_MAX_LINES}`)).toBeTruthy()
  const hugeLine = 'x'.repeat(PREVIEW_MAX_CHARS + 500)
  const chars = clipPreviewBody(hugeLine)
  expect(chars.clipped).toBe(true)
  expect(chars.text.length).toBe(PREVIEW_MAX_CHARS)
})

it('a surrogate pair is never split at the character budget', () => {
  const emoji = '\u{1F600}'
  const clipped = clipPreviewBody('a'.repeat(PREVIEW_MAX_CHARS - 1) + emoji + 'tail')
  expect(clipped.clipped).toBe(true)
  expect(clipped.text.length).toBe(PREVIEW_MAX_CHARS - 1)
  const last = clipped.text.charCodeAt(clipped.text.length - 1)
  expect(last < 0xd800 || last > 0xdbff, 'no lone high surrogate at the cut').toBeTruthy()
})
