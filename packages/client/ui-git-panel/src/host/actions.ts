/**
 * GitAction → command sequence planning + failure classification.
 *
 * Pure: an action, and the text a finished git command produced, are the only
 * inputs. Running the sequence lives in `action-ops.ts`.
 */
import { isSafeBranchName, isSafePath, isSafeRemoteName, isSafeRev } from './validate.ts'
import type { GitAction, GitErrorCode } from '../types.ts'

export { isSafePath }

/** Git's own wording for a ref, revision or object it cannot resolve. */
const MISSING_REF_DIAGNOSTIC = new RegExp(
  'No such ref|not a valid reference|not a valid object name|not something we can merge'
  + '|invalid reference|is not a stash|no tag|tag .* not found|branch \'[^\']*\' not found'
  + '|remote ref does not exist|unknown revision|bad revision|Could not parse object'
  + '|ambiguous argument|did not match any file\\(s\\) known to git',
  'i',
)

/** Authentication failures. Matched against stderr only, never against ref
 * names, which are data and could coincidentally contain these phrases. */
const AUTH_DIAGNOSTIC = new RegExp(
  'Authentication failed|could not read (Username|Password)|terminal prompts disabled'
  + '|Permission denied \\(publickey\\)|Host key verification failed',
  'i',
)

/** `--ff-only` and merge refusals on branches that have diverged. */
const NOT_FAST_FORWARD_DIAGNOSTIC = new RegExp(
  'Not possible to fast-forward|cannot fast-forward|not a fast-forward'
  + '|Need to specify how to reconcile divergent branches',
  'i',
)

interface CommandPlan {
  readonly argv: readonly (readonly string[])[]
}
/** An action's planned argv sequence, or the refusal that stops it before any
 * command runs. */
export type PlanResult = CommandPlan | { readonly error: GitErrorCode; readonly message?: string }

function withPaths(prefixes: readonly (readonly string[])[], paths: readonly string[]): PlanResult {
  if (paths.length === 0) return { error: 'invalid-path', message: 'no paths given' }
  for (const path of paths) {
    if (!isSafePath(path)) return { error: 'invalid-path', message: `unsafe path: ${path}` }
  }
  return { argv: prefixes.map(prefix => [...prefix, ...paths]) }
}

/**
 * Split a remote-tracking ref into its configured remote and the branch below
 * it. The remote is matched against the configured names with the longest
 * prefix winning, because a remote name may itself contain `/`: splitting at
 * the first slash would address the wrong server (`foo/bar` vs `foo`). Null
 * when the ref names no configured remote or no safe branch below it.
 * @param ref - the full remote-tracking ref, e.g. `refs/remotes/origin/main`.
 * @param remotes - the configured remote names to match against.
 * @returns the matched remote and the branch below it, or null when the ref names neither.
 */
export function splitRemoteTrackingRef(
  ref: string, remotes: readonly string[],
): { readonly remote: string; readonly branch: string } | null {
  const prefix = 'refs/remotes/'
  if (!ref.startsWith(prefix)) return null
  const rest = ref.slice(prefix.length)
  let best: string | null = null
  for (const remote of remotes) {
    if (!isSafeRemoteName(remote) || !rest.startsWith(`${remote}/`)) continue
    if (best === null || remote.length > best.length) best = remote
  }
  if (best === null) return null
  const branch = rest.slice(best.length + 1)
  return branch !== '' && isSafeBranchName(branch) ? { remote: best, branch } : null
}

/** Plan a remote branch deletion. The destination is the full `refs/heads/…`
 * ref, so a tag sharing the branch's name can never be what `--delete` hits.
 * @param remote - the configured remote to delete from.
 * @param branch - the branch name on that remote.
 * @param expectedOid - the remote tip the client saw last; when given, the push
 *   is guarded by a lease so a remote that moved refuses the delete.
 * @returns the push argv, or a refusal naming the value that failed validation. */
