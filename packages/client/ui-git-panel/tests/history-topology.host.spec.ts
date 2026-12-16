/**
 * Host topology tests: the bounded raw-ancestry walk behind a filtered history
 * page. Pure parsing, fake-runner failure paths (the walk must never cost the
 * history page), and real git through runQuery — a filter that hides an
 * interval and one that hides a merge.
 */
import { afterAll, beforeAll, expect, it, vi } from 'vitest'

// Fixture repositories are built by real git subprocesses, so one case can take
// far longer than the 5 s default. The upstream runner set no limit at all.
vi.setConfig({ testTimeout: 60_000 })

import './tmp-ceiling.ts'
import { runGit } from './git-fixture.ts'
import { spawn as nodeSpawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { realpath, readFile, readdir, rm, stat, lstat, readlink } from 'node:fs/promises'
import { parseGraphNodes, walkHistoryTopology, HISTORY_TOPOLOGY_LIMIT, HISTORY_TOPOLOGY_MAX_BYTES } from '../src/host/history-topology.ts'
import { runQuery, createGitRunner, DEFAULT_CONFIG } from '../src/host/index.ts'
import { succeeded } from './result-helpers.ts'
import { tailReader } from './subprocess-double.ts'
import type { SubprocessOutcome } from '@deepseek-ai/dsh-subprocess'
import type { SnapshotDeps } from '../src/host/core.ts'
import type { GitRunner, GitRunResult, SubprocessLike } from '../src/host/git.ts'
import type { GitGraphNode, GitQuery, GitQueryRequest, GitQueryResponse, GitQueryResult } from '../src/types.ts'

const H1 = 'a'.repeat(40)
const H2 = 'b'.repeat(40)
const H3 = 'c'.repeat(40)
const H4 = 'd'.repeat(40)

// ── parsing ───────────────────────────────────────────────────────────────

it('parseGraphNodes reads hash + parents per line, de-duplicating by hash', () => {
  expect(parseGraphNodes(`${H1} ${H2} ${H3}\n${H2} ${H4}\n${H4}\n`)).toEqual([
    { hash: H1, parents: [H2, H3] },
    { hash: H2, parents: [H4] },
    { hash: H4, parents: [] },
  ])
})

it('parseGraphNodes accepts sha256-length ids', () => {
  const a = 'a'.repeat(64)
  const b = 'b'.repeat(64)
  expect(parseGraphNodes(`${a} ${b}\n`)).toEqual([{ hash: a, parents: [b] }])
})

it('parseGraphNodes returns [] for an empty walk', () => {
  expect(parseGraphNodes('')).toEqual([])
  expect(parseGraphNodes('\n\n')).toEqual([])
})

it('parseGraphNodes rejects a malformed line rather than inventing a root', () => {
  // A truncated hash, a junk parent, and a short-hex line must all fail loudly:
  // a partial walk is not a complete ancestry, and a truncated line must never
  // read as a parentless root.
  expect(parseGraphNodes('deadbeef\n')).toBe(null)
  expect(parseGraphNodes(`${H1} zzzz\n`)).toBe(null)
  expect(parseGraphNodes(`${H1} ${H2}\nnothex\n`)).toBe(null)
  expect(parseGraphNodes(`${H1} ${H2.slice(0, 39)}\n`)).toBe(null)
})

it('parseGraphNodes rejects a capture with no trailing newline', () => {
  // git terminates every line, so a missing final \n means the read was cut —
  // and a cut that lands exactly on a 40-char hash would otherwise read as a
  // valid parentless root.
  expect(parseGraphNodes(H1), 'a lone 40-char hash is a cut, not a root').toBe(null)
  expect(parseGraphNodes(`${H1} ${H2}`), 'a cut right after a parent hash').toBe(null)
  expect(parseGraphNodes(`${H1} ${H2.slice(0, 20)}`), 'a cut mid-parent').toBe(null)
  // The same content, properly terminated, is accepted.
  expect(parseGraphNodes(`${H1}\n`)).toEqual([{ hash: H1, parents: [] }])
})

it('parseGraphNodes enforces the node and byte budgets at the entry', () => {
  const node = (i: number): string => `${i.toString(16).padStart(40, '0')}\n`
  const many = (n: number): string => Array.from({ length: n }, (_, i) => node(i)).join('')
  expect(parseGraphNodes(many(HISTORY_TOPOLOGY_LIMIT))!.length, 'exactly at the node cap is fine').toBe(HISTORY_TOPOLOGY_LIMIT)
  expect(parseGraphNodes(many(HISTORY_TOPOLOGY_LIMIT + 1)), 'one line over the cap is rejected').toBe(null)
  // A byte-over-budget capture is rejected even when its line count is small:
  // one octopus commit can carry an enormous parent list.
  const octopus = `${H1} ${Array.from({ length: 60000 }, () => H2).join(' ')}\n`
  expect(Buffer.byteLength(octopus, 'utf8') > HISTORY_TOPOLOGY_MAX_BYTES, 'fixture is over the byte cap').toBeTruthy()
  expect(parseGraphNodes(octopus)).toBe(null)
})

// ── the walk itself (fake runner) ─────────────────────────────────────────

/** One runner invocation a case inspects: the argv it was given and its options. */
interface RecordedRun {
  readonly argv: string[]
  readonly opts: Parameters<GitRunner['run']>[1]
}

const okRun = (stdout: string): GitRunResult => ({ exitCode: 0, stdout, stderr: '', timedOut: false, cancelled: false, stdoutLossy: false })

/** A runner answering `result` to every command, recording what it was asked. */
function fakeRunner (result: GitRunResult): { calls: RecordedRun[]; runner: GitRunner } {
  const calls: RecordedRun[] = []
  return {
    calls,
    runner: { run: async (argv, opts) => { calls.push({ argv: [...argv], opts }); return result } },
  }
}

it('walkHistoryTopology asks for one bounded, unfiltered parent walk', async () => {
  const fake = fakeRunner(okRun(`${H1} ${H2}\n${H2}\n`))
  const nodes = await walkHistoryTopology(fake.runner, '/repo', [H1])
  expect(nodes).toEqual([{ hash: H1, parents: [H2] }, { hash: H2, parents: [] }])
  expect(fake.calls[0]!.argv).toEqual([
    'git', 'rev-list', '--parents', `--max-count=${HISTORY_TOPOLOGY_LIMIT}`, '--end-of-options', H1,
  ])
  expect(fake.calls[0]!.opts.cwd).toBe('/repo')
  // No filter may ride along: the whole point is the ancestry the page hid.
  for (const flag of ['--grep=', '--author=', '--since=', '--branches', '--remotes', '--tags', 'HEAD', '--topo-order']) {
    expect(fake.calls[0]!.argv.some(a => a === flag || a.startsWith(flag)), `no ${flag}`).toBe(false)
  }
})

it('walkHistoryTopology degrades to [] on every failure path', async () => {
  const cases = {
    'non-zero exit': okRun(''),
    'timeout': { ...okRun(`${H1}\n`), timedOut: true },
    'cancel': { ...okRun(`${H1}\n`), cancelled: true },
    'lossy output': { ...okRun(`${H1}\n`), stdoutLossy: true },
    'malformed output': okRun('not-a-hash\n'),
  }
  for (const [label, result] of Object.entries(cases)) {
    const fake = fakeRunner({ ...result, ...(label === 'non-zero exit' ? { exitCode: 1 } : {}) })
    expect(await walkHistoryTopology(fake.runner, '/repo', [H1]), label).toEqual([])
  }
  const throwing: GitRunner = { run: async () => { throw new Error('spawn git ENOENT') } }
  expect(await walkHistoryTopology(throwing, '/repo', [H1]), 'spawn throw').toEqual([])
})

it('walkHistoryTopology never passes an invalid seed as argv', async () => {
  const fake = fakeRunner(okRun(`${H1}\n`))
  expect(await walkHistoryTopology(fake.runner, '/repo', ['deadbeef', 'HEAD', ''])).toEqual([])
  expect(fake.calls.length, 'no command for unusable seeds').toBe(0)
  // A mixed list keeps only the full hashes.
  expect(await walkHistoryTopology(fake.runner, '/repo', ['nope', H2])).toEqual([{ hash: H1, parents: [] }])
  expect(fake.calls[0]!.argv.slice(-1)).toEqual([H2])
})

// ── real git through runQuery ─────────────────────────────────────────────

let repo: string
const SID = 'topology-session'

const subprocess: SubprocessLike = {
  spawn (spec) {
    const child = nodeSpawn(spec.argv[0]!, spec.argv.slice(1), { cwd: spec.cwd })
    if (typeof spec.stdio.stdin === 'object') child.stdin.end(spec.stdio.stdin.data)
    else child.stdin.end()
    let out = ''
    let err = ''
    child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString() })
    child.stderr.on('data', (chunk: Buffer) => { err += chunk.toString() })
    const done = new Promise<SubprocessOutcome>((resolve, reject) => {
      child.on('error', reject)
      child.on('close', (code, signal) => resolve({ exitCode: code, signal }))
    })
    return {
      done,
      collected: {
        stdout: tailReader(() => ({ text: out, lossy: false })),
        stderr: tailReader(() => ({ text: err, lossy: false })),
      },
    }
  },
}


