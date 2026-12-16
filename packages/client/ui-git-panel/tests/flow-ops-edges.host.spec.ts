/**
 * The refusal, rollback and "git answered something unexpected" arms of the Git
 * Flow runner.
 *
 * Everything in `flow-ops.ts` re-validates what the wire carries and takes back
 * what it created when a later step fails, so most of its surface is reachable
 * only with a git that answers one particular way: a probe cancelled or timed
 * out, a command that exits non-zero, an index lock, a remote that reports no
 * branch when the publish failed, a rollback that is itself refused. Those
 * answers are scripted by argv here, which is what makes each arm reachable
 * line by line; `flow-ops.spec.ts` holds the end-to-end behaviour of the same
 * sequences against real repositories.
 */
import { expect, it, afterEach } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { DEFAULT_CONFIG, isFlowAction, runFlowAction } from '../src/host/index.ts'
import { createFsDeps } from '../src/host/fs-deps.ts'
import { cancelledResult, cleanTempDirs, errorResult, fsWith, mkdirIn, okResult, Script, tempDir, timedOutResult, writeFileIn } from './queries-harness.host.ts'
import { failed, succeeded } from './result-helpers.ts'
import type { Matcher, Reaction } from './queries-harness.host.ts'
import type { GitPanelConfig, SnapshotDeps } from '../src/host/core.ts'
import type { FlowKind, FlowStrategy, GitAction, GitActionResult, GitCreatedCheckout } from '../src/types.ts'

/** The session every case in this suite runs as. */
const SID = 'flow-edges'

/** The commit oid a scripted ref probe reports for a base or target branch. */
const BASE_OID = 'b'.repeat(40)

/** The commit oid the flow branch carries after this request created it. */
const FLOW_OID = 'f'.repeat(40)

/** The commit oid some other process gave the flow branch. */
const OTHER_OID = 'a'.repeat(40)

/** The commit oid the checkout reported before the action ran. */
const START_OID = '5'.repeat(40)

/** The error member of a refused action. */
type ActionFailure = Extract<GitActionResult, { ok: false }>['error']

/** A `flow-start` action. */
type StartAction = Extract<GitAction, { kind: 'flow-start' }>

/** A `flow-finish` action. */
type FinishAction = Extract<GitAction, { kind: 'flow-finish' }>

/**
 * The failure a refused action reported.
 * @param result - the action's result.
 * @returns the refusal's code and, when it carried one, its message.
 */
function failureOf (result: GitActionResult): ActionFailure {
  return failed(result).error
}

/**
 * The checkout a successful action reported creating.
 * @param result - the action's result.
 * @returns the created-checkout description, or undefined when it reported none.
 */
function createdOf (result: GitActionResult): GitCreatedCheckout | undefined {
  const ok = succeeded(result)
  return 'snapshot' in ok ? ok.createdCheckout : undefined
}

/**
 * A primary checkout on disk. `<dir>/.git` is a real directory, so the host
 * resolves the repository's primary work tree from the filesystem instead of
 * spawning git in its parent.
 * @param prefix - the temp-directory prefix naming this fixture.
 * @returns the fixture's realpath.
 */
function fixtureRoot (prefix: string): string {
  const dir = tempDir(prefix)
  mkdirIn(dir, '.git')
  return dir
}

/**
 * Whether an argv is exactly one git command line, after the program name.
 * @param parts - the subcommand and its arguments, in order.
 * @returns whether an argv names exactly that command.
 */
function command (...parts: readonly string[]): Matcher {
  return argv => argv.length === parts.length + 1 && parts.every((part, index) => argv[index + 1] === part)
}

/**
 * Whether an argv is a `rev-parse` probe whose last argument is `ref`. Every
 * `hasRef` / `localRefOid` / `headOid` read has that spelling, and they differ
 * only in the ref, so one matcher answers a named ref whichever probe asked.
 * @param ref - the full ref name the probe ends with.
 * @returns whether an argv probes that ref.
 */
function refProbe (ref: string): Matcher {
  return argv => argv[0] === 'git' && argv[1] === 'rev-parse' && argv[argv.length - 1] === ref
}

/**
 * A reaction that answers the first read one way and every later read another.
 *
 * Several refs are read twice through the same argv: `hasRef` asks whether the
 * name exists, and the rollback's `localRefOid` asks whether it still points at
 * the commit this request made. Only the order tells them apart.
 * @param first - the answer to the first read.
 * @param rest - the answer to every later read.
 * @returns a reaction carrying its own counter.
 */
function readOnce (first: Reaction, rest: Reaction): Reaction {
  return atRead(1, first, rest)
}

/**
 * A reaction that answers its `index`th read one way and every other read
 * another, resolving whichever of the two is itself a reaction.
 * @param index - the 1-based read this answer is for.
 * @param answer - the answer to that read.
 * @param other - the answer to every other read.
 * @returns a reaction carrying its own counter.
 */
function atRead (index: number, answer: Reaction, other: Reaction = okResult(`${BASE_OID}\n`)): Reaction {
  let reads = 0
  return async (argv, opts) => {
    reads += 1
    const chosen = reads === index ? answer : other
    return typeof chosen === 'function' ? await chosen(argv, opts) : chosen
  }
}

/**
 * A scripted host for one flow request.
 *
 * The two probes every request runs before its action are answered here — the
 * work-tree top and the common git dir — and `layout` replaces either for a
 * case that scripts a repository git cannot name.
 * @param root - the fixture's work-tree root.
 * @param layout - replacement answers for the two layout probes.
 * @returns the script, with the layout probes answered.
 */
function flowScript (root: string, layout: { readonly commonDir?: Reaction; readonly top?: Reaction } = {}): Script {
  return new Script(root)
    .when(command('rev-parse', '--git-common-dir'), layout.commonDir ?? okResult('.git\n'))
    .when(command('rev-parse', '--show-toplevel'), layout.top ?? okResult(`${root}\n`))
}

/**
 * Run one flow request against a script whose unscripted commands resolve a
 * zero-exit empty result, so a case names only the commands its branch reads.
 * @param script - the scripted git answers.
 * @param action - the flow action the request carries.
 * @param options - deps overrides and the panel config the request runs under.
 * @returns the action's result.
 */
async function runAction (
  script: Script,
  action: GitAction,
  options: { readonly over?: Partial<SnapshotDeps>; readonly config?: GitPanelConfig } = {},
): Promise<GitActionResult> {
  const deps = script.when(() => true, () => okResult('')).deps(options.over ?? {})
  return runFlowAction(deps, options.config ?? DEFAULT_CONFIG, { sessionId: SID, action })
}

/**
 * A `flow-start` request for a feature branch.
 * @param branch - the flow branch to create.
 * @param base - the branch it is cut from.
 * @param over - further action fields (`pushRemote`, `worktree`).
 * @returns the action a request carries.
 */
function startAction (branch: string, base: string, over: Partial<StartAction> = {}): GitAction {
  return { kind: 'flow-start', flow: 'feature', branch, base, ...over }
}

/**
 * A `flow-finish` request for a feature landing on `develop`.
 * @param over - the fields this case varies.
 * @returns the action a request carries.
 */
function finishAction (over: Partial<FinishAction> = {}): GitAction {
  return {
    kind: 'flow-finish', flow: 'feature', branch: 'feature/x', target: 'develop',
    strategy: 'merge', message: 'land it', ...over,
  }
}

/**
 * Answer the reads a flow start makes before it writes anything: the base ref
 * exists, the flow branch is absent until this request creates it and then
 * points at the commit the request recorded, and the checkout sits on a branch.
 * @param script - the script to extend.
 * @param branch - the flow branch the request names.
 * @param base - the branch it is cut from.
 * @param over - replacements for the branch the checkout sits on and for each
 * ref read, for a case that scripts a different history.
 * @returns the script with the prelude answered.
 */
function startPrelude (
  script: Script,
  branch: string,
  base: string,
  over: {
    readonly current?: Reaction
    readonly head?: Reaction
    readonly baseRef?: Reaction
    readonly branchRef?: Reaction
  } = {},
): Script {
  let branchReads = 0
  return script
    .when(refProbe(`refs/heads/${base}`), over.baseRef ?? okResult(`${BASE_OID}\n`))
    .when(refProbe(`refs/heads/${branch}`), over.branchRef ?? (() => {
      branchReads += 1
      return branchReads === 1 ? errorResult('', 1) : okResult(`${FLOW_OID}\n`)
    }))
    .when(refProbe('HEAD'), over.head ?? okResult(`${START_OID}\n`))
    .when(command('symbolic-ref', '--quiet', '--short', 'HEAD'), over.current ?? okResult('main\n'))
}

/**
 * Answer the reads a feature finish makes before it moves anything: both refs
 * exist, the work tree is clean, the checkout sits on the flow branch, and the
 * checkout has a commit.
 * @param script - the script to extend.
 * @param branch - the flow branch the request names.
 * @param target - the branch the finish lands on.
 * @param over - replacements for each read, for a case that scripts a missing
 * ref or a read that did not answer.
 * @returns the script with the prelude answered.
 */
function finishPrelude (
  script: Script,
  branch = 'feature/x',
  target = 'develop',
  over: {
    readonly current?: Reaction
    readonly head?: Reaction
    readonly branchRef?: Reaction
    readonly targetRef?: Reaction
  } = {},
): Script {
  return script
    .when(refProbe(`refs/heads/${branch}`), over.branchRef ?? okResult(`${FLOW_OID}\n`))
    .when(refProbe(`refs/heads/${target}`), over.targetRef ?? okResult(`${BASE_OID}\n`))
    .when(refProbe('HEAD'), over.head ?? okResult(`${START_OID}\n`))
    .when(command('symbolic-ref', '--quiet', '--short', 'HEAD'), over.current ?? okResult(`${branch}\n`))
}

/**
 * One `git worktree list --porcelain -z` record.
 * @param path - the checkout's path, as git would print it.
 * @param branch - the checked-out branch, or null for a detached record.
 * @returns the record, NUL-terminated the way the `-z` form prints one.
 */
function worktreeRecord (path: string, branch: string | null): string {
  return `worktree ${path}\0HEAD ${BASE_OID}\0${branch === null ? 'detached' : `branch refs/heads/${branch}`}\0\0`
}

afterEach(() => {
  cleanTempDirs()
})

// ── routing and the reads every request shares ──────────────────────────────

it('runs only the three flow actions and refuses every other kind', async () => {
  const root = fixtureRoot('gp-flow-edges-route-')
  expect(isFlowAction(startAction('feature/x', 'main'))).toBe(true)
  expect(isFlowAction(finishAction())).toBe(true)
  expect(isFlowAction({ kind: 'flow-integrate', develop: 'develop' })).toBe(true)
  expect(isFlowAction({ kind: 'fetch' })).toBe(false)

  const refused = await runAction(flowScript(root), { kind: 'fetch' })
  expect(refused.ok).toBe(false)
  expect(failureOf(refused)).toEqual({ code: 'invalid-name', message: 'not a flow action: fetch' })
})

it('refuses a flow kind the wire does not admit', async () => {
  const root = fixtureRoot('gp-flow-edges-kind-')
  // The declared union admits three kinds; a newer client may send a fourth,
  // and the runner must refuse it rather than read the branch as a flow branch.
  const start = { ...startAction('feature/x', 'main'), flow: 'nope' as FlowKind }
  expect(failureOf(await runAction(flowScript(root), start))).toEqual({
    code: 'invalid-name', message: 'the branch does not belong to this flow',
  })
  const finish = { ...finishAction(), flow: 'nope' as FlowKind }
  expect(failureOf(await runAction(flowScript(root), finish))).toEqual({
    code: 'invalid-name', message: 'the branch does not belong to this flow',
  })
})

it('refuses a start whose branch, base or remote name fails its check', async () => {
  const root = fixtureRoot('gp-flow-edges-names-')
  const script = flowScript(root)

  // A branch that carries the flow prefix but is not a safe ref name.
  expect(failureOf(await runAction(script, startAction('feature/a b', 'main'))).code).toBe('invalid-name')
  expect(failureOf(await runAction(script, startAction('feature/x', '-x')))).toEqual({
    code: 'invalid-name', message: 'unsafe base branch: -x',
  })
  expect(failureOf(await runAction(script, startAction('feature/x', 'main', { pushRemote: '-x' })))).toEqual({
    code: 'invalid-name', message: 'unsafe remote name: -x',
  })
})

it('reports a cancelled, timed-out or unspawnable probe as its own code', async () => {
  const root = fixtureRoot('gp-flow-edges-probe-')
  const probe = refProbe('refs/heads/main')

  const cancelled = await runAction(flowScript(root).when(probe, cancelledResult()), startAction('feature/x', 'main'))
  expect(failureOf(cancelled)).toEqual({ code: 'cancelled' })

  const timedOut = await runAction(flowScript(root).when(probe, timedOutResult()), startAction('feature/x', 'main'))
  expect(failureOf(timedOut)).toEqual({ code: 'timeout' })

  const failedToSpawn = await runAction(
    flowScript(root).when(probe, () => { throw new Error('spawn git ENOENT') }),
    startAction('feature/x', 'main'),
  )
  expect(failureOf(failedToSpawn)).toEqual({ code: 'git-unavailable', message: 'spawn git ENOENT' })
})

it('retries the read that lost an index-lock race and answers from the retry', async () => {
  const root = fixtureRoot('gp-flow-edges-lock-')
  let attempts = 0
  const script = startPrelude(flowScript(root), 'feature/x', 'main', {
    baseRef: () => {
      attempts += 1
      return attempts === 1
        ? errorResult("fatal: Unable to create '/repo/.git/index.lock': File exists.")
        : okResult(`${BASE_OID}\n`)
    },
  }).when(command('checkout', '-b', 'feature/x', 'main', '--'), okResult('switched\n'))

  const started = await runAction(script, startAction('feature/x', 'main'))
  expect(started.ok, JSON.stringify(started)).toBe(true)
  expect(attempts, 'the locked read is retried once').toBe(2)
})

it('treats a result that reports no exit code as a failed command', async () => {
  const root = fixtureRoot('gp-flow-edges-noexit-')
  const script = flowScript(root).when(refProbe('refs/heads/main'), okResult('', { exitCode: null }))

  const refused = await runAction(script, startAction('feature/x', 'main'))
  expect(failureOf(refused)).toEqual({ code: 'not-found', message: 'base branch not found: main' })
})

it('reports a cwd that is no repository before the action runs', async () => {
  const root = fixtureRoot('gp-flow-edges-norepo-')
  const refused = await runAction(
    flowScript(root, { top: errorResult('fatal: not a git repository (or any of the parent directories): .git', 128) }),
    startAction('feature/x', 'main'),
  )
  expect(failureOf(refused).code).toBe('not-a-git-repo')
})

it('reports a session whose cwd is unknown before the action runs', async () => {
  const root = fixtureRoot('gp-flow-edges-nocwd-')
  const refused = await runAction(flowScript(root), startAction('feature/x', 'main'), {
    over: { sessions: { liveCwd: () => undefined, persistedMeta: async () => undefined } },
  })
  expect(failureOf(refused).code).toBe('cwd-unavailable')
})

it('refuses a request whose repository selector the cwd cannot satisfy', async () => {
  const root = fixtureRoot('gp-flow-edges-selector-')
  const refused = await runFlowAction(flowScript(root).deps(), DEFAULT_CONFIG, {
    sessionId: SID,
    repo: 'nope',
    action: startAction('feature/x', 'main'),
  })
  expect(refused.ok).toBe(false)
  expect(failureOf(refused).code).toBe('invalid-repo')
})