export function planRemoteBranchDelete(remote: string, branch: string, expectedOid?: string): PlanResult {
  if (!isSafeRemoteName(remote)) return { error: 'invalid-name', message: `unsafe remote name: ${String(remote)}` }
  if (!isSafeBranchName(branch)) return { error: 'invalid-name', message: `unsafe branch name: ${branch}` }
  if (expectedOid !== undefined && !isSafeRev(expectedOid)) return { error: 'invalid-name', message: `unsafe expected remote oid: ${expectedOid}` }
  return {
    argv: [[
      'git', 'push',
      ...(expectedOid === undefined ? [] : [`--force-with-lease=refs/heads/${branch}:${expectedOid}`]),
      '--delete', remote, `refs/heads/${branch}`,
    ]],
  }
}

/**
 * Build the git command sequence for an action.
 * Every user-supplied name, path, and revision is validated here, so a refused
 * plan is the only way an unsafe value could reach an argv position.
 * @param action - the action the panel asked for.
 * @param unborn - whether HEAD has no commit yet, which changes the unstage commands.
 * @returns the argv sequence to run in order, or the refusal that stops the action. */
export function planAction(action: GitAction, unborn: boolean): PlanResult {
  switch (action.kind) {
    case 'stage':
      return withPaths([['git', 'add', '--']], action.paths)
    case 'stage-all':
      return { argv: [['git', 'add', '-A']] }
    case 'unstage':
      return unborn
        ? withPaths([['git', 'rm', '--cached', '-r', '--']], action.paths)
        : withPaths([['git', 'restore', '--staged', '--']], action.paths)
    case 'unstage-all':
      return unborn
        ? { argv: [['git', 'rm', '--cached', '-r', '--', '.']] }
        : { argv: [['git', 'restore', '--staged', '--', '.']] }
    case 'discard':
      return withPaths([['git', 'restore', '--']], action.paths)
    case 'discard-all':
      // Unreachable from runAction: the executor resolves `discard-all` into a
      // concrete `discard` (fresh status → paths) before planning. Kept as a
      // typed refusal so a future caller cannot plan it into a bare restore.
      return { error: 'invalid-path', message: 'discard-all must be resolved to paths before planning' }
    case 'commit': {
      // A mixed selection needs a temporary index (runIndexOnlyCommit); refusing
      // here keeps a future caller from silently staging every path instead.
      if ((action.indexOnly?.length ?? 0) > 0) {
        return { error: 'git-error', message: 'indexOnly commits are planned by runIndexOnlyCommit' }
      }
      const message = action.message.trim()
      const amend = action.amend === true
      if (message === '' && !amend) return { error: 'empty-message' }
      // amend + empty message: reuse the previous message. Without -m and with
      // no TTY (`stdin:'ignore'`) git would abort asking for a message, so pass
      // --no-edit to keep the existing one.
      const amendFlag = amend ? ['--amend'] : []
      const msgArgs = message === '' ? ['--no-edit'] : ['-m', message]
      if (action.paths === undefined || action.paths.length === 0) {
        return { argv: [['git', 'commit', ...amendFlag, ...msgArgs]] }
      }
      const staged = withPaths([['git', 'add', '--']], action.paths)
      if ('error' in staged) return staged
      const commitCmd = ['git', 'commit', ...amendFlag, ...msgArgs, '--', ...action.paths]
      return { argv: [...staged.argv, commitCmd] }
    }
    case 'branch-checkout': {
      if (!isSafeBranchName(action.name)) return { error: 'invalid-name', message: `unsafe branch name: ${action.name}` }
      // The trailing `--` disambiguates a name that is also a work-tree path:
      // `git checkout f.txt` restores that file from the index and exits 0
      // (`git checkout .` would revert the whole work tree), which the panel
      // would report as a successful switch. As a trailing separator it is not
      // `--end-of-options` — every git version accepts it; isSafeBranchName
      // still rules out a leading dash, which is the option-position surface.
      let checkout = ['git', 'checkout', action.name, '--']
      if (action.createFrom !== undefined) {
        // A remote row: create the local branch explicitly and set its upstream.
        // `-b <name> --track <ref>` is deterministic — `git checkout <remote>/<x>`
        // would detach HEAD instead, and DWIM name inference depends on config.
        if (!isSafeBranchName(action.createFrom)) return { error: 'invalid-name', message: `unsafe tracking ref: ${action.createFrom}` }
        checkout = ['git', 'checkout', '-b', action.name, '--track', action.createFrom, '--']
      }
      const msg = action.stashMessage?.trim() ?? ''
      // Stash-then-switch (the dirty-work-tree path the dialog offers): the
      // checkout alone would be refused, so the changes go to the stash first.
      // `-u` folds untracked files in as well — git also refuses a switch when
      // an untracked file is one the target branch tracks.
      return { argv: msg === '' ? [checkout] : [['git', 'stash', 'push', '-u', '-m', msg], checkout] }
    }
    case 'fetch':
      return { argv: [['git', 'fetch', '--all', '--prune']] }
    case 'pull-ff':
      // `--ff-only` can only advance HEAD to the upstream tip; it refuses (exit
      // non-zero, work tree untouched) when the branches diverged, so there is
      // no merge/rebase or conflict path to handle here.
      return { argv: [['git', 'pull', '--ff-only']] }
    case 'pull-merge':
      // Resolved in runPullMerge: the upstream ref must come from HEAD, the
      // fetch needs the configured remote, and the merge needs its own abort
      // path. A plan that reached here would be missing all three.
      return { error: 'invalid-name', message: 'pull-merge must be resolved before planning' }
    case 'push':
      // Keep Git's normal push destination and add only reachable annotated
      // tags absent from that remote, not every local tag.
      return { argv: [['git', 'push', '--porcelain', '--follow-tags']] }
    case 'publish':
      // Publish a branch with no upstream yet. The remote name comes from the
      // primary remote the client holds; revalidate it so a hostile local
      // remote name can never reach the option position. `HEAD` names the
      // current branch as the destination (no refspec to validate).
      if (!isSafeRemoteName(action.remote)) return { error: 'invalid-name', message: `unsafe remote name: ${String(action.remote)}` }
      return { argv: [['git', 'push', '--porcelain', '--follow-tags', '-u', action.remote, 'HEAD']] }
    case 'set-upstream':
      // Resolved in runAction: the branch must come from HEAD (never the wire),
      // and the probes need the repository. The remote name is still validated
      // here, so a hostile value cannot reach that later argv.
      if (!isSafeRemoteName(action.remote)) return { error: 'invalid-name', message: `unsafe remote name: ${String(action.remote)}` }
      return { error: 'invalid-name', message: 'set-upstream must be resolved before planning' }
    case 'tag-create': {
      if (!isSafeBranchName(action.name)) return { error: 'invalid-name', message: `unsafe tag name: ${action.name}` }
      if (!isSafeRev(action.commit)) return { error: 'invalid-name', message: `unsafe commit: ${action.commit}` }
      const msg = action.message?.trim() ?? ''
      // A message makes it an annotated tag (-a -m); otherwise a lightweight tag.
      const flags = msg === '' ? [] : ['-a', '-m', msg]
      return { argv: [['git', 'tag', ...flags, '--end-of-options', action.name, action.commit]] }
    }
    case 'tag-delete':
      if (!isSafeBranchName(action.name)) return { error: 'invalid-name', message: `unsafe tag name: ${action.name}` }
      return { argv: [['git', 'tag', '-d', '--end-of-options', action.name]] }
    case 'tag-push':
      return { error: 'invalid-name', message: 'tag-push must resolve its remote and tag before planning' }
    case 'branch-delete': {
      if (!isSafeBranchName(action.name)) return { error: 'invalid-name', message: `unsafe branch name: ${action.name}` }
      // `-d` is git's own safety check: it refuses a branch that is not fully
      // merged (and one still checked out anywhere). `-D` is only sent after the
      // client's second, explicit acknowledgement. Only refs/heads is touched:
      // no remote ref is ever deleted from the panel.
      return { argv: [['git', 'branch', action.force === true ? '-D' : '-d', '--end-of-options', action.name]] }
    }
    case 'branch-delete-remote':
      // Resolved in runAction against the configured remotes before planning:
      // the wire carries the full tracking ref, and guessing the remote/branch
      // boundary from a slash could name the wrong server.
      return { error: 'invalid-name', message: 'branch-delete-remote must be resolved before planning' }
    case 'branch-create': {
      if (!isSafeBranchName(action.name)) return { error: 'invalid-name', message: `unsafe branch name: ${action.name}` }
      if (!isSafeRev(action.start)) return { error: 'invalid-name', message: `unsafe start point: ${action.start}` }
      // No checkout — a pure ref write (issue #118). `--end-of-options` keeps a
      // name or start point that looks like an option out of the option
      // position; git branch accepts it (checkout/reset below do not).
      return { argv: [['git', 'branch', '--end-of-options', action.name, action.start]] }
    }
    case 'branch-merge': {
      if (!isSafeBranchName(action.name)) return { error: 'invalid-name', message: `unsafe branch name: ${action.name}` }
      // Plain merge: fast-forward when possible, a merge commit otherwise —
      // never --no-ff / --rebase / --force. A conflict leaves MERGE_HEAD, so
      // runAction aborts it (see sequenceAbortPlan) instead of parking the
      // shared worktree mid-merge.
      return { argv: [['git', 'merge', '--end-of-options', action.name]] }
    }
    case 'cherry-pick': {
      if (!isSafeRev(action.commit)) return { error: 'invalid-name', message: `unsafe commit: ${action.commit}` }
      // Single commit only (the panel never sends a range). Conflicts and an
      // empty result both leave sequencer state behind; runAction aborts them.
      return { argv: [['git', 'cherry-pick', '--end-of-options', action.commit]] }
    }
    case 'stash-push': {
      const msg = action.message?.trim() ?? ''
      // `-m` makes the stash subject the user's text; without it git auto-labels
      // ("WIP on <branch>: …"). `--` would need a pathspec, so it is omitted.
      return { argv: [msg === '' ? ['git', 'stash', 'push'] : ['git', 'stash', 'push', '-m', msg]] }
    }
    case 'stash-apply':
    case 'stash-pop':
    case 'stash-drop': {
      if (!Number.isSafeInteger(action.index) || action.index < 0) {
        return { error: 'invalid-index', message: `invalid stash index: ${action.index}` }
      }
      const verb = action.kind === 'stash-apply' ? 'apply' : action.kind === 'stash-pop' ? 'pop' : 'drop'
      // `stash@{N}` is built from a validated non-negative integer, never raw
      // user text; `--end-of-options` keeps it an operand belt-and-suspenders.
      return { argv: [['git', 'stash', verb, '--end-of-options', `stash@{${action.index}}`]] }
    }
    case 'revert': {
      if (!isSafeRev(action.commit)) return { error: 'invalid-name', message: `unsafe commit: ${action.commit}` }
      // `--no-edit` keeps git from opening an editor (there is no TTY); the
      // default reverse-commit message is used.
      return { argv: [['git', 'revert', '--no-edit', '--end-of-options', action.commit]] }
    }
    case 'reset': {
      if (!isSafeRev(action.commit)) return { error: 'invalid-name', message: `unsafe commit: ${action.commit}` }
      // The wire value is not constrained by the declared union: a client this
      // build does not know can send any mode, and git must never see one.
      const wireMode: string = action.mode
      if (wireMode !== 'soft' && wireMode !== 'mixed' && wireMode !== 'hard') {
        return { error: 'invalid-name', message: `invalid reset mode: ${wireMode}` }
      }
      // No `--end-of-options` either: older git rejects it outright ("must
      // come before non-option arguments"); isSafeRev rules out a leading dash.
      // The trailing `--` keeps a commit-ish that is also a path (a file named
      // like a branch) out of the pathspec position.
      return { argv: [['git', 'reset', `--${action.mode}`, action.commit, '--']] }
    }
    case 'commit-checkout': {
      if (!isSafeRev(action.commit)) return { error: 'invalid-name', message: `unsafe commit: ${action.commit}` }
      // Same shape as `branch-checkout`: no `--end-of-options` (older git
      // rejects it on checkout), and the trailing `--` keeps a commit-ish that
      // is also a path out of the pathspec position. With no path after it, `--`
      // still means "check out this revision": HEAD detaches at the commit and
      // the work tree follows it, so uncommitted changes it would overwrite make
      // git refuse the whole checkout.
      return { argv: [['git', 'checkout', action.commit, '--']] }
    }
    case 'flow-start':
    case 'flow-finish':
    case 'flow-integrate':
      // Unreachable from runAction: the run endpoint routes these to the flow
      // runner before planning (flow-ops.ts), which needs probes and a
      // multi-step sequence rather than one argv.
      return { error: 'git-error', message: 'flow actions are executed by the flow runner' }
  }
}

