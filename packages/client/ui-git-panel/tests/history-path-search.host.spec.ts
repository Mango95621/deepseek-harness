/** History path substring filtering through the production query and GitRunner. */
import './tmp-ceiling.ts'
import { afterAll, expect, it, vi } from 'vitest'

// Fixture repositories are built by real git subprocesses, so one case can take
// far longer than the 5 s default. The upstream runner set no limit at all.
vi.setConfig({ testTimeout: 60_000 })

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DEFAULT_CONFIG, runQuery } from '../src/host/index.ts'
import { createFsDeps } from '../src/host/fs-deps.ts'
import type { SnapshotDeps } from '../src/host/core.ts'
import type { GitRunner, GitRunResult } from '../src/host/git.ts'
import { failed, succeeded } from './result-helpers.ts'
import { HISTORY_PATH_SEARCH_MAX_LENGTH, isHistoryFiltered } from '../src/types.ts'
import type { GitQueryResponse, GitQueryResult } from '../src/types.ts'
import { historyPathspec, validateHistoryPathSearch } from '../src/host/validate.ts'
import { gitRunner } from './git-fixture.host.ts'

/** The `history` member of a query response — every helper here asks for one. */
type HistoryResult = Extract<GitQueryResult, { kind: 'history' }>

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) {
    expect(dir.startsWith(realpathSync.native(tmpdir()) + '/') || dirname(dir) === realpathSync.native(tmpdir())).toBeTruthy()
    rmSync(dir, { recursive: true, force: true })
  }
})

function git (dir: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}): string {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, ...extraEnv } }).trim()
}

function repo (): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'gp-path-search-')))
  dirs.push(dir)
  git(dir, ['init', '-q', '-b', 'main'])
  git(dir, ['config', 'user.email', 'tester@example.invalid'])
  git(dir, ['config', 'user.name', 'Tester'])
  git(dir, ['config', 'commit.gpgsign', 'false'])
  git(dir, ['config', 'core.autocrlf', 'false'])
  return dir
}

function file (dir: string, path: string, content = path): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true })
  writeFileSync(join(dir, path), content)
}

function commit (dir: string, subject: string, extraEnv?: NodeJS.ProcessEnv): string {
  git(dir, ['add', '-A'])
  git(dir, ['commit', '--allow-empty', '-qm', subject], extraEnv)
  return git(dir, ['rev-parse', 'HEAD'])
}

function depsAt (dir: string): SnapshotDeps {
  return { run: gitRunner(), fs: createFsDeps(), sessions: { liveCwd: () => dir, persistedMeta: async () => undefined } }
}

function query (deps: SnapshotDeps, extra: Record<string, unknown> = {}): Promise<GitQueryResponse> {
  return runQuery(deps, DEFAULT_CONFIG, { sessionId: 'path-search-session', query: { kind: 'history', limit: 100, skip: 0, ...extra } })
}

async function history (dir: string, extra: Record<string, unknown> = {}, deps: SnapshotDeps = depsAt(dir)): Promise<HistoryResult> {
  const res = await query(deps, extra)
  expect(res.ok, JSON.stringify(res)).toBe(true)
  const value = succeeded(res).value
  if (value.kind !== 'history') throw new Error(`expected a history result, got ${value.kind}`)
  expect(value.pathSearchSupported).toBe(true)
  return value
}

const subjects = (value: HistoryResult): string[] => value.commits.map(c => c.subject)
const hashes = (value: HistoryResult): string[] => value.commits.map(c => c.hash)

function spy (
  dir: string,
  change: (argv: readonly string[], result: GitRunResult) => GitRunResult = (_argv, result) => result,
): { calls: string[][]; deps: SnapshotDeps } {
  const base = depsAt(dir)
  const calls: string[][] = []
  return {
    calls,
    deps: { ...base, run: { run: async (argv: readonly string[], opts: Parameters<GitRunner['run']>[1]): Promise<GitRunResult> => {
      calls.push([...argv])
      return change(argv, await base.run.run(argv, opts))
    } } },
  }
}