/** Host deps over a real repository; the history reads reach the run and fs faces only. */
function depsAt (dir: string): SnapshotDeps {
  return {
    run: createGitRunner(subprocess, DEFAULT_CONFIG.timeoutMs, DEFAULT_CONFIG.maxBytes),
    fs: {
      realpath, stat: p => stat(p), readFile: p => readFile(p), lstat: p => lstat(p),
      symlinkTarget: async (p) => {
        try { return (await lstat(p)).isSymbolicLink() ? await readlink(p) : null } catch { return null }
      },
      readdir: async p => (await readdir(p, { withFileTypes: true })).map(e => ({ name: e.name, isDirectory: e.isDirectory() })),
      remove: p => rm(p, { force: true }),
      // The history query never writes; these complete the face it is declared against.
      writeExclusive: async (): Promise<never> => { throw new Error('this spec only reads history') },
      rename: async (): Promise<never> => { throw new Error('this spec only reads history') },
      unlink: async (): Promise<never> => { throw new Error('this spec only reads history') },
      writable: async (): Promise<never> => { throw new Error('this spec only reads history') },
    },
    sessions: { liveCwd: () => dir, persistedMeta: async () => undefined },
  }
}

/** deps whose runner records every argv, so "no extra command" is provable. */
function spyDeps (dir: string): { calls: string[][]; deps: SnapshotDeps } {
  const base = depsAt(dir)
  const calls: string[][] = []
  return {
    calls,
    deps: { ...base, run: { run: (argv, opts) => { calls.push([...argv]); return base.run.run(argv, opts) } } },
  }
}

