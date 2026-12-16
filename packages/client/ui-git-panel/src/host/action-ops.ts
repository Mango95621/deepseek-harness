/**
 * Execute a planned GitAction sequence over the host subprocess service.
 */
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, sep } from 'node:path'
import type { SnapshotDeps, GitPanelConfig } from './core.ts'
import { mapWorkspaceFailure, resolveWorkspace, runCommand, snapshotForSession } from './core.ts'
import { parseStatus } from './parser.ts'
import { classifyPushFailure, PUSH_OUTPUT_MAX_BYTES } from './push-result.ts'
import { classifyActionFailure, mergeIsOurs, planAction, planRemoteBranchDelete, splitRemoteTrackingRef, scrubCredentials, type MergeCleanup, type PlanResult } from './actions.ts'
import { isSafeBranchName, isSafePath, isSafeRemoteName, isSafeRev } from './validate.ts'
import type { GitAction, GitActionRequest, GitActionResult, GitErrorCode } from '../types.ts'

/** True when a command outcome failed specifically on the git index lock. */
function isIndexBusy(outcome: Awaited<ReturnType<typeof runCommand>>): boolean {
  if (!('run' in outcome) || outcome.run.exitCode === 0) return false
  return /index\.lock|Unable to create.*index|another git process/i.test(outcome.run.stderr + outcome.run.stdout)
}

/**
 * The wire error for a probe that never ran (spawn failure) or never finished
 * (timeout / cancellation); null when it produced a result. A probe that broke
 * says nothing about the repository state it was meant to observe, so folding
 * it into the action's own verdict would report a condition that was never
 * established — e.g. a timed-out `symbolic-ref` is not a detached HEAD.
 */
function probeFailure(outcome: Awaited<ReturnType<typeof runCommand>>): Extract<GitActionResult, { ok: false }> | null {
  if ('failure' in outcome) {
    return { ok: false, error: { code: 'git-unavailable', message: outcome.failure instanceof Error ? outcome.failure.message : String(outcome.failure) } }
  }
  if (outcome.run.cancelled) return { ok: false, error: { code: 'cancelled' } }
  if (outcome.run.timedOut) return { ok: false, error: { code: 'timeout' } }
  return null
}

const PUSH_ENV = { env: { LC_ALL: 'C' } }
const PUSH_READ = { collectMaxBytes: PUSH_OUTPUT_MAX_BYTES, spill: false } as const
// Only `git config` treats GIT_CONFIG as --file. The subprocess env tombstone
// keeps these probes on the same effective config stack as `remote` and `push`.
// https://git-scm.com/docs/git-config#Documentation/git-config.txt-GITCONFIG
const PUSH_CONFIG_ENV = { env: { GIT_CONFIG: undefined } }

/** `git stash push` reports having nothing to stash on stderr (LC_ALL=C) and
 * exits 0: a silent no-op that would look like a successful stash. The host
 * surfaces it as a failure, quoting Git's own sentence when stdout carried
 * nothing to show. */
const STASH_NOTHING_REPORT = 'No local changes to save'
const STASH_NOTHING_REPORT_PATTERN = new RegExp(STASH_NOTHING_REPORT, 'i')

async function planTagPush(
  deps: SnapshotDeps, root: string, action: Extract<GitAction, { kind: 'tag-push' }>,
): Promise<PlanResult> {
  // The captured root can veto the authorized checkout, never select it.
  if (action.expectedRoot !== root) return { error: 'invalid-repo' }
  if (typeof action.name !== 'string' || !isSafeBranchName(action.name) || !isSafeRemoteName(action.remote)) {
    return { error: 'invalid-name', message: 'invalid tag or remote name' }
  }
  const ref = `refs/tags/${action.name}`
  const tag = await runCommand(deps.run, ['git', 'show-ref', '--verify', '--hash', '--', ref], root, 'tag-push-ref', deps.signal)
  const tagFailure = probeFailure(tag)
  if (tagFailure !== null) {
    const { code, message } = tagFailure.error
    return { error: code, ...(message === undefined ? {} : { message }) }
  }
  const oid = 'run' in tag && tag.run.exitCode === 0 && !tag.run.stdoutLossy ? tag.run.stdout.trim() : ''
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid)) return { error: 'not-found', message: 'the local tag no longer exists' }
  // Git 2.55+ can interpret a named destination as a group before looking up
  // the remote of the same name. Refuse that ambiguity rather than fan out.
  const remoteNamePattern = action.remote.replace(/\./g, '\\.')
  const groupKey = `^remotes\\.${remoteNamePattern}$`
  const group = await runCommand(deps.run, ['git', 'config', '--null', '--name-only', '--get-regexp', groupKey], root, 'tag-push-group', deps.signal, PUSH_CONFIG_ENV, PUSH_READ)
  const groupFailure = probeFailure(group)
  if (groupFailure !== null) {
    const { code, message } = groupFailure.error
    return { error: code, ...(message === undefined ? {} : { message }) }
  }
  if (!('run' in group) || group.run.stdoutLossy || (group.run.exitCode !== 0 && group.run.exitCode !== 1)
    || (group.run.exitCode === 1 && group.run.stdout !== '')) {
    return { error: 'git-error', message: 'could not verify that the destination is not a remote group' }
  }
  if (group.run.exitCode === 0) return { error: 'git-error', message: 'the selected remote name is also configured as a remote group' }
  // Non-verbose output contains names only, not free-form push URLs.
  // https://git-scm.com/docs/git-remote#_commands
  const remote = await runCommand(deps.run, ['git', 'remote'], root, 'tag-push-remote', deps.signal, undefined, PUSH_READ)
  const remoteFailure = probeFailure(remote)
  if (remoteFailure !== null) return { error: remoteFailure.error.code, message: scrubCredentials(remoteFailure.error.message ?? '') }
  if (!('run' in remote) || remote.run.exitCode !== 0 || remote.run.stdoutLossy
    || (remote.run.stdout !== '' && !remote.run.stdout.endsWith('\n'))) {
    return { error: 'git-error', message: 'could not verify the configured push destinations' }
  }
  if (!remote.run.stdout.split('\n').includes(action.remote)) {
    return { error: 'not-found', message: 'the selected push remote is no longer configured' }
  }
  // A name can exist with only refspecs and no address. `remote get-url`
  // can synthesize one from the name and also rejects global-only remotes;
  // check effective url/pushurl entries without ever using the values as argv.
  const key = `^remote\\.${remoteNamePattern}\\.(url|pushurl)$`
  const address = await runCommand(deps.run, ['git', 'config', '--null', '--get-regexp', key], root, 'tag-push-address', deps.signal, PUSH_CONFIG_ENV, PUSH_READ)
  const addressFailure = probeFailure(address)
  if (addressFailure !== null) return { error: addressFailure.error.code, message: scrubCredentials(addressFailure.error.message ?? '') }
  if (!('run' in address) || address.run.stdoutLossy) {
    return { error: 'git-error', message: 'could not verify the configured push address' }
  }
  const { stdout, exitCode } = address.run
  if (exitCode === 1 && stdout === '') return { error: 'not-found', message: 'the selected remote has no push address' }
  if (exitCode !== 0 || !stdout.endsWith('\0')) return { error: 'git-error', message: 'could not verify the configured push address' }
  let url = false
  let pushUrl = false
  for (const row of stdout.slice(0, -1).split('\0')) {
    const boundary = row.indexOf('\n')
    const name = row.slice(0, boundary)
    if (boundary < 0) return { error: 'git-error', message: 'could not verify the configured push address' }
    // An empty value clears earlier URLs of the same kind in Git's config stack.
    if (name === `remote.${action.remote}.url`) url = boundary + 1 < row.length
    else if (name === `remote.${action.remote}.pushurl`) pushUrl = boundary + 1 < row.length
    else return { error: 'git-error', message: 'could not verify the configured push address' }
  }
  if (!url && !pushUrl) return { error: 'not-found', message: 'the selected remote has no push address' }
  // Pin the exact tag object (do not peel it, or DWIM a missing tag into a
  // branch). Suppress mirroring, followed tags and submodule pushes only here.
  return { argv: [['git', '-c', `remote.${action.remote}.mirror=false`, 'push', '--porcelain', '--no-follow-tags', '--recurse-submodules=no', '--', action.remote, `${oid}^{object}:${ref}`]] }
}

