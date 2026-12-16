/**
 * Virtual-list window math: prefix-sum offsets + viewport windowing over a
 * list of fixed-height-per-kind rows (change list group heads + file rows).
 */
import { expect, it } from 'vitest'

import { buildTops, lowerBound, windowRange, findWindowRange } from '../src/client/testkit.ts'

it('buildTops is an ascending prefix sum with a trailing total', () => {
  expect(buildTops([26, 28, 28, 26, 28])).toEqual([0, 26, 54, 82, 108, 136])
  expect(buildTops([])).toEqual([0])
  expect(buildTops([28])).toEqual([0, 28])
})

it('lowerBound returns the largest index whose offset is <= y', () => {
  const tops = [0, 26, 54, 82, 108, 136]
  expect(lowerBound(tops, 0)).toBe(0)
  expect(lowerBound(tops, 25)).toBe(0)
  expect(lowerBound(tops, 26)).toBe(1)
  expect(lowerBound(tops, 100)).toBe(3)
  expect(lowerBound(tops, 136)).toBe(5)
  expect(lowerBound(tops, 999), 'clamped to the last index').toBe(5)
  expect(lowerBound(tops, -10), 'clamped to the first index').toBe(0)
})

it('windowRange covers only the viewport plus overscan', () => {
  // 100 rows of height 10 → tops 0,10,…,1000.
  const tops = buildTops(new Array(100).fill(10))
  // Viewport [200,400], no overscan: rows 20..40 overlap (last exclusive).
  const w = windowRange(tops, 200, 200, 0)
  expect(w.first).toBe(20)
  expect(w.last).toBe(41)
  expect(w.last - w.first < 100, 'far fewer than all 100 rows mount').toBeTruthy()
})

it('windowRange pads by the overscan margin and clamps to the ends', () => {
  const tops = buildTops(new Array(100).fill(10))
  // Near the top with 30px overscan: first clamps to 0.
  const top = windowRange(tops, 10, 100, 30)
  expect(top.first).toBe(0)
  // Near the bottom: last clamps to the row count (100), never beyond.
  const bottom = windowRange(tops, 900, 100, 30)
  expect(bottom.last).toBe(100)
  expect(bottom.first > 80).toBeTruthy()
})

it('windowRange on an empty list is an empty range', () => {
  expect(windowRange(buildTops([]), 0, 600, 100)).toEqual({ first: 0, last: 0 })
})

it('windowRange handles mixed row heights (heads taller than rows)', () => {
  // head(26) + 3 rows(28) + head(26) + 2 rows(28): tops accumulate per kind.
  const tops = buildTops([26, 28, 28, 28, 26, 28, 28])
  expect(tops).toEqual([0, 26, 54, 82, 110, 136, 164, 192])
  // A viewport starting at 60 (inside the 3rd item) through 140.
  const w = windowRange(tops, 60, 80, 0)
  expect(w.first, 'item 2 starts at 54 <= 60').toBe(2)
  expect(w.last, 'item 5 starts at 136 <= 140, item 6 at 164 excluded').toBe(6)
})

it('a distant Find jump mounts a whole destination viewport, not the intervening rows', () => {
  const tops = buildTops(Array(600).fill(20))
  const height = 600, overscan = 240
  const range = windowRange(tops, 0, height, overscan)
  const target = findWindowRange(range, tops, 540, height, overscan)
  expect(target).toEqual({ first: 513, last: 568 })
  expect(findWindowRange(target, tops, 3, height, overscan), 'clamps at the top').toEqual(range)
  expect(findWindowRange(range, tops, 599, height, overscan), 'clamps at the end').toEqual({ first: 558, last: 600 })
})

it('a mounted target preserves the viewport window; the last index is exclusive', () => {
  const tops = buildTops(Array(600).fill(20))
  const range = { first: 100, last: 155 }
  expect(findWindowRange(range, tops, 154, 600, 240)).toEqual({ first: 100, last: 182 })
  expect(findWindowRange(range, tops, 155, 600, 240)).toEqual({ first: 128, last: 183 })
})

it('invalid Find targets use the normal viewport, including after shrinking the projection', () => {
  const tops = buildTops(Array(20).fill(20))
  const range = windowRange(tops, 0, 200, 20)
  for (const row of [-1, 20, 540, 0.5, NaN]) expect(findWindowRange(range, tops, row, 200, 20)).toBe(range)
  expect(findWindowRange({ first: 0, last: 0 }, [0], 0, 200, 20)).toEqual({ first: 0, last: 0 })
})
