/**
 * pushIntent / canPublish / canSetUpstream: which remote write the sync
 * controls may offer.
 *
 * The panel has exactly one upload control per surface, so these predicates are
 * the single gate for both the overview status bar and the changes toolbar. A
 * branch that only exists locally must offer a publish (creating a same-named
 * remote branch cannot overwrite anything — issue #63). When the primary remote
 * already carries a same-named branch at HEAD, publishing would push nothing,
 * so the control attaches the tracking config instead. A detached HEAD, an
 * unborn repository and a repo with no remote must all stay unavailable.
 */
import { expect, it } from 'vitest'

import { canPush, canSync, canSetUpstream, canPublish, pushBlockedReason, pushIntent, tagPushRemotes, upstreamCandidates, withFollowTagsHint } from '../src/client/testkit.ts'
import type { PushBlockReason } from '../src/client/push-policy.ts'
import type { GitRemote, GitSnapshot, WorktreeStats } from '../src/client/types.ts'

const REMOTE: GitRemote = { name: 'origin', url: 'git@github.com:owner/repo.git', webUrl: 'https://github.com/owner/repo', host: 'github.com', hostKind: 'github' }

/** Untouched by these predicates; a snapshot still carries it. */
const NO_STATS: WorktreeStats = {
  fileCount: 0, staged: 0, modified: 0, untracked: 0, insertions: 0, deletions: 0,
  lastChangeAt: null, headCommittedAt: null, partial: false,
}

/** A snapshot with every precondition satisfied; each test varies one field. */
function snap (overrides: Partial<GitSnapshot> = {}): GitSnapshot {
  return {
    root: '/repo', dirty: false, staged: 0, modified: 0, untracked: 0,
    lastCommit: null, changes: [], stats: NO_STATS, truncated: false,
    refreshIntervalMs: 30_000, showInputPill: true, defaultDiffView: 'unified',
    graphStyle: 'compact', fontDelta: 0, suggestEnabled: true, checkedAt: 1,
    branch: 'feature/x', head: 'abc1234', unborn: false,
    hasUpstream: false, remoteCandidates: [],
    ahead: 0, behind: 0, remote: REMOTE,
    ...overrides,
  }
}

it('tagPushRemotes requires host support, not a branch, upstream or primary remote', () => {
  const pushRemotes = ['team/publish', 'origin']
  expect(tagPushRemotes(null)).toBe(undefined)
  expect(tagPushRemotes(snap({ pushRemotes }))).toBe(undefined)
  expect(tagPushRemotes(snap({ capabilities: {}, pushRemotes }))).toBe(undefined)
  const capable: Partial<GitSnapshot> = { capabilities: { tagPush: true } }
  expect(tagPushRemotes(snap(capable))).toBe(undefined)
  expect(tagPushRemotes(snap({ ...capable, pushRemotes: [] }))).toEqual([])
  expect(tagPushRemotes(snap({ ...capable, pushRemotes, remote: null, branch: null }))).toEqual(pushRemotes)
})

it('withFollowTagsHint explains the supported push behavior even without an explicit tag destination', () => {
  const t = (key: string): string => `translated:${key}`
  expect(withFollowTagsHint(snap(), 'Sync', t)).toBe('Sync')
  expect(withFollowTagsHint(snap({ capabilities: {} }), 'Sync', t)).toBe('Sync')
  expect(withFollowTagsHint(snap({ capabilities: { tagPush: true }, pushRemotes: [] }), 'Sync', t)).toBe('Sync\ntranslated:status.followTagsHint')
})

