/**
 * Host action edges: the refusal, rollback, cancellation, contention and
 * "git answered something else" arms of `src/host/action-ops.ts`.
 *
 * Every case drives the production `runAction` entry point over a scripted
 * `GitRunner`, and — where a path can only be reached from a filesystem state —
 * a scripted filesystem face. The arms pinned here are the ones a real
 * repository cannot be asked to produce on demand: a tag that no longer
 * resolves, a fetch that cannot spawn, a merge whose cleanup loses the index
 * lock, a stash entry that no longer resolves. The sample after a successful
 * action is deliberately made to fail (`topThenVanish`), because
 * `snapshotForSession` resolves the workspace again on every call: the coded
 * refusal is what this suite is evidence about, while the value a successful
 * action returns is covered by the real-repository suite.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import './tmp-ceiling.ts'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runAction } from '../src/host/index.ts'
import { createFsDeps } from '../src/host/fs-deps.ts'
import {
  Script,
  configWith,
  errorResult,
  fsWith,
  invoked,
  okResult,
  tempDir,
  cleanTempDirs,
  cancelledResult,
  timedOutResult,
  lossyResult,
  SID,
  type Matcher,
  type Reaction,
  type RunOpts,
} from './queries-harness.host.ts'
import { failed } from './result-helpers.ts'
import type { SnapshotDeps } from '../src/host/core.ts'
import type { GitAction, GitActionResult, GitErrorCode } from '../src/types.ts'

/** The NUL separator `git ... -z` output uses between records and fields. */
const NUL = '\u0000'

/** 40-hex commit ids; each role is distinct so an ownership check is readable. */
const HEAD = 'a'.repeat(40)
const TIP = 'b'.repeat(40)
const FOREIGN = 'c'.repeat(40)
const STASH = 'd'.repeat(40)
const TAG_OID = 'e'.repeat(40)
/** A safe revision for the actions that take one (revert, cherry-pick). */
const REV = 'f'.repeat(40)

/** The remote-tracking ref `pull-merge` resolves `@{upstream}` to. */
const UPSTREAM_REF = 'refs/remotes/origin/main'
/** The markers git leaves behind for the operations that own the work tree. */
const MERGE_MARKERS = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD'] as const
/** The sequencer directories a rebase leaves behind in every phase. */
const REBASE_DIRS = ['rebase-merge', 'rebase-apply'] as const

let root: string

beforeAll(() => {
  root = tempDir('gp-action-edges-')
  // A sequencer directory git reports by its absolute `--git-path`, which is
  // the shape a real rebase leaves behind.
  mkdirSync(join(root, 'rebase-merge'), { recursive: true })
})

afterAll(() => {
  cleanTempDirs()
})

/** The typed refusal of a failed action: its code and its message. */
interface Refusal {
  readonly code: GitErrorCode
  readonly message: string | undefined
}

/**
 * Scripted host capabilities over one real work-tree directory.
 * @param top - the real directory `git rev-parse --show-toplevel` reports.
 * @param fs - the filesystem face to read; the production face by default.
 * @returns the script to add command answers to.
 */
function hostScript (top: string, fs?: SnapshotDeps['fs']): Script {
  return new Script(top, fs)
}

/**
 * An answer that changes after a number of calls.
 * @param allowed - how many calls get `first`.
 * @param first - the answer for the first `allowed` calls.
 * @param rest - the answer for every later call.
 * @returns the reaction.
 */
function counted (allowed: number, first: Reaction, rest: Reaction): Reaction {
  let calls = 0
  return async (argv: readonly string[], opts: RunOpts) => {
    calls += 1
    const answer = calls <= allowed ? first : rest
    return typeof answer === 'function' ? await answer(argv, opts) : answer
  }
}

/**
 * A host whose first `allowed` work-tree probes answer `top` and every later
 * one reports git's "not a repository". The sample after an action resolves the
 * workspace again, so this is how a case reaches "the action ran, the sample
 * did not".
 * @param top - the directory the first probes report.
 * @param allowed - how many probes resolve.
 * @returns the script to add command answers to.
 */
function topThenVanish (top: string, allowed = 1, fs?: SnapshotDeps['fs']): Script {
  return hostScript(top, fs).when(
    invoked('rev-parse', '--show-toplevel'),
    counted(allowed, okResult(`${top}\n`), errorResult('fatal: not a git repository (or any of the parent directories): .git\n', 128)),
  )
}

/**
 * Run one action through the production entry point.
 * @param script - the scripted host capabilities.
 * @param action - the action to run.
 * @param over - deps members to replace (filesystem face, caches, signal).
 * @param repo - the request's repository selector; `''` is a present empty
 *   selector rather than an absent one.
 * @returns the host answer.
 */
async function act (
  script: Script,
  action: GitAction,
  over: Partial<SnapshotDeps> = {},
  repo?: string,
): Promise<GitActionResult> {
  return runAction(script.deps(over), configWith(), {
    sessionId: SID,
    action,
    ...(repo === undefined ? {} : { repo }),
  })
}

/**
 * Run one action and read the coded failure it produced.
 * @param script - the scripted host capabilities.
 * @param action - the action to run.
 * @param over - deps members to replace.
 * @param repo - the request's repository selector.
 * @returns the failure's code and message.
 * @throws when the action succeeded.
 */
async function refusal (
  script: Script,
  action: GitAction,
  over: Partial<SnapshotDeps> = {},
  repo?: string,
): Promise<Refusal> {
  const res = failed(await act(script, action, over, repo))
  return { code: res.error.code, message: res.error.message }
}

/**
 * A reaction that fails where no process could be started.
 * @returns the reaction, which throws the error a spawn failure carries.
 */
function spawnFailure (): Reaction {
  return () => { throw new Error('spawn git ENOENT') }
}

/**
 * The porcelain-v1 records a case presents, each NUL-terminated.
 * @param records - the `XY path` records, in the order git prints them.
 * @returns the `-z` stream the host parses.
 */
function porcelain (...records: readonly string[]): string {
  return records.map(record => `${record}${NUL}`).join('')
}

/** The status command both `discard-all` and the sample run. */
const STATUS = invoked('status', '--porcelain=v1', '--untracked-files=all')