/**
 * Strip embedded URL credentials from git diagnostics. Match through
 * the last @ in the authority, including a password with an unescaped @.
 * @param text - a git diagnostic that may embed a remote URL.
 * @returns the same text with any URL credentials removed. */
export function scrubCredentials(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s]*@/gi, '$1')
}

/**
 * Classify a non-zero git exit into a wire error code + message. Order is
 * semantic and must not be reshuffled:
 *  - conflict first — a stash apply/pop conflict prints both "CONFLICT …" and
 *    "no changes added to commit", so it must win over the nothing-to-commit
 *    rule below (git keeps the stash entry on conflict → recoverable).
 *  - index.lock busy (another process holds the lock).
 *  - nothing-to-commit / no changes added (a real commit no-op).
 *  - not-found (missing ref / tag / stash, or a checkout target that resolves
 *    to neither a ref nor a path).
 *  - branch-in-use (the target branch is checked out in another worktree).
 *  - branch-checked-out / branch-unmerged (a branch delete git refused: the
 *    branch is still somebody's HEAD, or it holds unmerged commits).
 *  - branch-exists (`git branch` refused a name that is already taken).
 *  - local-changes-block (a dirty-worktree refusal; neutral wording covers both
 *    `git checkout` and `git stash apply`).
 *  - revert-merge (reverting a merge commit without a mainline parent — git
 *    refuses before touching the work tree, so it is a plain refusal).
 *  - git-error fallback (surface the repo's own stderr).
 * @param stdout - the command's standard output.
 * @param stderr - the command's standard error, whose credentials are scrubbed before it is reported.
 * @param exitCode - the non-zero exit code, reported when no rule matches and git printed nothing.
 * @returns the wire error code and the message to show the reader. */