it('path text validation caps raw code units, rejects controls/types, and trims spaces', () => {
  expect(HISTORY_PATH_SEARCH_MAX_LENGTH).toBe(1024)
  expect(validateHistoryPathSearch(undefined)).toEqual({ ok: true, value: '' })
  expect(validateHistoryPathSearch('  中 文  ')).toEqual({ ok: true, value: '中 文' })
  expect(validateHistoryPathSearch('x'.repeat(1024)).ok).toBe(true)
  for (const input of [null, 42, false, [], {}, 'x'.repeat(1025), ' '.repeat(1025), '\0', '\nword', 'word\t', 'a\x7fb', 'a\x85b']) {
    expect(validateHistoryPathSearch(input).ok, JSON.stringify(input)).toBe(false)
  }
  expect(isHistoryFiltered({})).toBe(false)
  expect(isHistoryFiltered({ search: 'abcdef1', author: 'nobody' })).toBe(false)
  expect(isHistoryFiltered({ pathSearch: 'abcdef1' })).toBe(true)
  expect(isHistoryFiltered({ pathSearch: '   ' })).toBe(false)
  expect(isHistoryFiltered({ pathSearch: ' ', author: ' ' })).toBe(true)
  expect(historyPathspec('a*b?[id]\\')).toBe(':(top,icase)*a\\*b\\?\\[id\\]\\\\*')
  expect(historyPathspec(':(exclude)--output=x')).toBe(':(top,icase)*:(exclude)--output=x*')
  // Escaping can grow the result past the raw cap (metachar at the 1024 boundary);
  // the spec accepts it: it only reaches git as a post-`--` pathspec.
  const boundary = `${'a'.repeat(1023)}*`
  expect(validateHistoryPathSearch(boundary).ok).toBe(true)
  expect(historyPathspec(boundary)).toBe(`:(top,icase)*${'a'.repeat(1023)}\\**`)
  expect(historyPathspec(boundary).length).toBe(1039)
})

it('root/deep filenames, intermediate directories, slash fragments, case and spaces match', async () => {
  const dir = repo()
  const expected = []
  for (const path of ['OrderService.php', 'app/services/order/Create.php', 'src/host/queries.ts', 'deep/OrderService.php', '文档/中 文.txt']) {
    file(dir, path)
    expected.push(commit(dir, path))
  }
  expect(hashes(await history(dir, { pathSearch: 'orderservice' }))).toEqual([expected[3], expected[0]])
  expect(subjects(await history(dir, { pathSearch: ' services/order/ ' }))).toEqual(['app/services/order/Create.php'])
  expect(subjects(await history(dir, { pathSearch: 'host' }))).toEqual(['src/host/queries.ts'])
  expect(subjects(await history(dir, { pathSearch: '中 文' }))).toEqual(['文档/中 文.txt'])
  expect(subjects(await history(dir, { pathSearch: '.PHP' }))).toEqual(['deep/OrderService.php', 'app/services/order/Create.php', 'OrderService.php'])
})

it('special path input remains literal and cannot inject pathspec magic or output options', async (ctx) => {
  const dir = repo()
  const cases: Array<[string, string, string]> = [
    ['[id]', 'app/[id]/page.tsx', 'app/i/page.tsx'],
    ['a*b', 'docs/a*b.txt', 'docs/axxb.txt'],
    ['a?b', 'docs/a?b.txt', 'docs/acb.txt'],
    ['back\\slash', 'docs/back\\slash.txt', 'docs/backslash.txt'],
    [':(exclude)', 'docs/:(exclude).txt', 'docs/exclude.txt'],
    ['--output=marker', 'docs/--output=marker.txt', 'docs/ordinary.txt'],
    ['[!a]', 'docs/[!a].txt', 'docs/z.txt'],
    ['end]', 'docs/end].txt', 'docs/end.txt'],
    ['[open', 'docs/[open.txt', 'docs/open.txt'],
  ]
  for (const [keyword, target, decoy] of cases) {
    await (async () => {
      // Windows forbids these actual names; all inputs still exercise the query.
      const supported = process.platform !== 'win32' || !/[\\:*?]/.test(target)
      if (!supported) {
        const value = await history(dir, { pathSearch: keyword })
        expect(value.commits).toEqual([])
        ctx.annotate('filesystem cannot create this name; query safety still verified')
        return
      }
      file(dir, target)
      commit(dir, target)
      file(dir, decoy)
      commit(dir, decoy)
      expect(subjects(await history(dir, { pathSearch: keyword }))).toEqual([target])
    })
  }
  const value = await history(dir, { pathSearch: '--output=../marker' })
  expect(value.total).toBe(0)
  expect(existsSync(join(dir, 'marker'))).toBe(false)
})