describe('tag push', () => {
  /**
   * The action under test, authorized for one checkout.
   * @param dir - the root the action claims it was planned against.
   * @returns the tag-push action.
   */
  function authorized (dir: string): Extract<GitAction, { kind: 'tag-push' }> {
    return { kind: 'tag-push', name: 'v1', remote: 'origin', expectedRoot: dir }
  }

  /** The group lookup: `--get-regexp` with the `--name-only` that marks it. */
  const groupProbe = (argv: readonly string[]): boolean => argv.includes('--name-only')

  /**
   * The answers a tag push needs up to the push itself: the tag resolves, the
   * destination is no remote group, `git remote` lists it, and it has an address.
   * @param script - the script to extend.
   * @returns the same script.
   */
  function planned (script: Script): Script {
    return script
      .when(invoked('show-ref'), okResult(`${TAG_OID}\n`))
      .when(groupProbe, errorResult('', 1))
      .when(invoked('remote'), okResult('origin\n'))
      .when(argv => argv.includes('--get-regexp'), okResult(`remote.origin.url\nhttps://example.invalid/repo${NUL}`))
  }

  it('a tag push whose authorized checkout is not the resolved root is refused', async () => {
    const res = await refusal(hostScript(root), authorized('/somewhere/else'))
    expect(res.code).toBe('invalid-repo')
  })

  it('a tag push whose tag cannot be probed reports git-unavailable', async () => {
    const res = await refusal(hostScript(root).when(invoked('show-ref'), spawnFailure()), authorized(root))
    expect(res.code).toBe('git-unavailable')
    expect(res.message).toContain('spawn git ENOENT')
  })

  it('a cancelled tag probe reports cancelled without a message', async () => {
    const res = await refusal(hostScript(root).when(invoked('show-ref'), cancelledResult()), authorized(root))
    expect(res).toEqual({ code: 'cancelled', message: undefined })
  })

  it('a timed-out group probe reports timeout without a message', async () => {
    const script = hostScript(root)
      .when(invoked('show-ref'), okResult(`${TAG_OID}\n`))
      .when(groupProbe, timedOutResult())
    expect(await refusal(script, authorized(root))).toEqual({ code: 'timeout', message: undefined })
  })

  it('a group probe that cannot spawn reports git-unavailable', async () => {
    const script = hostScript(root)
      .when(invoked('show-ref'), okResult(`${TAG_OID}\n`))
      .when(groupProbe, spawnFailure())
    expect((await refusal(script, authorized(root))).code).toBe('git-unavailable')
  })

  it('a group probe that answers neither yes nor no refuses the destination', async () => {
    const script = hostScript(root)
      .when(invoked('show-ref'), okResult(`${TAG_OID}\n`))
      .when(groupProbe, errorResult('', 128))
    const res = await refusal(script, authorized(root))
    expect(res).toEqual({ code: 'git-error', message: 'could not verify that the destination is not a remote group' })
  })

  it('a group probe reporting a name on a failed lookup refuses the destination', async () => {
    const script = hostScript(root)
      .when(invoked('show-ref'), okResult(`${TAG_OID}\n`))
      .when(groupProbe, okResult(`remotes.origin${NUL}`, { exitCode: 1 }))
    const res = await refusal(script, authorized(root))
    expect(res).toEqual({ code: 'git-error', message: 'could not verify that the destination is not a remote group' })
  })

  it('a remote listing that cannot spawn reports git-unavailable', async () => {
    const script = hostScript(root).when(invoked('remote'), spawnFailure())
    const res = await refusal(planned(script), authorized(root))
    expect(res.code).toBe('git-unavailable')
    expect(res.message).toContain('spawn git ENOENT')
  })

  it('a cancelled remote listing reports cancelled without a message', async () => {
    const script = hostScript(root)
      .when(invoked('show-ref'), okResult(`${TAG_OID}\n`))
      .when(groupProbe, errorResult('', 1))
      .when(invoked('remote'), cancelledResult())
    expect(await refusal(script, authorized(root))).toEqual({ code: 'cancelled', message: undefined })
  })

  /** The address probe: `--get-regexp` without the group lookup's `--name-only`. */
  const addressProbe = (argv: readonly string[]): boolean => argv.includes('--get-regexp') && !argv.includes('--name-only')

  it('a cancelled address probe reports cancelled without a message', async () => {
    const script = planned(hostScript(root).when(addressProbe, cancelledResult()))
    expect(await refusal(script, authorized(root))).toEqual({ code: 'cancelled', message: undefined })
  })

  it('an address probe that cannot spawn reports git-unavailable', async () => {
    const script = planned(hostScript(root).when(addressProbe, spawnFailure()))
    expect((await refusal(script, authorized(root))).code).toBe('git-unavailable')
  })

  it('an address record without a value boundary refuses the destination', async () => {
    const script = planned(hostScript(root).when(addressProbe, okResult(`remote.origin.url${NUL}`)))
    const res = await refusal(script, authorized(root))
    expect(res).toEqual({ code: 'git-error', message: 'could not verify the configured push address' })
  })

  it('an address record naming an unexpected key refuses the destination', async () => {
    const script = planned(hostScript(root).when(addressProbe, okResult(`remote.origin.tagopt\n--no-tags${NUL}`)))
    const res = await refusal(script, authorized(root))
    expect(res).toEqual({ code: 'git-error', message: 'could not verify the configured push address' })
  })

  it('a push that cannot spawn reports git-unavailable with the credential scrubbed', async () => {
    const script = planned(hostScript(root)).when(invoked('push'), () => {
      throw new Error('fatal: unable to access https://user:secret@example.invalid/repo/')
    })
    const res = await refusal(script, authorized(root))
    expect(res.code).toBe('git-unavailable')
    expect(res.message).toContain('unable to access')
    expect(res.message).not.toContain('secret')
  })

  it('a cancelled push reports cancelled without a message', async () => {
    const script = planned(hostScript(root)).when(invoked('push'), cancelledResult())
    expect(await refusal(script, authorized(root))).toEqual({ code: 'cancelled', message: undefined })
  })
})

