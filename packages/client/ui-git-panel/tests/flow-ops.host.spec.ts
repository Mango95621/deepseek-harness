/**
 * Git Flow host execution: the multi-step sequences behind `flow-start`,
 * `flow-finish` and `flow-integrate`, run against throwaway repositories with
 * the production runner and fs wiring.
 *
 * The tests pin the behaviour the dialogs promise: a first feature start
 * creates develop, a finish integrates with the chosen strategy and cleans up,
 * release / hotfix add the tag and the extra merge, and a conflict is aborted
 * back to the pre-op checkout instead of parking the shared work tree.
 */
import { expect, it, vi } from 'vitest'

// Fixture repositories are built by real git subprocesses, so one case can take
// far longer than the 5 s default. The upstream runner set no limit at all.
vi.setConfig({ testTimeout: 60_000 })

import './tmp-ceiling.ts'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync, existsSync, chmodSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_CONFIG, runFlowAction } from '../src/host/index.ts'
import { createFsDeps } from '../src/host/fs-deps.ts'
import { gitRunner, runGit } from './git-fixture.host.ts'
import { failed, succeeded } from './result-helpers.ts'
import { linkOrSkip } from './fs-helpers.ts'
import type { SnapshotDeps } from '../src/host/core.ts'
import type { GitRunner } from '../src/host/git.ts'
import type { GitAction, GitActionResult, GitSnapshot } from '../src/types.ts'
import type { FlowKind } from '../src/types.ts'

const SID = 'flow-session'

/** The error member of a refused action. */
type ActionFailure = Extract<GitActionResult, { ok: false }>['error']

/** The failure a refused action reports. */
function failureOf (result: GitActionResult): ActionFailure {
  return failed(result).error
}

/** The snapshot a successful action reports for the checkout it ran in. */
function snapshotOf (result: GitActionResult): GitSnapshot {
  const ok = succeeded(result)
  if (!('snapshot' in ok)) throw new Error('the action reported no snapshot')
  return ok.snapshot
}

function depsAt (dir: string, runner: GitRunner = gitRunner()): SnapshotDeps {
  return {
    run: runner,
    fs: createFsDeps(),
    sessions: { liveCwd: () => dir, persistedMeta: async () => undefined },
  }
}

function out (dir: string, args: readonly string[]): string {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
}

function branchExists (dir: string, name: string): boolean {
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`], { cwd: dir, stdio: 'pipe' })
    return true
  } catch {
    return false
  }
}

function tagExists (dir: string, name: string): boolean {
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', `refs/tags/${name}`], { cwd: dir, stdio: 'pipe' })
    return true
  } catch {
    return false
  }
}

/** True when a bare remote still holds `refs/heads/<name>`. */
function remoteBranchExists (remote: string, name: string): boolean {
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`], { cwd: remote, stdio: 'pipe' })
    return true
  } catch {
    return false
  }
}

function clean (dir: string): boolean {
  return out(dir, ['status', '--porcelain']) === ''
}

