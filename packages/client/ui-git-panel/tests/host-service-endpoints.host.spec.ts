/**
 * The seven `dbGitPanel` endpoints entered through a mounted service whose
 * subprocess service answers real git.
 *
 * `git-panel-service.spec.ts` reaches every endpoint's *refusal* path on a host
 * with no session cwd. This suite is its complement: the same mounted service,
 * but over a throwaway repository and a child_process-backed subprocess
 * stand-in, so each endpoint's success path — and the OS-opener handoff, which
 * no other suite mounts — runs for real. The case that mounts without a
 * subprocess service covers the arms the `static inject` guard makes
 * unreachable through `apply`.
 */
import './tmp-ceiling.ts'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'

// Fixture repositories are built by real git subprocesses, so one case can take
// far longer than the 5 s default.
vi.setConfig({ testTimeout: 60_000 })

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'

import * as plugin from '../src/host/index.ts'
import type { GitPanelService } from '../src/host/index.ts'
import type { SubprocessLike } from '../src/host/git.ts'
import type { AgentDefaultModelFace, LlmFace } from '../src/host/llm-face.ts'
import type { StandInSpawnInput } from './subprocess-double.ts'
import { runGit, subprocess as gitSubprocess } from './git-fixture.host.ts'
import { failed, succeeded } from './result-helpers.ts'
import type { GitActionResult, GitSnapshot } from '../src/types.ts'

/** The cordis service key `src/host/index.ts` registers the service under. */
const SERVICE_KEY = 'dbGitPanel'

const SID = 'endpoints-session'

/** Programs `openerArgv` may name; every one is answered, never spawned. */
const OPENER_PROGRAMS: ReadonlySet<string> = new Set(['open', 'rundll32', 'xdg-open'])

/** Every OS-opener argv the mounted endpoint handed out, in order. */
const openerCalls: string[][] = []

/**
 * The subprocess face the mount injects: git runs for real, and an OS-opener
 * argv is answered with exit 0 instead of opening a window on the test host.
 */
const subprocess: SubprocessLike = {
  spawn (spec) {
    const argv = spec.argv ?? []
    if (argv[0] !== undefined && OPENER_PROGRAMS.has(argv[0])) {
      openerCalls.push([...argv])
      return { done: Promise.resolve({ exitCode: 0, signal: null }), collected: {} }
    }
    return gitSubprocess.spawn(spec)
  },
}

let repo = ''

/** A repository beside `repo`, declared by the project the registry answers with. */
let other = ''

/** The bytes one fixture file holds right now. */
function fixtureBytes (path: string): Buffer {
  return readFileSync(join(repo, path))
}

beforeAll(async () => {
  repo = realpathSync.native(mkdtempSync(join(tmpdir(), 'gp-endpoints-')))
  await runGit(repo, ['init', '-q', '-b', 'main'])
  await runGit(repo, ['config', 'user.name', 'Panel Tester'])
  await runGit(repo, ['config', 'user.email', 'panel@example.invalid'])
  await runGit(repo, ['config', 'commit.gpgsign', 'false'])
  writeFileSync(join(repo, 'notes.md'), 'baseline\n')
  writeFileSync(join(repo, 'index.html'), '<html><body>hi</body></html>\n')
  await runGit(repo, ['add', '--all'])
  await runGit(repo, ['commit', '-qm', 'test: baseline'])

  // A second repository beside the first: the project a deployment configures
  // spans both, and only the configured one is reachable by selector.
  other = realpathSync.native(mkdtempSync(join(tmpdir(), 'gp-endpoints-other-')))
  await runGit(other, ['init', '-q', '-b', 'main'])
  await runGit(other, ['config', 'user.name', 'Panel Tester'])
  await runGit(other, ['config', 'user.email', 'panel@example.invalid'])
  await runGit(other, ['commit', '--allow-empty', '-qm', 'test: sibling'])
})

afterAll(() => {
  rmSync(repo, { recursive: true, force: true })
  rmSync(other, { recursive: true, force: true })
})

