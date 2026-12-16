
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it, vi } from 'vitest'

// Fixture repositories are built by real git subprocesses, so one case can take
// far longer than the 5 s default. The upstream runner set no limit at all.
vi.setConfig({ testTimeout: 60_000 })
import './tmp-ceiling.ts'
import { DEFAULT_CONFIG, snapshotForSession } from '../src/host/core.ts'
import { createFsDeps } from '../src/host/fs-deps.ts'
import { resolveWorktreePathAliases } from '../src/host/worktree-path-aliases.ts'
import { succeeded } from './result-helpers.ts'
import type { SnapshotDeps } from '../src/host/core.ts'
import type { GitChange, GitChangeStatus } from '../src/types.ts'

/** One git spelling and the native spelling it resolves to. */
interface AliasPair {
  readonly gitPath: string
  readonly worktreePath: string
}

/** The filesystem face the resolver reads, plus the paths the stand-in was
 * asked about. */
interface FakeFs {
  readonly paths: string[]
  realpath (path: string): Promise<string>
  lstat (path: string): Promise<{ isDirectory(): boolean; isSymbolicLink(): boolean }>
}

const root = resolve('/repo')
const abs = (path: string): string => join(root, path)
const change = (path: string, status: GitChangeStatus = 'modified', extra: Partial<GitChange> = {}): GitChange =>
  ({ path, status, staged: false, isDirectory: false, ...extra })
const pair = (gitPath: string, worktreePath: string): AliasPair => ({ gitPath, worktreePath })
const missing = (): Error => Object.assign(new Error('no path'), { code: 'ENOENT' })
const directory = { isSymbolicLink: (): boolean => false, isDirectory: (): boolean => true }

/** The child's output and exit status `execFileSync` attaches to the error it
 * throws on a non-zero exit. */
function execOutput (error: unknown): { stdout: string; stderr: string; status: number | null } {
  const failure = error instanceof Error ? error : new Error(String(error))
  return {
    stdout: 'stdout' in failure && typeof failure.stdout === 'string' ? failure.stdout : '',
    stderr: 'stderr' in failure && typeof failure.stderr === 'string' ? failure.stderr : '',
    status: 'status' in failure && typeof failure.status === 'number' ? failure.status : null,
  }
}

function filesystem (spellings: Record<string, string>): FakeFs {
  const lookup = new Map(Object.entries(spellings).map(([requested, disk]) => [abs(requested), abs(disk)]))
  const paths: string[] = []
  return {
    paths,
    realpath: async (path: string): Promise<string> => {
      paths.push(path)
      const resolved = lookup.get(path)
      if (resolved === undefined) throw missing()
      return resolved
    },
    lstat: async (): Promise<{ isDirectory(): boolean; isSymbolicLink(): boolean }> => directory,
  }
}

it('native proof maps NFC/case changes and the ancestors of missing and renamed files', async () => {
  const fs = filesystem({
    'Src/Café/To.ts': 'src/Café/TO.ts',
    'Src/Café': 'src/Café',
    'Old': 'OLD',
    'Nested': 'nested',
  })
  const aliases = await resolveWorktreePathAliases({ fs }, root, [
    change('Src/Café/To.ts', 'renamed', { oldPath: 'Old/removed.ts' }),
    change('Src/Café/Gone.ts', 'deleted'),
    change('Src/Café/missing.ts', 'conflicted'),
    change('Nested', 'untracked', { isDirectory: true }),
    change('Hidden/ignored-copy-source.ts', 'added', { oldPath: 'Other/not-removed.ts' }),
  ])
  expect(aliases).toEqual([pair('Src', 'src'), pair('Src/Café', 'src/Café'), pair('Src/Café/To.ts', 'src/Café/TO.ts'), pair('Old', 'OLD'), pair('Nested', 'nested')])
  expect(!fs.paths.includes(abs('Old/removed.ts')) && !fs.paths.includes(abs('Src/Café/Gone.ts'))).toBeTruthy()
  expect(!fs.paths.includes(abs('Other'))).toBeTruthy()
})