async function runTagPush(deps: SnapshotDeps, root: string, action: Extract<GitAction, { kind: 'tag-push' }>): Promise<GitActionResult> {
  const plan = await planTagPush(deps, root, action)
  if ('error' in plan) return { ok: false, error: { code: plan.error, ...(plan.message ? { message: plan.message } : {}) } }
  const [argv = []] = plan.argv
  const outcome = await runCommand(deps.run, argv, root, 'tag-push', deps.signal, PUSH_ENV, PUSH_READ)
  const broke = probeFailure(outcome)
  if (broke !== null) {
    if (broke.error.message === undefined) return broke
    return { ok: false, error: { code: broke.error.code, message: scrubCredentials(broke.error.message) } }
  }
  /* v8 ignore next -- probeFailure answered null, so the outcome is runCommand's
     `{ run }` member; the test only narrows the type. */
  if (!('run' in outcome)) return { ok: false, error: { code: 'git-unavailable' } }
  if (outcome.run.exitCode !== 0) return { ok: false, error: classifyPushFailure(outcome.run, `refs/tags/${action.name}`) }
  // Git already reported success. A fresh snapshot is neither required to
  // establish that result nor allowed to turn it into a retryable failure.
  return { ok: true, kind: 'tag-pushed' }
}

/**
 * Commit a selection that mixes both sides of the changes list. The
 * `indexOnly` paths are committed from the index exactly as staged — re-staging
 * them would fold unstaged hunks into the commit and undo a partial
 * `git add -p`; the remaining paths are staged from the work tree first, as a
 * whole-file pick means. The commit is assembled in a temporary index seeded
 * from HEAD, so paths staged outside the selection stay staged and never enter
 * this commit.
 */
async function runIndexOnlyCommit(
  deps: SnapshotDeps,
  root: string,
  action: Extract<GitAction, { kind: 'commit' }>,
  unborn: boolean,
  signal: AbortSignal | undefined,
): Promise<{ ok: true; output: string } | { ok: false; error: Extract<GitActionResult, { ok: false }>['error'] }> {
  /* v8 ignore next -- runAction calls this only when indexOnly.length > 0, so the
     fallback never runs; typing the parameter non-optional would need a cast. */
  const indexOnly = [...new Set(action.indexOnly ?? [])]
  const paths = action.paths ?? []
  for (const path of [...paths, ...indexOnly]) {
    if (!isSafePath(path)) return { ok: false, error: { code: 'invalid-path', message: `unsafe path: ${path}` } }
  }
  /* v8 ignore if -- the only caller gates on indexOnly.length > 0, so an empty
     selection never reaches this guard. */
  if (indexOnly.length === 0) return { ok: false, error: { code: 'invalid-path', message: 'indexOnly needs at least one path' } }
  const indexOnlySet = new Set(indexOnly)
  const worktreePaths = paths.filter(path => !indexOnlySet.has(path))
  const indexFile = join(tmpdir(), `dsh-git-panel-${randomUUID()}.index`)
  const env = { GIT_INDEX_FILE: indexFile }

  /** Run one step of the commit and turn a broken run into a wire error. */
  const step = async (
    argv: readonly string[],
    extra?: { readonly data?: string; readonly env?: boolean },
  ): Promise<{ stdout: string } | { error: Extract<GitActionResult, { ok: false }>['error'] }> => {
    // A nullish `extra` makes the first test true, so the payload expression is
    // only reached with `extra` present; `extra`'s own fields stay optional.
    /* v8 ignore next -- every step that passes a payload passes env: true, so the
       empty arm never runs; spreading the index environment unconditionally
       would put a data-only step on the real index instead of the temp one. */
    const indexEnv = extra?.env === true ? { env } : {}
    const payload = extra?.data === undefined && extra?.env !== true
      ? undefined
      : { ...(extra.data === undefined ? {} : { data: extra.data }), ...indexEnv }
    const outcome = await runCommand(
      deps.run, argv, root, 'commit-index', signal, payload,
    )
    if ('failure' in outcome) {
      return { error: { code: 'git-unavailable', message: outcome.failure instanceof Error ? outcome.failure.message : String(outcome.failure) } }
    }
    if (outcome.run.cancelled) return { error: { code: 'cancelled' } }
    if (outcome.run.timedOut) return { error: { code: 'timeout' } }
    if (outcome.run.exitCode !== 0) {
      const failure = classifyActionFailure(outcome.run.stdout, outcome.run.stderr, outcome.run.exitCode ?? -1)
      return { error: { code: failure.code, message: failure.message } }
    }
    return { stdout: outcome.run.stdout }
  }

  try {
    const base = await step(['git', 'read-tree', unborn ? '--empty' : 'HEAD'], { env: true })
    if ('error' in base) return { ok: false, error: base.error }

    // Whole-file side: stage from the work tree into the real index (the
    // long-standing behaviour), then mirror those entries into the temp one.
    if (worktreePaths.length > 0) {
      const added = await step(['git', 'add', '--', ...worktreePaths])
      if ('error' in added) return { ok: false, error: added.error }
    }
    const copy = [...worktreePaths, ...indexOnly]
    const listed = await step(['git', 'ls-files', '-s', '-z', '--', ...copy])
    if ('error' in listed) return { ok: false, error: listed.error }
    const lines = listed.stdout.split('\0').filter(record => record !== '')
    if (lines.length > 0) {
      const applied = await step(['git', 'update-index', '-z', '--index-info'], { data: listed.stdout, env: true })
      if ('error' in applied) return { ok: false, error: applied.error }
    }
    const present = new Set(lines.map(record => record.slice(record.indexOf('\t') + 1)))
    // A selected path with no entry is a staged deletion — for a worktree-side
    // pick too: `git add` recorded the deletion, so `ls-files` no longer lists
    // it. The temp index was seeded from HEAD, so every such entry has to be
    // dropped explicitly or the commit would keep the deleted file.
    const missing = [...new Set([...worktreePaths, ...indexOnly])].filter(path => !present.has(path))
    if (missing.length > 0) {
      const removed = await step(['git', 'update-index', '--force-remove', '--', ...missing], { env: true })
      if ('error' in removed) return { ok: false, error: removed.error }
    }
    // A staged rename carries its deletion on the old path, which the path list
    // may not mention (the list is keyed by the new path): drop it too, or the
    // commit would keep both sides.
    const renamed = await step(['git', 'diff', '--cached', '--name-status', '-z', '-M', '--', ...indexOnly])
    if ('error' in renamed) return { ok: false, error: renamed.error }
    const fields = renamed.stdout.split('\0').filter(field => field !== '')
    const oldPaths: string[] = []
    for (let i = 0; i < fields.length; i += 1) {
      const [status = ''] = fields.slice(i, i + 1)
      if (!status.startsWith('R')) continue
      const from = fields[i + 1]
      i += 2
      if (from !== undefined && !indexOnlySet.has(from)) oldPaths.push(from)
    }
    if (oldPaths.length > 0) {
      const dropped = await step(['git', 'update-index', '--force-remove', '--', ...oldPaths], { env: true })
      if ('error' in dropped) return { ok: false, error: dropped.error }
    }

    const message = action.message.trim()
    const amendFlag = action.amend === true ? ['--amend'] : []
    // amend + empty message: reuse the previous message (no TTY for an editor).
    const msgArgs = message === '' ? ['--no-edit'] : ['-m', message]
    const committed = await step(['git', 'commit', ...amendFlag, ...msgArgs], { env: true })
    if ('error' in committed) return { ok: false, error: committed.error }
    return { ok: true, output: committed.stdout.trim() }
  } finally {
    await deps.fs.remove(indexFile).catch(() => undefined)
  }
}

