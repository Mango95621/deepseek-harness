/**
 * `src/host/queries.ts` at its edges: the refusal, cancellation, timeout,
 * lossy-read, absent-side, malformed-metadata and spawn-failure arms of each
 * read-only endpoint, plus the helpers those arms run through.
 *
 * Git is scripted by argv (`queries-harness`'s `Script`) over real temp
 * directories, so an arm that needs git to misbehave, to be killed, or to drop
 * the head of its output is reachable without a repository built to fail. The
 * real-git suites hold the same endpoints' happy paths.
 */
import './tmp-ceiling.ts'
import { afterAll, expect, it, vi } from 'vitest'

// Cases build directories and files on disk, so one can take longer than the
// 5 s default under a loaded host.
vi.setConfig({ testTimeout: 60_000 })

import { join, sep } from 'node:path'
import { readdir, realpath } from 'node:fs/promises'
import {
  type Answer,
  SID, Script, ask, callsMatching, cancelledResult, cleanTempDirs, configWith, errorResult, fsWith,
  invoked, lossyResult, mkdirIn, okResult, tempDir, timedOutResult, writeFileIn,
} from './queries-harness.host.ts'
import { DEFAULT_CONFIG, runQuery } from '../src/host/index.ts'
import { createFsDeps } from '../src/host/fs-deps.ts'
import { sha256Hex } from '../src/host/edit-info.ts'
import { countLines, editFieldsFor, hasGitSegment, isInsideRoot, resolveInsideRoot } from '../src/host/queries.ts'
import { DIFF_COUNT_READ_MAX, FILE_COPY_MAX_BYTES } from '../src/types.ts'
import { failed, succeeded } from './result-helpers.ts'
import { linkOrSkip } from './fs-helpers.ts'
import type { GitQuery, GitQueryResponse, GitQueryResult } from '../src/types.ts'
import type { GitPanelConfig, SnapshotDeps } from '../src/host/core.ts'

/** The listing cap the endpoint applies, mirrored so a fixture can reach it. */
const DIR_ENTRY_CAP = 2000

/** The real directory read, for a case that scripts only some of the reads. */
async function realReaddir (path: string): Promise<ReadonlyArray<{ name: string; isDirectory: boolean }>> {
  return (await readdir(path, { withFileTypes: true })).map(entry => ({ name: entry.name, isDirectory: entry.isDirectory() }))
}

/** Host deps whose filesystem face is the one a case inspects; git is never reached. */
function fsDeps (fs: SnapshotDeps['fs']): SnapshotDeps {
  return {
    run: { run: async () => { throw new Error('this case never runs git') } },
    fs,
    sessions: { liveCwd: () => '', persistedMeta: async () => undefined },
  }
}

const H1 = 'a'.repeat(40)

/** The reaction type `Script.when` takes. */
type Reaction = Parameters<Script['when']>[1]

afterAll(() => { cleanTempDirs() })

/**
 * A query body as a client this build does not know could send it: the declared
 * union is what the host models, not what a request carries.
 * @param body - the request body, declared `unknown` so a field can carry a JSON type the union does not admit.
 * @returns the same body, typed as the query the endpoint accepts.
 */
function wireQuery (body: unknown): GitQuery {
  return body as GitQuery
}

/** A scripted host whose work-tree top is a fresh real temp directory, so workspace resolution succeeds. */
function rooted (prefix = 'gp-query-edges-'): Script {
  return new Script(tempDir(prefix))
}

/** One `git log --format` record in the panel's field order. */
function graphLine (hash: string, subject: string, parents = ''): string {
  return `${hash}\x1f${hash.slice(0, 7)}\x1f${parents}\x1fTester\x1f2020-01-01T00:00:00+00:00\x1f\x1f${subject}\x1e`
}

/** A rooted host answering the page walk and its count walk. */
function pageScript (log: Reaction, count: Reaction = okResult('1\n')): Script {
  return rooted().when(invoked('log'), log).when(invoked('rev-list', '--count'), count)
}

/** A filtered page adds one bounded ancestry walk. */
function filteredPageScript (log: Reaction): Script {
  return pageScript(log).when(invoked('rev-list', '--parents'), okResult(`${H1}\n`))
}

/** A `stat` face reporting one size and type for every path it is asked about. */
function statOf (size: number, kind: 'file' | 'dir'): SnapshotDeps['fs']['stat'] {
  return async () => ({ mtimeMs: 0, size, mode: 0o644, isDirectory: () => kind === 'dir', isFile: () => kind === 'file' })
}

/** The history payload of a response the case asserts succeeded. `ask`'s answer
 * carries the narrowed success payload, so both the harness's own answer and a
 * raw `runQuery` response arrive here. */
function page (res: GitQueryResponse | Answer<'history'>): Extract<GitQueryResult, { kind: 'history' }> {
  const value = succeeded(res).value
  if (value.kind !== 'history') throw new Error('the query answers a history page')
  return value
}

/** A query request as a client this build does not know could send it. */
function wireRequest (body: unknown): Promise<GitQueryResponse> {
  const script = rooted()
  return runQuery(script.deps(), DEFAULT_CONFIG, { sessionId: SID, query: wireQuery(body) })
}

// ── history ────────────────────────────────────────────────────────────────

it('a history search that is not a string is refused before git runs', async () => {
  const script = rooted()
  const res = await runQuery(script.deps(), DEFAULT_CONFIG, {
    sessionId: SID,
    query: wireQuery({ kind: 'history', limit: 10, skip: 0, search: 7 }),
  })
  expect(failed(res).error.code).toBe('invalid-name')
  expect(failed(res).error.message).toBe('history search must be a string')
  expect(callsMatching(script, invoked('log')).length, 'no page walk for a refused search').toBe(0)
})

it('an unsafe ref filter is refused before git runs', async () => {
  const script = rooted()
  const res = await ask(script, { kind: 'history', limit: 10, skip: 0, ref: '--output=/tmp/pwn' })
  expect(failed(res).error.code).toBe('invalid-name')
  expect(failed(res).error.message).toBe('unsafe ref: --output=/tmp/pwn')
  expect(script.missed).toEqual([])
})

it('a ref filter rides after --end-of-options on both walks', async () => {
  const script = pageScript(okResult(graphLine(H1, 'root')))
  const res = await ask(script, { kind: 'history', limit: 10, skip: 0, ref: 'main' })
  expect(page(res).commits.map(c => c.hash)).toEqual([H1])
  const walk = callsMatching(script, invoked('log'))[0]
  expect(walk?.slice(walk.indexOf('--end-of-options'))).toEqual(['--end-of-options', 'main', '--'])
  const count = callsMatching(script, invoked('rev-list', '--count'))[0]
  expect(count?.slice(count.indexOf('--end-of-options')), 'the count walk carries the same filters').toEqual(['--end-of-options', 'main', '--'])
})

it('a spawn failure on the page walk answers git-unavailable', async () => {
  const script = pageScript(() => { throw new Error('spawn git ENOENT') })
  const res = await ask(script, { kind: 'history', limit: 10, skip: 0 })
  expect(failed(res).error.code).toBe('git-unavailable')
})

it('a cancelled page walk answers cancelled', async () => {
  const script = pageScript(cancelledResult())
  const res = await ask(script, { kind: 'history', limit: 10, skip: 0 })
  expect(failed(res).error.code).toBe('cancelled')
})

it('a timed-out page walk answers timeout', async () => {
  const script = pageScript(timedOutResult())
  const res = await ask(script, { kind: 'history', limit: 10, skip: 0 })
  expect(failed(res).error.code).toBe('timeout')
})

it('a page walk that fails for a reason other than a missing revision surfaces git stderr', async () => {
  const script = pageScript(errorResult('fatal: bad object HEAD\n', 128))
  const res = await ask(script, { kind: 'history', limit: 10, skip: 0 })
  expect(failed(res).error.code).toBe('git-error')
  expect(failed(res).error.message).toBe('fatal: bad object HEAD')
})

it('a lossy page walk fails rather than serve a history missing its present', async () => {
  const script = pageScript(lossyResult(graphLine(H1, 'root')))
  const res = await ask(script, { kind: 'history', limit: 10, skip: 0 })
  expect(failed(res).error.code).toBe('git-error')
  expect(failed(res).error.message).toBe('git log output exceeded the output cap')
})

it('a count walk that does not answer a number leaves the total unknown', async () => {
  const script = pageScript(okResult(graphLine(H1, 'root')), okResult('not-a-number\n'))
  expect(page(await ask(script, { kind: 'history', limit: 10, skip: 0 })).total).toBe(-1)
})

it('a non-string exact history path is refused', async () => {
  const res = await wireRequest({ kind: 'history', limit: 10, skip: 0, exactPath: 7 })
  expect(failed(res).error.code).toBe('invalid-name')
})

it('an exact history path outside the repository is refused', async () => {
  const res = await ask(rooted(), { kind: 'history', limit: 10, skip: 0, exactPath: '../escape' })
  expect(failed(res).error.code).toBe('invalid-name')
  expect(failed(res).error.message).toBe('unsafe exact path: ../escape')
})

it('an exact history path carrying a control character is refused', async () => {
  const res = await ask(rooted(), { kind: 'history', limit: 10, skip: 0, exactPath: 'src/a\u0001b.ts' })
  expect(failed(res).error.code).toBe('invalid-name')
  expect(failed(res).error.message).toContain('unsafe exact path')
})

it('an exact history path alone asks for that file as an anchored literal pathspec', async () => {
  const script = filteredPageScript(okResult(graphLine(H1, 'edit src/a.ts')))
  const res = await ask(script, { kind: 'history', limit: 10, skip: 0, exactPath: 'src/a.ts' })
  const value = page(res)
  expect(value.commits.map(c => c.hash)).toEqual([H1])
  expect(callsMatching(script, invoked('log'))[0], 'the exact path is a literal pathspec').toContain(':(top,literal)src/a.ts')
  expect(value.topology, 'an exact path is an effective filter').toEqual([{ hash: H1, parents: [] }])
})

it('an exact history path is exclusive with the substring search', async () => {
  const res = await ask(rooted(), { kind: 'history', limit: 10, skip: 0, exactPath: 'src/a.ts', search: 'fix' })
  expect(failed(res).error.message).toBe('history search fields are mutually exclusive')
})

it('an exact history path is exclusive with the path search', async () => {
  const res = await ask(rooted(), { kind: 'history', limit: 10, skip: 0, exactPath: 'src/a.ts', pathSearch: 'src' })
  expect(failed(res).error.code).toBe('invalid-name')
})

it('an exact history path is exclusive with an author filter', async () => {
  const res = await ask(rooted(), { kind: 'history', limit: 10, skip: 0, exactPath: 'src/a.ts', author: 'Tester' })
  expect(failed(res).error.code).toBe('invalid-name')
})

it('an exact history path is exclusive with a since filter', async () => {
  const res = await ask(rooted(), { kind: 'history', limit: 10, skip: 0, exactPath: 'src/a.ts', since: '2020-01-01' })
  expect(failed(res).error.code).toBe('invalid-name')
})

// ── diff ───────────────────────────────────────────────────────────────────

it('a diff of a base this build does not model is refused', async () => {
  const script = rooted()
  const res = await runQuery(script.deps(), DEFAULT_CONFIG, {
    sessionId: SID,
    query: wireQuery({ kind: 'diff', path: 'a.txt', base: 'nonsense' }),
  })
  expect(failed(res).error.code).toBe('invalid-name')
  expect(failed(res).error.message).toBe('unknown diff base')
  expect(script.missed).toEqual([])
})

it('a context window that is not a number falls back to the default', async () => {
  const script = rooted()
    .when(invoked('diff', '--no-index'), okResult(''))
    .when(invoked('diff'), okResult(''))
    .when(invoked('cat-file', '-t'), errorResult('', 128))
    .when(invoked('ls-files', '--error-unmatch'), errorResult('', 1))
  const res = await runQuery(script.deps(), DEFAULT_CONFIG, {
    sessionId: SID,
    query: wireQuery({ kind: 'diff', path: 'gone.txt', base: 'worktree', context: 'wide' }),
  })
  expect(succeeded(res).value.kind).toBe('diff')
  expect(callsMatching(script, invoked('diff'))[0], 'the default window is 3 lines').toContain('-U3')
})