// ── flow-start: refusals and rollbacks ──────────────────────────────────────

it('refuses a start whose base is missing or whose branch is taken', async () => {
  const root = fixtureRoot('gp-flow-edges-start-taken-')
  const missing = await runAction(
    flowScript(root).when(refProbe('refs/heads/main'), errorResult('', 1)),
    startAction('feature/x', 'main'),
  )
  expect(failureOf(missing)).toEqual({ code: 'not-found', message: 'base branch not found: main' })

  const taken = await runAction(flowScript(root), startAction('feature/x', 'main'))
  expect(failureOf(taken)).toEqual({ code: 'branch-exists', message: 'branch already exists: feature/x' })
})

it('refuses a start that names an unconfigured publish remote', async () => {
  const root = fixtureRoot('gp-flow-edges-start-remote-')
  const script = startPrelude(flowScript(root), 'feature/x', 'main').when(command('remote'), okResult('upstream\n'))

  expect(failureOf(await runAction(script, startAction('feature/x', 'main', { pushRemote: 'origin' })))).toEqual({
    code: 'invalid-name', message: 'remote not configured: origin',
  })
})

it('refuses a start whose publish-remote list cannot be read', async () => {
  const root = fixtureRoot('gp-flow-edges-start-remote-read-')
  const script = startPrelude(flowScript(root), 'feature/x', 'main').when(command('remote'), cancelledResult())

  expect(failureOf(await runAction(script, startAction('feature/x', 'main', { pushRemote: 'origin' })))).toEqual({
    code: 'cancelled',
  })
})

it('rolls a failed publish back onto the pre-op branch and deletes the created branch', async () => {
  const root = fixtureRoot('gp-flow-edges-start-rollback-')
  const script = startPrelude(flowScript(root), 'feature/x', 'main')
    .when(command('remote'), okResult('origin\n'))
    .when(command('checkout', '-b', 'feature/x', 'main', '--'), okResult('switched\n'))
    .when(command('push', '-u', 'origin', 'refs/heads/feature/x:refs/heads/feature/x'), errorResult('error: failed to push some refs', 1))
    .when(command('ls-remote', '--refs', 'origin', 'refs/heads/feature/x'), okResult(''))
    .when(command('branch', '-D', '--end-of-options', 'feature/x'), okResult(''))

  const refused = await runAction(script, startAction('feature/x', 'main', { pushRemote: 'origin' }))
  expect(failureOf(refused).code, 'the push refusal itself is reported once the rollback succeeded').toBe('push-rejected')
  expect(script.calls.some(argv => argv.join(' ') === 'git branch -D --end-of-options feature/x'), 'the created branch is deleted').toBe(true)
})

it('reports flow-partial when the start rollback cannot restore the pre-op branch', async () => {
  const root = fixtureRoot('gp-flow-edges-start-stuck-')
  const script = startPrelude(flowScript(root), 'feature/x', 'main')
    .when(command('remote'), okResult('origin\n'))
    .when(command('checkout', '-b', 'feature/x', 'main', '--'), okResult('switched\n'))
    .when(command('push', '-u', 'origin', 'refs/heads/feature/x:refs/heads/feature/x'), errorResult('error: failed to push some refs', 1))
    .when(command('ls-remote', '--refs', 'origin', 'refs/heads/feature/x'), okResult(''))
    .when(command('checkout', 'main', '--'), errorResult('fatal: branch is checked out elsewhere', 1))

  const refused = await runAction(script, startAction('feature/x', 'main', { pushRemote: 'origin' }))
  expect(failureOf(refused).code).toBe('flow-partial')
})

it('reports flow-partial when a detached start cannot be put back on its commit', async () => {
  const root = fixtureRoot('gp-flow-edges-start-detach-')
  // No branch to return to: the start must check the captured commit back out,
  // and a refusal there leaves the repository on the branch this start made.
  const script = startPrelude(flowScript(root), 'feature/x', 'main', {
    current: errorResult('fatal: ref HEAD is not a symbolic ref', 1),
  })
    .when(command('remote'), okResult('origin\n'))
    .when(command('checkout', '-b', 'feature/x', 'main', '--'), okResult('switched\n'))
    .when(command('push', '-u', 'origin', 'refs/heads/feature/x:refs/heads/feature/x'), errorResult('error: failed to push some refs', 1))
    .when(command('ls-remote', '--refs', 'origin', 'refs/heads/feature/x'), okResult(''))
    .when(command('checkout', '--detach', START_OID, '--'), errorResult('fatal: could not detach HEAD', 1))

  const refused = await runAction(script, startAction('feature/x', 'main', { pushRemote: 'origin' }))
  expect(failureOf(refused).code).toBe('flow-partial')
})

it('reports flow-partial without deleting a branch that moved after this start made it', async () => {
  const root = fixtureRoot('gp-flow-edges-start-moved-')
  let reads = 0
  const script = startPrelude(flowScript(root), 'feature/x', 'main', {
    branchRef: () => {
      reads += 1
      // The first read is the "is it taken" probe, the second the oid this start
      // recorded, the third the rollback's own proof: a different commit there
      // means another process moved the branch, which is not this start's to
      // delete.
      if (reads === 1) return errorResult('', 1)
      return okResult(`${reads === 2 ? FLOW_OID : OTHER_OID}\n`)
    },
  })
    .when(command('remote'), okResult('origin\n'))
    .when(command('checkout', '-b', 'feature/x', 'main', '--'), okResult('switched\n'))
    .when(command('push', '-u', 'origin', 'refs/heads/feature/x:refs/heads/feature/x'), errorResult('error: failed to push some refs', 1))
    .when(command('ls-remote', '--refs', 'origin', 'refs/heads/feature/x'), okResult(''))

  const refused = await runAction(script, startAction('feature/x', 'main', { pushRemote: 'origin' }))
  expect(failureOf(refused).code).toBe('flow-partial')
  expect(script.calls.some(argv => argv[1] === 'branch' && argv.includes('-D'))).toBe(false)
})

it('reports flow-partial when the rollback delete is itself refused', async () => {
  const root = fixtureRoot('gp-flow-edges-start-stuck-delete-')
  const script = startPrelude(flowScript(root), 'feature/x', 'main')
    .when(command('remote'), okResult('origin\n'))
    .when(command('checkout', '-b', 'feature/x', 'main', '--'), okResult('switched\n'))
    .when(command('push', '-u', 'origin', 'refs/heads/feature/x:refs/heads/feature/x'), errorResult('error: failed to push some refs', 1))
    .when(command('ls-remote', '--refs', 'origin', 'refs/heads/feature/x'), okResult(''))
    .when(command('branch', '-D', '--end-of-options', 'feature/x'), errorResult('error: cannot delete branch', 1))

  expect(failureOf(await runAction(script, startAction('feature/x', 'main', { pushRemote: 'origin' }))).code).toBe('flow-partial')
})

it('reports flow-partial when the delete of the develop this start created is refused', async () => {
  const root = fixtureRoot('gp-flow-edges-start-develop-stuck-')
  let developReads = 0
  const script = startPrelude(flowScript(root), 'feature/x', 'main')
    .when(refProbe('refs/heads/develop'), () => {
      developReads += 1
      return developReads === 1 ? errorResult('', 1) : okResult(`${BASE_OID}\n`)
    })
    .when(command('branch', '--end-of-options', 'develop', 'refs/heads/main'), okResult(''))
    .when(command('checkout', '-b', 'feature/x', 'develop', '--'), okResult(''))
    .when(command('remote'), okResult('origin\n'))
    .when(command('push', '-u', 'origin', 'refs/heads/feature/x:refs/heads/feature/x'), errorResult('error: failed to push some refs', 1))
    .when(command('ls-remote', '--refs', 'origin', 'refs/heads/feature/x'), okResult(''))
    .when(command('branch', '-D', '--end-of-options', 'develop'), errorResult('error: cannot delete branch', 1))

  expect(failureOf(await runAction(script, startAction('feature/x', 'main', { pushRemote: 'origin' }))).code).toBe('flow-partial')
})

it('keeps the repository untouched when the remote may already hold the pushed branch', async () => {
  const root = fixtureRoot('gp-flow-edges-start-orphan-')
  const script = startPrelude(flowScript(root), 'feature/x', 'main')
    .when(command('remote'), okResult('origin\n'))
    .when(command('checkout', '-b', 'feature/x', 'main', '--'), okResult(''))
    .when(command('push', '-u', 'origin', 'refs/heads/feature/x:refs/heads/feature/x'), errorResult('error: failed to push some refs', 1))
    .when(command('ls-remote', '--refs', 'origin', 'refs/heads/feature/x'), okResult('deadbeef\trefs/heads/feature/x\n'))

  const refused = await runAction(script, startAction('feature/x', 'main', { pushRemote: 'origin' }))
  expect(failureOf(refused).code).toBe('flow-partial')
  expect(script.calls.some(argv => argv[1] === 'branch' && argv.includes('-D')), 'the local branch is kept for inspection').toBe(false)
})

it('reports flow-partial when the remote probe after a failed publish does not answer', async () => {
  const root = fixtureRoot('gp-flow-edges-start-unreadable-')
  const script = startPrelude(flowScript(root), 'feature/x', 'main')
    .when(command('remote'), okResult('origin\n'))
    .when(command('checkout', '-b', 'feature/x', 'main', '--'), okResult(''))
    .when(command('push', '-u', 'origin', 'refs/heads/feature/x:refs/heads/feature/x'), errorResult('error: failed to push some refs', 1))
    .when(command('ls-remote', '--refs', 'origin', 'refs/heads/feature/x'), cancelledResult())

  const refused = await runAction(script, startAction('feature/x', 'main', { pushRemote: 'origin' }))
  expect(failureOf(refused).code).toBe('flow-partial')
  expect(script.calls.some(argv => argv[1] === 'branch' && argv.includes('-D'))).toBe(false)
})

it('reports flow-partial when the remote reports an object id that is not one', async () => {
  const root = fixtureRoot('gp-flow-edges-start-badoid-')
  const script = startPrelude(flowScript(root), 'feature/x', 'main')
    .when(command('remote'), okResult('origin\n'))
    .when(command('checkout', '-b', 'feature/x', 'main', '--'), okResult(''))
    .when(command('push', '-u', 'origin', 'refs/heads/feature/x:refs/heads/feature/x'), errorResult('error: failed to push some refs', 1))
    .when(command('ls-remote', '--refs', 'origin', 'refs/heads/feature/x'), okResult('not-an-oid\trefs/heads/feature/x\n'))

  const refused = await runAction(script, startAction('feature/x', 'main', { pushRemote: 'origin' }))
  expect(failureOf(refused).code).toBe('flow-partial')
  expect(failureOf(refused).message, 'the push refusal is what the caller sees').toMatch(/failed to push/)
  expect(script.calls.some(argv => argv[1] === 'branch' && argv.includes('-D')), 'a remote id that is not one is never read as "no branch"').toBe(false)
})

it('publishes the new branch and reports the commit it was created at', async () => {
  const root = fixtureRoot('gp-flow-edges-start-push-')
  const script = startPrelude(flowScript(root), 'feature/x', 'main')
    .when(command('remote'), okResult('origin\n'))
    .when(command('checkout', '-b', 'feature/x', 'main', '--'), okResult('switched\n'))
    .when(command('push', '-u', 'origin', 'refs/heads/feature/x:refs/heads/feature/x'), okResult('branch set up\n'))

  const started = await runAction(script, startAction('feature/x', 'main', { pushRemote: 'origin' }))
  expect(started.ok, JSON.stringify(started)).toBe(true)
  const ok = succeeded(started)
  expect('snapshot' in ok ? ok.output : undefined).toBe('branch set up\n')
})

it('reports a start that could not name the commit its branch was created at', async () => {
  const root = fixtureRoot('gp-flow-edges-start-nocommit-')
  const script = startPrelude(flowScript(root), 'feature/x', 'main', {
    branchRef: errorResult('', 1),
  }).when(command('checkout', '-b', 'feature/x', 'main', '--'), okResult(''))

  expect(failureOf(await runAction(script, startAction('feature/x', 'main')))).toEqual({
    code: 'git-error', message: 'created flow branch has no commit: feature/x',
  })
})

it('reports a start whose created-branch read did not answer at all', async () => {
  const root = fixtureRoot('gp-flow-edges-start-nocommit-read-')
  let reads = 0
  const script = startPrelude(flowScript(root), 'feature/x', 'main', {
    branchRef: () => {
      reads += 1
      return reads === 1 ? errorResult('', 1) : cancelledResult()
    },
  }).when(command('checkout', '-b', 'feature/x', 'main', '--'), okResult(''))

  expect(failureOf(await runAction(script, startAction('feature/x', 'main'))).code).toBe('git-error')
})

it('hands the checked-out branch output back when the start runs in this checkout', async () => {
  const root = fixtureRoot('gp-flow-edges-start-output-')
  const script = startPrelude(flowScript(root), 'feature/x', 'main')
    .when(command('checkout', '-b', 'feature/x', 'main', '--'), okResult('Switched to a new branch\n'))

  const started = await runAction(script, startAction('feature/x', 'main'))
  expect(started.ok, JSON.stringify(started)).toBe(true)
  const ok = succeeded(started)
  expect('snapshot' in ok ? ok.output : undefined).toBe('Switched to a new branch\n')
  expect('snapshot' in ok ? ok.createdCheckout : undefined, 'a start in this checkout describes no created checkout').toBeUndefined()
})

it('creates develop from the chosen base on a first feature start and cuts the branch from it', async () => {
  const root = fixtureRoot('gp-flow-edges-start-develop-')
  const script = startPrelude(flowScript(root), 'feature/x', 'main')
    .when(refProbe('refs/heads/develop'), errorResult('', 1))
    .when(command('branch', '--end-of-options', 'develop', 'refs/heads/main'), okResult(''))
    .when(command('checkout', '-b', 'feature/x', 'develop', '--'), okResult(''))

  const started = await runAction(script, startAction('feature/x', 'main'))
  expect(started.ok, JSON.stringify(started)).toBe(true)
  expect(script.calls.some(argv => argv.join(' ') === 'git branch --end-of-options develop refs/heads/main')).toBe(true)
  expect(script.calls.some(argv => argv.join(' ') === 'git checkout -b feature/x develop --'), 'the branch is cut from the develop this start made').toBe(true)
})

it('reports the refusal of the develop it created when that cannot be made either', async () => {
  const root = fixtureRoot('gp-flow-edges-start-develop-refused-')
  const script = startPrelude(flowScript(root), 'feature/x', 'main')
    .when(refProbe('refs/heads/develop'), errorResult('', 1))
    .when(command('branch', '--end-of-options', 'develop', 'refs/heads/main'), errorResult('fatal: a branch named develop already exists', 1))

  expect(failureOf(await runAction(script, startAction('feature/x', 'main'))).code).toBe('branch-exists')
})

