/**
 * The tracking counts on the branch switch rows.
 *
 * The rows carry `ahead`/`behind` as *optional* fields: a host that does not
 * report tracking for a branch must produce a row without the key at all, so a
 * row's absent count cannot be read as zero. Both groups need that rule —
 * a local branch's own upstream and a remote-tracking ref's distance from it —
 * and the two are independent fields, so each combination is pinned here.
 */
import { expect, it } from 'vitest'

import { buildBranchOptions } from '../src/client/testkit.ts'

it('a row carries exactly the tracking counts the branch reports', () => {
  const options = buildBranchOptions({
    current: 'main',
    local: [
      { name: 'main', shortHash: 'aaaaaaa', ahead: 1, behind: 2 },
      { name: 'release', shortHash: 'bbbbbbb', ahead: 3 },
      { name: 'solo', shortHash: 'ccccccc', behind: 4 },
      { name: 'bare', shortHash: null },
    ],
    remote: [
      { name: 'origin/main', shortHash: 'aaaaaaa', ahead: 5, behind: 6 },
      { name: 'origin/release', shortHash: 'bbbbbbb', ahead: 7 },
      { name: 'origin/solo', shortHash: 'ccccccc', behind: 8 },
      { name: 'origin/bare', shortHash: null },
    ],
  })
  expect(options).toEqual([
    { key: 'local:main', group: 'local', label: 'main', name: 'main', reused: false, ahead: 1, behind: 2, shortHash: 'aaaaaaa' },
    { key: 'local:release', group: 'local', label: 'release', name: 'release', reused: false, ahead: 3, shortHash: 'bbbbbbb' },
    { key: 'local:solo', group: 'local', label: 'solo', name: 'solo', reused: false, behind: 4, shortHash: 'ccccccc' },
    { key: 'local:bare', group: 'local', label: 'bare', name: 'bare', reused: false, shortHash: null },
    { key: 'remote:origin/main', group: 'remote', label: 'origin/main', name: 'main', reused: true, ahead: 5, behind: 6, shortHash: 'aaaaaaa' },
    { key: 'remote:origin/release', group: 'remote', label: 'origin/release', name: 'release', reused: true, ahead: 7, shortHash: 'bbbbbbb' },
    { key: 'remote:origin/solo', group: 'remote', label: 'origin/solo', name: 'solo', reused: true, behind: 8, shortHash: 'ccccccc' },
    { key: 'remote:origin/bare', group: 'remote', label: 'origin/bare', name: 'bare', reused: true, shortHash: null },
  ])
})

it('a count of zero is reported, not mistaken for an absent one', () => {
  const options = buildBranchOptions({
    current: 'main',
    local: [{ name: 'main', shortHash: 'a', ahead: 0, behind: 0 }],
    remote: [{ name: 'origin/other', shortHash: 'b', ahead: 0, behind: 0 }],
  })
  expect(options.map(option => [option.ahead, option.behind])).toEqual([[0, 0], [0, 0]])
})