it('a cancelled work-tree diff answers cancelled', async () => {
  const script = rooted().when(invoked('diff'), cancelledResult())
  const res = await ask(script, { kind: 'diff', path: 'a.txt', base: 'worktree' })
  expect(failed(res).error.code).toBe('cancelled')
})

it('a timed-out work-tree diff answers timeout', async () => {
  const script = rooted().when(invoked('diff'), timedOutResult())
  const res = await ask(script, { kind: 'diff', path: 'a.txt', base: 'worktree' })
  expect(failed(res).error.code).toBe('timeout')
})

it('a diff of a revision the repository does not know surfaces git stderr', async () => {
  const script = rooted()
    .when(invoked('cat-file', '-t'), errorResult('', 128))
    .when(invoked('diff'), errorResult('fatal: bad revision \'gone\'\n', 128))
  const res = await ask(script, { kind: 'diff', path: 'a.txt', base: 'rev', rev: 'gone' })
  expect(failed(res).error.code).toBe('git-error')
  expect(failed(res).error.message).toBe('fatal: bad revision \'gone\'')
})

it('a diff whose git could not be spawned answers git-unavailable', async () => {
  const script = rooted().when(invoked('diff'), () => { throw new Error('spawn git ENOENT') })
  const res = await ask(script, { kind: 'diff', path: 'a.txt', base: 'worktree' })
  expect(failed(res).error.code).toBe('git-unavailable')
})

it('a lossy work-tree diff is served with its truncation flagged', async () => {
  const script = rooted()
    .when(invoked('ls-files', '--error-unmatch'), okResult('a.txt\n'))
    .when(invoked('diff'), lossyResult('@@ -1 +1 @@\n-a\n+b\n'))
  const res = await ask(script, { kind: 'diff', path: 'a.txt', base: 'worktree' })
  const value = succeeded(res).value
  if (value.kind !== 'diff') throw new Error('the query answers a diff')
  expect(value.truncated).toBe(true)
  expect(value.newLines, 'an unreadable new side degrades the count to unknown').toBe(0)
})

it('an unsafe commit for a stored diff is refused', async () => {
  const res = await ask(rooted(), { kind: 'diff', path: 'a.txt', base: 'commit', commit: '--output=/tmp/pwn' })
  expect(failed(res).error.message).toBe('unsafe commit: --output=/tmp/pwn')
})

it('an unsafe revision for a comparison diff is refused', async () => {
  const res = await ask(rooted(), { kind: 'diff', path: 'a.txt', base: 'rev', rev: 'a..b' })
  expect(failed(res).error.message).toBe('unsafe rev: a..b')
})

it('a comparison of a directory path is refused before git runs', async () => {
  const dir = tempDir('gp-query-edges-dir-')
  mkdirIn(dir, 'sub')
  const script = new Script(dir)
  const res = await ask(script, { kind: 'diff', path: 'sub', base: 'rev', rev: 'HEAD' })
  expect(failed(res).error.code).toBe('invalid-path')
  expect(failed(res).error.message).toBe('not a file: sub')
  expect(script.missed).toEqual([])
})

it('a revision that stores a tree where the working path is gone is refused', async () => {
  const script = rooted().when(invoked('cat-file', '-t'), okResult('tree\n'))
  const res = await ask(script, { kind: 'diff', path: 'gone', base: 'rev', rev: 'HEAD' })
  expect(failed(res).error.message).toBe('not a file in HEAD: gone')
})

it('an untracked work-tree file is synthesized against the empty side', async () => {
  const dir = tempDir('gp-query-edges-untracked-')
  writeFileIn(dir, 'new.txt', 'fresh\n')
  const script = new Script(dir)
    .when(invoked('diff', '--no-index'), okResult('@@ -0,0 +1 @@\n+fresh\n'))
    .when(invoked('diff'), okResult(''))
    .when(invoked('ls-files', '--error-unmatch'), errorResult('error: pathspec did not match\n', 1))
  const res = await ask(script, { kind: 'diff', path: 'new.txt', base: 'worktree' })
  const value = succeeded(res).value
  if (value.kind !== 'diff') throw new Error('the query answers a diff')
  expect(value.text).toBe('@@ -0,0 +1 @@\n+fresh\n')
  expect(value.newLines).toBe(1)
  expect(callsMatching(script, invoked('diff', '--no-index'))[0]).toContain('/dev/null')
})

it('an untracked work-tree file whose synthesis fails keeps the empty answer', async () => {
  const dir = tempDir('gp-query-edges-untracked-')
  const script = new Script(dir)
    .when(invoked('diff', '--no-index'), () => { throw new Error('spawn git ENOENT') })
    .when(invoked('diff'), okResult(''))
    .when(invoked('cat-file', '-t'), errorResult('', 128))
    .when(invoked('ls-files', '--error-unmatch'), errorResult('', 1))
  const res = await ask(script, { kind: 'diff', path: 'new.txt', base: 'worktree' })
  const value = succeeded(res).value
  if (value.kind !== 'diff') throw new Error('the query answers a diff')
  expect(value.text).toBe('')
  expect(value.truncated).toBe(undefined)
})

it('a tracked work-tree file is not synthesized against the empty side', async () => {
  const script = rooted()
    .when(invoked('diff'), okResult(''))
    .when(invoked('ls-files', '--error-unmatch'), okResult('a.txt\n'))
  const res = await ask(script, { kind: 'diff', path: 'a.txt', base: 'worktree' })
  const value = succeeded(res).value
  if (value.kind !== 'diff') throw new Error('the query answers a diff')
  expect(value.text).toBe('')
  expect(callsMatching(script, invoked('diff', '--no-index')).length).toBe(0)
})

it('a comparison whose old blob is gone falls back to the empty side', async () => {
  const dir = tempDir('gp-query-edges-rev-none-')
  const script = new Script(dir)
    .when(invoked('diff', '--no-index'), okResult('@@ -0,0 +1 @@\n+fresh\n'))
    .when(invoked('diff'), okResult(''))
    .when(invoked('cat-file', '-t'), errorResult('', 128))
    .when(invoked('ls-files', '--error-unmatch'), errorResult('', 1))
    .when(invoked('cat-file', '-e'), errorResult('fatal: Not a valid object name\n', 128))
  const res = await ask(script, { kind: 'diff', path: 'new.txt', base: 'rev', rev: 'HEAD' })
  const value = succeeded(res).value
  if (value.kind !== 'diff') throw new Error('the query answers a diff')
  expect(value.text).toBe('@@ -0,0 +1 @@\n+fresh\n')
})

it('a revision comparison of an untracked file compares the stored blob with the working file', async () => {
  const dir = tempDir('gp-query-edges-rev-blob-')
  mkdirIn(dir, '.git')
  writeFileIn(dir, 'new.txt', 'fresh\n')
  const script = new Script(dir)
    .when(invoked('diff', '--no-index'), okResult('@@ -1 +1 @@\n-old\n+fresh\n'))
    .when(invoked('diff'), okResult(''))
    .when(invoked('cat-file', '-t'), errorResult('', 128))
    .when(invoked('ls-files', '--error-unmatch'), errorResult('', 1))
    .when(invoked('cat-file', '-e'), okResult(''))
    .when(invoked('show'), okResult('old\n'))
    .when(invoked('rev-parse', '--git-path'), okResult('.git\n'))
  const res = await ask(script, { kind: 'diff', path: 'new.txt', base: 'rev', rev: 'HEAD', context: 3 })
  const value = succeeded(res).value
  if (value.kind !== 'diff') throw new Error('the query answers a diff')
  expect(value.text).toBe('@@ -1 +1 @@\n-old\n+fresh\n')
  expect(value.newLines, 'the new side is the working file').toBe(1)
  expect(callsMatching(script, invoked('diff', '--end-of-options'))[0], 'the asked-for window is honored').toContain('-U3')
})

it('a scratch file that cannot be cleaned up still serves the synthesized diff', async () => {
  const dir = tempDir('gp-query-edges-rev-unlink-')
  mkdirIn(dir, '.git')
  writeFileIn(dir, 'new.txt', 'fresh\n')
  const script = new Script(dir, fsWith({ unlink: async () => { throw new Error('locked') } }))
    .when(invoked('diff', '--no-index'), okResult('@@ -1 +1 @@\n-old\n+fresh\n'))
    .when(invoked('diff'), okResult(''))
    .when(invoked('cat-file', '-t'), errorResult('', 128))
    .when(invoked('ls-files', '--error-unmatch'), errorResult('', 1))
    .when(invoked('cat-file', '-e'), okResult(''))
    .when(invoked('show'), okResult('old\n'))
    .when(invoked('rev-parse', '--git-path'), okResult('.git\n'))
  const res = await ask(script, { kind: 'diff', path: 'new.txt', base: 'rev', rev: 'HEAD' })
  const value = succeeded(res).value
  if (value.kind !== 'diff') throw new Error('the query answers a diff')
  expect(value.text, 'a failed cleanup must not fail a served diff').toBe('@@ -1 +1 @@\n-old\n+fresh\n')
})

it('a revision comparison whose stored blob cannot be read says the comparison is unavailable', async () => {
  const dir = tempDir('gp-query-edges-rev-failed-')
  mkdirIn(dir, '.git')
  writeFileIn(dir, 'new.txt', 'fresh\n')
  const script = new Script(dir)
    .when(invoked('diff'), okResult(''))
    .when(invoked('cat-file', '-t'), errorResult('', 128))
    .when(invoked('ls-files', '--error-unmatch'), errorResult('', 1))
    .when(invoked('cat-file', '-e'), okResult(''))
    .when(invoked('show'), lossyResult('old\n'))
    .when(invoked('rev-parse', '--git-path'), okResult('.git\n'))
  const res = await ask(script, { kind: 'diff', path: 'new.txt', base: 'rev', rev: 'HEAD' })
  expect(failed(res).error.code).toBe('git-error')
  expect(failed(res).error.message).toBe('compare unavailable')
})

it('a revision comparison with no scratch directory says the comparison is unavailable', async () => {
  const dir = tempDir('gp-query-edges-rev-scratch-')
  writeFileIn(dir, 'new.txt', 'fresh\n')
  const script = new Script(dir)
    .when(invoked('diff'), okResult(''))
    .when(invoked('cat-file', '-t'), errorResult('', 128))
    .when(invoked('ls-files', '--error-unmatch'), errorResult('', 1))
    .when(invoked('cat-file', '-e'), okResult(''))
    .when(invoked('show'), okResult('old\n'))
    .when(invoked('rev-parse', '--git-path'), errorResult('fatal: not a git repository\n', 128))
  const res = await ask(script, { kind: 'diff', path: 'new.txt', base: 'rev', rev: 'HEAD' })
  expect(failed(res).error.message).toBe('compare unavailable')
})

it('a scratch directory git cannot name says the comparison is unavailable', async () => {
  const dir = tempDir('gp-query-edges-rev-emptydir-')
  writeFileIn(dir, 'new.txt', 'fresh\n')
  const script = new Script(dir)
    .when(invoked('diff'), okResult(''))
    .when(invoked('cat-file', '-t'), errorResult('', 128))
    .when(invoked('ls-files', '--error-unmatch'), errorResult('', 1))
    .when(invoked('cat-file', '-e'), okResult(''))
    .when(invoked('show'), okResult('old\n'))
    .when(invoked('rev-parse', '--git-path'), okResult('\n'))
  const res = await ask(script, { kind: 'diff', path: 'new.txt', base: 'rev', rev: 'HEAD' })
  expect(failed(res).error.message).toBe('compare unavailable')
})