/** The history filter fields a case varies; the page window stays fixed. */
type HistoryExtra = Partial<Omit<Extract<GitQuery, { kind: 'history' }>, 'kind' | 'limit' | 'skip'>>

const historyQuery = (extra: HistoryExtra): GitQueryRequest => ({ sessionId: SID, query: { kind: 'history', limit: 50, skip: 0, ...extra } })
const topologyCalls = (calls: string[][]): string[][] => calls.filter(argv => argv.includes('rev-list') && argv.includes('--parents'))

/** The history payload of a query response. */
type HistoryPage = Extract<GitQueryResult, { kind: 'history' }>

/** The history payload of a response whose `ok` the case has asserted. */
function historyPage (res: GitQueryResponse): HistoryPage {
  const value = succeeded(res).value
  if (value.kind !== 'history') throw new Error('the query answers a history page')
  return value
}

/** The auxiliary ancestry a filtered page carries; its cases assert the field is there. */
function topologyOf (page: HistoryPage): readonly GitGraphNode[] {
  if (page.topology === undefined) throw new Error('the filtered page carries no topology')
  return page.topology
}

beforeAll(async () => {
  repo = mkdtempSync(join(tmpdir(), 'gp-topology-'))
  await runGit(repo, ['init', '-q'])
  await runGit(repo, ['config', 'user.email', 't@t.co'])
  await runGit(repo, ['config', 'user.name', 'Tester'])
  await runGit(repo, ['commit', '--allow-empty', '-qm', 'root'])
  await runGit(repo, ['commit', '--allow-empty', '-qm', 'hidden interval'])
  await runGit(repo, ['checkout', '-q', '-b', 'feat'])
  await runGit(repo, ['commit', '--allow-empty', '-qm', 'feat work'])
  await runGit(repo, ['checkout', '-q', '-'])
  await runGit(repo, ['commit', '--allow-empty', '-qm', 'main work'])
  await runGit(repo, ['merge', '--no-ff', '-q', '-m', 'merge feat', 'feat'])
})

