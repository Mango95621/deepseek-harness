/**
 * Relative-time column: the labels a locale can print and the width policy that
 * fits them.
 *
 * The column used to be a fixed 96px track. These cases pin the two halves of
 * making it locale-aware: the samples must be the widest text each unit can
 * produce (otherwise a long-lived repo or an old commit clips), and the fit
 * must clamp so neither a short nor an extreme locale breaks the grid.
 */
import { expect, it } from 'vitest'

import {
  CSS_PARTS, DICTIONARIES, TIME_COLUMN_MAX, TIME_COLUMN_MIN, TIME_FONT_PX,
  fitTimeColumnWidth, timeColumnLabels,
} from '../src/client/testkit.ts'
import type { GitKey } from '../src/client/locales.ts'

/** The dictionaries are flat key → text; substitute `{n}` like the panel does. */
function translate (dict: Record<GitKey, string>) {
  return (key: GitKey, params?: Record<string, string | number>): string => {
    const text = dict[key]
    if (text === undefined) throw new Error(`missing dictionary key: ${key}`)
    return params === undefined ? text : text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
  }
}

it('every locale samples all four units with their widest counts', () => {
  for (const [id, dict] of Object.entries(DICTIONARIES)) {
    const labels = timeColumnLabels(translate(dict))
    expect(labels.length, `${id}: one label per unit (just now / minutes / hours / days)`).toBe(4)
    for (const label of labels) expect(label.trim() !== '' && !label.startsWith('time.'), `${id}: resolved text, not a key`).toBeTruthy()
    // The numbers are the output of `timeAgo`'s own range: 59 minutes, 23 hours
    // and four-digit days. If a unit stops being sampled, its label loses the
    // number and the column is fitted to a shorter string than it can print.
    expect(labels[1], `${id}: minutes sample uses the 2-digit maximum`).toMatch(/59/)
    expect(labels[2], `${id}: hours sample uses the 2-digit maximum`).toMatch(/23/)
    expect(labels[3], `${id}: days sample covers four digits`).toMatch(/9999/)
  }
})

it('the widest label decides the track, rounded up', () => {
  const measure = (text: string): number => text.length * 10
  expect(fitTimeColumnWidth(['abcde', 'abcdefgh'], measure), '80px label + 4px slack').toBe(84)
  expect(fitTimeColumnWidth(['abc'], measure), 'a short locale floors instead of collapsing').toBe(TIME_COLUMN_MIN)
  expect(fitTimeColumnWidth(['a'.repeat(10)], measure), 'an extreme locale caps instead of squeezing the subject').toBe(TIME_COLUMN_MAX)
  expect(fitTimeColumnWidth(['abcde'], () => 53.31), 'fractional text width is rounded up before the slack').toBe(54 + 4)
})

it('no usable measurement keeps the previous fixed width', () => {
  // No canvas, or every label empty: a zero-width grid track would draw the
  // date over the author, which is worse than the old fixed column.
  expect(fitTimeColumnWidth([], () => 10)).toBe(TIME_COLUMN_MAX)
  expect(fitTimeColumnWidth(['', ''], () => 0)).toBe(TIME_COLUMN_MAX)
  expect(fitTimeColumnWidth(['', ''], () => Number.NaN)).toBe(TIME_COLUMN_MAX)
})

it('the floor never exceeds the ceiling', () => {
  expect(TIME_COLUMN_MIN > 0).toBeTruthy()
  expect(TIME_COLUMN_MIN < TIME_COLUMN_MAX).toBeTruthy()
})

it('the measured font size matches the date cell rule', () => {
  // The canvas is told `TIME_FONT_PX px`, while the cell's size comes from CSS.
  // Changing one without the other silently mis-fits every label, and neither
  // the type system nor the browser notices.
  const overview = CSS_PARTS.find(([name]) => name === 'overview')
  expect(overview !== undefined, 'the overview module is part of the cascade').toBeTruthy()
  if (overview === undefined) throw new Error('the overview module is part of the cascade')
  const rule = /\.gp-commit-date\{[^}]*font-size:(\d+)px/.exec(overview[1])
  expect(rule !== null, '.gp-commit-date still declares its own font size').toBeTruthy()
  if (rule === null) throw new Error('.gp-commit-date still declares its own font size')
  expect(Number(rule[1])).toBe(TIME_FONT_PX)
})