it('a linked worktree answering an absolute git directory keeps the scratch file there', async () => {
  const dir = tempDir('gp-query-edges-rev-absolute-')
  const elsewhere = tempDir('gp-query-edges-rev-elsewhere-')
  writeFileIn(dir, 'new.txt', 'fresh\n')
  const script = new Script(dir)
    .when(invoked('diff', '--no-index'), okResult('@@ -1 +1 @@\n-old\n+fresh\n'))
    .when(invoked('diff'), okResult(''))
    .when(invoked('cat-file', '-t'), errorResult('', 128))
    .when(invoked('ls-files', '--error-unmatch'), errorResult('', 1))
    .when(invoked('cat-file', '-e'), okResult(''))
    .when(invoked('show'), okResult('old\n'))
    .when(invoked('rev-parse', '--git-path'), okResult(`${elsewhere}\n`))
  const res = await ask(script, { kind: 'diff', path: 'new.txt', base: 'rev', rev: 'HEAD' })
  const value = succeeded(res).value
  if (value.kind !== 'diff') throw new Error('the query answers a diff')
  expect(value.text).toBe('@@ -1 +1 @@\n-old\n+fresh\n')
  const compare = callsMatching(script, invoked('diff', '--no-index'))[0]
  expect(compare?.some(token => token.startsWith('..') && token.includes('gp-compare-')), 'the scratch path is spelled relative to the root').toBe(true)
})

it('a scratch file that cannot be written says the comparison is unavailable', async () => {
  const dir = tempDir('gp-query-edges-rev-nowrite-')
  writeFileIn(dir, 'new.txt', 'fresh\n')
  const script = new Script(dir)
    .when(invoked('diff'), okResult(''))
    .when(invoked('cat-file', '-t'), errorResult('', 128))
    .when(invoked('ls-files', '--error-unmatch'), errorResult('', 1))
    .when(invoked('cat-file', '-e'), okResult(''))
    .when(invoked('show'), okResult('old\n'))
    .when(invoked('rev-parse', '--git-path'), okResult('.git\n'))
  const res = await ask(script, { kind: 'diff', path: 'new.txt', base: 'rev', rev: 'HEAD' })
  expect(failed(res).error.message, 'no .git directory exists to hold the scratch file').toBe('compare unavailable')
})

it('a revision comparison whose working file vanished falls back to the empty side', async () => {
  const dir = tempDir('gp-query-edges-rev-gone-')
  mkdirIn(dir, '.git')
  const script = new Script(dir)
    .when(invoked('diff', '--no-index'), okResult('@@ -0,0 +1 @@\n+fresh\n'))
    .when(invoked('diff'), okResult(''))
    .when(invoked('cat-file', '-t'), errorResult('', 128))
    .when(invoked('ls-files', '--error-unmatch'), errorResult('', 1))
    .when(invoked('cat-file', '-e'), okResult(''))
    .when(invoked('show'), okResult('old\n'))
    .when(invoked('rev-parse', '--git-path'), okResult('.git\n'))
  const res = await ask(script, { kind: 'diff', path: 'gone.txt', base: 'rev', rev: 'HEAD' })
  const value = succeeded(res).value
  if (value.kind !== 'diff') throw new Error('the query answers a diff')
  expect(value.text).toBe('@@ -0,0 +1 @@\n+fresh\n')
})

it('a comparison whose synthesized diff cannot be spawned says the comparison is unavailable', async () => {
  const dir = tempDir('gp-query-edges-rev-nospawn-')
  mkdirIn(dir, '.git')
  writeFileIn(dir, 'new.txt', 'fresh\n')
  const script = new Script(dir)
    .when(invoked('diff', '--no-index'), () => { throw new Error('spawn git ENOENT') })
    .when(invoked('diff'), okResult(''))
    .when(invoked('cat-file', '-t'), errorResult('', 128))
    .when(invoked('ls-files', '--error-unmatch'), errorResult('', 1))
    .when(invoked('cat-file', '-e'), okResult(''))
    .when(invoked('show'), okResult('old\n'))
    .when(invoked('rev-parse', '--git-path'), okResult('.git\n'))
  const res = await ask(script, { kind: 'diff', path: 'new.txt', base: 'rev', rev: 'HEAD' })
  expect(failed(res).error.message).toBe('compare unavailable')
})

it('a commit diff whose new side is unreadable degrades the line count to unknown', async () => {
  const script = rooted()
    .when(invoked('show', '--diff-merges=first-parent'), okResult('@@ -1 +1 @@\n-a\n+b\n'))
    .when(invoked('show'), errorResult('fatal: bad object HEAD:a.txt\n', 128))
  const res = await ask(script, { kind: 'diff', path: 'a.txt', base: 'commit', commit: 'HEAD' })
  const value = succeeded(res).value
  if (value.kind !== 'diff') throw new Error('the query answers a diff')
  expect(value.newLines).toBe(0)
})

it('a failed work-tree diff with no stderr names the exit it could not describe', async () => {
  const script = rooted().when(invoked('diff'), errorResult('', 128))
  const res = await ask(script, { kind: 'diff', path: 'a.txt', base: 'worktree' })
  expect(failed(res).error.message).toBe('git diff failed')
})

it('a history page walk failing with no stderr names the exit it could not describe', async () => {
  const script = pageScript(errorResult('', 3))
  const res = await ask(script, { kind: 'history', limit: 10, skip: 0 })
  expect(failed(res).error.message).toBe('git exited 3')
})

it('a history limit and skip that are not numbers take the page defaults', async () => {
  const script = pageScript(okResult(graphLine(H1, 'root')))
  const res = await runQuery(script.deps(), DEFAULT_CONFIG, {
    sessionId: SID,
    query: wireQuery({ kind: 'history', limit: 'many', skip: 'none' }),
  })
  expect(page(res).commits.map(c => c.hash)).toEqual([H1])
  const walk = callsMatching(script, invoked('log'))[0]
  expect(walk).toContain('--max-count=100')
  expect(walk).toContain('--skip=0')
})

// ── query entry point ──────────────────────────────────────────────────────

it('a browse query without a session cwd answers the cwd failure', async () => {
  const script = rooted()
  const res = await runQuery(
    script.deps({ sessions: { liveCwd: () => '', persistedMeta: async () => undefined } }),
    DEFAULT_CONFIG,
    { sessionId: SID, query: { kind: 'dir-list', path: '' } },
  )
  expect(failed(res).error.code).toBe('cwd-unavailable')
})

it('a file read whose write probe fails is answered as a git error', async () => {
  const dir = tempDir('gp-query-edges-writable-')
  writeFileIn(dir, 'notes.md', 'body\n')
  const script = new Script(dir, fsWith({ writable: async () => { throw new Error('probe failed') } }))
  const res = await runQuery(script.deps(), DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'file-content', path: 'notes.md' } })
  expect(failed(res).error.code).toBe('git-error')
  expect(failed(res).error.message).toBe('probe failed')
})

it('a file read whose write probe throws a non-Error names it as text', async () => {
  const dir = tempDir('gp-query-edges-writable-str-')
  writeFileIn(dir, 'notes.md', 'body\n')
  const script = new Script(dir, fsWith({ writable: async () => { throw 'probe denied' } }))
  const res = await runQuery(script.deps(), DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'file-content', path: 'notes.md' } })
  expect(failed(res).error.message).toBe('probe denied')
})

it('an unexpected read failure inside an endpoint is answered as a git error', async () => {
  const dir = tempDir('gp-query-edges-throw-')
  writeFileIn(dir, 'a.txt', 'body\n')
  const script = new Script(dir, fsWith({ symlinkTarget: async () => { throw new Error('lstat failed') } }))
  const res = await runQuery(script.deps(), DEFAULT_CONFIG, {
    sessionId: SID,
    query: { kind: 'file-lines', path: 'a.txt', base: 'worktree', start: 1, end: 5 },
  })
  expect(failed(res).error.code).toBe('git-error')
  expect(failed(res).error.message).toBe('lstat failed')
})

it('an endpoint throwing a non-Error is answered with its text', async () => {
  const dir = tempDir('gp-query-edges-throw-str-')
  writeFileIn(dir, 'a.txt', 'body\n')
  const script = new Script(dir, fsWith({ symlinkTarget: async () => { throw 'lstat denied' } }))
  const res = await runQuery(script.deps(), DEFAULT_CONFIG, {
    sessionId: SID,
    query: { kind: 'file-lines', path: 'a.txt', base: 'worktree', start: 1, end: 5 },
  })
  expect(failed(res).error.message).toBe('lstat denied')
})

it('a model catalog whose llm resolver throws a non-Error names it as text', async () => {
  const res = await runQuery(
    { ...rooted().deps(), getLlm: () => { throw 'llm service is gone' } },
    DEFAULT_CONFIG,
    { sessionId: SID, query: { kind: 'model-catalog' } },
  )
  expect(failed(res).error.code).toBe('git-error')
  expect(failed(res).error.message).toBe('llm service is gone')
})

// ── file-lines ─────────────────────────────────────────────────────────────

it('a file-lines range that is not numeric reads from the first line', async () => {
  const dir = tempDir('gp-query-edges-lines-range-')
  writeFileIn(dir, 'a.txt', 'one\ntwo\nthree\n')
  const script = new Script(dir)
  const res = await runQuery(script.deps(), DEFAULT_CONFIG, {
    sessionId: SID,
    query: wireQuery({ kind: 'file-lines', path: 'a.txt', base: 'worktree', start: 'one', end: 'nine' }),
  })
  const value = succeeded(res).value
  if (value.kind !== 'file-lines') throw new Error('the query answers a line slice')
  expect(value.start).toBe(1)
  expect(value.lines).toEqual(['one'])
})

it('a file-lines read of a directory reports no lines', async () => {
  const dir = tempDir('gp-query-edges-lines-dir-')
  mkdirIn(dir, 'sub')
  const res = await ask(new Script(dir), { kind: 'file-lines', path: 'sub', base: 'worktree', start: 1, end: 5 })
  const value = succeeded(res).value
  if (value.kind !== 'file-lines') throw new Error('the query answers a line slice')
  expect(value.lines).toEqual([])
  expect(value.eof).toBe(true)
})

it('a file-lines read whose stat fails reports no lines', async () => {
  const dir = tempDir('gp-query-edges-lines-stat-')
  writeFileIn(dir, 'a.txt', 'one\n')
  const script = new Script(dir, fsWith({ stat: async () => { throw new Error('gone') } }))
  const res = await runQuery(script.deps(), DEFAULT_CONFIG, {
    sessionId: SID,
    query: { kind: 'file-lines', path: 'a.txt', base: 'worktree', start: 1, end: 5 },
  })
  const value = succeeded(res).value
  if (value.kind !== 'file-lines') throw new Error('the query answers a line slice')
  expect(value.lines).toEqual([])
})

it('a file-lines slice stops at the byte ceiling rather than overrun it', async () => {
  const dir = tempDir('gp-query-edges-lines-cap-')
  writeFileIn(dir, 'a.txt', 'aa\nbb\ncc\n')
  const res = await ask(
    new Script(dir),
    { kind: 'file-lines', path: 'a.txt', base: 'worktree', start: 1, end: 3 },
    configWith({ maxBytes: 4 }),
  )
  const value = succeeded(res).value
  if (value.kind !== 'file-lines') throw new Error('the query answers a line slice')
  expect(value.lines, 'the first line fits, the second does not').toEqual(['aa'])
  expect(value.eof, 'the caller asks for the next range').toBe(false)
})

it('a worktree side reads a symlink as the link text git stores', async (t) => {
  const dir = tempDir('gp-query-edges-lines-link-')
  writeFileIn(dir, 'target.md', 'body\n')
  if (!linkOrSkip(t, 'target.md', join(dir, 'link.md'))) return
  const res = await ask(new Script(dir), { kind: 'file-lines', path: 'link.md', base: 'worktree', start: 1, end: 5 })
  const value = succeeded(res).value
  if (value.kind !== 'file-lines') throw new Error('the query answers a line slice')
  expect(value.lines).toEqual(['target.md'])
})