it('production GitRunner keeps write paths literal while history can use controlled patterns', async () => {
  const dir = repo()
  file(dir, 'app/[id].txt', 'literal')
  file(dir, 'app/i.txt', 'decoy')
  const result = await gitRunner().run(['git', 'add', '--', 'app/[id].txt'], { cwd: dir })
  expect(result.exitCode, result.stderr).toBe(0)
  expect(git(dir, ['diff', '--cached', '--name-only'])).toBe('app/[id].txt')
  git(dir, ['commit', '-qm', 'literal path'])
  expect(subjects(await history(dir, { pathSearch: '[id]' }))).toEqual(['literal path'])
})

it('empty, whitespace, empty repository, missing ref and no-match responses declare capability', async () => {
  const dir = repo()
  for (const filter of [{}, { pathSearch: 'file' }]) {
    const value = await history(dir, filter)
    expect(value.commits).toEqual([])
    expect(value.total).toBe(0)
  }
  file(dir, 'file.txt')
  commit(dir, 'a commit')
  // A missing ref inside a populated repository: the empty page must come from
  // the unknown revision, not from every walk finding nothing anyway.
  const missing = await history(dir, { ref: 'absent', pathSearch: 'file' })
  expect(missing.commits).toEqual([])
  expect(missing.total).toBe(0)
  for (const pathSearch of ['', '   ']) {
    const value = await history(dir, { pathSearch })
    expect(subjects(value)).toEqual(['a commit'])
    expect('topology' in value).toBe(false)
  }
  const empty = await history(dir, { pathSearch: 'absent' })
  expect(empty.total).toBe(0)
  expect(empty.topology).toEqual([])
})

it('invalid input and mutually exclusive searches fail before hash jump', async () => {
  const dir = repo()
  commit(dir, 'root')
  const { deps, calls } = spy(dir)
  for (const pathSearch of [null, 42, {}, '\0', '\n', '\x7f', 'x'.repeat(1025)]) {
    const res = failed(await query(deps, { search: 'abcdef1', pathSearch }))
    expect(res.ok).toBe(false)
    expect(res.error.code).toBe('invalid-name')
  }
  for (const search of [null, 42, {}, 'abcdef1', 'message']) {
    const res = failed(await query(deps, { search, pathSearch: 'file' }))
    expect(res.ok).toBe(false)
    expect(res.error.code).toBe('invalid-name')
  }
  expect(calls.some(argv => argv.includes('log') || argv.includes('--count'))).toBe(false)
})

it('hex-shaped paths are filters while message hash jump and regex retain their behavior', async () => {
  const dir = repo()
  file(dir, 'src/abcdef1.ts')
  const first = commit(dir, 'initial work')
  file(dir, 'other.txt')
  commit(dir, 'other work')
  const path = await history(dir, { pathSearch: 'abcdef1', author: 'Nobody' })
  expect(path.total).toBe(0)
  expect(hashes(await history(dir, { pathSearch: 'abcdef1', search: '  ' }))).toEqual([first])
  const jump = await history(dir, { search: first.slice(0, 7), pathSearch: ' ', author: 'Nobody', since: '2999-01-01', ref: 'missing' })
  expect(hashes(jump)).toEqual([first])
  expect(jump.total).toBe(-1)
  expect('topology' in jump).toBe(false)
  const probe = spy(dir)
  const counted = await history(dir, { search: first.slice(0, 7) }, probe.deps)
  expect(hashes(counted)).toEqual([first])
  expect(counted.total).toBe(-1)
  expect(probe.calls.filter(argv => argv.includes('--count')).length, 'a hash jump skips the total walk').toBe(0)
  expect(subjects(await history(dir, { search: 'INITIAL.*WORK' }))).toEqual(['initial work'])
})