it('takes back the develop a refused first feature start created', async () => {
  const root = fixtureRoot('gp-flow-edges-start-develop-undo-')
  let developReads = 0
  const script = startPrelude(flowScript(root), 'feature/x', 'main')
    .when(refProbe('refs/heads/develop'), () => {
      developReads += 1
      return developReads === 1 ? errorResult('', 1) : okResult(`${BASE_OID}\n`)
    })
    .when(command('branch', '--end-of-options', 'develop', 'refs/heads/main'), okResult(''))
    .when(command('checkout', '-b', 'feature/x', 'develop', '--'), errorResult('fatal: a branch named feature/x already exists', 1))
    .when(command('branch', '-D', '--end-of-options', 'develop'), okResult(''))

  const refused = await runAction(script, startAction('feature/x', 'main'))
  expect(failureOf(refused).code).toBe('branch-exists')
  expect(script.calls.some(argv => argv.join(' ') === 'git branch -D --end-of-options develop'), 'the develop this start created is deleted').toBe(true)
})

it('leaves a develop that already existed alone when the start is refused', async () => {
  const root = fixtureRoot('gp-flow-edges-start-develop-kept-')
  const script = startPrelude(flowScript(root), 'feature/x', 'main')
    .when(command('checkout', '-b', 'feature/x', 'main', '--'), errorResult('fatal: a branch named feature/x already exists', 1))

  expect(failureOf(await runAction(script, startAction('feature/x', 'main'))).code).toBe('branch-exists')
  expect(script.calls.some(argv => argv[1] === 'branch' && argv.includes('-D')), 'develop predates this start and is never deleted').toBe(false)
})

it('reports a snapshot that could not be taken after the action ran', async () => {
  const root = fixtureRoot('gp-flow-edges-snapshot-')
  let tops = 0
  const script = startPrelude(flowScript(root, {
    top: () => {
      tops += 1
      return tops === 1 ? okResult(`${root}\n`) : errorResult('fatal: not a git repository', 128)
    },
  }), 'feature/x', 'main')
    .when(command('checkout', '-b', 'feature/x', 'main', '--'), okResult(''))

  expect(failureOf(await runAction(script, startAction('feature/x', 'main')))).toEqual({
    code: 'flow-partial', message: 'snapshot after action failed',
  })
})

// ── flow-start with `worktree`: planning ────────────────────────────────────

it('refuses a worktree start when no work tree owns the repository', async () => {
  const root = fixtureRoot('gp-flow-edges-wt-noprimary-')
  const script = startPrelude(
    flowScript(root, { commonDir: errorResult('fatal: not a git repository', 128) }), 'feature/x', 'main',
  )

  expect(failureOf(await runAction(script, startAction('feature/x', 'main', { worktree: true })))).toEqual({
    code: 'not-a-git-repo', message: `no work tree owns the repository of: ${root}`,
  })
})

it('refuses a worktree start whose branch cannot become a pool path', async () => {
  const root = fixtureRoot('gp-flow-edges-wt-path-')
  const script = startPrelude(flowScript(root), 'feature//x', 'main')

  expect(failureOf(await runAction(script, startAction('feature//x', 'main', { worktree: true })))).toEqual({
    code: 'invalid-name', message: 'the branch cannot become a worktree path: feature//x',
  })
  expect(existsSync(join(root, '.agents')), 'the refusal leaves the repository untouched').toBe(false)
})

it('refuses a worktree start whose pool the session cannot address', async () => {
  const root = fixtureRoot('gp-flow-edges-wt-unreachable-')
  // The session sits in a subdirectory: the pool is under the root, which no
  // door reaches from there without a workspace file.
  const inside = mkdirIn(root, 'sub')
  const script = startPrelude(flowScript(root), 'feature/x', 'main')

  const refused = await runAction(script, startAction('feature/x', 'main', { worktree: true }), {
    over: { sessions: { liveCwd: () => inside, persistedMeta: async () => undefined } },
  })
  expect(failureOf(refused)).toEqual({ code: 'flow-worktree-unreachable', message: root })
})

it('reports a missing session cwd when the pool is planned', async () => {
  const root = fixtureRoot('gp-flow-edges-wt-nocwd-')
  // The session's directory is resolved once for the request and once for the
  // plan; a session whose directory is forgotten in between must be refused
  // rather than planned against a path nothing can reach.
  let lookups = 0
  const script = startPrelude(flowScript(root), 'feature/x', 'main')

  const refused = await runAction(script, startAction('feature/x', 'main', { worktree: true }), {
    over: {
      sessions: {
        liveCwd: () => {
          lookups += 1
          return lookups === 1 ? root : ''
        },
        persistedMeta: async () => undefined,
      },
    },
  })
  expect(failureOf(refused).code).toBe('cwd-unavailable')
})

it('refuses a worktree start whose pool resolves outside the checkout', async () => {
  const root = fixtureRoot('gp-flow-edges-wt-escape-')
  const outside = tempDir('gp-flow-edges-wt-outside-')
  const destination = join(root, '.agents', 'worktrees', 'feature', 'x')
  const realFs = createFsDeps()
  const script = startPrelude(flowScript(root), 'feature/x', 'main')

  const refused = await runAction(script, startAction('feature/x', 'main', { worktree: true }), {
    over: {
      fs: fsWith({
        realpath: async path => (path === destination ? join(outside, 'worktrees') : realFs.realpath(path)),
      }),
    },
  })
  expect(failureOf(refused)).toEqual({
    code: 'invalid-path', message: `the worktree pool leaves the checkout: ${join(root, '.agents', 'worktrees')}`,
  })
})

// ── flow-start with `worktree`: creation and rollback ───────────────────────

it('describes the checkout a worktree start created as a selector the list carries', async () => {
  const root = fixtureRoot('gp-flow-edges-wt-created-')
  const destination = join(root, '.agents', 'worktrees', 'feature', 'x')
  const script = startPrelude(flowScript(root), 'feature/x', 'main')
    .when(command('worktree', 'add', '-b', 'feature/x', '--', destination, 'main'), () => {
      mkdirIn(root, join('.agents', 'worktrees', 'feature', 'x'))
      return okResult('')
    })

  const started = await runAction(script, startAction('feature/x', 'main', { worktree: true }))
  expect(started.ok, JSON.stringify(started)).toBe(true)
  expect(createdOf(started)).toEqual({
    root: destination, branch: 'feature/x', selector: '.agents/worktrees/feature/x',
  })
  expect(readFileSync(join(root, '.agents', 'worktrees', '.gitignore'), 'utf8'), 'the pool hides itself from status').toBe('*\n')
  expect(existsSync(destination), 'the checkout this start made is kept').toBe(true)
})

it('leaves an existing pool without the self-ignoring file', async () => {
  const root = fixtureRoot('gp-flow-edges-wt-pool-')
  const destination = join(root, '.agents', 'worktrees', 'feature', 'x')
  mkdirIn(root, join('.agents', 'worktrees', 'someone-elses'))
  const script = startPrelude(flowScript(root), 'feature/x', 'main')
    .when(command('worktree', 'add', '-b', 'feature/x', '--', destination, 'main'), () => {
      mkdirIn(root, join('.agents', 'worktrees', 'feature', 'x'))
      return okResult('')
    })

  const started = await runAction(script, startAction('feature/x', 'main', { worktree: true }))
  expect(started.ok, JSON.stringify(started)).toBe(true)
  expect(existsSync(join(root, '.agents', 'worktrees', '.gitignore')), 'a pool that predates the start is left alone').toBe(false)
})

it('keeps the checkout working when the pool cannot be hidden from status', async () => {
  const root = fixtureRoot('gp-flow-edges-wt-pool-readonly-')
  const destination = join(root, '.agents', 'worktrees', 'feature', 'x')
  const script = startPrelude(flowScript(root), 'feature/x', 'main')
    .when(command('worktree', 'add', '-b', 'feature/x', '--', destination, 'main'), () => {
      mkdirIn(root, join('.agents', 'worktrees', 'feature', 'x'))
      return okResult('')
    })

  const started = await runAction(script, startAction('feature/x', 'main', { worktree: true }), {
    over: {
      fs: fsWith({ writeExclusive: async () => { throw new Error('EACCES: read-only file system') } }),
    },
  })
  expect(started.ok, 'the checkout exists, so an unwritable pool is not fatal').toBe(true)
})

it('removes the empty directory and the branch a refused worktree add left behind', async () => {
  const root = fixtureRoot('gp-flow-edges-wt-refused-')
  const destination = join(root, '.agents', 'worktrees', 'feature', 'x')
  // git creates the branch and the leading directories before it validates the
  // destination, so a retry would otherwise trip over both.
  const script = startPrelude(flowScript(root), 'feature/x', 'main', {
    branchRef: readOnce(errorResult('', 1), okResult(`${BASE_OID}\n`)),
  })
    .when(command('worktree', 'add', '-b', 'feature/x', '--', destination, 'main'), () => {
      mkdirIn(root, join('.agents', 'worktrees', 'feature', 'x'))
      return errorResult('fatal: could not create directory', 128)
    })
    .when(command('branch', '-D', '--end-of-options', 'feature/x'), okResult(''))

  const refused = await runAction(script, startAction('feature/x', 'main', { worktree: true }))
  expect(refused.ok).toBe(false)
  expect(existsSync(destination), 'the empty shell left by git is removed').toBe(false)
  expect(script.calls.some(argv => argv.join(' ') === 'git branch -D --end-of-options feature/x'), 'the branch git created is deleted').toBe(true)
})

it('leaves a destination that already had content when the worktree add is refused', async () => {
  const root = fixtureRoot('gp-flow-edges-wt-taken-')
  const destination = join(root, '.agents', 'worktrees', 'feature', 'x')
  mkdirIn(root, join('.agents', 'worktrees', 'feature', 'x'))
  const script = startPrelude(flowScript(root), 'feature/x', 'main', {
    branchRef: readOnce(errorResult('', 1), okResult(`${BASE_OID}\n`)),
  })
    .when(command('worktree', 'add', '-b', 'feature/x', '--', destination, 'main'), errorResult('fatal: already exists', 128))
    .when(command('branch', '-D', '--end-of-options', 'feature/x'), okResult(''))

  expect((await runAction(script, startAction('feature/x', 'main', { worktree: true }))).ok).toBe(false)
  expect(existsSync(destination), 'a directory that predated the request is never removed').toBe(true)
})

it('keeps a branch another process created at a different commit', async () => {
  const root = fixtureRoot('gp-flow-edges-wt-foreign-')
  const destination = join(root, '.agents', 'worktrees', 'feature', 'x')
  let reads = 0
  const script = startPrelude(flowScript(root), 'feature/x', 'main', {
    branchRef: () => {
      reads += 1
      return reads === 1 ? errorResult('', 1) : okResult(`${OTHER_OID}\n`)
    },
  }).when(command('worktree', 'add', '-b', 'feature/x', '--', destination, 'main'), errorResult('fatal: invalid reference', 128))

  expect((await runAction(script, startAction('feature/x', 'main', { worktree: true }))).ok).toBe(false)
  expect(script.calls.some(argv => argv[1] === 'branch' && argv.includes('-D')), 'a branch at another commit is not this start\'s to delete').toBe(false)
})

it('removes a checkout that landed outside the pool and takes its branch with it', async () => {
  const root = fixtureRoot('gp-flow-edges-wt-landed-out-')
  const outside = tempDir('gp-flow-edges-wt-landed-')
  const destination = join(root, '.agents', 'worktrees', 'feature', 'x')
  const realFs = createFsDeps()
  let destinationReads = 0
  let branchReads = 0
  const script = startPrelude(flowScript(root), 'feature/x', 'main', {
    branchRef: () => {
      branchReads += 1
      return branchReads === 1 ? errorResult('', 1) : okResult(`${BASE_OID}\n`)
    },
  })
    .when(command('worktree', 'add', '-b', 'feature/x', '--', destination, 'main'), () => {
      mkdirIn(root, join('.agents', 'worktrees', 'feature', 'x'))
      return okResult('')
    })
    .when(command('worktree', 'remove', '--force', '--', destination), okResult(''))
    .when(command('branch', '-D', '--end-of-options', 'feature/x'), okResult(''))

  const refused = await runAction(script, startAction('feature/x', 'main', { worktree: true }), {
    over: {
      fs: fsWith({
        realpath: async (path) => {
          if (path !== destination) return realFs.realpath(path)
          destinationReads += 1
          // The pool does not exist while the plan proves containment; once git
          // has created it, it resolves somewhere else entirely.
          if (destinationReads === 1) throw new Error('ENOENT: no such file or directory')
          return join(outside, 'worktrees', 'feature', 'x')
        },
      }),
    },
  })
  expect(failureOf(refused)).toEqual({
    code: 'invalid-path', message: `the worktree landed outside the checkout: ${destination}`,
  })
  expect(script.calls.some(argv => argv.join(' ') === `git worktree remove --force -- ${destination}`), 'the stray checkout is removed').toBe(true)
  expect(script.calls.some(argv => argv.join(' ') === 'git branch -D --end-of-options feature/x')).toBe(true)
})

it('removes a checkout that cannot be resolved at all after the add', async () => {
  const root = fixtureRoot('gp-flow-edges-wt-unresolved-')
  const destination = join(root, '.agents', 'worktrees', 'feature', 'x')
  const realFs = createFsDeps()
  let destinationReads = 0
  const script = startPrelude(flowScript(root), 'feature/x', 'main', {
    branchRef: readOnce(errorResult('', 1), okResult(`${BASE_OID}\n`)),
  })
    .when(command('worktree', 'add', '-b', 'feature/x', '--', destination, 'main'), okResult(''))
    .when(command('worktree', 'remove', '--force', '--', destination), okResult(''))
    .when(command('branch', '-D', '--end-of-options', 'feature/x'), okResult(''))

  const refused = await runAction(script, startAction('feature/x', 'main', { worktree: true }), {
    over: {
      fs: fsWith({
        realpath: async (path) => {
          if (path !== destination) return realFs.realpath(path)
          destinationReads += 1
          if (destinationReads === 1) throw new Error('ENOENT: no such file or directory')
          throw new Error('EACCES: permission denied')
        },
      }),
    },
  })
  expect(failureOf(refused).code).toBe('invalid-path')
})

it('rolls a worktree start back when the created branch has no commit', async () => {
  const root = fixtureRoot('gp-flow-edges-wt-nocommit-')
  const destination = join(root, '.agents', 'worktrees', 'feature', 'x')
  let branchReads = 0
  const script = startPrelude(flowScript(root), 'feature/x', 'main', {
    branchRef: () => {
      branchReads += 1
      return branchReads === 1 ? errorResult('', 1) : okResult('')
    },
  })
    .when(command('worktree', 'add', '-b', 'feature/x', '--', destination, 'main'), () => {
      mkdirIn(root, join('.agents', 'worktrees', 'feature', 'x'))
      return okResult('')
    })
    .when(command('worktree', 'remove', '--force', '--', destination), okResult(''))
    .when(command('branch', '-D', '--end-of-options', 'feature/x'), okResult(''))

  expect(failureOf(await runAction(script, startAction('feature/x', 'main', { worktree: true })))).toEqual({
    code: 'git-error', message: 'created flow branch has no commit: feature/x',
  })
})

it('reports the failure of the worktree removal a broken start rolls back', async () => {
  const root = fixtureRoot('gp-flow-edges-wt-nocommit-stuck-')
  const destination = join(root, '.agents', 'worktrees', 'feature', 'x')
  let branchReads = 0
  const script = startPrelude(flowScript(root), 'feature/x', 'main', {
    branchRef: () => {
      branchReads += 1
      return branchReads === 1 ? errorResult('', 1) : okResult('')
    },
  })
    .when(command('worktree', 'add', '-b', 'feature/x', '--', destination, 'main'), () => {
      mkdirIn(root, join('.agents', 'worktrees', 'feature', 'x'))
      return okResult('')
    })
    .when(command('worktree', 'remove', '--force', '--', destination), errorResult('fatal: could not remove', 128))

  expect(failureOf(await runAction(script, startAction('feature/x', 'main', { worktree: true }))).code).toBe('git-error')
})