it('a worktree side that the filesystem reports as a link is served as its link text', async () => {
  const dir = tempDir('gp-query-edges-lines-link-scripted-')
  writeFileIn(dir, 'link.md', 'target.md')
  writeFileIn(dir, 'body.md', 'the target body\n')
  const script = new Script(dir, fsWith({
    symlinkTarget: async path => path === join(dir, 'link.md') ? 'body.md' : null,
  }))
  const res = await ask(script, { kind: 'file-lines', path: 'link.md', base: 'worktree', start: 1, end: 5 })
  const value = succeeded(res).value
  if (value.kind !== 'file-lines') throw new Error('the query answers a line slice')
  expect(value.lines, 'the blob git compares is the link, never the file it names').toEqual(['body.md'])
})

it('a file-lines read of an unsafe commit is refused', async () => {
  const res = await ask(rooted(), { kind: 'file-lines', path: 'a.txt', base: 'commit', commit: '--output=/tmp/pwn', start: 1, end: 5 })
  expect(failed(res).error.code).toBe('invalid-name')
  expect(failed(res).error.message).toBe('unsafe commit: --output=/tmp/pwn')
})

it('a staged new side answers git-unavailable, cancelled and timeout as git reports them', async () => {
  const cases: ReadonlyArray<readonly [string, Reaction, string]> = [
    ['spawn failure', () => { throw new Error('spawn git ENOENT') }, 'git-unavailable'],
    ['cancel', cancelledResult(), 'cancelled'],
    ['timeout', timedOutResult(), 'timeout'],
  ]
  for (const [label, reaction, code] of cases) {
    const script = rooted().when(invoked('show'), reaction)
    const res = await ask(script, { kind: 'file-lines', path: 'a.txt', base: 'staged', start: 1, end: 5 })
    expect(failed(res).error.code, label).toBe(code)
  }
})

it('a stored new side that git refuses for any other reason stays an error', async () => {
  const other = rooted().when(invoked('show'), errorResult('fatal: bad object\n', 128))
  expect(failed(await ask(other, { kind: 'file-lines', path: 'a.txt', base: 'staged', start: 1, end: 5 })).error.message)
    .toBe('fatal: bad object')
  const silent = rooted().when(invoked('show'), errorResult('', 128))
  expect(failed(await ask(silent, { kind: 'file-lines', path: 'a.txt', base: 'staged', start: 1, end: 5 })).error.message)
    .toBe('git show failed')
})

it('a staged new side git does not carry reads as no lines rather than an error', async () => {
  const script = rooted().when(invoked('show'), errorResult("fatal: path 'a.txt' does not exist in 'HEAD'\n", 128))
  const res = await ask(script, { kind: 'file-lines', path: 'a.txt', base: 'staged', start: 1, end: 5 })
  const value = succeeded(res).value
  if (value.kind !== 'file-lines') throw new Error('the query answers a line slice')
  expect(value.lines).toEqual([])
})

it('a new-side read above the count ceiling reports the count as unknown', async () => {
  const dir = tempDir('gp-query-edges-count-cap-')
  writeFileIn(dir, 'a.txt', 'body\n')
  const script = new Script(dir, fsWith({
    stat: statOf(1, 'file'),
    readFile: async () => Buffer.alloc(DIFF_COUNT_READ_MAX + 1, 0x61),
  })).when(invoked('ls-files', '--error-unmatch'), okResult('a.txt\n'))
    .when(invoked('diff'), okResult('@@ -1 +1 @@\n-a\n+b\n'))
  const res = await ask(script, { kind: 'diff', path: 'a.txt', base: 'worktree' })
  const value = succeeded(res).value
  if (value.kind !== 'diff') throw new Error('the query answers a diff')
  expect(value.newLines).toBe(0)
})

// ── file-version ───────────────────────────────────────────────────────────

/** A `file-version` script for a stored side: the type probe, the size probe and the body read. */
function versionScript (over: { readonly type?: Reaction; readonly size?: Reaction; readonly read?: Reaction } = {}): Script {
  return rooted()
    .when(invoked('cat-file', '-t'), over.type ?? okResult('blob\n'))
    .when(invoked('cat-file', '-s'), over.size ?? okResult('5\n'))
    .when(invoked('cat-file', 'blob'), over.read ?? okResult('body\n'))
}

/** One `file-version` request for a stored side this build models. */
function storedVersion (script: Script, base: 'staged' | 'commit' = 'staged'): Promise<GitQueryResponse> {
  return runQuery(script.deps(), DEFAULT_CONFIG, {
    sessionId: SID,
    query: base === 'staged'
      ? { kind: 'file-version', path: 'a.txt', base: 'staged' }
      : { kind: 'file-version', path: 'a.txt', base: 'commit', commit: 'HEAD' },
  })
}

it('a worktree file-version of a vanished file reports it absent', async () => {
  const dir = tempDir('gp-query-edges-version-absent-')
  const res = await ask(new Script(dir), { kind: 'file-version', path: 'gone.md', base: 'worktree' })
  const value = succeeded(res).value
  if (value.kind !== 'file-version') throw new Error('the query answers a file version')
  expect(value.variant).toBe('absent')
})

it('a worktree file-version over the copy envelope reports the size it could stat', async () => {
  const dir = tempDir('gp-query-edges-version-large-')
  writeFileIn(dir, 'a.md', 'body\n')
  const script = new Script(dir, fsWith({ stat: statOf(FILE_COPY_MAX_BYTES, 'file') }))
  const res = await runQuery(script.deps(), DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'file-version', path: 'a.md', base: 'worktree' } })
  const value = succeeded(res).value
  if (value.kind !== 'file-version') throw new Error('the query answers a file version')
  expect(value.variant).toBe('tooLarge')
  expect(value.size).toBe(FILE_COPY_MAX_BYTES)
})

it('a worktree file-version whose stat races the cap still reports too large', async () => {
  const dir = tempDir('gp-query-edges-version-race-')
  writeFileIn(dir, 'a.md', 'body\n')
  let probes = 0
  const script = new Script(dir, fsWith({ stat: async () => {
    probes += 1
    // The read probe sees an over-cap size; the explanatory stat just after it
    // finds the same file gone, which must not turn the report into a failure.
    if (probes === 1) return { mtimeMs: 0, size: FILE_COPY_MAX_BYTES, mode: 0o644, isDirectory: () => false, isFile: () => true }
    throw Object.assign(new Error('gone'), { code: 'ENOENT' })
  } }))
  const res = await runQuery(script.deps(), DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'file-version', path: 'a.md', base: 'worktree' } })
  const value = succeeded(res).value
  if (value.kind !== 'file-version') throw new Error('the query answers a file version')
  expect(value.variant).toBe('tooLarge')
  expect(value.size, 'a stat that failed reports no size at all').toBe(undefined)
})

it('a worktree file-version whose head sniffs as binary is flagged, not stringified', async () => {
  const dir = tempDir('gp-query-edges-version-binary-')
  writeFileIn(dir, 'a.md', Buffer.from([0x61, 0x00, 0x62]))
  const res = await ask(new Script(dir), { kind: 'file-version', path: 'a.md', base: 'worktree' })
  const value = succeeded(res).value
  if (value.kind !== 'file-version') throw new Error('the query answers a file version')
  expect(value.variant).toBe('binary')
})

it('a file-version of an unsafe commit is refused', async () => {
  const res = await ask(rooted(), { kind: 'file-version', path: 'a.txt', base: 'commit', commit: '--output=/tmp/pwn' })
  expect(failed(res).error.code).toBe('invalid-name')
  expect(failed(res).error.message).toBe('unsafe commit: --output=/tmp/pwn')
})

it('a file-version base this build does not model is refused', async () => {
  const script = rooted()
  const res = await runQuery(script.deps(), DEFAULT_CONFIG, {
    sessionId: SID,
    query: wireQuery({ kind: 'file-version', path: 'a.txt', base: 'future' }),
  })
  expect(failed(res).error.code).toBe('invalid-name')
  expect(failed(res).error.message).toBe('unsupported base')
  expect(script.missed).toEqual([])
})

it('a file-version whose type probe cannot run answers git-unavailable', async () => {
  const script = versionScript({ type: () => { throw new Error('spawn git ENOENT') } })
  expect(failed(await storedVersion(script)).error.code).toBe('git-unavailable')
})

it('a file-version whose type probe is cancelled or times out says which', async () => {
  expect(failed(await storedVersion(versionScript({ type: cancelledResult() }))).error.code).toBe('cancelled')
  expect(failed(await storedVersion(versionScript({ type: timedOutResult() }))).error.code).toBe('timeout')
})

it('a file-version whose type probe fails apart from a missing path stays an error', async () => {
  const other = versionScript({ type: errorResult('fatal: bad object\n', 128) })
  expect(failed(await storedVersion(other)).error.code).toBe('git-error')
  const silent = versionScript({ type: errorResult('', 128) })
  expect(failed(await storedVersion(silent)).error.message).toBe('git cat-file failed')
})

it('a file-version the stored side does not carry reports it absent', async () => {
  const script = versionScript({ type: errorResult("fatal: path 'a.txt' does not exist in 'HEAD'\n", 128) })
  const value = succeeded(await storedVersion(script)).value
  if (value.kind !== 'file-version') throw new Error('the query answers a file version')
  expect(value.variant).toBe('absent')
})

it('a stored object that is not a blob is reported binary rather than copied', async () => {
  const script = versionScript({ type: okResult('tree\n') })
  const value = succeeded(await storedVersion(script)).value
  if (value.kind !== 'file-version') throw new Error('the query answers a file version')
  expect(value.variant).toBe('binary')
})

it('a file-version whose size probe cannot run answers git-unavailable', async () => {
  const script = versionScript({ size: () => { throw new Error('spawn git ENOENT') } })
  expect(failed(await storedVersion(script)).error.code).toBe('git-unavailable')
})

it('a file-version whose size probe is cancelled or times out says which', async () => {
  expect(failed(await storedVersion(versionScript({ size: cancelledResult() }))).error.code).toBe('cancelled')
  expect(failed(await storedVersion(versionScript({ size: timedOutResult() }))).error.code).toBe('timeout')
})

it('a file-version whose size probe fails or answers no number stays an error', async () => {
  const failedProbe = versionScript({ size: errorResult('fatal: bad object\n', 128) })
  expect(failed(await storedVersion(failedProbe)).error.code).toBe('git-error')
  const silent = versionScript({ size: errorResult('', 128) })
  expect(failed(await storedVersion(silent)).error.message).toBe('git cat-file -s failed')
  const unparsable = versionScript({ size: okResult('not-a-size\n') })
  expect(failed(await storedVersion(unparsable)).error.code).toBe('git-error')
})

it('a stored object at the copy envelope is reported too large before it is read', async () => {
  const script = versionScript({ size: okResult(`${FILE_COPY_MAX_BYTES}\n`) })
  const value = succeeded(await storedVersion(script)).value
  if (value.kind !== 'file-version') throw new Error('the query answers a file version')
  expect(value.variant).toBe('tooLarge')
  expect(value.size).toBe(FILE_COPY_MAX_BYTES)
  expect(callsMatching(script, invoked('cat-file', 'blob')).length, 'the body is never collected').toBe(0)
})

it('a file-version whose body read cannot run answers git-unavailable', async () => {
  const script = versionScript({ read: () => { throw new Error('spawn git ENOENT') } })
  expect(failed(await storedVersion(script)).error.code).toBe('git-unavailable')
})

it('a file-version whose body read is cancelled or times out says which', async () => {
  expect(failed(await storedVersion(versionScript({ read: cancelledResult() }))).error.code).toBe('cancelled')
  expect(failed(await storedVersion(versionScript({ read: timedOutResult() }))).error.code).toBe('timeout')
})