it('path search combines ref, author and since while visible refs include other branches', async () => {
  const dir = repo()
  const dated = (name: string, date: string): NodeJS.ProcessEnv =>
    ({ GIT_AUTHOR_NAME: name, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date })
  file(dir, 'src/find-me.ts', 'old')
  commit(dir, 'old Alice', dated('Alice', '2020-01-01T12:00:00Z'))
  file(dir, 'src/find-me.ts', 'Bob')
  commit(dir, 'new Bob', dated('Bob', '2021-01-01T12:00:00Z'))
  git(dir, ['checkout', '-qb', 'feature'])
  file(dir, 'src/find-me.ts', 'Alice')
  const feature = commit(dir, 'new Alice', dated('Alice', '2022-01-01T12:00:00Z'))
  git(dir, ['checkout', '-q', 'main'])
  expect(hashes(await history(dir, { pathSearch: 'find-me', author: 'Alice', since: '2020-06-01', ref: 'feature' }))).toEqual([feature])
  expect((await history(dir, { pathSearch: 'find-me', author: 'Alice', since: '2020-06-01', ref: 'main' })).total).toBe(0)
  expect((await history(dir, { pathSearch: 'find-me', author: 'Nobody' })).total).toBe(0)
  expect((await history(dir, { pathSearch: 'find-me' })).total).toBe(3)
})

it('deleted paths remain searchable and renamed names do not follow older names', async () => {
  const dir = repo()
  file(dir, 'old-name.txt', 'stable content')
  const added = commit(dir, 'add old')
  git(dir, ['mv', 'old-name.txt', 'new-name.txt'])
  const renamed = commit(dir, 'rename')
  git(dir, ['rm', '-q', 'new-name.txt'])
  const deleted = commit(dir, 'delete new')
  expect(hashes(await history(dir, { pathSearch: 'new-name' }))).toEqual([deleted, renamed])
  expect(hashes(await history(dir, { pathSearch: 'old-name' }))).toEqual([renamed, added])
})

it('more than one hundred path matches paginate without gaps and use identical count filters', async () => {
  const dir = repo()
  const expected = []
  for (let i = 0; i < 105; i++) {
    file(dir, 'src/needle.txt', String(i))
    expected.unshift(commit(dir, `match ${i}`))
  }
  const { deps, calls } = spy(dir)
  const a = await history(dir, { pathSearch: 'needle', limit: 100 }, deps)
  const b = await history(dir, { pathSearch: 'needle', limit: 100, skip: 100 }, deps)
  expect(a.total).toBe(105)
  expect(b.total).toBe(105)
  expect([...hashes(a), ...hashes(b)]).toEqual(expected)
  expect(new Set([...hashes(a), ...hashes(b)]).size).toBe(105)
  const logs = calls.filter(a => a[1] === 'log')
  const counts = calls.filter(a => a.includes('--count'))
  expect(logs.length).toBe(2)
  expect(counts.length).toBe(2)
  for (let i = 0; i < logs.length; i++) {
    expect(logs[i]!.slice(7)).toEqual(counts[i]!.slice(3))
    expect(logs[i]!.slice(-2)).toEqual(['--', ':(top,icase)*needle*'])
  }
  const walks = calls.filter(a => a.includes('--parents'))
  expect(walks.length).toBe(2)
  expect(walks.every(a => !a.includes(':(top,icase)*needle*'))).toBeTruthy()
})

