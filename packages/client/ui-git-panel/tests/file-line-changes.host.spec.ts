import './tmp-ceiling.ts'
import { expect, it, onTestFinished, vi, type TestContext } from 'vitest'

// Fixture repositories are built by real git subprocesses, so one case can take
// far longer than the 5 s default. The upstream runner set no limit at all.
vi.setConfig({ testTimeout: 60_000 })

import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_CONFIG, runQuery } from '../src/host/index.ts'
import { createFsDeps } from '../src/host/fs-deps.ts'
import type { SnapshotDeps } from '../src/host/core.ts'
import type { GitRunner, GitRunResult } from '../src/host/git.ts'
import { failed, succeeded } from './result-helpers.ts'
import { FILE_LINE_CHANGES_MAX_BYTES, FILE_LINE_CHANGES_MAX_LINES } from '../src/types.ts'
import type { GitErrorCode, GitQueryResponse, GitQueryResult } from '../src/types.ts'
import { isWorktreePathAlias } from '../src/host/worktree-path-aliases.ts'
import { gitRunner } from './git-fixture.host.ts'
import { linkOrSkip } from './fs-helpers.ts'

/** The `file-content` request fields these suites vary. */
interface FileContentOptions {
  readonly includeLineChanges?: true
  readonly expectedRoot?: string
}

/** The `file-content` member of a query result. */
type FileContentResult = Extract<GitQueryResult, { kind: 'file-content' }>

/** One spawned command the fixture's runner stood in for. */
interface RecordedCall {
  readonly argv: readonly string[]
  readonly opts: Parameters<GitRunner['run']>[1]
}