it('a file-version whose body read fails or loses its head stays an error', async () => {
  const broken = versionScript({ read: errorResult('fatal: bad object\n', 128) })
  expect(failed(await storedVersion(broken)).error.code).toBe('git-error')
  const silent = versionScript({ read: errorResult('', 128) })
  expect(failed(await storedVersion(silent)).error.message).toBe('git cat-file blob failed')
  const lossy = versionScript({ read: lossyResult('body\n') })
  expect(failed(await storedVersion(lossy)).error.message).toBe('file-version output exceeded the output cap')
})

it('a stored body whose head sniffs as binary is flagged with its size', async () => {
  const script = versionScript({ read: okResult('a\u0000b') })
  const value = succeeded(await storedVersion(script)).value
  if (value.kind !== 'file-version') throw new Error('the query answers a file version')
  expect(value.variant).toBe('binary')
  expect(value.size).toBe(5)
})

it('a stored body that is text is served with the size the probe reported', async () => {
  const script = versionScript({ read: okResult('body\n'), size: okResult('5\n') })
  const value = succeeded(await storedVersion(script, 'commit')).value
  if (value.kind !== 'file-version') throw new Error('the query answers a file version')
  expect(value.variant).toBe('text')
  expect(value.content).toBe('body\n')
  expect(value.size).toBe(5)
})

// ── image-diff ─────────────────────────────────────────────────────────────

/** The `image-diff` reactions one case replaces; the rest answer a stored blob. */
interface ImageOverrides {
  readonly oid?: Reaction
  readonly gitDir?: Reaction
  readonly size?: Reaction
  readonly unpack?: Reaction
}

/** An `image-diff` script over one stored side, with the blob plumbing answered. */
function imageScript (over: ImageOverrides = {}): Script {
  return rooted()
    .when(invoked('cat-file', '-t'), errorResult('', 128))
    .when(invoked('rev-parse', '--verify', '--quiet'), over.oid ?? okResult(`${H1}\n`))
    .when(invoked('rev-parse', '--absolute-git-dir'), over.gitDir ?? okResult('/git\n'))
    .when(invoked('cat-file', '-s'), over.size ?? okResult('4\n'))
    .when(invoked('unpack-file'), over.unpack ?? okResult('tmp-blob\n'))
}

it('an image-diff of an unsafe path or of git metadata is refused', async () => {
  expect(failed(await ask(rooted(), { kind: 'image-diff', path: '../x.png', base: 'worktree' })).error.code).toBe('invalid-path')
  expect(failed(await ask(rooted(), { kind: 'image-diff', path: '.git/config.png', base: 'worktree' })).error.code).toBe('invalid-path')
})

it('an image-diff of an unsafe revision or commit is refused', async () => {
  expect(failed(await ask(rooted(), { kind: 'image-diff', path: 'a.png', base: 'commit', commit: '--output=/tmp/pwn' })).error.message)
    .toBe('unsafe commit: --output=/tmp/pwn')
  expect(failed(await ask(rooted(), { kind: 'image-diff', path: 'a.png', base: 'rev', rev: 'a..b' })).error.message)
    .toBe('unsafe rev: a..b')
})

it('an image-diff of a path that is not an image names no mime', async () => {
  const res = await ask(rooted(), { kind: 'image-diff', path: 'notes.txt', base: 'worktree' })
  const value = succeeded(res).value
  if (value.kind !== 'image-diff') throw new Error('the query answers an image diff')
  expect(value.mime).toBe(null)
})

it('an image-diff of a directory name that ends in an image suffix is refused', async () => {
  const dir = tempDir('gp-query-edges-image-dir-')
  mkdirIn(dir, 'assets.png')
  const res = await ask(new Script(dir), { kind: 'image-diff', path: 'assets.png', base: 'worktree' })
  expect(failed(res).error.code).toBe('invalid-path')
  expect(failed(res).error.message).toBe('not a file: assets.png')
})

it('an image-diff of a path a revision stores as a tree is refused', async () => {
  const tree = rooted().when(invoked('cat-file', '-t'), okResult('tree\n'))
  expect(failed(await ask(tree, { kind: 'image-diff', path: 'a.png', base: 'rev', rev: 'HEAD' })).error.message)
    .toBe('not a file: a.png')
  const commitTree = rooted().when(invoked('cat-file', '-t'), okResult('tree\n'))
  expect(failed(await ask(commitTree, { kind: 'image-diff', path: 'a.png', base: 'commit', commit: 'HEAD' })).error.message)
    .toBe('not a file: a.png')
})

it('an image-diff whose revision probe cannot run answers git-unavailable', async () => {
  const script = imageScript({ oid: errorResult('', 1) })
    .when(invoked('rev-parse', '--end-of-options'), () => { throw new Error('spawn git ENOENT') })
  const res = await ask(script, { kind: 'image-diff', path: 'a.png', base: 'commit', commit: 'HEAD' })
  expect(failed(res).error.code).toBe('git-unavailable')
})

it('an image-diff whose revision probe is cancelled or times out says which', async () => {
  const cancelled = imageScript({ oid: errorResult('', 1) }).when(invoked('rev-parse', '--end-of-options'), cancelledResult())
  expect(failed(await ask(cancelled, { kind: 'image-diff', path: 'a.png', base: 'commit', commit: 'HEAD' })).error.code).toBe('cancelled')
  const timedOut = imageScript({ oid: errorResult('', 1) }).when(invoked('rev-parse', '--end-of-options'), timedOutResult())
  expect(failed(await ask(timedOut, { kind: 'image-diff', path: 'a.png', base: 'commit', commit: 'HEAD' })).error.code).toBe('timeout')
})

it('an image-diff of a revision the repository does not know says so', async () => {
  const script = imageScript({ oid: errorResult('', 1) })
    .when(invoked('rev-parse', '--end-of-options'), errorResult('fatal: bad revision\n', 128))
  const res = await ask(script, { kind: 'image-diff', path: 'a.png', base: 'rev', rev: 'gone' })
  expect(failed(res).error.code).toBe('git-error')
  expect(failed(res).error.message).toBe('unknown revision: gone')
})

it('an image-diff of a path the revision does not carry is answered one-sided', async () => {
  const dir = tempDir('gp-query-edges-image-one-side-')
  writeFileIn(dir, 'a.png', Buffer.from('PNG'))
  const script = new Script(dir)
    .when(invoked('cat-file', '-t'), errorResult('', 128))
    .when(invoked('rev-parse', '--verify', '--quiet'), errorResult('', 1))
    .when(invoked('rev-parse', '--end-of-options'), okResult(`${H1}\n`))
  const res = await ask(script, { kind: 'image-diff', path: 'a.png', base: 'rev', rev: 'HEAD' })
  const value = succeeded(res).value
  if (value.kind !== 'image-diff') throw new Error('the query answers an image diff')
  expect(value.new).toBe('data:image/png;base64,UE5H')
  expect(value.old, 'the revision has no such path').toBe(undefined)
})

it('an image-diff whose git directory cannot be named fails the query', async () => {
  const script = imageScript({ gitDir: errorResult('fatal: not a git repository\n', 128) })
  const res = await ask(script, { kind: 'image-diff', path: 'a.png', base: 'staged' })
  expect(failed(res).error.code).toBe('git-error')
})

it('an image-diff whose old side cannot be sized is answered one-sided', async () => {
  const script = imageScript({ size: errorResult('fatal: bad object\n', 128) })
  const res = await ask(script, { kind: 'image-diff', path: 'a.png', base: 'staged' })
  const value = succeeded(res).value
  if (value.kind !== 'image-diff') throw new Error('the query answers an image diff')
  expect(value.old).toBe(undefined)
})

it('an image-diff whose old side reports no size is answered one-sided', async () => {
  const script = imageScript({ size: okResult('not-a-size\n') })
  const res = await ask(script, { kind: 'image-diff', path: 'a.png', base: 'staged' })
  const value = succeeded(res).value
  if (value.kind !== 'image-diff') throw new Error('the query answers an image diff')
  expect(value.old).toBe(undefined)
})

it('an image-diff whose old side is over the byte cap is reported too large', async () => {
  const script = imageScript({ size: okResult('4096\n') })
  const res = await ask(script, { kind: 'image-diff', path: 'a.png', base: 'staged' }, configWith({ maxBytes: 8 }))
  const value = succeeded(res).value
  if (value.kind !== 'image-diff') throw new Error('the query answers an image diff')
  expect(value.tooLarge).toBe(true)
})

it('an image-diff whose blob cannot be unpacked is answered one-sided', async () => {
  const script = imageScript({ unpack: errorResult('fatal: bad object\n', 128) })
  const res = await ask(script, { kind: 'image-diff', path: 'a.png', base: 'staged' })
  const value = succeeded(res).value
  if (value.kind !== 'image-diff') throw new Error('the query answers an image diff')
  expect(value.old).toBe(undefined)
})

it('an image-diff whose unpacked name is not a plain file name is answered one-sided', async () => {
  const script = imageScript({ unpack: okResult('../../etc/passwd\n') })
  const res = await ask(script, { kind: 'image-diff', path: 'a.png', base: 'staged' })
  const value = succeeded(res).value
  if (value.kind !== 'image-diff') throw new Error('the query answers an image diff')
  expect(value.old).toBe(undefined)
})

it('an image-diff whose unpacked blob cannot be read is answered one-sided', async () => {
  const dir = tempDir('gp-query-edges-image-unreadable-')
  const script = new Script(dir, fsWith({ readFile: async () => { throw new Error('gone') } }))
    .when(invoked('rev-parse', '--verify', '--quiet'), okResult(`${H1}\n`))
    .when(invoked('rev-parse', '--absolute-git-dir'), okResult(`${dir}\n`))
    .when(invoked('cat-file', '-s'), okResult('4\n'))
    .when(invoked('unpack-file'), okResult('tmp-blob\n'))
  const res = await ask(script, { kind: 'image-diff', path: 'a.png', base: 'staged' })
  const value = succeeded(res).value
  if (value.kind !== 'image-diff') throw new Error('the query answers an image diff')
  expect(value.old).toBe(undefined)
})

it('an image-diff whose unpacked blob grew past the cap is reported too large', async () => {
  const dir = tempDir('gp-query-edges-image-grew-')
  const script = new Script(dir, fsWith({ readFile: async () => Buffer.alloc(64, 1) }))
    .when(invoked('rev-parse', '--verify', '--quiet'), okResult(`${H1}\n`))
    .when(invoked('rev-parse', '--absolute-git-dir'), okResult(`${dir}\n`))
    .when(invoked('cat-file', '-s'), okResult('4\n'))
    .when(invoked('unpack-file'), okResult('tmp-blob\n'))
  const res = await ask(script, { kind: 'image-diff', path: 'a.png', base: 'staged' }, configWith({ maxBytes: 8 }))
  const value = succeeded(res).value
  if (value.kind !== 'image-diff') throw new Error('the query answers an image diff')
  expect(value.tooLarge).toBe(true)
})

it('an image-diff of an absent worktree side is answered with no new side', async () => {
  const dir = tempDir('gp-query-edges-image-absent-')
  const script = new Script(dir).when(invoked('rev-parse', '--verify', '--quiet'), errorResult('', 1))
  const res = await ask(script, { kind: 'image-diff', path: 'a.png', base: 'worktree' })
  const value = succeeded(res).value
  if (value.kind !== 'image-diff') throw new Error('the query answers an image diff')
  expect(value.old).toBe(undefined)
  expect(value.new).toBe(undefined)
})

it('an image-diff of a path outside the browse root is answered with no new side', async () => {
  const dir = tempDir('gp-query-edges-image-outside-')
  const elsewhere = tempDir('gp-query-edges-image-elsewhere-')
  writeFileIn(elsewhere, 'a.png', Buffer.from('PNG'))
  const script = new Script(dir, fsWith({
    realpath: async path => path === join(dir, 'a.png') ? join(elsewhere, 'a.png') : realpath(path),
  })).when(invoked('rev-parse', '--verify', '--quiet'), errorResult('', 1))
  const res = await ask(script, { kind: 'image-diff', path: 'a.png', base: 'worktree' })
  const value = succeeded(res).value
  if (value.kind !== 'image-diff') throw new Error('the query answers an image diff')
  expect(value.new).toBe(undefined)
})

