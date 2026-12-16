/**
 * Column set of the wide commit row.
 *
 * Invariants: no tier overflows the measured width (the graph and subject tracks
 * are shrinkable), the row sheds the author before the hash, and the date track
 * closes every tier. The constants are checked against the CSS they mirror — a
 * drift makes every threshold wrong at once and nothing else would notice.
 */
import { expect, it } from 'vitest'

import {
  COMMIT_AUTHOR_W, COMMIT_GAP, COMMIT_HASH_W, COMMIT_ROW_PAD, COMMIT_SUBJECT_COMFORT, CSS_PARTS,
  commitColumns,
} from '../src/client/testkit.ts'

const GRAPH = 14
const TIME = 58
const five = GRAPH + COMMIT_SUBJECT_COMFORT + COMMIT_HASH_W + COMMIT_AUTHOR_W + TIME + 4 * COMMIT_GAP + COMMIT_ROW_PAD
const four = GRAPH + COMMIT_SUBJECT_COMFORT + COMMIT_HASH_W + TIME + 3 * COMMIT_GAP + COMMIT_ROW_PAD
/** Width the tracks claim when nothing shrinks. */
const claimed = (template: string): number => template.split(' ').reduce((sum, part) => sum + (Number.parseFloat(part) || 0), 0)
  + (template.split(' ').length - 1) * COMMIT_GAP + COMMIT_ROW_PAD
const trackCount = (template: string): number => template.split(' ').length

it('a wide enough list keeps all five columns', () => {
  const full = commitColumns(five, GRAPH, TIME)
  expect({ showHash: full.showHash, showAuthor: full.showAuthor }).toEqual({ showHash: true, showAuthor: true })
  expect(trackCount(full.template)).toBe(5)
  expect(commitColumns(2000, GRAPH, TIME).showAuthor, 'a wide list is not degraded').toBe(true)
})

it('the author goes first, then the hash — the date never', () => {
  const mid = commitColumns(four, GRAPH, TIME)
  expect({ showHash: mid.showHash, showAuthor: mid.showAuthor }).toEqual({ showHash: true, showAuthor: false })
  expect(trackCount(mid.template)).toBe(4)

  const narrow = commitColumns(four - 1, GRAPH, TIME)
  expect({ showHash: narrow.showHash, showAuthor: narrow.showAuthor }).toEqual({ showHash: false, showAuthor: false })
  expect(trackCount(narrow.template)).toBe(3)
  expect(narrow.template, 'the date track closes every tier').toMatch(new RegExp(`${TIME}px$`))
})

it('every tier fits the width that chose it, and its fixed tracks can give way', () => {
  // The bug was an overflowing grid: the date column ended up past the row's
  // right edge, outside the selection fill. Every tier must therefore (a) be
  // chosen only above its comfort width and (b) consist of shrinkable tracks, so
  // rounding or a wider graph cannot push the row out.
  // 150 is the CSS floor of the history column (`.gp-col--mid{min-width:150px}`),
  // tested against below.
  for (const available of [five, four, 460, 300, 240, 200, 150]) {
    const columns = commitColumns(available, GRAPH, TIME)
    expect(columns.template, `${available}: the subject absorbs the remainder`).toMatch(/minmax\(0,1fr\)/)
    // `claimed` sums only the tracks that cannot shrink (the graph and the
    // subject parse as 0): that floor is the widest the row can be at its most
    // compressed, and it must still fit.
    expect(claimed(columns.template) <= Math.max(available, COMMIT_ROW_PAD), `${available}: template ${columns.template} floors at ${claimed(columns.template)}`).toBeTruthy()
    if (columns.showAuthor) expect(available >= five, `${available}: five columns only above their comfort width`).toBeTruthy()
    else if (columns.showHash) expect(available >= four, `${available}: four columns only above their comfort width`).toBeTruthy()
  }
})

it('the graph track shrinks instead of pushing the date out', () => {
  // A repo whose first page keeps a dozen lanes open wants more room than the
  // column has; a fixed graph track used to overflow the row (and clipped the
  // date once the list stopped scrolling sideways).
  const wideGraph = 12 * GRAPH
  const columns = commitColumns(150, wideGraph, TIME)
  expect(columns.template, columns.template).toMatch(new RegExp(`minmax\\(0,${wideGraph}px\\)`))
})

it('the row floor fits the narrowest history column the layout allows', () => {
  // The date and the hash cannot shrink below their tracks, so the compressed
  // row bottoms out at date + gaps + padding. That floor must still fit the
  // column's own minimum, or the narrowest legal panel would clip the date.
  const overview = CSS_PARTS.find(([name]) => name === 'overview')
  const mid = /\.gp-col--mid\{([^}]*)\}/.exec(overview![1])
  expect(mid !== null, 'the history column still declares its floor').toBeTruthy()
  const floor = Number(/\.gp-col--mid\{[^}]*min-width:(\d+)px/.exec(overview![1])?.[1])
  expect(floor > 0, 'min-width is a pixel value').toBeTruthy()
  expect(claimed(commitColumns(floor, GRAPH, TIME).template) <= floor, `the three-column floor is ${claimed(commitColumns(floor, GRAPH, TIME).template)} in a ${floor}px column`).toBeTruthy()
  // A wide graph is what would break it: it must still fit at the floor.
  expect(claimed(commitColumns(floor, 12 * GRAPH, TIME).template) <= floor, 'a twelve-lane graph fits the floor too').toBeTruthy()
})

it('an unmeasured list keeps the full set', () => {
  for (const available of [0, Number.NaN, -5]) {
    const columns = commitColumns(available, GRAPH, TIME)
    expect(columns.showAuthor).toBe(true)
    expect(trackCount(columns.template)).toBe(5)
  }
})

it('the track count matches the flags', () => {
  // Hand-editing a template without its flags would leave a track with no cell
  // (or a cell with no track), which the row renders as an empty column.
  for (const available of [2000, five, four, 300, 150, 0]) {
    const columns = commitColumns(available, GRAPH, TIME)
    expect(trackCount(columns.template), `${available}: ${columns.template}`).toBe(3 + Number(columns.showHash) + Number(columns.showAuthor))
  }
})

it('the constants match the row rule they mirror', () => {
  const overview = CSS_PARTS.find(([name]) => name === 'overview')
  expect(overview !== undefined).toBeTruthy()
  // Anchor on the standalone rule: `.gp-history__vrow>.gp-commit-row` comes first
  // and carries neither the gap nor the table's padding.
  const row = /(?:^|\n)\.gp-commit-row\{([^}]*)\}/.exec(overview![1])
  expect(row !== null, '.gp-commit-row is still declared').toBeTruthy()
  const gap = /gap:(\d+)px/.exec(row![1]!)
  const padding = /padding:0 (\d+)px/.exec(row![1]!)
  expect(gap !== null && padding !== null, 'the row still sets its gap and horizontal padding').toBeTruthy()
  expect(Number(gap![1])).toBe(COMMIT_GAP)
  expect(Number(padding![1]) * 2).toBe(COMMIT_ROW_PAD)
})
