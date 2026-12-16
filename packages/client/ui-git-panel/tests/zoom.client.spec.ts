/**
 * Image-zoom math: wheel-delta normalization across browser delta modes, the
 * pinch→scale factor (including its round-trip symmetry), scale clamping, and
 * the cursor-anchored scroll correction.
 */
import { expect, it } from 'vitest'

import { normalizeWheel, wheelZoomFactor, clampScale, anchoredScroll, isDragGesture, panScroll, SCALE_MIN, SCALE_MAX, ZOOM_STEP, DELTA_CLAMP, DRAG_THRESHOLD } from '../src/client/testkit.ts'

const wheel = (over = {}) => ({ deltaY: 0, deltaMode: 0, ...over })

it('normalizeWheel passes pixel deltas through and scales line/page modes', () => {
  expect(normalizeWheel(wheel({ deltaY: -5 }))).toBe(-5)
  expect(normalizeWheel(wheel({ deltaY: 2, deltaMode: 1 }))).toBe(16)
  expect(normalizeWheel(wheel({ deltaY: -1, deltaMode: 2 }))).toBe(-24)
})

it('normalizeWheel clamps oversized pinch deltas', () => {
  expect(normalizeWheel(wheel({ deltaY: -400 }))).toBe(-DELTA_CLAMP)
  expect(normalizeWheel(wheel({ deltaY: 500, deltaMode: 1 }))).toBe(DELTA_CLAMP)
  expect(normalizeWheel(wheel({ deltaY: 0 }))).toBe(0)
})

it('wheelZoomFactor: negative zooms in, positive zooms out, zero is neutral', () => {
  expect(wheelZoomFactor(0)).toBe(1)
  // Pinned value: the e2e asserts a ctrl+wheel step lands on exactly 120%.
  expect(wheelZoomFactor(-10)).toBe(1.2)
  expect(wheelZoomFactor(10) < 1).toBeTruthy()
  expect(wheelZoomFactor(-20) > wheelZoomFactor(-10)).toBeTruthy()
})

it('wheelZoomFactor is round-trip symmetric: out-N undoes in-N', () => {
  for (const d of [1, 5, 10, DELTA_CLAMP]) {
    expect(Math.abs(wheelZoomFactor(-d) * wheelZoomFactor(d) - 1) < 1e-12).toBeTruthy()
  }
})

it('wheelZoomFactor clamps huge deltas to the same bounded step', () => {
  expect(wheelZoomFactor(-999)).toBe(wheelZoomFactor(-DELTA_CLAMP))
})

it('clampScale keeps the zoom within the documented range', () => {
  // Bounds pinned to their literals so a constant change cannot move them silently.
  expect(SCALE_MIN).toBe(0.1)
  expect(SCALE_MAX).toBe(8)
  expect(clampScale(0)).toBe(0.1)
  expect(clampScale(-3)).toBe(0.1)
  expect(clampScale(1e9)).toBe(8)
  expect(clampScale(2.5)).toBe(2.5)
  expect(clampScale(NaN)).toBe(1)
  expect(clampScale(Infinity)).toBe(1)
})

it('anchoredScroll keeps the content point under the cursor fixed', () => {
  // Content point at scroll+cursor = 150; after ×2 it renders at 300, so the
  // scroll that re-places it under the same screen point is 250.
  expect(anchoredScroll(100, 50, 2)).toBe(250)
  expect(anchoredScroll(0, 0, 3)).toBe(0)
  // Zooming back out restores the original offset exactly.
  expect(anchoredScroll(anchoredScroll(100, 50, 2), 50, 0.5)).toBe(100)
})

it('the toolbar step and the line-delta multiplier are pinned', () => {
  expect(ZOOM_STEP).toBe(1.25)
  // deltaMode line = one wheel tick, scaled to 8px before clamping.
  expect(normalizeWheel(wheel({ deltaY: 1, deltaMode: 1 }))).toBe(8)
  expect(DRAG_THRESHOLD).toBe(3)
})

it('isDragGesture only turns a press into a drag past the threshold', () => {
  expect(isDragGesture(0, 0)).toBe(false)
  expect(isDragGesture(DRAG_THRESHOLD - 1, 0)).toBe(false)
  expect(isDragGesture(DRAG_THRESHOLD - 1, 0.5)).toBe(false)
  // Travel is measured as a distance, not per axis: a diagonal 2,2 is 2.83px.
  expect(isDragGesture(DRAG_THRESHOLD - 1, DRAG_THRESHOLD - 1)).toBe(false)
  expect(isDragGesture(DRAG_THRESHOLD, 0)).toBe(true)
  expect(isDragGesture(2, 3)).toBe(true)
  expect(isDragGesture(-DRAG_THRESHOLD, 0)).toBe(true)
})

it('panScroll moves the content with the pointer', () => {
  // Dragging right/down by (+40, +25) reveals the content at the left/top.
  expect(panScroll(200, 150, 40, 25)).toEqual({ left: 160, top: 125 })
  // Dragging left/up goes the other way; a zero drag changes nothing.
  expect(panScroll(0, 0, -60, -30)).toEqual({ left: 60, top: 30 })
  expect(panScroll(120, 90, 0, 0)).toEqual({ left: 120, top: 90 })
})
