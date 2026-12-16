/**
 * Action-plan tests: GitAction → git command sequences, including amend and
 * per-path commit, plus path-safety guards.
 */
import { expect, it } from 'vitest'

import { planAction, planRemoteBranchDelete, splitRemoteTrackingRef, classifyActionFailure, mergeIsOurs } from '../src/host/actions.ts'
import { isSafePath, isSafeRev, isSafeBranchName, isSafeRemoteName } from '../src/host/validate.ts'
import type { GitAction, GitErrorCode, ResetMode } from '../src/types.ts'
import type { PlanResult } from '../src/host/actions.ts'

/** The command sequence a plan carries, or undefined when the plan refused the
 * action. `PlanResult` separates the two by which field exists. */
function planArgv (plan: PlanResult): readonly (readonly string[])[] | undefined {
  return 'argv' in plan ? plan.argv : undefined
}

/** The refusal code a plan carries, or undefined when the plan was accepted. */
function planError (plan: PlanResult): GitErrorCode | undefined {
  return 'error' in plan ? plan.error : undefined
}

it('isSafePath rejects absolute paths and .. traversal', () => {
  // POSIX assumptions: dsh runs on POSIX, so `C:\x` is a relative name here
  // (backslash is a normal path char) and passes; `.git/config` is in-repo and
  // low-risk. The rules that matter — absolute, empty, `..` escape — are covered.
  expect(isSafePath('src/a.ts')).toBe(true)
  expect(isSafePath('dir with spaces/файл.txt')).toBe(true)
  expect(isSafePath('')).toBe(false)
  expect(isSafePath('/etc/passwd')).toBe(false)
  expect(isSafePath('../outside')).toBe(false)
  expect(isSafePath('a/../../b')).toBe(false)
})

it('isSafeRev rejects option-injection and rev metacharacters', () => {
  expect(isSafeRev('main')).toBe(true)
  expect(isSafeRev('feature/x')).toBe(true)
  expect(isSafeRev('0a1b2c3d')).toBe(true)
  expect(isSafeRev('')).toBe(false)
  expect(isSafeRev('--output=/tmp/pwn'), 'dash-prefixed → git option').toBe(false)
  expect(isSafeRev('-f')).toBe(false)
  expect(isSafeRev('a b'), 'whitespace').toBe(false)
  expect(isSafeRev('HEAD~1')).toBe(false)
  expect(isSafeRev('a..b'), 'rev range').toBe(false)
  expect(isSafeRev('HEAD@{0}')).toBe(false)
  expect(isSafeRev('a:b')).toBe(false)
  expect(isSafeRev('a*')).toBe(false)
})

it('isSafeBranchName adds the leading-slash rule on top of isSafeRev', () => {
  expect(isSafeBranchName('main')).toBe(true)
  expect(isSafeBranchName('/abs')).toBe(false)
  expect(isSafeBranchName('-f')).toBe(false)
})

it('commit without paths is a single git commit', () => {
  const plan = planAction({ kind: 'commit', message: 'hello' }, false)
  expect(planArgv(plan)).toEqual([['git', 'commit', '-m', 'hello']])
})

it('commit --amend carries the amend flag', () => {
  const plan = planAction({ kind: 'commit', message: 'fixed', amend: true }, false)
  expect(planArgv(plan)).toEqual([['git', 'commit', '--amend', '-m', 'fixed']])
})

it('amend with an empty message reuses the previous message via --no-edit', () => {
  const plan = planAction({ kind: 'commit', message: '', amend: true }, false)
  expect(planArgv(plan)).toEqual([['git', 'commit', '--amend', '--no-edit']])
})

it('empty non-amend commit is rejected', () => {
  const plan = planAction({ kind: 'commit', message: '  ' }, false)
  expect(planError(plan)).toBe('empty-message')
})

it('per-path commit stages then commits the chosen paths', () => {
  const plan = planAction({ kind: 'commit', message: 'm', paths: ['a.txt', 'b.txt'] }, false)
  expect(planArgv(plan)).toEqual([
    ['git', 'add', '--', 'a.txt', 'b.txt'],
    ['git', 'commit', '-m', 'm', '--', 'a.txt', 'b.txt'],
  ])
})