export function classifyActionFailure(stdout: string, stderr: string, exitCode: number): { code: GitErrorCode; message: string } {
  const combined = stderr + stdout
  // Network git errors echo the remote URL verbatim, which may embed a
  // credential (`https://user:token@host/…`); strip it so a token never lands
  // in the RPC message or logs (matches remote.ts stripping it from hrefs).
  const err = scrubCredentials(stderr.trim())
  // Anchored at line start: a staged file may be named `CONFLICT-notes.md`, and
  // the "nothing added to commit" output lists it as ` M CONFLICT-notes.md`.
  if (/^(?:CONFLICT \(|CONFLICT:|Merge conflict|needs merge|error: could not restore untracked)/m.test(combined)) {
    return { code: 'conflict', message: err || 'merge conflict' }
  }
  if (/index\.lock|Unable to create.*index|another git process/i.test(combined)) {
    return { code: 'index-busy', message: err }
  }
  if (/nothing to commit|nothing added to commit|no changes added/i.test(combined)) {
    return { code: 'nothing-to-commit', message: err }
  }
  if (MISSING_REF_DIAGNOSTIC.test(combined)) {
    return { code: 'not-found', message: err || 'not found' }
  }
  // The branch exists but is checked out in another worktree of this repo:
  // git refuses the switch (detaching it there would corrupt that worktree).
  if (/is already used by worktree|already checked out at/i.test(combined)) {
    return { code: 'branch-in-use', message: err || 'branch is checked out in another worktree' }
  }
  // A branch delete git refused because the branch is still a HEAD somewhere:
  // this worktree ("used by worktree at …") or a linked one ("checked out at …",
  // older wording). Deleting it would leave that checkout without its branch.
  if (/cannot delete branch .* (?:used by .*worktree|checked out at)/i.test(combined)) {
    return { code: 'branch-checked-out', message: err || 'branch is checked out' }
  }
  // Safe delete (`-d`) refused: the branch has commits not merged into its
  // upstream (or HEAD). Nothing was deleted, so the client may ask again with an
  // explicit force acknowledgement.
  if (/is not fully merged/i.test(combined)) {
    return { code: 'branch-unmerged', message: err || 'branch is not fully merged' }
  }
  // `git branch` refused a taken name (issue #118): nothing was created, and
  // the message names the exact name so the dialog can ask for another one.
  if (/a branch named .* already exists/i.test(combined)) {
    return { code: 'branch-exists', message: err || 'branch already exists' }
  }
  // A network git command (fetch/pull/push) that failed because no usable
  // credentials were available. GIT_TERMINAL_PROMPT=0 turns an interactive
  // prompt into "terminal prompts disabled", so these fail fast rather than hang.
  // Only signals that name authentication itself: ssh prints "Could not read
  // from remote repository" for every transport failure (unknown host,
  // connection refused), so that line stays out and falls through to git-error.
  if (AUTH_DIAGNOSTIC.test(combined)) {
    return { code: 'auth-failed', message: err || 'authentication failed' }
  }
  // `git push` rejected by the remote: the remote advanced, so the push is not a
  // fast-forward. Checked before the pull `not-ff` branch because the wording
  // overlaps ("non-fast-forward").
  if (/\[rejected\]|Updates were rejected|failed to push some refs|fetch first|tip of your current branch is behind/i.test(combined)) {
    return { code: 'push-rejected', message: err || 'push rejected (remote has new commits; fetch first)' }
  }
  // `git pull --ff-only` on diverged branches: a clean refusal that leaves the
  // work tree untouched, distinct from a dirty-tree block below.
  if (NOT_FAST_FORWARD_DIAGNOSTIC.test(combined)) {
    return { code: 'not-ff', message: err || 'cannot fast-forward (branches diverged)' }
  }
  if (/would be overwritten by (checkout|merge)|local changes|overwritten by merge|Your local changes/i.test(stderr)) {
    return { code: 'local-changes-block', message: err }
  }
  // Reverting a merge commit without a mainline parent: git refuses before
  // creating REVERT_HEAD, so this is a plain refusal (no stuck state) that the
  // panel surfaces with a clear message instead of the raw hint.
  if (/is a merge but no -m|mainline parent/i.test(combined)) {
    return { code: 'revert-merge', message: err || 'cannot revert a merge commit from the panel' }
  }
  return { code: 'git-error', message: err || `git exited ${exitCode}` }
}

/**
 * True only when the on-disk merge is the one this action started: HEAD has not
 * moved since the pre-merge probe, and MERGE_HEAD is exactly the upstream tip
 * this action merged. A merge that appeared during the network fetch — from the
 * shared-worktree dsh agent or a second panel — fails the check and is left
 * untouched.
 * @param headBefore - HEAD as probed before the merge started.
 * @param upstreamTip - the upstream commit this action merged.
 * @param headNow - HEAD as it is now.
 * @param mergeHead - the MERGE_HEAD the repository reports now, or '' when there is none.
 * @returns whether the on-disk merge state is the one this action started. */
export function mergeIsOurs(
  headBefore: string, upstreamTip: string, headNow: string, mergeHead: string,
): boolean {
  return headBefore !== '' && upstreamTip !== '' && headBefore === headNow && mergeHead === upstreamTip
}

/** What the on-disk merge state is after a failed merge: none, someone else's,
 * ours and cleaned up, or ours and the cleanup itself failed. */
export type MergeCleanup = 'absent' | 'foreign' | 'aborted' | 'stuck'