it('an image-diff of a worktree entry that is neither file nor directory is answered with no new side', async () => {
  const dir = tempDir('gp-query-edges-image-fifo-')
  writeFileIn(dir, 'a.png', Buffer.from('PNG'))
  const script = new Script(dir, fsWith({
    stat: async () => ({ mtimeMs: 0, size: 4, mode: 0o10644, isDirectory: () => false, isFile: () => false }),
  })).when(invoked('rev-parse', '--verify', '--quiet'), errorResult('', 1))
  const res = await ask(script, { kind: 'image-diff', path: 'a.png', base: 'worktree' })
  const value = succeeded(res).value
  if (value.kind !== 'image-diff') throw new Error('the query answers an image diff')
  expect(value.new).toBe(undefined)
})

it('an image-diff of a worktree side whose stat fails is answered with no new side', async () => {
  const dir = tempDir('gp-query-edges-image-stat-')
  writeFileIn(dir, 'a.png', Buffer.from('PNG'))
  const script = new Script(dir, fsWith({ stat: async () => { throw new Error('gone') } }))
    .when(invoked('rev-parse', '--verify', '--quiet'), errorResult('', 1))
  const res = await ask(script, { kind: 'image-diff', path: 'a.png', base: 'worktree' })
  const value = succeeded(res).value
  if (value.kind !== 'image-diff') throw new Error('the query answers an image diff')
  expect(value.new).toBe(undefined)
})

it('an image-diff whose object id is not an id is answered with no sides', async () => {
  const script = rooted().when(invoked('rev-parse', '--verify', '--quiet'), okResult('not-an-object-id\n'))
  const res = await ask(script, { kind: 'image-diff', path: 'a.png', base: 'staged' })
  const value = succeeded(res).value
  if (value.kind !== 'image-diff') throw new Error('the query answers an image diff')
  expect(value.old).toBe(undefined)
  expect(value.new).toBe(undefined)
})

it('an image-diff of an over-cap worktree picture is reported too large', async () => {
  const dir = tempDir('gp-query-edges-image-worktree-cap-')
  writeFileIn(dir, 'a.png', Buffer.from('PNGPNG'))
  const script = new Script(dir).when(invoked('rev-parse', '--verify', '--quiet'), errorResult('', 1))
  const res = await ask(script, { kind: 'image-diff', path: 'a.png', base: 'worktree' }, configWith({ maxBytes: 4 }))
  const value = succeeded(res).value
  if (value.kind !== 'image-diff') throw new Error('the query answers an image diff')
  expect(value.tooLarge).toBe(true)
})

it('an image-diff whose worktree picture grew past the cap is reported too large', async () => {
  const dir = tempDir('gp-query-edges-image-worktree-grew-')
  writeFileIn(dir, 'a.png', Buffer.from('PNG'))
  const script = new Script(dir, fsWith({
    stat: statOf(4, 'file'),
    readFile: async () => Buffer.alloc(64, 1),
  })).when(invoked('rev-parse', '--verify', '--quiet'), errorResult('', 1))
  const res = await ask(script, { kind: 'image-diff', path: 'a.png', base: 'worktree' }, configWith({ maxBytes: 4 }))
  const value = succeeded(res).value
  if (value.kind !== 'image-diff') throw new Error('the query answers an image diff')
  expect(value.tooLarge).toBe(true)
})

it('an image-diff of a staged index the repository does not carry is answered with no sides', async () => {
  const script = rooted().when(invoked('rev-parse', '--verify', '--quiet'), errorResult('', 1))
  const res = await ask(script, { kind: 'image-diff', path: 'a.png', base: 'staged' })
  const value = succeeded(res).value
  if (value.kind !== 'image-diff') throw new Error('the query answers an image diff')
  expect(value.old).toBe(undefined)
  expect(value.new).toBe(undefined)
})

it('an unpacked blob whose cleanup cannot be removed still serves the picture', async () => {
  const dir = tempDir('gp-query-edges-image-rm-')
  const script = new Script(dir, fsWith({
    readFile: async () => Buffer.from('PNG'),
    remove: async () => { throw new Error('locked') },
  }))
    .when(invoked('rev-parse', '--verify', '--quiet'), okResult(`${H1}\n`))
    .when(invoked('rev-parse', '--absolute-git-dir'), okResult(`${dir}\n`))
    .when(invoked('cat-file', '-s'), okResult('4\n'))
    .when(invoked('unpack-file'), okResult('tmp-blob\n'))
  const res = await ask(script, { kind: 'image-diff', path: 'a.png', base: 'staged' })
  const value = succeeded(res).value
  if (value.kind !== 'image-diff') throw new Error('the query answers an image diff')
  expect(value.old, 'a failed cleanup must not fail the picture').toBe('data:image/png;base64,UE5H')
})

// ── dir-list ───────────────────────────────────────────────────────────────

/** A `dir-list` request for one directory, asking for the package projection. */
function listOf (script: Script, path: string, config: GitPanelConfig = DEFAULT_CONFIG): Promise<GitQueryResponse> {
  return runQuery(script.deps(), config, { sessionId: SID, query: { kind: 'dir-list', path, packages: true } })
}

it('a directory that cannot be read is answered as a git error', async () => {
  const dir = tempDir('gp-query-edges-readdir-')
  mkdirIn(dir, 'sub')
  const script = new Script(dir, fsWith({ readdir: async () => { throw new Error('EACCES') } }))
  const res = await listOf(script, 'sub')
  expect(failed(res).error.code).toBe('git-error')
  expect(failed(res).error.message).toBe('EACCES')
})

it('a directory read that fails with a non-Error names the failure generically', async () => {
  const dir = tempDir('gp-query-edges-readdir-str-')
  mkdirIn(dir, 'sub')
  const script = new Script(dir, fsWith({ readdir: async () => { throw 'readdir broke' } }))
  const res = await listOf(script, 'sub')
  expect(failed(res).error.code).toBe('git-error')
  expect(failed(res).error.message).toBe('readdir failed')
})

it('a file read of a path that is gone reports it not found', async () => {
  const dir = tempDir('gp-query-edges-content-gone-')
  const res = await runQuery(new Script(dir).deps(), DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'file-content', path: 'gone.txt' } })
  expect(failed(res).error.code).toBe('file-not-found')
})

it('a file read of a path that resolves outside the root is refused', async () => {
  const dir = tempDir('gp-query-edges-content-outside-')
  const elsewhere = tempDir('gp-query-edges-content-elsewhere-')
  writeFileIn(elsewhere, 'a.txt', 'body\n')
  const script = new Script(dir, fsWith({
    realpath: async path => path === join(dir, 'a.txt') ? join(elsewhere, 'a.txt') : realpath(path),
  }))
  const res = await runQuery(script.deps(), DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'file-content', path: 'a.txt' } })
  expect(failed(res).error.code).toBe('invalid-path')
})

it('a file read of a draft reload aimed at another root is refused', async () => {
  const dir = tempDir('gp-query-edges-content-root-')
  writeFileIn(dir, 'a.txt', 'body\n')
  const res = await runQuery(new Script(dir).deps(), DEFAULT_CONFIG, {
    sessionId: SID,
    query: { kind: 'file-content', path: 'a.txt', expectedRoot: join(dir, 'other') },
  })
  expect(failed(res).error.code).toBe('invalid-repo')
})

it('a file read whose stat fails for a missing file reports it not found', async () => {
  const dir = tempDir('gp-query-edges-content-stat-gone-')
  writeFileIn(dir, 'a.txt', 'body\n')
  const script = new Script(dir, fsWith({ stat: async () => { throw Object.assign(new Error('gone'), { code: 'ENOENT' }) } }))
  const res = await runQuery(script.deps(), DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'file-content', path: 'a.txt' } })
  expect(failed(res).error.code).toBe('file-not-found')
})

it('a file read whose stat fails for another reason reports a git error', async () => {
  const dir = tempDir('gp-query-edges-content-stat-denied-')
  writeFileIn(dir, 'a.txt', 'body\n')
  const script = new Script(dir, fsWith({ stat: async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }) } }))
  const res = await runQuery(script.deps(), DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'file-content', path: 'a.txt' } })
  expect(failed(res).error.code).toBe('git-error')
  expect(failed(res).error.message).toBe('denied')
})

it('a file read whose stat fails with a non-Error names the failure generically', async () => {
  const dir = tempDir('gp-query-edges-content-stat-str-')
  writeFileIn(dir, 'a.txt', 'body\n')
  const script = new Script(dir, fsWith({ stat: async () => { throw 'stat broke' } }))
  const res = await runQuery(script.deps(), DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'file-content', path: 'a.txt' } })
  expect(failed(res).error.code).toBe('git-error')
  expect(failed(res).error.message).toBe('stat failed')
})

it('a file read whose bytes cannot be read for a missing file reports it not found', async () => {
  const dir = tempDir('gp-query-edges-content-read-gone-')
  writeFileIn(dir, 'a.txt', 'body\n')
  const script = new Script(dir, fsWith({ readFile: async () => { throw Object.assign(new Error('gone'), { code: 'ENOENT' }) } }))
  const res = await runQuery(script.deps(), DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'file-content', path: 'a.txt' } })
  expect(failed(res).error.code).toBe('file-not-found')
})

it('a file read whose bytes cannot be read for another reason reports a git error', async () => {
  const dir = tempDir('gp-query-edges-content-read-denied-')
  writeFileIn(dir, 'a.txt', 'body\n')
  const script = new Script(dir, fsWith({ readFile: async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }) } }))
  const res = await runQuery(script.deps(), DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'file-content', path: 'a.txt' } })
  expect(failed(res).error.code).toBe('git-error')
  expect(failed(res).error.message).toBe('denied')
})

it('a file read whose bytes cannot be read with a non-Error names the failure generically', async () => {
  const dir = tempDir('gp-query-edges-content-read-str-')
  writeFileIn(dir, 'a.txt', 'body\n')
  const script = new Script(dir, fsWith({ readFile: async () => { throw 'read broke' } }))
  const res = await runQuery(script.deps(), DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'file-content', path: 'a.txt' } })
  expect(failed(res).error.code).toBe('git-error')
  expect(failed(res).error.message).toBe('read failed')
})

it('a picture that grew past the image cap while being read is reported too large', async () => {
  const dir = tempDir('gp-query-edges-content-grow-')
  writeFileIn(dir, 'a.png', Buffer.from('PNG'))
  const script = new Script(dir, fsWith({ stat: statOf(4, 'file'), readFile: async () => Buffer.alloc(64, 1) }))
  const res = await runQuery(script.deps(), configWith({ maxBytes: 8 }), { sessionId: SID, query: { kind: 'file-content', path: 'a.png' } })
  const value = succeeded(res).value
  if (value.kind !== 'file-content') throw new Error('the query answers file content')
  expect(value.tooLarge).toBe(true)
})

it('a listing whose entries cannot be sized still names each one', async () => {
  const dir = tempDir('gp-query-edges-size-')
  writeFileIn(dir, 'a.txt', 'body\n')
  mkdirIn(dir, 'sub')
  const script = new Script(dir, fsWith({ stat: async () => { throw new Error('gone') } }))
    .when(invoked('check-ignore'), okResult(''))
  const res = await listOf(script, '')
  const value = succeeded(res).value
  if (value.kind !== 'dir-list') throw new Error('the query answers a listing')
  expect(value.entries.map(entry => [entry.name, entry.dir, entry.size])).toEqual([['sub', true, undefined], ['a.txt', false, undefined]])
})

it('a directory with no src child keeps the physical tree', async () => {
  const dir = tempDir('gp-query-edges-nosrc-')
  mkdirIn(dir, 'lib')
  const res = await listOf(new Script(dir).when(invoked('check-ignore'), okResult('')), '')
  const value = succeeded(res).value
  if (value.kind !== 'dir-list') throw new Error('the query answers a listing')
  expect(value.entries.map(entry => entry.name)).toEqual(['lib'])
})