it('unsafe path in a commit is rejected', () => {
  const plan = planAction({ kind: 'commit', message: 'm', paths: ['../evil'] }, false)
  expect(planError(plan)).toBe('invalid-path')
})

it('unstage uses rm --cached when unborn, restore otherwise', () => {
  const unborn = planAction({ kind: 'unstage', paths: ['a.txt'] }, true)
  expect(planArgv(unborn)).toEqual([['git', 'rm', '--cached', '-r', '--', 'a.txt']])
  const born = planAction({ kind: 'unstage', paths: ['a.txt'] }, false)
  expect(planArgv(born)).toEqual([['git', 'restore', '--staged', '--', 'a.txt']])
})

it('stage-all / fetch produce their fixed commands', () => {
  expect(planArgv(planAction({ kind: 'stage-all' }, false))).toEqual([['git', 'add', '-A']])
  expect(planArgv(planAction({ kind: 'fetch' }, false))).toEqual([['git', 'fetch', '--all', '--prune']])
})

it('stage / discard produce path-scoped commands', () => {
  expect(planArgv(planAction({ kind: 'stage', paths: ['a.txt'] }, false))).toEqual([['git', 'add', '--', 'a.txt']])
  expect(planArgv(planAction({ kind: 'discard', paths: ['a.txt'] }, false))).toEqual([['git', 'restore', '--', 'a.txt']])
  expect(planError(planAction({ kind: 'stage', paths: ['../evil'] }, false))).toBe('invalid-path')
})

it('unstage-all uses rm --cached . when unborn, restore --staged . otherwise', () => {
  expect(planArgv(planAction({ kind: 'unstage-all' }, true))).toEqual([['git', 'rm', '--cached', '-r', '--', '.']])
  expect(planArgv(planAction({ kind: 'unstage-all' }, false))).toEqual([['git', 'restore', '--staged', '--', '.']])
})

it('branch-checkout guards the name and ends the command with -- (no path fallback)', () => {
  // The trailing `--` is not `--end-of-options` (checkout rejects that): it stops
  // a name that is also a path from being restored from the index.
  expect(planArgv(planAction({ kind: 'branch-checkout', name: 'feature/x' }, false))).toEqual([['git', 'checkout', 'feature/x', '--']])
  expect(planError(planAction({ kind: 'branch-checkout', name: '-f' }, false))).toBe('invalid-name')
  expect(planError(planAction({ kind: 'branch-checkout', name: '/abs' }, false))).toBe('invalid-name')
  expect(planError(planAction({ kind: 'branch-checkout', name: '.' }, false)), 'git checkout . would revert the work tree').toBe('invalid-name')
  expect(planError(planAction({ kind: 'branch-checkout', name: 'v1.' }, false))).toBe('invalid-name')
  expect(planError(planAction({ kind: 'branch-checkout', name: 'x.lock' }, false))).toBe('invalid-name')
})

it('branch-checkout with createFrom creates the local branch and tracks the remote ref', () => {
  // A remote row must never run `git checkout origin/x` (that detaches HEAD);
  // `-b <name> --track` is the deterministic create-and-track form.
  expect(planArgv(planAction({ kind: 'branch-checkout', name: 'feature', createFrom: 'origin/feature' }, false))).toEqual([['git', 'checkout', '-b', 'feature', '--track', 'origin/feature', '--']])
  expect(planError(planAction({ kind: 'branch-checkout', name: 'x', createFrom: '--upload-pack=/tmp/pwn' }, false)), 'the tracking ref is validated just like the branch name').toBe('invalid-name')
  expect(planError(planAction({ kind: 'branch-checkout', name: 'x', createFrom: '-b' }, false))).toBe('invalid-name')
})

it('branch-checkout with stashMessage stashes first (untracked included) and then switches', () => {
  const plan = planAction(
    { kind: 'branch-checkout', name: 'dev', createFrom: 'origin/dev', stashMessage: '  auto stash  ' },
    false,
  )
  expect(planArgv(plan)).toEqual([
    ['git', 'stash', 'push', '-u', '-m', 'auto stash'],
    ['git', 'checkout', '-b', 'dev', '--track', 'origin/dev', '--'],
  ])
  expect(planArgv(planAction({ kind: 'branch-checkout', name: 'dev', stashMessage: '   ' }, false)), 'a blank stash message is not a stash step').toEqual([['git', 'checkout', 'dev', '--']])
})