it('coexisting case and Unicode spellings keep native exact identity, including hard links', async () => {
  const fs = filesystem({ 'Case.ts': 'Case.ts', 'CASE.ts': 'CASE.ts', 'Café.ts': 'Café.ts', 'Café.ts': 'Café.ts' })
  fs.lstat = async () => expect.fail('exact paths must not pay for lstat or inode checks')
  expect(await resolveWorktreePathAliases({ fs }, root, [
    change('Case.ts'), change('CASE.ts'), change('Café.ts'), change('Café.ts'),
    change('case.ts'), change('CAFÉ.ts'),
  ])).toEqual([])
})

it('outside paths, incompatible names, symlink hops and changed proof are never aliases', async () => {
  const fs = filesystem({ 'Foo/link/file': 'foo/link/file', 'DanglingLink': 'danglinglink', 'Short': 'Long', 'Racy': 'racy', 'Away': '../elsewhere/AWAY' })
  const realpath = fs.realpath
  let racy = 0
  const lstatPaths: string[] = []
  fs.realpath = async (path: string) => path === abs('Racy') && racy++ === 1 ? abs('RACY') : realpath(path)
  fs.lstat = async (path: string) => {
    lstatPaths.push(path)
    return path === abs('Foo/link') || path === abs('DanglingLink')
      ? { ...directory, isSymbolicLink: () => true } : directory
  }
  expect(await resolveWorktreePathAliases({ fs }, root, [
    change('Foo/link/file'), change('DanglingLink'), change('Short'), change('Racy'), change('Away'),
    change('../escape'), change('inside/../back'), change('some//empty'), change('some\\file'), change('.gIt/config'), change('N\0UL'),
  ])).toEqual([])
  expect(lstatPaths.includes(abs('Foo/link')), 'the hop with unchanged spelling can be a link').toBeTruthy()
  expect(!lstatPaths.includes(abs('Away')), 'an outside realpath is rejected before any stats').toBeTruthy()
  expect(!lstatPaths.includes(abs('Short')), 'a native result with unrelated spelling is not a decoration alias').toBeTruthy()
  expect(fs.paths.length, 'unsafe Git paths never reach the filesystem').toBe(5)
})

it('a directory prefix replaced by a file cannot lend it a stale directory alias', async () => {
  const fs = filesystem({ Old: 'OLD' })
  fs.lstat = async () => ({ ...directory, isDirectory: () => false })
  expect(await resolveWorktreePathAliases({ fs }, root, [change('Old/removed.ts', 'deleted')])).toEqual([])
})

it('clean, cancelled, duplicated and large snapshots have bounded metadata fan-out', async () => {
  let calls = 0, running = 0, maxRunning = 0
  const fs = {
    lstat: async () => expect.fail('exact paths need only the native spelling check'),
    realpath: async (path: string): Promise<string> => {
      calls += 1
      maxRunning = Math.max(maxRunning, ++running)
      await Promise.resolve()
      running -= 1
      return path
    },
  }
  expect(await resolveWorktreePathAliases({ fs }, root, [])).toEqual([])
  expect(await resolveWorktreePathAliases({ fs, signal: AbortSignal.abort() }, root, [change('a')])).toEqual([])
  expect(calls).toBe(0)
  await resolveWorktreePathAliases({ fs }, root, [change('a'), change('a', 'added'), change('a', 'modified')])
  expect(calls).toBe(1)

  calls = 0
  const many = Array.from({ length: 1000 }, (_, i) => change(`test${i}.ts`))
  expect(await resolveWorktreePathAliases({ fs }, root, many)).toEqual([])
  expect(calls).toBe(96)
  expect(maxRunning).toBe(8)

  calls = 0
  const deep = Array.from({ length: 100 }, () => 'Mixed').join('/')
  const incomplete = {
    realpath: async () => { calls += 1; return abs(deep.toLowerCase()) },
    lstat: async () => { calls += 1; return directory },
  }
  expect(await resolveWorktreePathAliases({ fs: incomplete }, root, [change(deep)])).toEqual([])
  expect(calls, 'lstat consumes the same allowance; never publish a partly verified chain').toBe(96)

  const controller = new AbortController()
  calls = 0
  const cancel = { ...fs, realpath: async (path: string): Promise<string> => { controller.abort(); return fs.realpath(path) } }
  expect(await resolveWorktreePathAliases({ fs: cancel, signal: controller.signal }, root, many)).toEqual([])
  expect(calls, 'abort does not schedule the rest of the batch').toBe(1)
})

