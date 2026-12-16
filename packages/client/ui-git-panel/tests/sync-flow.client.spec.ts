/**
 * runSyncChain: the two-step diverged sync (ADR-0036). The merge half must
 * land before the push, and a missing/second-guessed snapshot must never send
 * a push onto a checkout the user did not confirm.
 */
import { expect, it } from 'vitest'

import { runSyncChain } from '../src/client/testkit.ts'
import type { ActionReply } from '../src/client/op-runner.ts'
import type { GitAction, GitRemote, GitSnapshot } from '../src/types.ts'

const OK = (snapshot?: GitSnapshot): ActionReply => ({ ok: true, ...(snapshot === undefined ? {} : { snapshot }) })

const REMOTE: GitRemote = { name: 'origin', url: 'git@github.com:acme/repo.git', webUrl: null, host: 'github.com', hostKind: 'github' }

/** The merge's post-change checkout: strictly ahead of a configured upstream,
 * which is what lets the chain reach the push. The remaining fields are a
 * clean repository's defaults, present because the wire type declares them. */
const AHEAD: GitSnapshot = {
  root: '/repo', branch: 'main', head: 'aaa1111', unborn: false, dirty: false,
  staged: 0, modified: 0, untracked: 0, ahead: 1, behind: 0, hasUpstream: true,
  remoteCandidates: [], remote: REMOTE, lastCommit: null, changes: [],
  stats: {
    fileCount: 0, staged: 0, modified: 0, untracked: 0, insertions: 0, deletions: 0,
    lastChangeAt: null, headCommittedAt: null, partial: false,
  },
  truncated: false, refreshIntervalMs: 0, showInputPill: false, defaultDiffView: 'split',
  graphStyle: 'compact', fontDelta: 0, suggestEnabled: false, checkedAt: 1,
  capabilities: { syncMerge: true },
}

it('sync merges first, then pushes the strictly-ahead result', async () => {
  const calls: GitAction[] = []
  const reply = await runSyncChain(async (action) => {
    calls.push(action)
    if (action.kind === 'pull-merge') return OK({ ...AHEAD, ahead: 3 })
    return OK({ ...AHEAD, ahead: 0 })
  }, 'fallback')
  expect(calls.map(a => a.kind)).toEqual(['pull-merge', 'push'])
  expect(reply.ok).toBe(true)
  expect(reply.snapshot!.ahead, 'the push reply wins: it carries the published counts').toBe(0)
})

it('a merge failure never reaches push', async () => {
  const calls: GitAction[] = []
  const reply = await runSyncChain(async (action) => {
    calls.push(action)
    return { ok: false, error: 'merge failed' }
  }, 'fallback')
  expect(calls.map(a => a.kind)).toEqual(['pull-merge'])
  expect(reply.ok).toBe(false)
  expect(reply.error).toBe('merge failed')
  expect(reply.phase, 'a merge failure belongs to the dialog').toBe('merge')
})

it('a repo switch (no snapshot) stops after the merge', async () => {
  const calls: GitAction[] = []
  const reply = await runSyncChain(async (action) => {
    calls.push(action)
    return OK()
  }, 'fallback')
  expect(calls.map(a => a.kind)).toEqual(['pull-merge'])
  expect(reply.ok, 'the merge itself succeeded; there is just no checkout to push to').toBe(true)
})

it('a post-merge branch that is not strictly ahead is not pushed', async () => {
  const calls: GitAction[] = []
  await runSyncChain(async (action) => {
    calls.push(action)
    return OK({ ...AHEAD, ahead: 0, behind: 0 })
  }, 'fallback')
  expect(calls.map(a => a.kind)).toEqual(['pull-merge'])
})

it('a push failure keeps the post-merge snapshot for the caller', async () => {
  const postMerge = { ...AHEAD, ahead: 3 }
  const reply = await runSyncChain(async (action) => {
    if (action.kind === 'pull-merge') return OK(postMerge)
    return { ok: false, error: 'rejected' }
  }, 'fallback')
  expect(reply.ok).toBe(false)
  expect(reply.error).toBe('rejected')
  expect(reply.phase, 'a push failure cannot be retried from the dialog').toBe('push')
  expect(reply.snapshot, 'the bar must show the merged counts, not the pre-merge ones').toEqual(postMerge)
})

it('a partial push preserves the operation result instead of retrying the merge', async () => {
  const calls: string[] = []
  const reply = await runSyncChain(async (action) => {
    calls.push(action.kind)
    return action.kind === 'pull-merge' ? OK(AHEAD) : { ok: false, error: 'partial', errorCode: 'push-partial' }
  }, 'fallback')
  expect(calls).toEqual(['pull-merge', 'push'])
  expect(reply).toEqual({ ok: false, error: 'partial', errorCode: 'push-partial', phase: 'push', snapshot: AHEAD })
})