/**
 * The abort plan for a write that parks a sequencer / merge state behind when
 * it fails: revert, merge and cherry-pick. The panel offers no conflict
 * resolution — and the state would also block the shared-worktree dsh AI's own
 * commits — so a conflict is aborted immediately: `--abort` restores the pre-op
 * state (unrelated dirty changes are preserved). Returns the argv, the probe
 * label and the codes for "aborted cleanly" / "still stuck"; null for any other
 * action or failure, where nothing was left behind.
 *
 * A cherry-pick whose patch is empty also parks state (CHERRY_PICK_HEAD over a
 * clean tree); it reports its own code once the abort cleared it.
 */
function sequenceAbortPlan(
  action: GitAction,
  failure: GitErrorCode,
): { readonly argv: readonly string[]; readonly probe: string; readonly code: GitErrorCode; readonly stuck: GitErrorCode } | null {
  const plan = (argv: readonly string[], probe: string, code: GitErrorCode, stuck: GitErrorCode) => ({ argv, probe, code, stuck })
  if (action.kind === 'revert' && failure === 'conflict') return plan(['git', 'revert', '--abort'], 'revert-abort', 'revert-conflict', 'revert-stuck')
  if (action.kind === 'branch-merge' && failure === 'conflict') return plan(['git', 'merge', '--abort'], 'merge-abort', 'merge-conflict', 'merge-stuck')
  if (action.kind === 'cherry-pick' && failure === 'conflict') return plan(['git', 'cherry-pick', '--abort'], 'pick-abort', 'pick-conflict', 'pick-stuck')
  if (action.kind === 'cherry-pick' && failure === 'nothing-to-commit') return plan(['git', 'cherry-pick', '--abort'], 'pick-abort', 'pick-empty', 'pick-stuck')
  return null
}

/**
 * True when the repository already sits in an operation that owns the index and
 * the work tree (merge / rebase / cherry-pick / revert). `pull-merge` refuses
 * rather than stacking a second one; the same probe is why any `MERGE_HEAD`
 * seen after its own merge belongs to that merge, so aborting it is safe.
 */
async function repositoryBusy(
  deps: SnapshotDeps,
  root: string,
): Promise<{ readonly busy: boolean } | { readonly error: Extract<GitActionResult, { ok: false }>['error'] }> {
  for (const marker of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']) {
    const probe = await runCommand(deps.run, ['git', 'rev-parse', '--quiet', '--verify', marker], root, 'merge-busy', deps.signal)
    const broke = probeFailure(probe)
    if (broke !== null) return { error: broke.error }
    if ('run' in probe && probe.run.exitCode === 0) return { busy: true }
  }
  // A rebase keeps no ref that `rev-parse --verify` can address in every phase,
  // so the sequencer directories are the reliable signal.
  for (const dir of ['rebase-merge', 'rebase-apply']) {
    const pathProbe = await runCommand(deps.run, ['git', 'rev-parse', '--git-path', dir], root, 'merge-busy', deps.signal)
    const broke = probeFailure(pathProbe)
    if (broke !== null) return { error: broke.error }
    if (!('run' in pathProbe) || pathProbe.run.exitCode !== 0) continue
    const reported = pathProbe.run.stdout.trim()
    if (reported === '') continue
    const absolute = isAbsolute(reported) ? reported : join(root, reported)
    const present = await deps.fs.stat(absolute).then(() => true).catch(() => false)
    if (present) return { busy: true }
  }
  return { busy: false }
}

/**
 * Abort a merge only when `mergeIsOurs` proves it is the one this action
 * started. A foreign state is reported, never aborted: its conflict resolution
 * may be somebody's in-flight work.
 */
async function cleanupOwnMerge(
  deps: SnapshotDeps,
  root: string,
  headBefore: string,
  upstreamTip: string,
  signal: AbortSignal | undefined,
): Promise<MergeCleanup> {
  const [headProbe, mergeHeadProbe] = await Promise.all([
    runCommand(deps.run, ['git', 'rev-parse', '--verify', 'HEAD'], root, 'merge-cleanup-head', signal),
    runCommand(deps.run, ['git', 'rev-parse', '--quiet', '--verify', 'MERGE_HEAD'], root, 'merge-cleanup-head', signal),
  ])
  // A probe that never produced a result establishes nothing: do not abort.
  if ('failure' in mergeHeadProbe || mergeHeadProbe.run.cancelled || mergeHeadProbe.run.timedOut) return 'foreign'
  if (mergeHeadProbe.run.exitCode !== 0) return 'absent'
  const headNow = 'run' in headProbe && headProbe.run.exitCode === 0 ? headProbe.run.stdout.trim() : ''
  if (!mergeIsOurs(headBefore, upstreamTip, headNow, mergeHeadProbe.run.stdout.trim())) return 'foreign'
  let abort = await runCommand(deps.run, ['git', 'merge', '--abort'], root, 'merge-abort', signal)
  if (isIndexBusy(abort)) {
    await new Promise(resolve => setTimeout(resolve, 150))
    abort = await runCommand(deps.run, ['git', 'merge', '--abort'], root, 'merge-abort-retry', signal)
  }
  return 'run' in abort && abort.run.exitCode === 0 ? 'aborted' : 'stuck'
}

/**
 * `pull-merge`: fetch the current branch's upstream and merge it into HEAD.
 * This is the additive half of a diverged sync — it never rewrites a commit and
 * never touches the remote. The client follows a successful reply with the
 * ordinary `push`, which is a fast-forward because the merge brought the
 * upstream tip into HEAD. Conflicts are aborted back to the pre-merge state
 * (the panel has no conflict UI); a foreign in-progress operation is refused
 * before anything runs.
 */