it('describes a created checkout with its absolute path when no selector can be built', async () => {
  const root = fixtureRoot('gp-flow-edges-wt-noselector-')
  const destination = join(root, '.agents', 'worktrees', 'feature', 'x')
  const realFs = createFsDeps()
  const script = startPrelude(flowScript(root), 'feature/x', 'main')
    .when(command('worktree', 'add', '-b', 'feature/x', '--', destination, 'main'), () => {
      mkdirIn(root, join('.agents', 'worktrees', 'feature', 'x'))
      return okResult('')
    })

  // The checkout resolves to the session's own directory, which `relative`
  // cannot express as a selector.
  const started = await runAction(script, startAction('feature/x', 'main', { worktree: true }), {
    over: {
      fs: fsWith({
        realpath: async path => (path === destination ? root : realFs.realpath(path)),
      }),
    },
  })
  expect(started.ok, JSON.stringify(started)).toBe(true)
  expect(createdOf(started)).toEqual({ root: destination, branch: 'feature/x' })
})

it('describes a created checkout without a selector when the session cwd is gone', async () => {
  const root = fixtureRoot('gp-flow-edges-wt-cwd-gone-')
  const destination = join(root, '.agents', 'worktrees', 'feature', 'x')
  const realFs = createFsDeps()
  let lookups = 0
  const script = startPrelude(flowScript(root), 'feature/x', 'main')
    .when(command('worktree', 'add', '-b', 'feature/x', '--', destination, 'main'), () => {
      mkdirIn(root, join('.agents', 'worktrees', 'feature', 'x'))
      return okResult('')
    })

  const started = await runAction(script, startAction('feature/x', 'main', { worktree: true }), {
    over: {
      // The session's directory is read for the workspace, for the pool plan,
      // and for the created checkout's description; only the last of the three
      // is made to fail.
      sessions: {
        liveCwd: () => {
          lookups += 1
          return lookups === 3 ? undefined : root
        },
        persistedMeta: async () => undefined,
      },
      fs: fsWith({ realpath: async path => realFs.realpath(path) }),
    },
  })
  expect(started.ok, JSON.stringify(started)).toBe(true)
  expect(createdOf(started)).toEqual({ root: destination, branch: 'feature/x' })
})

it('describes a created checkout from its raw paths when they cannot be resolved', async () => {
  const root = fixtureRoot('gp-flow-edges-wt-realpath-gone-')
  const destination = join(root, '.agents', 'worktrees', 'feature', 'x')
  const realFs = createFsDeps()
  let armed = false
  let destinationReads = 0
  const script = startPrelude(flowScript(root), 'feature/x', 'main')
    .when(command('worktree', 'add', '-b', 'feature/x', '--', destination, 'main'), () => {
      mkdirIn(root, join('.agents', 'worktrees', 'feature', 'x'))
      armed = true
      return okResult('')
    })

  const started = await runAction(script, startAction('feature/x', 'main', { worktree: true }), {
    over: {
      // The first read of the checkout after the add is the proof that it
      // landed inside this repository. The description's own reads then fail
      // and fall back to the raw paths, which name the checkout itself.
      fs: fsWith({
        realpath: async (path) => {
          if (path === destination && existsSync(destination)) {
            destinationReads += 1
            if (destinationReads === 1) return realFs.realpath(path)
            throw new Error('EACCES: permission denied')
          }
          if (armed && path === root) return destination
          return realFs.realpath(path)
        },
      }),
    },
  })
  expect(started.ok, JSON.stringify(started)).toBe(true)
  expect(createdOf(started)).toEqual({ root: destination, branch: 'feature/x' })
})

// ── flow-finish: the field checks that precede every read ───────────────────

it('refuses a finish whose target, strategy, message, tag or remote fails its check', async () => {
  const root = fixtureRoot('gp-flow-edges-finish-fields-')
  const script = flowScript(root)
  const codeOf = async (over: Partial<FinishAction>): Promise<ActionFailure> =>
    failureOf(await runAction(script, finishAction({
      flow: 'release', branch: 'release/1.0.0', target: 'main', tag: 'v1.0.0', ...over,
    })))

  expect((await codeOf({ target: '-x' })).message).toBe('unsafe target branch: -x')
  expect((await codeOf({ strategy: 'nope' as FlowStrategy })).message).toBe('invalid flow strategy: nope')
  // A release or hotfix cannot rebase: the main line would lose its merge.
  expect((await codeOf({ strategy: 'rebase' })).message).toBe('release finish does not support rebase')
  expect((await codeOf({ message: '   ' })).code).toBe('empty-message')
  expect((await codeOf({ flow: 'feature', branch: 'feature/x', target: 'develop', tag: 'v1.0.0' })).message)
    .toBe('a feature is not tagged')
  expect((await codeOf({ tag: '' })).message).toBe('release finish requires a tag')
  expect((await codeOf({ tag: 'a b' })).message).toBe('unsafe tag name: a b')
  // The forced-delete pair is a feature's business: a release or hotfix always
  // carries a tag, which the checks above refuse first.
  const featureCode = async (over: Partial<FinishAction>): Promise<ActionFailure> =>
    failureOf(await runAction(script, finishAction({ flow: 'feature', branch: 'feature/x', target: 'develop', ...over })))
  expect((await featureCode({ strategy: 'squash', deleteBranch: true })).message)
    .toBe('deleting a squashed flow branch needs the forced-delete acknowledgement')
  expect((await featureCode({ strategy: 'merge', deleteBranch: true, forceDelete: true })).message)
    .toBe('forced flow-branch deletion is only valid for a squashed branch')
  expect((await featureCode({ strategy: 'squash', forceDelete: true })).message)
    .toBe('forced flow-branch deletion is only valid for a squashed branch')
  expect((await featureCode({ pushRemote: '-x' })).message).toBe('unsafe remote name: -x')
  expect((await featureCode({ releasePushRemote: '-x' })).message).toBe('unsafe remote name: -x')
  expect((await featureCode({ releasePushRemote: 'origin' })).message)
    .toBe('a release push needs a chained release start')
})

it('refuses a chained release start the feature finish does not accept', async () => {
  const root = fixtureRoot('gp-flow-edges-finish-chain-')
  const script = flowScript(root)
  const feature = { flow: 'feature', branch: 'feature/x', target: 'develop' } as const

  // A chained start belongs to a feature finish only.
  expect(failureOf(await runAction(script, finishAction({
    ...feature, flow: 'release', branch: 'release/1.0.0', target: 'main', tag: 'v1.0.0', startRelease: 'release/1.1.0',
  }))).message).toBe('only a feature can start a release when finished')

  // The chained name follows the same convention as a standalone release start.
  expect(failureOf(await runAction(script, finishAction({ ...feature, startRelease: 'feature/y' }))).message)
    .toBe('invalid release branch: feature/y')
  expect(failureOf(await runAction(script, finishAction({ ...feature, startRelease: 'release/' }))).message)
    .toBe('invalid release branch: release/')
})

// ── flow-finish: the refs and their existence ───────────────────────────────

it('refuses a finish whose flow branch or target is missing or unreadable', async () => {
  const root = fixtureRoot('gp-flow-edges-finish-refs-')
  const of = async (script: Script): Promise<ActionFailure> => failureOf(await runAction(script, finishAction()))

  expect((await of(finishPrelude(flowScript(root), 'feature/x', 'develop', { branchRef: errorResult('', 1) }))).code)
    .toBe('not-found')
  expect((await of(finishPrelude(flowScript(root), 'feature/x', 'develop', { branchRef: cancelledResult() }))).code)
    .toBe('cancelled')
  expect((await of(finishPrelude(flowScript(root), 'feature/x', 'develop', { targetRef: errorResult('', 1) }))).code)
    .toBe('not-found')
  expect((await of(finishPrelude(flowScript(root), 'feature/x', 'develop', { targetRef: cancelledResult() }))).code)
    .toBe('cancelled')
})

it('refuses a flow finished into itself, and a feature that lands elsewhere', async () => {
  const root = fixtureRoot('gp-flow-edges-finish-target-')
  const self = finishPrelude(flowScript(root), 'feature/x', 'feature/x')
  expect(failureOf(await runAction(self, finishAction({ target: 'feature/x' }))).message)
    .toBe('a flow cannot be finished into itself')

  const elsewhere = finishPrelude(flowScript(root))
  expect(failureOf(await runAction(elsewhere, finishAction({ target: 'release/1.0.0' }))).message)
    .toBe('a feature lands on develop')
})

it('refuses a finish when develop is missing or its ref cannot be read', async () => {
  const root = fixtureRoot('gp-flow-edges-finish-develop-')
  // develop is read twice: once as the target, once as the branch every finish
  // lands through. Only the second read is made to fail here.
  const reads = (second: Reaction): Reaction => readOnce(okResult(`${BASE_OID}\n`), second)

  expect(failureOf(await runAction(
    finishPrelude(flowScript(root), 'feature/x', 'develop', { targetRef: reads(errorResult('', 1)) }), finishAction(),
  )).message).toBe('develop branch not found: develop')
  expect(failureOf(await runAction(
    finishPrelude(flowScript(root), 'feature/x', 'develop', { targetRef: reads(cancelledResult()) }), finishAction(),
  )).code).toBe('cancelled')
})

// ── flow-finish: the main line a release or hotfix lands on ─────────────────

it('reads the main line from the local branches and each remote HEAD', async () => {
  const root = fixtureRoot('gp-flow-edges-finish-mainlines-')
  const of = async (script: Script): Promise<ActionFailure> => failureOf(await runAction(script,
    finishAction({ flow: 'hotfix', branch: 'hotfix/1.0.1', target: 'nope', tag: 'v1.0.1' }),
  ))
  const branches = (names: string): Script => flowScript(root)
    .when(command('for-each-ref', '--format=%(refname:short)', 'refs/heads'), okResult(names))
    .when(command('remote'), okResult('origin\nupstream\n'))

  // A remote whose HEAD names a local branch adds it to the main line, and a
  // remote that does not answer its own HEAD is skipped.
  const twoRemotes = branches('main\ntrunk\n')
    .when(command('symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'), errorResult('fatal: ref does not exist', 1))
    .when(command('symbolic-ref', '--quiet', '--short', 'refs/remotes/upstream/HEAD'), okResult('upstream/trunk\n'))
  expect((await of(finishPrelude(twoRemotes, 'hotfix/1.0.1', 'main'))).message)
    .toBe('nope is not a main line (main / trunk)')

  // A remote HEAD that does not name its own remote resolves to no local branch.
  const foreign = branches('main\ntrunk\n')
    .when(command('symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'), okResult('weird\n'))
  expect((await of(finishPrelude(foreign, 'hotfix/1.0.1', 'main'))).message)
    .toBe('nope is not a main line (main)')

  // An empty answer is not a branch name either.
  const empty = branches('main\n')
    .when(command('symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'), okResult(''))
  expect((await of(finishPrelude(empty, 'hotfix/1.0.1', 'main'))).message)
    .toBe('nope is not a main line (main)')

  // A checkout that keeps neither main nor master offers no main line at all.
  const none = branches('topic\n')
    .when(command('symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'), errorResult('fatal: ref does not exist', 1))
    .when(command('symbolic-ref', '--quiet', '--short', 'refs/remotes/upstream/HEAD'), errorResult('fatal: ref does not exist', 1))
  expect((await of(finishPrelude(none, 'hotfix/1.0.1', 'main'))).code).toBe('git-error')

  // A read that did not answer is not "no main line" either.
  const unread = branches('main\n')
    .when(command('symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'), cancelledResult())
  expect((await of(finishPrelude(unread, 'hotfix/1.0.1', 'main'))).code).toBe('cancelled')
  const noBranches = flowScript(root)
    .when(command('for-each-ref', '--format=%(refname:short)', 'refs/heads'), cancelledResult())
  expect((await of(finishPrelude(noBranches, 'hotfix/1.0.1', 'main'))).code).toBe('cancelled')
  const noRemotes = flowScript(root)
    .when(command('for-each-ref', '--format=%(refname:short)', 'refs/heads'), okResult('main\n'))
    .when(command('remote'), cancelledResult())
  expect((await of(finishPrelude(noRemotes, 'hotfix/1.0.1', 'main'))).code).toBe('cancelled')
})

it('refuses a release that would land on develop', async () => {
  const root = fixtureRoot('gp-flow-edges-finish-release-develop-')
  const script = flowScript(root)
    .when(command('for-each-ref', '--format=%(refname:short)', 'refs/heads'), okResult('main\ndevelop\n'))
    .when(command('remote'), okResult('origin\n'))
    .when(command('symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'), okResult('origin/develop\n'))

  const refused = await runAction(
    finishPrelude(script, 'release/1.0.0', 'develop'),
    finishAction({ flow: 'release', branch: 'release/1.0.0', target: 'develop', tag: 'v1.0.0' }),
  )
  expect(failureOf(refused).message).toBe('a release lands on a main line, not develop')
})

// ── flow-finish: tags, chained releases and the remote cleanup ──────────────

/** The release finish this suite's sequence cases run. */
function releaseAction (over: Partial<FinishAction> = {}): GitAction {
  return finishAction({
    flow: 'release', branch: 'release/1.0.0', target: 'main', message: 'release 1.0.0', tag: 'v1.0.0', ...over,
  })
}

/**
 * The reads and steps of a feature finish that lands cleanly on `develop`,
 * applied to a script the case has already given its own answers to. The script
 * answers with its first matching rule, so a case overrides one step by
 * registering a rule on the script it passes in.
 * @param script - the case's own rules.
 * @returns the script with the sequence answered.
 */
function featureSequence (script: Script): Script {
  return finishPrelude(script)
    .when(command('checkout', 'feature/x', '--'), okResult(''))
    .when(command('checkout', 'develop', '--'), okResult(''))
    .when(command('merge', '--no-ff', '-m', 'land it', '--end-of-options', 'refs/heads/feature/x'), okResult(''))
}

/**
 * The reads and steps of a release finish that lands cleanly on `main` and
 * back-merges into `develop`, with no tag of that name yet.
 * @param script - the case's own rules.
 * @returns the script with the sequence answered.
 */
function releaseSequence (script: Script): Script {
  return finishPrelude(script, 'release/1.0.0', 'main')
    .when(refProbe('refs/tags/v1.0.0'), errorResult('', 1))
    .when(command('for-each-ref', '--format=%(refname:short)', 'refs/heads'), okResult('main\n'))
    .when(command('remote'), okResult('origin\n'))
    .when(command('symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'), okResult('origin/main\n'))
    .when(command('checkout', 'release/1.0.0', '--'), okResult(''))
    .when(command('checkout', 'main', '--'), okResult(''))
    .when(command('merge', '--no-ff', '-m', 'release 1.0.0', '--end-of-options', 'refs/heads/release/1.0.0'), okResult(''))
    .when(command('tag', '-a', '-m', 'release v1.0.0', '--end-of-options', 'v1.0.0', 'HEAD'), okResult(''))
    .when(command('checkout', 'develop', '--'), okResult(''))
    .when(command('merge', '--no-ff', '-m', 'release 1.0.0', '--end-of-options', 'refs/heads/main'), okResult(''))
}