function midMerge (dir: string): boolean {
  try {
    execFileSync('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: dir, stdio: 'pipe' })
    return true
  } catch {
    return false
  }
}

/** A repository on `main` with one commit and a deterministic identity. */
async function freshRepo (prefix: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  await runGit(dir, ['init', '-q'])
  await runGit(dir, ['config', 'user.email', 't@t.co'])
  await runGit(dir, ['config', 'user.name', 'Tester'])
  writeFileSync(join(dir, 'a.txt'), 'one\n')
  await runGit(dir, ['add', 'a.txt'])
  await runGit(dir, ['commit', '-qm', 'init'])
  await runGit(dir, ['branch', '-m', 'main'])
  return dir
}

/** `develop` created at the current main tip and checked out, then main again:
 * the long-lived pair most flows start from. */
async function withDevelop (dir: string): Promise<void> {
  await runGit(dir, ['branch', 'develop'])
}

function run (dir: string, action: GitAction): Promise<GitActionResult> {
  return runFlowAction(depsAt(dir), DEFAULT_CONFIG, { sessionId: SID, action })
}

it('flow-start creates develop on the first feature start, then switches to the new branch', async () => {
  const dir = await freshRepo('gp-flow-start-')
  try {
    const mainHead = out(dir, ['rev-parse', 'HEAD'])
    const started = await run(dir, { kind: 'flow-start', flow: 'feature', branch: 'feature/login', base: 'main' })
    expect(started.ok, JSON.stringify(started)).toBe(true)
    expect(snapshotOf(started).branch, 'the action switches to the new branch').toBe('feature/login')
    expect(branchExists(dir, 'develop'), 'the first feature start creates develop').toBeTruthy()
    expect(out(dir, ['rev-parse', 'develop']), 'develop starts at the chosen base').toBe(mainHead)
    expect(out(dir, ['rev-parse', 'feature/login']), 'the feature branches off develop').toBe(mainHead)
    expect(out(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('feature/login')

    const taken = await run(dir, { kind: 'flow-start', flow: 'feature', branch: 'feature/login', base: 'main' })
    expect(taken.ok).toBe(false)
    expect(failureOf(taken).code).toBe('branch-exists')

    const missing = await run(dir, { kind: 'flow-start', flow: 'feature', branch: 'feature/other', base: 'nope' })
    expect(missing.ok).toBe(false)
    expect(failureOf(missing).code).toBe('not-found')

    const mismatched = await run(dir, { kind: 'flow-start', flow: 'feature', branch: 'hotfix/1.0.1', base: 'main' })
    expect(mismatched.ok).toBe(false)
    expect(failureOf(mismatched).code).toBe('invalid-name')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('flow-start branches a hotfix off the main line', async () => {
  const dir = await freshRepo('gp-flow-hotfix-start-')
  try {
    await withDevelop(dir)
    const mainHead = out(dir, ['rev-parse', 'main'])
    const started = await run(dir, { kind: 'flow-start', flow: 'hotfix', branch: 'hotfix/1.0.1', base: 'main' })
    expect(started.ok, JSON.stringify(started)).toBe(true)
    expect(out(dir, ['rev-parse', 'hotfix/1.0.1'])).toBe(mainHead)
    expect(snapshotOf(started).branch).toBe('hotfix/1.0.1')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('flow-start publishes the new branch with its upstream and refuses an unknown remote first', async () => {
  const dir = await freshRepo('gp-flow-start-push-')
  const remote = mkdtempSync(join(tmpdir(), 'gp-flow-start-push-bare-'))
  try {
    await runGit(remote, ['init', '-q', '--bare'])
    await withDevelop(dir)
    await runGit(dir, ['remote', 'add', 'origin', remote])
    await runGit(dir, ['push', '-q', 'origin', 'main', 'develop'])

    const started = await run(dir, {
      kind: 'flow-start', flow: 'feature', branch: 'feature/remote', base: 'develop', pushRemote: 'origin',
    })
    expect(started.ok, JSON.stringify(started)).toBe(true)
    expect(out(remote, ['rev-parse', 'refs/heads/feature/remote']), 'the new branch is published').toBe(out(dir, ['rev-parse', 'feature/remote']))
    expect(out(dir, ['for-each-ref', '--format=%(upstream:short)', 'refs/heads/feature/remote']), 'the publish sets the branch upstream').toBe('origin/feature/remote')

    const refused = await run(dir, {
      kind: 'flow-start', flow: 'feature', branch: 'feature/nope', base: 'develop', pushRemote: 'missing',
    })
    expect(refused.ok).toBe(false)
    expect(failureOf(refused).code, 'an unconfigured remote is refused before the checkout').toBe('invalid-name')
    expect(branchExists(dir, 'feature/nope')).toBe(false)
    expect(out(dir, ['rev-parse', '--abbrev-ref', 'HEAD']), 'the checkout did not move').toBe('feature/remote')
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(remote, { recursive: true, force: true })
  }
})

it('flow-start publishes release and hotfix branches too, not only features', async () => {
  const dir = await freshRepo('gp-flow-start-push-kinds-')
  const remote = mkdtempSync(join(tmpdir(), 'gp-flow-start-push-kinds-bare-'))
  try {
    await runGit(remote, ['init', '-q', '--bare'])
    await withDevelop(dir)
    await runGit(dir, ['remote', 'add', 'origin', remote])
    await runGit(dir, ['push', '-q', 'origin', 'main', 'develop'])

    // Every flow shares the same start path, so the remote branch must be
    // created and tracked for release and hotfix exactly as it is for feature.
    const cases: Array<[FlowKind, string, string]> = [
      ['release', 'release/1.0.0', 'develop'],
      ['hotfix', 'hotfix/1.0.1', 'main'],
    ]
    for (const [flow, branch, base] of cases) {
      const started = await run(dir, { kind: 'flow-start', flow, branch, base, pushRemote: 'origin' })
      expect(started.ok, `${flow}: ${JSON.stringify(started)}`).toBe(true)
      expect(out(remote, ['rev-parse', `refs/heads/${branch}`]), `${flow}: the missing remote branch is created by the start`).toBe(out(dir, ['rev-parse', branch]))
      expect(out(dir, ['for-each-ref', '--format=%(upstream:short)', `refs/heads/${branch}`]), `${flow}: the created remote branch becomes the upstream`).toBe(`origin/${branch}`)
      expect(snapshotOf(started).branch, `${flow}: the start ends on the new branch`).toBe(branch)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(remote, { recursive: true, force: true })
  }
})

it('flow-finish (merge) lands the feature on develop, deletes the branch and leaves no merge state', async () => {
  const dir = await freshRepo('gp-flow-finish-merge-')
  try {
    await withDevelop(dir)
    await run(dir, { kind: 'flow-start', flow: 'feature', branch: 'feature/login', base: 'develop' })
    writeFileSync(join(dir, 'login.txt'), 'login\n')
    await runGit(dir, ['add', 'login.txt'])
    await runGit(dir, ['commit', '-qm', 'feat: login'])
    const featureHead = out(dir, ['rev-parse', 'HEAD'])
    const developBefore = out(dir, ['rev-parse', 'develop'])

    const finished = await run(dir, {
      kind: 'flow-finish', flow: 'feature', branch: 'feature/login', target: 'develop',
      strategy: 'merge', message: 'finish login', deleteBranch: true,
    })
    expect(finished.ok, JSON.stringify(finished)).toBe(true)
    expect(snapshotOf(finished).branch, 'the checkout lands on the target branch').toBe('develop')
    expect(branchExists(dir, 'feature/login'), 'the finished branch is deleted').toBe(false)
    expect(out(dir, ['rev-parse', 'develop'])).not.toBe(developBefore)
    expect(out(dir, ['rev-parse', 'develop^2']), 'the feature tip is the merge commit\'s second parent').toBe(featureHead)
    expect(out(dir, ['log', '-1', '--format=%s', 'develop'])).toBe('finish login')
    expect(clean(dir), 'the finish leaves no changes behind').toBeTruthy()
    expect(midMerge(dir), 'no merge state survives').toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('flow-finish (squash) commits once and deletes only after the forced acknowledgement', async () => {
  const dir = await freshRepo('gp-flow-finish-squash-')
  try {
    await withDevelop(dir)
    await run(dir, { kind: 'flow-start', flow: 'feature', branch: 'feature/squash', base: 'develop' })
    writeFileSync(join(dir, 'sq.txt'), 'sq\n')
    await runGit(dir, ['add', 'sq.txt'])
    await runGit(dir, ['commit', '-qm', 'feat: one'])
    writeFileSync(join(dir, 'sq2.txt'), 'sq2\n')
    await runGit(dir, ['add', 'sq2.txt'])
    await runGit(dir, ['commit', '-qm', 'feat: two'])
    const developBefore = out(dir, ['rev-parse', 'develop'])

    const refused = await run(dir, {
      kind: 'flow-finish', flow: 'feature', branch: 'feature/squash', target: 'develop',
      strategy: 'squash', message: 'squash it', deleteBranch: true,
    })
    expect(refused.ok).toBe(false)
    expect(failureOf(refused).code, 'the forced delete needs its own acknowledgement').toBe('invalid-name')
    expect(out(dir, ['rev-parse', 'develop']), 'nothing ran before the refusal').toBe(developBefore)

    const kept = await run(dir, {
      kind: 'flow-finish', flow: 'feature', branch: 'feature/squash', target: 'develop',
      strategy: 'squash', message: 'squash it', deleteBranch: false,
    })
    expect(kept.ok, JSON.stringify(kept)).toBe(true)
    expect(out(dir, ['rev-list', '--count', `${developBefore}..develop`]), 'the squash is one commit').toBe('1')
    expect(out(dir, ['log', '-1', '--format=%s', 'develop'])).toBe('squash it')
    expect(branchExists(dir, 'feature/squash'), 'the branch is kept when deletion was not requested').toBeTruthy()
    expect(existsSync(join(dir, 'sq2.txt')), 'the squashed content is in the work tree').toBeTruthy()

    const deleted = await run(dir, {
      kind: 'flow-finish', flow: 'feature', branch: 'feature/squash', target: 'develop',
      strategy: 'squash', message: 'squash again', deleteBranch: true, forceDelete: true,
    })
    expect(deleted.ok, 'the second finish finds nothing new to commit').toBe(false)
    expect(failureOf(deleted).code).toBe('nothing-to-commit')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('flow-finish (release) lands on the main line, tags it and merges it back into develop', async () => {
  const dir = await freshRepo('gp-flow-finish-release-')
  try {
    await withDevelop(dir)
    await run(dir, { kind: 'flow-start', flow: 'release', branch: 'release/1.2.0', base: 'develop' })
    writeFileSync(join(dir, 'bump.txt'), '1.2.0\n')
    await runGit(dir, ['add', 'bump.txt'])
    await runGit(dir, ['commit', '-qm', 'chore: 1.2.0'])
    const releaseHead = out(dir, ['rev-parse', 'HEAD'])

    const finished = await run(dir, {
      kind: 'flow-finish', flow: 'release', branch: 'release/1.2.0', target: 'main',
      strategy: 'merge', message: 'release 1.2.0', deleteBranch: true, tag: 'v1.2.0',
    })
    expect(finished.ok, JSON.stringify(finished)).toBe(true)
    expect(snapshotOf(finished).branch, 'the release back-merges into develop and ends there').toBe('develop')
    expect(out(dir, ['merge-base', '--is-ancestor', releaseHead, 'develop']) === '').toBeTruthy()
    expect(out(dir, ['merge-base', '--is-ancestor', releaseHead, 'main']) === '').toBeTruthy()
    expect(tagExists(dir, 'v1.2.0'), 'the release tag exists').toBeTruthy()
    expect(out(dir, ['cat-file', '-t', 'refs/tags/v1.2.0']), 'the tag is annotated').toBe('tag')
    expect(out(dir, ['rev-list', '-n', '1', 'v1.2.0']), 'the tag points at the main-line merge').toBe(out(dir, ['rev-parse', 'main']))
    expect(out(dir, ['merge-base', '--is-ancestor', 'v1.2.0', 'develop']) === '', 'develop contains the tagged main-line merge').toBeTruthy()
    expect(branchExists(dir, 'release/1.2.0')).toBe(false)
    expect(clean(dir)).toBeTruthy()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('flow-finish (hotfix) tags the main line and merges it back into develop', async () => {
  const dir = await freshRepo('gp-flow-finish-hotfix-')
  try {
    await withDevelop(dir)
    await run(dir, { kind: 'flow-start', flow: 'hotfix', branch: 'hotfix/1.2.1', base: 'main' })
    writeFileSync(join(dir, 'fix.txt'), 'fix\n')
    await runGit(dir, ['add', 'fix.txt'])
    await runGit(dir, ['commit', '-qm', 'fix: crash'])
    const fixHead = out(dir, ['rev-parse', 'HEAD'])

    const finished = await run(dir, {
      kind: 'flow-finish', flow: 'hotfix', branch: 'hotfix/1.2.1', target: 'main',
      strategy: 'merge', message: 'hotfix 1.2.1', deleteBranch: true, tag: 'v1.2.1',
    })
    expect(finished.ok, JSON.stringify(finished)).toBe(true)
    expect(snapshotOf(finished).branch, 'the hotfix back-merges into develop').toBe('develop')
    expect(out(dir, ['merge-base', '--is-ancestor', fixHead, 'main']) === '').toBe(true)
    expect(out(dir, ['merge-base', '--is-ancestor', fixHead, 'develop']) === '').toBe(true)
    expect(out(dir, ['rev-list', '-n', '1', 'v1.2.1']), 'the tag sits on main').toBe(out(dir, ['rev-parse', 'main']))
    expect(branchExists(dir, 'hotfix/1.2.1')).toBe(false)
    expect(clean(dir)).toBeTruthy()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('flow-finish refuses a taken tag before touching the branches', async () => {
  const dir = await freshRepo('gp-flow-finish-tag-')
  try {
    await withDevelop(dir)
    await run(dir, { kind: 'flow-start', flow: 'release', branch: 'release/1.2.0', base: 'develop' })
    writeFileSync(join(dir, 'bump.txt'), '1.2.0\n')
    await runGit(dir, ['add', 'bump.txt'])
    await runGit(dir, ['commit', '-qm', 'chore: 1.2.0'])
    await runGit(dir, ['tag', 'v1.2.0'])
    const developBefore = out(dir, ['rev-parse', 'develop'])
    const mainBefore = out(dir, ['rev-parse', 'main'])

    const refused = await run(dir, {
      kind: 'flow-finish', flow: 'release', branch: 'release/1.2.0', target: 'main',
      strategy: 'merge', message: 'release 1.2.0', deleteBranch: true, tag: 'v1.2.0',
    })
    expect(refused.ok).toBe(false)
    expect(failureOf(refused).code).toBe('tag-exists')
    expect(out(dir, ['rev-parse', 'develop']), 'nothing was integrated').toBe(developBefore)
    expect(out(dir, ['rev-parse', 'main'])).toBe(mainBefore)
    expect(branchExists(dir, 'release/1.2.0'), 'the flow branch is still there').toBeTruthy()
    expect(out(dir, ['rev-parse', '--abbrev-ref', 'HEAD']), 'the checkout did not move').toBe('release/1.2.0')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('a hotfix can finish on master when the checkout also keeps main', async () => {
  const dir = await freshRepo('gp-flow-finish-master-')
  try {
    await withDevelop(dir)
    await runGit(dir, ['branch', 'master'])
    await run(dir, { kind: 'flow-start', flow: 'hotfix', branch: 'hotfix/1.0.1', base: 'master' })
    writeFileSync(join(dir, 'fix-master.txt'), 'fix\n')
    await runGit(dir, ['add', 'fix-master.txt'])
    await runGit(dir, ['commit', '-qm', 'fix: on master'])
    const fixHead = out(dir, ['rev-parse', 'HEAD'])
    const mainBefore = out(dir, ['rev-parse', 'main'])

    const finished = await run(dir, {
      kind: 'flow-finish', flow: 'hotfix', branch: 'hotfix/1.0.1', target: 'master',
      strategy: 'merge', message: 'hotfix 1.0.1', deleteBranch: true, tag: 'v1.0.1',
    })
    expect(finished.ok, JSON.stringify(finished)).toBe(true)
    expect(snapshotOf(finished).branch).toBe('develop')
    expect(out(dir, ['merge-base', '--is-ancestor', fixHead, 'master']) === '', 'the chosen main line carries the fix').toBe(true)
    expect(out(dir, ['merge-base', '--is-ancestor', fixHead, 'develop']) === '', 'develop still gets the back-merge').toBe(true)
    expect(out(dir, ['rev-list', '-n', '1', 'v1.0.1']), 'the tag sits on the chosen line').toBe(out(dir, ['rev-parse', 'master']))
    expect(out(dir, ['rev-parse', 'main']), 'the other main line is untouched').toBe(mainBefore)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('flow-finish refuses a dirty work tree before touching anything', async () => {
  const dir = await freshRepo('gp-flow-finish-dirty-')
  try {
    await withDevelop(dir)
    await run(dir, { kind: 'flow-start', flow: 'feature', branch: 'feature/dirty', base: 'develop' })
    writeFileSync(join(dir, 'a.txt'), 'changed\n')
    const developBefore = out(dir, ['rev-parse', 'develop'])

    const refused = await run(dir, {
      kind: 'flow-finish', flow: 'feature', branch: 'feature/dirty', target: 'develop',
      strategy: 'merge', message: 'nope', deleteBranch: true,
    })
    expect(refused.ok).toBe(false)
    expect(failureOf(refused).code).toBe('local-changes-block')
    expect(out(dir, ['rev-parse', 'develop'])).toBe(developBefore)
    expect(branchExists(dir, 'feature/dirty')).toBeTruthy()
    expect(out(dir, ['rev-parse', '--abbrev-ref', 'HEAD']), 'the checkout did not move').toBe('feature/dirty')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('flow-finish (rebase) replays the feature onto develop and fast-forwards it', async () => {
  const dir = await freshRepo('gp-flow-finish-rebase-')
  try {
    await withDevelop(dir)
    await run(dir, { kind: 'flow-start', flow: 'feature', branch: 'feature/rebased', base: 'develop' })
    writeFileSync(join(dir, 'feature.txt'), 'feature\n')
    await runGit(dir, ['add', 'feature.txt'])
    await runGit(dir, ['commit', '-qm', 'feat: feature file'])
    const oldFeatureHead = out(dir, ['rev-parse', 'HEAD'])
    await runGit(dir, ['checkout', '-q', 'develop'])
    writeFileSync(join(dir, 'develop.txt'), 'develop\n')
    await runGit(dir, ['add', 'develop.txt'])
    await runGit(dir, ['commit', '-qm', 'feat: develop moved'])
    await runGit(dir, ['checkout', '-q', 'feature/rebased'])

    const finished = await run(dir, {
      kind: 'flow-finish', flow: 'feature', branch: 'feature/rebased', target: 'develop',
      strategy: 'rebase', message: 'finish rebased', deleteBranch: true,
    })
    expect(finished.ok, JSON.stringify(finished)).toBe(true)
    expect(out(dir, ['log', '-1', '--format=%s', 'develop']), 'develop ends on the replayed commit').toBe('feat: feature file')
    expect(out(dir, ['rev-parse', 'HEAD']), 'the feature commit was rewritten').not.toBe(oldFeatureHead)
    expect(branchExists(dir, 'feature/rebased'), 'the rebased branch is deleted').toBe(false)
    expect(clean(dir)).toBeTruthy()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('a conflicting feature finish aborts back to the pre-op checkout', async () => {
  const dir = await freshRepo('gp-flow-finish-conflict-')
  try {
    await withDevelop(dir)
    await run(dir, { kind: 'flow-start', flow: 'feature', branch: 'feature/clash', base: 'develop' })
    writeFileSync(join(dir, 'a.txt'), 'feature-version\n')
    await runGit(dir, ['add', 'a.txt'])
    await runGit(dir, ['commit', '-qm', 'feature: rewrite a'])
    const startHead = out(dir, ['rev-parse', 'HEAD'])
    await runGit(dir, ['checkout', '-q', 'develop'])
    writeFileSync(join(dir, 'a.txt'), 'develop-version\n')
    await runGit(dir, ['add', 'a.txt'])
    await runGit(dir, ['commit', '-qm', 'develop: rewrite a'])
    const developBefore = out(dir, ['rev-parse', 'develop'])
    await runGit(dir, ['checkout', '-q', 'feature/clash'])

    const conflicted = await run(dir, {
      kind: 'flow-finish', flow: 'feature', branch: 'feature/clash', target: 'develop',
      strategy: 'merge', message: 'clash', deleteBranch: true,
    })
    expect(conflicted.ok).toBe(false)
    expect(failureOf(conflicted).code).toBe('merge-conflict')
    expect(out(dir, ['rev-parse', 'develop']), 'develop is back to its pre-merge tip').toBe(developBefore)
    expect(out(dir, ['rev-parse', '--abbrev-ref', 'HEAD']), 'the checkout is back on the flow branch').toBe('feature/clash')
    expect(out(dir, ['rev-parse', 'HEAD']), 'the flow branch tip did not move').toBe(startHead)
    expect(midMerge(dir), 'no MERGE_HEAD survives the abort').toBe(false)
    expect(clean(dir), 'the work tree is clean again').toBeTruthy()
    expect(branchExists(dir, 'feature/clash')).toBeTruthy()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('flow-integrate merges develop into the feature branch and aborts a conflict', async () => {
  const dir = await freshRepo('gp-flow-integrate-')
  try {
    await withDevelop(dir)
    await run(dir, { kind: 'flow-start', flow: 'feature', branch: 'feature/dev', base: 'develop' })
    await runGit(dir, ['checkout', '-q', 'develop'])
    writeFileSync(join(dir, 'from-develop.txt'), 'x\n')
    await runGit(dir, ['add', 'from-develop.txt'])
    await runGit(dir, ['commit', '-qm', 'develop moves'])
    await runGit(dir, ['checkout', '-q', 'feature/dev'])

    const integrated = await run(dir, { kind: 'flow-integrate', develop: 'develop' })
    expect(integrated.ok, JSON.stringify(integrated)).toBe(true)
    expect(existsSync(join(dir, 'from-develop.txt')), 'develop\'s commit is in the feature branch').toBeTruthy()
    expect(clean(dir)).toBeTruthy()

    // Conflict: both sides rewrite the same line after the integration.
    await runGit(dir, ['checkout', '-q', 'develop'])
    writeFileSync(join(dir, 'a.txt'), 'develop-wins\n')
    await runGit(dir, ['add', 'a.txt'])
    await runGit(dir, ['commit', '-qm', 'develop rewrites a'])
    await runGit(dir, ['checkout', '-q', 'feature/dev'])
    writeFileSync(join(dir, 'a.txt'), 'feature-wins\n')
    await runGit(dir, ['add', 'a.txt'])
    await runGit(dir, ['commit', '-qm', 'feature rewrites a'])
    const before = out(dir, ['rev-parse', 'HEAD'])

    const conflicted = await run(dir, { kind: 'flow-integrate', develop: 'develop' })
    expect(conflicted.ok).toBe(false)
    expect(failureOf(conflicted).code).toBe('merge-conflict')
    expect(out(dir, ['rev-parse', 'HEAD']), 'the abort restored the feature tip').toBe(before)
    expect(midMerge(dir)).toBe(false)
    expect(clean(dir)).toBeTruthy()

    await runGit(dir, ['checkout', '-q', 'main'])
    const onMain = await run(dir, { kind: 'flow-integrate', develop: 'develop' })
    expect(onMain.ok).toBe(false)
    expect(failureOf(onMain).code, 'integration only applies on a feature branch').toBe('invalid-name')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('flow-finish can chain a release start from the updated develop', async () => {
  const dir = await freshRepo('gp-flow-finish-release-start-')
  const remote = mkdtempSync(join(tmpdir(), 'gp-flow-finish-release-start-bare-'))
  try {
    await runGit(remote, ['init', '-q', '--bare'])
    await withDevelop(dir)
    await runGit(dir, ['remote', 'add', 'origin', remote])
    await runGit(dir, ['push', '-q', 'origin', 'main', 'develop'])
    await run(dir, { kind: 'flow-start', flow: 'feature', branch: 'feature/next', base: 'develop' })
    writeFileSync(join(dir, 'next.txt'), 'next\n')
    await runGit(dir, ['add', 'next.txt'])
    await runGit(dir, ['commit', '-qm', 'feat: next'])
    const featureHead = out(dir, ['rev-parse', 'HEAD'])

    // A taken release name is refused before the integration moves develop.
    await runGit(dir, ['branch', 'release/9.9.9'])
    const developBefore = out(dir, ['rev-parse', 'develop'])
    const refused = await run(dir, {
      kind: 'flow-finish', flow: 'feature', branch: 'feature/next', target: 'develop',
      strategy: 'merge', message: 'finish next', deleteBranch: true, startRelease: 'release/9.9.9',
    })
    expect(refused.ok).toBe(false)
    expect(failureOf(refused).code).toBe('branch-exists')
    expect(out(dir, ['rev-parse', 'develop']), 'nothing was integrated').toBe(developBefore)
    expect(out(dir, ['rev-parse', '--abbrev-ref', 'HEAD']), 'the checkout did not move').toBe('feature/next')

    const finished = await run(dir, {
      kind: 'flow-finish', flow: 'feature', branch: 'feature/next', target: 'develop',
      strategy: 'merge', message: 'finish next', deleteBranch: true,
      startRelease: 'release/1.4.0', pushRemote: 'origin', releasePushRemote: 'origin',
    })
    expect(finished.ok, JSON.stringify(finished)).toBe(true)
    expect(snapshotOf(finished).branch, 'the finish ends on the chained release branch').toBe('release/1.4.0')
    expect(branchExists(dir, 'release/1.4.0')).toBeTruthy()
    expect(out(dir, ['rev-parse', 'release/1.4.0']), 'the release starts at the updated develop').toBe(out(dir, ['rev-parse', 'develop']))
    expect(out(dir, ['merge-base', '--is-ancestor', featureHead, 'release/1.4.0']) === '', 'the feature is in the release').toBeTruthy()
    expect(out(remote, ['rev-parse', 'refs/heads/release/1.4.0']), 'the new release branch is published by the same push').toBe(out(dir, ['rev-parse', 'release/1.4.0']))
    expect(out(dir, ['for-each-ref', '--format=%(upstream:short)', 'refs/heads/release/1.4.0']), 'the chained release tracks the branch it just published').toBe('origin/release/1.4.0')
    expect(out(remote, ['rev-parse', 'refs/heads/develop']), 'develop was pushed').toBe(out(dir, ['rev-parse', 'develop']))
    // The chained start is a feature-only decision.
    const wrongFlow = await run(dir, {
      kind: 'flow-finish', flow: 'release', branch: 'release/1.4.0', target: 'main',
      strategy: 'merge', message: 'nope', tag: '1.4.0', startRelease: 'release/1.5.0',
    })
    expect(wrongFlow.ok).toBe(false)
    expect(failureOf(wrongFlow).code).toBe('invalid-name')
    const orphanPush = await run(dir, {
      kind: 'flow-finish', flow: 'release', branch: 'release/1.4.0', target: 'main',
      strategy: 'merge', message: 'nope', releasePushRemote: 'origin',
    })
    expect(orphanPush.ok).toBe(false)
    expect(failureOf(orphanPush).code, 'a release push without a chained release start is refused').toBe('invalid-name')
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(remote, { recursive: true, force: true })
  }
})

it('flow-finish creates a remote branch that did not exist yet', async () => {
  const dir = await freshRepo('gp-flow-finish-missing-remote-')
  const remote = mkdtempSync(join(tmpdir(), 'gp-flow-finish-missing-remote-bare-'))
  try {
    await runGit(remote, ['init', '-q', '--bare'])
    await withDevelop(dir)
    await runGit(dir, ['remote', 'add', 'origin', remote])
    // Only the main line exists on the remote; develop is local-only for now.
    await runGit(dir, ['push', '-q', 'origin', 'main'])
    await run(dir, { kind: 'flow-start', flow: 'feature', branch: 'feature/new-remote', base: 'develop' })
    writeFileSync(join(dir, 'new-remote.txt'), 'x\n')
    await runGit(dir, ['add', 'new-remote.txt'])
    await runGit(dir, ['commit', '-qm', 'feat: new remote'])

    const finished = await run(dir, {
      kind: 'flow-finish', flow: 'feature', branch: 'feature/new-remote', target: 'develop',
      strategy: 'merge', message: 'finish new remote', deleteBranch: true, pushRemote: 'origin',
    })
    expect(finished.ok, JSON.stringify(finished)).toBe(true)
    expect(out(remote, ['rev-parse', 'refs/heads/develop']), 'the push created the missing remote develop branch').toBe(out(dir, ['rev-parse', 'develop']))
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(remote, { recursive: true, force: true })
  }
})

it('flow-finish deletes the remote branch and pushes the target to the configured remote', async () => {
  const dir = await freshRepo('gp-flow-remote-')
  const remote = mkdtempSync(join(tmpdir(), 'gp-flow-remote-bare-'))
  try {
    await runGit(remote, ['init', '-q', '--bare'])
    await withDevelop(dir)
    await runGit(dir, ['remote', 'add', 'origin', remote])
    await runGit(dir, ['push', '-q', 'origin', 'main', 'develop'])
    await run(dir, { kind: 'flow-start', flow: 'feature', branch: 'feature/pushed', base: 'develop' })
    writeFileSync(join(dir, 'p.txt'), 'p\n')
    await runGit(dir, ['add', 'p.txt'])
    await runGit(dir, ['commit', '-qm', 'feat: push me'])
    await runGit(dir, ['push', '-q', '-u', 'origin', 'feature/pushed'])

    const finished = await run(dir, {
      kind: 'flow-finish', flow: 'feature', branch: 'feature/pushed', target: 'develop',
      strategy: 'merge', message: 'finish pushed', deleteBranch: true, deleteRemote: true, pushRemote: 'origin',
    })
    expect(finished.ok, JSON.stringify(finished)).toBe(true)
    expect(branchExists(dir, 'feature/pushed')).toBe(false)
    expect(out(remote, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split('\n').includes('feature/pushed'), 'the remote branch is gone').toBe(false)
    expect(out(remote, ['rev-parse', 'refs/heads/develop']), 'the target was pushed').toBe(out(dir, ['rev-parse', 'develop']))

    const unknownRemote = await run(dir, { kind: 'flow-start', flow: 'feature', branch: 'feature/again', base: 'develop' })
    expect(unknownRemote.ok).toBe(true)
    const refusedPush = await run(dir, {
      kind: 'flow-finish', flow: 'feature', branch: 'feature/again', target: 'develop',
      strategy: 'merge', message: 'again', deleteBranch: false, pushRemote: 'nope',
    })
    expect(refusedPush.ok).toBe(false)
    expect(failureOf(refusedPush).code, 'an unconfigured remote is refused before the integration').toBe('invalid-name')

    // A release publishes both branches it moved: the tagged main line and the
    // develop it was merged back into.
    await run(dir, { kind: 'flow-start', flow: 'release', branch: 'release/1.3.0', base: 'develop' })
    writeFileSync(join(dir, 'rel.txt'), '1.3.0\n')
    await runGit(dir, ['add', 'rel.txt'])
    await runGit(dir, ['commit', '-qm', 'chore: 1.3.0'])
    const released = await run(dir, {
      kind: 'flow-finish', flow: 'release', branch: 'release/1.3.0', target: 'main',
      strategy: 'merge', message: 'release 1.3.0', deleteBranch: true, tag: 'v1.3.0', pushRemote: 'origin',
    })
    expect(released.ok, JSON.stringify(released)).toBe(true)
    expect(out(remote, ['rev-parse', 'refs/heads/main']), 'the main line was pushed').toBe(out(dir, ['rev-parse', 'main']))
    expect(out(remote, ['rev-parse', 'refs/heads/develop']), 'the develop back-merge was pushed').toBe(out(dir, ['rev-parse', 'develop']))
    expect(out(remote, ['cat-file', '-t', 'refs/tags/v1.3.0']), 'the release tag was pushed as annotated tag').toBe('tag')
    expect(out(remote, ['rev-parse', 'refs/tags/v1.3.0^{}']), 'the remote tag points at the local tag target').toBe(out(dir, ['rev-parse', 'refs/tags/v1.3.0^{}']))
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(remote, { recursive: true, force: true })
  }
})

it('flow-finish host enforces tags, strategy and force-delete invariants', async () => {
  const dir = await freshRepo('gp-flow-finish-invariants-')
  try {
    await withDevelop(dir)
    await run(dir, { kind: 'flow-start', flow: 'release', branch: 'release/1.5.0', base: 'develop' })
    writeFileSync(join(dir, 'release-invariant.txt'), 'release\n')
    await runGit(dir, ['add', 'release-invariant.txt'])
    await runGit(dir, ['commit', '-qm', 'release invariant'])

    const emptyTag = await run(dir, {
      kind: 'flow-finish', flow: 'release', branch: 'release/1.5.0', target: 'main',
      strategy: 'merge', message: 'release invariant', deleteBranch: false, tag: '',
    })
    expect(emptyTag.ok).toBe(false)
    expect(failureOf(emptyTag).code).toBe('invalid-name')

    const releaseRebase = await run(dir, {
      kind: 'flow-finish', flow: 'release', branch: 'release/1.5.0', target: 'main',
      strategy: 'rebase', message: 'release invariant', deleteBranch: false, tag: 'v1.5.0',
    })
    expect(releaseRebase.ok).toBe(false)
    expect(failureOf(releaseRebase).code).toBe('invalid-name')

    await run(dir, { kind: 'flow-start', flow: 'feature', branch: 'feature/force', base: 'develop' })
    writeFileSync(join(dir, 'force.txt'), 'force\n')
    await runGit(dir, ['add', 'force.txt'])
    await runGit(dir, ['commit', '-qm', 'force invariant'])
    const forceOnMerge = await run(dir, {
      kind: 'flow-finish', flow: 'feature', branch: 'feature/force', target: 'develop',
      strategy: 'merge', message: 'force invariant', deleteBranch: true, forceDelete: true,
    })
    expect(forceOnMerge.ok).toBe(false)
    expect(failureOf(forceOnMerge).code).toBe('invalid-name')

    const customDevelop = await run(dir, { kind: 'flow-integrate', develop: 'main' })
    expect(customDevelop.ok).toBe(false)
    expect(failureOf(customDevelop).code).toBe('invalid-name')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('flow-finish refuses deleting an upstream that advanced remotely', async () => {
  const dir = await freshRepo('gp-flow-remote-advanced-')
  const remote = mkdtempSync(join(tmpdir(), 'gp-flow-remote-advanced-bare-'))
  const collaborator = mkdtempSync(join(tmpdir(), 'gp-flow-remote-advanced-collab-'))
  try {
    await runGit(remote, ['init', '-q', '--bare'])
    await withDevelop(dir)
    await runGit(dir, ['remote', 'add', 'origin', remote])
    await runGit(dir, ['push', '-q', 'origin', 'main', 'develop'])
    await run(dir, { kind: 'flow-start', flow: 'feature', branch: 'feature/advanced', base: 'develop', pushRemote: 'origin' })
    writeFileSync(join(dir, 'advanced.txt'), 'a\n')
    await runGit(dir, ['add', 'advanced.txt'])
    await runGit(dir, ['commit', '-qm', 'feature A'])
    await runGit(dir, ['push', '-q', '-u', 'origin', 'feature/advanced'])

    await runGit(collaborator, ['clone', '-q', remote, '.'])
    await runGit(collaborator, ['checkout', '-q', 'feature/advanced'])
    await runGit(collaborator, ['config', 'user.email', 'collab@t.co'])
    await runGit(collaborator, ['config', 'user.name', 'Collaborator'])
    writeFileSync(join(collaborator, 'collaborator.txt'), 'b\n')
    await runGit(collaborator, ['add', 'collaborator.txt'])
    await runGit(collaborator, ['commit', '-qm', 'feature B'])
    await runGit(collaborator, ['push', '-q', 'origin', 'feature/advanced'])
    // Fetch the remote tip so the local object database has it: otherwise the
    // unfetched-object probe refuses first and the ancestor rule never runs.
    await runGit(dir, ['fetch', '-q', 'origin'])

    const developBefore = out(dir, ['rev-parse', 'develop'])
    const finished = await run(dir, {
      kind: 'flow-finish', flow: 'feature', branch: 'feature/advanced', target: 'develop',
      strategy: 'merge', message: 'finish advanced', deleteBranch: true, deleteRemote: true,
    })
    expect(finished.ok, JSON.stringify(finished)).toBe(false)
    expect(failureOf(finished).code, JSON.stringify(finished)).toBe('upstream-ahead')
    expect(out(dir, ['rev-parse', 'develop']), 'the target did not move').toBe(developBefore)
    expect(branchExists(dir, 'feature/advanced'), 'the local flow branch remains available').toBeTruthy()
    expect(out(remote, ['rev-parse', 'refs/heads/feature/advanced']), 'the advanced remote branch remains intact').toBe(out(collaborator, ['rev-parse', 'HEAD']))
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(remote, { recursive: true, force: true })
    rmSync(collaborator, { recursive: true, force: true })
  }
})

it('flow-finish deletes a remote upstream that is behind the local flow branch', async () => {
  const dir = await freshRepo('gp-flow-local-ahead-')
  const remote = mkdtempSync(join(tmpdir(), 'gp-flow-local-ahead-bare-'))
  try {
    await runGit(remote, ['init', '-q', '--bare'])
    await withDevelop(dir)
    await runGit(dir, ['remote', 'add', 'origin', remote])
    await runGit(dir, ['push', '-q', 'origin', 'main', 'develop'])
    const started = await run(dir, { kind: 'flow-start', flow: 'feature', branch: 'feature/local-ahead', base: 'develop', pushRemote: 'origin' })
    expect(started.ok, JSON.stringify(started)).toBe(true)
    writeFileSync(join(dir, 'local.txt'), 'local\n')
    await runGit(dir, ['add', 'local.txt'])
    await runGit(dir, ['commit', '-qm', 'local work'])
    const localTip = out(dir, ['rev-parse', 'feature/local-ahead'])
    expect(out(remote, ['rev-parse', 'refs/heads/feature/local-ahead']), 'the local branch is ahead of its upstream').not.toBe(localTip)

    const finished = await run(dir, {
      kind: 'flow-finish', flow: 'feature', branch: 'feature/local-ahead', target: 'develop',
      strategy: 'merge', message: 'finish local ahead', deleteBranch: true, deleteRemote: true, pushRemote: 'origin',
    })
    expect(finished.ok, JSON.stringify(finished)).toBe(true)
    expect(remoteBranchExists(remote, 'feature/local-ahead'), 'the behind upstream was deleted').toBe(false)
    expect(out(remote, ['rev-parse', 'refs/heads/develop']), 'the merged develop was pushed').toBe(out(dir, ['rev-parse', 'develop']))
    expect(() => out(dir, ['merge-base', '--is-ancestor', localTip, 'develop']), 'the integration contains the local commits').not.toThrow()
    expect(branchExists(dir, 'feature/local-ahead'), 'the local flow branch was deleted').toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(remote, { recursive: true, force: true })
  }
})

it('flow-finish refuses deleting a remote upstream that diverged from the local branch', async () => {
  const dir = await freshRepo('gp-flow-diverged-')
  const remote = mkdtempSync(join(tmpdir(), 'gp-flow-diverged-bare-'))
  const collaborator = mkdtempSync(join(tmpdir(), 'gp-flow-diverged-collab-'))
  try {
    await runGit(remote, ['init', '-q', '--bare'])
    await withDevelop(dir)
    await runGit(dir, ['remote', 'add', 'origin', remote])
    await runGit(dir, ['push', '-q', 'origin', 'main', 'develop'])
    await run(dir, { kind: 'flow-start', flow: 'feature', branch: 'feature/diverged', base: 'develop', pushRemote: 'origin' })
    writeFileSync(join(dir, 'local.txt'), 'local\n')
    await runGit(dir, ['add', 'local.txt'])
    await runGit(dir, ['commit', '-qm', 'local work'])

    await runGit(collaborator, ['clone', '-q', remote, '.'])
    await runGit(collaborator, ['config', 'user.email', 'collab@t.co'])
    await runGit(collaborator, ['config', 'user.name', 'Collaborator'])
    await runGit(collaborator, ['checkout', '-q', '-B', 'feature/diverged', 'origin/feature/diverged'])
    writeFileSync(join(collaborator, 'collaborator.txt'), 'remote\n')
    await runGit(collaborator, ['add', 'collaborator.txt'])
    await runGit(collaborator, ['commit', '-qm', 'remote work'])
    await runGit(collaborator, ['push', '-q', 'origin', 'feature/diverged'])
    // Fetch the remote tip so the divergence is compared locally; an unfetched
    // tip would stop at the object probe instead.
    await runGit(dir, ['fetch', '-q', 'origin'])

    const developBefore = out(dir, ['rev-parse', 'develop'])
    const finished = await run(dir, {
      kind: 'flow-finish', flow: 'feature', branch: 'feature/diverged', target: 'develop',
      strategy: 'merge', message: 'finish diverged', deleteBranch: true, deleteRemote: true,
    })
    expect(finished.ok, JSON.stringify(finished)).toBe(false)
    expect(failureOf(finished).code, JSON.stringify(finished)).toBe('upstream-ahead')
    expect(out(dir, ['rev-parse', 'develop']), 'the target did not move').toBe(developBefore)
    expect(branchExists(dir, 'feature/diverged'), 'the local flow branch remains available').toBeTruthy()
    expect(out(remote, ['rev-parse', 'refs/heads/feature/diverged']), 'the diverged remote branch remains intact').toBe(out(collaborator, ['rev-parse', 'HEAD']))
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(remote, { recursive: true, force: true })
    rmSync(collaborator, { recursive: true, force: true })
  }
})

it('flow-finish refuses deleting an upstream that no longer exists remotely', async () => {
  const dir = await freshRepo('gp-flow-upstream-gone-')
  const remote = mkdtempSync(join(tmpdir(), 'gp-flow-upstream-gone-bare-'))
  try {
    await runGit(remote, ['init', '-q', '--bare'])
    await withDevelop(dir)
    await runGit(dir, ['remote', 'add', 'origin', remote])
    await runGit(dir, ['push', '-q', 'origin', 'main', 'develop'])
    await run(dir, { kind: 'flow-start', flow: 'feature', branch: 'feature/gone', base: 'develop', pushRemote: 'origin' })
    writeFileSync(join(dir, 'local.txt'), 'local\n')
    await runGit(dir, ['add', 'local.txt'])
    await runGit(dir, ['commit', '-qm', 'local work'])
    // Delete the remote branch behind the checkout's back. The branch's
    // tracking config survives, so the finish still resolves the upstream it
    // was asked to delete and must refuse instead of guessing.
    await runGit(dir, ['push', '-q', 'origin', '--delete', 'feature/gone'])

    const developBefore = out(dir, ['rev-parse', 'develop'])
    const finished = await run(dir, {
      kind: 'flow-finish', flow: 'feature', branch: 'feature/gone', target: 'develop',
      strategy: 'merge', message: 'finish gone', deleteBranch: true, deleteRemote: true,
    })
    expect(finished.ok, JSON.stringify(finished)).toBe(false)
    expect(failureOf(finished).code, JSON.stringify(finished)).toBe('flow-upstream-missing')
    expect(out(dir, ['rev-parse', 'develop']), 'the target did not move').toBe(developBefore)
    expect(branchExists(dir, 'feature/gone'), 'the local flow branch remains available').toBeTruthy()
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(remote, { recursive: true, force: true })
  }
})

it('flow-finish reports upstream-changed when the remote moves before the delete', async () => {
  const dir = await freshRepo('gp-flow-lease-')
  const remote = mkdtempSync(join(tmpdir(), 'gp-flow-lease-bare-'))
  try {
    await runGit(remote, ['init', '-q', '--bare'])
    await withDevelop(dir)
    await runGit(dir, ['remote', 'add', 'origin', remote])
    await runGit(dir, ['push', '-q', 'origin', 'main', 'develop'])
    await run(dir, { kind: 'flow-start', flow: 'feature', branch: 'feature/lease', base: 'develop', pushRemote: 'origin' })
    writeFileSync(join(dir, 'local.txt'), 'local\n')
    await runGit(dir, ['add', 'local.txt'])
    await runGit(dir, ['commit', '-qm', 'local work'])
    const localTip = out(dir, ['rev-parse', 'feature/lease'])

    // The finish reads the upstream twice: once in the precheck and once right
    // before deleting it. The second read reports a moved ref, which is the
    // lease/CAS race the finish must report as `flow-partial`.
    const base = gitRunner()
    let probes = 0
    const runner: GitRunner = {
      run: async (argv, options) => {
        if (argv[1] === 'ls-remote' && argv[argv.length - 1] === 'refs/heads/feature/lease') {
          probes += 1
          if (probes === 2) {
            return { exitCode: 0, stdout: `${'f'.repeat(40)}\trefs/heads/feature/lease\n`, stderr: '', cancelled: false, timedOut: false, stdoutLossy: false }
          }
        }
        return base.run(argv, options)
      },
    }
    const finished = await runFlowAction(depsAt(dir, runner), DEFAULT_CONFIG, {
      sessionId: SID,
      action: {
        kind: 'flow-finish', flow: 'feature', branch: 'feature/lease', target: 'develop',
        strategy: 'merge', message: 'finish lease', deleteBranch: true, deleteRemote: true, pushRemote: 'origin',
      },
    })
    expect(finished.ok, JSON.stringify(finished)).toBe(false)
    // The integration already ran, so the code is the honest `flow-partial`;
    // the reason names the lease race.
    expect(failureOf(finished).code, JSON.stringify(finished)).toBe('flow-partial')
    expect(failureOf(finished).message ?? '').toMatch(/remote upstream changed/)
    expect(() => out(dir, ['merge-base', '--is-ancestor', localTip, 'develop']), 'the integration completed before the race').not.toThrow()
    expect(out(remote, ['rev-parse', 'refs/heads/develop']), 'the merged develop was pushed').toBe(out(dir, ['rev-parse', 'develop']))
    expect(branchExists(dir, 'feature/lease'), 'the local branch is kept after a partial finish').toBeTruthy()
    expect(remoteBranchExists(remote, 'feature/lease'), 'the remote branch is kept after a partial finish').toBeTruthy()
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(remote, { recursive: true, force: true })
  }
})

it('flow-finish deletes a local branch whose upstream is behind the merge', async () => {
  const dir = await freshRepo('gp-flow-keep-remote-')
  const remote = mkdtempSync(join(tmpdir(), 'gp-flow-keep-remote-bare-'))
  try {
    await runGit(remote, ['init', '-q', '--bare'])
    await withDevelop(dir)
    await runGit(dir, ['remote', 'add', 'origin', remote])
    await runGit(dir, ['push', '-q', 'origin', 'main', 'develop'])
    await run(dir, { kind: 'flow-start', flow: 'feature', branch: 'feature/keep-remote', base: 'develop', pushRemote: 'origin' })
    writeFileSync(join(dir, 'local.txt'), 'local\n')
    await runGit(dir, ['add', 'local.txt'])
    await runGit(dir, ['commit', '-qm', 'local work'])
    const remoteTip = out(remote, ['rev-parse', 'refs/heads/feature/keep-remote'])

    const finished = await run(dir, {
      kind: 'flow-finish', flow: 'feature', branch: 'feature/keep-remote', target: 'develop',
      strategy: 'merge', message: 'finish keep remote', deleteBranch: true, deleteRemote: false, pushRemote: 'origin',
    })
    expect(finished.ok, JSON.stringify(finished)).toBe(true)
    expect(branchExists(dir, 'feature/keep-remote'), 'the merged local branch was deleted').toBe(false)
    expect(out(remote, ['rev-parse', 'refs/heads/feature/keep-remote']), 'the kept upstream is untouched').toBe(remoteTip)
    expect(out(remote, ['rev-parse', 'refs/heads/develop']), 'the merged develop was pushed').toBe(out(dir, ['rev-parse', 'develop']))
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(remote, { recursive: true, force: true })
  }
})

it('concurrent flow actions on one repository are rejected while the first runs', async () => {
  const dir = await freshRepo('gp-flow-lock-')
  let enteredResolve: () => void = () => {}
  const entered = new Promise<void>((resolve) => { enteredResolve = resolve })
  let releaseResolve: () => void = () => {}
  const release = new Promise<void>((resolve) => { releaseResolve = resolve })
  const base = gitRunner()
  let blocked = false
  const runner: GitRunner = {
    run: async (argv, options) => {
      if (!blocked && argv[1] === 'checkout' && argv[2] === '-b') {
        blocked = true
        enteredResolve()
        await release
      }
      return base.run(argv, options)
    },
  }
  try {
    const first = runFlowAction(depsAt(dir, runner), DEFAULT_CONFIG, {
      sessionId: SID,
      action: { kind: 'flow-start', flow: 'feature', branch: 'feature/one', base: 'main' },
    })
    await entered
    const second = await runFlowAction(depsAt(dir), DEFAULT_CONFIG, {
      sessionId: SID,
      action: { kind: 'flow-start', flow: 'feature', branch: 'feature/two', base: 'main' },
    })
    expect(second.ok).toBe(false)
    expect(failureOf(second).code).toBe('operation-in-progress')
    releaseResolve()
    const started = await first
    expect(started.ok, JSON.stringify(started)).toBe(true)
    expect(branchExists(dir, 'feature/one')).toBeTruthy()
    expect(branchExists(dir, 'feature/two')).toBe(false)
  } finally {
    releaseResolve()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('flow-start preserves local and remote state when a push result is uncertain', async () => {
  const dir = await freshRepo('gp-flow-start-unknown-')
  const remote = mkdtempSync(join(tmpdir(), 'gp-flow-start-unknown-bare-'))
  try {
    await runGit(remote, ['init', '-q', '--bare'])
    await withDevelop(dir)
    await runGit(dir, ['remote', 'add', 'origin', remote])
    await runGit(dir, ['checkout', '-q', '-b', 'remote-seed', 'develop'])
    writeFileSync(join(dir, 'remote-seed.txt'), 'remote\n')
    await runGit(dir, ['add', 'remote-seed.txt'])
    await runGit(dir, ['commit', '-qm', 'remote seed'])
    await runGit(dir, ['push', '-q', 'origin', 'remote-seed:refs/heads/feature/orphan'])
    await runGit(dir, ['checkout', '-q', 'main'])

    const started = await run(dir, {
      kind: 'flow-start', flow: 'feature', branch: 'feature/orphan', base: 'develop', pushRemote: 'origin',
    })
    expect(started.ok).toBe(false)
    expect(failureOf(started).code).toBe('flow-partial')
    expect(branchExists(dir, 'feature/orphan'), 'the local branch remains for inspection').toBeTruthy()
    expect(branchExists(remote, 'feature/orphan') || out(remote, ['show-ref', '--verify', '--quiet', 'refs/heads/feature/orphan']) === '', 'the remote branch remains intact').toBeTruthy()
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(remote, { recursive: true, force: true })
  }
})

it('release finish can resume after integration and tag but push failure', async () => {
  const dir = await freshRepo('gp-flow-resume-')
  const remote = mkdtempSync(join(tmpdir(), 'gp-flow-resume-bare-'))
  const collaborator = mkdtempSync(join(tmpdir(), 'gp-flow-resume-collab-'))
  try {
    await runGit(remote, ['init', '-q', '--bare'])
    await withDevelop(dir)
    await runGit(dir, ['remote', 'add', 'origin', remote])
    await runGit(dir, ['push', '-q', 'origin', 'main', 'develop'])
    await run(dir, { kind: 'flow-start', flow: 'release', branch: 'release/2.0.0', base: 'develop' })
    writeFileSync(join(dir, 'release.txt'), '2.0.0\n')
    await runGit(dir, ['add', 'release.txt'])
    await runGit(dir, ['commit', '-qm', 'release 2.0.0'])

    await runGit(collaborator, ['clone', '-q', remote, '.'])
    await runGit(collaborator, ['checkout', '-q', 'main'])
    await runGit(collaborator, ['config', 'user.email', 'collab@t.co'])
    await runGit(collaborator, ['config', 'user.name', 'Collaborator'])
    writeFileSync(join(collaborator, 'remote.txt'), 'remote\n')
    await runGit(collaborator, ['add', 'remote.txt'])
    await runGit(collaborator, ['commit', '-qm', 'remote main moved'])
    const baseRunner = gitRunner()
    const racingRunner: GitRunner = {
      run: async (argv, options) => {
        if (argv[1] === 'push' && argv.includes('refs/heads/main:refs/heads/main')) {
          await runGit(collaborator, ['push', '-q', 'origin', 'main'])
        }
        return baseRunner.run(argv, options)
      },
    }

    const partialFinish = await runFlowAction(depsAt(dir, racingRunner), DEFAULT_CONFIG, { sessionId: SID, action: {
      kind: 'flow-finish', flow: 'release', branch: 'release/2.0.0', target: 'main',
      strategy: 'merge', message: 'release 2.0.0', deleteBranch: true, tag: 'v2.0.0', pushRemote: 'origin',
    } })
    expect(partialFinish.ok).toBe(false)
    expect(failureOf(partialFinish).code).toBe('flow-partial')
    expect(tagExists(dir, 'v2.0.0')).toBeTruthy()
    expect(branchExists(dir, 'release/2.0.0')).toBeTruthy()

    const resumed = await run(dir, {
      kind: 'flow-finish', flow: 'release', branch: 'release/2.0.0', target: 'main',
      strategy: 'merge', message: 'release 2.0.0', deleteBranch: true, tag: 'v2.0.0',
    })
    expect(resumed.ok, JSON.stringify(resumed)).toBe(true)
    expect(branchExists(dir, 'release/2.0.0')).toBe(false)
    expect(out(dir, ['rev-parse', 'refs/tags/v2.0.0^{}'])).toBe(out(dir, ['rev-parse', 'main']))
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(remote, { recursive: true, force: true })
    rmSync(collaborator, { recursive: true, force: true })
  }
})

it('flow-finish rejects a remote target that is ahead before integrating', async () => {
  const dir = await freshRepo('gp-flow-target-ahead-')
  const remote = mkdtempSync(join(tmpdir(), 'gp-flow-target-ahead-bare-'))
  const collaborator = mkdtempSync(join(tmpdir(), 'gp-flow-target-ahead-collab-'))
  try {
    await runGit(remote, ['init', '-q', '--bare'])
    await withDevelop(dir)
    await runGit(dir, ['remote', 'add', 'origin', remote])
    await runGit(dir, ['push', '-q', 'origin', 'main', 'develop'])
    await runGit(collaborator, ['clone', '-q', remote, '.'])
    await runGit(collaborator, ['checkout', '-q', 'develop'])
    await runGit(collaborator, ['config', 'user.email', 'collab@t.co'])
    await runGit(collaborator, ['config', 'user.name', 'Collaborator'])
    writeFileSync(join(collaborator, 'ahead.txt'), 'remote ahead\n')
    await runGit(collaborator, ['add', 'ahead.txt'])
    await runGit(collaborator, ['commit', '-qm', 'remote develop moved'])
    await runGit(collaborator, ['push', '-q', 'origin', 'develop'])

    await run(dir, { kind: 'flow-start', flow: 'feature', branch: 'feature/target-ahead', base: 'develop' })
    writeFileSync(join(dir, 'feature.txt'), 'feature\n')
    await runGit(dir, ['add', 'feature.txt'])
    await runGit(dir, ['commit', '-qm', 'feature target ahead'])
    const developBefore = out(dir, ['rev-parse', 'develop'])
    const finished = await run(dir, {
      kind: 'flow-finish', flow: 'feature', branch: 'feature/target-ahead', target: 'develop',
      strategy: 'merge', message: 'finish target ahead', deleteBranch: true, pushRemote: 'origin',
    })
    expect(finished.ok).toBe(false)
    expect(failureOf(finished).code).toBe('push-rejected')
    expect(out(dir, ['rev-parse', 'develop'])).toBe(developBefore)
    expect(out(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('feature/target-ahead')
    expect(branchExists(dir, 'feature/target-ahead')).toBeTruthy()
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(remote, { recursive: true, force: true })
    rmSync(collaborator, { recursive: true, force: true })
  }
})

it('feature finish can resume after a chained release push failure', async () => {
  const dir = await freshRepo('gp-flow-chain-resume-')
  const remote = mkdtempSync(join(tmpdir(), 'gp-flow-chain-resume-bare-'))
  try {
    await runGit(remote, ['init', '-q', '--bare'])
    await withDevelop(dir)
    await runGit(dir, ['remote', 'add', 'origin', remote])
    await runGit(dir, ['push', '-q', 'origin', 'main', 'develop'])
    await runGit(dir, ['checkout', '-q', '-b', 'release-seed', 'main'])
    writeFileSync(join(dir, 'seed.txt'), 'seed\n')
    await runGit(dir, ['add', 'seed.txt'])
    await runGit(dir, ['commit', '-qm', 'remote release seed'])
    await runGit(dir, ['push', '-q', 'origin', 'release-seed:refs/heads/release/3.0.0'])
    await runGit(dir, ['checkout', '-q', 'main'])

    await run(dir, { kind: 'flow-start', flow: 'feature', branch: 'feature/chain-resume', base: 'develop' })
    writeFileSync(join(dir, 'feature.txt'), 'feature\n')
    await runGit(dir, ['add', 'feature.txt'])
    await runGit(dir, ['commit', '-qm', 'feature chain resume'])
    const partialFinish = await run(dir, {
      kind: 'flow-finish', flow: 'feature', branch: 'feature/chain-resume', target: 'develop',
      strategy: 'merge', message: 'finish chain resume', deleteBranch: true,
      startRelease: 'release/3.0.0', pushRemote: 'origin', releasePushRemote: 'origin',
    })
    expect(partialFinish.ok).toBe(false)
    expect(failureOf(partialFinish).code).toBe('flow-partial')
    expect(branchExists(dir, 'release/3.0.0')).toBeTruthy()
    expect(branchExists(dir, 'feature/chain-resume')).toBeTruthy()

    const resumed = await run(dir, {
      kind: 'flow-finish', flow: 'feature', branch: 'feature/chain-resume', target: 'develop',
      strategy: 'merge', message: 'finish chain resume', deleteBranch: true,
      startRelease: 'release/3.0.0',
    })
    expect(resumed.ok, JSON.stringify(resumed)).toBe(true)
    expect(snapshotOf(resumed).branch).toBe('release/3.0.0')
    expect(branchExists(dir, 'feature/chain-resume')).toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(remote, { recursive: true, force: true })
  }
})

it('flow-finish does not resume from a lightweight tag', async () => {
  const dir = await freshRepo('gp-flow-lightweight-tag-')
  try {
    await withDevelop(dir)
    await run(dir, { kind: 'flow-start', flow: 'release', branch: 'release/3.1.0', base: 'develop' })
    await runGit(dir, ['tag', 'v3.1.0', 'main'])
    const refused = await run(dir, {
      kind: 'flow-finish', flow: 'release', branch: 'release/3.1.0', target: 'main',
      strategy: 'merge', message: 'release 3.1.0', deleteBranch: true, tag: 'v3.1.0',
    })
    expect(refused.ok).toBe(false)
    expect(failureOf(refused).code).toBe('tag-exists')
    expect(branchExists(dir, 'release/3.1.0')).toBeTruthy()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── flow-start with `worktree`: the branch lands in the pool ────────────────

it('flow-start with worktree builds the branch under .agents/worktrees and leaves this checkout alone', async () => {
  const dir = await freshRepo('gp-flow-wt-')
  try {
    const mainHead = out(dir, ['rev-parse', 'HEAD'])
    const started = await run(dir, {
      kind: 'flow-start', flow: 'feature', branch: 'feature/login', base: 'main', worktree: true,
    })
    expect(started.ok, JSON.stringify(started)).toBe(true)

    // The checkout the panel sits in never moves: same branch, same commit.
    expect(out(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('main')
    expect(out(dir, ['rev-parse', 'HEAD'])).toBe(mainHead)
    expect(clean(dir), 'the pool keeps itself out of the status').toBe(true)
    expect(branchExists(dir, 'develop'), 'the first feature start still creates develop').toBeTruthy()

    // The branch name is the directory, verbatim — dsh's own worktree service
    // resolves `feature/login` to the same path.
    const checkout = join(dir, '.agents', 'worktrees', 'feature', 'login')
    expect(existsSync(join(checkout, '.git')), `expected a checkout at ${checkout}`).toBeTruthy()
    expect(out(checkout, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('feature/login')
    expect(out(checkout, ['rev-parse', 'HEAD']), 'the worktree starts at the chosen base').toBe(mainHead)
    expect(out(checkout, ['rev-parse', 'develop']), 'develop is visible from the new checkout').toBe(mainHead)
    expect(out(checkout, ['status', '--porcelain']), 'the new checkout is clean').toBe('')
    expect(out(dir, ['status', '--porcelain']), 'no `.agents/` line appears in the root status').toBe('')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('a worktree start that cannot publish rolls the checkout, branch and develop back', async () => {
  const dir = await freshRepo('gp-flow-wt-push-')
  const remote = mkdtempSync(join(tmpdir(), 'gp-flow-wt-push-bare-'))
  try {
    await runGit(remote, ['init', '-q', '--bare'])
    await runGit(dir, ['remote', 'add', 'origin', remote])
    // The publish is refused by the server while `ls-remote` still answers and
    // reports no branch: the safe case where the local rollback cannot leave an
    // orphan remote ref behind. No `develop` exists yet, so this start creates
    // one and has to take that back too.
    const hook = join(remote, 'hooks', 'pre-receive')
    writeFileSync(hook, '#!/bin/sh\nexit 1\n')
    chmodSync(hook, 0o755)
    const mainHead = out(dir, ['rev-parse', 'HEAD'])

    const started = await run(dir, {
      kind: 'flow-start', flow: 'feature', branch: 'feature/pushed', base: 'main', pushRemote: 'origin', worktree: true,
    })
    expect(started.ok, JSON.stringify(started)).toBe(false)
    expect(failureOf(started).code, 'the remote answered, so nothing is left half-published').not.toBe('flow-partial')
    expect(branchExists(dir, 'feature/pushed'), 'the branch this start created is gone').toBe(false)
    expect(branchExists(dir, 'develop'), 'the develop this start created is gone').toBe(false)
    expect(existsSync(join(dir, '.agents', 'worktrees', 'feature', 'pushed')), 'the checkout is removed').toBe(false)
    expect(out(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('main')
    expect(out(dir, ['rev-parse', 'HEAD'])).toBe(mainHead)
    expect(clean(dir), 'the repository is exactly as it was').toBe(true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(remote, { recursive: true, force: true })
  }
})

it('flow-finish refuses before writing when another checkout holds a branch it must switch to', async () => {
  const dir = await freshRepo('gp-flow-wt-conflict-')
  try {
    await withDevelop(dir)
    const developHead = out(dir, ['rev-parse', 'develop'])
    // A second checkout of this repository sits on `develop`, the branch a
    // feature finish lands on. The pool carries the self-ignoring file a flow
    // worktree start writes, so the holder checkout is not untracked dirt.
    const pool = join(dir, '.agents', 'worktrees')
    mkdirSync(pool, { recursive: true })
    writeFileSync(join(pool, '.gitignore'), '*\n')
    const holder = join(pool, 'develop-holder')
    await runGit(dir, ['worktree', 'add', '-q', holder, 'develop'])

    const started = await run(dir, { kind: 'flow-start', flow: 'feature', branch: 'feature/x', base: 'develop' })
    expect(started.ok, JSON.stringify(started)).toBe(true)
    writeFileSync(join(dir, 'a.txt'), 'two\n')
    await runGit(dir, ['add', 'a.txt'])
    await runGit(dir, ['commit', '-qm', 'change'])

    const finished = await run(dir, {
      kind: 'flow-finish', flow: 'feature', branch: 'feature/x', target: 'develop',
      strategy: 'merge', message: 'finish x', deleteBranch: true,
    })
    expect(finished.ok, JSON.stringify(finished)).toBe(false)
    expect(failureOf(finished).code).toBe('flow-checkout-conflict')
    expect(failureOf(finished).message, 'the refusal names the branch').toMatch(/develop/)
    expect(failureOf(finished).message, 'the refusal names the checkout holding it').toMatch(/\.agents\/worktrees\/develop-holder/)

    // Nothing was written: the landing branch did not move and the flow branch
    // is still checked out here, exactly as before the attempt.
    expect(out(dir, ['rev-parse', 'develop']), 'the landing branch did not move').toBe(developHead)
    expect(out(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('feature/x')
    expect(branchExists(dir, 'feature/x')).toBeTruthy()
    expect(clean(dir)).toBe(true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('a flow finished from its own worktree integrates there and leaves the main checkout alone', async () => {
  const dir = await freshRepo('gp-flow-wt-finish-')
  try {
    await withDevelop(dir)
    const started = await run(dir, {
      kind: 'flow-start', flow: 'feature', branch: 'feature/login', base: 'develop', worktree: true,
    })
    expect(started.ok, JSON.stringify(started)).toBe(true)
    const checkout = join(dir, '.agents', 'worktrees', 'feature', 'login')

    writeFileSync(join(checkout, 'b.txt'), 'two\n')
    await runGit(checkout, ['add', 'b.txt'])
    await runGit(checkout, ['commit', '-qm', 'work in the worktree'])
    const featureTip = out(checkout, ['rev-parse', 'HEAD'])
    const developBefore = out(dir, ['rev-parse', 'develop'])

    const finished = await run(checkout, {
      kind: 'flow-finish', flow: 'feature', branch: 'feature/login', target: 'develop',
      strategy: 'merge', message: 'finish login', deleteBranch: true,
    })
    expect(finished.ok, JSON.stringify(finished)).toBe(true)
    expect(out(dir, ['rev-parse', 'develop']), 'the landing branch moved').not.toBe(developBefore)
    expect(out(dir, ['merge-base', '--is-ancestor', featureTip, 'develop']), 'develop contains the feature work').toBe('')
    expect(branchExists(dir, 'feature/login'), 'the finished branch is deleted').toBe(false)
    expect(out(dir, ['rev-parse', '--abbrev-ref', 'HEAD']), 'the main checkout never moved').toBe('main')
    expect(out(checkout, ['rev-parse', '--abbrev-ref', 'HEAD']), 'the worktree ends on the landing branch').toBe('develop')
    expect(clean(dir)).toBe(true)
    expect(clean(checkout)).toBe(true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('a worktree start whose destination already exists leaves no branch behind', async () => {
  const dir = await freshRepo('gp-flow-wt-taken-')
  try {
    // `git worktree add -b` creates the branch before it validates the
    // destination, so the refusal must not leave that branch for the retry.
    const taken = join(dir, '.agents', 'worktrees', 'feature', 'login')
    mkdirSync(taken, { recursive: true })
    writeFileSync(join(taken, 'keep.txt'), 'mine\n')

    const started = await run(dir, {
      kind: 'flow-start', flow: 'feature', branch: 'feature/login', base: 'main', worktree: true,
    })
    expect(started.ok, JSON.stringify(started)).toBe(false)
    expect(branchExists(dir, 'feature/login'), 'the branch git created is taken back').toBe(false)
    expect(readFileSync(join(taken, 'keep.txt'), 'utf8'), 'the user\'s directory is untouched').toBe('mine\n')

    // The retry therefore reaches git instead of failing on a branch nobody made.
    rmSync(taken, { recursive: true, force: true })
    const retried = await run(dir, {
      kind: 'flow-start', flow: 'feature', branch: 'feature/login', base: 'main', worktree: true,
    })
    expect(retried.ok, JSON.stringify(retried)).toBe(true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('a start does not give an existing pool the self-ignoring file', async () => {
  const dir = await freshRepo('gp-flow-wt-pool-')
  try {
    // A pool the user (or dsh) already had is left exactly as it is: writing
    // `*` there would hide untracked files that were visible before.
    const pool = join(dir, '.agents', 'worktrees')
    mkdirSync(join(pool, 'someone-elses'), { recursive: true })
    writeFileSync(join(pool, 'someone-elses', 'notes.txt'), 'visible\n')

    const started = await run(dir, {
      kind: 'flow-start', flow: 'feature', branch: 'feature/login', base: 'main', worktree: true,
    })
    expect(started.ok, JSON.stringify(started)).toBe(true)
    expect(existsSync(join(pool, '.gitignore')), 'an existing pool is never given the file').toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('a symlinked worktree pool is refused instead of writing outside the checkout', async (t) => {
  const dir = await freshRepo('gp-flow-wt-link-')
  const outside = mkdtempSync(join(tmpdir(), 'gp-flow-wt-outside-'))
  try {
    if (!linkOrSkip(t, outside, join(dir, '.agents'), 'dir')) return

    const started = await run(dir, {
      kind: 'flow-start', flow: 'feature', branch: 'feature/login', base: 'main', worktree: true,
    })
    expect(started.ok, JSON.stringify(started)).toBe(false)
    expect(failureOf(started).code).toBe('invalid-path')
    expect(branchExists(dir, 'feature/login'), 'no branch is left behind').toBe(false)
    expect(existsSync(join(outside, 'worktrees')), 'nothing is written outside the checkout').toBe(false)
    expect(existsSync(join(outside, '.gitignore')), 'no self-ignoring file outside either').toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

it('a worktree start works inside a submodule checkout', async () => {
  const base = mkdtempSync(join(tmpdir(), 'gp-flow-wt-submodule-'))
  const inner = join(base, 'inner')
  const superproject = join(base, 'super')
  try {
    mkdirSync(inner)
    await runGit(inner, ['init', '-q'])
    await runGit(inner, ['config', 'user.email', 't@t.co'])
    await runGit(inner, ['config', 'user.name', 'Tester'])
    writeFileSync(join(inner, 'a.txt'), 'one\n')
    await runGit(inner, ['add', 'a.txt'])
    await runGit(inner, ['commit', '-qm', 'init'])
    // The fixture's branch is named explicitly: `git init` follows
    // `init.defaultBranch`, which is `master` on a stock git and `main` here.
    await runGit(inner, ['branch', '-m', 'main'])

    mkdirSync(superproject)
    await runGit(superproject, ['init', '-q'])
    await runGit(superproject, ['config', 'user.email', 't@t.co'])
    await runGit(superproject, ['config', 'user.name', 'Tester'])
    await runGit(superproject, ['commit', '-q', '--allow-empty', '-m', 'init'])
    await runGit(superproject, ['branch', '-m', 'main'])
    await runGit(superproject, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', inner, 'sub'])
    const checkout = join(superproject, 'sub')

    const started = await run(checkout, {
      kind: 'flow-start', flow: 'feature', branch: 'feature/login', base: 'main', worktree: true,
    })
    expect(started.ok, JSON.stringify(started)).toBe(true)
    // The submodule's common dir lives under the superproject, so the pool is
    // resolved from that git dir rather than from its parent.
    const pool = join(checkout, '.agents', 'worktrees')
    expect(existsSync(join(pool, 'feature', 'login', '.git')), 'the checkout lands inside the submodule').toBeTruthy()
    expect(out(join(pool, 'feature', 'login'), ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('feature/login')
    expect(out(checkout, ['rev-parse', '--abbrev-ref', 'HEAD']), 'the submodule checkout never moved').toBe('main')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

it('a stale worktree record still blocks the finish and asks for prune', async () => {
  const dir = await freshRepo('gp-flow-wt-stale-')
  try {
    await withDevelop(dir)
    const pool = join(dir, '.agents', 'worktrees')
    mkdirSync(pool, { recursive: true })
    writeFileSync(join(pool, '.gitignore'), '*\n')
    const holder = join(pool, 'develop-holder')
    await runGit(dir, ['worktree', 'add', '-q', holder, 'develop'])
    // Deleting the directory without `git worktree remove` leaves a record git
    // still refuses to check the branch out from.
    rmSync(holder, { recursive: true, force: true })

    const started = await run(dir, { kind: 'flow-start', flow: 'feature', branch: 'feature/x', base: 'develop' })
    expect(started.ok, JSON.stringify(started)).toBe(true)
    writeFileSync(join(dir, 'a.txt'), 'two\n')
    await runGit(dir, ['add', 'a.txt'])
    await runGit(dir, ['commit', '-qm', 'change'])

    const finished = await run(dir, {
      kind: 'flow-finish', flow: 'feature', branch: 'feature/x', target: 'develop',
      strategy: 'merge', message: 'finish x', deleteBranch: true,
    })
    expect(finished.ok, JSON.stringify(finished)).toBe(false)
    expect(failureOf(finished).code).toBe('flow-checkout-conflict')
    expect(failureOf(finished).message).toMatch(/develop/)
    expect(failureOf(finished).message, 'the refusal names the way out').toMatch(/git worktree prune/)
    expect(out(dir, ['rev-parse', '--abbrev-ref', 'HEAD']), 'nothing was switched').toBe('feature/x')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