async function runPullMerge(
  deps: SnapshotDeps,
  config: GitPanelConfig,
  request: GitActionRequest,
  root: string,
  headProbe: Awaited<ReturnType<typeof runCommand>>,
  unborn: boolean,
): Promise<GitActionResult> {
  const fail = (code: GitErrorCode, message: string): GitActionResult => ({ ok: false, error: { code, message } })

  const headBroke = probeFailure(headProbe)
  if (headBroke !== null) return headBroke
  if (unborn) return fail('no-branch', 'no commits to merge')
  // The ownership witness for a later cleanup: a merge is ours only while HEAD
  // still points at the commit this action saw before it started.
  /* v8 ignore next -- a probe that broke, was cancelled or timed out returned
     above, and `unborn` is derived from this same probe, so a non-zero exit
     cannot reach here. */
  const headBefore = 'run' in headProbe && headProbe.run.exitCode === 0 ? headProbe.run.stdout.trim() : ''

  const branchProbe = await runCommand(deps.run, ['git', 'symbolic-ref', '--quiet', '--short', 'HEAD'], root, 'merge-branch', deps.signal)
  const branchBroke = probeFailure(branchProbe)
  if (branchBroke !== null) return branchBroke
  const branch = 'run' in branchProbe && branchProbe.run.exitCode === 0 ? branchProbe.run.stdout.trim() : ''
  if (branch === '') return fail('no-branch', 'detached HEAD: no branch to sync')
  if (!isSafeBranchName(branch)) return fail('invalid-name', 'HEAD names an unsafe branch')

  const busy = await repositoryBusy(deps, root)
  if ('error' in busy) return { ok: false, error: busy.error }
  if (busy.busy) return fail('operation-in-progress', 'a merge, rebase or cherry-pick is already in progress')

  // The upstream ref is resolved here, never taken from the wire. `@{upstream}`
  // is a fixed literal (ADR-0007); only the resolved full ref reaches argv.
  const upstreamProbe = await runCommand(deps.run, ['git', 'rev-parse', '--symbolic-full-name', '@{upstream}'], root, 'merge-upstream', deps.signal)
  const upstreamBroke = probeFailure(upstreamProbe)
  if (upstreamBroke !== null) return upstreamBroke
  if (!('run' in upstreamProbe) || upstreamProbe.run.exitCode !== 0) return fail('no-upstream', 'the current branch has no upstream')
  const upstreamRef = upstreamProbe.run.stdout.trim()
  if (!isSafeRev(upstreamRef)) return fail('invalid-name', 'the upstream ref is unsafe to pass to git')
  if (!upstreamRef.startsWith('refs/remotes/') && !upstreamRef.startsWith('refs/heads/')) {
    return fail('no-upstream', 'the upstream is not a branch ref')
  }

  // Fetch only the remote that owns the upstream. `git pull` is deliberately
  // avoided: its behaviour depends on pull.rebase / pull.ff and it would hide
  // which half failed. A local upstream (branch.<name>.remote = .) needs none.
  if (upstreamRef.startsWith('refs/remotes/')) {
    const remotesProbe = await runCommand(deps.run, ['git', 'remote'], root, 'merge-remotes', deps.signal)
    const remotesBroke = probeFailure(remotesProbe)
    if (remotesBroke !== null) return remotesBroke
    if (!('run' in remotesProbe) || remotesProbe.run.exitCode !== 0) {
      /* v8 ignore next -- probeFailure answered null, so remotesProbe is
         runCommand's `{ run }` member; the test only narrows the type. */
      const detail = 'run' in remotesProbe ? scrubCredentials(remotesProbe.run.stderr.trim()) : ''
      return fail('git-error', detail || 'git remote failed')
    }
    const remotes = remotesProbe.run.stdout.split('\n').map((line: string) => line.trim()).filter((line: string) => line !== '')
    const target = splitRemoteTrackingRef(upstreamRef, remotes)
    if (target === null) return fail('no-upstream', 'the upstream ref names no configured remote')

    const fetched = await runCommand(deps.run, ['git', 'fetch', '--prune', target.remote], root, 'merge-fetch', deps.signal)
    if ('failure' in fetched) {
      return fail('git-unavailable', fetched.failure instanceof Error ? fetched.failure.message : String(fetched.failure))
    }
    if (fetched.run.cancelled) return fail('cancelled', 'fetch cancelled')
    if (fetched.run.timedOut) return fail('timeout', 'fetch timed out')
    if (fetched.run.exitCode !== 0) {
      const failure = classifyActionFailure(fetched.run.stdout, fetched.run.stderr, fetched.run.exitCode ?? -1)
      return { ok: false, error: failure }
    }
  }

  // The ref must still resolve after the fetch; a remote branch deleted
  // between the snapshot and now leaves nothing to merge. The resolved hash is
  // also the ownership witness for a later cleanup.
  const tipProbe = await runCommand(deps.run, ['git', 'rev-parse', '--quiet', '--verify', upstreamRef], root, 'merge-upstream-verify', deps.signal)
  const tipBroke = probeFailure(tipProbe)
  if (tipBroke !== null) return tipBroke
  if (!('run' in tipProbe) || tipProbe.run.exitCode !== 0) return fail('upstream-missing', 'the upstream branch no longer exists')
  const upstreamTip = tipProbe.run.stdout.trim()
  if (!/^[0-9a-f]{40,64}$/i.test(upstreamTip)) return fail('git-error', 'cannot resolve the upstream tip')

  // Re-check after the network fetch: a merge or rebase started while this
  // action waited is not ours to finish or abort. The window is now only the
  // few local probes between here and the merge.
  const busyAfterFetch = await repositoryBusy(deps, root)
  if ('error' in busyAfterFetch) return { ok: false, error: busyAfterFetch.error }
  if (busyAfterFetch.busy) return fail('operation-in-progress', 'another merge, rebase or cherry-pick started while fetching')

  // Behind is all that decides whether a merge is needed. Ahead is not
  // required: a behind-only branch merges as a fast-forward, which is still a
  // safe additive step (the client only offers sync when both counts are > 0).
  const counts = await runCommand(deps.run, ['git', 'rev-list', '--count', `HEAD..${upstreamTip}`], root, 'merge-counts', deps.signal)
  const countsBroke = probeFailure(counts)
  if (countsBroke !== null) return countsBroke
  if (!('run' in counts) || counts.run.exitCode !== 0) return fail('git-error', 'cannot count the upstream commits')
  const behind = Number(counts.run.stdout.trim())
  if (!Number.isSafeInteger(behind) || behind < 0) return fail('git-error', 'cannot count the upstream commits')

  let output = ''
  if (behind > 0) {
    const merged = await runCommand(
      deps.run,
      ['git', 'merge', '--ff', '--no-edit', '--no-autostash', '--end-of-options', upstreamRef],
      root, 'pull-merge', deps.signal,
    )
    if ('failure' in merged) {
      return fail('git-unavailable', merged.failure instanceof Error ? merged.failure.message : String(merged.failure))
    }
    if (merged.run.cancelled || merged.run.timedOut) {
      // The killed git may still have written MERGE_HEAD. Clean up only a merge
      // this action owns, and do it without the action's signal: that signal is
      // already aborted, so reusing it would cancel the cleanup too.
      const cleanup = await cleanupOwnMerge(deps, root, headBefore, upstreamTip, undefined)
      if (cleanup === 'stuck') return fail('merge-stuck', 'merge cleanup failed after cancellation')
      return merged.run.cancelled
        ? fail('cancelled', 'merge cancelled')
        : fail('timeout', 'merge timed out')
    }
    output = merged.run.stdout || merged.run.stderr
    if (merged.run.exitCode !== 0) {
      const failure = classifyActionFailure(merged.run.stdout, merged.run.stderr, merged.run.exitCode ?? -1)
      // Another process owns the index: touching the merge state now could
      // abort its operation, so report the contention unchanged.
      if (failure.code === 'index-busy') return { ok: false, error: failure }
      const cleanup = await cleanupOwnMerge(deps, root, headBefore, upstreamTip, undefined)
      if (cleanup === 'aborted') {
        // A real conflict keeps its dedicated code so the client shows the
        // "aborted, work tree restored" copy; any other failure keeps its own.
        return { ok: false, error: { code: failure.code === 'conflict' ? 'merge-conflict' : failure.code, message: failure.message } }
      }
      if (cleanup === 'stuck') return { ok: false, error: { code: 'merge-stuck', message: failure.message } }
      if (cleanup === 'foreign') return fail('operation-in-progress', 'another merge appeared during the sync; nothing was aborted')
      return { ok: false, error: failure }
    }
  }

  const snapshot = await snapshotForSession(deps, config, request.sessionId, {
    ...(request.repo === undefined ? {} : { repo: request.repo }),
  })
  if (!snapshot.ok) return { ok: false, error: { code: 'git-error', message: 'snapshot after action failed' } }
  return { ok: true, snapshot: snapshot.value, output: output.trim() }
}

