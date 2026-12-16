/**
 * The commit-mode store where there is no Web Storage to write to.
 *
 * `sessionStorage` is the tab's copy of the choice, not the choice itself: a
 * blocked, quota-full or absent store (`sessionStorage` undefined at all, which
 * is what a non-browser worker sees) must degrade to an in-memory map that
 * still answers for the rest of the module load, and a stored payload that is
 * not a session table at all must read as "nothing remembered".
 */
import { expect, it } from 'vitest'

import { COMMIT_MODE_VERSION, commitModeFor, parseCommitModes, rememberCommitMode } from '../src/client/testkit.ts'

it('a lane with no Web Storage still remembers the choice for this module load', () => {
  expect(typeof sessionStorage, 'the case is only meaningful without a store').toBe('undefined')
  expect(commitModeFor('bare-session')).toBe('commit')
  rememberCommitMode('bare-session', 'commit-push')
  expect(commitModeFor('bare-session')).toBe('commit-push')
  rememberCommitMode('bare-session', 'commit')
  expect(commitModeFor('bare-session')).toBe('commit')
})

it('a stored value that is not an object is nothing remembered', () => {
  for (const raw of ['null', '5', '"commit-push"', 'true']) {
    expect(parseCommitModes(raw).size, raw).toBe(0)
  }
})

it('a payload without a session table is nothing remembered', () => {
  expect(parseCommitModes(JSON.stringify({ v: COMMIT_MODE_VERSION })).size).toBe(0)
  expect(parseCommitModes(JSON.stringify({ v: COMMIT_MODE_VERSION, sessions: null })).size).toBe(0)
  expect(parseCommitModes(JSON.stringify({ v: COMMIT_MODE_VERSION, sessions: 's' })).size).toBe(0)
  expect(parseCommitModes(JSON.stringify({ v: COMMIT_MODE_VERSION, sessions: [] })).size).toBe(0)
})

it('an empty or oversized key is not a session id', () => {
  const modes = parseCommitModes(JSON.stringify({
    v: COMMIT_MODE_VERSION,
    sessions: { '': 'commit-push', ['k'.repeat(257)]: 'commit-push', ['k'.repeat(256)]: 'commit-push', ok: 'commit-push' },
  }))
  expect([...modes.keys()]).toEqual(['k'.repeat(256), 'ok'])
})