it('a src directory git ignores is left where git puts it', async () => {
  const dir = tempDir('gp-query-edges-ignored-src-')
  mkdirIn(dir, 'src/main/java')
  const script = new Script(dir).when(invoked('check-ignore'), okResult('src\0'))
  const res = await listOf(script, '')
  const value = succeeded(res).value
  if (value.kind !== 'dir-list') throw new Error('the query answers a listing')
  expect(value.entries.map(entry => entry.name), 'the projection stands down').toEqual(['src'])
})

it('a src directory that resolves outside the root keeps the physical tree', async () => {
  const dir = tempDir('gp-query-edges-src-outside-')
  mkdirIn(dir, 'src/main/java')
  const script = new Script(dir, fsWith({
    realpath: async (path) => {
      if (path === join(dir, 'src')) throw new Error('outside')
      return realpath(path)
    },
  })).when(invoked('check-ignore'), okResult(''))
  const res = await listOf(script, '')
  const value = succeeded(res).value
  if (value.kind !== 'dir-list') throw new Error('the query answers a listing')
  expect(value.entries.map(entry => entry.name)).toEqual(['src'])
})

it('a src directory that cannot be read keeps the physical tree', async () => {
  const dir = tempDir('gp-query-edges-src-unreadable-')
  mkdirIn(dir, 'src/main/java')
  const script = new Script(dir, fsWith({
    readdir: async (path) => {
      if (path === join(dir, 'src')) throw new Error('EACCES')
      return (await realReaddir(path))
    },
  })).when(invoked('check-ignore'), okResult(''))
  const res = await listOf(script, '')
  const value = succeeded(res).value
  if (value.kind !== 'dir-list') throw new Error('the query answers a listing')
  expect(value.entries.map(entry => entry.name)).toEqual(['src'])
})

it('a source set that resolves outside the root keeps the physical tree', async () => {
  const dir = tempDir('gp-query-edges-set-outside-')
  mkdirIn(dir, 'src/main/java')
  const script = new Script(dir, fsWith({
    realpath: async (path) => {
      if (path === join(dir, 'src', 'main')) throw new Error('outside')
      return realpath(path)
    },
  })).when(invoked('check-ignore'), okResult(''))
  const res = await listOf(script, '')
  const value = succeeded(res).value
  if (value.kind !== 'dir-list') throw new Error('the query answers a listing')
  expect(value.entries.map(entry => entry.name)).toEqual(['src'])
})

it('a source set that cannot be read keeps the physical tree', async () => {
  const dir = tempDir('gp-query-edges-set-unreadable-')
  mkdirIn(dir, 'src/main/java')
  const script = new Script(dir, fsWith({
    readdir: async (path) => {
      if (path === join(dir, 'src', 'main')) throw new Error('EACCES')
      return (await realReaddir(path))
    },
  })).when(invoked('check-ignore'), okResult(''))
  const res = await listOf(script, '')
  const value = succeeded(res).value
  if (value.kind !== 'dir-list') throw new Error('the query answers a listing')
  expect(value.entries.map(entry => entry.name)).toEqual(['src'])
})

it('a src layout with no conventional source root keeps the physical tree', async () => {
  const dir = tempDir('gp-query-edges-lookalike-')
  mkdirIn(dir, 'src/main/scripts')
  const res = await listOf(new Script(dir).when(invoked('check-ignore'), okResult('')), '')
  const value = succeeded(res).value
  if (value.kind !== 'dir-list') throw new Error('the query answers a listing')
  expect(value.entries.map(entry => entry.name)).toEqual(['src'])
})

it('a projection that would overflow the entry cap keeps the physical tree', async () => {
  const dir = tempDir('gp-query-edges-cap-')
  mkdirIn(dir, 'src/main/java')
  mkdirIn(dir, 'src/main/kotlin')
  const names = [...Array.from({ length: DIR_ENTRY_CAP - 1 }, (_, i) => `entry-${String(i).padStart(4, '0')}`), 'src']
  const script = new Script(dir, fsWith({
    // The listing is synthesized because the fixture is a page exactly at the
    // cap; nothing else about the directory is scripted.
    readdir: async path => path === dir
      ? names.map(name => ({ name, isDirectory: name === 'src' }))
      : realReaddir(path),
  })).when(invoked('check-ignore'), okResult(''))
  const res = await listOf(script, '')
  const value = succeeded(res).value
  if (value.kind !== 'dir-list') throw new Error('the query answers a listing')
  expect(value.entries.length).toBe(DIR_ENTRY_CAP)
  expect(value.entries.some(entry => entry.name === 'src'), 'the projection stood down').toBe(true)
  expect(value.truncated, 'the listing itself was complete').toBe(false)
})

it('a non-repository browse root still lists a directory rather than refusing it', async () => {
  const dir = tempDir('gp-query-edges-norepo-')
  mkdirIn(dir, 'src/main/java')
  const script = new Script(null)
  const res = await runQuery(
    script.deps({ sessions: { liveCwd: () => dir, persistedMeta: async () => undefined } }),
    DEFAULT_CONFIG,
    { sessionId: SID, query: { kind: 'dir-list', path: '', packages: true } },
  )
  const value = succeeded(res).value
  if (value.kind !== 'dir-list') throw new Error('the query answers a listing')
  expect(value.root).toBe(dir)
  expect(value.entries.map(entry => [entry.name, entry.sourceRoot]), 'the projection still runs').toEqual([['src/main/java', true]])
})

it('a package chain folds a single-child run and stops at the first real directory', async () => {
  const dir = tempDir('gp-query-edges-chain-')
  writeFileIn(dir, 'src/main/java/com/example/demo/A.java', 'class A {}\n')
  writeFileIn(dir, 'src/main/java/com/example/demo/B.java', 'class B {}\n')
  const res = await listOf(new Script(dir).when(invoked('check-ignore'), okResult('')), 'src/main/java')
  const value = succeeded(res).value
  if (value.kind !== 'dir-list') throw new Error('the query answers a listing')
  expect(value.entries).toEqual([{ name: 'com', dir: true, chain: { path: 'src/main/java/com/example/demo', label: 'com.example.demo' } }])
})

it('a package chain that cannot be resolved stops at the directory it reached', async () => {
  const dir = tempDir('gp-query-edges-chain-outside-')
  writeFileIn(dir, 'src/main/java/com/example/A.java', 'class A {}\n')
  const script = new Script(dir, fsWith({
    realpath: async (path) => {
      if (path === join(dir, 'src', 'main', 'java', 'com')) throw new Error('outside')
      return realpath(path)
    },
  })).when(invoked('check-ignore'), okResult(''))
  const res = await listOf(script, 'src/main/java')
  const value = succeeded(res).value
  if (value.kind !== 'dir-list') throw new Error('the query answers a listing')
  expect(value.entries).toEqual([{ name: 'com', dir: true }])
})

it('a package chain whose directory cannot be read stops at the directory it reached', async () => {
  const dir = tempDir('gp-query-edges-chain-unreadable-')
  writeFileIn(dir, 'src/main/java/com/example/A.java', 'class A {}\n')
  const script = new Script(dir, fsWith({
    readdir: async (path) => {
      if (path === join(dir, 'src', 'main', 'java', 'com')) throw new Error('EACCES')
      return (await realReaddir(path))
    },
  })).when(invoked('check-ignore'), okResult(''))
  const res = await listOf(script, 'src/main/java')
  const value = succeeded(res).value
  if (value.kind !== 'dir-list') throw new Error('the query answers a listing')
  expect(value.entries).toEqual([{ name: 'com', dir: true }])
})

it('an ignore query batches a deep listing and drops the batches git could not answer', async () => {
  const dir = tempDir('gp-query-edges-ignore-batches-')
  const deep = 'd'.repeat(100)
  mkdirIn(dir, deep)
  // The names are long enough that one batch hits the argv byte ceiling before
  // its count ceiling; they are synthesized because a fixture holding them on
  // disk would pass the platform's own path limit.
  const names = Array.from({ length: 500 }, (_, i) => `${String(i).padStart(3, '0')}${'n'.repeat(196)}`)
  let batches = 0
  const script = new Script(dir, fsWith({
    readdir: async path => path === join(dir, deep)
      ? names.map(name => ({ name, isDirectory: false }))
      : realReaddir(path),
    stat: statOf(1, 'file'),
  })).when(invoked('check-ignore'), () => {
    batches += 1
    if (batches === 2) return errorResult('fatal: bad input\n', 128)
    if (batches === 3) return okResult('', { exitCode: null })
    return okResult('')
  })
  const res = await listOf(script, deep)
  const value = succeeded(res).value
  if (value.kind !== 'dir-list') throw new Error('the query answers a listing')
  expect(value.entries.length).toBe(500)
  expect(batches, 'the byte ceiling split the page into several queries').toBeGreaterThan(1)
})

// ── show, branches, tags, stash, authors, last message ─────────────────────

/** A `show` script: the metadata probe, the name-status probe and the numstat probe. */
function showScript (over: { readonly meta?: Reaction; readonly stat?: Reaction; readonly numstat?: Reaction } = {}): Script {
  return rooted()
    .when(invoked('show', '-s'), over.meta ?? okResult(`${H1}\x1f${H1.slice(0, 7)}\x1fsubject\x1fTester\x1f2020-01-01T00:00:00+00:00\x1fbody`))
    .when(invoked('show', '--name-status'), over.stat ?? okResult(''))
    .when(invoked('show', '--numstat'), over.numstat ?? okResult(''))
}

it('a commit metadata probe that cannot be spawned answers git-unavailable', async () => {
  const script = showScript({ meta: () => { throw new Error('spawn git ENOENT') } })
  expect(failed(await ask(script, { kind: 'show', ref: 'HEAD' })).error.code).toBe('git-unavailable')
})

it('a commit metadata probe that fails with no stderr names the ref it could not read', async () => {
  const script = showScript({ meta: errorResult('', 128) })
  expect(failed(await ask(script, { kind: 'show', ref: 'HEAD' })).error.message).toBe('unknown ref')
})

it('a commit metadata probe that was cancelled or timed out says which', async () => {
  const cancelled = showScript({ meta: cancelledResult() })
  expect(failed(await ask(cancelled, { kind: 'show', ref: 'HEAD' })).error.code).toBe('cancelled')
  const timedOut = showScript({ meta: timedOutResult() })
  expect(failed(await ask(timedOut, { kind: 'show', ref: 'HEAD' })).error.code).toBe('timeout')
})

it('a metadata record with no usable fields answers a bodyless commit', async () => {
  const script = showScript({ meta: okResult('only\x1f') })
  const res = await ask(script, { kind: 'show', ref: 'HEAD' })
  const value = succeeded(res).value
  if (value.kind !== 'show') throw new Error('the query answers a commit')
  expect(value.commit).toBe(null)
  expect(value.body).toBe('')
})

it('a commit whose metadata and file list both lose their heads is reported partial', async () => {
  const script = showScript({ stat: lossyResult('M\0a.txt\0'), numstat: lossyResult('1\t1\ta.txt\n') })
  const res = await ask(script, { kind: 'show', ref: 'HEAD' })
  const value = succeeded(res).value
  if (value.kind !== 'show') throw new Error('the query answers a commit')
  expect(value.truncated).toBe(true)
  expect(value.stats).toEqual([])
  expect(value.commit?.hash).toBe(H1)
})