it('tag-create builds a lightweight tag and guards name + commit', () => {
  expect(planArgv(planAction({ kind: 'tag-create', name: 'v1.0', commit: 'abc123' }, false))).toEqual([['git', 'tag', '--end-of-options', 'v1.0', 'abc123']])
  expect(planError(planAction({ kind: 'tag-create', name: '-f', commit: 'abc123' }, false))).toBe('invalid-name')
  expect(planError(planAction({ kind: 'tag-create', name: 'v1', commit: '--output=x' }, false))).toBe('invalid-name')
})

it('tag-create with a message builds an annotated tag (-a -m)', () => {
  expect(planArgv(planAction({ kind: 'tag-create', name: 'v1.0', commit: 'abc123', message: 'release' }, false))).toEqual([['git', 'tag', '-a', '-m', 'release', '--end-of-options', 'v1.0', 'abc123']])
  // A blank/whitespace message degrades to a lightweight tag (no -a).
  expect(planArgv(planAction({ kind: 'tag-create', name: 'v1.0', commit: 'abc123', message: '   ' }, false))).toEqual([['git', 'tag', '--end-of-options', 'v1.0', 'abc123']])
})

it('tag-delete guards the name and passes it after --end-of-options', () => {
  expect(planArgv(planAction({ kind: 'tag-delete', name: 'v1.0' }, false))).toEqual([['git', 'tag', '-d', '--end-of-options', 'v1.0']])
  expect(planError(planAction({ kind: 'tag-delete', name: '-d' }, false))).toBe('invalid-name')
})

it('branch-delete plans the safe -d first and the forced -D only when asked', () => {
  expect(planArgv(planAction({ kind: 'branch-delete', name: 'feature/x' }, false))).toEqual([['git', 'branch', '-d', '--end-of-options', 'feature/x']])
  expect(planArgv(planAction({ kind: 'branch-delete', name: 'feature/x', force: true }, false))).toEqual([['git', 'branch', '-D', '--end-of-options', 'feature/x']])
  // The name reaches argv only after the same guard checkout/tag deletion uses.
  expect(planError(planAction({ kind: 'branch-delete', name: '-f' }, false))).toBe('invalid-name')
  expect(planError(planAction({ kind: 'branch-delete', name: '--force' }, false))).toBe('invalid-name')
  expect(planError(planAction({ kind: 'branch-delete', name: 'a b' }, false))).toBe('invalid-name')
})

it('set-upstream validates the remote before runAction resolves the branch', () => {
  // The branch never crosses the wire; the planner only screens the one field
  // the request carries, so a hostile remote can never reach the later argv.
  expect(planError(planAction({ kind: 'set-upstream', remote: '--upload-pack=/tmp/pwn' }, false))).toBe('invalid-name')
  expect(isSafeRemoteName('origin')).toBe(true)
  expect(isSafeRemoteName('origin name'), 'whitespace cannot reach an argv element').toBe(false)
})

it('branch-delete-remote plans a server-side delete of the full heads ref', () => {
  expect(planArgv(planRemoteBranchDelete('origin', 'feature/x'))).toEqual([['git', 'push', '--delete', 'origin', 'refs/heads/feature/x']])
  // The full destination ref is what makes a same-named tag unreachable.
  expect(planError(planRemoteBranchDelete('--upload-pack=/tmp/pwn', 'x'))).toBe('invalid-name')
  expect(planError(planRemoteBranchDelete('origin', '-f'))).toBe('invalid-name')
  expect(planError(planRemoteBranchDelete('origin', ''))).toBe('invalid-name')
})