it('default merge simplification preserves raw parents and bounded topology without restoring hidden rows', async () => {
  const dir = repo()
  file(dir, 'target.txt', 'base\n')
  const root = commit(dir, 'root')
  git(dir, ['checkout', '-qb', 'feature'])
  file(dir, 'target.txt', 'feature\n')
  const feature = commit(dir, 'feature target')
  git(dir, ['checkout', '-q', 'main'])
  file(dir, 'unrelated.txt')
  const hidden = commit(dir, 'hidden interval')
  git(dir, ['merge', '--no-ff', '-qm', 'clean merge', 'feature'])
  const cleanMerge = git(dir, ['rev-parse', 'HEAD'])
  const clean = await history(dir, { pathSearch: 'target', ref: 'main' })
  expect(hashes(clean)).toEqual([feature, root])
  expect(hashes(clean).includes(cleanMerge)).toBe(false)
  expect(clean.total, 'the count walk simplifies history the same way the page does').toBe(hashes(clean).length)

  git(dir, ['checkout', '-qb', 'conflict'])
  file(dir, 'target.txt', 'side\n')
  const side = commit(dir, 'side target')
  git(dir, ['checkout', '-q', 'main'])
  file(dir, 'target.txt', 'main\n')
  const main = commit(dir, 'main target')
  expect(() => git(dir, ['merge', '--no-ff', '-qm', 'conflict merge', 'conflict'])).toThrow(/Command failed/)
  file(dir, 'target.txt', 'resolution\n')
  const resolved = commit(dir, 'resolved merge')
  const result = await history(dir, { pathSearch: 'target', ref: 'main' })
  expect(hashes(result)).toEqual([resolved, side, main, feature, root])
  expect(result.total).toBe(hashes(result).length)
  expect(result.total).toBe(5)
  const rows = new Map(result.commits.map(c => [c.hash, c.parents]))
  expect(rows.get(resolved)).toEqual([main, side])
  expect(rows.get(main)).toEqual([cleanMerge])
  const ancestors = result.topology
  if (ancestors === undefined) throw new Error('expected topology for a filtered page')
  const topology = new Map(ancestors.map(n => [n.hash, n.parents]))
  expect(topology.get(cleanMerge)).toEqual([hidden, feature])
  expect(topology.get(hidden)).toEqual([root])
  for (const c of result.commits) {
    const raw = git(dir, ['show', '-s', '--format=%P', c.hash]).split(' ').filter(Boolean)
    expect(c.parents).toEqual(raw)
    expect(topology.get(c.hash)).toEqual(raw)
  }
  const indices = new Map<string, number>(hashes(result).map((h, i): [string, number] => [h, i]))
  for (const c of result.commits) {
    for (const p of c.parents) {
      if (!indices.has(p)) continue
      const own = indices.get(c.hash), parent = indices.get(p)
      if (own === undefined || parent === undefined) throw new Error('expected both commits in the index')
      expect(own < parent).toBeTruthy()
    }
  }
})

it('inherited GIT_*PATHSPECS cannot turn the generated pattern into a silent empty page', async () => {
  const dir = repo()
  file(dir, 'src/needle.ts')
  const sha = commit(dir, 'add needle')
  const names = ['GIT_LITERAL_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_GLOB_PATHSPECS']
  const saved: Record<string, string | undefined> =
    Object.fromEntries(names.map((name): [string, string | undefined] => [name, process.env[name]]))
  try {
    for (const name of names) process.env[name] = '1'
    for (const pathSearch of ['needle', 'src/needle']) {
      expect(hashes(await history(dir, { pathSearch })), pathSearch).toEqual([sha])
    }
  } finally {
    for (const name of names) {
      if (saved[name] === undefined) Reflect.deleteProperty(process.env, name)
      else process.env[name] = saved[name]
    }
  }
})

it('list timeout/cancel/lossy failures remain failures and topology failures only degrade ancestry', async () => {
  const dir = repo()
  file(dir, 'target.txt')
  commit(dir, 'target')
  for (const flags of [{ timedOut: true }, { cancelled: true }, { stdoutLossy: true }]) {
    const probe = spy(dir, (argv, value) => argv[1] === 'log' ? { ...value, ...flags } : value)
    const res = failed(await query(probe.deps, { pathSearch: 'target' }))
    expect(res.ok).toBe(false)
    expect(res.error.code).toBe(flags.timedOut ? 'timeout' : flags.cancelled ? 'cancelled' : 'git-error')
  }
  const probe = spy(dir, (argv, value) => argv.includes('--parents') ? { ...value, timedOut: true } : value)
  const value = await history(dir, { pathSearch: 'target' }, probe.deps)
  expect(subjects(value)).toEqual(['target'])
  expect(value.topology).toEqual([])
})