describe('temp-index commit', () => {
  /** The selection under test: `a.txt` from the work tree, `b.txt` from the index. */
  const mixed: Extract<GitAction, { kind: 'commit' }> = {
    kind: 'commit',
    message: 'mixed selection',
    paths: ['a.txt', 'b.txt'],
    indexOnly: ['b.txt'],
  }

  /** The `ls-files` record set listing both selected paths. */
  const RECORDS = `100644 ${'1'.repeat(40)} 0\ta.txt${NUL}100644 ${'2'.repeat(40)} 0\tb.txt${NUL}`
  /** A rename record whose old side the selection does not name. */
  const RENAME = `R100${NUL}old.txt${NUL}b.txt${NUL}`

  /** One scripted answer per git command the temp-index commit runs. */
  type StepAnswers = Partial<Record<'read-tree' | 'add' | 'ls-files' | 'update-index' | 'diff' | 'commit', Reaction>>

  /**
   * Answer every step the temp-index commit runs, so a case can fail exactly one
   * of them.
   * @param script - the script to extend.
   * @param over - answers to replace, keyed by the git subcommand.
   * @param records - the record set `ls-files` lists.
   * @param renamed - the record set `diff --cached --name-status` reports.
   * @returns the same script.
   */
  function steps (script: Script, over: StepAnswers = {}, records = RECORDS, renamed = ''): Script {
    const answers: Record<string, Reaction> = {
      'read-tree': okResult(''),
      add: okResult(''),
      'ls-files': okResult(records),
      'update-index': okResult(''),
      diff: okResult(renamed),
      commit: okResult('done\n'),
      ...over,
    }
    for (const [name, answer] of Object.entries(answers)) script.when(invoked(name), answer)
    return script
  }

  /** The action a case commits, with `over` applied. */
  function commit (over: Partial<Extract<GitAction, { kind: 'commit' }>> = {}): Extract<GitAction, { kind: 'commit' }> {
    return { ...mixed, ...over }
  }

  it('a selection with an unsafe path is refused before any command runs', async () => {
    const script = steps(hostScript(root))
    const res = await refusal(script, commit({ paths: ['../evil', 'b.txt'] }))
    expect(res).toEqual({ code: 'invalid-path', message: 'unsafe path: ../evil' })
    expect(script.calls.some(call => call.includes('read-tree') || call.includes('add') || call.includes('commit'))).toBe(false)
  })

  it('a born repository seeds the temp index from HEAD and reports a failed sample', async () => {
    const script = steps(
      topThenVanish(root).when(invoked('rev-parse', '--verify', 'HEAD'), okResult(`${HEAD}\n`)),
      {},
      RECORDS,
      RENAME,
    )
    const res = await refusal(script, commit(), {}, '')
    expect(res).toEqual({ code: 'git-error', message: 'snapshot after action failed' })
    expect(script.calls).toContainEqual(['git', 'read-tree', 'HEAD'])
    // A staged rename carries its deletion on the path the selection does not
    // name, so the old side has to be dropped from the temp index too.
    expect(script.calls).toContainEqual(['git', 'update-index', '--force-remove', '--', 'old.txt'])
    expect(script.calls).toContainEqual(['git', 'commit', '-m', 'mixed selection'])
  })

  it('an unborn repository seeds the temp index empty', async () => {
    const script = steps(topThenVanish(root))
    expect((await refusal(script, commit())).code).toBe('git-error')
    expect(script.calls).toContainEqual(['git', 'read-tree', '--empty'])
  })

  it('a rename record with no old side is left alone', async () => {
    const script = steps(topThenVanish(root), {}, RECORDS, `R100${NUL}`)
    await refusal(script, commit())
    expect(script.calls.filter(call => call.includes('--force-remove'))).toEqual([])
  })

  it('a selected path no longer in the index is force-removed from the temp index', async () => {
    const script = steps(topThenVanish(root), {}, `100644 ${'1'.repeat(40)} 0\ta.txt${NUL}`)
    await refusal(script, commit())
    expect(script.calls).toContainEqual(['git', 'update-index', '--force-remove', '--', 'b.txt'])
  })

  it('a selection staged entirely from the index never runs git add', async () => {
    const script = steps(topThenVanish(root))
    await refusal(script, commit({ paths: ['b.txt'] }))
    expect(script.calls.some(call => call.includes('add'))).toBe(false)
  })

  it('a selection that names no work-tree path commits only from the index', async () => {
    const script = steps(topThenVanish(root), { 'ls-files': okResult(`100644 ${'1'.repeat(40)} 0\ta.txt${NUL}`) })
    const res = await refusal(script, { kind: 'commit', message: 'index only', indexOnly: ['a.txt'] })
    expect(res).toEqual({ code: 'git-error', message: 'snapshot after action failed' })
    expect(script.calls.some(call => call.includes('add'))).toBe(false)
  })

  it('an index listing with no record writes nothing back and drops the selection', async () => {
    // A selection whose every path is a staged deletion: `ls-files` lists no
    // record at all, so there is no record set to write into the temp index and
    // every selected path has to be force-removed instead.
    const script = steps(topThenVanish(root), { 'ls-files': okResult('') })
    const res = await refusal(script, { kind: 'commit', message: 'only deletions', indexOnly: ['a.txt'] })
    expect(res).toEqual({ code: 'git-error', message: 'snapshot after action failed' })
    expect(script.calls.some(call => call.includes('--index-info')), 'nothing to write back').toBe(false)
    expect(script.calls).toContainEqual(['git', 'update-index', '--force-remove', '--', 'a.txt'])
    expect(script.calls).toContainEqual(['git', 'commit', '-m', 'only deletions'])
  })

  it('an amend with no message reuses the previous one', async () => {
    const script = steps(topThenVanish(root))
    await refusal(script, commit({ amend: true, message: '  ' }))
    expect(script.calls).toContainEqual(['git', 'commit', '--amend', '--no-edit'])
  })

  it('a commit step that cannot spawn reports git-unavailable', async () => {
    const script = steps(topThenVanish(root), { 'read-tree': spawnFailure() })
    const res = await refusal(script, commit())
    expect(res.code).toBe('git-unavailable')
    expect(res.message).toContain('spawn git ENOENT')
  })

  it('a step failing with a non-Error reports its text', async () => {
    const script = steps(topThenVanish(root), { 'read-tree': () => { throw 'the pipe broke' } })
    const res = await refusal(script, commit())
    expect(res.code).toBe('git-unavailable')
    expect(res.message).toContain('the pipe broke')
  })

  it('a cancelled step reports cancelled', async () => {
    const script = steps(topThenVanish(root), { 'read-tree': cancelledResult() })
    expect((await refusal(script, commit())).code).toBe('cancelled')
  })

  it('a timed-out step reports timeout', async () => {
    const script = steps(topThenVanish(root), { 'read-tree': timedOutResult() })
    expect((await refusal(script, commit())).code).toBe('timeout')
  })

  it('a step killed without a signal reports the classified refusal', async () => {
    const script = steps(topThenVanish(root), { 'read-tree': okResult('', { exitCode: null }) })
    expect(await refusal(script, commit())).toEqual({ code: 'git-error', message: 'git exited -1' })
  })

  it('a failing git add reports its classified refusal', async () => {
    const script = steps(topThenVanish(root), { add: errorResult('fatal: pathspec did not match\n', 1) })
    const res = await refusal(script, commit())
    expect(res.code).toBe('git-error')
    expect(res.message).toContain('pathspec did not match')
  })

  it('a failing ls-files reports its classified refusal', async () => {
    const script = steps(topThenVanish(root), { 'ls-files': errorResult('fatal: ls-files broke\n', 1) })
    expect((await refusal(script, commit())).code).toBe('git-error')
  })

  it('a failing index-info update reports its classified refusal', async () => {
    const script = steps(topThenVanish(root), { 'update-index': errorResult('fatal: index-info broke\n', 1) })
    expect((await refusal(script, commit())).code).toBe('git-error')
  })

  it('a failing removal of a missing path reports its classified refusal', async () => {
    const script = steps(
      topThenVanish(root),
      { 'update-index': counted(1, okResult(''), errorResult('fatal: force-remove broke\n', 1)) },
      `100644 ${'1'.repeat(40)} 0\ta.txt${NUL}`,
    )
    const res = await refusal(script, commit())
    expect(res.code).toBe('git-error')
    expect(res.message).toContain('force-remove broke')
  })

  it('a failing rename diff reports its classified refusal', async () => {
    const script = steps(topThenVanish(root), { diff: errorResult('fatal: rename scan broke\n', 1) })
    expect((await refusal(script, commit())).code).toBe('git-error')
  })

  it('a failing removal of a rename source reports its classified refusal', async () => {
    const script = steps(
      topThenVanish(root),
      { 'update-index': counted(1, okResult(''), errorResult('fatal: old side stuck\n', 1)) },
      RECORDS,
      RENAME,
    )
    const res = await refusal(script, commit())
    expect(res.code).toBe('git-error')
    expect(res.message).toContain('old side stuck')
  })

  it('a failing commit reports its classified refusal', async () => {
    const script = steps(topThenVanish(root), { commit: errorResult('nothing to commit, working tree clean\n', 1) })
    expect((await refusal(script, commit())).code).toBe('nothing-to-commit')
  })

  it('a temp index that cannot be removed still reports the failed sample', async () => {
    const script = steps(topThenVanish(root))
    const fs = fsWith({ remove: async () => { throw new Error('the temp file is locked') } })
    expect(await refusal(script, commit(), { fs })).toEqual({ code: 'git-error', message: 'snapshot after action failed' })
  })
})