it('splitRemoteTrackingRef resolves the remote from the configured names, longest first', () => {
  expect(splitRemoteTrackingRef('refs/remotes/origin/feature/x', ['origin'])).toEqual({ remote: 'origin', branch: 'feature/x' })
  // A remote name may contain '/': the longest configured prefix wins instead of
  // splitting at the first slash (which would address remote 'foo').
  expect(splitRemoteTrackingRef('refs/remotes/foo/bar/topic/x', ['foo', 'foo/bar'])).toEqual({ remote: 'foo/bar', branch: 'topic/x' })
  expect(splitRemoteTrackingRef('refs/remotes/origin/x', ['origin', 'upstream'])).toEqual({ remote: 'origin', branch: 'x' })
  expect(splitRemoteTrackingRef('refs/remotes/origin/x', ['upstream']), 'no configured remote matches').toBe(null)
  expect(splitRemoteTrackingRef('refs/remotes/origin/x', [])).toBe(null)
  expect(splitRemoteTrackingRef('refs/heads/origin/x', ['origin']), 'not a remote-tracking ref').toBe(null)
  expect(splitRemoteTrackingRef('refs/remotes/origin/', ['origin']), 'empty branch').toBe(null)
  expect(splitRemoteTrackingRef('refs/remotes/origin/-f', ['origin']), 'unsafe branch stays out').toBe(null)
})

it('planAction refuses an unresolved remote delete instead of guessing', () => {
  const plan = planAction({ kind: 'branch-delete-remote', ref: 'refs/remotes/origin/x' }, false)
  expect(planError(plan)).toBe('invalid-name')
})

it('planAction refuses the Git Flow actions (the flow runner executes them)', () => {
  const actions: GitAction[] = [
    { kind: 'flow-start', flow: 'feature', branch: 'feature/x', base: 'develop' },
    {
      kind: 'flow-finish', flow: 'feature', branch: 'feature/x', target: 'develop',
      strategy: 'merge', message: 'finish',
    },
    { kind: 'flow-integrate', develop: 'develop' },
  ]
  for (const action of actions) {
    const plan = planAction(action, false)
    expect(planError(plan), `${action.kind} must not be planned into a bare argv`).toBe('git-error')
    expect('argv' in plan).toBe(false)
  }
})

it('stash-push builds push with/without a message', () => {
  expect(planArgv(planAction({ kind: 'stash-push' }, false))).toEqual([['git', 'stash', 'push']])
  expect(planArgv(planAction({ kind: 'stash-push', message: 'wip' }, false))).toEqual([['git', 'stash', 'push', '-m', 'wip']])
  expect(planArgv(planAction({ kind: 'stash-push', message: '  ' }, false))).toEqual([['git', 'stash', 'push']])
})

it('stash apply/pop/drop reference stash@{N} from a validated integer index', () => {
  expect(planArgv(planAction({ kind: 'stash-apply', index: 0, sha: 'x' }, false))).toEqual([['git', 'stash', 'apply', '--end-of-options', 'stash@{0}']])
  expect(planArgv(planAction({ kind: 'stash-pop', index: 2, sha: 'x' }, false))).toEqual([['git', 'stash', 'pop', '--end-of-options', 'stash@{2}']])
  expect(planArgv(planAction({ kind: 'stash-drop', index: 1, sha: 'x' }, false))).toEqual([['git', 'stash', 'drop', '--end-of-options', 'stash@{1}']])
  expect(planError(planAction({ kind: 'stash-drop', index: -1, sha: 'x' }, false))).toBe('invalid-index')
  expect(planError(planAction({ kind: 'stash-apply', index: 1.5, sha: 'x' }, false))).toBe('invalid-index')
})

it('revert builds a no-edit reverse commit and guards the commit', () => {
  expect(planArgv(planAction({ kind: 'revert', commit: 'abc123' }, false))).toEqual([['git', 'revert', '--no-edit', '--end-of-options', 'abc123']])
  expect(planError(planAction({ kind: 'revert', commit: '--output=x' }, false))).toBe('invalid-name')
})

it('reset builds --soft/--mixed/--hard, guards the commit, and rejects a bad mode', () => {
  expect(planArgv(planAction({ kind: 'reset', commit: 'abc123', mode: 'soft' }, false))).toEqual([['git', 'reset', '--soft', 'abc123', '--']])
  expect(planArgv(planAction({ kind: 'reset', commit: 'abc123', mode: 'mixed' }, false))).toEqual([['git', 'reset', '--mixed', 'abc123', '--']])
  expect(planArgv(planAction({ kind: 'reset', commit: 'abc123', mode: 'hard' }, false))).toEqual([['git', 'reset', '--hard', 'abc123', '--']])
  expect(planError(planAction({ kind: 'reset', commit: '-f', mode: 'hard' }, false))).toBe('invalid-name')
  // A mode outside the union can still arrive from the wire; the planner refuses it.
  expect(planError(planAction({ kind: 'reset', commit: 'abc123', mode: 'bogus' as ResetMode }, false))).toBe('invalid-name')
})

