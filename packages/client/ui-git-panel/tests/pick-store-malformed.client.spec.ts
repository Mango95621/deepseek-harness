/**
 * What the pick decoder does with stored values that are not records at all: a
 * tab store written by another version, a hand-edited entry, or a session key
 * mapped to a scalar. Each reads as "nothing remembered" rather than failing
 * the panel that mounted.
 */
import { expect, it } from 'vitest'

import { parsePicks, PICKS_VERSION } from '../src/client/testkit.ts'

/** Encode a store body the version under test would accept, with one bad entry. */
function store (sessions: unknown): string {
  return JSON.stringify({ v: PICKS_VERSION, sessions })
}

it('a stored body that is not an object reads as nothing remembered', () => {
  expect(parsePicks('5').size).toBe(0)
  expect(parsePicks('"a string"').size).toBe(0)
  expect(parsePicks('null').size).toBe(0)
  expect(parsePicks('true').size).toBe(0)
})

it('a session key mapped to a scalar is skipped, not repaired', () => {
  const picks = parsePicks(store({ scalar: 5, text: 'site', empty: null, arr: ['site'], good: { repo: 'site', at: 5 } }))
  expect([...picks.keys()]).toEqual(['good'])
})

it('a nested value that is not an object is skipped with its session', () => {
  const picks = parsePicks(store({
    files: { files: 7, at: 5 },
    pin: { files: { mode: 'pin', path: 'api' }, at: 5 },
  }))
  expect([...picks.keys()]).toEqual(['pin'])
})