describe('pull-merge', () => {
  /** Every probe `pull-merge` runs before it reports. */
  type MergeProbe =
    | 'head' | 'branch' | 'markers' | 'rebase' | 'upstream' | 'remotes'
    | 'fetch' | 'tip' | 'counts' | 'merge' | 'abort'

  /**
   * Answer every probe a diverged sync runs, up to and including the merge.
   * @param script - the script to extend.
   * @param behind - the commit count `rev-list --count` reports.
   * @param over - answers to replace, keyed by the probe.
   * @returns the same script.
   */
  function mergeProbes (script: Script, behind: number, over: Partial<Record<MergeProbe, Reaction>> = {}): Script {
    const rules: ReadonlyArray<readonly [MergeProbe, Matcher, Reaction]> = [
      ['head', invoked('rev-parse', '--verify', 'HEAD'), okResult(`${HEAD}\n`)],
      ['branch', invoked('symbolic-ref', '--quiet', '--short', 'HEAD'), okResult('main\n')],
      ...MERGE_MARKERS.map(marker => ['markers', invoked('rev-parse', '--quiet', '--verify', marker), errorResult('', 1)] as const),
      ...REBASE_DIRS.map(dir => ['rebase', invoked('rev-parse', '--git-path', dir), errorResult('', 1)] as const),
      ['upstream', invoked('rev-parse', '--symbolic-full-name', '@{upstream}'), okResult(`${UPSTREAM_REF}\n`)],
      ['remotes', invoked('remote'), okResult('origin\n')],
      ['fetch', invoked('fetch'), okResult('')],
      ['tip', invoked('rev-parse', '--quiet', '--verify', UPSTREAM_REF), okResult(`${TIP}\n`)],
      ['counts', invoked('rev-list', '--count'), okResult(`${behind}\n`)],
      ['merge', invoked('merge', '--ff'), okResult('')],
      ['abort', invoked('merge', '--abort'), okResult('')],
    ]
    for (const [key, match, answer] of rules) script.when(match, over[key] ?? answer)
    return script
  }

  /** The sync action every case here runs. */
  const sync: GitAction = { kind: 'pull-merge' }
  /**
   * The marker answers of a repository that is idle before the merge and
   * carries this action's own `MERGE_HEAD` when the cleanup looks: the probe
   * runs three times per `repositoryBusy` call and twice before the merge, so
   * the seventh is the cleanup's. A call must build its own counter — the
   * reaction is stateful, and sharing one across cases would let the first
   * case's calls decide the second's answers.
   * @returns the answers to spread into `mergeProbes`.
   */
  function ourMerge (): { readonly markers: Reaction } {
    return { markers: counted(2 * MERGE_MARKERS.length, errorResult('', 1), okResult(`${TIP}\n`)) }
  }

  it('a sync whose HEAD probe cannot spawn reports git-unavailable', async () => {
    const script = hostScript(root).when(invoked('rev-parse', '--verify', 'HEAD'), spawnFailure())
    const res = await refusal(script, sync)
    expect(res.code).toBe('git-unavailable')
    expect(res.message).toContain('spawn git ENOENT')
  })

  it('a sync in an unborn repository refuses with no-branch', async () => {
    const script = mergeProbes(hostScript(root), 1, { head: errorResult('fatal: ambiguous argument HEAD\n', 128) })
    expect((await refusal(script, sync)).code).toBe('no-branch')
  })

  it('a sync whose branch probe cannot spawn reports git-unavailable', async () => {
    const script = mergeProbes(hostScript(root), 1, { branch: spawnFailure() })
    expect((await refusal(script, sync)).code).toBe('git-unavailable')
  })

  it('a sync on a detached HEAD refuses with no-branch', async () => {
    const script = mergeProbes(hostScript(root), 1, { branch: errorResult('', 1) })
    expect(await refusal(script, sync)).toEqual({ code: 'no-branch', message: 'detached HEAD: no branch to sync' })
  })

  it('a sync whose HEAD names an unsafe branch refuses with invalid-name', async () => {
    const script = mergeProbes(hostScript(root), 1, { branch: okResult('-f\n') })
    expect(await refusal(script, sync)).toEqual({ code: 'invalid-name', message: 'HEAD names an unsafe branch' })
  })

  it('a sync whose in-progress probe cannot run refuses before any merge', async () => {
    const script = mergeProbes(hostScript(root), 1, { markers: spawnFailure() })
    expect((await refusal(script, sync)).code).toBe('git-unavailable')
  })

  it('a sync while a merge is already in progress refuses', async () => {
    const script = mergeProbes(hostScript(root), 1, { markers: counted(1, errorResult('', 1), okResult(`${TIP}\n`)) })
    const res = await refusal(script, sync)
    expect(res).toEqual({ code: 'operation-in-progress', message: 'a merge, rebase or cherry-pick is already in progress' })
  })

  it('a sync whose sequencer probe cannot run refuses before any merge', async () => {
    const script = mergeProbes(hostScript(root), 1, { rebase: spawnFailure() })
    expect((await refusal(script, sync)).code).toBe('git-unavailable')
  })

  it('a sync whose sequencer probe fails to answer keeps looking', async () => {
    const script = mergeProbes(topThenVanish(root), 1, { rebase: errorResult('', 1) })
    expect(await refusal(script, sync)).toEqual({ code: 'git-error', message: 'snapshot after action failed' })
  })

  it('a sync whose sequencer probe reports no path keeps looking', async () => {
    const script = mergeProbes(topThenVanish(root), 1, { rebase: okResult('\n') })
    expect(await refusal(script, sync)).toEqual({ code: 'git-error', message: 'snapshot after action failed' })
  })

  it('a sync whose relative sequencer path is missing keeps looking', async () => {
    const script = mergeProbes(topThenVanish(root), 1, { rebase: okResult(join('.git', 'rebase-merge') + '\n') })
    expect(await refusal(script, sync)).toEqual({ code: 'git-error', message: 'snapshot after action failed' })
  })

  it('a sync whose sequencer directory exists refuses', async () => {
    const script = mergeProbes(hostScript(root), 1, { rebase: okResult(`${join(root, 'rebase-merge')}\n`) })
    expect(await refusal(script, sync)).toEqual({ code: 'operation-in-progress', message: 'a merge, rebase or cherry-pick is already in progress' })
  })

  it('a sync whose upstream probe cannot spawn reports git-unavailable', async () => {
    const script = mergeProbes(hostScript(root), 1, { upstream: spawnFailure() })
    expect((await refusal(script, sync)).code).toBe('git-unavailable')
  })

  it('a sync whose probe fails with a non-Error reports its text', async () => {
    const script = mergeProbes(hostScript(root), 1, { upstream: () => { throw 'the pipe broke' } })
    expect((await refusal(script, sync)).message).toContain('the pipe broke')
  })

  it('a sync whose upstream ref is unsafe refuses with invalid-name', async () => {
    const script = mergeProbes(hostScript(root), 1, { upstream: okResult('HEAD~1\n') })
    expect(await refusal(script, sync)).toEqual({ code: 'invalid-name', message: 'the upstream ref is unsafe to pass to git' })
  })

  it('a sync whose upstream is not a branch ref refuses with no-upstream', async () => {
    const script = mergeProbes(hostScript(root), 1, { upstream: okResult('refs/tags/v1\n') })
    expect(await refusal(script, sync)).toEqual({ code: 'no-upstream', message: 'the upstream is not a branch ref' })
  })

  it('a sync whose remote listing cannot spawn reports git-unavailable', async () => {
    const script = mergeProbes(hostScript(root), 1, { remotes: spawnFailure() })
    expect((await refusal(script, sync)).code).toBe('git-unavailable')
  })

  it('a sync whose remote listing fails reports the scrubbed detail', async () => {
    const script = mergeProbes(hostScript(root), 1, { remotes: errorResult('fatal: remote broke\n', 1) })
    expect(await refusal(script, sync)).toEqual({ code: 'git-error', message: 'fatal: remote broke' })
  })

  it('a sync whose remote listing fails silently falls back to its own copy', async () => {
    const script = mergeProbes(hostScript(root), 1, { remotes: errorResult('', 1) })
    expect(await refusal(script, sync)).toEqual({ code: 'git-error', message: 'git remote failed' })
  })

  it('a sync whose upstream names no configured remote refuses', async () => {
    const script = mergeProbes(hostScript(root), 1, { upstream: okResult('refs/remotes/elsewhere/main\n') })
    expect(await refusal(script, sync)).toEqual({ code: 'no-upstream', message: 'the upstream ref names no configured remote' })
  })

  it('a sync whose fetch cannot spawn reports git-unavailable', async () => {
    const script = mergeProbes(hostScript(root), 1, { fetch: spawnFailure() })
    const res = await refusal(script, sync)
    expect(res.code).toBe('git-unavailable')
    expect(res.message).toContain('spawn git ENOENT')
  })

  it('a sync whose fetch fails with a non-Error reports its text', async () => {
    const script = mergeProbes(hostScript(root), 1, { fetch: () => { throw 'the pipe broke' } })
    expect((await refusal(script, sync)).message).toContain('the pipe broke')
  })

  it('a cancelled fetch reports cancelled', async () => {
    const script = mergeProbes(hostScript(root), 1, { fetch: cancelledResult() })
    expect(await refusal(script, sync)).toEqual({ code: 'cancelled', message: 'fetch cancelled' })
  })

  it('a timed-out fetch reports timeout', async () => {
    const script = mergeProbes(hostScript(root), 1, { fetch: timedOutResult() })
    expect(await refusal(script, sync)).toEqual({ code: 'timeout', message: 'fetch timed out' })
  })

  it('a fetch rejected by the remote reports the classified refusal', async () => {
    const script = mergeProbes(hostScript(root), 1, { fetch: errorResult('[rejected] main -> main (non-fast-forward)\n', 1) })
    expect((await refusal(script, sync)).code).toBe('push-rejected')
  })

  it('a fetch killed without a signal reports the classified refusal', async () => {
    const script = mergeProbes(hostScript(root), 1, { fetch: okResult('', { exitCode: null }) })
    expect(await refusal(script, sync)).toEqual({ code: 'git-error', message: 'git exited -1' })
  })

  it('a sync whose upstream tip cannot be probed reports git-unavailable', async () => {
    const script = mergeProbes(hostScript(root), 1, { tip: spawnFailure() })
    expect((await refusal(script, sync)).code).toBe('git-unavailable')
  })

  it('a sync whose upstream branch disappeared refuses', async () => {
    const script = mergeProbes(hostScript(root), 1, { tip: errorResult('', 1) })
    expect(await refusal(script, sync)).toEqual({ code: 'upstream-missing', message: 'the upstream branch no longer exists' })
  })

  it('a sync whose upstream tip is not a commit refuses', async () => {
    const script = mergeProbes(hostScript(root), 1, { tip: okResult('not-a-hash\n') })
    expect(await refusal(script, sync)).toEqual({ code: 'git-error', message: 'cannot resolve the upstream tip' })
  })

  it('a sync that meets another operation after the fetch refuses', async () => {
    // Idle for the whole first probe round; the merge appears once the fetch
    // has run, which is exactly the window the second round closes.
    const script = mergeProbes(hostScript(root), 1, {
      markers: counted(MERGE_MARKERS.length, errorResult('', 1), okResult(`${TIP}\n`)),
    })
    expect(await refusal(script, sync)).toEqual({ code: 'operation-in-progress', message: 'another merge, rebase or cherry-pick started while fetching' })
  })

  it('a sync whose post-fetch probe cannot run refuses', async () => {
    const script = mergeProbes(hostScript(root), 1, {
      markers: counted(MERGE_MARKERS.length, errorResult('', 1), spawnFailure()),
    })
    expect((await refusal(script, sync)).code).toBe('git-unavailable')
  })

  it('a sync whose commit count cannot be probed reports git-unavailable', async () => {
    const script = mergeProbes(hostScript(root), 1, { counts: spawnFailure() })
    expect((await refusal(script, sync)).code).toBe('git-unavailable')
  })

  it('a sync whose commit count fails refuses', async () => {
    const script = mergeProbes(hostScript(root), 1, { counts: errorResult('fatal: rev-list broke\n', 1) })
    expect(await refusal(script, sync)).toEqual({ code: 'git-error', message: 'cannot count the upstream commits' })
  })

  it('a sync whose commit count is negative refuses', async () => {
    const script = mergeProbes(hostScript(root), -1)
    expect(await refusal(script, sync)).toEqual({ code: 'git-error', message: 'cannot count the upstream commits' })
  })

  it('a sync that is already up to date samples without merging', async () => {
    const script = mergeProbes(topThenVanish(root), 0)
    expect(await refusal(script, sync)).toEqual({ code: 'git-error', message: 'snapshot after action failed' })
    expect(script.calls.some(call => call.includes('--ff'))).toBe(false)
  })

  it('a merge whose stdout is empty samples from what git wrote to stderr', async () => {
    const script = mergeProbes(topThenVanish(root), 2, { merge: okResult('', { stderr: 'Already up to date.\n' }) })
    expect(await refusal(script, sync)).toEqual({ code: 'git-error', message: 'snapshot after action failed' })
  })

  it('a merge that cannot spawn reports git-unavailable', async () => {
    const script = mergeProbes(hostScript(root), 2, { merge: spawnFailure() })
    const res = await refusal(script, sync)
    expect(res.code).toBe('git-unavailable')
    expect(res.message).toContain('spawn git ENOENT')
  })

  it('a merge that fails with a non-Error reports its text', async () => {
    const script = mergeProbes(hostScript(root), 2, { merge: () => { throw 'the pipe broke' } })
    expect((await refusal(script, sync)).message).toContain('the pipe broke')
  })

  it('a merge killed without a signal reports the classified refusal', async () => {
    const script = mergeProbes(hostScript(root), 2, { merge: okResult('', { exitCode: null }) })
    expect(await refusal(script, sync)).toEqual({ code: 'git-error', message: 'git exited -1' })
  })

  it('a cancelled merge reports cancelled once the cleanup finds no merge of ours', async () => {
    const script = mergeProbes(hostScript(root), 2, { merge: cancelledResult() })
    expect(await refusal(script, sync)).toEqual({ code: 'cancelled', message: 'merge cancelled' })
  })

  it('a timed-out merge reports timeout once the cleanup finds no merge of ours', async () => {
    const script = mergeProbes(hostScript(root), 2, { merge: timedOutResult() })
    expect(await refusal(script, sync)).toEqual({ code: 'timeout', message: 'merge timed out' })
  })

  it('a cancelled merge whose cleanup cannot probe reports cancelled', async () => {
    const script = mergeProbes(hostScript(root), 2, {
      merge: cancelledResult(),
      markers: counted(2 * MERGE_MARKERS.length, errorResult('', 1), timedOutResult()),
    })
    expect(await refusal(script, sync)).toEqual({ code: 'cancelled', message: 'merge cancelled' })
  })

  it('a merge that fails while another process owns the index keeps its code', async () => {
    const script = mergeProbes(hostScript(root), 2, {
      merge: errorResult("fatal: Unable to create '.git/index.lock': File exists.\n", 128),
    })
    expect((await refusal(script, sync)).code).toBe('index-busy')
  })

  it('a merge conflict aborted back to the pre-merge state reports merge-conflict', async () => {
    const script = mergeProbes(hostScript(root), 2, {
      merge: errorResult('CONFLICT (content): Merge conflict in a.txt\n', 1),
      ...ourMerge(),
    })
    expect((await refusal(script, sync)).code).toBe('merge-conflict')
  })

  it('a failed merge that is ours and aborts keeps the failure it had', async () => {
    const script = mergeProbes(hostScript(root), 2, {
      merge: errorResult('fatal: the merge broke\n', 1),
      ...ourMerge(),
    })
    expect(await refusal(script, sync)).toEqual({ code: 'git-error', message: 'fatal: the merge broke' })
  })

  it('a failed merge whose abort fails reports merge-stuck', async () => {
    const script = mergeProbes(hostScript(root), 2, {
      merge: errorResult('fatal: the merge broke\n', 1),
      ...ourMerge(),
      abort: errorResult('fatal: no merge in progress\n', 1),
    })
    expect(await refusal(script, sync)).toEqual({ code: 'merge-stuck', message: 'fatal: the merge broke' })
  })

  it('a failed merge whose cleanup loses the index lock retries once', async () => {
    const script = mergeProbes(hostScript(root), 2, {
      merge: errorResult('fatal: the merge broke\n', 1),
      ...ourMerge(),
      abort: counted(1, errorResult("fatal: Unable to create '.git/index.lock': File exists.\n", 128), okResult('')),
    })
    expect(await refusal(script, sync)).toEqual({ code: 'git-error', message: 'fatal: the merge broke' })
    expect(script.calls.filter(call => call.includes('--abort')).length).toBe(2)
  })

  it('a failed merge whose cleanup finds a foreign merge is reported untouched', async () => {
    const script = mergeProbes(hostScript(root), 2, {
      merge: errorResult('fatal: the merge broke\n', 1),
      markers: counted(2 * MERGE_MARKERS.length, errorResult('', 1), okResult(`${FOREIGN}\n`)),
    })
    expect(await refusal(script, sync)).toEqual({ code: 'operation-in-progress', message: 'another merge appeared during the sync; nothing was aborted' })
  })

  it('a failed merge whose cleanup cannot see HEAD leaves the state alone', async () => {
    const script = mergeProbes(hostScript(root), 2, {
      merge: errorResult('fatal: the merge broke\n', 1),
      head: counted(1, okResult(`${HEAD}\n`), errorResult('', 128)),
      ...ourMerge(),
    })
    expect(await refusal(script, sync)).toEqual({ code: 'operation-in-progress', message: 'another merge appeared during the sync; nothing was aborted' })
  })

  it('a cancelled merge whose cleanup cannot finish reports merge-stuck', async () => {
    const script = mergeProbes(hostScript(root), 2, {
      merge: cancelledResult(),
      ...ourMerge(),
      abort: errorResult('fatal: no merge in progress\n', 1),
    })
    expect(await refusal(script, sync)).toEqual({ code: 'merge-stuck', message: 'merge cleanup failed after cancellation' })
  })

  it('a completed merge samples with the repository selector it was asked for', async () => {
    const script = mergeProbes(topThenVanish(root), 2)
    expect(await refusal(script, sync, {}, '')).toEqual({ code: 'git-error', message: 'snapshot after action failed' })
  })
})