/**
 * Attach the current branch to its same-named remote-tracking branch without
 * touching the remote. Offered when that branch already exists at HEAD on at
 * least one candidate remote, so `publish` would push nothing and only the
 * local tracking config is missing.
 *
 * The probes run here rather than in `planAction` because the branch must be
 * resolved from HEAD, never taken from the request. A tracking config that
 * appeared after the snapshot refuses the write: replacing a deliberate
 * upstream with the chosen remote would silently lose that choice.
 */
async function runSetUpstream(
  deps: SnapshotDeps,
  config: GitPanelConfig,
  request: GitActionRequest,
  action: Extract<GitAction, { kind: 'set-upstream' }>,
  root: string,
  headProbe: Awaited<ReturnType<typeof runCommand>>,
  unborn: boolean,
): Promise<GitActionResult> {
  if (!isSafeRemoteName(action.remote)) {
    return { ok: false, error: { code: 'invalid-name', message: `unsafe remote name: ${String(action.remote)}` } }
  }
  const headBroke = probeFailure(headProbe)
  if (headBroke !== null) return headBroke
  if (unborn) return { ok: false, error: { code: 'no-branch', message: 'no commits to set an upstream on' } }

  const branchProbe = await runCommand(deps.run, ['git', 'symbolic-ref', '--quiet', '--short', 'HEAD'], root, 'set-upstream-branch', deps.signal)
  const branchBroke = probeFailure(branchProbe)
  if (branchBroke !== null) return branchBroke
  const branch = 'run' in branchProbe && branchProbe.run.exitCode === 0 ? branchProbe.run.stdout.trim() : ''
  if (branch === '') return { ok: false, error: { code: 'no-branch', message: 'detached HEAD: no branch to attach' } }
  if (!isSafeBranchName(branch)) return { ok: false, error: { code: 'invalid-name', message: 'HEAD names an unsafe branch' } }

  // Non-zero means `@{upstream}` does not resolve (the expected "no upstream");
  // exit 0 means another actor configured one after the snapshot.
  const upstreamProbe = await runCommand(deps.run, ['git', 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], root, 'set-upstream-existing', deps.signal)
  const upstreamBroke = probeFailure(upstreamProbe)
  if (upstreamBroke !== null) return upstreamBroke
  if ('run' in upstreamProbe && upstreamProbe.run.exitCode === 0) {
    return { ok: false, error: { code: 'has-upstream', message: 'branch already has an upstream' } }
  }

  // The wire carries a remote *name*; a stale or hostile request must not name
  // an arbitrary tracking ref. `git branch --set-upstream-to` would refuse an
  // unconfigured remote anyway, but checking here reports a localized condition
  // and never reaches the config write.
  const remotesProbe = await runCommand(deps.run, ['git', 'remote'], root, 'set-upstream-remotes', deps.signal)
  const remotesBroke = probeFailure(remotesProbe)
  if (remotesBroke !== null) return remotesBroke
  if (!('run' in remotesProbe) || remotesProbe.run.exitCode !== 0) {
    return { ok: false, error: { code: 'git-error', message: 'git remote failed' } }
  }
  const remotes = remotesProbe.run.stdout.split('\n').map(line => line.trim()).filter(line => line !== '')
  if (!remotes.includes(action.remote)) {
    return { ok: false, error: { code: 'upstream-missing', message: 'the remote is not configured' } }
  }

  const ref = `refs/remotes/${action.remote}/${branch}`
  const existsProbe = await runCommand(deps.run, ['git', 'rev-parse', '--verify', '--quiet', '--end-of-options', ref], root, 'set-upstream-ref', deps.signal)
  const existsBroke = probeFailure(existsProbe)
  if (existsBroke !== null) return existsBroke
  if (!('run' in existsProbe) || existsProbe.run.exitCode !== 0) {
    return { ok: false, error: { code: 'upstream-missing', message: 'the same-named remote branch no longer exists' } }
  }

  const res = await runCommand(deps.run, ['git', 'branch', `--set-upstream-to=${ref}`, '--end-of-options', branch], root, 'set-upstream', deps.signal)
  if ('failure' in res) {
    return { ok: false, error: { code: 'git-unavailable', message: res.failure instanceof Error ? res.failure.message : String(res.failure) } }
  }
  if (res.run.cancelled) return { ok: false, error: { code: 'cancelled' } }
  if (res.run.timedOut) return { ok: false, error: { code: 'timeout' } }
  if (res.run.exitCode !== 0) {
    return { ok: false, error: classifyActionFailure(res.run.stdout, res.run.stderr, res.run.exitCode ?? -1) }
  }

  const snapshot = await snapshotForSession(deps, config, request.sessionId, {
    ...(request.repo === undefined ? {} : { repo: request.repo }),
  })
  if (!snapshot.ok) return { ok: false, error: { code: 'git-error', message: 'snapshot after action failed' } }
  return { ok: true, snapshot: snapshot.value, output: res.run.stdout.trim() }
}

/**
 * Execute a management action and sample afterward unless it only pushes a tag.
 * Every failure the caller sees is a coded {@link GitError}, so a refused
 * precondition never surfaces as raw git output.
 * @param deps - the runner and signal the action's git commands use.
 * @param config - the panel configuration that fixes the code workspace.
 * @param request - the session, optional repo, and the action to run.
 * @returns the refreshed snapshot and the command's trimmed stdout, or the coded failure.
 */