it('branches reports the default branch a remote HEAD symbolises', async () => {
  const script = rooted()
    .when(invoked('for-each-ref', '--sort=-committerdate', 'refs/heads'), okResult('main\0abc1234\0\0refs/heads/main\0\0refs/remotes/origin/main\n'))
    .when(invoked('for-each-ref', '--sort=-committerdate', 'refs/remotes'), okResult(''))
    .when(invoked('symbolic-ref'), okResult('main\n'))
    .when(invoked('for-each-ref', 'refs/remotes'), okResult([
      'plain\0refs/remotes/origin/main',
      'origin/HEAD\0refs/heads/main',
      'origin/HEAD\0refs/remotes/other/main',
      'origin/HEAD\0refs/remotes/origin/',
      'origin/HEAD\0refs/remotes/origin/main',
    ].join('\n') + '\n'))
  const res = await ask(script, { kind: 'branches' })
  const value = succeeded(res).value
  if (value.kind !== 'branches') throw new Error('the query answers a branch list')
  expect(value.current).toBe('main')
  expect(value.defaultBranch).toBe('main')
  expect(value.local.map(branch => branch.name)).toEqual(['main'])
})

it('branches survives every probe failing and reports no default branch', async () => {
  const script = rooted()
    .when(invoked('for-each-ref', '--sort=-committerdate', 'refs/heads'), errorResult('fatal\n', 128))
    .when(invoked('for-each-ref', '--sort=-committerdate', 'refs/remotes'), errorResult('fatal\n', 128))
    .when(invoked('symbolic-ref'), errorResult('fatal: ref HEAD is not a symbolic ref\n', 128))
    .when(invoked('for-each-ref', 'refs/remotes'), errorResult('fatal\n', 128))
  const res = await ask(script, { kind: 'branches' })
  const value = succeeded(res).value
  if (value.kind !== 'branches') throw new Error('the query answers a branch list')
  expect(value.current).toBe(null)
  expect(value.defaultBranch).toBe(null)
  expect(value.local).toEqual([])
  expect(value.remote).toEqual([])
})

it('a symbolic HEAD that names nothing reports a detached checkout', async () => {
  const script = rooted()
    .when(invoked('for-each-ref', '--sort=-committerdate', 'refs/heads'), okResult(''))
    .when(invoked('for-each-ref', '--sort=-committerdate', 'refs/remotes'), okResult(''))
    .when(invoked('symbolic-ref'), okResult('\n'))
    .when(invoked('for-each-ref', 'refs/remotes'), okResult(''))
  const res = await ask(script, { kind: 'branches' })
  const value = succeeded(res).value
  if (value.kind !== 'branches') throw new Error('the query answers a branch list')
  expect(value.current).toBe(null)
})

it('a tag listing git refuses is answered as no tags', async () => {
  const script = rooted().when(invoked('for-each-ref', 'refs/tags'), errorResult('fatal\n', 128))
  const res = await ask(script, { kind: 'tags' })
  const value = succeeded(res).value
  if (value.kind !== 'tags') throw new Error('the query answers a tag list')
  expect(value.tags).toEqual([])
})

it('a stash listing git refuses is answered as no entries', async () => {
  const script = rooted().when(invoked('stash', 'list'), errorResult('fatal\n', 128))
  const res = await ask(script, { kind: 'stash-list' })
  const value = succeeded(res).value
  if (value.kind !== 'stash-list') throw new Error('the query answers a stash list')
  expect(value.entries).toEqual([])
})

it('authors are de-duplicated, trimmed and sorted', async () => {
  const script = rooted().when(invoked('log', '--format=%an'), okResult('Bob\nAlice\nBob\n\n  Carol  \n'))
  const res = await ask(script, { kind: 'authors' })
  const value = succeeded(res).value
  if (value.kind !== 'authors') throw new Error('the query answers an author list')
  expect(value.authors).toEqual(['Alice', 'Bob', 'Carol'])
})

it('an author listing git refuses is answered as no authors', async () => {
  const script = rooted().when(invoked('log', '--format=%an'), errorResult('fatal\n', 128))
  const res = await ask(script, { kind: 'authors' })
  const value = succeeded(res).value
  if (value.kind !== 'authors') throw new Error('the query answers an author list')
  expect(value.authors).toEqual([])
})

it('a last-commit read git refuses is answered as no message', async () => {
  const script = rooted().when(invoked('log', '-1'), errorResult('fatal\n', 128))
  const res = await ask(script, { kind: 'last-commit-message' })
  const value = succeeded(res).value
  if (value.kind !== 'last-commit-message') throw new Error('the query answers a message')
  expect(value.message).toBe('')
})

// ── pull and push previews ─────────────────────────────────────────────────

it('a pull preview with nothing to pull still reports the measured change set', async () => {
  const script = rooted()
    .when(invoked('rev-list', 'HEAD..@{upstream}'), okResult('0\n'))
    .when(invoked('diff', '--numstat'), okResult('1\t2\ta.txt\n'))
  const res = await ask(script, { kind: 'pull-preview' })
  const value = succeeded(res).value
  if (value.kind !== 'pull-preview') throw new Error('the query answers a pull preview')
  expect(value).toEqual({ kind: 'pull-preview', hasUpstream: true, commits: 0, files: 1, insertions: 1, deletions: 2 })
})

it('a pull preview whose diffstat cannot be spawned answers git-unavailable', async () => {
  const script = rooted()
    .when(invoked('rev-list', 'HEAD..@{upstream}'), okResult('1\n'))
    .when(invoked('diff', '--numstat'), () => { throw new Error('spawn git ENOENT') })
  expect(failed(await ask(script, { kind: 'pull-preview' })).error.code).toBe('git-unavailable')
})

it('a pull preview whose diffstat fails with no stderr says the diffstat failed', async () => {
  const script = rooted()
    .when(invoked('rev-list', 'HEAD..@{upstream}'), okResult('1\n'))
    .when(invoked('diff', '--numstat'), errorResult('', 128))
  expect(failed(await ask(script, { kind: 'pull-preview' })).error.message).toBe('diffstat failed')
})

it('a push preview with nothing to push still reports the measured change set', async () => {
  const script = rooted()
    .when(invoked('rev-list', '@{upstream}..HEAD'), okResult('0\n'))
    .when(invoked('diff', '--numstat'), okResult('1\t2\ta.txt\n'))
  const res = await ask(script, { kind: 'push-preview' })
  const value = succeeded(res).value
  if (value.kind !== 'push-preview') throw new Error('the query answers a push preview')
  expect(value).toEqual({ kind: 'push-preview', hasUpstream: true, commits: 0, files: 1, insertions: 1, deletions: 2 })
})

it('a push preview whose diffstat cannot be spawned answers git-unavailable', async () => {
  const script = rooted()
    .when(invoked('rev-list', '@{upstream}..HEAD'), okResult('1\n'))
    .when(invoked('diff', '--numstat'), () => { throw new Error('spawn git ENOENT') })
  expect(failed(await ask(script, { kind: 'push-preview' })).error.code).toBe('git-unavailable')
})

it('a push preview whose diffstat fails with no stderr says the diffstat failed', async () => {
  const script = rooted()
    .when(invoked('rev-list', '@{upstream}..HEAD'), okResult('1\n'))
    .when(invoked('diff', '--numstat'), errorResult('', 128))
  expect(failed(await ask(script, { kind: 'push-preview' })).error.message).toBe('diffstat failed')
})

it('a worktree-stats read of a repository that vanished between resolutions fails', async () => {
  const dir = tempDir('gp-query-edges-stats-')
  let probes = 0
  const script = new Script(dir).when(invoked('rev-parse', '--show-toplevel'), () => {
    probes += 1
    return probes === 1 ? okResult(`${dir}\n`) : errorResult('fatal: not a git repository (or any of the parent directories): .git\n', 128)
  })
  const res = await ask(script, { kind: 'worktree-stats' }, DEFAULT_CONFIG, { repo: '' })
  expect(failed(res).error.code).toBe('git-error')
  expect(failed(res).error.message).toBe('snapshot failed')
})

// ── the shared read helpers ────────────────────────────────────────────────

it('hasGitSegment names git metadata in either separator style and either case', () => {
  expect(hasGitSegment('.git')).toBe(true)
  expect(hasGitSegment('sub/.GIT/config')).toBe(true)
  expect(hasGitSegment('sub\\.git\\config')).toBe(true)
  expect(hasGitSegment('git/config')).toBe(false)
  expect(hasGitSegment('.gitignore')).toBe(false)
})

it('countLines counts a trailing newline as a terminator, not a further line', () => {
  expect(countLines('')).toBe(0)
  expect(countLines('a')).toBe(1)
  expect(countLines('a\n')).toBe(1)
  expect(countLines('a\nb')).toBe(2)
})

it('isInsideRoot places a path at the filesystem root, outside the root, or missing', async () => {
  const dir = tempDir('gp-query-edges-inside-')
  const other = tempDir('gp-query-edges-inside-other-')
  writeFileIn(other, 'x', 'body\n')
  // The filesystem root's realpath already ends in a separator, so its prefix
  // is itself rather than itself plus one; a scripted face states that without
  // depending on which drive the suite runs from.
  const atRoot = fsWith({ realpath: async () => `${dir}${sep}` })
  expect(await isInsideRoot(fsDeps(atRoot), `${dir}${sep}`, `${dir}${sep}`), 'a root that ends in a separator').toBe('inside')
  expect(await isInsideRoot(fsDeps(createFsDeps()), dir, dir), 'the root itself').toBe('inside')
  expect(await isInsideRoot(fsDeps(createFsDeps()), dir, join(other, 'x')), 'a path outside').toBe('outside')
  expect(await isInsideRoot(fsDeps(createFsDeps()), dir, join(dir, 'gone')), 'a path that is gone').toBe('missing')
  const denied = fsWith({ realpath: async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }) } })
  expect(await isInsideRoot(fsDeps(denied), dir, join(dir, 'x')), 'a probe that failed for another reason').toBe('outside')
})

it('resolveInsideRoot refuses a root that is not already its own realpath', async () => {
  const dir = tempDir('gp-query-edges-canonical-')
  const res = await resolveInsideRoot(fsDeps(createFsDeps()), `${dir}${sep}.`, dir, false, true)
  expect(res.state).toBe('outside')
})

it('editFieldsFor reports nothing when the realpath probe fails', async () => {
  const dir = tempDir('gp-query-edges-edit-realpath-')
  writeFileIn(dir, 'notes.md', 'body\n')
  const deps = fsDeps(fsWith({ realpath: async () => { throw new Error('denied') } }))
  expect(await editFieldsFor(deps, DEFAULT_CONFIG, join(dir, 'notes.md'), 'notes.md', Buffer.from('body\n'))).toEqual({})
})

it('editFieldsFor refuses a name whose realpath is not itself editable', async () => {
  const dir = tempDir('gp-query-edges-edit-link-')
  writeFileIn(dir, 'run.sh', 'echo hi\n')
  const fields = await editFieldsFor(fsDeps(createFsDeps()), DEFAULT_CONFIG, join(dir, 'run.sh'), 'notes.md', Buffer.from('body\n'))
  expect(fields).toEqual({})
})

it('editFieldsFor withholds the edit offer from a file this process cannot write', async () => {
  const dir = tempDir('gp-query-edges-edit-readonly-')
  writeFileIn(dir, 'notes.md', 'body\n')
  const deps = fsDeps(fsWith({ writable: async () => false }))
  const fields = await editFieldsFor(deps, DEFAULT_CONFIG, join(dir, 'notes.md'), 'notes.md', Buffer.from('body\n'))
  expect(fields.sha256).toBeDefined()
  expect(fields.edit).toEqual({ ok: false, reason: 'read-only' })
})

it('editFieldsFor reports the hash and the encoding facts of an editable file', async () => {
  const dir = tempDir('gp-query-edges-edit-ok-')
  writeFileIn(dir, 'notes.md', 'body\n')
  const fields = await editFieldsFor(fsDeps(createFsDeps()), DEFAULT_CONFIG, join(dir, 'notes.md'), 'notes.md', Buffer.from('body\n'))
  expect(fields.sha256, 'the hash covers the bytes the preview would send').toBe(sha256Hex(Buffer.from('body\n')))
  expect(fields.edit).toEqual({ ok: true, eol: 'lf', bom: false })
})