describe('set-upstream', () => {
  /** The action under test: attach the current branch to `origin/main`. */
  const attach: GitAction = { kind: 'set-upstream', remote: 'origin' }
  /** The remote-tracking ref the action verifies. */
  const TRACKING = 'refs/remotes/origin/main'

  /**
   * Answer every probe the attach runs, up to the `git branch` write.
   * @param script - the script to extend.
   * @param over - answers to replace, keyed by the probe.
   * @returns the same script.
   */
  function attachProbes (
    script: Script,
    over: Partial<Record<'head' | 'branch' | 'existing' | 'remotes' | 'exists' | 'write', Reaction>> = {},
  ): Script {
    const rules: ReadonlyArray<readonly [string, Matcher, Reaction]> = [
      ['head', invoked('rev-parse', '--verify', 'HEAD'), okResult(`${HEAD}\n`)],
      ['branch', invoked('symbolic-ref', '--quiet', '--short', 'HEAD'), okResult('main\n')],
      ['existing', invoked('rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'), errorResult('', 128)],
      ['remotes', invoked('remote'), okResult('origin\n')],
      ['exists', invoked('rev-parse', '--verify', '--quiet', '--end-of-options', TRACKING), okResult(`${TIP}\n`)],
      ['write', invoked('branch', `--set-upstream-to=${TRACKING}`), okResult('branch set up\n')],
    ]
    for (const [key, match, answer] of rules) script.when(match, over[key as keyof typeof over] ?? answer)
    return script
  }

  it('an attach whose HEAD probe cannot spawn reports git-unavailable', async () => {
    const script = attachProbes(hostScript(root), { head: spawnFailure() })
    expect((await refusal(script, attach)).code).toBe('git-unavailable')
  })

  it('an attach in an unborn repository refuses with no-branch', async () => {
    const script = attachProbes(hostScript(root), { head: errorResult('', 128) })
    expect(await refusal(script, attach)).toEqual({ code: 'no-branch', message: 'no commits to set an upstream on' })
  })

  it('an attach whose branch probe cannot spawn reports git-unavailable', async () => {
    const script = attachProbes(hostScript(root), { branch: spawnFailure() })
    expect((await refusal(script, attach)).code).toBe('git-unavailable')
  })

  it('an attach whose HEAD names an unsafe branch refuses with invalid-name', async () => {
    const script = attachProbes(hostScript(root), { branch: okResult('-f\n') })
    expect(await refusal(script, attach)).toEqual({ code: 'invalid-name', message: 'HEAD names an unsafe branch' })
  })

  it('an attach whose existing-upstream probe cannot spawn reports git-unavailable', async () => {
    const script = attachProbes(hostScript(root), { existing: spawnFailure() })
    expect((await refusal(script, attach)).code).toBe('git-unavailable')
  })

  it('an attach whose remote listing cannot spawn reports git-unavailable', async () => {
    const script = attachProbes(hostScript(root), { remotes: spawnFailure() })
    expect((await refusal(script, attach)).code).toBe('git-unavailable')
  })

  it('an attach whose remote listing fails refuses', async () => {
    const script = attachProbes(hostScript(root), { remotes: errorResult('fatal: remote broke\n', 1) })
    expect(await refusal(script, attach)).toEqual({ code: 'git-error', message: 'git remote failed' })
  })

  it('an attach whose tracking-ref probe cannot spawn reports git-unavailable', async () => {
    const script = attachProbes(hostScript(root), { exists: spawnFailure() })
    expect((await refusal(script, attach)).code).toBe('git-unavailable')
  })

  it('an attach whose write cannot spawn reports git-unavailable', async () => {
    const script = attachProbes(hostScript(root), { write: spawnFailure() })
    const res = await refusal(script, attach)
    expect(res.code).toBe('git-unavailable')
    expect(res.message).toContain('spawn git ENOENT')
  })

  it('an attach whose write fails with a non-Error reports its text', async () => {
    const script = attachProbes(hostScript(root), { write: () => { throw 'the pipe broke' } })
    expect((await refusal(script, attach)).message).toContain('the pipe broke')
  })

  it('a cancelled attach write reports cancelled', async () => {
    const script = attachProbes(hostScript(root), { write: cancelledResult() })
    expect((await refusal(script, attach)).code).toBe('cancelled')
  })

  it('a timed-out attach write reports timeout', async () => {
    const script = attachProbes(hostScript(root), { write: timedOutResult() })
    expect((await refusal(script, attach)).code).toBe('timeout')
  })

  it('an attach write killed without a signal reports the classified refusal', async () => {
    const script = attachProbes(hostScript(root), { write: okResult('', { exitCode: null }) })
    expect(await refusal(script, attach)).toEqual({ code: 'git-error', message: 'git exited -1' })
  })

  it('a refused attach write reports the classified refusal', async () => {
    const script = attachProbes(hostScript(root), { write: errorResult('fatal: the branch is gone\n', 1) })
    expect(await refusal(script, attach)).toEqual({ code: 'git-error', message: 'fatal: the branch is gone' })
  })

  it('an attach that ran reports a failed sample with the repository selector it was given', async () => {
    const script = attachProbes(topThenVanish(root))
    expect(await refusal(script, attach, {}, '')).toEqual({ code: 'git-error', message: 'snapshot after action failed' })
  })
})