export async function runAction(
  deps: SnapshotDeps,
  config: GitPanelConfig,
  request: GitActionRequest,
): Promise<GitActionResult> {
  const workspace = await resolveWorkspace(deps, request.sessionId, request.repo, config.codeWorkspace)
  if (!workspace.ok) return { ok: false, error: mapWorkspaceFailure(workspace.failure) }
  const root = workspace.root

  if (request.action.kind === 'tag-push') return runTagPush(deps, root, request.action)

  // Detect unborn for correct unstage semantics.
  const headProbe = await runCommand(deps.run, ['git', 'rev-parse', '--verify', 'HEAD'], root, 'head-probe', deps.signal)
  const unborn = !('run' in headProbe) || headProbe.run.exitCode !== 0

  // Publish needs a branch for git to derive the remote destination from. Bare
  // `HEAD` is not enough on a detached HEAD or in an unborn repository: git
  // answers with a refspec hint instead of a name. Probe it here (the client's
  // snapshot may already be stale) and refuse with a clear code, so that hint
  // never surfaces as a raw git error. The command itself keeps the literal
  // `HEAD` (ADR-0007) — no ref reaches argv from the RPC. A probe that never
  // ran or never finished reports its own condition: it established nothing
  // about the branch, so it must not be read as a detached HEAD.
  if (request.action.kind === 'publish') {
    const headBroke = probeFailure(headProbe)
    if (headBroke !== null) return headBroke
    if (unborn) return { ok: false, error: { code: 'no-branch', message: 'no commits to publish' } }
    const branchProbe = await runCommand(deps.run, ['git', 'symbolic-ref', '--quiet', '--short', 'HEAD'], root, 'publish-branch', deps.signal)
    const branchBroke = probeFailure(branchProbe)
    if (branchBroke !== null) return branchBroke
    const branch = 'run' in branchProbe && branchProbe.run.exitCode === 0 ? branchProbe.run.stdout.trim() : ''
    if (branch === '') return { ok: false, error: { code: 'no-branch', message: 'detached HEAD: no branch to publish' } }
  }

  if (request.action.kind === 'set-upstream') {
    return runSetUpstream(deps, config, request, request.action, root, headProbe, unborn)
  }

  if (request.action.kind === 'pull-merge') {
    return runPullMerge(deps, config, request, root, headProbe, unborn)
  }

  // Stash is a stack addressed by position; under a shared worktree another
  // actor can push/pop/drop between the list query and this action, shifting
  // every index. Resolve `stash@{N}` to its SHA now and reject if it no longer
  // matches the entry the client acted on — otherwise a drop could destroy the
  // wrong (unrecoverable) stash. TOCTOU window is cut to this rev-parse.
  const act = request.action
  if (act.kind === 'stash-apply' || act.kind === 'stash-pop' || act.kind === 'stash-drop') {
    if (!Number.isSafeInteger(act.index) || act.index < 0) {
      return { ok: false, error: { code: 'invalid-index', message: `invalid stash index: ${act.index}` } }
    }
    const probe = await runCommand(deps.run, ['git', 'rev-parse', '--verify', '--quiet', '--end-of-options', `stash@{${act.index}}`], root, 'stash-verify', deps.signal)
    const sha = 'run' in probe && probe.run.exitCode === 0 ? probe.run.stdout.trim() : ''
    if (sha === '' || sha !== act.sha) {
      return { ok: false, error: { code: 'not-found', message: 'stash entry changed; refresh and retry' } }
    }
  }

  // `discard-all` carries no paths on the wire: the host re-runs status itself
  // and refuses when the stream was lossy (a clipped read cannot honestly back
  // an "every change" claim). The resolved working-tree paths then ride the
  // normal `discard` pipeline below, keeping the untracked deletion guards
  // (nested-repo refusal, per-path re-check) in one place.
  if (request.action.kind === 'discard-all') {
    const status = await runCommand(deps.run, ['git', 'status', '--porcelain=v1', '-z', '--untracked-files=all'], root, 'discard-all-status', deps.signal)
    if ('failure' in status) return { ok: false, error: { code: 'git-unavailable', message: status.failure instanceof Error ? status.failure.message : String(status.failure) } }
    if (status.run.cancelled) return { ok: false, error: { code: 'cancelled' } }
    if (status.run.timedOut) return { ok: false, error: { code: 'timeout' } }
    if (status.run.exitCode !== 0) {
      const failure = classifyActionFailure(status.run.stdout, status.run.stderr, status.run.exitCode ?? -1)
      return { ok: false, error: failure }
    }
    if (status.run.stdoutLossy) {
      return { ok: false, error: { code: 'status-lossy', message: 'status output was clipped; refusing to discard an incomplete change set' } }
    }
    const all = parseStatus(status.run.stdout)
    // Working-tree side only: staged-only entries are out of scope (same
    // contract as the picked batch), so `:w` picks are the whole target set.
    const paths = [...new Set(all.filter(c => !c.staged).map(c => c.path))].sort()
    if (paths.length === 0) {
      const snapshot = await snapshotForSession(deps, config, request.sessionId, {
        ...(request.repo === undefined ? {} : { repo: request.repo }),
      })
      if (!snapshot.ok) return { ok: false, error: { code: 'git-error', message: 'snapshot after action failed' } }
      return { ok: true, snapshot: snapshot.value, output: '' }
    }
    request = { ...request, action: { kind: 'discard', paths } }
  }

  // Discard of an untracked path can't go through `git restore` (pathspec does
  // not match a known file); delete those from the work tree directly, with a
  // realpath-containment check, and let git restore only the tracked ones.
  if (request.action.kind === 'discard') {
    const removed = await discardUntracked(deps, config, root, request.sessionId, request.repo, request.action.paths)
    if (removed !== null) {
      if (!removed.ok) return removed.result
      if (removed.remainingTracked.length === 0) {
        const snapshot = await snapshotForSession(deps, config, request.sessionId, {
          ...(request.repo === undefined ? {} : { repo: request.repo }),
        })
        if (!snapshot.ok) return { ok: false, error: { code: 'git-error', message: 'snapshot after action failed' } }
        return { ok: true, snapshot: snapshot.value, output: '' }
      }
      request = { ...request, action: { kind: 'discard', paths: removed.remainingTracked } }
    }
  }

  // A selection that mixes both sides commits from a temporary index (see
  // runIndexOnlyCommit); it is not a fixed argv sequence, so it runs before the
  // planner.
  if (request.action.kind === 'commit' && (request.action.indexOnly?.length ?? 0) > 0) {
    const committed = await runIndexOnlyCommit(deps, root, request.action, unborn, deps.signal)
    if (!committed.ok) return committed
    const snap = await snapshotForSession(deps, config, request.sessionId, {
      ...(request.repo === undefined ? {} : { repo: request.repo }),
    })
    if (!snap.ok) return { ok: false, error: { code: 'git-error', message: 'snapshot after action failed' } }
    return { ok: true, snapshot: snap.value, output: committed.output }
  }

  // A remote branch delete names a tracking ref; resolve it to the configured
  // remote + branch here so `--delete` addresses refs/heads/<branch> on the
  // exact server. `git remote` is local and cheap; the longest configured name
  // wins (`foo/bar` over `foo`) because a remote name may contain a slash.
  let plan: PlanResult
  if (request.action.kind === 'branch-delete-remote') {
    const remotesRes = await runCommand(deps.run, ['git', 'remote'], root, 'remote-list', deps.signal)
    if ('failure' in remotesRes) {
      return { ok: false, error: { code: 'git-unavailable', message: remotesRes.failure instanceof Error ? remotesRes.failure.message : String(remotesRes.failure) } }
    }
    if (remotesRes.run.cancelled) return { ok: false, error: { code: 'cancelled' } }
    if (remotesRes.run.timedOut) return { ok: false, error: { code: 'timeout' } }
    if (remotesRes.run.exitCode !== 0) {
      return { ok: false, error: { code: 'git-error', message: scrubCredentials(remotesRes.run.stderr.trim()) || 'git remote failed' } }
    }
    const remotes = remotesRes.run.stdout.split('\n').map((line: string) => line.trim()).filter((line: string) => line !== '')
    const target = splitRemoteTrackingRef(request.action.ref, remotes)
    if (target === null) {
      return { ok: false, error: { code: 'not-found', message: 'the remote-tracking ref names no configured remote' } }
    }
    const tracking = await runCommand(deps.run, ['git', 'rev-parse', '--verify', '--quiet', '--end-of-options', request.action.ref], root, 'remote-branch-oid', deps.signal)
    if ('failure' in tracking) {
      return { ok: false, error: { code: 'git-unavailable', message: tracking.failure instanceof Error ? tracking.failure.message : String(tracking.failure) } }
    }
    if (tracking.run.cancelled) return { ok: false, error: { code: 'cancelled' } }
    if (tracking.run.timedOut) return { ok: false, error: { code: 'timeout' } }
    if (tracking.run.exitCode !== 0 || !isSafeRev(tracking.run.stdout.trim())) {
      return { ok: false, error: { code: 'upstream-missing', message: `remote-tracking ref is stale: ${request.action.ref}` } }
    }
    plan = planRemoteBranchDelete(target.remote, target.branch, tracking.run.stdout.trim())
  } else {
    plan = planAction(request.action, unborn)
  }
  if ('error' in plan) return { ok: false, error: { code: plan.error, ...(plan.message ? { message: plan.message } : {}) } }

  // A "stash then switch" checkout is planned as [stash, checkout]; both the
  // no-op stash guard below and the partial-failure code depend on knowing which
  // step is the stash (step 0).
  const stashing = request.action.kind === 'branch-checkout' && (request.action.stashMessage?.trim() ?? '') !== ''
  const networkPush = request.action.kind === 'push' || request.action.kind === 'publish'
  let lastOutput = ''
  // A per-path commit is two steps (add then commit); on failure include which
  // argv failed so the caller isn't left guessing whether the add or the commit
  // broke (the sequence is not atomic — the add may have staged already).
  for (let step = 0; step < plan.argv.length; step += 1) {
    const [argv = []] = plan.argv.slice(step, step + 1)
    let outcome = await runCommand(deps.run, argv, root, 'action', deps.signal, networkPush ? PUSH_ENV : undefined, networkPush ? PUSH_READ : undefined)
    // Shared-worktree contention: another git process (often the dsh AI agent)
    // holds .git/index.lock. Retry once after a short delay before surfacing a
    // friendly "git busy" error instead of the raw lock message.
    if (!networkPush && isIndexBusy(outcome)) {
      await new Promise(resolve => setTimeout(resolve, 150))
      outcome = await runCommand(deps.run, argv, root, 'action-retry', deps.signal)
    }
    const where = plan.argv.length > 1 ? ` (step ${step + 1}/${plan.argv.length}: ${argv.join(' ')})` : ''
    // Stash-then-switch, step 2: the stash already succeeded, so the work tree
    // changed no matter how this step fails — a git refusal, a timeout, a
    // cancelled or unavailable git alike. Report every shape through the one
    // code that tells the caller the changes are in the stash (recoverable),
    // with the underlying reason riding along, rather than a plain error that
    // reads as "nothing happened".
    const stashChangedWorkTree = stashing && step > 0
    if ('failure' in outcome) {
      const message = outcome.failure instanceof Error ? outcome.failure.message : String(outcome.failure)
      return { ok: false, error: { code: stashChangedWorkTree ? 'stash-switch-failed' : 'git-unavailable', message: (networkPush ? scrubCredentials(message) : message) + where } }
    }
    if (outcome.run.cancelled) {
      return { ok: false, error: stashChangedWorkTree ? { code: 'stash-switch-failed', message: 'cancelled' + where } : { code: 'cancelled' } }
    }
    if (outcome.run.timedOut) {
      return { ok: false, error: stashChangedWorkTree ? { code: 'stash-switch-failed', message: 'timed out' + where } : { code: 'timeout' } }
    }
    lastOutput = outcome.run.stdout || outcome.run.stderr
    if (outcome.run.exitCode !== 0) {
      if (networkPush) return { ok: false, error: classifyPushFailure(outcome.run) }
      const failure = classifyActionFailure(outcome.run.stdout, outcome.run.stderr, outcome.run.exitCode ?? -1)
      // A plain git refusal after a landed stash: same partial state, see above.
      if (stashChangedWorkTree) {
        return { ok: false, error: { code: 'stash-switch-failed', message: failure.message + where } }
      }
      // Cherry-picking a merge commit refuses exactly like reverting one (a
      // mainline parent is required); remap so the copy names the operation
      // the user actually ran. That refusal parks no state of its own.
      const code = request.action.kind === 'cherry-pick' && failure.code === 'revert-merge' ? 'pick-merge' : failure.code
      // A conflict (or an empty cherry-pick) parks merge/sequencer state the
      // panel has no way to finish — and which would also block the
      // shared-worktree dsh AI's own commits. Abort immediately to restore the
      // pre-op state (unrelated dirty changes are preserved by --abort). The
      // abort can itself lose the index.lock race (the very contention this
      // feature guards), so verify it (with the same one-shot retry) and, only
      // if it cleared the state, report the cancelled operation; otherwise tell
      // the user the repo is still mid-operation rather than falsely claiming
      // the work tree is untouched.
      const seq = sequenceAbortPlan(request.action, code)
      if (seq !== null) {
        let abort = await runCommand(deps.run, seq.argv, root, seq.probe, deps.signal)
        if (isIndexBusy(abort)) {
          await new Promise(resolve => setTimeout(resolve, 150))
          abort = await runCommand(deps.run, seq.argv, root, `${seq.probe}-retry`, deps.signal)
        }
        const aborted = 'run' in abort && abort.run.exitCode === 0
        return aborted
          ? { ok: false, error: { code: seq.code, message: failure.message + where } }
          : { ok: false, error: { code: seq.stuck, message: failure.message + where } }
      }
      return { ok: false, error: { code, message: failure.message + where } }
    }
    // `git stash push` with nothing to stash (e.g. only untracked files, or only
    // ignored ones) prints "No local changes to save" and exits 0 — a silent
    // no-op that would look like a successful stash. Surface it as a failure so
    // the UI reports it. For the stash-then-switch path the blocking changes are
    // evidently not stashable by this flow, so report the block instead of
    // jumping into a checkout that is about to be refused all over again.
    if ((request.action.kind === 'stash-push' || stashing) && STASH_NOTHING_REPORT_PATTERN.test(outcome.run.stdout + outcome.run.stderr)) {
      const message = (outcome.run.stdout.trim() || STASH_NOTHING_REPORT) + where
      return { ok: false, error: { code: stashing ? 'local-changes-block' : 'git-error', message } }
    }
  }

  const snapshot = await snapshotForSession(deps, config, request.sessionId, {
    ...(request.repo === undefined ? {} : { repo: request.repo }),
  })
  if (!snapshot.ok) {
    return { ok: false, error: { code: 'git-error', message: 'snapshot after action failed' } }
  }
  const output = networkPush ? scrubCredentials(lastOutput) : lastOutput
  return { ok: true, snapshot: snapshot.value, output: output.trim() }
}

