/**
 * The refusals the action planner and the failure classifier owe their caller.
 *
 * `planAction` answers a subset of actions with a typed refusal instead of an
 * argv, because the command sequence that would run them needs probes the
 * planner does not have. Each case here names the action and the code the panel
 * renders; none of them may silently degrade into a plausible-looking argv.
 */
import { expect, it } from 'vitest'
import { classifyActionFailure, planAction, planRemoteBranchDelete, splitRemoteTrackingRef } from '../src/host/actions.ts'
import type { GitAction } from '../src/types.ts'

/** The planner's refusal for one action, or a failure naming the argv it made. */
function refusal (action: GitAction, unborn = false): { code: string; message?: string } {
  const plan = planAction(action, unborn)
  if (!('error' in plan)) throw new Error(`expected a refusal, got ${JSON.stringify(plan.argv)}`)
  return { code: plan.error, ...(plan.message === undefined ? {} : { message: plan.message }) }
}

it('refuses a path action that names no path', () => {
  expect(refusal({ kind: 'stage', paths: [] })).toEqual({ code: 'invalid-path', message: 'no paths given' })
  expect(refusal({ kind: 'unstage', paths: [] })).toEqual({ code: 'invalid-path', message: 'no paths given' })
})

it('refuses the actions the run endpoint resolves before planning', () => {
  // Each of these needs a probe (the status stream, the remote name, HEAD) that
  // a bare argv cannot stand in for; the executor is the only caller allowed to
  // run them, and it resolves them into a concrete action first.
  expect(refusal({ kind: 'discard-all' }).message).toBe('discard-all must be resolved to paths before planning')
  expect(refusal({ kind: 'set-upstream', remote: 'origin' }).message).toBe('set-upstream must be resolved before planning')
  expect(refusal({ kind: 'tag-push', name: 'v1', remote: 'origin', expectedRoot: '/repo' }).message)
    .toBe('tag-push must resolve its remote and tag before planning')
  expect(refusal({ kind: 'branch-delete-remote', ref: 'refs/remotes/origin/x' }).message)
    .toBe('branch-delete-remote must be resolved before planning')
})

it('refuses a mixed commit that the temporary-index runner owns', () => {
  expect(refusal({ kind: 'commit', message: 'x', paths: ['a'], indexOnly: ['a'] }))
    .toEqual({ code: 'git-error', message: 'indexOnly commits are planned by runIndexOnlyCommit' })
})

it('refuses a commit checkout of a revision that is not a bare operand', () => {
  expect(refusal({ kind: 'commit-checkout', commit: '--output=/x' })).toMatchObject({ code: 'invalid-name' })
  const plan = planAction({ kind: 'commit-checkout', commit: 'abc123' }, false)
  expect('argv' in plan && plan.argv).toEqual([['git', 'checkout', 'abc123', '--']])
})

it('leases a remote branch delete to the oid the client saw, when it sent one', () => {
  const oid = 'a'.repeat(40)
  const leased = planRemoteBranchDelete('origin', 'feature', oid)
  expect('argv' in leased && leased.argv).toEqual([
    ['git', 'push', `--force-with-lease=refs/heads/feature:${oid}`, '--delete', 'origin', 'refs/heads/feature'],
  ])
  // An unsafe oid never reaches the lease flag's value position.
  expect(planRemoteBranchDelete('origin', 'feature', '--upload-pack=evil'))
    .toEqual({ error: 'invalid-name', message: 'unsafe expected remote oid: --upload-pack=evil' })
  // Without oid the delete carries no lease at all.
  const unleased = planRemoteBranchDelete('origin', 'feature')
  expect('argv' in unleased && unleased.argv).toEqual([['git', 'push', '--delete', 'origin', 'refs/heads/feature']])
})

it('names a refusal in its own words when git printed nothing to stderr', () => {
  // The panel shows this message verbatim, so each documented refusal has to
  // read as a sentence even when the repository's own diagnostic is empty.
  const onStdout = (stdout: string): { code: string; message: string } => classifyActionFailure(stdout, '', 1)
  expect(onStdout('fatal: is already used by worktree at /other'))
    .toEqual({ code: 'branch-in-use', message: 'branch is checked out in another worktree' })
  expect(onStdout('error: cannot delete branch x used by worktree at /other'))
    .toEqual({ code: 'branch-checked-out', message: 'branch is checked out' })
  expect(onStdout('error: the branch x is not fully merged'))
    .toEqual({ code: 'branch-unmerged', message: 'branch is not fully merged' })
  expect(onStdout('fatal: a branch named x already exists'))
    .toEqual({ code: 'branch-exists', message: 'branch already exists' })
  expect(onStdout('fatal: terminal prompts disabled'))
    .toEqual({ code: 'auth-failed', message: 'authentication failed' })
  expect(onStdout('error: failed to push some refs'))
    .toEqual({ code: 'push-rejected', message: 'push rejected (remote has new commits; fetch first)' })
  expect(onStdout('fatal: Not possible to fast-forward, aborting.'))
    .toEqual({ code: 'not-ff', message: 'cannot fast-forward (branches diverged)' })
})

it('reports a refused revert of a merge commit as its own condition', () => {
  expect(classifyActionFailure('', 'error: commit abc is a merge but no -m option was given', 1))
    .toEqual({ code: 'revert-merge', message: 'error: commit abc is a merge but no -m option was given' })
  expect(classifyActionFailure('', 'fatal: mainline parent needed', 1)).toMatchObject({ code: 'revert-merge' })
  // The same refusal reported on stdout alone still gets the panel's wording.
  expect(classifyActionFailure('error: is a merge but no -m option was given', '', 1))
    .toEqual({ code: 'revert-merge', message: 'cannot revert a merge commit from the panel' })
})

it('matches a tracking ref against the longest configured remote name', () => {
  // The longer remote wins even when the shorter one is listed first…
  expect(splitRemoteTrackingRef('refs/remotes/foo/bar/topic', ['foo', 'foo/bar'])).toEqual({ remote: 'foo/bar', branch: 'topic' })
  // …and a later, shorter match leaves the longer one in place.
  expect(splitRemoteTrackingRef('refs/remotes/foo/bar/topic', ['foo/bar', 'foo'])).toEqual({ remote: 'foo/bar', branch: 'topic' })
  expect(splitRemoteTrackingRef('refs/remotes/foo/topic', ['foo/bar'])).toBeNull()
})

it('falls back to the exit code when git explained nothing at all', () => {
  expect(classifyActionFailure('', '', 128)).toEqual({ code: 'git-error', message: 'git exited 128' })
})