describe('publish, stash and remote branch delete', () => {
  it('a publish whose HEAD probe cannot spawn reports git-unavailable', async () => {
    const script = hostScript(root).when(invoked('rev-parse', '--verify', 'HEAD'), spawnFailure())
    const res = await refusal(script, { kind: 'publish', remote: 'origin' })
    expect(res.code).toBe('git-unavailable')
    expect(res.message).toContain('spawn git ENOENT')
  })

  it('a stash action with a negative index is refused before any probe', async () => {
    const script = hostScript(root)
    expect(await refusal(script, { kind: 'stash-pop', index: -1, sha: STASH })).toEqual({ code: 'invalid-index', message: 'invalid stash index: -1' })
    expect(script.calls.some(call => call.includes('stash'))).toBe(false)
  })

  it('a stash entry that no longer resolves refuses as not-found', async () => {
    const script = hostScript(root).when(invoked('rev-parse', 'stash@{0}'), errorResult('', 1))
    expect(await refusal(script, { kind: 'stash-drop', index: 0, sha: STASH })).toEqual({ code: 'not-found', message: 'stash entry changed; refresh and retry' })
  })

  /** A remote branch delete of `origin/main`. */
  const deleteRemote: GitAction = { kind: 'branch-delete-remote', ref: 'refs/remotes/origin/main' }
  /** The delete's stale-ref probe. */
  const TRACKING = invoked('rev-parse', '--verify', '--quiet', '--end-of-options', 'refs/remotes/origin/main')

  it('a remote branch delete whose remote listing cannot spawn reports git-unavailable', async () => {
    const script = hostScript(root).when(invoked('remote'), spawnFailure())
    const res = await refusal(script, deleteRemote)
    expect(res.code).toBe('git-unavailable')
    expect(res.message).toContain('spawn git ENOENT')
  })

  it('a remote branch delete whose remote listing fails with a non-Error reports its text', async () => {
    const script = hostScript(root).when(invoked('remote'), () => { throw 'the pipe broke' })
    expect((await refusal(script, deleteRemote)).message).toContain('the pipe broke')
  })

  it('a cancelled remote branch delete reports cancelled', async () => {
    const script = hostScript(root).when(invoked('remote'), cancelledResult())
    expect((await refusal(script, deleteRemote)).code).toBe('cancelled')
  })

  it('a timed-out remote branch delete reports timeout', async () => {
    const script = hostScript(root).when(invoked('remote'), timedOutResult())
    expect((await refusal(script, deleteRemote)).code).toBe('timeout')
  })

  it('a remote listing that fails refuses the delete with its scrubbed detail', async () => {
    const script = hostScript(root).when(invoked('remote'), errorResult('fatal: remote broke\n', 1))
    expect(await refusal(script, deleteRemote)).toEqual({ code: 'git-error', message: 'fatal: remote broke' })
  })

  it('a remote listing that fails silently refuses the delete with its own copy', async () => {
    const script = hostScript(root).when(invoked('remote'), errorResult('', 1))
    expect(await refusal(script, deleteRemote)).toEqual({ code: 'git-error', message: 'git remote failed' })
  })

  it('a remote branch delete whose tracking probe cannot spawn reports git-unavailable', async () => {
    const script = hostScript(root).when(invoked('remote'), okResult('origin\n')).when(TRACKING, spawnFailure())
    const res = await refusal(script, deleteRemote)
    expect(res.code).toBe('git-unavailable')
    expect(res.message).toContain('spawn git ENOENT')
  })

  it('a remote branch delete whose tracking probe fails with a non-Error reports its text', async () => {
    const script = hostScript(root)
      .when(invoked('remote'), okResult('origin\n'))
      .when(TRACKING, () => { throw 'the pipe broke' })
    expect((await refusal(script, deleteRemote)).message).toContain('the pipe broke')
  })

  it('a cancelled remote-tracking probe reports cancelled', async () => {
    const script = hostScript(root).when(invoked('remote'), okResult('origin\n')).when(TRACKING, cancelledResult())
    expect((await refusal(script, deleteRemote)).code).toBe('cancelled')
  })

  it('a timed-out remote-tracking probe reports timeout', async () => {
    const script = hostScript(root).when(invoked('remote'), okResult('origin\n')).when(TRACKING, timedOutResult())
    expect((await refusal(script, deleteRemote)).code).toBe('timeout')
  })

  it('a stale remote-tracking ref refuses the delete', async () => {
    const script = hostScript(root).when(invoked('remote'), okResult('origin\n')).when(TRACKING, errorResult('', 1))
    expect(await refusal(script, deleteRemote)).toEqual({
      code: 'upstream-missing',
      message: 'remote-tracking ref is stale: refs/remotes/origin/main',
    })
  })

  it('a remote-tracking ref that is unsafe to pass refuses the delete', async () => {
    const script = hostScript(root).when(invoked('remote'), okResult('origin\n')).when(TRACKING, okResult('not a rev\n'))
    expect((await refusal(script, deleteRemote)).code).toBe('upstream-missing')
  })
})