it('real host snapshot follows Git’s spelling without changing Git paths or commands', async () => {
  const repo = realpathSync.native(mkdtempSync(join(tmpdir(), 'gp-path-aliases-')))
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8' })
  try {
    git('init', '-q')
    git('config', 'user.name', 'Tester')
    git('config', 'user.email', 'test@example.invalid')
    git('config', 'core.autocrlf', 'false')
    writeFileSync(join(repo, 'Case.txt'), 'initial\n')
    git('add', 'Case.txt')
    git('commit', '-qm', 'initial')
    // A two-step filesystem rename also works when source and target refer to
    // one directory entry. Do not use `git mv`: we need the index's old case.
    renameSync(join(repo, 'Case.txt'), join(repo, 'middle.txt'))
    renameSync(join(repo, 'middle.txt'), join(repo, 'CASE.txt'))
    writeFileSync(join(repo, 'CASE.txt'), 'changed content\n')
    writeFileSync(join(repo, 'Café.txt'), 'unicode\n')
    const commands: string[] = []
    const deps: SnapshotDeps = {
      fs: createFsDeps(),
      sessions: { liveCwd: () => repo, persistedMeta: async () => undefined },
      run: { run: async (argv, options) => {
        commands.push(argv[1]!)
        try {
          const stdout = execFileSync(argv[0]!, argv.slice(1), { cwd: options.cwd, encoding: 'utf8', env: { ...process.env, ...options.env }, stdio: ['ignore', 'pipe', 'pipe'] })
          return { stdout, stderr: '', exitCode: 0, stdoutLossy: false, timedOut: false, cancelled: false }
        } catch (error) {
          const { stdout, stderr, status } = execOutput(error)
          return { stdout, stderr, exitCode: status, stdoutLossy: false, timedOut: false, cancelled: false }
        }
      } },
    }
    const sample = succeeded(await snapshotForSession(deps, DEFAULT_CONFIG, 'session'))
    expect(sample.ok).toBe(true)
    const disk = readdirSync(repo)
    const porcelain = git('status', '--porcelain=v1', '-z', '--untracked-files=all')
    const expected: AliasPair[] = []
    if (porcelain.includes(' M Case.txt\0') && disk.includes('CASE.txt')) {
      expected.push(pair('Case.txt', 'CASE.txt'))
      expect(sample.value.changes.some(item => item.path === 'Case.txt' && item.status === 'modified')).toBeTruthy()
    }
    if (porcelain.includes('?? Café.txt\0') && disk.includes('Café.txt')) {
      expected.unshift(pair('Café.txt', 'Café.txt'))
      expect(sample.value.changes.some(item => item.path === 'Café.txt')).toBeTruthy()
    }
    expect(sample.value.worktreePathAliases).toEqual(expected.length === 0 ? undefined : expected)
    expect(commands.filter(command => command === 'status').length).toBe(1)
    expect(commands.every(command => ['rev-parse', 'symbolic-ref', 'status', 'rev-list', 'log', 'diff', 'remote'].includes(command))).toBeTruthy()
    if (expected.length > 0) {
      const sameGitPaths = succeeded(await snapshotForSession({
        ...deps, fs: { ...deps.fs, realpath: async (path: string): Promise<string> => path },
      }, DEFAULT_CONFIG, 'session'))
      expect(sameGitPaths.ok).toBe(true)
      expect(sameGitPaths.value.changes).toEqual(sample.value.changes)
      expect(sameGitPaths.value.worktreePathAliases).toBe(undefined)
      expect(sameGitPaths.value.stateFingerprint, 'the controller must see an alias-only spelling change').not.toBe(sample.value.stateFingerprint)
    }
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})
