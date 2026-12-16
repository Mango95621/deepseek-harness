/**
 * op-runner: the busy/error envelope shared by the low-frequency write ops.
 * One guard (a second press while in flight is a no-op), one error line, one
 * busy release — for both the `remote.run` path (wire codes) and the
 * `onAction` path (already-localized messages), including the catch branch
 * that keeps a thrown write from becoming an unhandled rejection. A write with
 * no dialog to absorb the press also passes an in-flight ref: `busy` only
 * repaints one paint later, so two synchronous presses would both read false.
 */
import { expect, it } from 'vitest'

import { runRemoteAction, runSnapshotAction } from '../src/client/testkit.ts'
import type { OpEnv } from '../src/client/op-runner.ts'
import type { GitPanelRemote } from '../src/client/rpc.ts'
import type { GitAction, GitSnapshot } from '../src/types.ts'

/** A remote whose `run` is the only reachable endpoint; the rest refuse. */
function remoteWith (run: GitPanelRemote['run']): GitPanelRemote {
  const unused = async (): Promise<never> => { throw new Error('this spec only reaches run') }
  return { snapshot: unused, run, query: unused, suggest: unused, version: unused, openFile: unused, writeFile: unused }
}

/** The sample a successful write replies with; the envelope here reads `ok` alone. */
function snapshot (): GitSnapshot {
  return {
    root: '/repo', checkedAt: 0, branch: 'main', head: 'abc123', unborn: false, dirty: false,
    staged: 0, modified: 0, untracked: 0, ahead: 0, behind: 0, hasUpstream: true, remote: null,
    lastCommit: null, changes: [], truncated: false, refreshIntervalMs: 0, showInputPill: true,
    defaultDiffView: 'unified', graphStyle: 'compact', fontDelta: 0, suggestEnabled: false,
    stats: {
      fileCount: 0, staged: 0, modified: 0, untracked: 0, insertions: 0, deletions: 0,
      lastChangeAt: null, headCommittedAt: null, partial: false,
    },
  }
}

function fixture(): { state: { busy: boolean; error: string | null }; env: OpEnv } {
  const state: { busy: boolean; error: string | null } = { busy: false, error: null }
  const env: OpEnv = {
    get busy() { return state.busy },
    setBusy: (b: boolean) => { state.busy = b },
    setError: (m: string | null) => { state.error = m },
  }
  return { state, env }
}

const ACTION: GitAction = { kind: 'tag-delete', name: 'v1.0' }

it('runRemoteAction: success runs onOk and leaves the envelope idle', async () => {
  const { state, env } = fixture()
  let ok = 0
  const remote = remoteWith(async () => ({ ok: true, snapshot: snapshot() }))
  await runRemoteAction(env, remote, 's', ACTION, () => { ok += 1 }, code => code, 'fallback')
  expect(ok).toBe(1)
  expect(state.busy).toBe(false)
  expect(state.error).toBe(null)
})

it('runRemoteAction: a wire failure becomes the described error line', async () => {
  const { state, env } = fixture()
  const remote = remoteWith(async () => ({ ok: false, error: { code: 'conflict', message: 'm' } }))
  await runRemoteAction(env, remote, 's', ACTION, () => expect.fail('no success path'), (code, msg) => `${code}:${msg}`, 'fallback')
  expect(state.error).toBe('conflict:m')
  expect(state.busy, 'the busy flag releases even on failure').toBe(false)
})

it('runRemoteAction: a thrown write is caught, never an unhandled rejection', async () => {
  const { state, env } = fixture()
  const remote = remoteWith(async () => { throw new Error('rpc exploded') })
  await runRemoteAction(env, remote, 's', ACTION, () => expect.fail('no success path'), () => 'described', 'fallback')
  expect(state.error).toBe('rpc exploded')
  expect(state.busy).toBe(false)
})

it('runRemoteAction: a busy envelope short-circuits the second press', async () => {
  const { state, env } = fixture()
  state.busy = true
  let calls = 0
  const remote = remoteWith(async () => { calls += 1; return { ok: true, snapshot: snapshot() } })
  await runRemoteAction(env, remote, 's', ACTION, () => expect.fail('must not run'), () => 'd', 'fallback')
  expect(calls).toBe(0)
  expect(state.busy, 'the in-flight guard is untouched').toBe(true)
})