it('classifyActionFailure orders conflict before nothing-to-commit, and maps codes', () => {
  // A stash pop conflict prints BOTH "CONFLICT" and "no changes added to commit";
  // conflict must win (git keeps the stash → recoverable).
  const popConflict = classifyActionFailure('Auto-merging a\nCONFLICT (content): Merge conflict in a\nno changes added to commit', '', 1)
  expect(popConflict.code).toBe('conflict')
  expect(classifyActionFailure('', 'fatal: Unable to create .git/index.lock: File exists', 128).code).toBe('index-busy')
  // A commit with nothing staged prints its refusal on stdout (exit 1) and
  // leaves stderr empty; with untracked files present the wording differs.
  const nothing = classifyActionFailure('nothing to commit, working tree clean', '', 1)
  expect(nothing.code).toBe('nothing-to-commit')
  expect(nothing.message).toBe('')
  expect(classifyActionFailure('', 'nothing added to commit but untracked files present', 1).code).toBe('nothing-to-commit')
  expect(classifyActionFailure('', "error: tag 'nope' not found.", 1).code).toBe('not-found')
  expect(classifyActionFailure('', "error: branch 'nope' not found", 1).code).toBe('not-found')
  expect(classifyActionFailure('', 'is not a valid reference', 1).code).toBe('not-found')
  // Branch delete: an unmerged branch is a refusal the dialog turns into its
  // forced step, while a branch that is still a HEAD anywhere is a hard stop
  // (the older and newer git wordings are both classified).
  expect(classifyActionFailure('', "error: the branch 'dev' is not fully merged", 1).code).toBe('branch-unmerged')
  // Remote delete: a ref the remote no longer has is a not-found (it wins over
  // the generic "failed to push" line), while a server-side refusal stays a
  // push rejection.
  expect(classifyActionFailure('', "error: unable to delete 'refs/heads/x': remote ref does not exist\nerror: failed to push some refs", 1).code).toBe('not-found')
  expect(classifyActionFailure('', ' ! [remote rejected] x (deletion prohibited)\nerror: failed to push some refs', 1).code).toBe('push-rejected')
  expect(classifyActionFailure('', "error: cannot delete branch 'dev' used by worktree at '/tmp/wt'", 1).code).toBe('branch-checked-out')
  expect(classifyActionFailure('', "error: Cannot delete branch 'dev' checked out at '/tmp/wt'", 1).code).toBe('branch-checked-out')
  expect(classifyActionFailure('', 'error: Your local changes to the following files would be overwritten by merge', 1).code).toBe('local-changes-block')
  // A switch refused because the target branch is checked out in another worktree.
  expect(classifyActionFailure('', "fatal: 'dev' is already used by worktree at '/tmp/wt'", 128).code).toBe('branch-in-use')
  expect(classifyActionFailure('', "fatal: 'dev' is already checked out at '/tmp/wt'", 128).code).toBe('branch-in-use')
  // A checkout target that is neither a ref nor a path. The sibling message git
  // prints for `git add <missing path>` ("did not match any files") must NOT be
  // swallowed by this rule — only the "known to git" form is a ref miss.
  expect(classifyActionFailure('', "error: pathspec 'nope' did not match any file(s) known to git", 1).code).toBe('not-found')
  expect(classifyActionFailure('', "fatal: pathspec 'a.txt' did not match any files", 128).code).toBe('git-error')
  expect(classifyActionFailure('', 'error: Your local changes would be overwritten by checkout', 1).code).toBe('local-changes-block')
  expect(classifyActionFailure('', 'error: The following untracked working tree files would be overwritten by checkout:\n\tdev.txt', 1).code).toBe('local-changes-block')
  expect(classifyActionFailure('', 'something else entirely', 1).code).toBe('git-error')
})

