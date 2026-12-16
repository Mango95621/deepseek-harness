/**
 * `runCommitPush` / `pushSkipReason`: the split commit button's chain (issue
 * #152). The evidence here is about what must NOT happen:
 *
 *   - a failed commit must never be followed by a push (the naive `git commit &&
 *     git push` chain pushes whatever was already ahead);
 *   - a push must never leave the snapshot the commit returned (a repository
 *     switch drops it on purpose);
 *   - an amend of an already-pushed tip must skip with its own reason, while an
 *     amend of an unpushed tip must push normally — the post-amend snapshot
 *     alone reads as "diverged" and cannot tell them apart;
 *   - every other reason and its behind count must come from the snapshot the
 *     commit returned: the commit itself clears `unborn`, so the pre-commit
 *     state can describe a branch that no longer exists.
 */
import { expect, it } from 'vitest'

import { runCommitPush, pushSkipReason } from '../src/client/testkit.ts'
import type { CommitPushSkip } from '../src/client/commit-push.ts'
import type { ActionReply } from '../src/client/op-runner.ts'
import type { GitAction, GitRemote, GitSnapshot } from '../src/types.ts'

const COMMIT: GitAction = { kind: 'commit', message: 'feat: x' }
const REMOTE: GitRemote = { name: 'origin', url: 'git@github.com:owner/repo.git', webUrl: 'https://github.com/owner/repo', host: 'github.com', hostKind: 'github' }

/** A snapshot with every push precondition satisfied; each test varies one field. */
function snap (overrides: Partial<GitSnapshot> = {}): GitSnapshot {
  return {
    root: '/repo', branch: 'main', head: 'abc1234', unborn: false,
    dirty: false, staged: 0, modified: 0, untracked: 0, ahead: 0, behind: 0,
    hasUpstream: true, remote: REMOTE, lastCommit: null, changes: [],
    stats: {
      fileCount: 0, staged: 0, modified: 0, untracked: 0, insertions: 0, deletions: 0,
      lastChangeAt: null, headCommittedAt: null, partial: false,
    },
    truncated: false, refreshIntervalMs: 30_000, showInputPill: false, defaultDiffView: 'unified',
    graphStyle: 'compact', fontDelta: 0, suggestEnabled: false, checkedAt: 1, stateFingerprint: 'same',
    ...overrides,
  }
}

const OK = (snapshot?: GitSnapshot): ActionReply => ({ ok: true, ...(snapshot === undefined ? {} : { snapshot }) })
const record = () => {
  const calls: string[] = []
  return { calls, onAction: async (action: GitAction): Promise<ActionReply> => { calls.push(action.kind); return OK(snap({ ahead: 1 })) } }
}

it('pushSkipReason allows a branch that is level with its upstream', () => {
  expect(pushSkipReason(snap(), false), 'the commit itself makes it ahead; being level now is fine').toBe(null)
  expect(pushSkipReason(snap({ ahead: 3 }), false)).toBe(null)
})

it('pushSkipReason refuses every state the ordinary push cannot fast-forward', () => {
  expect(pushSkipReason(snap({ branch: null }), false)).toBe('detached')
  expect(pushSkipReason(snap({ unborn: true }), false)).toBe('unborn')
  expect(pushSkipReason(snap({ hasUpstream: false }), false)).toBe('no-upstream')
  expect(pushSkipReason(snap({ remote: null }), false)).toBe('no-upstream')
  expect(pushSkipReason(snap({ behind: 2 }), false)).toBe('behind')
})

it('pushSkipReason separates an amend of a pushed tip from an unpushed one', () => {
  expect(pushSkipReason(snap({ ahead: 0 }), true), 'rewriting published history needs a force push').toBe('amend')
  expect(pushSkipReason(snap({ ahead: 1 }), true), 'the amended tip was never pushed').toBe(null)
})

it('a pushable commit runs both halves, in order', async () => {
  const { calls, onAction } = record()
  const phases: Array<'commit' | 'push'> = []
  const result = await runCommitPush(onAction, COMMIT, snap(), { amend: false, onPhase: p => phases.push(p) }, 'fallback')
  expect(calls).toEqual(['commit', 'push'])
  expect(phases, 'the button names the half that is running').toEqual(['commit', 'push'])
  expect(result.committed).toBe(true)
  expect(result.pushed).toBe(true)
  expect(result.snapshot, 'the push reply wins').toEqual(snap({ ahead: 1 }))
})