it('runSnapshotAction: success, localized failure and catch all settle alike', async () => {
  const okCase = fixture()
  let ok = 0
  await runSnapshotAction(okCase.env, async () => ({ ok: true }), ACTION, () => { ok += 1 }, 'fallback')
  expect(ok).toBe(1)
  expect(okCase.state.busy).toBe(false)

  const failCase = fixture()
  await runSnapshotAction(failCase.env, async () => ({ ok: false, error: '冲突' }), ACTION, () => expect.fail('no'), 'fallback')
  expect(failCase.state.error, 'onAction failures arrive already localized').toBe('冲突')
  expect(failCase.state.busy).toBe(false)

  const throwCase = fixture()
  await runSnapshotAction(throwCase.env, async () => { throw new Error('boom') }, ACTION, () => expect.fail('no'), 'fallback')
  expect(throwCase.state.error).toBe('boom')
  expect(throwCase.state.busy).toBe(false)
})

/** The render-time env for a direct write: `busy` mirrors what the last paint
 * saw, and the ref is what closes the window before the next one. */
function refFixture({ busy = false }: { busy?: boolean } = {}): {
  state: { busy: boolean; error: string | null; errorCalls: number }
  env: OpEnv
  inFlight: { current: boolean }
} {
  const state: { busy: boolean; error: string | null; errorCalls: number } = { busy, error: null, errorCalls: 0 }
  const inFlight = { current: false }
  const env: OpEnv = {
    get busy() { return state.busy },
    setBusy: (b: boolean) => { state.busy = b },
    setError: (m: string | null) => { state.error = m; state.errorCalls += 1 },
    inFlight,
  }
  return { state, env, inFlight }
}

it('a synchronous second press is dropped by the ref, before busy repaints', async () => {
  let calls = 0
  const run = async () => { calls += 1; return { ok: true } }
  const { env, inFlight } = refFixture()
  await Promise.all([
    runSnapshotAction(env, run, ACTION, () => {}, 'fallback'),
    runSnapshotAction(env, run, ACTION, () => {}, 'fallback'),
  ])
  expect(calls, 'the ref, not the stale busy flag, drops the second press').toBe(1)
  expect(inFlight.current, 'the ref is released after the write').toBe(false)
})

it('the dropped press leaves the error slot to the running write', async () => {
  const { state, env } = refFixture()
  await Promise.all([
    runSnapshotAction(env, async () => ({ ok: true }), ACTION, () => {}, 'fallback'),
    runSnapshotAction(env, async () => ({ ok: true }), ACTION, () => {}, 'fallback'),
  ])
  expect(state.errorCalls, 'only the claimed op clears its own slot').toBe(1)
})

it('the ref releases on failure so the next press retries', async () => {
  const { env, inFlight } = refFixture()
  let attempts = 0
  const run = async () => { attempts += 1; return { ok: attempts > 1, error: 'refused' } }
  await runSnapshotAction(env, run, ACTION, () => {}, 'fallback')
  await runSnapshotAction(env, run, ACTION, () => {}, 'fallback')
  expect(attempts, 'a released ref never strands the retry').toBe(2)
  expect(inFlight.current).toBe(false)
})

it('a painted busy still blocks a ref holder without claiming it', async () => {
  const { state, env, inFlight } = refFixture({ busy: true })
  await runSnapshotAction(env, async () => expect.fail('must not run'), ACTION, () => {}, 'fallback')
  expect(state.busy, 'the in-flight guard is untouched').toBe(true)
  expect(inFlight.current).toBe(false)
  expect(state.errorCalls).toBe(0)
})

it('runRemoteAction claims the same ref', async () => {
  const { env, inFlight } = refFixture()
  let runs = 0
  const remote = remoteWith(async () => { runs += 1; return { ok: true, snapshot: snapshot() } })
  await Promise.all([
    runRemoteAction(env, remote, 's', ACTION, () => {}, () => 'd', 'fallback'),
    runRemoteAction(env, remote, 's', ACTION, () => {}, () => 'd', 'fallback'),
  ])
  expect(runs, 'the tag path shares the guard, not its own copy').toBe(1)
  expect(inFlight.current).toBe(false)
})