function fixture (_t: TestContext, init = true) {
  const tmp = mkdtempSync(join(tmpdir(), 'gp-file-gutter-'))
  onTestFinished(() => rmSync(tmp, { recursive: true, force: true }))
  const root = realpathSync.native(tmp)
  const git = (...argv: string[]): string => execFileSync('git', argv, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const write = (path: string, bytes: string | Uint8Array): void => { writeFileSync(join(root, path), bytes) }
  const calls: RecordedCall[] = []
  const runner = gitRunner()
  const deps: SnapshotDeps = { run: { run: (argv, opts) => { calls.push({ argv, opts }); return runner.run(argv, opts) } },
    fs: createFsDeps(), sessions: { liveCwd: () => root, persistedMeta: async () => undefined } }
  if (init) {
    git('init', '-q', '-b', 'main')
    git('config', 'user.name', 'Test')
    git('config', 'user.email', 'git-gutter@example.invalid')
    git('config', 'core.autocrlf', 'false')
    git('config', 'commit.gpgsign', 'false')
  }
  const query = (path: string, options: FileContentOptions = { includeLineChanges: true }): Promise<GitQueryResponse> =>
    runQuery(deps, DEFAULT_CONFIG, { sessionId: 'file-gutter', query: { kind: 'file-content', path, ...options } })
  const read = async (...args: Parameters<typeof query>): Promise<FileContentResult> => {
    const result = await query(...args)
    expect(result.ok, JSON.stringify(result)).toBe(true)
    const value = succeeded(result).value
    if (value.kind !== 'file-content') throw new Error(`expected a file-content result, got ${value.kind}`)
    return value
  }
  const commit = (): string => { git('add', '--all'); git('commit', '-qm', 'baseline'); return git('rev-parse', 'HEAD') }
  return { root, git, write, commit, read, query, calls, deps }
}

it('file-content opts in and compares one returned buffer against HEAD, not the index', async (t) => {
  const f = fixture(t)
  const path = '[notes].txt'
  f.write(path, 'a\nb\nc\nd\ne\n')
  const head = f.commit()
  f.write(path, 'a\nstaged\nc\nd\ne\n')
  f.git('add', '--', path)
  f.write(path, 'a\nb\nunstaged\nd\ne\n')
  const plain = await f.read(path, {})
  expect(plain.lineChanges).toBe(undefined)
  expect(plain.lineChangesUnavailable).toBe(undefined)
  expect(f.calls.every(({ argv }) => !argv.includes('ls-tree'))).toBeTruthy()
  const inReply = 'a\nb\nunstaged\nd\ne\n'
  let reads = 0
  const realRead = f.deps.fs.readFile
  f.deps.fs.readFile = async (file) => {
    const bytes = await realRead(file)
    if (file === join(f.root, path)) {
      reads++
      f.write(path, 'after the read\n')
    }
    return bytes
  }
  const value = await f.read(path)
  expect(value.content).toBe(inReply)
  expect(reads).toBe(1)
  expect(value.lineChangesHead).toBe(head)
  expect(value.lineChangesUnavailable).toBe(undefined)
  expect(value.lineChanges).toEqual([{ kind: 'modified', start: 3, count: 1 }])
  const blob = f.calls.find(({ argv }) => argv.includes('cat-file'))
  if (blob === undefined) throw new Error('expected a cat-file call')
  expect(blob.opts.cwd).toBe(f.root)
  const env = blob.opts.env
  if (env === undefined) throw new Error('expected the baseline read to carry its own git env')
  expect(env.GIT_NO_LAZY_FETCH).toBe('1')
  expect(blob.opts.spill).toBe(false)
  expect(blob.opts.collectMaxBytes).toBe(Buffer.byteLength('a\nb\nc\nd\ne\n') + 1)
})

it('a precomposed Git record can mark the verified native spelling', async (t) => {
  const f = fixture(t)
  f.git('config', 'core.precomposeunicode', 'true')
  const gitPath = 'Café.md'
  const path = gitPath.normalize('NFD')
  f.write(path, 'before\n')
  const head = f.commit()
  if (f.git('ls-files', '-z', '--', path) !== `${gitPath}\0`) {
    t.skip('Git/filesystem do not precompose this path'); return
  }
  f.write(path, 'after\n')
  const value = await f.read(path)
  expect(value.content).toBe('after\n')
  expect(value.lineChangesHead).toBe(head)
  expect(value.lineChanges).toEqual([{ kind: 'modified', start: 1, count: 1 }])
  f.git('rm', '--cached', '--', gitPath)
  f.write('.gitignore', `${gitPath}\n`)
  const ignored = await f.read(path)
  expect(ignored.content).toBe('after\n')
  expect(ignored.lineChanges).toBe(undefined)
  f.write('.gitignore', '')
  const nativeRealpath = f.deps.fs.realpath
  let aliasLookup = false
  f.deps.fs.realpath = (target) => {
    if (target !== join(f.root, gitPath)) return nativeRealpath(target)
    aliasLookup = true
    return new Promise<string>(() => {})
  }
  let guard: ReturnType<typeof setTimeout> | undefined
  try {
    const timed = await Promise.race([f.read(path), new Promise<never>((_, reject) => {
      guard = setTimeout(() => reject(new Error('alias lookup held the preview past its deadline')), 5000)
    })])
    expect(aliasLookup).toBe(true)
    expect(timed.content).toBe('after\n')
    expect(timed.lineChangesUnavailable).toBe(true)
  } finally { clearTimeout(guard) }
})

it('spelling proof rejects distinct entries and folding-equivalent links', async (t) => {
  const f = fixture(t)
  const gitPath = 'Café.md'
  const path = gitPath.normalize('NFD')
  const actual = join(f.root, path)
  const distinct = { fs: {
    realpath: async (input: string): Promise<string> => input,
    lstat: async (): Promise<{ isSymbolicLink(): boolean; isDirectory(): boolean }> =>
      ({ isSymbolicLink: () => false, isDirectory: () => false }),
  } }
  expect(await isWorktreePathAlias(distinct, f.root, gitPath, path)).toBe(false)
  const alias = { fs: { ...distinct.fs, realpath: async () => actual } }
  expect(await isWorktreePathAlias(alias, f.root, gitPath, path)).toBe(true)
  const link = { fs: { ...alias.fs, lstat: async () => ({ isSymbolicLink: () => true, isDirectory: () => false }) } }
  expect(await isWorktreePathAlias(link, f.root, gitPath, path)).toBe(false)
})

it('source ranges include start, middle, and end deletion anchors without phantom final rows', async (t) => {
  const f = fixture(t)
  f.write('notes.txt', 'top\na\nmid\nb\nend\n')
  f.commit()
  f.write('notes.txt', 'a\nb\n')
  expect((await f.read('notes.txt')).lineChanges).toEqual([
    { kind: 'deleted', after: 0, count: 1 },
    { kind: 'deleted', after: 1, count: 1 },
    { kind: 'deleted', after: 2, count: 1 },
  ])
  f.write('notes.txt', '')
  expect((await f.read('notes.txt')).lineChanges).toEqual([{ kind: 'deleted', after: 0, count: 5 }])
  f.write('notes.txt', 'top\na\nmid\nb\nend')
  expect((await f.read('notes.txt')).lineChanges).toEqual([{ kind: 'modified', start: 5, count: 1 }])
  f.write('notes.txt', 'top\r\na\r\nmid\r\nb\r\nend\r\n')
  expect((await f.read('notes.txt')).lineChanges).toEqual([])
})

it('a commit during the read does not change the sampled baseline or its token', async (t) => {
  const f = fixture(t)
  f.write('notes.txt', 'base\n')
  const head = f.commit()
  f.write('notes.txt', 'next\n')
  const next = f.commit()
  expect(next).not.toBe(head)
  f.git('update-ref', 'refs/heads/main', head, next)
  const run = f.deps.run.run
  f.deps.run.run = (argv, opts) => {
    // Move the fixture's ref after HEAD was sampled without starting multiple
    // Git commands inside the optional comparison's short real-time budget.
    if (argv.includes('ls-tree')) f.write('.git/refs/heads/main', `${next}\n`)
    return run(argv, opts)
  }
  const value = await f.read('notes.txt')
  expect(f.git('rev-parse', 'HEAD')).toBe(next)
  expect(value.content).toBe('next\n')
  expect(value.lineChangesHead).toBe(head)
  expect(value.lineChanges).toEqual([{ kind: 'modified', start: 1, count: 1 }])
})

it('an unresponsive optional Git read times out and still returns the exact content', async (t) => {
  const f = fixture(t)
  f.write('notes.txt', 'base\n')
  f.commit()
  f.write('notes.txt', 'current\n')
  const run = f.deps.run.run
  let reachedRead = false
  let aborted = false
  f.deps.run.run = (argv, opts) => {
    if (!argv.includes('cat-file')) return run(argv, opts)
    reachedRead = true
    const signal = opts.signal
    if (signal === undefined) throw new Error('the optional comparison passes a signal')
    return new Promise<GitRunResult>((_, reject) => {
      // Keep the fixture alive until the unref'ed optional budget fires.
      const guard = setTimeout(() => reject(new Error('comparison did not abort')), 4000)
      signal.addEventListener('abort', () => {
        aborted = true
        clearTimeout(guard)
        reject(signal.reason)
      }, { once: true })
    })
  }
  const value = await f.read('notes.txt')
  expect(reachedRead).toBeTruthy()
  expect(aborted).toBeTruthy()
  expect(value.content).toBe('current\n')
  expect(value.lineChanges).toBe(undefined)
  expect(value.lineChangesHead).toBe(undefined)
})

it('only staged additions get an empty baseline, also on a verified unborn HEAD', async (t) => {
  const f = fixture(t)
  f.write('new.txt', 'first\n')
  expect((await f.read('new.txt')).lineChanges).toBe(undefined)
  f.git('add', '-N', '--', 'new.txt')
  expect((await f.read('new.txt')).lineChanges).toBe(undefined)
  f.git('add', '--', 'new.txt')
  f.write('new.txt', 'first\nsecond\n')
  const unborn = await f.read('new.txt')
  expect(unborn.lineChanges).toEqual([{ kind: 'added', start: 1, count: 2 }])
  expect(unborn.lineChangesHead).toBe(null)
  const head = f.commit()
  f.write('staged.txt', 'staged\n')
  f.git('add', '--', 'staged.txt')
  f.write('ignored.txt', 'private\n')
  f.write('.gitignore', 'ignored.txt\n')
  const staged = await f.read('staged.txt')
  expect(staged.lineChanges).toEqual([{ kind: 'added', start: 1, count: 1 }])
  expect(staged.lineChangesHead).toBe(head)
  expect((await f.read('ignored.txt')).lineChanges).toBe(undefined)

  f.git('rm', '--cached', '--', 'new.txt')
  f.write('new.txt', 'written again\n')
  expect((await f.read('new.txt')).lineChanges).toEqual([{ kind: 'modified', start: 1, count: 1 }])
  f.write('.gitignore', 'ignored.txt\nnew.txt\n')
  expect((await f.read('new.txt')).lineChanges).toBe(undefined)
})

it('missing blob, broken HEAD, and unmerged index leave the text reply intact', async (t) => {
  const f = fixture(t)
  const path = 'conflict.txt'
  f.write(path, 'base\n')
  f.commit()
  const oid = f.git('rev-parse', `HEAD:${path}`)
  f.git('update-index', '--force-remove', '--', path)
  execFileSync('git', ['update-index', '--index-info'], { cwd: f.root, input: `100644 ${oid} 1\t${path}\n100644 ${oid} 2\t${path}\n` })
  f.write(path, 'resolved-looking text\n')
  expect((await f.read(path)).lineChanges).toBe(undefined)
  f.git('add', '--', path)
  rmSync(join(f.root, '.git', 'objects', oid.slice(0, 2), oid.slice(2)))
  const missing = await f.read(path)
  expect(missing.content).toBe('resolved-looking text\n')
  expect(missing.lineChanges).toBe(undefined)
  const missingCommit = 'a'.repeat(oid.length)
  f.write('.git/refs/heads/main', `${missingCommit}\n`)
  f.write('new.txt', 'new\n')
  f.git('add', '--', 'new.txt')
  expect((await f.read('new.txt')).lineChanges).toBe(undefined)
  f.write('.git/refs/heads/main', 'not an object name\n')
  expect((await f.read('new.txt')).lineChanges).toBe(undefined)
})

it('authorized roots and realpaths are still required; a plain directory never asks Git for marks', async (t) => {
  const repo = fixture(t)
  const plain = fixture(t, false)
  plain.write('outside.txt', 'outside\n')
  repo.write('inside.txt', 'inside\n')
  repo.commit()
  expect((await plain.read('outside.txt')).lineChanges).toBe(undefined)
  expect(plain.calls.every(({ argv }) => !argv.includes('ls-files'))).toBeTruthy()
  const deniedPaths: Array<[string, FileContentOptions, GitErrorCode]> = [
    ['inside.txt', { includeLineChanges: true, expectedRoot: plain.root }, 'invalid-repo'],
    ['../outside.txt', { includeLineChanges: true }, 'invalid-path'],
    ['.git/config', { includeLineChanges: true }, 'invalid-path'],
  ]
  for (const [path, options, error] of deniedPaths) {
    const result = failed(await repo.query(path, options))
    expect(result.ok).toBe(false)
    expect(result.error.code).toBe(error)
  }
})

it('ambient repository, index and object overrides cannot redirect the optional baseline', async (t) => {
  const repo = fixture(t)
  const other = fixture(t)
  repo.write('notes.txt', 'right\n')
  const head = repo.commit()
  other.write('notes.txt', 'wrong\n')
  other.commit()
  const env = {
    GIT_DIR: join(other.root, '.git'), GIT_WORK_TREE: repo.root,
    GIT_COMMON_DIR: join(other.root, '.git'), GIT_INDEX_FILE: join(other.root, '.git', 'index'),
    GIT_OBJECT_DIRECTORY: join(other.root, '.git', 'objects'),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: join(other.root, '.git', 'objects'),
    GIT_ATTR_SOURCE: 'does-not-exist',
  }
  for (const [name, value] of Object.entries(env)) {
    const previous = process.env[name]
    onTestFinished(() => { if (previous === undefined) Reflect.deleteProperty(process.env, name); else process.env[name] = previous })
    process.env[name] = value
  }
  const value = await repo.read('notes.txt')
  expect(value.lineChanges).toEqual([])
  expect(value.lineChangesHead).toBe(head)
})

it('both direct and ancestor symlinks are ineligible, and a link outside remains forbidden', async (t) => {
  const repo = fixture(t)
  const outside = fixture(t, false)
  mkdirSync(join(repo.root, 'dir'))
  repo.write('dir/inside.txt', 'inside\n')
  outside.write('file.txt', 'outside\n')
  if (!linkOrSkip(t, join(repo.root, 'dir', 'inside.txt'), join(repo.root, 'alias.txt'), 'file')) return
  if (!linkOrSkip(t, join(repo.root, 'dir'), join(repo.root, 'via-dir'), 'dir')) return
  if (!linkOrSkip(t, join(outside.root, 'file.txt'), join(repo.root, 'out.txt'), 'file')) return
  repo.commit()
  for (const path of ['alias.txt', 'via-dir/inside.txt']) {
    const value = await repo.read(path)
    expect(value.content).toBe('inside\n')
    expect(value.lineChanges).toBe(undefined)
  }
  const denied = failed(await repo.query('out.txt'))
  expect(denied.ok).toBe(false)
  expect(denied.error.code).toBe('invalid-path')
})

it('a staged attribute removal does not make the transformed HEAD blob comparable', async (t) => {
  const f = fixture(t)
  const help = spawnSync('git', ['check-attr', '-h'], { cwd: f.root, encoding: 'utf8' })
  if (!`${help.stdout}${help.stderr}`.includes('--source')) return t.skip('Git does not support historical attributes')
  f.write('.gitattributes', 'filtered.txt filter=fake\n')
  f.write('filtered.txt', 'pointer\n')
  const head = f.commit()
  f.write('.gitattributes', '')
  f.git('add', '--', '.gitattributes')
  f.write('filtered.txt', 'smudged\n')
  expect(f.git('check-attr', `--source=${head}`, 'filter', '--', 'filtered.txt')).toMatch(/: filter: fake$/)
  expect(f.git('check-attr', 'filter', '--', 'filtered.txt')).toMatch(/: filter: unspecified$/)
  const value = await f.read('filtered.txt')
  expect(value.content).toBe('smudged\n')
  expect(value.lineChanges).toBe(undefined)
})

it('older Git falls back to current attributes only for an explicit unknown --source option', async (t) => {
  const f = fixture(t)
  f.write('notes.txt', 'base\n')
  const head = f.commit()
  f.write('notes.txt', 'current\n')
  const run = f.deps.run.run
  let stderr = `error: unknown option \`source=${head}'\nusage: git check-attr …`
  f.deps.run.run = (argv, opts) => argv.includes(`--source=${head}`)
    ? Promise.resolve({ exitCode: 129, stdout: '', stderr, timedOut: false, cancelled: false, stdoutLossy: false })
    : run(argv, opts)
  expect((await f.read('notes.txt')).lineChanges).toEqual([{ kind: 'modified', start: 1, count: 1 }])
  stderr = 'some other usage error'
  expect((await f.read('notes.txt')).lineChanges).toBe(undefined)
})

it('binary, transformed, oversized and too-complex inputs omit the gutter without dropping the preview', async (t) => {
  const f = fixture(t)
  const many = FILE_LINE_CHANGES_MAX_LINES + 1
  const long = FILE_LINE_CHANGES_MAX_BYTES + 1
  f.write('binary.txt', Buffer.from([0, 1, 2]))
  f.write('bad-utf8.txt', Buffer.from([0xed, 0xa0, 0x80]))
  f.write('late-nul.txt', Buffer.concat([Buffer.alloc(8193, 0x61), Buffer.from([0])]))
  f.write('long-baseline.txt', 'b'.repeat(long))
  f.write('long-preview.txt', 'b')
  f.write('many-lines.txt', 'b')
  f.write('dense.txt', 'b\n'.repeat(1100))
  for (const path of ['filtered.txt', 'encoded.txt', 'ident.txt', 'attr-binary.txt', 'custom-diff.txt', 'no-text.txt']) f.write(path, 'b\n')
  f.commit()
  f.write('.gitattributes', 'filtered.txt filter=unspecified\nencoded.txt working-tree-encoding=UTF-16\nident.txt ident\nattr-binary.txt -diff\ncustom-diff.txt diff=unspecified\nno-text.txt -text\n')
  f.write('long-baseline.txt', 'a')
  f.write('long-preview.txt', 'a'.repeat(long))
  f.write('many-lines.txt', 'a\n'.repeat(many))
  f.write('dense.txt', 'a\n'.repeat(1100))
  for (const path of ['filtered.txt', 'encoded.txt', 'ident.txt', 'attr-binary.txt', 'custom-diff.txt', 'no-text.txt', 'binary.txt', 'bad-utf8.txt', 'late-nul.txt',
    'long-baseline.txt', 'long-preview.txt', 'many-lines.txt', 'dense.txt']) {
    f.calls.length = 0
    const value = await f.read(path)
    expect(value.lineChanges, path).toBe(undefined)
    expect(value.lineChangesHead, path).toBe(undefined)
    if (path === 'long-preview.txt' || path === 'many-lines.txt' || path === 'bad-utf8.txt' || path === 'late-nul.txt') {
      expect(value.content, path).toBe(readFileSync(join(f.root, path), 'utf8'))
      expect(f.calls.every(({ argv }) => !argv.includes('ls-files')), path).toBeTruthy()
    }
    if (path === 'long-baseline.txt') expect(f.calls.every(({ argv }) => !argv.includes('cat-file'))).toBeTruthy()
  }
})