it('reads an existing release tag and refuses one that cannot be resumed from', async () => {
  const root = fixtureRoot('gp-flow-edges-finish-tag-')
  const of = async (script: Script): Promise<ActionFailure> =>
    failureOf(await runAction(releaseSequence(script), releaseAction()))
  const taken = (): Script => flowScript(root).when(refProbe('refs/tags/v1.0.0'), okResult(`${BASE_OID}\n`))
  const annotated = (): Script => taken()
    .when(command('cat-file', '-t', '--end-of-options', 'refs/tags/v1.0.0'), okResult('tag\n'))

  expect((await of(flowScript(root).when(refProbe('refs/tags/v1.0.0'), cancelledResult()))).code).toBe('cancelled')
  // A tag whose type cannot be read is not the resumable one either.
  expect((await of(taken().when(command('cat-file', '-t', '--end-of-options', 'refs/tags/v1.0.0'), cancelledResult()))).code)
    .toBe('cancelled')
  // A lightweight tag is never the marker a resume looks for.
  expect((await of(taken().when(command('cat-file', '-t', '--end-of-options', 'refs/tags/v1.0.0'), okResult('commit\n')))).message)
    .toBe('tag already exists and is not annotated: v1.0.0')
  expect((await of(annotated().when(refProbe('refs/tags/v1.0.0^{}'), cancelledResult()))).code).toBe('cancelled')
  // A tag on another commit belongs to another operation, not to this resume.
  expect((await of(annotated().when(refProbe('refs/tags/v1.0.0^{}'), okResult(`${OTHER_OID}\n`)))).message)
    .toBe('tag already exists: v1.0.0')
  expect((await of(annotated().when(refProbe('refs/tags/v1.0.0^{}'), errorResult('', 1)))).message)
    .toBe('tag already exists: v1.0.0')
  // The target's own tip is read to compare against; a read that fails refuses.
  expect((await of(annotated()
    .when(refProbe('refs/tags/v1.0.0^{}'), okResult(`${BASE_OID}\n`))
    .when(refProbe('refs/heads/main'), readOnce(okResult(`${BASE_OID}\n`), cancelledResult())))).code)
    .toBe('cancelled')
})

it('resumes a release whose tag already names the target tip', async () => {
  const root = fixtureRoot('gp-flow-edges-finish-resume-')
  // The tag exists, is annotated, and names the very tip `main` holds: the
  // first integration already ran, so only the back-merge and the cleanup
  // remain. The back-merge state is what this case reads.
  const resumed = releaseSequence(flowScript(root)
    .when(refProbe('refs/tags/v1.0.0'), okResult(`${BASE_OID}\n`))
    .when(command('cat-file', '-t', '--end-of-options', 'refs/tags/v1.0.0'), okResult('tag\n'))
    .when(refProbe('refs/tags/v1.0.0^{}'), okResult(`${BASE_OID}\n`))
    .when(command('merge-base', '--is-ancestor', 'refs/heads/main', 'refs/heads/develop'), cancelledResult()))

  expect(failureOf(await runAction(resumed, releaseAction())).code).toBe('flow-partial')
})

it('refuses a chained release branch that is taken or has already moved', async () => {
  const root = fixtureRoot('gp-flow-edges-finish-chain-branch-')
  const chained = (over: Partial<FinishAction> = {}): GitAction =>
    finishAction({ startRelease: 'release/1.1.0', ...over })
  const of = async (script: Script): Promise<ActionFailure> => failureOf(await runAction(script, chained()))
  const taken = (reads: Reaction): Script =>
    flowScript(root).when(refProbe('refs/heads/release/1.1.0'), reads)

  expect((await of(featureSequence(taken(cancelledResult())))).code).toBe('cancelled')
  // The release branch's own tip is read next; a read that fails refuses.
  expect((await of(featureSequence(taken(readOnce(okResult(`${BASE_OID}\n`), cancelledResult()))))).code).toBe('cancelled')
  // A branch whose tip is not the develop it would be cut from is someone
  // else's, and is never adopted.
  expect((await of(featureSequence(taken(readOnce(okResult(`${BASE_OID}\n`), okResult(`${OTHER_OID}\n`)))))).message)
    .toBe('branch already exists: release/1.1.0')
  expect((await of(featureSequence(taken(readOnce(okResult(`${BASE_OID}\n`), errorResult('', 1)))))).message)
    .toBe('branch already exists: release/1.1.0')
})

it('refuses a chained release push whose develop tip cannot be read', async () => {
  const root = fixtureRoot('gp-flow-edges-finish-chain-develop-')
  // develop is read three times before a chained release is resumed: as the
  // target, as the branch a feature lands on, and as the release's base.
  let developReads = 0
  const script = featureSequence(
    flowScript(root)
      .when(refProbe('refs/heads/release/1.1.0'), okResult(`${BASE_OID}\n`))
      .when(refProbe('refs/heads/develop'), () => {
        developReads += 1
        return developReads === 3 ? cancelledResult() : okResult(`${BASE_OID}\n`)
      }),
  )

  expect(failureOf(await runAction(script, finishAction({ startRelease: 'release/1.1.0' }))).code).toBe('cancelled')
})

it('refuses deleting an upstream the flow branch does not have', async () => {
  const root = fixtureRoot('gp-flow-edges-finish-upstream-')
  const of = async (script: Script): Promise<ActionFailure> =>
    failureOf(await runAction(script, finishAction({ deleteRemote: true })))
  const upstream = (answer: Reaction): Script =>
    flowScript(root).when(command('for-each-ref', '--format=%(upstream)', 'refs/heads/feature/x'), answer)

  expect((await of(featureSequence(upstream(cancelledResult())))).code).toBe('cancelled')
  // An empty answer names no upstream to delete, and neither does a ref that is
  // not a remote-tracking branch.
  expect((await of(featureSequence(upstream(okResult(''))))).message)
    .toBe('the flow branch has no upstream to delete: feature/x')
  expect((await of(featureSequence(upstream(okResult('refs/heads/other\n'))))).message)
    .toBe('the flow branch has no upstream to delete: feature/x')
  // The remote list decides which remote a tracking ref belongs to.
  expect((await of(featureSequence(upstream(okResult('refs/remotes/origin/feature/x\n'))
    .when(command('remote'), cancelledResult())))).code).toBe('cancelled')
})

it('refuses deleting an upstream whose own refs cannot be read', async () => {
  const root = fixtureRoot('gp-flow-edges-finish-upstream-refs-')
  const branch = 'refs/heads/feature/x'
  const of = async (script: Script): Promise<ActionFailure> =>
    failureOf(await runAction(script, finishAction({ deleteRemote: true })))
  const withUpstream = (): Script => flowScript(root)
    .when(command('for-each-ref', '--format=%(upstream)', branch), okResult('refs/remotes/origin/feature/x\n'))
    .when(command('remote'), okResult('origin\n'))
  const remoteTip = (commitAnswer: Reaction = okResult(`${OTHER_OID}\n`)): Script => withUpstream()
    .when(command('ls-remote', '--refs', 'origin', branch), okResult(`${OTHER_OID}\t${branch}\n`))
    .when(refProbe(`${OTHER_OID}^{commit}`), commitAnswer)

  // The local flow branch's own tip is read to prove it still exists.
  let branchReads = 0
  const local = withUpstream().when(refProbe(branch), () => {
    branchReads += 1
    return branchReads === 1 ? okResult(`${FLOW_OID}\n`) : cancelledResult()
  })
  expect((await of(featureSequence(local))).code).toBe('cancelled')

  const localGone = withUpstream().when(refProbe(branch), readOnce(okResult(`${FLOW_OID}\n`), errorResult('', 1)))
  expect((await of(featureSequence(localGone))).message).toBe('flow branch not found: feature/x')

  // Then the remote side is read, in three steps.
  const remoteUnread = withUpstream().when(command('ls-remote', '--refs', 'origin', branch), cancelledResult())
  expect((await of(featureSequence(remoteUnread))).code).toBe('cancelled')

  const remoteMissing = withUpstream().when(command('ls-remote', '--refs', 'origin', branch), okResult(''))
  expect((await of(featureSequence(remoteMissing))).message).toBe('remote upstream not found: origin/feature/x')

  const objectUnread = remoteTip(cancelledResult())
  expect((await of(featureSequence(objectUnread))).code).toBe('cancelled')

  // A remote tip this repository has never fetched is "ahead", not a failure.
  const objectMissing = remoteTip(errorResult('', 1))
  expect((await of(featureSequence(objectMissing))).code).toBe('upstream-ahead')

  const ancestorUnread = remoteTip()
    .when(command('merge-base', '--is-ancestor', OTHER_OID, branch), cancelledResult())
  expect((await of(featureSequence(ancestorUnread))).code).toBe('cancelled')

  const ancestorNo = remoteTip()
    .when(command('merge-base', '--is-ancestor', OTHER_OID, branch), errorResult('', 1))
  expect((await of(featureSequence(ancestorNo))).code).toBe('upstream-ahead')
})

it('refuses a publish to a remote the checkout does not configure', async () => {
  const root = fixtureRoot('gp-flow-edges-finish-push-remote-')
  const of = async (script: Script): Promise<ActionFailure> =>
    failureOf(await runAction(script, finishAction({ pushRemote: 'origin' })))

  expect((await of(featureSequence(flowScript(root).when(command('remote'), cancelledResult())))).code).toBe('cancelled')
  expect((await of(featureSequence(flowScript(root).when(command('remote'), okResult('upstream\n'))))).message)
    .toBe('remote not configured: origin')
})

it('refuses a publish whose remote target is ahead or diverged', async () => {
  const root = fixtureRoot('gp-flow-edges-finish-preflight-')
  const of = async (script: Script): Promise<ActionFailure> =>
    failureOf(await runAction(script, finishAction({ pushRemote: 'origin' })))
  const pushing = (): Script => flowScript(root).when(command('remote'), okResult('origin\n'))
  const remoteTip = (): Script => pushing()
    .when(command('ls-remote', '--refs', 'origin', 'refs/heads/develop'), okResult(`${OTHER_OID}\trefs/heads/develop\n`))

  // The remote tip is compared with the local one before anything is pushed.
  expect((await of(featureSequence(remoteTip().when(refProbe(`${OTHER_OID}^{commit}`), errorResult('', 1))))).message)
    .toBe('remote branch is ahead or diverged: origin/develop')
  expect((await of(featureSequence(remoteTip()
    .when(refProbe(`${OTHER_OID}^{commit}`), okResult(`${OTHER_OID}\n`))
    .when(command('merge-base', '--is-ancestor', 'refs/heads/develop', OTHER_OID), okResult(''))))).message)
    .toBe('remote branch is ahead: origin/develop')
  expect((await of(featureSequence(remoteTip()
    .when(refProbe(`${OTHER_OID}^{commit}`), okResult(`${OTHER_OID}\n`))
    .when(command('merge-base', '--is-ancestor', 'refs/heads/develop', OTHER_OID), errorResult('', 1))
    .when(command('merge-base', '--is-ancestor', OTHER_OID, 'refs/heads/develop'), errorResult('', 1))))).message)
    .toBe('remote branch has diverged: origin/develop')
})

it('refuses a publish whose local ref read did not answer', async () => {
  const root = fixtureRoot('gp-flow-edges-finish-preflight-local-')
  // The local target's tip is read twice: once as the ref existence probe and
  // once as the comparison's local side.
  const script = featureSequence(flowScript(root)
    .when(command('remote'), okResult('origin\n'))
    .when(command('ls-remote', '--refs', 'origin', 'refs/heads/develop'), okResult(`${OTHER_OID}\trefs/heads/develop\n`))
    .when(refProbe('refs/heads/develop'), readOnce(okResult(`${BASE_OID}\n`), cancelledResult())))

  expect(failureOf(await runAction(script, finishAction({ pushRemote: 'origin' }))).code).toBe('cancelled')
})

// ── flow-finish: the work tree, HEAD and the checkouts that hold a branch ───

it('refuses a finish whose work tree state cannot be read or is dirty', async () => {
  const root = fixtureRoot('gp-flow-edges-finish-clean-')
  const status = command('status', '--porcelain=v1', '-z', '--untracked-files=all')
  const of = async (script: Script): Promise<ActionFailure> => failureOf(await runAction(script, finishAction()))

  // A status refusal that git classified carries its own code.
  expect((await of(featureSequence(flowScript(root).when(status, errorResult('fatal: is already used by worktree at /other', 1))))).code)
    .toBe('branch-in-use')
  expect((await of(featureSequence(flowScript(root).when(status, okResult(' M a.txt\0'))))).message)
    .toBe('the work tree has uncommitted changes; commit or stash them first')
})

it('refuses a finish whose checkout has no branch or no commit', async () => {
  const root = fixtureRoot('gp-flow-edges-finish-head-')
  const of = async (script: Script): Promise<ActionFailure> => failureOf(await runAction(script, finishAction()))

  expect((await of(finishPrelude(flowScript(root), 'feature/x', 'develop', { current: cancelledResult() }))).code)
    .toBe('cancelled')
  expect((await of(finishPrelude(flowScript(root), 'feature/x', 'develop', { current: errorResult('', 1) }))).message)
    .toBe('detached HEAD: a flow finish needs the checked-out flow branch')
  expect((await of(finishPrelude(flowScript(root), 'feature/x', 'develop', { head: cancelledResult() }))).code)
    .toBe('cancelled')
  expect((await of(finishPrelude(flowScript(root), 'feature/x', 'develop', { head: errorResult('', 1) }))).message)
    .toBe('the checkout has no commit to move from')
})

it('refuses a finish whose target tip cannot be read', async () => {
  const root = fixtureRoot('gp-flow-edges-finish-target-oid-')
  // A feature's target is develop, so develop is read three times: as the
  // target's existence, as the branch every finish lands through, and to
  // capture the tip the rollback compares against. Only the last is failed.
  const of = async (third: Reaction): Promise<ActionFailure> => {
    const targetRef = atRead(3, third)
    return failureOf(await runAction(
      finishPrelude(flowScript(root), 'feature/x', 'develop', { targetRef }), finishAction(),
    ))
  }

  expect((await of(cancelledResult())).code).toBe('cancelled')
  expect((await of(errorResult('', 1))).message).toBe('target branch not found: develop')
})