/** A mounted host half plus the teardown that unregisters it. */
interface Mounted {
  readonly service: GitPanelService
  readonly dispose: () => Promise<void>
}

/** The services a mount provides, each defaulting to the answering fixture. */
interface MountOptions {
  /** Enter the service constructor directly, so `static inject` stops gating
   * which services may be absent. */
  readonly direct?: boolean
  /** Provide no subprocess service (requires `direct`). */
  readonly withoutSubprocess?: boolean
  /** Provide no sessionPersistence service (requires `direct`). */
  readonly withoutPersistence?: boolean
  readonly config?: unknown
  readonly subprocess?: SubprocessLike
  readonly sessions?: { get(id: string): { readonly header?: { readonly cwd?: string } } | undefined }
  readonly persistence?: { stat(id: string): Promise<{ readonly header?: { readonly cwd?: string } } | undefined> }
  readonly llm?: LlmFace
  readonly agentDefaultModel?: AgentDefaultModelFace
  /** The workspace registry a profile composes, absent on headless hosts. */
  readonly workspaceRegistry?: { list(): readonly { readonly roots: readonly string[] }[] }
}

/**
 * Mount the host half over the fixture repository.
 * @param options - service overrides; every one defaults to the answering fixture.
 * @returns the registered service and the teardown for this mount.
 */
async function mount (options: MountOptions = {}): Promise<Mounted> {
  const ctx = new Context()
  if (options.withoutSubprocess !== true) ctx.provide('subprocess', options.subprocess ?? subprocess)
  ctx.provide('sessions', options.sessions ?? { get: () => ({ header: { cwd: repo } }) })
  if (options.withoutPersistence !== true) {
    ctx.provide('sessionPersistence', options.persistence ?? { stat: async () => undefined })
  }
  if (options.llm !== undefined) ctx.provide('llm', options.llm)
  if (options.agentDefaultModel !== undefined) ctx.provide('agentDefaultModel', options.agentDefaultModel)
  if (options.workspaceRegistry !== undefined) ctx.provide('workspaceRegistry', options.workspaceRegistry)
  // The class constructor is the registration step `apply` performs; entering
  // it directly is what makes the absent-service arms reachable, because the
  // plugin object's `static inject` never activates without them.
  const direct = options.direct === true ? new plugin.GitPanelService(ctx, options.config ?? {}) : undefined
  const fiber = direct === undefined ? ctx.plugin(plugin, options.config ?? {}) : undefined
  await fiber
  const service = direct ?? (ctx.get(SERVICE_KEY) as GitPanelService | undefined)
  if (service === undefined) throw new Error('the mount registers the service')
  return { service, dispose: async () => { await fiber?.dispose() } }
}

/**
 * A request as it arrives over the wire, where a JSON client can send a value
 * the endpoint's declared type does not admit.
 * @param raw - the JSON-decoded request value.
 * @returns the same value, typed as the request the endpoint declares.
 */
function wire<T> (raw: unknown): T {
  return raw as T
}

/**
 * Narrow an action response to the member carrying the post-action snapshot.
 * @param result - the action response whose `ok` the case has already asserted.
 * @throws when the action failed or answered with the tag-push member.
 */
function assertSnapshot (result: GitActionResult): asserts result is Extract<GitActionResult, { readonly snapshot: GitSnapshot }> {
  if (!result.ok || result.kind === 'tag-pushed') throw new Error('expected an action result carrying a snapshot')
}

/** A stub `llm` face replaying one chunk script, plus the calls it recorded. */
function stubLlm (chunks: readonly StreamChunk[]): { readonly calls: GenerateOptions[]; readonly face: LlmFace } {
  const calls: GenerateOptions[] = []
  return {
    calls,
    face: {
      stream (options: GenerateOptions): AsyncIterable<StreamChunk> {
        calls.push(options)
        return (async function * generate (): AsyncGenerator<StreamChunk> {
          for (const chunk of chunks) yield chunk
        })()
      },
    },
  }
}