/**
 * Whether a work-tree directory is a repository of its own: a nested repo or a
 * submodule (`.git`, directory or file) or a bare repository (no `.git`, but a
 * `HEAD` file beside the `objects/` and `refs/` directories). `discard` refuses
 * all of them — a recursive delete would take a whole repository's history with
 * it (issue #46).
 */
async function looksLikeRepository(deps: SnapshotDeps, target: string): Promise<boolean> {
  try {
    await deps.fs.stat(join(target, '.git'))
    return true
  } catch { /* not a nested repo / submodule — check the bare layout below */ }
  const head = await pathKind(deps, join(target, 'HEAD'))
  const refs = await pathKind(deps, join(target, 'refs'))
  const objects = await pathKind(deps, join(target, 'objects'))
  // `HEAD` is a file; `refs` and `objects` are directories. A path that is not
  // readable but is a symlink still counts: that is a shared store which is not
  // mounted right now, and the markers beside it are real data — refusing is
  // the safe direction. Only genuinely wrong types (a plain file where a
  // directory belongs) disqualify the entry.
  if (!head.present || head.directory === true) return false
  const directoryLike = (kind: PathKind): boolean => kind.present && kind.directory !== false
  return directoryLike(refs) && directoryLike(objects)
}

interface PathKind {
  /** The path exists; a dangling symlink counts as existing. */
  readonly present: boolean
  /** `true`/`false` when stat resolved it, `null` when only the link is known. */
  readonly directory: boolean | null
}