it('refuses a finish while another checkout holds a branch the sequence needs', async () => {
  const root = fixtureRoot('gp-flow-edges-finish-occupied-')
  const holder = mkdirIn(root, join('sub', 'holder'))
  const elsewhere = tempDir('gp-flow-edges-finish-elsewhere-')
  const list = command('worktree', 'list', '--porcelain', '-z')
  // Every case below reaches the switch to the flow branch, whose refusal is
  // the marker that no other checkout was named.
  const reached = errorResult('fatal: the sequence reached the switch', 1)
  const of = async (records: Reaction, realpath?: SnapshotDeps['fs']['realpath']): Promise<ActionFailure> =>
    failureOf(await runAction(
      featureSequence(flowScript(root).when(list, records).when(command('checkout', 'feature/x', '--'), reached)),
      finishAction(),
      { over: realpath === undefined ? {} : { fs: fsWith({ realpath }) } },
    ))

  // A read of the records that did not answer is not "no other checkout".
  expect((await of(okResult(''))).message).toBe('fatal: the sequence reached the switch')
  expect((await of(cancelledResult())).message).toBe('fatal: the sequence reached the switch')
  // A record naming a branch this sequence never switches to is no conflict,
  // and neither is one with no branch at all.
  expect((await of(okResult(worktreeRecord(join(elsewhere, 'x'), 'topic')))).message)
    .toBe('fatal: the sequence reached the switch')
  expect((await of(okResult(worktreeRecord(join(elsewhere, 'x'), null)))).message)
    .toBe('fatal: the sequence reached the switch')
  // A record naming this very checkout is this checkout.
  expect((await of(okResult(worktreeRecord(root, 'feature/x')))).message)
    .toBe('fatal: the sequence reached the switch')
  // A stale record is actionable without the switcher.
  expect((await of(okResult(worktreeRecord(join(root, 'gone'), 'develop')))).message)
    .toMatch(/directory missing — run "git worktree prune"/)
  // A live record is named as a path under this checkout.
  expect((await of(okResult(worktreeRecord(holder, 'develop')))).message)
    .toBe(`develop (${['sub', 'holder'].join('/')})`)
  // A checkout outside this one is named by its absolute path.
  expect((await of(okResult(worktreeRecord(elsewhere, 'develop')))).message).toBe(`develop (${elsewhere})`)
  // When the checkout's own path cannot be resolved, git's spelling stands.
  const realFs = createFsDeps()
  expect((await of(
    okResult(worktreeRecord(holder, 'develop')),
    async path => (path === root ? Promise.reject(new Error('EACCES')) : realFs.realpath(path)),
  )).message).toBe(`develop (${['sub', 'holder'].join('/')})`)
})

// ── flow-integrate ─────────────────────────────────────────────────────────

it('integrates develop into the checked-out feature branch', async () => {
  const root = fixtureRoot('gp-flow-edges-integrate-')
  const script = flowScript(root)
    .when(command('symbolic-ref', '--quiet', '--short', 'HEAD'), okResult('feature/x\n'))
    .when(command('merge', '--end-of-options', 'develop'), okResult('merged\n'))

  const merged = await runAction(script, { kind: 'flow-integrate', develop: 'develop' })
  expect(merged.ok, JSON.stringify(merged)).toBe(true)
})

it('refuses a flow integration that names another branch', async () => {
  const root = fixtureRoot('gp-flow-edges-integrate-name-')
  expect(failureOf(await runAction(flowScript(root), { kind: 'flow-integrate', develop: 'main' }))).toEqual({
    code: 'invalid-name', message: 'flow integration only accepts develop',
  })
})

it('refuses a flow integration whose develop ref did not answer or is missing', async () => {
  const root = fixtureRoot('gp-flow-edges-integrate-develop-')
  const integrate = { kind: 'flow-integrate', develop: 'develop' } as const

  expect(failureOf(await runAction(
    flowScript(root).when(refProbe('refs/heads/develop'), cancelledResult()), integrate,
  )).code).toBe('cancelled')
  expect(failureOf(await runAction(
    flowScript(root).when(refProbe('refs/heads/develop'), errorResult('', 1)), integrate,
  )).message).toBe('develop branch not found: develop')
})

it('refuses a flow integration on a detached checkout or outside a feature branch', async () => {
  const root = fixtureRoot('gp-flow-edges-integrate-branch-')
  const integrate = { kind: 'flow-integrate', develop: 'develop' } as const
  const on = (answer: Reaction): Script =>
    flowScript(root).when(command('symbolic-ref', '--quiet', '--short', 'HEAD'), answer)

  expect(failureOf(await runAction(on(cancelledResult()), integrate)).code).toBe('cancelled')
  expect(failureOf(await runAction(on(errorResult('', 1)), integrate)).message)
    .toBe('detached HEAD: integration needs the checked-out feature branch')
  expect(failureOf(await runAction(on(okResult('main\n')), integrate)).message)
    .toBe('integration only applies on a feature branch')
  // The bare prefix is not a feature branch either.
  expect(failureOf(await runAction(on(okResult('feature/\n')), integrate)).message)
    .toBe('integration only applies on a feature branch')
})

it('aborts a conflicting integration and reports merge-stuck when the abort fails', async () => {
  const root = fixtureRoot('gp-flow-edges-integrate-conflict-')
  const integrate = { kind: 'flow-integrate', develop: 'develop' } as const
  const conflicted = (abort: Reaction): Script => flowScript(root)
    .when(command('symbolic-ref', '--quiet', '--short', 'HEAD'), okResult('feature/x\n'))
    .when(command('merge', '--end-of-options', 'develop'), errorResult('CONFLICT (content): Merge conflict in a.txt', 1))
    .when(command('merge', '--abort'), abort)

  expect(failureOf(await runAction(conflicted(okResult('')), integrate)).code).toBe('merge-conflict')
  expect(failureOf(await runAction(
    conflicted(errorResult('fatal: there is no merge to abort', 128)), integrate,
  )).code).toBe('merge-stuck')
})

it('reports the git refusal an integration could not classify', async () => {
  const root = fixtureRoot('gp-flow-edges-integrate-refused-')
  const refused = await runAction(
    flowScript(root)
      .when(command('symbolic-ref', '--quiet', '--short', 'HEAD'), okResult('feature/x\n'))
      .when(command('merge', '--end-of-options', 'develop'), errorResult('fatal: not possible to fast-forward', 128)),
    { kind: 'flow-integrate', develop: 'develop' },
  )
  expect(failureOf(refused).code).toBe('not-ff')
})

// ── the reads and rollbacks a start performs after the branch exists ────────

it('reports a command that could not be spawned at all as unavailable git', async () => {
  const root = fixtureRoot('gp-flow-edges-spawn-')
  const script = startPrelude(flowScript(root), 'feature/x', 'main')
    .when(command('checkout', '-b', 'feature/x', 'main', '--'), () => { throw new Error('spawn EAGAIN') })

  expect(failureOf(await runAction(script, startAction('feature/x', 'main')))).toEqual({
    code: 'git-unavailable', message: 'spawn EAGAIN',
  })
})

it('reports a start whose branch, develop or checkout reads did not answer', async () => {
  const root = fixtureRoot('gp-flow-edges-start-reads-')
  const action = startAction('feature/x', 'main')
  const of = async (script: Script): Promise<ActionFailure> => failureOf(await runAction(script, action))
  const prelude = (over: Parameters<typeof startPrelude>[3]): Script =>
    startPrelude(flowScript(root), 'feature/x', 'main', over)

  expect((await of(prelude({ branchRef: cancelledResult() }))).code).toBe('cancelled')
  expect((await of(prelude({ current: cancelledResult() }))).code).toBe('cancelled')
  expect((await of(prelude({ head: cancelledResult() }))).code).toBe('cancelled')
  // develop is read once, after the flow branch; a read that did not answer is
  // not "develop does not exist".
  expect((await of(flowScript(root)
    .when(refProbe('refs/heads/main'), okResult(`${BASE_OID}\n`))
    .when(refProbe('refs/heads/feature/x'), readOnce(errorResult('', 1), okResult(`${FLOW_OID}\n`)))
    .when(refProbe('refs/heads/develop'), cancelledResult()))).code).toBe('cancelled')
})

it('reports a worktree start whose develop cannot be taken back', async () => {
  const root = fixtureRoot('gp-flow-edges-wt-develop-undo-')
  const destination = join(root, '.agents', 'worktrees', 'feature', 'x')
  let developReads = 0
  const script = startPrelude(flowScript(root), 'feature/x', 'main')
    .when(refProbe('refs/heads/develop'), () => {
      developReads += 1
      return developReads === 1 ? errorResult('', 1) : cancelledResult()
    })
    .when(command('branch', '--end-of-options', 'develop', 'refs/heads/main'), okResult(''))
    .when(command('worktree', 'add', '-b', 'feature/x', '--', destination, 'main'), errorResult('fatal: invalid reference', 128))

  expect((await runAction(script, startAction('feature/x', 'main', { worktree: true }))).ok).toBe(false)
  expect(script.calls.some(argv => argv.join(' ') === 'git branch -D --end-of-options develop'), 'the develop read did not answer, so it is kept').toBe(false)
})

it('keeps a worktree start free of a branch the base ref could not name', async () => {
  const root = fixtureRoot('gp-flow-edges-wt-base-unread-')
  const destination = join(root, '.agents', 'worktrees', 'feature', 'x')
  const script = startPrelude(flowScript(root), 'feature/x', 'main')
    .when(command('worktree', 'add', '-b', 'feature/x', '--', destination, 'main'), errorResult('fatal: invalid reference', 128))

  expect((await runAction(script, startAction('feature/x', 'main', { worktree: true }))).ok).toBe(false)
  expect(script.calls.some(argv => argv[1] === 'branch' && argv.includes('-D'))).toBe(false)
})

it('reports a start rolled back from a detached checkout with no commit either', async () => {
  const root = fixtureRoot('gp-flow-edges-start-nothing-')
  // Neither a branch nor a commit to return to: the rollback cannot restore
  // anything, so the push refusal becomes a partial one.
  const script = startPrelude(flowScript(root), 'feature/x', 'main', {
    current: errorResult('fatal: ref HEAD is not a symbolic ref', 1),
    head: errorResult('fatal: unknown revision', 1),
  })
    .when(command('remote'), okResult('origin\n'))
    .when(command('checkout', '-b', 'feature/x', 'main', '--'), okResult(''))
    .when(command('push', '-u', 'origin', 'refs/heads/feature/x:refs/heads/feature/x'), errorResult('error: failed to push some refs', 1))
    .when(command('ls-remote', '--refs', 'origin', 'refs/heads/feature/x'), okResult(''))

  expect(failureOf(await runAction(script, startAction('feature/x', 'main', { pushRemote: 'origin' }))).code)
    .toBe('flow-partial')
})

// ── the finish: the integration, the tag and the cleanup ─────────────────────

it('refuses a publish whose remote branch is already at the same commit', async () => {
  const root = fixtureRoot('gp-flow-edges-finish-preflight-same-')
  // Equal tips, and both sides containing each other are the two ways the
  // preflight lets a publish through.
  const passing = (remoteTip: string): Script => featureSequence(flowScript(root)
    .when(command('remote'), okResult('origin\n'))
    .when(command('ls-remote', '--refs', 'origin', 'refs/heads/develop'), okResult(`${remoteTip}\trefs/heads/develop\n`)))

  const same = passing(BASE_OID).when(command('push', 'origin', 'refs/heads/develop:refs/heads/develop'), okResult('pushed\n'))
  expect((await runAction(same, finishAction({ pushRemote: 'origin' }))).ok).toBe(true)

  const behind = passing(OTHER_OID)
    .when(refProbe(`${OTHER_OID}^{commit}`), okResult(`${OTHER_OID}\n`))
    .when(command('merge-base', '--is-ancestor', 'refs/heads/develop', OTHER_OID), errorResult('', 1))
    .when(command('merge-base', '--is-ancestor', OTHER_OID, 'refs/heads/develop'), okResult(''))
    .when(command('push', 'origin', 'refs/heads/develop:refs/heads/develop'), okResult('pushed\n'))
  expect((await runAction(behind, finishAction({ pushRemote: 'origin' }))).ok, 'a remote behind the local branch is publishable').toBe(true)
})

it('aborts the back-merge into develop and reports what happened to it', async () => {
  const root = fixtureRoot('gp-flow-edges-finish-backmerge-')
  const backMerge = command('merge', '--no-ff', '-m', 'release 1.0.0', '--end-of-options', 'refs/heads/main')
  const of = async (script: Script): Promise<ActionFailure> =>
    failureOf(await runAction(releaseSequence(script), releaseAction()))

  // A conflict the abort clears leaves the main line moved: the finish is
  // partial, not a plain refusal.
  expect((await of(flowScript(root)
    .when(backMerge, errorResult('CONFLICT (content): Merge conflict in a.txt', 1))
    .when(command('merge', '--abort'), okResult('')))).code).toBe('flow-partial')
  // An abort that fails leaves the checkout parked mid-merge, which is a
  // different report to the caller.
  expect((await of(flowScript(root)
    .when(backMerge, errorResult('CONFLICT (content): Merge conflict in a.txt', 1))
    .when(command('merge', '--abort'), errorResult('fatal: there is no merge to abort', 128)))).message)
    .toMatch(/develop back-merge could not be aborted/)
  // Any other refusal is reported as it stands.
  expect((await of(flowScript(root)
    .when(backMerge, errorResult('fatal: refusing to merge unrelated histories', 128)))).code).toBe('flow-partial')
})

it('reports a tag or a develop switch the release sequence could not complete', async () => {
  const root = fixtureRoot('gp-flow-edges-finish-tail-')
  const of = async (script: Script): Promise<ActionFailure> =>
    failureOf(await runAction(releaseSequence(script), releaseAction()))
  const tag = command('tag', '-a', '-m', 'release v1.0.0', '--end-of-options', 'v1.0.0', 'HEAD')

  expect((await of(flowScript(root).when(tag, errorResult('fatal: unable to create tag', 1)))).code).toBe('flow-partial')
  expect((await of(flowScript(root).when(command('checkout', 'develop', '--'), errorResult('fatal: nope', 1)))).code)
    .toBe('flow-partial')
})

it('publishes every branch a finish moved and reports a refused push', async () => {
  const root = fixtureRoot('gp-flow-edges-finish-push-')
  const pushed = command('push', 'origin', 'refs/heads/develop:refs/heads/develop')

  const refused = await runAction(
    featureSequence(flowScript(root)
      .when(command('remote'), okResult('origin\n'))
      .when(pushed, errorResult('error: failed to push some refs', 1))),
    finishAction({ pushRemote: 'origin' }),
  )
  expect(failureOf(refused).code).toBe('flow-partial')
  expect(failureOf(refused).message).toMatch(/failed to push/)

  const done = await runAction(
    featureSequence(flowScript(root)
      .when(command('remote'), okResult('origin\n'))
      .when(pushed, okResult('pushed\n'))),
    finishAction({ pushRemote: 'origin' }),
  )
  const ok = succeeded(done)
  expect('snapshot' in ok ? ok.output : undefined).toBe('pushed')
})

it('publishes a chained release and reports a refused release push', async () => {
  const root = fixtureRoot('gp-flow-edges-finish-release-push-')
  const action = finishAction({ startRelease: 'release/1.1.0', releasePushRemote: 'origin' })
  const releasePush = command('push', '-u', 'origin', 'refs/heads/release/1.1.0:refs/heads/release/1.1.0')

  const pushing = (push: Reaction, started: string): Script => featureSequence(flowScript(root)
    .when(command('remote'), okResult('origin\n'))
    .when(refProbe('refs/heads/release/1.1.0'), errorResult('', 1))
    .when(command('checkout', '-b', 'release/1.1.0', 'develop', '--'), okResult(started))
    .when(releasePush, push))

  const refused = await runAction(pushing(errorResult('error: failed to push some refs', 1), ''), action)
  expect(failureOf(refused).code).toBe('flow-partial')

  const done = await runAction(pushing(okResult('published\n'), 'started\n'), action)
  const ok = succeeded(done)
  expect('snapshot' in ok ? ok.output : undefined).toBe('published')
})

