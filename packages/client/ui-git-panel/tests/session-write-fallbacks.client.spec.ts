/**
 * The fallback half of the two write envelopes: what the panel reports when a
 * write fails without a usable message at all.
 *
 * The wire path (`runRemoteAction`) always describes a coded failure through the
 * caller's translator, but a rejection that is not an `Error` — a thrown string,
 * a rejected promise with a plain payload — has no message to show, and neither
 * does a `commit` reply that failed without filling its `error` field. Those
 * cases must still surface the caller's localized fallback rather than an empty
 * error line, and the `commit-push` chain must fall back to the post-commit
 * snapshot when a successful push replies without one.
 */
import { expect, it } from 'vitest'

import { runCommitPush, runRemoteAction, runSnapshotAction } from '../src/client/testkit.ts'
import type { OpEnv } from '../src/client/op-runner.ts'
import type { GitPanelRemote } from '../src/client/rpc.ts'
import type { GitAction, GitSnapshot } from '../src/types.ts'

const ACTION: GitAction = { kind: 'push' }
const COMMIT: GitAction = { kind: 'commit', message: 'feat: x' }

/** A remote whose `run` is the only reachable endpoint; the rest refuse. */
function remoteWith(run: GitPanelRemote['run']): GitPanelRemote {
  const unused = async (): Promise<never> => { throw new Error('this spec only reaches run') }
  return { snapshot: unused, run, query: unused, suggest: unused, version: unused, openFile: unused, writeFile: unused }
}

function env(): { state: { busy: boolean; error: string | null }; env: OpEnv } {
  const state: { busy: boolean; error: string | null } = { busy: false, error: null }
  return {
    state,
    env: {
      get busy() { return state.busy },
      setBusy: (busy: boolean) => { state.busy = busy },
      setError: (message: string | null) => { state.error = message },
    },
  }
}

it('runRemoteAction: a rejection that is not an Error reports the fallback line', async () => {
  const { state, env: opEnv } = env()
  const remote = remoteWith(async () => { throw 'rpc rejected' })
  await runRemoteAction(opEnv, remote, 's', ACTION, () => expect.fail('no success path'), () => 'described', '操作失败')
  expect(state.error, 'a thrown string carries no message to show').toBe('操作失败')
  expect(state.busy).toBe(false)
})

it('runSnapshotAction: a rejection that is not an Error reports the fallback line', async () => {
  const { state, env: opEnv } = env()
  await runSnapshotAction(opEnv, async () => { throw { code: 'weird' } }, ACTION, () => expect.fail('no success path'), '操作失败')
  expect(state.error, 'a rejected plain payload carries no message to show').toBe('操作失败')
  expect(state.busy).toBe(false)
})

it('runSnapshotAction: a failure without a message still reports the fallback line', async () => {
  const { state, env: opEnv } = env()
  await runSnapshotAction(opEnv, async () => ({ ok: false }), ACTION, () => expect.fail('no success path'), '操作失败')
  expect(state.error, 'an empty failure is never an empty error line').toBe('操作失败')
})

it('runSnapshotAction: an empty-string message is the caller\'s own text, not the fallback', async () => {
  const { state, env: opEnv } = env()
  await runSnapshotAction(opEnv, async () => ({ ok: false, error: '' }), ACTION, () => expect.fail('no success path'), '操作失败')
  expect(state.error, 'the field was filled in, even with nothing to say').toBe('')
})

const REMOTE = {
  name: 'origin', url: 'git@github.com:owner/repo.git',
  webUrl: 'https://github.com/owner/repo', host: 'github.com', hostKind: 'github',
} as const

/** A snapshot whose push preconditions all hold; each case varies one field. */
function snap(overrides: Partial<GitSnapshot> = {}): GitSnapshot {
  return {
    root: '/repo', checkedAt: 0, branch: 'main', head: 'abc123', unborn: false, dirty: false,
    staged: 0, modified: 0, untracked: 0, ahead: 0, behind: 0, hasUpstream: true, remote: REMOTE,
    lastCommit: null, changes: [], truncated: false, refreshIntervalMs: 0, showInputPill: true,
    defaultDiffView: 'unified', graphStyle: 'compact', fontDelta: 0, suggestEnabled: false,
    stats: {
      fileCount: 0, staged: 0, modified: 0, untracked: 0, insertions: 0, deletions: 0,
      lastChangeAt: null, headCommittedAt: null, partial: false,
    },
    ...overrides,
  }
}

it('a commit that fails without a message reports the caller fallback', async () => {
  const result = await runCommitPush(async () => ({ ok: false }), COMMIT, snap(), { amend: false }, '提交失败')
  expect(result.committed).toBe(false)
  expect(result.pushed).toBe(false)
  expect(result.error, 'the button cannot show an empty reason').toBe('提交失败')
  expect(result.phase).toBe('commit')
})

it('a push that succeeds without a snapshot falls back to the post-commit one', async () => {
  const after = snap({ ahead: 1 })
  const result = await runCommitPush(async action => (
    action.kind === 'commit' ? { ok: true, snapshot: after } : { ok: true }
  ), COMMIT, snap(), { amend: false }, 'fallback')
  expect(result.committed).toBe(true)
  expect(result.pushed).toBe(true)
  expect(result.snapshot, 'the counts on screen stay the post-commit ones').toEqual(after)
})

it('a push that fails without a message reports the caller fallback', async () => {
  const after = snap({ ahead: 1 })
  const result = await runCommitPush(async action => (
    action.kind === 'commit' ? { ok: true, snapshot: after } : { ok: false }
  ), COMMIT, snap(), { amend: false }, '推送失败')
  expect(result.committed).toBe(true)
  expect(result.pushed).toBe(false)
  expect(result.error).toBe('推送失败')
  expect(result.phase).toBe('push')
  expect(result.snapshot, 'the caller still shows the post-commit counts').toEqual(after)
})