it('pushBlockedReason is the single fast-forward gate canPush derives from', () => {
  const upstream = { hasUpstream: true }
  const cases: Array<[GitSnapshot, PushBlockReason | null, string]> = [
    [snap({ ...upstream, ahead: 3 }), null, 'anything ahead of a tracked upstream'],
    [snap({ ...upstream, ahead: 0 }), null, 'being level is not a blocker; the control adds the ahead count the commit will supply'],
    [snap({ ...upstream, ahead: 2, behind: 1 }), 'behind', 'the upstream moved'],
    [snap({ branch: null }), 'detached', 'nothing to push'],
    [snap({ unborn: true, head: null }), 'unborn', 'no commit exists yet'],
    [snap({ ...upstream, ahead: 2, remote: null }), 'no-upstream', 'the tracking config points at no usable remote'],
    [snap(), 'no-upstream', 'a local-only branch'],
  ]
  for (const [snapshot, reason, note] of cases) {
    expect(pushBlockedReason(snapshot), note).toBe(reason)
    expect(canPush(snapshot), `canPush is "no blocker and something to send" for ${note}`).toBe(reason === null && snapshot.ahead > 0)
  }
})

it('a local-only branch with commits and a remote can be published', () => {
  expect(canPublish(snap())).toBe(true)
  expect(canSetUpstream(snap())).toBe(false)
  expect(pushIntent(snap())).toBe('publish')
})

it('a same-named remote branch at HEAD attaches the upstream instead of publishing', () => {
  const atHead = snap({ remoteCandidates: [REMOTE] })
  expect(canSetUpstream(atHead)).toBe(true)
  expect(canPublish(atHead), 'publishing would push nothing').toBe(false)
  expect(pushIntent(atHead)).toBe('set-upstream')
})

it('every candidate remote is exposed, even when the primary remote is not one', () => {
  const icode: GitRemote = { ...REMOTE, name: 'icode', host: 'icode.baidu.com', hostKind: 'other' }
  // origin is absent and icode is the only same-named branch at HEAD; the
  // chooser still offers icode rather than falling back to the primary remote.
  const onlyIcode = snap({ remoteCandidates: [icode] })
  expect(upstreamCandidates(onlyIcode).map(r => r.name)).toEqual(['icode'])
  expect(canSetUpstream(onlyIcode)).toBe(true)
  expect(canPublish(onlyIcode)).toBe(false)
  expect(pushIntent(onlyIcode)).toBe('set-upstream')

  const both = snap({ remoteCandidates: [icode, REMOTE] })
  expect(upstreamCandidates(both).map(r => r.name)).toEqual(['icode', 'origin'])
  expect(pushIntent(both)).toBe('set-upstream')
})

it('a host that predates the candidate list keeps the publish path', () => {
  // No field at all: nothing can be attached, and publishing stays available.
  const legacy = snap()
  expect(upstreamCandidates(legacy)).toEqual([])
  expect(canSetUpstream(legacy)).toBe(false)
  expect(pushIntent(legacy)).toBe('publish')
})

it('set-upstream still needs a branch, a commit and a remote', () => {
  const cases: Array<[string, Partial<GitSnapshot>]> = [
    ['detached HEAD', { branch: null }],
    ['unborn', { unborn: true, head: null }],
    ['no usable HEAD', { head: '' }],
  ]
  for (const [state, patch] of cases) {
    const snapshot = snap({ remoteCandidates: [REMOTE], ...patch })
    expect(canSetUpstream(snapshot), `${state}: no set-upstream`).toBe(false)
    expect(pushIntent(snapshot), `${state}: no intent`).toBe(null)
  }
  // Without configured remotes there is no candidate list either, so nothing
  // can be attached or published.
  expect(canSetUpstream(snap({ remote: null }))).toBe(false)
  expect(pushIntent(snap({ remote: null }))).toBe(null)
})

it('publish is offered even when the local-only branch has no commits ahead of anything', () => {
  // ahead/behind are meaningless without an upstream; only the remote write
  // matters, so any count still publishes.
  for (const counts of [{ ahead: 0, behind: 0 }, { ahead: 5, behind: 0 }, { ahead: 0, behind: 3 }]) {
    expect(pushIntent(snap(counts)), `ahead/behind ${JSON.stringify(counts)} still publishes`).toBe('publish')
  }
})

it('a detached HEAD has no branch to publish', () => {
  expect(canPublish(snap({ branch: null }))).toBe(false)
  expect(pushIntent(snap({ branch: null }))).toBe(null)
})