it('snapshot samples the session repository, with and without a full change list', async () => {
  const { service, dispose } = await mount()
  const plain = succeeded(await service.snapshot({ sessionId: SID }))
  expect(plain.value.root).toBe(repo)
  expect(plain.value.branch).toBe('main')

  const full = succeeded(await service.snapshot({ sessionId: SID, fullChanges: true }, new AbortController().signal))
  expect(full.value.root).toBe(repo)
  await dispose()
})

it('snapshot resolves the empty repository selector to the cwd own repository', async () => {
  const { service, dispose } = await mount()
  const result = succeeded(await service.snapshot({ sessionId: SID, repo: '' }))
  expect(result.value.root).toBe(repo)
  await dispose()
})

it('run dispatches a plain action', async () => {
  const { service, dispose } = await mount()
  const plain = succeeded(await service.run({
    sessionId: SID, action: { kind: 'branch-create', name: 'feature/endpoints', start: 'refs/heads/main' },
  }))
  assertSnapshot(plain)
  expect(plain.snapshot.branch).toBe('main')
  await dispose()
})

it('run drives a Git Flow sequence through the flow dispatcher', async () => {
  const { service, dispose } = await mount()
  const result = succeeded(await service.run({
    sessionId: SID,
    action: { kind: 'flow-start', flow: 'feature', branch: 'feature/flow', base: 'main' },
  }))
  assertSnapshot(result)
  expect(result.snapshot.branch).toBe('feature/flow')
  await dispose()
})

it('query answers a bounded read over the mounted service', async () => {
  const { service, dispose } = await mount()
  const result = succeeded(await service.query({ sessionId: SID, query: { kind: 'branches' } }))
  expect(result.value.kind).toBe('branches')
  await dispose()
})

it('repo-list carries the repositories the workspace registry declares for the session project', async () => {
  // The registry is the deployment's own configuration: the project that owns
  // the session directory declares both that directory and one beside it.
  const listed = await mount({ workspaceRegistry: { list: () => [{ roots: [repo, other] }] } })
  const result = succeeded(await listed.service.query({ sessionId: SID, query: { kind: 'repo-list' } }))
  expect(result.value.kind).toBe('repo-list')
  const rows = result.value.kind === 'repo-list' ? result.value.repos : []
  const row = rows.find(entry => entry.root === other)
  expect(row, 'the second repository is a row: ' + JSON.stringify(rows.map(entry => entry.path))).toBeTruthy()
  expect(row?.certifiedBy).toBe('project')
  expect(row?.path, 'the selector leaves the cwd through the parent').toBe(`../${basename(other)}`)
  expect(rows.find(entry => entry.root === repo)?.path, 'the primary root stays the workspace row').toBe('')
  await listed.dispose()
})

it('a session inside a declared root still finds its project', async () => {
  // The registry declares directories, and a session may be working anywhere
  // below one: a package directory, or a checkout the model moved into.
  const below = join(repo, 'packages')
  mkdirSync(below, { recursive: true })
  const listed = await mount({
    sessions: { get: () => ({ header: { cwd: below } }) },
    workspaceRegistry: { list: () => [{ roots: [repo, other] }] },
  })
  const result = succeeded(await listed.service.query({ sessionId: SID, query: { kind: 'repo-list' } }))
  const rows = result.value.kind === 'repo-list' ? result.value.repos : []
  expect(rows.find(entry => entry.root === repo)?.path, 'the enclosing repository is still the workspace row').toBe('')
  expect(rows.find(entry => entry.root === other)?.certifiedBy, 'the project is found by containment').toBe('project')
  await listed.dispose()
  rmSync(below, { recursive: true, force: true })
})

it('a session directory that cannot be canonicalized is still placed by its spelling', async () => {
  // The directory is gone (or unreadable); the session header still says where
  // it was, and the project that spans it is the honest answer.
  const listed = await mount({
    sessions: { get: () => ({ header: { cwd: join(repo, 'ghost') } }) },
    workspaceRegistry: { list: () => [{ roots: [repo, other] }] },
  })
  const result = succeeded(await listed.service.query({ sessionId: SID, query: { kind: 'repo-list' } }))
  const rows = result.value.kind === 'repo-list' ? result.value.repos : []
  expect(rows.find(entry => entry.root === other)?.certifiedBy, 'the project is found without realpath').toBe('project')
  await listed.dispose()
})