describe('discard-all', () => {
  it('a discard-all whose status cannot spawn reports git-unavailable', async () => {
    const script = hostScript(root).when(STATUS, spawnFailure())
    const res = await refusal(script, { kind: 'discard-all' })
    expect(res.code).toBe('git-unavailable')
    expect(res.message).toContain('spawn git ENOENT')
  })

  it('a discard-all whose status fails with a non-Error reports its text', async () => {
    const script = hostScript(root).when(STATUS, () => { throw 'the pipe broke' })
    expect((await refusal(script, { kind: 'discard-all' })).message).toContain('the pipe broke')
  })

  it('a cancelled discard-all reports cancelled', async () => {
    const script = hostScript(root).when(STATUS, cancelledResult())
    expect((await refusal(script, { kind: 'discard-all' })).code).toBe('cancelled')
  })

  it('a timed-out discard-all reports timeout', async () => {
    const script = hostScript(root).when(STATUS, timedOutResult())
    expect((await refusal(script, { kind: 'discard-all' })).code).toBe('timeout')
  })

  it('a discard-all whose status fails reports the classified refusal', async () => {
    const script = hostScript(root).when(STATUS, errorResult('fatal: not a git repository\n', 128))
    expect((await refusal(script, { kind: 'discard-all' })).code).toBe('git-error')
  })

  it('a status killed without a signal reports the classified refusal', async () => {
    const script = hostScript(root).when(STATUS, okResult('', { exitCode: null }))
    expect(await refusal(script, { kind: 'discard-all' })).toEqual({ code: 'git-error', message: 'git exited -1' })
  })

  it('a discard-all whose status was clipped refuses the whole set', async () => {
    const script = hostScript(root).when(STATUS, lossyResult(`?? a.txt${NUL}`))
    const res = await refusal(script, { kind: 'discard-all' })
    expect(res.code).toBe('status-lossy')
    expect(res.message).toContain('refusing to discard an incomplete change set')
  })

  it('a discard-all with only staged changes samples without discarding', async () => {
    const script = topThenVanish(root).when(STATUS, okResult(`M  a.txt${NUL}`))
    expect(await refusal(script, { kind: 'discard-all' }, {}, '')).toEqual({ code: 'git-error', message: 'snapshot after action failed' })
    expect(script.calls.some(call => call.includes('restore'))).toBe(false)
  })
})

describe('discard', () => {
  /**
   * A host whose sample lists the given porcelain records.
   * @param porcelainText - the status records the sample reads.
   * @param allowed - how many workspace probes resolve before the sample fails.
   * @param fs - the filesystem face the discard reads.
   * @returns the script to add command answers to.
   */
  function listing (porcelainText: string, allowed: number, fs?: SnapshotDeps['fs']): Script {
    return topThenVanish(root, allowed, fs).when(STATUS, okResult(porcelainText))
  }

  it('a discard whose sample fails falls through to the plain restore', async () => {
    const script = listing(porcelain('?? u.txt'), 1)
    const res = await refusal(script, { kind: 'discard', paths: ['u.txt'] })
    expect(res.code).toBe('git-unavailable')
    // Without a sample the host cannot tell untracked from tracked, so the
    // whole selection goes to `git restore` — which is what refused here.
    expect(res.message).toContain('git restore -- u.txt')
  })

  it('a discard of an untracked path already gone samples again and reports the failed sample', async () => {
    const script = listing(porcelain('?? u.txt'), 2)
    expect(await refusal(script, { kind: 'discard', paths: ['u.txt'] }, {}, '')).toEqual({ code: 'git-error', message: 'snapshot after action failed' })
  })

  it('a discard with no resolvable repository root refuses', async () => {
    const script = listing(porcelain('?? u.txt'), 2, fsWith({ realpath: async () => { throw new Error('EPERM') } }))
    expect(await refusal(script, { kind: 'discard', paths: ['u.txt'] })).toEqual({ code: 'git-error', message: 'repository root unavailable' })
  })

  it('an unsafe path from the sample refuses the batch', async () => {
    const script = listing(porcelain('?? ../evil'), 2)
    expect((await refusal(script, { kind: 'discard', paths: ['../evil'] })).code).toBe('invalid-path')
  })

  it('an untracked link whose directory cannot be resolved refuses the batch', async () => {
    const target = join(root, 'sub', 'link.txt')
    const link = { isFile: (): boolean => false, isDirectory: (): boolean => false, isSymbolicLink: (): boolean => true }
    const fs = fsWith({
      lstat: async path => (path === target ? link : await createFsDeps().lstat(path)),
      realpath: async (path) => {
        // The link itself resolves to nothing and its own directory cannot be
        // placed either, so neither containment rule can admit the removal.
        if (path === target || path === join(root, 'sub')) throw new Error('ENOENT')
        return createFsDeps().realpath(path)
      },
    })
    const script = listing(porcelain('?? sub/link.txt'), 2, fs)
    expect(await refusal(script, { kind: 'discard', paths: ['sub/link.txt'] })).toEqual({
      code: 'invalid-path',
      message: 'path escapes repository: sub/link.txt',
    })
  })

  it('an untracked file the filesystem cannot resolve refuses the batch', async () => {
    writeFileSync(join(root, 'unresolvable.txt'), 'x')
    const fs = fsWith({
      realpath: async (path) => {
        if (path === join(root, 'unresolvable.txt')) throw new Error('ENOENT')
        return createFsDeps().realpath(path)
      },
    })
    const script = listing(porcelain('?? unresolvable.txt'), 2, fs)
    expect(await refusal(script, { kind: 'discard', paths: ['unresolvable.txt'] })).toEqual({
      code: 'invalid-path',
      message: 'path escapes repository: unresolvable.txt',
    })
  })

  it('a removal that fails names the path and the tracked half that never ran', async () => {
    writeFileSync(join(root, 'u.txt'), 'x')
    writeFileSync(join(root, 'a.txt'), 'x')
    const fs = fsWith({ remove: async () => { throw 'the trash refused' } })
    const script = listing(porcelain('?? u.txt', ' M a.txt'), 2, fs)
    const res = await refusal(script, { kind: 'discard', paths: ['u.txt', 'a.txt'] }, {}, '')
    expect(res.code).toBe('git-error')
    expect(res.message).toContain('could not discard 1 path(s): u.txt: the trash refused')
    expect(res.message).toContain('1 tracked path(s) not restored')
  })

  it('a removal that fails with no tracked half names only the path', async () => {
    writeFileSync(join(root, 'u.txt'), 'x')
    const fs = fsWith({ remove: async () => { throw new Error('EPERM') } })
    const script = listing(porcelain('?? u.txt'), 2, fs)
    expect((await refusal(script, { kind: 'discard', paths: ['u.txt'] })).message).toBe('could not discard 1 path(s): u.txt: EPERM')
  })
})