it('branch-create plans a plain branch write at the validated start point (#118)', () => {
  expect(planArgv(planAction({ kind: 'branch-create', name: 'feature/x', start: 'refs/heads/main' }, false))).toEqual([['git', 'branch', '--end-of-options', 'feature/x', 'refs/heads/main']])
  // The start point may be a full hash (commit row) or a remote-tracking ref —
  // an address no bare short name could shadow reaches argv only after the guard.
  expect(planArgv(planAction({ kind: 'branch-create', name: 'x', start: 'a'.repeat(40) }, false))).toEqual([['git', 'branch', '--end-of-options', 'x', 'a'.repeat(40)]])
  expect(planError(planAction({ kind: 'branch-create', name: '-f', start: 'refs/heads/main' }, false))).toBe('invalid-name')
  expect(planError(planAction({ kind: 'branch-create', name: 'x', start: '--force' }, false))).toBe('invalid-name')
  expect(planError(planAction({ kind: 'branch-create', name: 'x', start: 'a b' }, false))).toBe('invalid-name')
})

it('pull-merge is resolved before planning, never planned as a bare command (ADR-0036)', () => {
  // The upstream ref must come from HEAD, the fetch needs the configured
  // remote, and the merge needs its own abort path; a plan that reached the
  // generic runner would be missing all three.
  expect(planError(planAction({ kind: 'pull-merge' }, false))).toBe('invalid-name')
})

it('mergeIsOurs only accepts the merge this action started (ADR-0036)', () => {
  const before = 'a'.repeat(40)
  const tip = 'b'.repeat(40)
  expect(mergeIsOurs(before, tip, before, tip), 'HEAD unchanged and MERGE_HEAD is our upstream tip').toBe(true)
  expect(mergeIsOurs(before, tip, 'c'.repeat(40), tip), 'HEAD moved: the merge belongs to another actor').toBe(false)
  expect(mergeIsOurs(before, tip, before, 'c'.repeat(40)), 'MERGE_HEAD is another commit').toBe(false)
  expect(mergeIsOurs('', tip, '', tip), 'no pre-merge HEAD establishes nothing').toBe(false)
  expect(mergeIsOurs(before, '', before, ''), 'no resolved upstream tip establishes nothing').toBe(false)
})

it('branch-merge and cherry-pick pass a validated ref after --end-of-options (#118)', () => {
  expect(planArgv(planAction({ kind: 'branch-merge', name: 'refs/heads/feature/x' }, false))).toEqual([['git', 'merge', '--end-of-options', 'refs/heads/feature/x']])
  expect(planError(planAction({ kind: 'branch-merge', name: '-X ours' }, false))).toBe('invalid-name')
  expect(planError(planAction({ kind: 'branch-merge', name: 'a b' }, false))).toBe('invalid-name')
  expect(planArgv(planAction({ kind: 'cherry-pick', commit: 'abc123' }, false))).toEqual([['git', 'cherry-pick', '--end-of-options', 'abc123']])
  expect(planError(planAction({ kind: 'cherry-pick', commit: '--output=x' }, false))).toBe('invalid-name')
})

it('classifyActionFailure maps the branch-create and pick outcomes (#118)', () => {
  // A taken name: nothing was created, and the dialog asks for another one.
  expect(classifyActionFailure('', "fatal: a branch named 'main' already exists", 128).code).toBe('branch-exists')
  // An unknown start point for `git branch`.
  expect(classifyActionFailure('', "fatal: not a valid object name: 'nosuchref'", 128).code).toBe('not-found')
  // An empty cherry-pick prints git's "nothing to commit" over a clean tree;
  // the sequencer state it leaves behind is cleaned up by runAction, not here.
  expect(classifyActionFailure('The previous cherry-pick is now empty, possibly due to conflict resolution.\nnothing to commit, working tree clean', '', 1).code).toBe('nothing-to-commit')
  // A merge/cherry-pick conflict classifies as the conflict the abort path keys on.
  expect(classifyActionFailure('Auto-merging f\nCONFLICT (content): Merge conflict in f', '', 1).code).toBe('conflict')
})

it('a merge target that resolves nowhere is a not-found, not a raw git error (#118)', () => {
  // `git merge` prints this one to stdout (exit 1), unlike most ref misses.
  expect(classifyActionFailure('merge: refs/heads/nope - not something we can merge', '', 1).code).toBe('not-found')
})