it('repo-list is unchanged on a host that composes no workspace registry', async () => {
  const { service, dispose } = await mount()
  const result = succeeded(await service.query({ sessionId: SID, query: { kind: 'repo-list' } }))
  expect(result.value.kind === 'repo-list' ? result.value.repos.map(entry => entry.path) : []).toEqual([''])
  await dispose()
})

it('a registry that knows no project for the directory leaves the list as it was', async () => {
  // A directory outside every project is not a failure: the panel answers with
  // the repository it already had, and says the answer is complete.
  const { service, dispose } = await mount({ workspaceRegistry: { list: () => [] } })
  const result = succeeded(await service.query({ sessionId: SID, query: { kind: 'repo-list' } }))
  expect(result.value.kind === 'repo-list' ? result.value.repos.map(entry => entry.path) : []).toEqual([''])
  expect(result.value.kind === 'repo-list' ? result.value.worktrees : undefined).toBe('ok')
  await dispose()
})

it('a registry that cannot answer still leaves the session list usable', async () => {
  const { service, dispose } = await mount({ workspaceRegistry: { list: () => { throw new Error('registry is not ready') } } })
  const result = succeeded(await service.query({ sessionId: SID, query: { kind: 'repo-list' } }))
  expect(result.value.kind).toBe('repo-list')
  expect(result.value.kind === 'repo-list' ? result.value.worktrees : undefined, 'a repository may exist that this list does not carry').toBe('failed')
  await dispose()
})