it('reports a chained release the finish could not start or resume', async () => {
  const root = fixtureRoot('gp-flow-edges-finish-chain-start-')
  const action = finishAction({ startRelease: 'release/1.1.0' })

  // A taken name that is not the release's own tip refuses before anything runs.
  expect(failureOf(await runAction(
    featureSequence(flowScript(root)
      .when(refProbe('refs/heads/release/1.1.0'), readOnce(okResult(`${BASE_OID}\n`), okResult(`${OTHER_OID}\n`)))),
    action,
  )).message).toBe('branch already exists: release/1.1.0')

  // A resumable name is checked out, and a refusal there is partial.
  const resume = flowScript(root).when(refProbe('refs/heads/release/1.1.0'), okResult(`${BASE_OID}\n`))
  const resumed = featureSequence(resume.when(command('checkout', 'release/1.1.0', '--'), errorResult('fatal: nope', 1)))
  expect(failureOf(await runAction(resumed, action)).code).toBe('flow-partial')

  // A new name is created, and a refusal there is partial too.
  const created = featureSequence(flowScript(root)
    .when(refProbe('refs/heads/release/1.1.0'), errorResult('', 1))
    .when(command('checkout', '-b', 'release/1.1.0', 'develop', '--'), errorResult('fatal: nope', 1)))
  expect(failureOf(await runAction(created, action)).code).toBe('flow-partial')

  // And the resumable name is checked out when it is created.
  const done = featureSequence(flowScript(root)
    .when(refProbe('refs/heads/release/1.1.0'), okResult(`${BASE_OID}\n`))
    .when(command('checkout', 'release/1.1.0', '--'), okResult('')))
  expect((await runAction(done, action)).ok).toBe(true)
})

it('reports a remote upstream that moved before the delete, and one that refuses it', async () => {
  const root = fixtureRoot('gp-flow-edges-finish-remote-delete-')
  const branch = 'refs/heads/feature/x'
  const action = finishAction({ deleteRemote: true })
  const remoteTip = (second: Reaction): Script => featureSequence(flowScript(root)
    .when(command('for-each-ref', '--format=%(upstream)', branch), okResult('refs/remotes/origin/feature/x\n'))
    .when(command('remote'), okResult('origin\n'))
    .when(command('ls-remote', '--refs', 'origin', branch), readOnce(okResult(`${OTHER_OID}\t${branch}\n`), second))
    .when(refProbe(`${OTHER_OID}^{commit}`), okResult(`${OTHER_OID}\n`))
    .when(command('merge-base', '--is-ancestor', OTHER_OID, branch), okResult('')))
  const deleteArgv = command(
    'push', `--force-with-lease=refs/heads/feature/x:${OTHER_OID}`, '--delete', 'origin', 'refs/heads/feature/x',
  )

  const unread = remoteTip(cancelledResult())
  expect(failureOf(await runAction(unread, action)).code).toBe('flow-partial')

  const moved = remoteTip(okResult(`${FLOW_OID}\t${branch}\n`))
  expect(failureOf(await runAction(moved, action)).message).toMatch(/remote upstream changed/)

  const refusedDelete = remoteTip(okResult(`${OTHER_OID}\t${branch}\n`))
    .when(deleteArgv, errorResult('error: failed to push some refs', 1))
  expect(failureOf(await runAction(refusedDelete, action)).code).toBe('flow-partial')

  const done = remoteTip(okResult(`${OTHER_OID}\t${branch}\n`))
    .when(deleteArgv, okResult('deleted\n'))
  const ok = succeeded(await runAction(done, action))
  expect('snapshot' in ok ? ok.output : undefined).toBe('deleted')
})

it('deletes the finished branch, forcing it only after proving HEAD contains it', async () => {
  const root = fixtureRoot('gp-flow-edges-finish-delete-')
  const action = finishAction({ deleteBranch: true })
  const safe = command('branch', '-d', '--end-of-options', 'feature/x')
  const forced = command('branch', '-D', '--end-of-options', 'feature/x')
  const merged = command('merge-base', '--is-ancestor', 'refs/heads/feature/x', 'HEAD')
  const of = async (script: Script): Promise<ActionFailure> => failureOf(await runAction(script, action))

  const unmerged = (proof: Reaction, retry: Reaction): Script => featureSequence(flowScript(root)
    .when(safe, errorResult('error: the branch feature/x is not fully merged', 1))
    .when(merged, proof)
    .when(forced, retry))

  // A safe delete that git refuses because the branch is not merged into its
  // upstream says nothing about this finish, so it is retried once HEAD is
  // proved to contain the tip.
  expect((await runAction(unmerged(okResult(''), okResult('')), action)).ok).toBe(true)
  // The forced delete's own failure is a partial finish.
  expect((await of(unmerged(okResult(''), errorResult('error: cannot delete branch', 1)))).code).toBe('flow-partial')
  // Head that does not contain the tip leaves git's safe refusal standing, and
  // so does a proof that could not be read.
  expect((await of(unmerged(errorResult('', 1), okResult('')))).code).toBe('flow-partial')
  expect((await of(unmerged(cancelledResult(), okResult('')))).code).toBe('flow-partial')
})

it('forces the delete of a squashed branch and reports its refusal', async () => {
  const root = fixtureRoot('gp-flow-edges-finish-force-delete-')
  const action = finishAction({ strategy: 'squash', deleteBranch: true, forceDelete: true })
  const forced = command('branch', '-D', '--end-of-options', 'feature/x')
  const squashed = (retry: Reaction): Script => featureSequence(flowScript(root)
    .when(command('merge', '--squash', '--end-of-options', 'refs/heads/feature/x'), okResult(''))
    .when(command('commit', '-m', 'land it'), okResult(''))
    .when(forced, retry))

  expect(failureOf(await runAction(squashed(errorResult('error: cannot delete branch', 1)), action)).code)
    .toBe('flow-partial')
  expect((await runAction(squashed(okResult('')), action)).ok).toBe(true)
})

it('reports a snapshot that could not be taken after a finish ran', async () => {
  const root = fixtureRoot('gp-flow-edges-finish-snapshot-')
  let tops = 0
  const script = featureSequence(flowScript(root, {
    top: () => {
      tops += 1
      return tops === 1 ? okResult(`${root}\n`) : errorResult('fatal: not a git repository', 128)
    },
  }))

  expect(failureOf(await runAction(script, finishAction()))).toEqual({
    code: 'flow-partial', message: 'snapshot after action failed',
  })
})

// ── the reads whose failure is not an Error, and an empty answer ────────────

it('reports a spawn failure that is not an Error', async () => {
  const root = fixtureRoot('gp-flow-edges-spawn-string-')
  // A runner may reject with anything; only an Error carries a message, and
  // everything else is reported as the string it makes.
  const script = startPrelude(flowScript(root), 'feature/x', 'main', {
    baseRef: () => { throw 'spawn ENOENT' },
  })

  expect(failureOf(await runAction(script, startAction('feature/x', 'main')))).toEqual({
    code: 'git-unavailable', message: 'spawn ENOENT',
  })
})

it('reads an empty branch or commit answer as no branch and no commit', async () => {
  const root = fixtureRoot('gp-flow-edges-empty-answers-')
  // `symbolic-ref` and `rev-parse` both exit 0 with nothing to say: there is no
  // branch to return to and no commit to return to either.
  const script = startPrelude(flowScript(root), 'feature/x', 'main', {
    current: okResult(''),
    head: okResult(''),
  })
    .when(command('remote'), okResult('origin\n'))
    .when(command('checkout', '-b', 'feature/x', 'main', '--'), okResult(''))
    .when(command('push', '-u', 'origin', 'refs/heads/feature/x:refs/heads/feature/x'), errorResult('error: failed to push some refs', 1))
    .when(command('ls-remote', '--refs', 'origin', 'refs/heads/feature/x'), okResult(''))

  expect(failureOf(await runAction(script, startAction('feature/x', 'main', { pushRemote: 'origin' }))).code)
    .toBe('flow-partial')
})

it('refuses a finish whose work tree status did not answer', async () => {
  const root = fixtureRoot('gp-flow-edges-finish-status-')
  const status = command('status', '--porcelain=v1', '-z', '--untracked-files=all')

  expect(failureOf(await runAction(
    featureSequence(flowScript(root).when(status, cancelledResult())), finishAction(),
  )).code).toBe('cancelled')
  expect(failureOf(await runAction(
    featureSequence(flowScript(root).when(status, timedOutResult())), finishAction(),
  )).code).toBe('timeout')
})

// ── the reads a failed push preflight makes ─────────────────────────────────

it('reports each read a push preflight makes that did not answer', async () => {
  const root = fixtureRoot('gp-flow-edges-preflight-reads-')
  const develop = 'refs/heads/develop'
  const action = finishAction({ pushRemote: 'origin' })
  // develop is read four times before the preflight compares it: as the target,
  // as the branch a feature lands on, as the captured tip, and as the local
  // side of the comparison.
  const pushing = (over: {
    readonly lsRemote?: Reaction
    readonly targetRef?: Reaction
    readonly object?: Reaction
    readonly firstAncestor?: Reaction
  } = {}): Script => featureSequence(flowScript(root)
    .when(command('remote'), okResult('origin\n'))
    .when(command('ls-remote', '--refs', 'origin', develop), over.lsRemote ?? okResult(`${OTHER_OID}\t${develop}\n`))
    .when(refProbe(`${OTHER_OID}^{commit}`), over.object ?? okResult(`${OTHER_OID}\n`))
    .when(command('merge-base', '--is-ancestor', develop, OTHER_OID), over.firstAncestor ?? errorResult('', 1))
    .when(refProbe(develop), over.targetRef ?? okResult(`${BASE_OID}\n`)))
  const of = async (script: Script): Promise<ActionFailure> => failureOf(await runAction(script, action))

  expect((await of(pushing({ lsRemote: cancelledResult() }))).code).toBe('cancelled')
  // The preflight reads the local side before the finish captures the target's
  // own tip, so the third read is the one it compares with.
  let developReads = 0
  expect((await of(pushing({ targetRef: () => {
    developReads += 1
    return developReads === 3 ? cancelledResult() : okResult(`${BASE_OID}\n`)
  } }))).code).toBe('cancelled')
  expect(developReads, 'the preflight reads the local side third').toBe(3)
  expect((await of(pushing({ object: cancelledResult() }))).code).toBe('cancelled')
  expect((await of(pushing({ firstAncestor: cancelledResult() }))).code).toBe('cancelled')
  expect((await of(pushing()
    .when(command('merge-base', '--is-ancestor', OTHER_OID, develop), cancelledResult()))).code).toBe('cancelled')
  // A `merge-base` that failed for a reason of its own names git's own report,
  // and one that printed nothing names the command it was.
  expect((await of(pushing({ firstAncestor: errorResult('fatal: bad object', 2) }))).message).toBe('fatal: bad object')
  expect((await of(pushing({ firstAncestor: errorResult('', 2) }))).message)
    .toBe('git merge-base --is-ancestor failed: flow-push-remote-ahead')
})

// ── the rollback of a worktree start that published ─────────────────────────

it('reports a worktree start whose rollback cannot take its branch back', async () => {
  const root = fixtureRoot('gp-flow-edges-wt-push-rollback-')
  const destination = join(root, '.agents', 'worktrees', 'feature', 'x')
  const action = startAction('feature/x', 'main', { pushRemote: 'origin', worktree: true })
  const of = async (script: Script): Promise<ActionFailure> => failureOf(await runAction(script, action))
  /** What one variant of this rollback answers for the reads it makes. */
  interface RollbackAnswers {
    readonly develop?: Reaction
    readonly branchDelete?: Reaction
    readonly developDelete?: Reaction
  }
  const started = (branchReads: Reaction, extra: RollbackAnswers = {}): Script =>
    startPrelude(flowScript(root), 'feature/x', 'main', { branchRef: branchReads })
      .when(command('remote'), okResult('origin\n'))
      .when(refProbe('refs/heads/develop'), extra.develop ?? okResult(`${BASE_OID}\n`))
      // The worktree is cut from main, or from the develop a first feature
      // start creates.
      .when(command('worktree', 'add', '-b', 'feature/x', '--', destination, 'main'), () => {
        mkdirIn(root, join('.agents', 'worktrees', 'feature', 'x'))
        return okResult('')
      })
      .when(command('worktree', 'add', '-b', 'feature/x', '--', destination, 'develop'), () => {
        mkdirIn(root, join('.agents', 'worktrees', 'feature', 'x'))
        return okResult('')
      })
      .when(command('worktree', 'remove', '--force', '--', destination), okResult(''))
      .when(command('push', '-u', 'origin', 'refs/heads/feature/x:refs/heads/feature/x'), errorResult('error: failed to push some refs', 1))
      .when(command('ls-remote', '--refs', 'origin', 'refs/heads/feature/x'), okResult(''))
      .when(command('branch', '-D', '--end-of-options', 'feature/x'), extra.branchDelete ?? okResult(''))
      .when(command('branch', '-D', '--end-of-options', 'develop'), extra.developDelete ?? okResult(''))

  // The branch moved after this start made it, so it is not this start's to
  // delete; the same is true when the delete itself is refused.
  const moved = (): Reaction => {
    let reads = 0
    return () => {
      reads += 1
      if (reads === 1) return errorResult('', 1)
      return okResult(`${reads === 3 ? OTHER_OID : FLOW_OID}\n`)
    }
  }
  expect((await of(started(moved()))).code).toBe('flow-partial')
  expect((await of(started(readOnce(errorResult('', 1), okResult(`${FLOW_OID}\n`)), {
    branchDelete: errorResult('error: cannot delete branch', 1),
  }))).code).toBe('flow-partial')

  // A start that created develop has to take that back too, and a refusal there
  // is reported the same way.
  let developReads = 0
  const createdDevelop = (): Reaction => {
    developReads += 1
    return developReads === 1 ? errorResult('', 1) : okResult(`${BASE_OID}\n`)
  }
  expect((await of(started(
    readOnce(errorResult('', 1), okResult(`${FLOW_OID}\n`)),
    { develop: createdDevelop(), developDelete: errorResult('error: cannot delete branch', 1) },
  ))).code).toBe('flow-partial')
})

it('keeps a worktree start working when the checkout directory cannot be removed', async () => {
  const root = fixtureRoot('gp-flow-edges-wt-remove-refused-')
  const destination = join(root, '.agents', 'worktrees', 'feature', 'x')
  const realFs = createFsDeps()
  let armRemove = false
  const script = startPrelude(flowScript(root), 'feature/x', 'main', {
    branchRef: errorResult('', 1),
  })
    .when(command('worktree', 'add', '-b', 'feature/x', '--', destination, 'main'), () => {
      mkdirIn(root, join('.agents', 'worktrees', 'feature', 'x'))
      armRemove = true
      return okResult('')
    })
    .when(command('worktree', 'remove', '--force', '--', destination), okResult(''))

  const result = await runAction(script, startAction('feature/x', 'main', { worktree: true }), {
    over: {
      // The checkout is already gone by the time the rollback removes it, which
      // is not a failure: there is nothing left to delete.
      fs: fsWith({
        remove: async path => (armRemove ? Promise.reject(new Error('ENOENT')) : realFs.remove(path)),
      }),
    },
  })
  expect(failureOf(result)).toEqual({
    code: 'git-error', message: 'created flow branch has no commit: feature/x',
  })
})