it('an unborn repository has nothing to publish', () => {
  // git cannot push a branch whose commit does not exist yet: `push -u origin
  // HEAD` fails with "src refspec HEAD does not match any".
  expect(canPublish(snap({ unborn: true, head: null }))).toBe(false)
  expect(pushIntent(snap({ unborn: true, head: null }))).toBe(null)
  // A snapshot without a usable HEAD is treated the same way.
  expect(canPublish(snap({ head: '' }))).toBe(false)
  expect(canPublish(snap({ head: null }))).toBe(false)
})

it('a repository with no remote has nowhere to publish to', () => {
  expect(canPublish(snap({ remote: null }))).toBe(false)
  expect(pushIntent(snap({ remote: null }))).toBe(null)
})

it('an existing upstream is never attached or published, only pushed when strictly ahead', () => {
  const upstream = { hasUpstream: true }
  expect(pushIntent(snap({ ...upstream, remoteCandidates: [REMOTE], ahead: 3, behind: 0 })), 'candidates are ignored once an upstream exists').toBe('push')
  expect(canSetUpstream(snap({ ...upstream, remoteCandidates: [REMOTE] }))).toBe(false)
  expect(canPublish(snap({ ...upstream, ahead: 3, behind: 0 })), 'a branch with an upstream is never published').toBe(false)
  // Nothing to send: neither intent applies.
  expect(pushIntent(snap({ ...upstream, ahead: 0, behind: 0 }))).toBe(null)
  // Diverged: no ordinary push/pull. A host that predates `syncMerge` keeps
  // the old no-entry state (the client must not send an action it lacks);
  // a host that declares it offers the merge-based sync instead.
  expect(pushIntent(snap({ ...upstream, ahead: 2, behind: 3 })), 'an old host keeps the safe no-entry').toBe(null)
  expect(pushIntent(snap({ ...upstream, ahead: 2, behind: 3, capabilities: { syncMerge: true } })), 'a diverged branch with host support offers the merge-based sync').toBe('sync')
  // Strictly behind: pull territory, never an upload.
  expect(pushIntent(snap({ ...upstream, ahead: 0, behind: 4 }))).toBe(null)
})

it('push, sync, set-upstream and publish can never overlap', () => {
  const cases = [
    snap(), snap({ remoteCandidates: [REMOTE] }), snap({ branch: null }), snap({ unborn: true }),
    snap({ remote: null }), snap({ hasUpstream: true, ahead: 5, behind: 0 }),
    snap({ hasUpstream: true, ahead: 0, behind: 0 }),
    snap({ hasUpstream: true, ahead: 2, behind: 3, capabilities: { syncMerge: true } }),
    snap({ hasUpstream: true, ahead: 2, behind: 0, capabilities: { syncMerge: true } }),
  ]
  for (const snapshot of cases) {
    const flags = [canPush(snapshot), canSync(snapshot), canSetUpstream(snapshot), canPublish(snapshot)]
    expect(flags.filter(Boolean).length <= 1, `more than one intent on ${JSON.stringify(snapshot)}`).toBeTruthy()
  }
})

it('sync needs host support, an upstream, a branch and both counts', () => {
  const upstream = { hasUpstream: true, ahead: 2, behind: 3 }
  expect(canSync(snap({ ...upstream, capabilities: { syncMerge: true } }))).toBe(true)
  expect(canSync(snap({ ...upstream })), 'no capability: an old host has no action').toBe(false)
  expect(canSync(snap({ ...upstream, capabilities: { syncMerge: true }, branch: null }))).toBe(false)
  expect(canSync(snap({ ...upstream, capabilities: { syncMerge: true }, hasUpstream: false }))).toBe(false)
  expect(canSync(snap({ ...upstream, capabilities: { syncMerge: true }, ahead: 0 })), 'a behind-only branch uses pull-ff').toBe(false)
  expect(canSync(snap({ ...upstream, capabilities: { syncMerge: true }, behind: 0 })), 'an ahead-only branch uses push').toBe(false)
})