describe('action contention and abort', () => {
  it('an action that loses the index lock retries once before reporting', async () => {
    const script = topThenVanish(root).when(
      invoked('add'),
      counted(1, errorResult("fatal: Unable to create '.git/index.lock': File exists.\n", 128), okResult('')),
    )
    expect(await refusal(script, { kind: 'stage', paths: ['a.txt'] })).toEqual({ code: 'git-error', message: 'snapshot after action failed' })
    expect(script.calls.filter(call => call.includes('add')).length).toBe(2)
  })

  it('an action that keeps losing the index lock reports git-busy', async () => {
    const script = hostScript(root).when(invoked('add'), errorResult("fatal: Unable to create '.git/index.lock': File exists.\n", 128))
    expect((await refusal(script, { kind: 'stage', paths: ['a.txt'] })).code).toBe('index-busy')
    expect(script.calls.filter(call => call.includes('add')).length).toBe(2)
  })

  it('an action whose command cannot spawn reports git-unavailable', async () => {
    const script = hostScript(root).when(invoked('add'), spawnFailure())
    const res = await refusal(script, { kind: 'stage', paths: ['a.txt'] })
    expect(res.code).toBe('git-unavailable')
    expect(res.message).toContain('spawn git ENOENT')
  })

  it('an action whose command fails with a non-Error reports its text', async () => {
    const script = hostScript(root).when(invoked('add'), () => { throw 'the pipe broke' })
    expect((await refusal(script, { kind: 'stage', paths: ['a.txt'] })).message).toContain('the pipe broke')
  })

  it('a network push whose command cannot spawn reports the scrubbed text', async () => {
    const script = topThenVanish(root).when(invoked('push'), () => {
      throw new Error('fatal: unable to access https://user:secret@example.invalid/repo/')
    })
    const res = await refusal(script, { kind: 'push' })
    expect(res.code).toBe('git-unavailable')
    expect(res.message).toContain('unable to access')
    expect(res.message).not.toContain('secret')
  })

  it('an action killed without a signal reports the classified refusal', async () => {
    const script = hostScript(root).when(invoked('add'), okResult('', { exitCode: null }))
    expect(await refusal(script, { kind: 'stage', paths: ['a.txt'] })).toEqual({ code: 'git-error', message: 'git exited -1' })
  })

  it('a cancelled action reports cancelled', async () => {
    const script = hostScript(root).when(invoked('add'), cancelledResult())
    expect((await refusal(script, { kind: 'stage', paths: ['a.txt'] })).code).toBe('cancelled')
  })

  it('a timed-out action reports timeout', async () => {
    const script = hostScript(root).when(invoked('add'), timedOutResult())
    expect((await refusal(script, { kind: 'stage', paths: ['a.txt'] })).code).toBe('timeout')
  })

  it('a commit with an empty message is refused by the planner without one', async () => {
    const script = hostScript(root)
    expect(await refusal(script, { kind: 'commit', message: '  ' })).toEqual({ code: 'empty-message', message: undefined })
    expect(script.calls.some(call => call.includes('commit'))).toBe(false)
  })

  it('a conflicted cherry-pick whose abort succeeds reports the pick as cancelled', async () => {
    const script = hostScript(root)
      .when(invoked('cherry-pick', '--end-of-options'), errorResult('CONFLICT (content): Merge conflict in a.txt\n', 1))
      .when(invoked('cherry-pick', '--abort'), okResult(''))
    const res = await refusal(script, { kind: 'cherry-pick', commit: REV })
    expect(res.code).toBe('pick-conflict')
    expect(res.message).toContain('CONFLICT (content)')
  })

  it('a conflicted cherry-pick whose abort loses the index lock retries once', async () => {
    const script = hostScript(root)
      .when(invoked('cherry-pick', '--end-of-options'), errorResult('CONFLICT (content): Merge conflict in a.txt\n', 1))
      .when(invoked('cherry-pick', '--abort'), counted(1, errorResult("fatal: Unable to create '.git/index.lock': File exists.\n", 128), okResult('')))
    expect((await refusal(script, { kind: 'cherry-pick', commit: REV })).code).toBe('pick-conflict')
    expect(script.calls.filter(call => call.includes('--abort')).length).toBe(2)
  })

  it('a conflicted cherry-pick whose abort fails reports the state as stuck', async () => {
    const script = hostScript(root)
      .when(invoked('cherry-pick', '--end-of-options'), errorResult('CONFLICT (content): Merge conflict in a.txt\n', 1))
      .when(invoked('cherry-pick', '--abort'), errorResult('fatal: no cherry-pick in progress\n', 1))
    expect((await refusal(script, { kind: 'cherry-pick', commit: REV })).code).toBe('pick-stuck')
  })

  it('a conflicted merge whose abort succeeds reports the merge as cancelled', async () => {
    const script = hostScript(root)
      .when(invoked('merge', '--end-of-options'), errorResult('CONFLICT (content): Merge conflict in a.txt\n', 1))
      .when(invoked('merge', '--abort'), okResult(''))
    expect((await refusal(script, { kind: 'branch-merge', name: 'dev' })).code).toBe('merge-conflict')
  })

  it('a cherry-pick of a merge commit reports the pick refusal rather than the revert one', async () => {
    const script = hostScript(root).when(
      invoked('cherry-pick', '--end-of-options'),
      errorResult('error: commit is a merge but no -m option was given\n', 1),
    )
    expect((await refusal(script, { kind: 'cherry-pick', commit: REV })).code).toBe('pick-merge')
  })

  it('a stash push with nothing to stash is reported as a failure', async () => {
    const script = hostScript(root).when(invoked('stash', 'push'), okResult('', { stderr: 'No local changes to save\n' }))
    expect(await refusal(script, { kind: 'stash-push' })).toEqual({ code: 'git-error', message: 'No local changes to save' })
  })

  it('a stash-then-switch whose stash finds nothing reports the block with git\'s own sentence', async () => {
    const script = hostScript(root).when(invoked('stash', 'push'), okResult('', { stderr: 'No local changes to save\n' }))
    const res = await refusal(script, { kind: 'branch-checkout', name: 'dev', stashMessage: 'wip' })
    expect(res.code).toBe('local-changes-block')
    expect(res.message).toContain('No local changes to save')
  })

  it('a stash-then-switch whose switch cannot spawn reports the changes are stashed', async () => {
    const script = hostScript(root)
      .when(invoked('stash', 'push'), okResult('Saved working directory\n'))
      .when(invoked('checkout'), spawnFailure())
    const res = await refusal(script, { kind: 'branch-checkout', name: 'dev', stashMessage: 'wip' })
    expect(res.code).toBe('stash-switch-failed')
    expect(res.message).toContain('spawn git ENOENT')
    expect(res.message).toContain('step 2/2')
  })

  it('a stash-then-switch whose switch is cancelled reports the changes are stashed', async () => {
    const script = hostScript(root)
      .when(invoked('stash', 'push'), okResult('Saved working directory\n'))
      .when(invoked('checkout'), cancelledResult())
    expect(await refusal(script, { kind: 'branch-checkout', name: 'dev', stashMessage: 'wip' })).toEqual({
      code: 'stash-switch-failed',
      message: 'cancelled (step 2/2: git checkout dev --)',
    })
  })

  it('a stash-then-switch whose switch times out reports the changes are stashed', async () => {
    const script = hostScript(root)
      .when(invoked('stash', 'push'), okResult('Saved working directory\n'))
      .when(invoked('checkout'), timedOutResult())
    expect((await refusal(script, { kind: 'branch-checkout', name: 'dev', stashMessage: 'wip' })).code).toBe('stash-switch-failed')
  })

  it('a stash-then-switch whose switch is refused reports the changes are stashed', async () => {
    const script = hostScript(root)
      .when(invoked('stash', 'push'), okResult('Saved working directory\n'))
      .when(invoked('checkout'), errorResult('error: Your local changes would be overwritten\n', 1))
    const res = await refusal(script, { kind: 'branch-checkout', name: 'dev', stashMessage: 'wip' })
    expect(res.code).toBe('stash-switch-failed')
    expect(res.message).toContain('step 2/2')
  })

  it('a completed action with a repository selector reports the failed sample', async () => {
    const script = topThenVanish(root).when(invoked('add'), okResult(''))
    expect(await refusal(script, { kind: 'stage', paths: ['a.txt'] }, {}, '')).toEqual({
      code: 'git-error',
      message: 'snapshot after action failed',
    })
  })

  it('a completed action without a selector reports the failed sample', async () => {
    const script = topThenVanish(root).when(invoked('fetch'), okResult(''))
    expect(await refusal(script, { kind: 'fetch' })).toEqual({
      code: 'git-error',
      message: 'snapshot after action failed',
    })
  })
})