it('keeps a worktree start free of a base whose ref could not be named', async () => {
  const root = fixtureRoot('gp-flow-edges-wt-base-null-')
  const destination = join(root, '.agents', 'worktrees', 'feature', 'x')
  const script = startPrelude(flowScript(root), 'feature/x', 'main', {
    baseRef: readOnce(okResult(`${BASE_OID}\n`), errorResult('', 1)),
  }).when(command('worktree', 'add', '-b', 'feature/x', '--', destination, 'main'), errorResult('fatal: invalid reference', 128))

  expect((await runAction(script, startAction('feature/x', 'main', { worktree: true }))).ok).toBe(false)
  expect(script.calls.some(argv => argv[1] === 'branch' && argv.includes('-D')), 'the base has no oid to compare against').toBe(false)
})

it('keeps a develop a worktree start cannot read back', async () => {
  const root = fixtureRoot('gp-flow-edges-wt-develop-null-')
  const destination = join(root, '.agents', 'worktrees', 'feature', 'x')
  let mainReads = 0
  let developReads = 0
  const script = startPrelude(flowScript(root), 'feature/x', 'main', {
    branchRef: errorResult('', 1),
    baseRef: () => {
      mainReads += 1
      // Read once for the base's existence and once more when the develop this
      // start made is taken back; the worktree itself is cut from that develop.
      return mainReads === 2 ? cancelledResult() : okResult(`${BASE_OID}\n`)
    },
  })
    .when(refProbe('refs/heads/develop'), () => {
      developReads += 1
      return developReads === 1 ? errorResult('', 1) : okResult(`${BASE_OID}\n`)
    })
    .when(command('branch', '--end-of-options', 'develop', 'refs/heads/main'), okResult(''))
    .when(command('worktree', 'add', '-b', 'feature/x', '--', destination, 'main'), errorResult('fatal: invalid reference', 128))

  expect((await runAction(script, startAction('feature/x', 'main', { worktree: true }))).ok).toBe(false)
  expect(script.calls.some(argv => argv.join(' ') === 'git branch -D --end-of-options develop'), 'the develop could not be read back').toBe(false)
})

// ── the restore a failed integration runs ───────────────────────────────────

it('reports a rollback that could not put the target branch back', async () => {
  const root = fixtureRoot('gp-flow-edges-restore-target-')
  // The target moved under the rollback's own read, so the reset it would run
  // cannot be proved exact: the finish is stuck, not merely conflicted.
  let developReads = 0
  const script = featureSequence(flowScript(root)
    .when(refProbe('refs/heads/develop'), () => {
      developReads += 1
      return developReads === 4 ? okResult(`${OTHER_OID}\n`) : okResult(`${BASE_OID}\n`)
    })
    .when(command('merge', '--no-ff', '-m', 'land it', '--end-of-options', 'refs/heads/feature/x'), errorResult('CONFLICT (content): Merge conflict in a.txt', 1)))

  expect(failureOf(await runAction(script, finishAction()))).toEqual({
    code: 'merge-stuck', message: 'CONFLICT (content): Merge conflict in a.txt',
  })
})

it('reports a stuck rollback whose own failure carries no message', async () => {
  const root = fixtureRoot('gp-flow-edges-restore-nameless-')
  // The switch into the integration was cancelled, so the failure the rollback
  // reports has no message of its own; HEAD then disagrees with the commit the
  // finish started at, which is what leaves the rollback stuck.
  const script = featureSequence(flowScript(root)
    .when(command('checkout', 'develop', '--'), cancelledResult())
    .when(refProbe('HEAD'), readOnce(okResult(`${START_OID}\n`), okResult(`${OTHER_OID}\n`))))

  expect(failureOf(await runAction(script, finishAction()))).toEqual({
    code: 'merge-stuck', message: 'the integration conflicted and could not be aborted',
  })
})

it('reports a back-merge abort that could not be named', async () => {
  const root = fixtureRoot('gp-flow-edges-backmerge-nameless-')
  // A cancelled abort carries no message, so the report falls back to its code.
  const script = releaseSequence(flowScript(root)
    .when(command('merge', '--no-ff', '-m', 'release 1.0.0', '--end-of-options', 'refs/heads/main'),
      errorResult('CONFLICT (content): Merge conflict in a.txt', 1))
    .when(command('merge', '--abort'), cancelledResult()))

  const refused = await runAction(script, releaseAction())
  expect(failureOf(refused).code).toBe('flow-partial')
  expect(failureOf(refused).message).toMatch(/develop back-merge could not be aborted: cancelled/)
})

it('reports a rollback whose checkout read did not answer', async () => {
  const root = fixtureRoot('gp-flow-edges-restore-branch-')
  const script = featureSequence(flowScript(root)
    .when(command('symbolic-ref', '--quiet', '--short', 'HEAD'), readOnce(okResult('feature/x\n'), cancelledResult()))
    .when(command('merge', '--no-ff', '-m', 'land it', '--end-of-options', 'refs/heads/feature/x'), errorResult('CONFLICT (content): Merge conflict in a.txt', 1)))

  expect(failureOf(await runAction(script, finishAction())).code).toBe('merge-stuck')
})

it('aborts a rebase integration and reports the state it left', async () => {
  const root = fixtureRoot('gp-flow-edges-restore-rebase-')
  const action = finishAction({ strategy: 'rebase' })
  const rebase = command('rebase', 'develop')
  const abort = command('rebase', '--abort')
  const of = async (script: Script): Promise<ActionFailure> => failureOf(await runAction(script, action))

  // The rebase abort restores the flow branch, so the plain refusal stands.
  expect((await of(featureSequence(flowScript(root)
    .when(rebase, errorResult('CONFLICT (content): Merge conflict in a.txt', 1))
    .when(abort, okResult(''))))).code).toBe('merge-conflict')
  // An abort that fails leaves the rebase parked, which is a different report.
  expect((await of(featureSequence(flowScript(root)
    .when(rebase, errorResult('CONFLICT (content): Merge conflict in a.txt', 1))
    .when(abort, errorResult('fatal: no rebase in progress', 128))))).code).toBe('merge-stuck')
})

it('reports each step of a rebase integration that could not run', async () => {
  const root = fixtureRoot('gp-flow-edges-rebase-steps-')
  const action = finishAction({ strategy: 'rebase' })
  const of = async (script: Script): Promise<ActionFailure> => failureOf(await runAction(script, action))

  // The rebase integration checks the flow branch out a second time, after it
  // has already switched to the target.
  let branchOut = 0
  const branchCheckout: Reaction = () => {
    branchOut += 1
    return branchOut === 2 ? errorResult('fatal: nope', 1) : okResult('')
  }
  expect((await of(featureSequence(flowScript(root)
    .when(command('checkout', 'feature/x', '--'), branchCheckout)))).code).toBe('git-error')


  let targetOut = 0
  const targetCheckout: Reaction = () => {
    targetOut += 1
    return targetOut === 2 ? errorResult('fatal: nope', 1) : okResult('')
  }
  expect((await of(featureSequence(flowScript(root)
    .when(command('rebase', 'develop'), okResult(''))
    .when(command('checkout', 'develop', '--'), targetCheckout)))).code).toBe('git-error')

  expect((await of(featureSequence(flowScript(root)
    .when(command('rebase', 'develop'), okResult(''))
    .when(command('merge', '--ff-only', 'refs/heads/feature/x'), errorResult('fatal: nope', 1))))).code)
    .toBe('git-error')
})

it('reports each step of a squash integration that could not run', async () => {
  const root = fixtureRoot('gp-flow-edges-squash-steps-')
  const action = finishAction({ strategy: 'squash' })
  const squash = command('merge', '--squash', '--end-of-options', 'refs/heads/feature/x')

  expect(failureOf(await runAction(
    featureSequence(flowScript(root).when(squash, errorResult('CONFLICT (content): Merge conflict in a.txt', 1))), action,
  )).code).toBe('merge-conflict')
  expect(failureOf(await runAction(
    featureSequence(flowScript(root)
      .when(squash, okResult(''))
      .when(command('commit', '-m', 'land it'), errorResult('nothing to commit, working tree clean', 1))), action,
  )).code).toBe('nothing-to-commit')
})

it('reports a target the integration could not switch to', async () => {
  const root = fixtureRoot('gp-flow-edges-integrate-switch-')
  const script = featureSequence(flowScript(root)
    .when(command('checkout', 'develop', '--'), errorResult('CONFLICT (content): Merge conflict in a.txt', 1)))

  expect(failureOf(await runAction(script, finishAction())).code).toBe('merge-conflict')
})

it('reports a resume whose target could not be checked out', async () => {
  const root = fixtureRoot('gp-flow-edges-finish-resume-switch-')
  const resumed = releaseSequence(flowScript(root)
    .when(refProbe('refs/tags/v1.0.0'), okResult(`${BASE_OID}\n`))
    .when(command('cat-file', '-t', '--end-of-options', 'refs/tags/v1.0.0'), okResult('tag\n'))
    .when(refProbe('refs/tags/v1.0.0^{}'), okResult(`${BASE_OID}\n`))
    .when(command('checkout', 'main', '--'), errorResult('fatal: nope', 1)))

  expect(failureOf(await runAction(resumed, releaseAction())).code).toBe('flow-partial')
})

it('describes a created checkout whose session directory cannot be resolved', async () => {
  const root = fixtureRoot('gp-flow-edges-wt-cwd-unresolved-')
  const destination = join(root, '.agents', 'worktrees', 'feature', 'x')
  const realFs = createFsDeps()
  let armed = false
  const script = startPrelude(flowScript(root), 'feature/x', 'main')
    .when(command('worktree', 'add', '-b', 'feature/x', '--', destination, 'main'), () => {
      mkdirIn(root, join('.agents', 'worktrees', 'feature', 'x'))
      armed = true
      return okResult('')
    })

  const started = await runAction(script, startAction('feature/x', 'main', { worktree: true }), {
    over: {
      // The session's own directory no longer resolves, so the description
      // keeps the two absolute paths it was handed.
      fs: fsWith({
        realpath: async path => (armed && path === root ? Promise.reject(new Error('EACCES')) : realFs.realpath(path)),
      }),
    },
  })
  expect(started.ok, JSON.stringify(started)).toBe(true)
  expect(createdOf(started)?.selector).toBe('.agents/worktrees/feature/x')
})

// ── the two rollbacks that reach their own success path ─────────────────────

it('puts a detached start back on its commit before deleting the branch', async () => {
  const root = fixtureRoot('gp-flow-edges-detach-restored-')
  // There is no branch to return to, but the captured commit is reachable: the
  // rollback restores it and then still takes the created branch back.
  const script = startPrelude(flowScript(root), 'feature/x', 'main', {
    current: errorResult('fatal: ref HEAD is not a symbolic ref', 1),
  })
    .when(command('remote'), okResult('origin\n'))
    .when(command('checkout', '-b', 'feature/x', 'main', '--'), okResult(''))
    .when(command('push', '-u', 'origin', 'refs/heads/feature/x:refs/heads/feature/x'), errorResult('error: failed to push some refs', 1))
    .when(command('ls-remote', '--refs', 'origin', 'refs/heads/feature/x'), okResult(''))
    .when(command('checkout', '--detach', START_OID, '--'), okResult(''))
    .when(command('branch', '-D', '--end-of-options', 'feature/x'), okResult(''))

  const refused = await runAction(script, startAction('feature/x', 'main', { pushRemote: 'origin' }))
  expect(failureOf(refused).code, 'the rollback finished, so the push refusal stands').toBe('push-rejected')
  expect(script.calls.some(argv => argv.join(' ') === 'git branch -D --end-of-options feature/x')).toBe(true)
})

it('takes back the develop a rolled-back first feature start created', async () => {
  const root = fixtureRoot('gp-flow-edges-start-develop-rollback-')
  let developReads = 0
  const script = startPrelude(flowScript(root), 'feature/x', 'main')
    .when(refProbe('refs/heads/develop'), () => {
      developReads += 1
      return developReads === 1 ? errorResult('', 1) : okResult(`${BASE_OID}\n`)
    })
    .when(command('branch', '--end-of-options', 'develop', 'refs/heads/main'), okResult(''))
    .when(command('checkout', '-b', 'feature/x', 'develop', '--'), okResult(''))
    .when(command('remote'), okResult('origin\n'))
    .when(command('push', '-u', 'origin', 'refs/heads/feature/x:refs/heads/feature/x'), errorResult('error: failed to push some refs', 1))
    .when(command('ls-remote', '--refs', 'origin', 'refs/heads/feature/x'), okResult(''))
    .when(command('branch', '-D', '--end-of-options', 'feature/x'), okResult(''))
    .when(command('branch', '-D', '--end-of-options', 'develop'), okResult(''))

  const refused = await runAction(script, startAction('feature/x', 'main', { pushRemote: 'origin' }))
  expect(failureOf(refused).code).toBe('push-rejected')
  expect(script.calls.some(argv => argv.join(' ') === 'git branch -D --end-of-options develop'), 'the develop this start created is deleted too').toBe(true)
})

// ── the directories a rollback refuses to remove ────────────────────────────

it('leaves a directory with content behind a refused worktree add', async () => {
  const root = fixtureRoot('gp-flow-edges-wt-kept-content-')
  const destination = join(root, '.agents', 'worktrees', 'feature', 'x')
  const script = startPrelude(flowScript(root), 'feature/x', 'main', {
    branchRef: readOnce(errorResult('', 1), okResult(`${BASE_OID}\n`)),
  })
    .when(command('worktree', 'add', '-b', 'feature/x', '--', destination, 'main'), () => {
      // The directory was proved absent before this command ran and the command
      // then put something in it: what is inside is not this request's.
      writeFileIn(root, join('.agents', 'worktrees', 'feature', 'x', 'keep.txt'), 'mine\n')
      return errorResult('fatal: could not create directory', 128)
    })
    .when(command('branch', '-D', '--end-of-options', 'feature/x'), okResult(''))

  const refused = await runAction(script, startAction('feature/x', 'main', { worktree: true }))
  expect(refused.ok).toBe(false)
  expect(existsSync(join(destination, 'keep.txt')), 'a directory with content is left alone').toBe(true)
})

it('leaves a destination that predated the request when the checkout lands outside', async () => {
  const root = fixtureRoot('gp-flow-edges-wt-preexisting-out-')
  const destination = join(root, '.agents', 'worktrees', 'feature', 'x')
  const realFs = createFsDeps()
  mkdirIn(root, join('.agents', 'worktrees', 'feature', 'x'))
  let reads = 0
  const script = startPrelude(flowScript(root), 'feature/x', 'main')
    .when(command('worktree', 'add', '-b', 'feature/x', '--', destination, 'main'), okResult(''))
    .when(command('worktree', 'remove', '--force', '--', destination), okResult(''))
    .when(command('branch', '-D', '--end-of-options', 'feature/x'), okResult(''))

  const refused = await runAction(script, startAction('feature/x', 'main', { worktree: true }), {
    over: {
      fs: fsWith({
        realpath: async (path) => {
          if (path !== destination) return realFs.realpath(path)
          reads += 1
          // The plan's containment proof resolves it; the proof made after the
          // add does not, so the checkout is rolled back. The directory itself
          // was the user's before this request, so it stays.
          if (reads === 1) return realFs.realpath(path)
          throw new Error('EACCES: permission denied')
        },
      }),
    },
  })
  expect(failureOf(refused).code).toBe('invalid-path')
  expect(existsSync(destination), 'a directory the user already had is never removed').toBe(true)
})