it('suggest generates a message through the mounted session route', async () => {
  writeFileSync(join(repo, 'notes.md'), 'baseline\nchanged\n')
  const llm = stubLlm([
    { type: 'text-delta', index: 0, text: 'fix(notes): keep the trailing line' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  const { service, dispose } = await mount({
    llm: llm.face,
    agentDefaultModel: { currentSelection: () => ({ provider: 'p1', model: 'm1' }) },
  })
  const result = succeeded(await service.suggest({ sessionId: SID }))
  expect(result.value.message).toBe('fix(notes): keep the trailing line')
  expect(result.value.provider).toBe('p1')
  expect(llm.calls.length).toBe(1)
  await dispose()
})

it('version reads the local manifest without reaching the network', async () => {
  const { service, dispose } = await mount()
  const info = await service.version({})
  expect(info.current).not.toBe('0.0.0')
  expect(info.checkedRemote).toBe(false)
  await dispose()
})

it('openFile hands one HTML file to the platform opener', async () => {
  openerCalls.length = 0
  const { service, dispose } = await mount()
  const result = succeeded(await service.openFile({ sessionId: SID, path: 'index.html' }))
  expect(result.absolutePath).toBe(join(repo, 'index.html'))
  expect(openerCalls.length).toBe(1)
  expect(openerCalls[0]?.at(-1)).toBe(join(repo, 'index.html'))
  await dispose()
})

it('openFile reports the platform refusal before it looks at the path', async () => {
  // 'aix' is a real Node platform with no desktop opener, so this exercises the
  // endpoint's own platform gate rather than a stubbed opener failure.
  const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('aix')
  try {
    const { service, dispose } = await mount()
    const result = failed(await service.openFile({ sessionId: SID, path: 'index.html' }))
    expect(result.error.code).toBe('git-error')
    await dispose()
  } finally {
    platform.mockRestore()
  }
})

it('openFile reports an opener that never started', async () => {
  const refused: SubprocessLike = {
    spawn (spec: StandInSpawnInput) {
      const argv = spec.argv ?? []
      if (argv[0] !== undefined && OPENER_PROGRAMS.has(argv[0])) throw new Error('no handler installed')
      return gitSubprocess.spawn(spec)
    },
  }
  const { service, dispose } = await mount({ subprocess: refused })
  const result = failed(await service.openFile({ sessionId: SID, path: 'index.html' }))
  expect(result.error.code).toBe('git-error')
  await dispose()
})

it('writeFile saves an allow-listed file and re-reads what landed', async () => {
  writeFileSync(join(repo, 'notes.md'), 'baseline\n')
  const { service, dispose } = await mount()
  const result = succeeded(await service.writeFile({
    sessionId: SID, path: 'notes.md', content: 'rewritten\n', baseSha256: plugin.sha256Hex(fixtureBytes('notes.md')),
  }))
  expect(result.value.content).toBe('rewritten\n')
  expect(result.value.sha256).toBe(plugin.sha256Hex(fixtureBytes('notes.md')))
  await dispose()
})

it('writeFile refuses a save whose base hash no longer matches the disk', async () => {
  const { service, dispose } = await mount()
  const result = failed(await service.writeFile({
    sessionId: SID, path: 'notes.md', content: 'x\n', baseSha256: 'a'.repeat(64),
  }))
  expect(result.error.code).toBe('file-changed')
  await dispose()
})

it('openFile degrades a malformed wire path rather than rejecting the call', async () => {
  const { service, dispose } = await mount()
  // A JSON client can send null where the declared type says string; the
  // containment check throws on it, and the endpoint must answer with a coded
  // failure instead of letting the RPC reject.
  const result = failed(await service.openFile(wire({ sessionId: SID, path: null })))
  expect(result.error.code).toBe('git-error')
  await dispose()
})

it('a mount with no subprocess service answers every endpoint without spawning', async () => {
  writeFileSync(join(repo, 'notes.md'), 'baseline\n')
  const { service, dispose } = await mount({ direct: true, withoutSubprocess: true })
  // Both of these would otherwise reach git; with the service absent the runner
  // rejects, and the endpoints must still answer rather than reject the RPC.
  const snapshot = failed(await service.snapshot({ sessionId: SID }))
  expect(snapshot.error.code).toBe('git-unavailable')
  const written = succeeded(await service.writeFile({
    sessionId: SID, path: 'notes.md', content: 'baseline\n', baseSha256: plugin.sha256Hex(fixtureBytes('notes.md')),
  }))
  expect(written.value.content).toBe('baseline\n')
  // The opener is the one capability the absent service removes outright.
  const opened = failed(await service.openFile({ sessionId: SID, path: 'index.html' }))
  expect(opened.error.code).toBe('git-error')
  await dispose()
})

it('the session cwd falls back to the persisted header when no session is live', async () => {
  const { service, dispose } = await mount({
    persistence: { stat: async () => ({ header: { cwd: repo } }) },
    sessions: { get: () => undefined },
  })
  const result = succeeded(await service.snapshot({ sessionId: SID }))
  expect(result.value.root).toBe(repo)
  await dispose()
})

it('a persisted header with no cwd leaves the session without a working directory', async () => {
  const { service, dispose } = await mount({
    direct: true,
    withoutSubprocess: true,
    persistence: { stat: async () => ({ header: {} }) },
    sessions: { get: () => undefined },
  })
  const result = failed(await service.snapshot({ sessionId: SID }))
  expect(result.error.code).toBe('cwd-unavailable')
  await dispose()
})

it('a failing persistence read leaves the session without a working directory', async () => {
  const { service, dispose } = await mount({
    direct: true,
    withoutSubprocess: true,
    persistence: { stat: async () => { throw new Error('session store is gone') } },
    sessions: { get: () => undefined },
  })
  const result = failed(await service.snapshot({ sessionId: SID }))
  expect(result.error.code).toBe('cwd-unavailable')
  await dispose()
})

it('a host with no sessionPersistence service has only the live session cwd', async () => {
  const { service, dispose } = await mount({
    direct: true, withoutSubprocess: true, withoutPersistence: true, sessions: { get: () => undefined },
  })
  const result = failed(await service.snapshot({ sessionId: SID }))
  expect(result.error.code).toBe('cwd-unavailable')
  await dispose()
})