async function pathKind(deps: SnapshotDeps, path: string): Promise<PathKind> {
  try {
    return { present: true, directory: (await deps.fs.stat(path)).isDirectory() }
  } catch {
    return { present: (await deps.fs.symlinkTarget(path)) !== null, directory: null }
  }
}

/** The path's own entry (never followed), or null when nothing is there. */
async function lstatOrNull(
  deps: SnapshotDeps,
  path: string,
): Promise<{ isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean } | null> {
  try {
    return await deps.fs.lstat(path)
  } catch {
    return null
  }
}

/**
 * Split a discard request into untracked paths (deleted from the work tree
 * directly, since `git restore` can't touch them) and tracked paths (left for
 * the git command). Returns null when the action doesn't need this split
 * (no untracked path among the request). Each unlink is realpath-contained to
 * the repository root before it runs.
 */
async function discardUntracked(
  deps: SnapshotDeps,
  config: GitPanelConfig,
  root: string,
  sessionId: string,
  repo: string | undefined,
  paths: readonly string[],
): Promise<null | { ok: true; remainingTracked: readonly string[] } | { ok: false; result: GitActionResult }> {
  const snap = await snapshotForSession(deps, config, sessionId, { ...(repo === undefined ? {} : { repo }) })
  if (!snap.ok) return null
  const untrackedSet = new Set(snap.value.changes.filter(c => c.status === 'untracked').map(c => c.path))
  const untracked = paths.filter(p => untrackedSet.has(p))
  if (untracked.length === 0) return null
  const tracked = paths.filter(p => !untrackedSet.has(p))
  // Refuse the whole request (before removing anything) when an untracked
  // directory entry is itself a repository: a nested repo, a submodule or a bare
  // repository shows up as one directory entry, and a recursive delete would take
  // the entire inner repository with it. A plain directory that merely *contains*
  // a repo is still discarded as a whole — that boundary is deliberate (#46).
  // The remove loop below re-checks each directory right before its own removal:
  // only that instant can still see a repository appear after this scan.
  const directoryEntries = new Set(snap.value.changes.filter(c =>  c.isDirectory).map(c => c.path))
  for (const path of untracked) {
    if (!directoryEntries.has(path)) continue
    if (!(await looksLikeRepository(deps, join(root, path)))) continue
    return { ok: false, result: { ok: false, error: { code: 'nested-repo', message: `repository directory: ${path}` } } }
  }
  let rootReal: string
  try {
    rootReal = await deps.fs.realpath(root)
  } catch {
    return { ok: false, result: { ok: false, error: { code: 'git-error', message: 'repository root unavailable' } } }
  }
  // Remove every untracked target, collecting failures: a removal that did not
  // happen must not come back as a successful discard (a directory without
  // `recursive`, a permission error, …). Paths already gone stay gone — the
  // caller gets an error instead of a silent no-op.
  const failures: string[] = []
  let removedCount = 0
  for (const path of untracked) {
    if (!isSafePath(path)) return { ok: false, result: { ok: false, error: { code: 'invalid-path', message: `unsafe path: ${path}` } } }
    const target = join(root, path)
    const link = await lstatOrNull(deps, target)
    if (link === null) {
      // Nothing at that path: the entry is already gone (another process, or a
      // refresh that raced). Continuing is truthful — there is nothing to undo.
      continue
    }
    // A dangling symlink resolves to nothing, so `realpath` below cannot place
    // it; contain the link's own directory instead. `fs.remove` deletes the
    // link itself, never the target, so this is the same containment rule as a
    // regular entry — without it the link would be silently left behind.
    const targetReal = await deps.fs.realpath(target).catch(() => null)
    const containReal = targetReal ?? (link.isSymbolicLink()
      ? await deps.fs.realpath(dirname(target)).catch(() => null)
      : null)
    if (containReal === null || (containReal !== rootReal && !containReal.startsWith(rootReal + sep))) {
      return { ok: false, result: { ok: false, error: { code: 'invalid-path', message: `path escapes repository: ${path}` } } }
    }
    // Last-moment re-check: the pre-flight above can be raced by a repository
    // appearing under a directory target after it scanned. Statting again
    // immediately before the removal narrows that window to the few syscalls
    // between this call and the `rm` itself. Nothing has been removed yet in
    // the normal case, so the refusal still means "the batch is untouched"; if
    // it fires after earlier paths were deleted, say so with its own code —
    // the generic copy would read as if the whole batch had been skipped.
    if (await looksLikeRepository(deps, target)) {
      const code = removedCount === 0 ? 'nested-repo' : 'nested-repo-partial'
      const detail = removedCount === 0 ? '' : `; ${removedCount} path(s) already removed`
      return { ok: false, result: { ok: false, error: { code, message: `repository directory: ${path}${detail}` } } }
    }
    try {
      await deps.fs.remove(target)
      removedCount += 1
    } catch (e) {
      failures.push(`${path}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  if (failures.length > 0) {
    // Named shortfalls: which paths failed, and that the tracked half of the
    // request never ran because the untracked deletions are attempted first.
    const skipped = tracked.length > 0 ? `; ${tracked.length} tracked path(s) not restored` : ''
    return {
      ok: false,
      result: { ok: false, error: { code: 'git-error', message: `could not discard ${failures.length} path(s): ${failures.join('; ')}${skipped}` } },
    }
  }
  return { ok: true, remainingTracked: tracked }
}
