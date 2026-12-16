/**
 * Fixed-height-per-row virtual-list window math (pure, no React).
 *
 * A list of items, each with a known height, is laid out at ascending top
 * offsets; only the items overlapping the viewport (plus an overscan margin)
 * need to mount. Kept pure so the window arithmetic is unit-tested directly.
 */

/** Viewport height assumed before the first layout measurement, so the initial
 * paint mounts a bounded window instead of the whole list. */
export const VIEWPORT_FALLBACK = 600

/** Rows mounted beyond each edge of the window (scroll slack), in rows — each
 * list multiplies it by its own row height. One shared value keeps the lists
 * from drifting apart window by window. */
export const VOVERSCAN = 8

/**
 * Ascending prefix-sum of item heights.
 * @param heights - rendered height of each item, in order, in pixels.
 * @returns top offsets, one per item plus a final entry holding the total height (`tops.length === heights.length + 1`).
 */
export function buildTops(heights: readonly number[]): number[] {
  const tops = new Array<number>(heights.length + 1)
  let top = 0
  tops[0] = 0
  for (const [i, height] of heights.entries()) {
    top += height
    tops[i + 1] = top
  }
  return tops
}

/**
 * Largest index `i` with `tops[i] <= y` (tops is ascending), clamped to
 * `[0, tops.length - 1]`. Used to find the first item at/above an offset.
 * @param tops - ascending top offsets from buildTops.
 * @param y - offset to search for, in pixels.
 * @returns the index of the item containing y, clamped to the item range.
 */
export function lowerBound(tops: readonly number[], y: number): number {
  let lo = 0
  let hi = tops.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    /* v8 ignore next -- mid stays inside [lo, hi] and hi <= tops.length - 1, so the slot holds a top offset. */
    const at = tops[mid] ?? Number.POSITIVE_INFINITY
    if (at <= y) lo = mid
    else hi = mid - 1
  }
  return lo
}

/**
 * `[first, last)` item indices overlapping the viewport `[top, top + height]`,
 * padded by `overscanPx` on each side and clamped to the item count. `last` is
 * exclusive and never exceeds the number of items.
 * @param tops - ascending top offsets from buildTops.
 * @param top - viewport scroll offset, in pixels.
 * @param height - viewport height, in pixels.
 * @param overscanPx - scroll slack mounted beyond each edge of the viewport, in pixels.
 * @returns the half-open item index range to mount; `{ first: 0, last: 0 }` when there are no items.
 */
export function windowRange(
  tops: readonly number[],
  top: number,
  height: number,
  overscanPx: number,
): { first: number; last: number } {
  const count = tops.length - 1
  if (count <= 0) return { first: 0, last: 0 }
  // lowerBound already clamps to >= 0, so no extra Math.max is needed.
  const first = lowerBound(tops, top - overscanPx)
  const last = Math.min(count, lowerBound(tops, top + height + overscanPx) + 1)
  return { first, last }
}

/**
 * During one Find jump, cover the destination viewport plus overscan. If the
 * target is already mounted, keep the current rows too. Otherwise do not span
 * intervening rows: the cost of a jump must not depend on its distance.
 * A target outside the current projection leaves the viewport window unchanged.
 * @param range - item index range currently mounted.
 * @param tops - ascending top offsets from buildTops.
 * @param activeRow - item index to jump to; a non-integer or out-of-range value returns `range` unchanged.
 * @param height - viewport height, in pixels.
 * @param overscanPx - scroll slack mounted beyond each edge of the viewport, in pixels.
 * @returns the item index range that covers the jump destination and the currently mounted rows.
 */
export function findWindowRange(
  range: { first: number; last: number },
  tops: readonly number[],
  activeRow: number,
  height: number,
  overscanPx: number,
): { first: number; last: number } {
  if (!Number.isInteger(activeRow) || activeRow < 0 || activeRow >= tops.length - 1) return range
  /* v8 ignore next -- the guard bounds activeRow to [0, tops.length - 2], so the slot holds a top offset. */
  const rowTop = tops[activeRow] ?? 0
  /* v8 ignore next -- the guard bounds activeRow to [0, tops.length - 2], so the slot holds a top offset. */
  const nextTop = tops[activeRow + 1] ?? 0
  const center = (rowTop + nextTop) / 2
  /* v8 ignore next -- the guard leaves at least one item, so the final slot holds the total height. */
  const totalHeight = tops[tops.length - 1] ?? 0
  const top = Math.max(0, Math.min(center - height / 2, totalHeight - height))
  const target = windowRange(tops, top, height, overscanPx)
  if (activeRow < range.first || activeRow >= range.last) return target
  return {
    first: Math.min(range.first, target.first),
    last: Math.max(range.last, target.last),
  }
}
