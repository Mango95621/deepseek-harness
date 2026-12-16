/**
 * Switch-target option model behind the branch rows' switch buttons:
 * remote-ref splitting, the local-branch shadowing rule, and the
 * current-branch lock.
 */
import { expect, it } from 'vitest'

import { splitRemoteRef, buildBranchOptions, isSelectable } from '../src/client/testkit.ts'

it('splitRemoteRef peels the remote off a refs/remotes short name', () => {
  expect(splitRemoteRef('origin/main')).toEqual({ remote: 'origin', branch: 'main' })
  expect(splitRemoteRef('upstream/feature/x')).toEqual({ remote: 'upstream', branch: 'feature/x' })
  expect(splitRemoteRef('HEAD'), 'no remote prefix').toBe(null)
  expect(splitRemoteRef('/main'), 'leading slash').toBe(null)
  expect(splitRemoteRef('origin/'), 'nothing after the slash').toBe(null)
})

it('buildBranchOptions lists locals then remotes, resolving each row to a local branch', () => {
  const options = buildBranchOptions({
    current: 'main',
    local: [{ name: 'main', shortHash: 'aaaaaaa' }, { name: 'release', shortHash: 'bbbbbbb', ahead: 2 }],
    remote: [
      { name: 'origin/main', shortHash: 'aaaaaaa' },
      { name: 'origin/feature', shortHash: 'ccccccc' },
      { name: 'HEAD', shortHash: 'aaaaaaa' },
    ],
  })
  expect(options.map(o => o.key), 'locals first; a remote ref without a prefix is dropped').toEqual(['local:main', 'local:release', 'remote:origin/main', 'remote:origin/feature'])
  const [main, release, remoteMain, remoteFeature] = options
  if (main === undefined || release === undefined || remoteMain === undefined || remoteFeature === undefined) throw new Error('expected four branch options')
  expect(main.name).toBe('main')
  expect(main.group).toBe('local')
  expect(release.ahead, 'local tracking counts ride along').toBe(2)
  // A remote row always resolves to the local branch `x`: reuse it when it
  // exists (switching to `origin/main` would detach HEAD instead).
  expect(remoteMain.name).toBe('main')
  expect(remoteMain.label).toBe('origin/main')
  expect(remoteMain.reused).toBe(true)
  expect(remoteMain.createFrom, 'an existing local branch is reused, never re-created').toBe(undefined)
  expect(remoteFeature.reused).toBe(false)
  expect(remoteFeature.createFrom, 'a missing local branch is created from the remote ref').toBe('origin/feature')
  expect(remoteFeature.name).toBe('feature')
})

it('isSelectable locks the branch that is already checked out', () => {
  const options = buildBranchOptions({
    current: 'main',
    local: [{ name: 'main', shortHash: 'a' }, { name: 'dev', shortHash: 'b' }],
    remote: [{ name: 'origin/main', shortHash: 'a' }],
  })
  const [main, dev, remoteMain] = options
  if (main === undefined || dev === undefined || remoteMain === undefined) throw new Error('expected three branch options')
  expect(isSelectable(main, 'main'), 'the current branch is inert').toBe(false)
  expect(isSelectable(dev, 'main')).toBe(true)
  expect(isSelectable(remoteMain, 'main'), 'a remote row resolving to the current branch is inert too').toBe(false)
  expect(isSelectable(dev, null), 'a detached HEAD locks nothing').toBe(true)
})