afterAll(() => { rmSync(repo, { recursive: true, force: true }) })

it('a filter hiding an interval still yields its real ancestry', async () => {
  const { deps, calls } = spyDeps(repo)
  const res = await runQuery(deps, DEFAULT_CONFIG, historyQuery({ search: 'main work' }))
  expect(res.ok).toBe(true)
  const value = historyPage(res)
  const topology = topologyOf(value)
  expect(value.commits.length).toBe(1)
  expect(value.commits[0]!.subject).toBe('main work')
  expect(Array.isArray(topology), 'filtered page carries topology').toBeTruthy()
  const byHash = new Map(topology.map(n => [n.hash, n.parents]))
  // The page hid 'hidden interval' and 'root'; the walk must still recover them.
  expect(byHash.size, 'page commit + two hidden ancestors').toBe(3)
  for (const node of topology) {
    expect(node.hash.length).toBe(40)
    for (const parent of node.parents) expect(byHash.has(parent), 'every parent is present').toBe(true)
  }
  expect(topology.filter(n => n.parents.length === 0).length, 'exactly one true root').toBe(1)
  expect(topologyCalls(calls).length, 'exactly one auxiliary walk').toBe(1)
})

it('a filter hiding a merge recovers both of its parents', async () => {
  const res = await runQuery(depsAt(repo), DEFAULT_CONFIG, historyQuery({ search: 'merge feat' }))
  expect(res.ok).toBe(true)
  const value = historyPage(res)
  const merge = value.commits.find(c => c.subject === 'merge feat')
  expect(merge !== undefined, 'the merge is on the filtered page').toBeTruthy()
  expect(merge!.parents.length, 'the merge really has two parents').toBe(2)
  const byHash = new Map(topologyOf(value).map(n => [n.hash, n.parents]))
  expect(byHash.get(merge!.hash), 'the merge keeps both parents').toEqual(merge!.parents)
  for (const parent of merge!.parents) expect(byHash.has(parent), 'both merge parents recovered').toBe(true)
})

it('an unfiltered history issues no auxiliary walk and omits the field', async () => {
  const { deps, calls } = spyDeps(repo)
  const res = await runQuery(deps, DEFAULT_CONFIG, historyQuery({}))
  expect(res.ok).toBe(true)
  expect('topology' in historyPage(res), 'unfiltered page has no topology field').toBe(false)
  expect(topologyCalls(calls).length, 'no extra command when nothing is filtered').toBe(0)
})

it('a ref-only filter is not an effective filter', async () => {
  const { deps, calls } = spyDeps(repo)
  const res = await runQuery(deps, DEFAULT_CONFIG, historyQuery({ ref: 'HEAD' }))
  expect(res.ok).toBe(true)
  expect('topology' in historyPage(res)).toBe(false)
  expect(topologyCalls(calls).length).toBe(0)
})

