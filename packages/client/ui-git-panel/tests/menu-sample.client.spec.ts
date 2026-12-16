/** Which Git sample the panel's menus may resolve against. */
import { expect, it } from 'vitest'

import { menuSampleOf } from '../src/client/testkit.ts'
import type { GitSnapshot } from '../src/types.ts'

const snapshot: GitSnapshot = {
  root: '/work/repo',
  branch: 'main',
  head: 'aaaaaaa',
  unborn: false,
  dirty: false,
  staged: 0,
  modified: 0,
  untracked: 0,
  ahead: 0,
  behind: 0,
  hasUpstream: true,
  remote: null,
  lastCommit: null,
  changes: [],
  stats: {
    fileCount: 0, staged: 0, modified: 0, untracked: 0, insertions: 0, deletions: 0,
    lastChangeAt: null, headCommittedAt: null, partial: false,
  },
  truncated: false,
  refreshIntervalMs: 30000,
  showInputPill: true,
  defaultDiffView: 'unified',
  graphStyle: 'compact',
  fontDelta: 0,
  suggestEnabled: true,
  checkedAt: 0,
}

it('a ready aligned sample is kept, stale included', () => {
  expect(menuSampleOf({ state: 'ready', snapshot }, '', '')).toEqual({ snapshot, fresh: true })
  const stale = menuSampleOf({ state: 'ready', snapshot, stale: true }, '', '')
  expect(stale, 'transport loss keeps the last good sample and only flags it').toEqual({ snapshot, fresh: false })
})

it('only the selected checkout and a ready view qualify', () => {
  expect(menuSampleOf({ state: 'loading' }, '', '')).toBe(null)
  expect(menuSampleOf({ state: 'ready', snapshot }, 'linked', ''), 'the published checkout is not the selected one').toBe(null)
  expect(menuSampleOf({ state: 'ready', snapshot, stale: true }, 'linked', '')).toBe(null)
  expect(menuSampleOf({ state: 'ready', snapshot, stale: true }, 'linked', 'linked')).toEqual({ snapshot, fresh: false })
})
