/**
 * Hover-tip fitting: the bubble is portaled to the body, so its width and
 * anchor are clamped to the panel that owns the control. Pure math — the hook's
 * DOM wiring is covered by the browser suites.
 */
import { expect, it } from 'vitest'

import {
  fitTipWidth,
  fitTipLeft,
  TIP_MIN_WIDTH,
  TIP_MARGIN,
} from '../src/client/testkit.ts'

it('fitTipWidth keeps the preferred width when the panel has room', () => {
  expect(fitTipWidth(120, { left: 0, right: 400 })).toBe(120)
})

it('fitTipWidth caps a long tip to the panel with both margins', () => {
  expect(fitTipWidth(260, { left: 0, right: 273 })).toBe(273 - TIP_MARGIN * 2)
  expect(fitTipWidth(260, { left: 0, right: 200 })).toBe(184)
})

it('fitTipWidth keeps the usable minimum on a very narrow panel', () => {
  expect(fitTipWidth(260, { left: 0, right: 90 })).toBe(TIP_MIN_WIDTH)
})

it('fitTipLeft leaves a left-anchored tip at the panel padding', () => {
  expect(fitTipLeft(8, 200, { left: 0, right: 300 }, false)).toBe(8)
  expect(fitTipLeft(0, 100, { left: 0, right: 300 }, false)).toBe(TIP_MARGIN)
})

it('fitTipLeft shifts a tip anchored near the right edge back inside', () => {
  expect(fitTipLeft(250, 260, { left: 0, right: 300 }, false)).toBe(32)
})

it('fitTipLeft keeps a centred tip inside both edges', () => {
  expect(fitTipLeft(150, 200, { left: 0, right: 300 }, true)).toBe(150)
  expect(fitTipLeft(10, 200, { left: 0, right: 300 }, true)).toBe(108)
  expect(fitTipLeft(290, 200, { left: 0, right: 300 }, true)).toBe(192)
})

it('the fitted width and anchor keep the whole bubble inside the panel', () => {
  const bounds = { left: 0, right: 273 }
  const width = fitTipWidth(260, bounds)
  const left = fitTipLeft(250, width, bounds, false)
  expect(left >= bounds.left + TIP_MARGIN).toBeTruthy()
  expect(left + width <= bounds.right - TIP_MARGIN).toBeTruthy()
})