it('a hash jump starts at the revision, ignores filters, and walks nothing extra', async () => {
  const probe = spyDeps(repo)
  const all = await runQuery(probe.deps, DEFAULT_CONFIG, historyQuery({}))
  const target = historyPage(all).commits.find(c => c.subject === 'merge feat')
  expect(target !== undefined, 'the merge is in the fixture history').toBeTruthy()

  const { deps, calls } = spyDeps(repo)
  // A jump is not a filtered page: it must ignore author/since (both picked to
  // match nothing if they were applied) and still walk from the revision.
  const res = await runQuery(deps, DEFAULT_CONFIG, historyQuery({
    search: target!.hash.slice(0, 7),
    author: 'nobody@example.invalid',
    since: '2999-01-01',
  }))
  expect(res.ok).toBe(true)
  const value = historyPage(res)
  expect(value.commits[0]!.hash, 'the jump starts at the revision itself').toBe(target!.hash)
  expect(value.commits[0]!.parents, 'the start commit keeps its parents').toEqual(target!.parents)
  expect(value.commits.length > 1, 'a jump continues into the ancestry (existing behaviour)').toBeTruthy()
  expect(value.total, 'a jump has no meaningful total').toBe(-1)
  expect('topology' in value, 'hash jump carries no topology').toBe(false)
  expect(topologyCalls(calls).length, 'no auxiliary walk').toBe(0)
})

it('a whitespace-only author is an effective filter, an empty one is not', async () => {
  // `--author=' '` matches an author line containing a space ("Tester <t@t.co>"),
  // so it is a real filter and must carry topology; only undefined/'' count as
  // absent (the host never pushes an empty --author flag, which git would treat
  // as match-everything).
  const spaced = spyDeps(repo)
  const res = await runQuery(spaced.deps, DEFAULT_CONFIG, historyQuery({ author: ' ' }))
  expect(res.ok).toBe(true)
  const value = historyPage(res)
  expect(value.commits.length > 0, 'the space pattern still matches this fixture').toBeTruthy()
  expect(Array.isArray(value.topology), 'a whitespace author is treated as filtered').toBeTruthy()
  const walks = topologyCalls(spaced.calls)
  expect(walks.length, 'exactly one auxiliary walk').toBe(1)
  expect(walks[0]!.some(a => a.startsWith('--author=')), 'the walk itself stays unfiltered').toBe(false)

  const empty = spyDeps(repo)
  const res2 = await runQuery(empty.deps, DEFAULT_CONFIG, historyQuery({ author: '' }))
  expect(res2.ok).toBe(true)
  expect('topology' in historyPage(res2), 'an empty author is not a filter').toBe(false)
  expect(topologyCalls(empty.calls).length).toBe(0)
})

it('an empty filtered page carries topology:[] and walks nothing', async () => {
  const { deps, calls } = spyDeps(repo)
  const res = await runQuery(deps, DEFAULT_CONFIG, historyQuery({ search: 'no-such-subject-xyz' }))
  expect(res.ok).toBe(true)
  const value = historyPage(res)
  expect(value.commits).toEqual([])
  expect(value.topology, 'filtered empty page still declares the field').toEqual([])
  expect(topologyCalls(calls).length, 'nothing to walk').toBe(0)
})

it('a failing auxiliary walk never costs the filtered history page', async () => {
  const base = depsAt(repo)
  for (const failure of [
    { exitCode: 1, stdout: '', stderr: 'boom', timedOut: false, cancelled: false, stdoutLossy: false },
    { exitCode: 0, stdout: '', stderr: '', timedOut: true, cancelled: false, stdoutLossy: false },
    { exitCode: 0, stdout: 'garbage', stderr: '', timedOut: false, cancelled: false, stdoutLossy: true },
  ]) {
    const deps: SnapshotDeps = {
      ...base,
      run: {
        run: (argv, opts) => (argv.includes('rev-list') && argv.includes('--parents')
          ? Promise.resolve(failure)
          : base.run.run(argv, opts)),
      },
    }
    const res = await runQuery(deps, DEFAULT_CONFIG, historyQuery({ search: 'main work' }))
    expect(res.ok, 'the page survives').toBe(true)
    const value = historyPage(res)
    expect(value.commits.length, 'commits intact').toBe(1)
    expect(value.topology, 'incomplete graph degrades to []').toEqual([])
  }
})