it('a failed commit never reaches push', async () => {
  const calls: string[] = []
  const result = await runCommitPush(async (action) => {
    calls.push(action.kind)
    return { ok: false, error: 'nothing to commit' }
  }, COMMIT, snap(), { amend: false }, 'fallback')
  expect(calls).toEqual(['commit'])
  expect(result.committed).toBe(false)
  expect(result.pushed).toBe(false)
  expect(result.error).toBe('nothing to commit')
  expect(result.phase).toBe('commit')
})

it('a repository switch (no snapshot) stops after the commit', async () => {
  const calls: string[] = []
  const result = await runCommitPush(async (action) => { calls.push(action.kind); return OK() }, COMMIT, snap(), { amend: false }, 'fallback')
  expect(calls).toEqual(['commit'])
  expect(result.committed).toBe(true)
  expect(result.pushed).toBe(false)
  expect(result.skip).toBe('switched')
})

it('the post-commit snapshot names the reason, so a reason the commit cleared is not kept', async () => {
  // `after` is what the chain reads; `before` only answers the amend question.
  // The last row is the one that used to lie: an empty repository is `unborn`
  // before the click and `no-upstream` after the commit it just made, so
  // "the branch has no commits yet" would contradict the commit on screen.
  const cases: ReadonlyArray<readonly [string, GitSnapshot, GitSnapshot, CommitPushSkip, number]> = [
    ['behind', snap({ behind: 2 }), snap({ behind: 3 }), 'behind', 3],
    ['no upstream', snap({ hasUpstream: false }), snap({ hasUpstream: false }), 'no-upstream', 0],
    ['detached', snap({ branch: null }), snap({ branch: null }), 'detached', 0],
    ['unborn → born', snap({ unborn: true }), snap({ unborn: false, hasUpstream: false }), 'no-upstream', 0],
  ]
  for (const [label, before, after, expected, behind] of cases) {
    const calls: string[] = []
    const result = await runCommitPush(async (action) => {
      calls.push(action.kind)
      return OK(after)
    }, COMMIT, before, { amend: false }, 'fallback')
    expect(calls, `${label}: no push`).toEqual(['commit'])
    expect(result.committed, `${label}: the commit still lands`).toBe(true)
    expect(result.skip, label).toBe(expected)
    expect(result.behind, `${label}: the count matches the snapshot that named the reason`).toBe(behind)
  }
})

it('amend of a published tip skips with the amend reason, not a generic one', async () => {
  const calls: string[] = []
  const result = await runCommitPush(async (action) => {
    calls.push(action.kind)
    // After the amend the branch reads as diverged; that is not the reason.
    return OK(snap({ ahead: 1, behind: 1 }))
  }, { ...COMMIT, amend: true }, snap({ ahead: 0 }), { amend: true }, 'fallback')
  expect(calls).toEqual(['commit'])
  expect(result.skip).toBe('amend')
})

it('amend of an unpushed tip pushes normally', async () => {
  const calls: string[] = []
  const result = await runCommitPush(async (action) => {
    calls.push(action.kind)
    return OK(snap({ ahead: 1 }))
  }, { ...COMMIT, amend: true }, snap({ ahead: 2 }), { amend: true }, 'fallback')
  expect(calls).toEqual(['commit', 'push'])
  expect(result.pushed).toBe(true)
})

it('a push rejected after the commit keeps the commit and reports the push phase', async () => {
  const postCommit = snap({ ahead: 1 })
  const result = await runCommitPush(async (action) => {
    if (action.kind === 'commit') return OK(postCommit)
    return { ok: false, error: '推送被拒绝' }
  }, COMMIT, snap(), { amend: false }, 'fallback')
  expect(result.committed).toBe(true)
  expect(result.pushed).toBe(false)
  expect(result.error).toBe('推送被拒绝')
  expect(result.phase).toBe('push')
  expect(result.snapshot, 'the caller shows the post-commit counts').toEqual(postCommit)
})

it('a blocker that only appears after the commit is caught by the fresh snapshot', async () => {
  const calls: string[] = []
  const result = await runCommitPush(async (action) => {
    calls.push(action.kind)
    return OK(snap({ ahead: 1, behind: 1 }))
  }, COMMIT, snap(), { amend: false }, 'fallback')
  expect(calls, 'the pre-commit state was clean; the reply is not').toEqual(['commit'])
  expect(result.skip).toBe('behind')
  expect(result.behind, 'the number comes from the fresh snapshot').toBe(1)
})
