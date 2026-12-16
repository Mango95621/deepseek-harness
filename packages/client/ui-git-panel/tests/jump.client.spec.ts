/**
 * Sub-tab stickiness: a panel left and re-entered within the window restores
 * its last sub-tab; past the window the entry expires and the default entry
 * logic takes over again.
 */
import { expect, it } from 'vitest'

import { stashSubTab, recentSubTab } from '../src/client/testkit.ts'

it('recentSubTab restores a freshly stashed sub-tab', () => {
  stashSubTab('sticky-fresh', 'changes')
  expect(recentSubTab('sticky-fresh')).toBe('changes')
})

it('recentSubTab returns null for a session that was never stashed', () => {
  expect(recentSubTab('sticky-unknown')).toBe(null)
})

it('recentSubTab keeps an entry at the window edge and drops it past the edge', () => {
  const realNow = Date.now
  try {
    const t0 = 1_000_000
    Date.now = () => t0
    stashSubTab('sticky-edge', 'files')
    Date.now = () => t0 + 60_000 // exactly one minute later → still valid
    expect(recentSubTab('sticky-edge')).toBe('files')
    Date.now = () => t0 + 60_001 // just past the minute → expired
    expect(recentSubTab('sticky-edge')).toBe(null)
    // the expired entry is dropped, so a second read is still null
    expect(recentSubTab('sticky-edge')).toBe(null)
  } finally {
    Date.now = realNow
  }
})

it('a later stash refreshes the window for the same session', () => {
  const realNow = Date.now
  try {
    const t0 = 2_000_000
    Date.now = () => t0
    stashSubTab('sticky-refresh', 'overview')
    Date.now = () => t0 + 59_000
    stashSubTab('sticky-refresh', 'changes') // re-stash resets leftAt
    Date.now = () => t0 + 118_000 // 59s after the second stash → still valid
    expect(recentSubTab('sticky-refresh')).toBe('changes')
  } finally {
    Date.now = realNow
  }
})
