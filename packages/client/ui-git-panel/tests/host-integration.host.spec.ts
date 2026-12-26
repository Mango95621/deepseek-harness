/**
 * Host integration test: drives the real host endpoints against a throwaway
 * git repository created in a temp dir, using a Node child_process-backed
 * subprocess stand-in that matches the SubprocessLike face.
 *
 * Covers snapshot, worktree-stats, history (graph + refs), branches, diff
 * (tracked + untracked), show, last-commit-message, and a stage→commit round
 * trip. No dsh server is started; nothing outside the temp dir is touched.
 */
import { afterAll, beforeAll, expect, it, vi } from 'vitest'

// Fixture repositories are built by real git subprocesses, so one case can take
// far longer than the 5 s default. The upstream runner set no limit at all.
vi.setConfig({ testTimeout: 60_000 })

import './tmp-ceiling.ts'
import { runGit } from './git-fixture.ts'
import { linkOrSkip } from './fs-helpers.ts'
import { spawn as nodeSpawn, execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { snapshotForSession, runAction, runQuery, createGitRunner, planAction, DEFAULT_CONFIG, normalizeConfig } from '../src/host/index.ts'
import * as plugin from '../src/host/index.ts'
import { createFsDeps } from '../src/host/fs-deps.ts'
import type { GitPanelConfig, SnapshotDeps } from '../src/host/core.ts'
import type { GitRunResult, GitRunner, SubprocessLike } from '../src/host/git.ts'
import { succeeded, failed, type Failed } from './result-helpers.ts'
import type { StandInSpawnInput } from './subprocess-double.ts'
import { spawnArgv, tailReader } from './subprocess-double.ts'
import type { GitAction, GitActionRequest, GitActionResult, GitErrorCode, GitFailure, GitQuery, GitQueryResult, GitSnapshot, GitSnapshotResult } from '../src/types.ts'
import { DIFF_CONTEXT_DEFAULT, DIFF_CONTEXT_MAX, DIFF_EXPAND_CONTEXT, DIFF_COUNT_READ_MAX, FILE_COPY_MAX_BYTES, FILE_LINES_MAX_LINES, FILE_LINES_READ_MAX, MAX_BYTES_LIMITS, REPO_LIMITS } from '../src/types.ts'

let repo: string | undefined
let repoImg: string | undefined
const SID = 'test-session'

/** child_process-backed subprocess service matching SubprocessLike. */
const subprocess = {
  spawn (spec: StandInSpawnInput) {
    // The runner hands git its behaviour-carrying env here (prompts off,
    // optional locks off, literal pathspecs). Dropping it would make every test
    // in this file describe a configuration production never runs.
    const [program, args] = spawnArgv(spec.argv)
    const child = nodeSpawn(program, args, {
      cwd: spec.cwd,
      env: { ...process.env, ...(spec.env ?? {}) },
    })
    const stdin = spec.stdio?.stdin
    if (typeof stdin === 'object') child.stdin.end(stdin.data)
    else child.stdin.end()
    let out = ''
    let err = ''
    child.stdout?.on('data', (d: Buffer) => { out += d })
    child.stderr?.on('data', (d: Buffer) => { err += d })
    const done = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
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
} satisfies SubprocessLike


function depsAt (dir: string): SnapshotDeps {
  return {
    run: createGitRunner(subprocess, DEFAULT_CONFIG.timeoutMs, DEFAULT_CONFIG.maxBytes),
    // The production wiring itself, never a mirror: identical wiring is what
    // makes these tests evidence about the host rather than about a copy.
    fs: createFsDeps(),
    sessions: { liveCwd: () => dir, persistedMeta: async () => undefined },
  }
}

function deps (): SnapshotDeps {
  return depsAt(repo!)
}

/** One query payload, selected by the `kind` discriminant it is read through. */
type QueryPayload<K extends GitQueryResult['kind']> = Extract<GitQueryResult, { kind: K }>

/**
 * A query response whose payload is narrowed to the kind the query asked for.
 * The wire answer is one union for every kind, so a case that reads one kind's
 * fields would otherwise restate that correlation at each field.
 */
type QueryAnswer<K extends GitQueryResult['kind']> =
  | { readonly ok: true; readonly value: QueryPayload<K> }
  | { readonly ok: false; readonly error: { readonly code: GitErrorCode; readonly message?: string } }

/** Whether a query payload carries the discriminant the query asked for. */
function isPayload<K extends GitQueryResult['kind']> (value: GitQueryResult, kind: K): value is QueryPayload<K> {
  return value.kind === kind
}

/**
 * Run one query and narrow the answer to the payload the query asked for.
 * @param deps - host capabilities the query runs against.
 * @param config - the panel config the query reads.
 * @param query - the query to run; its `kind` selects the payload.
 * @returns the host answer, with a successful `value` narrowed to that payload.
 * @throws when a successful response carries another kind's payload.
 */
async function askQuery<K extends GitQuery['kind']> (deps: SnapshotDeps, config: GitPanelConfig, query: GitQuery & { readonly kind: K }): Promise<QueryAnswer<K>> {
  const res = await runQuery(deps, config, { sessionId: SID, query })
  if (!res.ok) return res
  if (!isPayload(res.value, query.kind)) throw new Error(`expected a ${query.kind} query payload`)
  return { ok: true, value: res.value }
}

/**
 * Narrow an action response to the member carrying the post-action snapshot.
 * @param res - the action response whose `ok` the case has already asserted.
 * @throws when the action failed or answered with the tag-push member.
 */
function assertSnapshot (res: GitActionResult): asserts res is Extract<GitActionResult, { readonly snapshot: GitSnapshot }> {
  if (!res.ok || res.kind === 'tag-pushed') throw new Error('expected an action result carrying a snapshot')
}

/**
 * Narrow a snapshot failure to the member carrying one code.
 * @param res - the failure member the case has already asserted `ok: false` on.
 * @param code - the failure code the case asserts.
 * @throws when the failure carries a different code.
 */
function assertFailure<K extends GitFailure['code']> (res: Failed<GitSnapshotResult>, code: K): asserts res is Failed<GitSnapshotResult> & { readonly error: Extract<GitFailure, { code: K }> } {
  if (res.error.code !== code) throw new Error(`expected a ${code} snapshot failure`)
}

/**
 * Validate one raw profile object through the same Standard Schema entry point
 * Cordis calls before `apply`, so a case can see the config the host receives.
 * @param raw - the raw profile config object.
 * @returns the validated config value.
 * @throws when the schema answers asynchronously or rejects the fixture.
 */
function resolvedConfig (raw: unknown): unknown {
  const result = plugin.Config['~standard'].validate(raw)
  if (result instanceof Promise) throw new Error('the plugin config schema validates synchronously')
  if (result.issues !== undefined) throw new Error(`the plugin config schema rejected the fixture: ${result.issues[0]?.message ?? ''}`)
  return result.value
}

beforeAll(async () => {
  repo = mkdtempSync(join(tmpdir(), 'gp-it-'))
  await runGit(repo, ['init', '-q'])
  await runGit(repo, ['config', 'user.email', 't@t.co'])
  await runGit(repo, ['config', 'user.name', 'Tester'])
  await runGit(repo, ['commit', '--allow-empty', '-qm', 'init: first commit'])
  // one committed file with many lines, then modify a middle line + add an
  // untracked file. The long committed body lets the diff-context test show
  // the effect of expand-all (default 3 context lines vs the whole file).
  const { writeFileSync } = await import('node:fs')
  const base = Array.from({ length: 20 }, (_, i) => `line${i + 1}`).join('\n') + '\n'
  writeFileSync(join(repo!, 'a.txt'), base)
  await runGit(repo, ['add', 'a.txt'])
  await runGit(repo, ['commit', '-qm', 'feat: add a'])
  writeFileSync(join(repo!, 'a.txt'), base.replace('line10', 'line10-changed'))
  writeFileSync(join(repo!, 'd.txt'), 'new\n')

  // Image fixture repo: committed png (v1) then a worktree edit (v2) and an
  // untracked png, kept separate so its staged counts never leak into the
  // text-diff tests above.
  repoImg = mkdtempSync(join(tmpdir(), 'gp-img-'))
  await runGit(repoImg!, ['init', '-q'])
  await runGit(repoImg!, ['config', 'user.email', 't@t.co'])
  await runGit(repoImg!, ['config', 'user.name', 'Tester'])
  writeFileSync(join(repoImg!, 'img.png'), Buffer.from('PNG-v1-bytes'))
  writeFileSync(join(repoImg!, 'notes.txt'), 'plain\n')
  // An SVG is served as an image and also carries its markup, so both faces of
  // the preview come from one read; the binary-bodied one proves the markup
  // half is gated on the bytes being text.
  writeFileSync(join(repoImg!, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg">\n  <rect width="10" height="10"/>\n</svg>\n')
  writeFileSync(join(repoImg!, 'blob.svg'), Buffer.from([0x3c, 0x73, 0x76, 0x67, 0x3e, 0x00, 0x3c, 0x2f, 0x73, 0x76, 0x67, 0x3e]))
  await runGit(repoImg!, ['add', '.'])
  await runGit(repoImg!, ['commit', '-qm', 'img v1'])
  writeFileSync(join(repoImg!, 'img.png'), Buffer.from('PNG-v2-bytes'))
  writeFileSync(join(repoImg!, 'img2.png'), Buffer.from('PNG-untracked'))
})

afterAll(() => {
  if (repo) rmSync(repo, { recursive: true, force: true })
  if (repoImg) rmSync(repoImg, { recursive: true, force: true })
})

it('snapshot reports branch, dirty, and the change set', async () => {
  const res = succeeded(await snapshotForSession(deps(), DEFAULT_CONFIG, SID))
  expect(res.ok).toBe(true)
  const s = res.value
  expect(s.checkoutRole, 'the fixture repository is a primary checkout').toBe('main')
  expect(s.dirty).toBe(true)
  expect(s.branch === 'main' || s.branch === 'master').toBeTruthy()
  const paths = s.changes.map(c => c.path).sort()
  expect(paths).toEqual(['a.txt', 'd.txt'])
  expect(s.changes.find(c => c.path === 'd.txt')!.status).toBe('untracked')
  expect(s.showInputPill, 'pill preference defaults to shown').toBe(true)
  expect(s.markerStyle, 'the marker appearance defaults to the capsule').toBe('pill')
  expect(s.stateFingerprint, 'final snapshot carries a SHA-256 business fingerprint').toMatch(/^[0-9a-f]{64}$/)
})

it('snapshot names a linked worktree checkout as such', async () => {
  // The pill must not have to infer this from the path: a worktree added under
  // the repository and one added in a sibling directory look the same to it.
  const dir = mkdtempSync(join(tmpdir(), 'gp-wt-role-'))
  const linked = join(dir, 'linked')
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    await runGit(dir, ['commit', '--allow-empty', '-qm', 'init'])
    await runGit(dir, ['worktree', 'add', '-q', '-b', 'feat/linked', linked])
    const primary = succeeded(await snapshotForSession(depsAt(dir), DEFAULT_CONFIG, SID))
    const worktree = succeeded(await snapshotForSession(depsAt(linked), DEFAULT_CONFIG, SID))
    expect(primary.ok).toBe(true)
    expect(worktree.ok).toBe(true)
    expect(primary.value.checkoutRole).toBe('main')
    expect(worktree.value.checkoutRole).toBe('linked')
    expect(worktree.value.branch).toBe('feat/linked')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('a failed checkout-role probe reuses the last answer instead of flipping the label', async () => {
  // The role is a property of the checkout, not of one poll: a probe that fails
  // must not drop the field, because the marker would flip back to the
  // directory-name shape (and the business fingerprint would change) for a tick.
  const dir = await freshRepo('gp-wt-role-cache-')
  try {
    const deps = { ...depsAt(dir), checkoutRoles: new Map() }
    const first = succeeded(await snapshotForSession(deps, DEFAULT_CONFIG, SID))
    expect(first.ok).toBe(true)
    expect(first.value.checkoutRole).toBe('main')
    const failing = {
      spawn (spec: StandInSpawnInput) {
        const argv = spec.argv ?? []
        if (argv.includes('--git-dir') && argv.includes('--git-common-dir')) throw new Error('spawn git ENOENT')
        return subprocess.spawn(spec)
      },
    } satisfies SubprocessLike
    const broken = { ...deps, run: createGitRunner(failing, DEFAULT_CONFIG.timeoutMs, DEFAULT_CONFIG.maxBytes) }
    const second = succeeded(await snapshotForSession(broken, DEFAULT_CONFIG, SID))
    expect(second.ok).toBe(true)
    expect(second.value.checkoutRole, 'the last answer survives a failed probe').toBe('main')
    expect(second.value.stateFingerprint, 'the transient probe failure does not change the business fingerprint').toBe(first.value.stateFingerprint)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('snapshot carries the source path of a staged rename', async () => {
  // Its own repository: the shared fixture's change set is asserted verbatim by
  // the test above. This also pins the porcelain field order ("new\0old") that
  // the parser reads, against real git output rather than a hand-written string.
  const dir = mkdtempSync(join(tmpdir(), 'gp-rename-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    await writeFile(join(dir, 'old.txt'), 'hello\n')
    await runGit(dir, ['add', 'old.txt'])
    await runGit(dir, ['commit', '-qm', 'init'])
    await runGit(dir, ['mv', 'old.txt', 'renamed.txt'])
    const res = succeeded(await snapshotForSession(depsAt(dir), DEFAULT_CONFIG, SID))
    expect(res.ok).toBe(true)
    const change = res.value.changes[0]!
    expect(change.path).toBe('renamed.txt')
    expect(change.status).toBe('renamed')
    expect(change.staged).toBe(true)
    expect(change.oldPath, 'the rename source rides along for the row to show').toBe('old.txt')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('snapshot business fingerprint is stable in a real unchanged repository and tracks preferences', async () => {
  const first = succeeded(await snapshotForSession(deps(), DEFAULT_CONFIG, SID))
  const second = succeeded(await snapshotForSession(deps(), DEFAULT_CONFIG, SID))
  const hidden = succeeded(await snapshotForSession(deps(), { ...DEFAULT_CONFIG, markerStyle: 'off' }, SID))
  expect(first.ok).toBe(true)
  expect(second.ok).toBe(true)
  expect(hidden.ok).toBe(true)
  expect(first.value.stateFingerprint).toMatch(/^[0-9a-f]{64}$/)
  expect(first.value.stateFingerprint).toBe(second.value.stateFingerprint)
  expect(first.value.stateFingerprint).not.toBe(hidden.value.stateFingerprint)
})

it('markerStyle config flows into the snapshot, normalizes volatile refs and migrates the old switch', async () => {
  // Default capsule; the four appearances pass through; a schemastery volatile
  // ref is unwrapped; an unknown value falls back to the migration result.
  expect(normalizeConfig({}).markerStyle).toBe('pill')
  for (const style of ['off', 'pill', 'color', 'plain']) {
    expect(normalizeConfig({ markerStyle: style }).markerStyle).toBe(style)
    expect(normalizeConfig({ markerStyle: { get: () => style } }).markerStyle).toBe(style)
  }
  expect(normalizeConfig({ markerStyle: 'rainbow' }).markerStyle).toBe('pill')
  // Migration: a profile from before #165 only has the boolean. Off stays off;
  // a missing or true value keeps the capsule default.
  expect(normalizeConfig({ showInputPill: false }).markerStyle).toBe('off')
  expect(normalizeConfig({ showInputPill: true }).markerStyle).toBe('pill')
  expect(normalizeConfig({ showInputPill: { get: () => false } }).markerStyle).toBe('off')
  // An explicit appearance wins over the stale boolean.
  expect(normalizeConfig({ showInputPill: false, markerStyle: 'color' }).markerStyle).toBe('color')
  const hidden = succeeded(await snapshotForSession(deps(), { ...DEFAULT_CONFIG, markerStyle: 'off' }, SID))
  expect(hidden.ok).toBe(true)
  expect(hidden.value.markerStyle).toBe('off')
  expect(hidden.value.showInputPill, 'older clients still read the derived boolean').toBe(false)
  const plain = succeeded(await snapshotForSession(deps(), { ...DEFAULT_CONFIG, markerStyle: 'plain' }, SID))
  expect(plain.ok).toBe(true)
  expect(plain.value.showInputPill).toBe(true)
})

it('a pre-#165 profile is migrated through the real config pipeline', async () => {
  // cordis validates the entry config against `Config` before `apply`, and the
  // validator materializes declared defaults. That is why `markerStyle` has no
  // schema default: only an *absent* value can tell an old profile apart from
  // one that chose the capsule. Feeding the bare object (as the test above
  // does) cannot catch a default sneaking back in, so this one runs the same
  // two steps the host does.
  expect(normalizeConfig(resolvedConfig({})).markerStyle, 'a fresh profile keeps the capsule').toBe('pill')
  expect(normalizeConfig(resolvedConfig({ showInputPill: false })).markerStyle, 'the old off switch survives validation').toBe('off')
  expect(normalizeConfig(resolvedConfig({ markerStyle: 'plain' })).markerStyle).toBe('plain')
  expect(normalizeConfig(resolvedConfig({ showInputPill: false, markerStyle: 'color' })).markerStyle, 'an explicit appearance outranks the stale switch').toBe('color')
  // A later config write must not drop the legacy value, or the migration would
  // silently undo itself after the user edits an unrelated field.
  expect(plugin.Config.simplify(resolvedConfig({})), 'a profile that chose nothing writes nothing').toBe(null)
  const kept = plugin.Config.simplify(resolvedConfig({ showInputPill: false }))
  expect(kept.showInputPill).toBe(false)
  expect(normalizeConfig(kept).markerStyle, 'the migrated off survives a commit round-trip').toBe('off')
})

it('flowEnabled config flows into the snapshot and normalizes volatile refs', async () => {
  // On by default; the switch-off writes false; a volatile ref is unwrapped.
  expect(normalizeConfig({}).flowEnabled).toBe(true)
  expect(normalizeConfig({ flowEnabled: false }).flowEnabled).toBe(false)
  expect(normalizeConfig({ flowEnabled: { get: () => false } }).flowEnabled).toBe(false)
  const off = succeeded(await snapshotForSession(deps(), { ...DEFAULT_CONFIG, flowEnabled: false }, SID))
  expect(off.ok).toBe(true)
  expect(off.value.flowEnabled).toBe(false)
})

it('hideComposer is a client preference: default off, volatile refs unwrapped, absent from the snapshot', async () => {
  // Presentation-only: the client reads it from the settings mirror,
  // so the host normalizes it like placement but never puts it on the wire.
  expect(normalizeConfig({}).hideComposer).toBe(false)
  expect(normalizeConfig({ hideComposer: true }).hideComposer).toBe(true)
  expect(normalizeConfig({ hideComposer: { get: () => true } }).hideComposer).toBe(true)
  expect(normalizeConfig({ hideComposer: 'yes' }).hideComposer).toBe(false)
  expect(normalizeConfig(resolvedConfig({ hideComposer: true })).hideComposer, 'the schema resolves the volatile ref').toBe(true)
  expect(normalizeConfig(resolvedConfig({})).hideComposer, 'absent means off').toBe(false)
  const snap = succeeded(await snapshotForSession(deps(), { ...DEFAULT_CONFIG, hideComposer: true }, SID))
  expect(snap.ok).toBe(true)
  expect('hideComposer' in snap.value, 'the client preference does not ride the snapshot').toBe(false)
})

it('detectCheckouts config flows into the snapshot and normalizes volatile refs', async () => {
  // Default on; explicit off honored; a schemastery volatile ref is unwrapped.
  expect(normalizeConfig({}).detectCheckouts).toBe(true)
  expect(normalizeConfig({ detectCheckouts: false }).detectCheckouts).toBe(false)
  expect(normalizeConfig({ detectCheckouts: { get: () => false } }).detectCheckouts).toBe(false)
  const off = succeeded(await snapshotForSession(deps(), { ...DEFAULT_CONFIG, detectCheckouts: false }, SID))
  expect(off.ok).toBe(true)
  expect(off.value.detectCheckouts).toBe(false)
  // The flag is business state: the client re-answers the repository list when
  // it flips, which only a fingerprint change can trigger.
  expect(off.value.stateFingerprint).not.toBe(succeeded(await snapshotForSession(deps(), DEFAULT_CONFIG, SID)).value.stateFingerprint)
})

it('repoLimit config clamps into REPO_LIMITS and rides the snapshot', async () => {
  // Default; an in-range value honored; out-of-range clamped at both ends; a
  // non-numeric value falls back; a schemastery volatile ref is unwrapped.
  expect(normalizeConfig({}).repoLimit).toBe(REPO_LIMITS.default)
  expect(normalizeConfig({ repoLimit: 80 }).repoLimit).toBe(80)
  expect(normalizeConfig({ repoLimit: 5 }).repoLimit).toBe(REPO_LIMITS.min)
  expect(normalizeConfig({ repoLimit: 500 }).repoLimit).toBe(REPO_LIMITS.max)
  expect(normalizeConfig({ repoLimit: 50.9 }).repoLimit).toBe(50)
  expect(normalizeConfig({ repoLimit: '80' }).repoLimit).toBe(REPO_LIMITS.default)
  expect(normalizeConfig({ repoLimit: { get: () => 70 } }).repoLimit).toBe(70)
  const base = succeeded(await snapshotForSession(deps(), DEFAULT_CONFIG, SID))
  const low = succeeded(await snapshotForSession(deps(), { ...DEFAULT_CONFIG, repoLimit: REPO_LIMITS.min }, SID))
  expect(low.ok).toBe(true)
  expect(low.value.repoLimit).toBe(REPO_LIMITS.min)
  // The ceiling is business state: the client re-answers the repository list
  // when it changes, which only a fingerprint change can trigger.
  expect(low.value.stateFingerprint).not.toBe(base.value.stateFingerprint)
})

it('filesFollowRepo config flows into the snapshot and normalizes volatile refs', async () => {
  // Default off; explicit on honored; a schemastery volatile ref is unwrapped.
  expect(normalizeConfig({}).filesFollowRepo).toBe(false)
  expect(normalizeConfig({ filesFollowRepo: true }).filesFollowRepo).toBe(true)
  expect(normalizeConfig({ filesFollowRepo: { get: () => true } }).filesFollowRepo).toBe(true)
  const base = succeeded(await snapshotForSession(deps(), DEFAULT_CONFIG, SID))
  expect(base.ok).toBe(true)
  expect(base.value.filesFollowRepo).toBe(false)
  const on = succeeded(await snapshotForSession(deps(), { ...DEFAULT_CONFIG, filesFollowRepo: true }, SID))
  expect(on.value.filesFollowRepo).toBe(true)
  // A flip re-arms every session's default on the client, which only a
  // fingerprint change delivers.
  expect(on.value.stateFingerprint).not.toBe(base.value.stateFingerprint)
})

it('collapseReposOnPick config flows into the snapshot and normalizes volatile refs', async () => {
  // Default off; explicit on honored; a schemastery volatile ref is unwrapped.
  expect(normalizeConfig({}).collapseReposOnPick).toBe(false)
  expect(normalizeConfig({ collapseReposOnPick: true }).collapseReposOnPick).toBe(true)
  expect(normalizeConfig({ collapseReposOnPick: { get: () => true } }).collapseReposOnPick).toBe(true)
  const base = succeeded(await snapshotForSession(deps(), DEFAULT_CONFIG, SID))
  expect(base.ok).toBe(true)
  expect(base.value.collapseReposOnPick).toBe(false)
  const on = succeeded(await snapshotForSession(deps(), { ...DEFAULT_CONFIG, collapseReposOnPick: true }, SID))
  expect(on.value.collapseReposOnPick).toBe(true)
})

it('placement config normalizes and unwraps volatile refs', () => {
  // Default all; each known value honored; unknown falls back; volatile ref
  // unwrapped. It is deliberately NOT carried in the snapshot (it is a mount
  // preference, not repo state) — so there is no snapshot assertion here.
  expect(normalizeConfig({}).placement).toBe('all')
  expect(normalizeConfig({ placement: 'all' }).placement).toBe('all')
  expect(normalizeConfig({ placement: 'tab' }).placement).toBe('tab')
  expect(normalizeConfig({ placement: 'sidebar' }).placement).toBe('sidebar')
  expect(normalizeConfig({ placement: 'nowhere' }).placement).toBe('all')
  expect(normalizeConfig({ placement: 42 }).placement).toBe('all')
  expect(normalizeConfig({ placement: { get: () => 'sidebar' } }).placement).toBe('sidebar')
})

it('maxBytes config clamps into the range shared with the shipped row', () => {
  // The cap doubles as the per-command stdout cap and the image payload cap, so
  // both ends are bounded: a huge value collects that much into the host per
  // command, a tiny one turns every command's output lossy (the panel looks
  // empty). In-range values are kept exactly, and a volatile ref is unwrapped.
  expect(DEFAULT_CONFIG.maxBytes).toBe(MAX_BYTES_LIMITS.default)
  expect(normalizeConfig({}).maxBytes).toBe(MAX_BYTES_LIMITS.default)
  expect(normalizeConfig({ maxBytes: 8 * 1024 * 1024 }).maxBytes).toBe(8 * 1024 * 1024)
  expect(normalizeConfig({ maxBytes: Number.MAX_SAFE_INTEGER }).maxBytes).toBe(MAX_BYTES_LIMITS.max)
  expect(normalizeConfig({ maxBytes: 1 }).maxBytes).toBe(MAX_BYTES_LIMITS.min)
  expect(normalizeConfig({ maxBytes: -5 }).maxBytes).toBe(MAX_BYTES_LIMITS.min)
  expect(normalizeConfig({ maxBytes: 'big' }).maxBytes).toBe(MAX_BYTES_LIMITS.default)
  expect(normalizeConfig({ maxBytes: { get: () => 2 * 1024 * 1024 } }).maxBytes).toBe(2 * 1024 * 1024)
})

it('defaultDiffView config normalizes, unwraps volatile refs, and flows into the snapshot', async () => {
  // Default unified; explicit split honored; unknown falls back; volatile ref unwrapped.
  expect(normalizeConfig({}).defaultDiffView).toBe('unified')
  expect(normalizeConfig({ defaultDiffView: 'split' }).defaultDiffView).toBe('split')
  expect(normalizeConfig({ defaultDiffView: 'bogus' }).defaultDiffView).toBe('unified')
  expect(normalizeConfig({ defaultDiffView: { get: () => 'split' } }).defaultDiffView).toBe('split')
  const def = succeeded(await snapshotForSession(deps(), DEFAULT_CONFIG, SID))
  expect(def.ok).toBe(true)
  expect(def.value.defaultDiffView, 'snapshot carries the default view').toBe('unified')
  const split = succeeded(await snapshotForSession(deps(), { ...DEFAULT_CONFIG, defaultDiffView: 'split' }, SID))
  expect(split.ok).toBe(true)
  expect(split.value.defaultDiffView).toBe('split')
})

it('fontDelta config normalizes, unwraps volatile refs, and flows into the snapshot', async () => {
  // Default 0; explicit 1 honored; unknown falls back; volatile ref unwrapped.
  expect(normalizeConfig({}).fontDelta).toBe(0)
  expect(normalizeConfig({ fontDelta: 1 }).fontDelta).toBe(1)
  expect(normalizeConfig({ fontDelta: -1 }).fontDelta).toBe(-1)
  expect(normalizeConfig({ fontDelta: 2 }).fontDelta).toBe(0)
  expect(normalizeConfig({ fontDelta: 'bogus' }).fontDelta).toBe(0)
  expect(normalizeConfig({ fontDelta: { get: () => -1 } }).fontDelta).toBe(-1)
  const def = succeeded(await snapshotForSession(deps(), DEFAULT_CONFIG, SID))
  expect(def.ok).toBe(true)
  expect(def.value.fontDelta, 'snapshot carries the default step').toBe(0)
  const larger = succeeded(await snapshotForSession(deps(), { ...DEFAULT_CONFIG, fontDelta: 1 }, SID))
  expect(larger.ok).toBe(true)
  expect(larger.value.fontDelta).toBe(1)
})

it('worktree-stats totals files and +/- lines, plus times', async () => {
  const res = succeeded(await askQuery(deps(), DEFAULT_CONFIG, { kind: 'worktree-stats' }))
  expect(res.ok).toBe(true)
  const st = res.value.stats
  expect(st.fileCount).toBe(2)
  expect(st.untracked).toBe(1)
  expect(st.insertions >= 2, 'a.txt +1 and d.txt +1 at least').toBeTruthy()
  expect(st.lastChangeAt !== null).toBeTruthy()
  expect(typeof st.headCommittedAt === 'string').toBeTruthy()
  expect(st.partial, 'a small change set keeps the detailed fan-out').toBe(false)
})

it('history returns commits with parents and refs', async () => {
  const res = succeeded(await askQuery(deps(), DEFAULT_CONFIG, { kind: 'history', limit: 10, skip: 0 }))
  expect(res.ok).toBe(true)
  expect(res.value.kind).toBe('history')
  expect(res.value.commits.length >= 2).toBeTruthy()
  const head = res.value.commits[0]!
  expect(head.shortHash.length >= 4).toBeTruthy()
  expect(head.refs.some(r => r.head), 'HEAD ref is decorated').toBeTruthy()
})

it('history filtered by a ref that is also a work-tree path', async () => {
  // A tracked directory and a branch sharing one name: without the trailing
  // `--`, `git log <ref>` is fatal ("both revision and filename") and the page
  // came back empty with no error.
  const dir = await freshRepo('gp-ref-path-')
  try {
    const { mkdirSync, writeFileSync } = await import('node:fs')
    mkdirSync(join(dir, 'observatory'))
    writeFileSync(join(dir, 'observatory', 'pkg.py'), 'x = 1\n')
    await runGit(dir, ['add', '.'])
    await runGit(dir, ['commit', '-qm', 'feat: add observatory package'])
    await runGit(dir, ['branch', 'observatory'])
    const raw = await askQuery(depsAt(dir), DEFAULT_CONFIG, { kind: 'history', limit: 5, skip: 0, ref: 'observatory' })
    expect(raw.ok, JSON.stringify(raw.ok ? {} : raw.error)).toBe(true)
    const res = succeeded(raw)
    expect(res.value.total, 'the count walk resolves the same ref').toBe(2)
    expect(res.value.commits.map(c => c.subject)).toEqual(['feat: add observatory package', 'init'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('unfiltered history survives a tracked file named HEAD', async () => {
  // The visible-refs walk ends with the literal HEAD operand, so the same
  // ambiguity hits the default view when a work-tree file is named HEAD.
  const dir = await freshRepo('gp-head-path-')
  try {
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(dir, 'HEAD'), 'not a ref\n')
    await runGit(dir, ['add', 'HEAD'])
    await runGit(dir, ['commit', '-qm', 'chore: add HEAD file'])
    const raw = await askQuery(depsAt(dir), DEFAULT_CONFIG, { kind: 'history', limit: 5, skip: 0 })
    expect(raw.ok, JSON.stringify(raw.ok ? {} : raw.error)).toBe(true)
    const res = succeeded(raw)
    expect(res.value.total).toBe(2)
    expect(res.value.commits.length).toBe(2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('history surfaces a real ambiguous-argument failure instead of an empty page', async () => {
  // The empty pages are reserved for a hash-jump miss and a genuinely unknown
  // ref; an ambiguity that survives the `--` is a broken query, not a branch
  // without commits.
  const base = deps()
  const runner: GitRunner = {
    run: (argv, opts) => (argv.includes('log') && argv.includes('--end-of-options')
      ? Promise.resolve({
        exitCode: 128,
        stdout: '',
        stderr: "fatal: ambiguous argument 'x': both revision and filename\n",
        timedOut: false,
        cancelled: false,
        stdoutLossy: false,
      })
      : base.run.run(argv, opts)),
  }
  const res = failed(await runQuery({ ...base, run: runner }, DEFAULT_CONFIG, {
    sessionId: SID,
    query: { kind: 'history', limit: 5, skip: 0, ref: 'HEAD' },
  }))
  expect(res.ok).toBe(false)
  expect(res.error.code).toBe('git-error')
  expect(res.error.message).toMatch(/ambiguous argument/)
})

it('branches lists the current branch', async () => {
  const res = succeeded(await askQuery(deps(), DEFAULT_CONFIG, { kind: 'branches' }))
  expect(res.ok).toBe(true)
  expect(res.value.current === 'main' || res.value.current === 'master').toBeTruthy()
  expect(res.value.local.length >= 1).toBeTruthy()
})

it('diff renders tracked change and synthesizes untracked via --no-index', async () => {
  const tracked = succeeded(await askQuery(deps(), DEFAULT_CONFIG, { kind: 'diff', path: 'a.txt', base: 'worktree' }))
  expect(tracked.ok).toBe(true)
  expect(tracked.value.text).toMatch(/\+line10-changed/)
  const untracked = succeeded(await askQuery(deps(), DEFAULT_CONFIG, { kind: 'diff', path: 'd.txt', base: 'worktree' }))
  expect(untracked.ok).toBe(true)
  expect(untracked.value.text).toMatch(/\+new/)
})

it('diff context expansion shows more surrounding unchanged lines', async () => {
  // With default context (3) only a window around line10 shows; expand-all
  // (huge context) includes the far lines (line1 / line20) too.
  const tight = succeeded(await askQuery(deps(), DEFAULT_CONFIG, { kind: 'diff', path: 'a.txt', base: 'worktree' }))
  const wide = succeeded(await askQuery(deps(), DEFAULT_CONFIG, { kind: 'diff', path: 'a.txt', base: 'worktree', context: DIFF_CONTEXT_MAX }))
  expect(tight.ok).toBe(true)
  expect(wide.ok).toBe(true)
  expect(tight.value.text, 'default context omits the first line').not.toMatch(/^ line1$/m)
  expect(wide.value.text, 'expand-all includes the first line').toMatch(/^ line1$/m)
  expect(wide.value.text, 'expand-all includes the last line').toMatch(/^ line20$/m)
})

it('diff reports the new-side line count so the trailing gap can be exact', async () => {
  // a.txt has 20 lines, both before and after the worktree edit.
  const tracked = succeeded(await askQuery(deps(), DEFAULT_CONFIG, { kind: 'diff', path: 'a.txt', base: 'worktree' }))
  expect(tracked.value.newLines).toBe(20)
  const untracked = succeeded(await askQuery(deps(), DEFAULT_CONFIG, { kind: 'diff', path: 'd.txt', base: 'worktree' }))
  expect(untracked.value.newLines, 'untracked file counts its working-tree lines').toBe(1)
  // A deleted side has no lines: 0 keeps the view from offering a trailing control.
  const missing = succeeded(await askQuery(deps(), DEFAULT_CONFIG, { kind: 'diff', path: 'nope.txt', base: 'commit', commit: 'HEAD' }))
  expect(missing.value.newLines).toBe(0)
})

it('diff constants are pinned: they drive both halves and the poll cost', () => {
  // DIFF_CONTEXT_DEFAULT is what the host applies when a request omits
  // `context`, DIFF_EXPAND_CONTEXT is what the client asks for on "expand all"
  // (DIFF_CONTEXT_MAX stays the host's clamp ceiling), and DIFF_COUNT_READ_MAX
  // bounds the working-file read that only feeds the count. A silent edit here
  // changes behaviour on both sides, so the magnitudes are asserted (as
  // SUGGEST_LIMITS is).
  expect(DIFF_CONTEXT_DEFAULT, "matches git's own -U default").toBe(3)
  expect(DIFF_CONTEXT_MAX, 'host clamp ceiling').toBe(100000)
  expect(DIFF_EXPAND_CONTEXT, "client's expand-all request").toBe(2000)
  expect(DIFF_COUNT_READ_MAX).toBe(8 * 1024 * 1024)
})

it('the new-side count matches the file\'s real line count in every shape', async () => {
  // The count shares its trailing-newline convention with the slice, and the
  // slice is built by splitting while the count walks newlines: both must agree
  // with `wc -l`-style truth for a trailing newline, none, and trailing blanks.
  const { writeFileSync } = await import('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'gp-count-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    const shapes = [
      { name: 'trailing-nl.txt', committed: 'a\nb\nc\n', working: 'a\nB\nc\n', lines: 3 },
      { name: 'no-trailing-nl.txt', committed: 'a\nb\nc', working: 'a\nB\nc', lines: 3 },
      { name: 'trailing-blanks.txt', committed: 'a\nb\n\n\n', working: 'a\nB\n\n\n', lines: 4 },
      { name: 'single-line.txt', committed: 'only\n', working: 'changed\n', lines: 1 },
    ]
    for (const shape of shapes) {
      writeFileSync(join(dir, shape.name), shape.committed)
    }
    await runGit(dir, ['add', '-A'])
    await runGit(dir, ['commit', '-qm', 'feat: shapes'])
    for (const shape of shapes) writeFileSync(join(dir, shape.name), shape.working)

    const d = depsAt(dir)
    for (const shape of shapes) {
      const diff = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'diff', path: shape.name, base: 'worktree' }))
      expect(diff.value.newLines, `${shape.name} count`).toBe(shape.lines)
      const slice = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'file-lines', path: shape.name, base: 'worktree', start: 1, end: shape.lines + 5 }))
      expect(slice.value.lines.length, `${shape.name} slice length agrees with the count`).toBe(shape.lines)
      expect(slice.value.eof, `${shape.name} slice reaches EOF`).toBe(true)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('a diff without hunks (binary) reports no trailing count', async () => {
  // No hunk → no gap row can exist → the count cannot matter, so the read is
  // skipped and a binary file reports 0 rather than its number of newline bytes.
  const { writeFileSync } = await import('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'gp-bin-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    const p = join(dir, 'blob.bin')
    writeFileSync(p, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0a, 0x1a, 0x0a, 0x01]))
    await runGit(dir, ['add', 'blob.bin'])
    await runGit(dir, ['commit', '-qm', 'feat: binary'])
    writeFileSync(p, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0a, 0x1a, 0x0a, 0x02]))

    const bin = succeeded(await askQuery(depsAt(dir), DEFAULT_CONFIG, { kind: 'diff', path: 'blob.bin', base: 'worktree' }))
    expect(bin.ok).toBe(true)
    expect(bin.value.text).toMatch(/Binary files/)
    expect(bin.value.newLines, 'no hunk needs a count').toBe(0)
    expect(!bin.value.text.includes('@@'), 'and the text really has no hunk').toBeTruthy()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('the count read is capped above DIFF_COUNT_READ_MAX, expansion is not', async () => {
  const { writeFileSync } = await import('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'gp-big-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    const row = 'x'.repeat(15) + '\n'
    const rows = Math.ceil(DIFF_COUNT_READ_MAX / row.length) + 4
    writeFileSync(join(dir, 'big.txt'), row.repeat(rows))
    await runGit(dir, ['add', 'big.txt'])
    await runGit(dir, ['commit', '-qm', 'feat: big'])
    writeFileSync(join(dir, 'big.txt'), 'HEAD-1\n' + row.repeat(rows - 1)) // 1-line change at the top

    const d = depsAt(dir)
    const diff = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'diff', path: 'big.txt', base: 'worktree' }))
    expect(diff.ok).toBe(true)
    expect(diff.value.text).not.toMatch(/^ HEAD-1$/m)
    expect(diff.value.newLines, 'above the ceiling the count is unknown').toBe(0)
    const slice = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'file-lines', path: 'big.txt', base: 'worktree', start: 1, end: 2 }))
    expect(slice.value.lines, 'on-demand expansion stays uncapped').toEqual(['HEAD-1', 'x'.repeat(15)])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('file-lines refuses a worktree file over the byte cap instead of answering an empty EOF', async () => {
  const { writeFileSync, truncateSync } = await import('node:fs')
  const dir = await repoWith({ 'small.txt': 'x' })
  try {
    // Sparse: the size crosses the cap without writing the bytes.
    const big = join(dir, 'huge.txt')
    writeFileSync(big, '')
    truncateSync(big, FILE_LINES_READ_MAX + 1)
    const slice = failed(await runQuery(depsAt(dir), DEFAULT_CONFIG, {
      sessionId: SID,
      query: { kind: 'file-lines', path: 'huge.txt', base: 'worktree', start: 1, end: 5 },
    }))
    expect(slice.ok, 'over the cap is an error, never an empty slice with eof').toBe(false)
    if (!slice.ok) {
      expect(slice.error.code).toBe('git-error')
      expect(slice.error.message).toMatch(/read limit/)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('worktree slices are normalized like the blob git diffs', async () => {
  const { writeFileSync } = await import('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'gp-crlf-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    await runGit(dir, ['config', 'core.autocrlf', 'input'])
    const p = join(dir, 'c.txt')
    writeFileSync(p, 'r1\nr2\nr3\nr4\n')
    await runGit(dir, ['add', 'c.txt'])
    await runGit(dir, ['commit', '-qm', 'feat: crlf'])
    writeFileSync(p, 'r1\r\nr2\r\nr3\r\nCHANGED\r\nr5\r\n') // CRLF worktree, one change

    const d = depsAt(dir)
    const diff = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'diff', path: 'c.txt', base: 'worktree' }))
    expect(diff.value.newLines).toBe(5)
    const slice = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'file-lines', path: 'c.txt', base: 'worktree', start: 1, end: 5 }))
    expect(slice.value.lines, 'no CR leaks into revealed lines').toEqual(['r1', 'r2', 'r3', 'CHANGED', 'r5'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('file-lines numbers the worktree slice against the working file, not the index', async () => {
  // Own repo: this test commits a file of its own, and the shared fixture repo
  // must not be left with an extra dirty path for the tests that follow.
  const { writeFileSync } = await import('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'gp-grow-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    const path = join(dir, 'grow.txt')
    writeFileSync(path, 'l1\nl2\nl3\n')
    await runGit(dir, ['add', 'grow.txt'])
    await runGit(dir, ['commit', '-qm', 'feat: grow'])
    writeFileSync(path, 'l1\nl2\nl3\nl4\nl5\n') // index copy: 5 lines
    await runGit(dir, ['add', 'grow.txt'])
    writeFileSync(path, 'NEW-A\nl1\nl2\nl3\nl4\nl5\nNEW-B\n') // working file: 7 lines

    const d = depsAt(dir)
    const diff = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'diff', path: 'grow.txt', base: 'worktree' }))
    expect(diff.value.newLines, 'worktree count follows the working file').toBe(7)
    const tail = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'file-lines', path: 'grow.txt', base: 'worktree', start: 1, end: 2 }))
    expect(tail.ok).toBe(true)
    expect(tail.value.lines, 'worktree slice reads the working file').toEqual(['NEW-A', 'l1'])
    // The staged side of the same file is the index copy (5 lines): neither the
    // count nor the slice may come from the 7-line working file.
    const staged = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'diff', path: 'grow.txt', base: 'staged' }))
    expect(staged.value.newLines, 'staged diff counts the index blob').toBe(5)
    const stagedTail = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'file-lines', path: 'grow.txt', base: 'staged', start: 4, end: 5 }))
    expect(stagedTail.value.lines, 'staged slice reads the index blob').toEqual(['l4', 'l5'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('a retargeted symlink counts the link text git diffed, not the target file', async (t) => {
  // git stores a symlink as a blob whose content is the target string (mode
  // 120000), so the diff's new side has one line. Following the link would
  // report (and reveal) the target file's lines, i.e. content git never diffed.
  const { writeFileSync, unlinkSync } = await import('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'gp-link-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    const body = Array.from({ length: 40 }, (_, i) => `r${i + 1}`).join('\n') + '\n'
    writeFileSync(join(dir, 'real.txt'), body)
    writeFileSync(join(dir, 'other.txt'), body.replace(/^r/gm, 'o'))
    if (!linkOrSkip(t, 'real.txt', join(dir, 'link.txt'))) return
    await runGit(dir, ['add', '-A'])
    await runGit(dir, ['commit', '-qm', 'link: v1'])
    unlinkSync(join(dir, 'link.txt'))
    linkOrSkip(t, 'other.txt', join(dir, 'link.txt')) // retargeted in the worktree

    const d = depsAt(dir)
    const diff = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'diff', path: 'link.txt', base: 'worktree' }))
    expect(diff.value.text, 'git diffs the link blob').toMatch(/^\+other\.txt$/m)
    expect(diff.value.newLines, 'one line: the link target text').toBe(1)
    const slice = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'file-lines', path: 'link.txt', base: 'worktree', start: 2, end: 40 }))
    expect(slice.value.lines, 'nothing to reveal below a one-line link').toEqual([])
    expect(slice.value.eof).toBe(true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('a truncated (lossy) git-show read is refused, not reported as a count', async () => {
  // The runner drops output at its collect/spill ceiling; the surviving tail
  // would make newLines a plausible lie, so it has to read as unknown (0).
  const lossy = {
    spawn (spec: StandInSpawnInput) {
      const [program, args] = spawnArgv(spec.argv)
      const child = nodeSpawn(program, args, { cwd: spec.cwd })
      child.stdin.end()
      let out = ''
      let err = ''
      child.stdout.on('data', (d: Buffer) => { out += d })
      child.stderr.on('data', (d: Buffer) => { err += d })
      const done = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        child.on('error', reject)
        child.on('close', (code, signal) => resolve({ exitCode: code, signal }))
      })
      return {
        done,
        collected: {
          // No spill file: the collector here has none, so a lossy read stays lossy.
          stdout: tailReader(() => ({ text: out, lossy: true })),
          stderr: tailReader(() => ({ text: err, lossy: false })),
        },
      }
    },
  } satisfies SubprocessLike
  const d = { ...deps(), run: createGitRunner(lossy, DEFAULT_CONFIG.timeoutMs, DEFAULT_CONFIG.maxBytes) }
  const diff = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'diff', path: 'a.txt', base: 'staged' }))
  expect(diff.ok).toBe(true)
  expect(diff.value.newLines, 'truncated read → unknown → no trailing control').toBe(0)
  expect(diff.value.truncated, 'a truncated diff is flagged so the view can say so').toBe(true)
  const slice = failed(await runQuery(d, DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'file-lines', path: 'a.txt', base: 'staged', start: 1, end: 3 } }))
  expect(slice.ok, 'expansion must refuse a lossy read rather than slice its tail').toBe(false)
  expect(slice.error.code).toBe('git-error')
})

it('a failed git-show stays an error where a missing side is empty', async () => {
  // A bad rev is not "this version has no such path": it must not look like a
  // deleted file, which is what `file-lines` reports for a genuinely absent side.
  const bad = failed(await runQuery(deps(), DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'file-lines', path: 'a.txt', base: 'commit', commit: 'no-such-ref', start: 1, end: 3 } }))
  expect(bad.ok).toBe(false)
  expect(bad.error.message).toMatch(/invalid|bad|unknown|no-such-ref/i)
  const absent = succeeded(await askQuery(deps(), DEFAULT_CONFIG, { kind: 'file-lines', path: 'nope.txt', base: 'commit', commit: 'HEAD', start: 1, end: 3 }))
  expect(absent.ok, 'a genuinely absent side is an empty slice').toBe(true)
  expect(absent.value.lines).toEqual([])
  expect(absent.value.eof).toBe(true)
})

it('file-lines serves a worktree slice for on-demand context expansion', async () => {
  // a.txt has 20 lines (line10 modified in the worktree); a slice reads the
  // working-tree file's exact lines, EOF-flagged when the end is reached.
  const mid = succeeded(await askQuery(deps(), DEFAULT_CONFIG, { kind: 'file-lines', path: 'a.txt', base: 'worktree', start: 3, end: 5 }))
  expect(mid.ok).toBe(true)
  expect(mid.value.kind).toBe('file-lines')
  expect(mid.value.lines).toEqual(['line3', 'line4', 'line5'])
  expect(mid.value.start).toBe(3)
  expect(mid.value.eof).toBe(false)
  const tail = succeeded(await askQuery(deps(), DEFAULT_CONFIG, { kind: 'file-lines', path: 'a.txt', base: 'worktree', start: 19, end: 40 }))
  expect(tail.ok).toBe(true)
  expect(tail.value.lines).toEqual(['line19', 'line20'])
  expect(tail.value.eof, 'clamped to file end flags eof').toBe(true)
})

it('file-lines reads a commit blob by new-side line number', async () => {
  const hist = succeeded(await askQuery(deps(), DEFAULT_CONFIG, { kind: 'history', limit: 5, skip: 0 }))
  const ref = hist.value.commits.find(c => c.subject.includes('add a'))!.hash
  const res = succeeded(await askQuery(deps(), DEFAULT_CONFIG, { kind: 'file-lines', path: 'a.txt', base: 'commit', commit: ref, start: 1, end: 2 }))
  expect(res.ok).toBe(true)
  expect(res.value.lines).toEqual(['line1', 'line2'])
})

it('file-lines rejects an unsafe path', async () => {
  const res = failed(await runQuery(deps(), DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'file-lines', path: '../escape', base: 'worktree', start: 1, end: 1 } }))
  expect(res.ok).toBe(false)
  expect(res.error.code).toBe('invalid-path')
})

it('dir-list lists the root, dirs-first, skipping .git', async () => {
  const res = succeeded(await askQuery(deps(), DEFAULT_CONFIG, { kind: 'dir-list', path: '' }))
  expect(res.ok).toBe(true)
  expect(res.value.kind).toBe('dir-list')
  expect(res.value.root).toBe(realpathSync.native(repo!))
  const names = res.value.entries.map(e => e.name)
  expect(!names.includes('.git'), '.git is filtered from the root listing').toBeTruthy()
  expect(names.includes('a.txt') && names.includes('d.txt')).toBeTruthy()
  const aTxt = res.value.entries.find(e => e.name === 'a.txt')!
  expect(aTxt.dir).toBe(false)
  expect(typeof aTxt.size === 'number' && aTxt.size > 0, 'files carry a byte size').toBeTruthy()
})

it('file browser lists a non-git cwd and previews a file without exposing .git', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-nongit-'))
  try {
    const { writeFileSync, mkdirSync } = await import('node:fs')
    writeFileSync(join(dir, 'note.md'), '# hello\n')
    mkdirSync(join(dir, '.git'))
    writeFileSync(join(dir, '.git', 'config'), 'secret')
    if (!linkOrSkip(t, join(dir, '.git'), join(dir, 'git-alias'), 'dir')) return
    const d = depsAt(dir)
    const listed = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'dir-list', path: '' }))
    expect(listed.ok).toBe(true)
    expect(listed.value.root).toBe(realpathSync.native(dir))
    expect(listed.value.entries.map(e => e.name)).toEqual(['git-alias', 'note.md'])
    expect(listed.value.entries.every(entry => entry.ignored !== true), 'non-git directories have no ignore status').toBeTruthy()
    const preview = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'file-content', path: 'note.md' }))
    expect(preview.ok).toBe(true)
    expect(preview.value.content).toBe('# hello\n')
    // The rendered-Markdown image resolver joins relative destinations beside
    // this path, so the text variant must carry the document's absolute path.
    expect(preview.value.absolutePath).toBe(join(realpathSync.native(dir), 'note.md'))
    for (const path of ['.git', 'git-alias']) {
      const blocked = failed(await runQuery(d, DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'dir-list', path } }))
      expect(blocked.ok).toBe(false)
      expect(blocked.error.code).toBe('invalid-path')
    }
    const blockedFile = failed(await runQuery(d, DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'file-content', path: '.git/config' } }))
    expect(blockedFile.ok).toBe(false)
    expect(blockedFile.error.code).toBe('invalid-path')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('dir-list marks ignored files and directories using git rules only in repositories', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-ignored-'))
  try {
    const { writeFileSync, mkdirSync } = await import('node:fs')
    await runGit(dir, ['init', '-q'])
    writeFileSync(join(dir, '.gitignore'), '*.log\ncache/\n*.tmp\n!important.tmp\n')
    mkdirSync(join(dir, 'cache'))
    mkdirSync(join(dir, 'nested'))
    writeFileSync(join(dir, 'ignored.log'), 'ignored')
    writeFileSync(join(dir, 'tracked.log'), 'tracked')
    writeFileSync(join(dir, 'important.tmp'), 'kept')
    writeFileSync(join(dir, '-danger.tmp'), 'ignored')
    writeFileSync(join(dir, 'nested', '.gitignore'), 'secret.txt\n')
    writeFileSync(join(dir, 'nested', 'secret.txt'), 'ignored')
    await runGit(dir, ['add', '-f', 'tracked.log'])
    const root = succeeded(await askQuery(depsAt(dir), DEFAULT_CONFIG, { kind: 'dir-list', path: '' }))
    expect(root.ok).toBe(true)
    const entries = Object.fromEntries(root.value.entries.map(entry => [entry.name, entry]))
    expect(entries['ignored.log']!.ignored).toBe(true)
    expect(entries['cache']!.ignored).toBe(true)
    expect(entries['-danger.tmp']!.ignored, 'leading dash is safely passed to git').toBe(true)
    expect(entries['tracked.log']!.ignored, 'tracked files are not dimmed').not.toBe(true)
    expect(entries['important.tmp']!.ignored, 'negated patterns stay visible').not.toBe(true)
    const nested = succeeded(await askQuery(depsAt(dir), DEFAULT_CONFIG, { kind: 'dir-list', path: 'nested' }))
    expect(nested.ok).toBe(true)
    expect(nested.value.root, 'child listings identify the same host-resolved browse root').toBe(realpathSync.native(dir))
    expect(nested.value.entries.find(entry => entry.name === 'secret.txt')?.ignored).toBe(true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('dir-list with packages projects source roots and folds a package chain', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-java-'))
  try {
    const { writeFileSync, mkdirSync } = await import('node:fs')
    const pkg = join(dir, 'src', 'main', 'java', 'com', 'example', 'demo')
    mkdirSync(pkg, { recursive: true })
    mkdirSync(join(dir, 'src', 'main', 'resources'), { recursive: true })
    mkdirSync(join(dir, 'src', 'test', 'java', 'com', 'example'), { recursive: true })
    writeFileSync(join(pkg, 'App.java'), 'class App {}\n')
    writeFileSync(join(dir, 'pom.xml'), '<project/>\n')
    await runGit(dir, ['init', '-q'])
    const d = depsAt(dir)
    // The physical tree is what a client without the flag still gets.
    const physical = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'dir-list', path: '' }))
    expect(physical.value.entries.some(entry => entry.name === 'src')).toBeTruthy()
    const root = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'dir-list', path: '', packages: true }))
    const names = root.value.entries.map(entry => entry.name)
    expect(!names.includes('src'), 'the src level is projected away').toBeTruthy()
    expect(names.filter(name => name.startsWith('src/'))).toEqual(['src/main/java', 'src/main/resources', 'src/test/java'])
    // Dirs-first still holds after the projection: pom.xml must not sit
    // between the projected source roots (the client renders host order as-is).
    const firstFile = root.value.entries.findIndex(entry => !entry.dir)
    expect(firstFile, 'the fixture has a root-level file').not.toBe(-1)
    expect(root.value.entries.slice(firstFile).every(entry => !entry.dir), `dirs-first order survived the projection: ${names.join(' | ')}`).toBeTruthy()
    const java = root.value.entries.find(entry => entry.name === 'src/main/java')!
    expect(java.dir).toBe(true)
    expect(java.sourceRoot).toBe(true)
    expect(root.value.entries.find(entry => entry.name === 'src/main/resources')!.sourceRoot).toBe(undefined)
    const source = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'dir-list', path: 'src/main/java', packages: true }))
    const com = source.value.entries.find(entry => entry.name === 'com')!
    expect(com.chain).toEqual({ path: 'src/main/java/com/example/demo', label: 'com.example.demo' })
    // The folded row's target is a real directory: expanding it lists the file.
    const leaf = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'dir-list', path: com.chain!.path, packages: true }))
    expect(leaf.value.entries.map(entry => entry.name)).toEqual(['App.java'])
    // The config switch wins over the request flag.
    const off = { ...DEFAULT_CONFIG, compactPackages: false }
    const plain = succeeded(await askQuery(d, off, { kind: 'dir-list', path: '', packages: true }))
    expect(plain.value.entries.some(entry => entry.name === 'src')).toBeTruthy()
    expect(!plain.value.entries.some(entry => entry.sourceRoot === true)).toBeTruthy()
    expect(!plain.value.entries.some(entry => entry.chain !== undefined)).toBeTruthy()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('dir-list keeps the physical src tree when a file blocks the projection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-java-fallback-'))
  try {
    const { writeFileSync, mkdirSync } = await import('node:fs')
    mkdirSync(join(dir, 'src', 'main', 'java', 'com'), { recursive: true })
    writeFileSync(join(dir, 'src', 'main', 'java', 'com', 'App.java'), 'class App {}\n')
    writeFileSync(join(dir, 'src', 'notes.txt'), 'not a package\n')
    await runGit(dir, ['init', '-q'])
    const d = depsAt(dir)
    const root = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'dir-list', path: '', packages: true }))
    expect(root.value.entries.some(entry => entry.name === 'src'), 'a file under src keeps the physical tree').toBeTruthy()
    expect(!root.value.entries.some(entry => entry.sourceRoot === true)).toBeTruthy()
    // And that physical tree still folds packages when its source root is opened.
    const source = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'dir-list', path: 'src/main/java', packages: true }))
    const com = source.value.entries.find(entry => entry.name === 'com')!
    expect(com.chain, 'its only child is a file, so the chain stops at com').toBe(undefined)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('dir-list keeps the physical src tree when a file sits under a source set', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-java-setfile-'))
  try {
    const { writeFileSync, mkdirSync } = await import('node:fs')
    mkdirSync(join(dir, 'src', 'main', 'java', 'com'), { recursive: true })
    writeFileSync(join(dir, 'src', 'main', 'java', 'com', 'App.java'), 'class App {}\n')
    // A file directly under `src/main` (a manifest, a script) has no
    // source-root row: projecting would hide it behind `src/main/java`.
    writeFileSync(join(dir, 'src', 'main', 'notes.txt'), 'x\n')
    await runGit(dir, ['init', '-q'])
    const root = succeeded(await askQuery(depsAt(dir), DEFAULT_CONFIG, { kind: 'dir-list', path: '', packages: true }))
    expect(root.value.entries.some(entry => entry.name === 'src'), 'a file under src/main keeps the physical tree').toBeTruthy()
    expect(!root.value.entries.some(entry => entry.sourceRoot === true)).toBeTruthy()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('dir-list marks a projected source root Git excludes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-java-ignored-'))
  try {
    const { writeFileSync, mkdirSync } = await import('node:fs')
    mkdirSync(join(dir, 'src', 'main', 'java', 'com'), { recursive: true })
    mkdirSync(join(dir, 'src', 'main', 'resources'), { recursive: true })
    writeFileSync(join(dir, 'src', 'main', 'java', 'com', 'App.java'), 'class App {}\n')
    writeFileSync(join(dir, '.gitignore'), 'src/main/resources/\n')
    writeFileSync(join(dir, 'pom.xml'), '<project/>\n')
    await runGit(dir, ['init', '-q'])
    const root = succeeded(await askQuery(depsAt(dir), DEFAULT_CONFIG, { kind: 'dir-list', path: '', packages: true }))
    const entries = Object.fromEntries(root.value.entries.map(entry => [entry.name, entry]))
    expect(entries['src/main/resources']!.ignored, 'a projected row keeps its ignore mark').toBe(true)
    expect(entries['src/main/java']!.ignored).not.toBe(true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('dir-list folds package chains within one listing\'s readdir budget', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-java-budget-'))
  try {
    const { writeFileSync, mkdirSync } = await import('node:fs')
    // 40 independent single-child runs: each would need one readdir to fold,
    // so the shared budget of 32 must stop the tail of the page.
    const source = join(dir, 'src', 'main', 'java')
    for (let index = 0; index < 40; index++) {
      mkdirSync(join(source, `p${index}`, `q${index}`), { recursive: true })
      writeFileSync(join(source, `p${index}`, `q${index}`, 'Leaf.java'), 'class Leaf {}\n')
    }
    await runGit(dir, ['init', '-q'])
    const base = depsAt(dir)
    const counts = { readdir: 0, realpath: 0 }
    const d = {
      ...base,
      fs: {
        ...base.fs,
        readdir: (path: string) => { counts.readdir += 1; return base.fs.readdir(path) },
        realpath: (path: string) => { counts.realpath += 1; return base.fs.realpath(path) },
      },
    }
    // Baseline: the same listing without the flag, so workspace resolution and
    // the listing's own read are subtracted and only the hops are measured.
    counts.readdir = 0
    counts.realpath = 0
    await runQuery(d, DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'dir-list', path: 'src/main/java' } })
    const baseline = { ...counts }
    counts.readdir = 0
    counts.realpath = 0
    const listing = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'dir-list', path: 'src/main/java', packages: true }))
    const chained = listing.value.entries.filter(entry => entry.chain !== undefined)
    expect(chained.length, 'the budget caps how many rows get a chain').toBe(32)
    expect(listing.value.entries.length - chained.length, 'the rest stay plain directories').toBe(8)
    expect(counts.readdir - baseline.readdir, 'the shared readdir budget is exactly 32 hops').toBe(32)
    expect(counts.realpath - baseline.realpath, 'each hop checks containment for target and root').toBe(64)
    for (const entry of chained) expect(entry.chain!.label).toBe(`${entry.name}.q${entry.name.slice(1)}`)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('dir-list stops a package chain at the segment cap', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-java-segments-'))
  try {
    const { writeFileSync, mkdirSync } = await import('node:fs')
    // 15 nested single-child directories: a runaway chain must stop at the
    // documented 12 and leave a real, expandable directory as its tail.
    let deep = join(dir, 'src', 'main', 'java')
    for (let index = 0; index < 15; index++) deep = join(deep, 'a')
    mkdirSync(deep, { recursive: true })
    writeFileSync(join(deep, 'Leaf.java'), 'class Leaf {}\n')
    await runGit(dir, ['init', '-q'])
    const source = succeeded(await askQuery(depsAt(dir), DEFAULT_CONFIG, { kind: 'dir-list', path: 'src/main/java', packages: true }))
    const head = source.value.entries.find(entry => entry.name === 'a')!
    expect(head.chain, 'the nested run still folds').not.toBe(undefined)
    expect(head.chain!.label.split('.').length, 'the chain stops at its segment cap').toBe(12)
    expect(head.chain!.path.split('/').length - 'src/main/java'.split('/').length, 'the reported tail is a real directory exactly 12 segments down').toBe(12)
    const tail = succeeded(await askQuery(depsAt(dir), DEFAULT_CONFIG, { kind: 'dir-list', path: head.chain!.path, packages: true }))
    expect(tail.value.entries.map(entry => entry.name), 'the tail expands to the rest of the run').toEqual(['a'])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('dir-list does not project a truncated parent listing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-java-trunc-'))
  try {
    const { writeFileSync, mkdirSync } = await import('node:fs')
    mkdirSync(join(dir, 'src', 'main', 'java', 'com'), { recursive: true })
    writeFileSync(join(dir, 'src', 'main', 'java', 'com', 'App.java'), 'class App {}\n')
    // Past DIR_ENTRY_CAP the listing already lost entries; projecting on top of
    // it could hide `src` while its replacement is incomplete.
    for (let index = 0; index < 2000; index++) writeFileSync(join(dir, `f${index}.txt`), '')
    await runGit(dir, ['init', '-q'])
    const root = succeeded(await askQuery(depsAt(dir), DEFAULT_CONFIG, { kind: 'dir-list', path: '', packages: true }))
    expect(root.value.truncated).toBe(true)
    expect(root.value.entries.some(entry => entry.name === 'src'), 'a capped listing keeps the physical src row').toBeTruthy()
    expect(!root.value.entries.some(entry => entry.sourceRoot === true)).toBeTruthy()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('dir-list rejects an unsafe path', async () => {
  const res = failed(await runQuery(deps(), DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'dir-list', path: '../escape' } }))
  expect(res.ok).toBe(false)
  expect(res.error.code).toBe('invalid-path')
})

it('file-content returns a text file body + line count', async () => {
  const res = succeeded(await askQuery(deps(), DEFAULT_CONFIG, { kind: 'file-content', path: 'a.txt' }))
  expect(res.ok).toBe(true)
  expect(res.value.variant).toBe('text')
  expect(res.value.content!.includes('line10-changed')).toBeTruthy()
  expect(res.value.lines).toBe(20)
  // The properties dialog rides on the stat the read already performed.
  expect(res.value.size!).toBe(Buffer.byteLength(res.value.content!))
  expect(Number.isFinite(res.value.mtimeMs!) && res.value.mtimeMs! > 0).toBeTruthy()
})

it('file-content floors a text read at the copy envelope when maxBytes is smaller', async () => {
  // Every document the copy button may copy must load, so a tiny profile
  // stdout cap cannot reject the body before the shared 10 MiB envelope.
  const tinyCap = { ...DEFAULT_CONFIG, maxBytes: 4 }
  const res = succeeded(await askQuery(deps(), tinyCap, { kind: 'file-content', path: 'a.txt' }))
  expect(res.ok).toBe(true)
  expect(res.value.variant).toBe('text')
  expect(res.value.tooLarge).toBe(undefined)
  expect(res.value.content!.includes('line10-changed')).toBeTruthy()
})

it('file-content flags a text file over the copy envelope as tooLarge', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-fc-envelope-'))
  try {
    const { writeFileSync } = await import('node:fs')
    await runGit(dir, ['init', '-q'])
    writeFileSync(join(dir, 'huge.txt'), Buffer.alloc(FILE_COPY_MAX_BYTES + 1, 0x61))
    const res = succeeded(await askQuery(depsAt(dir), DEFAULT_CONFIG, { kind: 'file-content', path: 'huge.txt' }))
    expect(res.ok).toBe(true)
    expect(res.value.tooLarge).toBe(true)
    // size/mtimeMs survive the over-cap early return — a large file is exactly
    // when the user wants to see its size.
    expect(res.value.size! > FILE_COPY_MAX_BYTES).toBeTruthy()
    expect(Number.isFinite(res.value.mtimeMs!) && res.value.mtimeMs! > 0).toBeTruthy()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('file-content loads a text file exactly at the copy envelope with the default cap', async () => {
  // Pins the floor itself: under DEFAULT_CONFIG (maxBytes 4 MiB) a document of
  // exactly FILE_COPY_MAX_BYTES must load. Together with the +1 → tooLarge
  // case above this forces the cap to equal the envelope exactly — a drifted
  // floor (e.g. 5 MiB) would turn copyable documents into tooLarge and hide
  // their copy button while every other test stayed green.
  const dir = mkdtempSync(join(tmpdir(), 'gp-fc-edge-'))
  try {
    const { writeFileSync } = await import('node:fs')
    await runGit(dir, ['init', '-q'])
    writeFileSync(join(dir, 'edge.txt'), Buffer.alloc(FILE_COPY_MAX_BYTES, 0x61))
    const res = succeeded(await askQuery(depsAt(dir), DEFAULT_CONFIG, { kind: 'file-content', path: 'edge.txt' }))
    expect(res.ok).toBe(true)
    expect(res.value.variant).toBe('text')
    expect(res.value.tooLarge).toBe(undefined)
    expect(res.value.content!.length).toBe(FILE_COPY_MAX_BYTES)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('file-content still applies maxBytes to images over the cap', async () => {
  const tinyCap = { ...DEFAULT_CONFIG, maxBytes: 4 }
  const res = succeeded(await askQuery(depsAt(repoImg!), tinyCap, { kind: 'file-content', path: 'img.png' }))
  expect(res.ok).toBe(true)
  expect(res.value.tooLarge).toBe(true)
  expect(res.value.variant).toBe('image')
})

it('file-content serves an image as a data URL', async () => {
  const res = succeeded(await askQuery(depsAt(repoImg!), DEFAULT_CONFIG, { kind: 'file-content', path: 'img.png' }))
  expect(res.ok).toBe(true)
  expect(res.value.variant).toBe('image')
  expect(res.value.dataUrl!.startsWith('data:image/png;base64,')).toBeTruthy()
  expect(res.value.size!).toBe(Buffer.from('PNG-v2-bytes').length)
  expect(Number.isFinite(res.value.mtimeMs!) && res.value.mtimeMs! > 0).toBeTruthy()
})

it('file-content serves an SVG as an image plus its markup', async () => {
  const res = succeeded(await askQuery(depsAt(repoImg!), DEFAULT_CONFIG, { kind: 'file-content', path: 'logo.svg' }))
  expect(res.ok).toBe(true)
  expect(res.value.variant).toBe('image')
  expect(res.value.dataUrl!.startsWith('data:image/svg+xml;base64,')).toBeTruthy()
  // The same read answers the preview's source face — no second round trip.
  expect(res.value.content!.startsWith('<svg xmlns="http://www.w3.org/2000/svg">')).toBeTruthy()
  expect(res.value.content!.split('\n').length - 1).toBe(res.value.lines)
  expect(res.value.lines).toBe(3)
})

it('file-content leaves a non-text SVG image-only', async () => {
  const res = succeeded(await askQuery(depsAt(repoImg!), DEFAULT_CONFIG, { kind: 'file-content', path: 'blob.svg' }))
  expect(res.ok).toBe(true)
  expect(res.value.variant).toBe('image')
  expect(res.value.dataUrl!.startsWith('data:image/svg+xml;base64,')).toBeTruthy()
  expect(res.value.content!, 'bytes with a NUL never become source text').toBe(undefined)
  expect(res.value.lines).toBe(undefined)
})

it('file-content serves an SVG above the image cap as its source', async () => {
  // An SVG is markup, so past the image cap it degrades to the text shape
  // (readable, copyable, source-only) instead of `tooLarge`, which would hide
  // the file outright. A 4-byte cap puts the fixture over it, and the read still
  // floors at the copy envelope rather than stopping at the image cap.
  const tinyCap = { ...DEFAULT_CONFIG, maxBytes: 4 }
  const res = succeeded(await askQuery(depsAt(repoImg!), tinyCap, { kind: 'file-content', path: 'logo.svg' }))
  expect(res.ok).toBe(true)
  expect(res.value.variant).toBe('text')
  expect(res.value.tooLarge).toBe(undefined)
  expect(res.value.dataUrl!, 'no picture face past the image cap').toBe(undefined)
  expect(res.value.content!.startsWith('<svg xmlns="http://www.w3.org/2000/svg">')).toBeTruthy()
  expect(res.value.lines).toBe(3)
  expect(res.value.size!).toBe(Buffer.byteLength(res.value.content!))
  expect(res.value.absolutePath).toBe(join(realpathSync.native(repoImg!), 'logo.svg'))
})

it('file-content keeps a non-text SVG too large past the image cap', async () => {
  // NUL-bearing bytes have no trustworthy source face, so this one stays
  // unreadable rather than being served as text.
  const tinyCap = { ...DEFAULT_CONFIG, maxBytes: 4 }
  const res = succeeded(await askQuery(depsAt(repoImg!), tinyCap, { kind: 'file-content', path: 'blob.svg' }))
  expect(res.ok).toBe(true)
  expect(res.value.tooLarge).toBe(true)
  expect(res.value.variant).toBe('image')
})

it('file-content marks a NUL-containing file as binary', async () => {
  const { writeFileSync } = await import('node:fs')
  writeFileSync(join(repo!, 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0x00, 0x41]))
  const res = succeeded(await askQuery(deps(), DEFAULT_CONFIG, { kind: 'file-content', path: 'blob.bin' }))
  expect(res.ok).toBe(true)
  expect(res.value.variant).toBe('binary')
  expect(res.value.content!).toBe(undefined)
  expect(res.value.size!).toBe(5)
  expect(Number.isFinite(res.value.mtimeMs!) && res.value.mtimeMs! > 0).toBeTruthy()
})

it('file-content rejects an unsafe path', async () => {
  const res = failed(await runQuery(deps(), DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'file-content', path: '../../etc/hosts' } }))
  expect(res.ok).toBe(false)
  expect(res.error.code).toBe('invalid-path')
})

it('file-content reports a deleted file as file-not-found, not a generic error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-gone-'))
  try {
    const { writeFileSync, rmSync } = await import('node:fs')
    writeFileSync(join(dir, 'gone.txt'), 'here')
    const d = depsAt(dir)
    const before = succeeded(await runQuery(d, DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'file-content', path: 'gone.txt' } }))
    expect(before.ok).toBe(true)
    rmSync(join(dir, 'gone.txt'))
    const after = failed(await runQuery(d, DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'file-content', path: 'gone.txt' } }))
    expect(after.ok).toBe(false)
    expect(after.error.code).toBe('file-not-found')
    // A directory that vanished between listing and expansion reads the same.
    const dirAfter = failed(await runQuery(d, DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'dir-list', path: 'vanished' } }))
    expect(dirAfter.ok).toBe(false)
    expect(dirAfter.error.code).toBe('file-not-found')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('show returns commit meta + changed files', async () => {  const hist = succeeded(await askQuery(deps(), DEFAULT_CONFIG, { kind: 'history', limit: 5, skip: 0 }))
  const ref = hist.value.commits.find(c => c.subject.includes('add a'))!.hash
  const res = succeeded(await askQuery(deps(), DEFAULT_CONFIG, { kind: 'show', ref }))
  expect(res.ok).toBe(true)
  expect(res.value.commit!.subject).toBe('feat: add a')
  expect(res.value.stats.some(s => s.path === 'a.txt')).toBeTruthy()
  // a.txt added with 20 lines → +20 / −0, one changed file.
  expect(res.value.stats.length).toBe(1)
  expect(res.value.insertions).toBe(20)
  expect(res.value.deletions).toBe(0)
})

it('show counts a binary file as changed but contributes 0 lines', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-bin-'))
  try {
    const { writeFileSync } = await import('node:fs')
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    // Real binary (embedded NUL) + a one-line text file in the same commit.
    writeFileSync(join(dir, 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0x00, 0xff]))
    writeFileSync(join(dir, 'notes.txt'), 'plain\n')
    await runGit(dir, ['add', '.'])
    await runGit(dir, ['commit', '-qm', 'add binary + text'])
    const d = depsAt(dir)
    const res = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'show', ref: 'HEAD' }))
    expect(res.ok).toBe(true)
    expect(res.value.stats.some(s => s.path === 'blob.bin'), 'binary file in file list').toBeTruthy()
    expect(res.value.stats.length, 'binary + text both counted as files').toBe(2)
    expect(res.value.insertions, 'only the text file contributes a line').toBe(1)
    expect(res.value.deletions).toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('show on a merge commit describes the first-parent diff', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-merge-'))
  try {
    const { writeFileSync } = await import('node:fs')
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    await runGit(dir, ['commit', '--allow-empty', '-qm', 'root'])
    await runGit(dir, ['checkout', '-qb', 'feature'])
    writeFileSync(join(dir, 'f.txt'), 'feature\n')
    await runGit(dir, ['add', 'f.txt'])
    await runGit(dir, ['commit', '-qm', 'feat: f'])
    await runGit(dir, ['checkout', '-q', '-'])
    writeFileSync(join(dir, 'm.txt'), 'main\n')
    await runGit(dir, ['add', 'm.txt'])
    await runGit(dir, ['commit', '-qm', 'feat: m'])
    await runGit(dir, ['merge', '--no-ff', '-q', '-m', 'merge: feature', 'feature'])
    const d = depsAt(dir)
    const head = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'show', ref: 'HEAD' }))
    expect(head.ok).toBe(true)
    expect(head.value.commit!.subject).toBe('merge: feature')
    // The merge brought f.txt into main. git's default combined diff lists
    // nothing here, so a merge must read as what it added to its first parent.
    expect(head.value.stats.map(s => s.path)).toEqual(['f.txt'])
    expect(head.value.stats[0]!.status).toBe('added')
    expect(head.value.insertions).toBe(1)
    expect(head.value.deletions).toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('merge commit list, totals and per-file diff describe the same (first-parent) diff', async () => {
  // The b6d16f1 shape: each hunk of the merge result matches one parent, so
  // git's default --cc patch is empty while --name-status still lists the file
  // (it differs from both parents at blob level) and --numstat serves a
  // first-parent diff. The panel used to pair that 1-file list with the other
  // diff's totals and open an empty pane showing +0/−0.
  const dir = mkdtempSync(join(tmpdir(), 'gp-merge-fp-'))
  try {
    const { writeFileSync } = await import('node:fs')
    const lines = Array.from({ length: 60 }, (_, i) => `line${i + 1}`)
    const withLine = (index: number, text: string) => lines.map((l, i) => (i === index ? text : l)).join('\n') + '\n'
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    writeFileSync(join(dir, 'common.txt'), lines.join('\n') + '\n')
    await runGit(dir, ['add', '.'])
    await runGit(dir, ['commit', '-qm', 'root'])
    await runGit(dir, ['checkout', '-qb', 'feature'])
    writeFileSync(join(dir, 'common.txt'), withLine(54, 'line55-feature'))
    writeFileSync(join(dir, 'feature.txt'), 'feature\n')
    await runGit(dir, ['add', '.'])
    await runGit(dir, ['commit', '-qm', 'feat: feature side'])
    await runGit(dir, ['checkout', '-q', '-'])
    writeFileSync(join(dir, 'common.txt'), withLine(4, 'line5-main'))
    await runGit(dir, ['add', 'common.txt'])
    await runGit(dir, ['commit', '-qm', 'feat: main side'])
    await runGit(dir, ['merge', '--no-ff', '-q', '-m', 'merge: feature', 'feature'])

    const d = depsAt(dir)
    const head = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'show', ref: 'HEAD' }))
    expect(head.ok).toBe(true)
    expect(head.value.stats.map(s => s.path).sort(), 'the merge file list is the change it brought into its first parent').toEqual(['common.txt', 'feature.txt'])
    expect(head.value.insertions).toBe(2)
    expect(head.value.deletions).toBe(1)

    const diff = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'diff', path: 'common.txt', base: 'commit', commit: 'HEAD' }))
    expect(diff.ok).toBe(true)
    expect(diff.value.text).toMatch(/^@@/m)
    expect(diff.value.text).toMatch(/^-line55$/m)
    expect(diff.value.text).toMatch(/^\+line55-feature$/m)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('merge commit built from a conflict resolution reads as its first-parent diff', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-merge-cr-'))
  try {
    const { writeFileSync } = await import('node:fs')
    const write = (name: string, text: string) => writeFileSync(join(dir, name), text)
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    write('common.txt', 'base\n')
    await runGit(dir, ['add', '.'])
    await runGit(dir, ['commit', '-qm', 'root'])
    await runGit(dir, ['checkout', '-qb', 'feature'])
    write('common.txt', 'feature\n')
    write('other.txt', 'other\n')
    await runGit(dir, ['add', '.'])
    await runGit(dir, ['commit', '-qm', 'feat: feature side'])
    await runGit(dir, ['checkout', '-q', '-'])
    write('common.txt', 'main\n')
    await runGit(dir, ['add', 'common.txt'])
    await runGit(dir, ['commit', '-qm', 'feat: main side'])
    expect(() => execFileSync('git', ['merge', '--no-ff', '-m', 'merge: feature', 'feature'], { cwd: dir, stdio: 'pipe' }), 'the merge must conflict so the result differs from both parents').toThrow()
    write('common.txt', 'resolved\n')
    await runGit(dir, ['add', 'common.txt'])
    await runGit(dir, ['commit', '--no-edit', '-q'])

    const d = depsAt(dir)
    const head = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'show', ref: 'HEAD' }))
    expect(head.ok).toBe(true)
    // First parent (main) → merge: common.txt edited (+1/−1) + other.txt added.
    expect(head.value.stats.map(s => s.path).sort()).toEqual(['common.txt', 'other.txt'])
    expect(head.value.insertions).toBe(2)
    expect(head.value.deletions).toBe(1)

    const diff = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'diff', path: 'common.txt', base: 'commit', commit: 'HEAD' }))
    expect(diff.ok).toBe(true)
    expect(diff.value.text).toMatch(/^@@/m)
    expect(diff.value.text).toMatch(/^-main$/m)
    expect(diff.value.text).toMatch(/^\+resolved$/m)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('stage then commit advances HEAD', async () => {
  const staged = succeeded(await runAction(deps(), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'stage', paths: ['a.txt'] } }))
  expect(staged.ok).toBe(true)
  assertSnapshot(staged)
  expect(staged.snapshot.staged).toBe(1)
  const committed = succeeded(await runAction(deps(), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'commit', message: 'chore: update a', paths: ['a.txt'] } }))
  expect(committed.ok).toBe(true)
  const msg = succeeded(await askQuery(deps(), DEFAULT_CONFIG, { kind: 'last-commit-message' }))
  expect(msg.value.message).toBe('chore: update a')
})

it('commit with nothing staged reports nothing-to-commit, not a raw git line', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-it-nothing-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    await runGit(dir, ['commit', '--allow-empty', '-qm', 'init'])
    const refused = failed(await runAction(depsAt(dir), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'commit', message: 'chore: noop' } }))
    expect(refused.ok).toBe(false)
    // git explains this refusal on stdout and leaves stderr empty; the code is
    // what the client localizes.
    expect(refused.error.code).toBe('nothing-to-commit')
    expect(refused.error.message).toBe('')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('image-diff serves old/new data URLs per base', async () => {
  const d = depsAt(repoImg!)
  const b64 = (s: string) => Buffer.from(s).toString('base64')
  const url = (s: string) => `data:image/png;base64,${b64(s)}`
  const query = <K extends GitQuery['kind']> (q: GitQuery & { readonly kind: K }) => askQuery<K>(d, DEFAULT_CONFIG, q)

  // worktree row: index (v1) vs working file (v2).
  const wt = succeeded(await query({ kind: 'image-diff', path: 'img.png', base: 'worktree' }))
  expect(wt.ok).toBe(true)
  expect(wt.value.kind).toBe('image-diff')
  expect(wt.value.mime).toBe('image/png')
  expect(wt.value.old).toBe(url('PNG-v1-bytes'))
  expect(wt.value.new).toBe(url('PNG-v2-bytes'))

  // untracked image: only the new side exists.
  const un = succeeded(await query({ kind: 'image-diff', path: 'img2.png', base: 'worktree' }))
  expect(un.ok).toBe(true)
  expect(un.value.old).toBe(undefined)
  expect(un.value.new).toBe(url('PNG-untracked'))

  // staged row: HEAD (v1) vs index (v2 after add).
  await runGit(repoImg!, ['add', 'img.png'])
  const st = succeeded(await query({ kind: 'image-diff', path: 'img.png', base: 'staged' }))
  expect(st.ok).toBe(true)
  expect(st.value.old).toBe(url('PNG-v1-bytes'))
  expect(st.value.new).toBe(url('PNG-v2-bytes'))

  // commit row: parent (v1) vs commit (v2).
  await runGit(repoImg!, ['commit', '-qm', 'img v2'])
  const hist = succeeded(await query({ kind: 'history', limit: 1, skip: 0 }))
  const hash = hist.value.commits[0]!.hash
  const cm = succeeded(await query({ kind: 'image-diff', path: 'img.png', base: 'commit', commit: hash }))
  expect(cm.ok).toBe(true)
  expect(cm.value.old).toBe(url('PNG-v1-bytes'))
  expect(cm.value.new).toBe(url('PNG-v2-bytes'))
})

it('image-diff guards: non-image mime, missing side, invalid path', async () => {
  const d = depsAt(repoImg!)
  const query = <K extends GitQuery['kind']> (q: GitQuery & { readonly kind: K }) => askQuery<K>(d, DEFAULT_CONFIG, q)

  // A non-image extension resolves mime: null so the client keeps the text path.
  const txt = succeeded(await query({ kind: 'image-diff', path: 'notes.txt', base: 'worktree' }))
  expect(txt.ok).toBe(true)
  expect(txt.value.mime).toBe(null)
  expect(txt.value.old).toBe(undefined)

  // Deleted file: the worktree side is gone (it was never indexed either).
  const { unlinkSync } = await import('node:fs')
  unlinkSync(join(repoImg!, 'img2.png'))
  const del = succeeded(await query({ kind: 'image-diff', path: 'img2.png', base: 'worktree' }))
  expect(del.ok).toBe(true)
  expect(del.value.new).toBe(undefined)
  expect(del.value.old).toBe(undefined)

  // Path traversal is rejected before any git/fs work.
  const bad = failed(await query({ kind: 'image-diff', path: '../evil.png', base: 'worktree' }))
  expect(bad.ok).toBe(false)
  expect(bad.error.code).toBe('invalid-path')
})

it('image-diff flags a side over the configured payload cap', async () => {
  // The per-side cap rides config.maxBytes; a tiny cap makes any real file
  // exceed it, so both sides resolve to tooLarge without a large fixture.
  const tinyCap = { ...DEFAULT_CONFIG, maxBytes: 8 }
  const res = succeeded(await askQuery(depsAt(repoImg!), tinyCap, { kind: 'image-diff', path: 'img.png', base: 'worktree' }))
  expect(res.ok).toBe(true)
  expect(res.value.kind).toBe('image-diff')
  expect(res.value.tooLarge).toBe(true)
  expect(res.value.old).toBe(undefined)
  expect(res.value.new).toBe(undefined)
})

// ── injection regression (C1/C2): a `-`-prefixed ref must never reach an
//    option position; the classic vector `--output=<file>` writes outside the
//    output cap. We assert the endpoint rejects it AND no file lands on disk.
it('history rejects an option-injecting ref and writes no file', async () => {
  const marker = join(repo!, 'HIST_INJECT_MARKER')
  const res = failed(await runQuery(deps(), DEFAULT_CONFIG, {
    sessionId: SID,
    query: { kind: 'history', limit: 5, skip: 0, ref: `--output=${marker}` },
  }))
  expect(res.ok).toBe(false)
  expect(res.error.code).toBe('invalid-name')
  await expect(stat(marker), 'no file was written by the injected --output').rejects.toThrow()
})

it('show rejects an option-injecting ref', async () => {
  const res = failed(await runQuery(deps(), DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'show', ref: '--output=/tmp/gp-show-inject' } }))
  expect(res.ok).toBe(false)
  expect(res.error.code).toBe('invalid-name')
})

it('commit-base diff rejects an option-injecting commit', async () => {
  const marker = join(repo!, 'DIFF_INJECT_MARKER')
  const res = failed(await runQuery(deps(), DEFAULT_CONFIG, {
    sessionId: SID,
    query: { kind: 'diff', path: 'a.txt', base: 'commit', commit: `--output=${marker}` },
  }))
  expect(res.ok).toBe(false)
  expect(res.error.code).toBe('invalid-name')
  await expect(stat(marker), 'no file was written by the injected --output').rejects.toThrow()
})

it('branch-checkout rejects a dash-prefixed name (would run git checkout -f)', async () => {
  const res = failed(await runAction(deps(), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'branch-checkout', name: '-f' } }))
  expect(res.ok).toBe(false)
  expect(res.error.code).toBe('invalid-name')
})

// ── branch switch (checkout) ─────────────────────────────────────────────
/** A repo whose HEAD and the branch `other` differ on a.txt, so a local edit to
 * a.txt is what git refuses to clobber on a switch. */
async function switchRepo (prefix: string): Promise<string> {
  const dir = await freshRepo(prefix)
  const { writeFileSync } = await import('node:fs')
  writeFileSync(join(dir, 'a.txt'), 'two\n')
  await runGit(dir, ['add', 'a.txt'])
  await runGit(dir, ['commit', '-qm', 'feat: two'])
  await runGit(dir, ['branch', 'other', 'HEAD~1'])
  return dir
}

it('branch-checkout into a conflicting dirty work tree is refused (local-changes-block)', async () => {
  const dir = await switchRepo('gp-switch-dirty-')
  try {
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(dir, 'a.txt'), 'local edit\n')
    const res = failed(await runAction(depsAt(dir), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'branch-checkout', name: 'other' } }))
    expect(res.ok).toBe(false)
    expect(res.error.code).toBe('local-changes-block')
    expect(await readFile(join(dir, 'a.txt'), 'utf8'), 'a refused switch leaves the work tree untouched').toBe('local edit\n')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('stash-then-switch stashes the local changes and switches the branch', async () => {
  const dir = await switchRepo('gp-switch-stash-')
  try {
    const d = depsAt(dir)
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(dir, 'a.txt'), 'local edit\n')
    writeFileSync(join(dir, 'untracked.txt'), 'new\n')
    const res = await runAction(d, DEFAULT_CONFIG, {
      sessionId: SID,
      action: { kind: 'branch-checkout', name: 'other', stashMessage: 'gp: switch to other' },
    })
    expect(res.ok, JSON.stringify(res.ok ? {} : res.error)).toBe(true)
    assertSnapshot(res)
    expect(res.snapshot.branch).toBe('other')
    expect(await readFile(join(dir, 'a.txt'), 'utf8'), 'the switch landed on the target branch content').toBe('one\n')
    await expect(stat(join(dir, 'untracked.txt')), 'the untracked file went into the stash (git -u) too').rejects.toThrow()
    const stash = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'stash-list' }))
    expect(stash.value.entries.length, 'the changes are recoverable from the stash stack').toBe(1)
    expect(stash.value.entries[0]!.message).toMatch(/gp: switch to other/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('stash-then-switch with nothing stashable reports the block, not a stashed state', async () => {
  const dir = await switchRepo('gp-switch-noop-')
  try {
    const d = depsAt(dir)
    // A clean work tree: `git stash push -u` prints "No local changes to save"
    // and exits 0, so the checkout that follows would be refused again —
    // reporting a stash (or a plain refusal) here would both be misleading.
    const res = failed(await runAction(d, DEFAULT_CONFIG, {
      sessionId: SID,
      action: { kind: 'branch-checkout', name: 'other', stashMessage: 'gp: switch' },
    }))
    expect(res.ok).toBe(false)
    expect(res.error.code).toBe('local-changes-block')
    const stash = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'stash-list' }))
    expect(stash.value.entries.length, 'no stash entry was created').toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('stash-then-switch keeps the stash and reports stash-switch-failed when the switch still fails', async () => {
  const dir = await switchRepo('gp-switch-partial-')
  const wt = mkdtempSync(join(tmpdir(), 'gp-switch-wt-'))
  try {
    const d = depsAt(dir)
    const { writeFileSync } = await import('node:fs')
    // `other` is checked out in a second worktree, so git refuses to switch to
    // it here — but only after the stash step already moved the changes.
    await runGit(dir, ['worktree', 'add', '-q', wt, 'other'])
    writeFileSync(join(dir, 'a.txt'), 'local edit\n')
    const res = failed(await runAction(d, DEFAULT_CONFIG, {
      sessionId: SID,
      action: { kind: 'branch-checkout', name: 'other', stashMessage: 'gp: switch' },
    }))
    expect(res.ok).toBe(false)
    expect(res.error.code, JSON.stringify(res.error)).toBe('stash-switch-failed')
    expect(await readFile(join(dir, 'a.txt'), 'utf8'), 'the stash took the local edit away').toBe('two\n')
    const stash = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'stash-list' }))
    expect(stash.value.entries.length, 'the stash is kept, so the changes are recoverable').toBe(1)
  } finally {
    await runGit(dir, ['worktree', 'remove', '--force', wt]).catch(() => {})
    rmSync(wt, { recursive: true, force: true })
    rmSync(dir, { recursive: true, force: true })
  }
})

it('stash-then-switch reports stash-switch-failed when the switch step times out, is cancelled, or git is unavailable', async () => {
  const dir = await switchRepo('gp-switch-transport-')
  try {
    const d = depsAt(dir)
    const realRun = d.run.run.bind(d.run)
    const { writeFileSync } = await import('node:fs')
    // Transport-level failures are not git refusals, but the stash step has
    // already moved the changes: all three must report the partial state (with
    // the underlying cause riding along) instead of a plain timeout/cancel that
    // reads as "nothing happened".
    const stubCheckout = (impl: () => Promise<GitRunResult>): GitRunner => ({ run: (argv, opts) => (argv.includes('checkout') ? impl() : realRun(argv, opts)) })
    const idle = { exitCode: null, stdout: '', stderr: '', timedOut: false, cancelled: false, stdoutLossy: false }
    const modes = [
      { stub: stubCheckout(async () => ({ ...idle, timedOut: true })), reason: /timed out/ },
      { stub: stubCheckout(async () => ({ ...idle, cancelled: true })), reason: /cancelled/ },
      { stub: stubCheckout(async () => { throw new Error('spawn git ENOENT') }), reason: /spawn git ENOENT/ },
    ]
    for (const [i, mode] of modes.entries()) {
      // Each attempt must really stash: the checkout is stubbed (HEAD never
      // moves), so write a fresh edit that differs from HEAD every round —
      // re-writing the same content would make `git stash push` a no-op.
      writeFileSync(join(dir, 'a.txt'), `local edit ${i}\n`)
      const res = failed(await runAction({ ...d, run: mode.stub }, DEFAULT_CONFIG, {
        sessionId: SID,
        action: { kind: 'branch-checkout', name: 'other', stashMessage: 'gp: switch' },
      }))
      expect(res.ok, JSON.stringify(res.error ?? {})).toBe(false)
      expect(res.error.code, JSON.stringify(res.error)).toBe('stash-switch-failed')
      expect(res.error.message, 'the underlying cause rides along').toMatch(mode.reason)
      expect(res.error.message, 'the failing step is identified').toMatch(/step 2\/2/)
    }
    expect(await readFile(join(dir, 'a.txt'), 'utf8'), 'the switch never landed').toBe('two\n')
    const stash = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'stash-list' }))
    expect(stash.value.entries.length, 'every attempt left its stash entry recoverable').toBe(modes.length)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('branch-checkout of a missing branch maps to not-found', async () => {
  const dir = await freshRepo('gp-switch-missing-')
  try {
    const res = failed(await runAction(depsAt(dir), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'branch-checkout', name: 'nope' } }))
    expect(res.ok).toBe(false)
    expect(res.error.code).toBe('not-found')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('branch-checkout with createFrom creates a local branch that tracks the remote ref', async () => {
  const dir = await freshRepo('gp-switch-track-')
  try {
    const d = depsAt(dir)
    await runGit(dir, ['remote', 'add', 'origin', 'https://example.invalid/x.git'])
    await runGit(dir, ['update-ref', 'refs/remotes/origin/dev', 'HEAD'])
    const res = await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'branch-checkout', name: 'dev', createFrom: 'origin/dev' } })
    expect(res.ok, JSON.stringify(res.ok ? {} : res.error)).toBe(true)
    assertSnapshot(res)
    expect(res.snapshot.branch).toBe('dev')
    const upstream = execFileSync('git', ['config', '--get', 'branch.dev.merge'], { cwd: dir }).toString().trim()
    expect(upstream, 'the new branch tracks the remote branch, not a detached HEAD').toBe('refs/heads/dev')
    expect(execFileSync('git', ['config', '--get', 'branch.dev.remote'], { cwd: dir }).toString().trim()).toBe('origin')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('branch-checkout with createFrom on a stale remote ref fails without creating the branch', async () => {
  const dir = await freshRepo('gp-switch-stale-')
  try {
    // A refs/remotes entry whose remote is no longer configured: git can create
    // the branch but cannot set up tracking, so it aborts before switching.
    await runGit(dir, ['update-ref', 'refs/remotes/origin/dev', 'HEAD'])
    const res = failed(await runAction(depsAt(dir), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'branch-checkout', name: 'dev', createFrom: 'origin/dev' } }))
    expect(res.ok).toBe(false)
    expect(res.error.code).toBe('git-error')
    expect(res.error.message).toMatch(/tracking information/)
    const branches = execFileSync('git', ['branch', '--list', 'dev'], { cwd: dir }).toString().trim()
    expect(branches, 'no half-created branch is left behind').toBe('')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── snapshot edge states (T3) ────────────────────────────────────────────
it('snapshot on an unborn repo reports unborn / null branch head', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-unborn-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    const res = succeeded(await snapshotForSession(depsAt(dir), DEFAULT_CONFIG, SID))
    expect(res.ok).toBe(true)
    expect(res.value.unborn).toBe(true)
    expect(res.value.head).toBe(null)
    expect(res.value.dirty).toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('snapshot on a clean committed repo is not dirty and has zero counts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-clean-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    await runGit(dir, ['commit', '--allow-empty', '-qm', 'init'])
    const res = succeeded(await snapshotForSession(depsAt(dir), DEFAULT_CONFIG, SID))
    expect(res.ok).toBe(true)
    expect(res.value.unborn).toBe(false)
    expect(res.value.dirty).toBe(false)
    expect(res.value.staged + res.value.modified + res.value.untracked).toBe(0)
    expect(res.value.stats.fileCount).toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('resolveWorkspace failures surface typed codes', async () => {
  // No cwd for the session → cwd-unavailable.
  const noCwd = { ...depsAt(repo!), sessions: { liveCwd: () => undefined, persistedMeta: async () => undefined } }
  const a = failed(await snapshotForSession(noCwd, DEFAULT_CONFIG, SID))
  expect(a.ok).toBe(false)
  expect(a.error.code).toBe('cwd-unavailable')

  // A cwd that is not a git repo → not-a-git-repo (pill preference preserved).
  const plainDir = mkdtempSync(join(tmpdir(), 'gp-plain-'))
  try {
    const b = failed(await snapshotForSession(depsAt(plainDir), DEFAULT_CONFIG, SID))
    expect(b.ok).toBe(false)
    expect(b.error.code).toBe('not-a-git-repo')
    assertFailure(b, 'not-a-git-repo')
    expect(b.error.showInputPill).toBe(true)
    expect(b.markerStyle, 'a failure still carries the appearance for the degraded label').toBe('pill')
  } finally {
    rmSync(plainDir, { recursive: true, force: true })
  }
})

/** deps whose git runner always fails to spawn — simulates git not installed. */
function depsNoGit (dir: string): SnapshotDeps {
  return { ...depsAt(dir), run: { run: async () => { throw new Error('spawn git ENOENT') } } }
}

it('git-not-installed inside a repo → git-unavailable with isGitRepo true', async () => {
  // `repo` has a real `.git`, so the filesystem probe reports a repo even though
  // git itself cannot run.
  const res = failed(await snapshotForSession(depsNoGit(repo!), DEFAULT_CONFIG, SID))
  expect(res.ok).toBe(false)
  expect(res.error.code).toBe('git-unavailable')
  assertFailure(res, 'git-unavailable')
  expect(res.error.isGitRepo).toBe(true)
  expect(res.error.cwd !== undefined && res.error.cwd !== '', 'cwd is carried for the browse fallback').toBeTruthy()
})

it('git-not-installed outside a repo → git-unavailable with isGitRepo false', async () => {
  const plainDir = mkdtempSync(join(tmpdir(), 'gp-nogit-plain-'))
  try {
    // The repo probe walks up from the cwd looking for `.git`, and the temp
    // directory may itself sit inside a checkout (a sandbox whose only writable
    // temp dir is in the work tree). Hide every `.git` above the fixture so the
    // case is "no repository anywhere up the chain" wherever the test runs.
    const base = depsNoGit(plainDir)
    const inside = realpathSync.native(plainDir) + sep
    const fs = { ...base.fs, stat: async (p: string) => {
      if (p.endsWith(sep + '.git') && !p.startsWith(inside)) throw Object.assign(new Error('ENOENT: ' + p), { code: 'ENOENT' })
      return base.fs.stat(p)
    } }
    const res = failed(await snapshotForSession({ ...base, fs }, DEFAULT_CONFIG, SID))
    expect(res.ok).toBe(false)
    expect(res.error.code).toBe('git-unavailable')
    assertFailure(res, 'git-unavailable')
    expect(res.error.isGitRepo).toBe(false)
  } finally {
    rmSync(plainDir, { recursive: true, force: true })
  }
})

it('git-not-installed still lists the directory via the cwd browse root', async () => {
  // The file browser must keep working with git absent: dir-list falls back to
  // the plain cwd (no git ignore info, hence no `ignored` flags).
  const dir = mkdtempSync(join(tmpdir(), 'gp-nogit-browse-'))
  try {
    const { writeFileSync, mkdirSync } = await import('node:fs')
    writeFileSync(join(dir, 'top.txt'), 'hi\n')
    mkdirSync(join(dir, 'sub'))
    const res = succeeded(await askQuery(depsNoGit(dir), DEFAULT_CONFIG, { kind: 'dir-list', path: '' }))
    expect(res.ok, 'dir-list succeeds without git').toBe(true)
    const names = res.value.entries.map(e => e.name).sort()
    expect(names).toEqual(['sub', 'top.txt'])
    expect(res.value.entries.every(e => e.ignored === undefined), 'no git ignore info without git').toBeTruthy()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('worktree-stats sums insertions across multiple untracked files (H1)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-unt-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    await runGit(dir, ['commit', '--allow-empty', '-qm', 'init'])
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(dir, 'u1.txt'), 'a\nb\n')
    writeFileSync(join(dir, 'u2.txt'), 'c\nd\ne\n')
    const res = succeeded(await askQuery(depsAt(dir), DEFAULT_CONFIG, { kind: 'worktree-stats' }))
    expect(res.ok).toBe(true)
    expect(res.value.stats.untracked).toBe(2)
    // 2 + 3 = 5 insertions across the two untracked files (previously 0 because
    // a single multi-path --no-index run failed with exit 129).
    expect(res.value.stats.insertions).toBe(5)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('discard removes an untracked file from the work tree (H6)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-disc-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    await runGit(dir, ['commit', '--allow-empty', '-qm', 'init'])
    const { writeFileSync, existsSync } = await import('node:fs')
    writeFileSync(join(dir, 'u.txt'), 'junk\n')
    const res = succeeded(await runAction(depsAt(dir), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'discard', paths: ['u.txt'] } }))
    expect(res.ok, 'discard of an untracked file succeeds instead of failing on pathspec').toBe(true)
    expect(existsSync(join(dir, 'u.txt')), 'the untracked file is deleted').toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('discard restores a tracked file and removes only the selected nested untracked leaf in one batch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-discmixed-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    const { mkdirSync, writeFileSync, existsSync, readFileSync } = await import('node:fs')
    writeFileSync(join(dir, 'tracked.txt'), 'original\n')
    await runGit(dir, ['add', 'tracked.txt'])
    await runGit(dir, ['commit', '-qm', 'base'])
    writeFileSync(join(dir, 'tracked.txt'), 'changed\n')
    mkdirSync(join(dir, 'newdir', 'sub'), { recursive: true })
    writeFileSync(join(dir, 'newdir', 'sub', 'selected.txt'), 'remove me\n')
    writeFileSync(join(dir, 'newdir', 'sub', 'sibling.txt'), 'keep me\n')
    const deps = depsAt(dir)
    const snap = succeeded(await snapshotForSession(deps, DEFAULT_CONFIG, SID))
    expect(snap.ok).toBe(true)
    expect(snap.value.untrackedCollapsed ?? false).toBe(false)
    expect(snap.value.truncated).toBe(false)
    expect(snap.value.changes.map(c => [c.path, c.status, c.staged, c.isDirectory])).toEqual([
      ['tracked.txt', 'modified', false, false],
      ['newdir/sub/selected.txt', 'untracked', false, false],
      ['newdir/sub/sibling.txt', 'untracked', false, false],
    ])
    const paths = snap.value.changes
      .filter(c => c.path === 'tracked.txt' || c.path === 'newdir/sub/selected.txt')
      .map(c => c.path)
    expect(paths.length, 'the batch selects both snapshot rows').toBe(2)
    const res = succeeded(await runAction(deps, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'discard', paths } }))
    expect(res.ok).toBe(true)
    assertSnapshot(res)
    expect(readFileSync(join(dir, 'tracked.txt'), 'utf8'), 'the tracked half was restored').toBe('original\n')
    expect(existsSync(join(dir, 'newdir', 'sub', 'selected.txt')), 'the selected leaf was deleted').toBe(false)
    expect(readFileSync(join(dir, 'newdir', 'sub', 'sibling.txt'), 'utf8'), 'the unselected sibling is untouched').toBe('keep me\n')
    expect(res.snapshot.untrackedCollapsed ?? false).toBe(false)
    expect(res.snapshot.changes.map(c => [c.path, c.status])).toEqual([['newdir/sub/sibling.txt', 'untracked']])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

async function assertUntrackedDirectorySnapshot (
  deps: SnapshotDeps, config: GitPanelConfig, paths: readonly string[], collapsed: boolean,
): Promise<void> {
  const snap = succeeded(await snapshotForSession(deps, config, SID))
  expect(snap.ok).toBe(true)
  expect(snap.value.changes.map(c => [c.path, c.status, c.isDirectory])).toEqual(paths.map(path => [path, 'untracked', true]))
  expect(snap.value.untrackedCollapsed ?? false).toBe(collapsed)
  expect(snap.value.truncated, 'every selected directory fits in the snapshot').toBe(false)
}

it('discard removes a collapsed untracked directory (recursively) from the work tree', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-discdir-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    await runGit(dir, ['commit', '--allow-empty', '-qm', 'init'])
    const { mkdirSync, writeFileSync, existsSync } = await import('node:fs')
    mkdirSync(join(dir, 'newdir', 'sub'), { recursive: true })
    writeFileSync(join(dir, 'newdir', 'a.txt'), 'x\n')
    writeFileSync(join(dir, 'newdir', 'sub', 'b.txt'), 'y\n')
    // Two leaf entries exceed the cap; normal status folds them into one row.
    const config = { ...DEFAULT_CONFIG, maxChanges: 1 }
    await assertUntrackedDirectorySnapshot(depsAt(dir), config, ['newdir'], true)
    const res = succeeded(await runAction(depsAt(dir), config, { sessionId: SID, action: { kind: 'discard', paths: ['newdir'] } }))
    expect(res.ok, 'discarding an untracked directory succeeds instead of no-oping on EISDIR').toBe(true)
    expect(existsSync(join(dir, 'newdir')), 'the directory and its contents are gone').toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('discard refuses an untracked directory that is itself a repository (issue #46)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-nested-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    await runGit(dir, ['commit', '--allow-empty', '-qm', 'init'])
    const { mkdirSync, writeFileSync, existsSync } = await import('node:fs')
    mkdirSync(join(dir, 'nested'))
    await runGit(join(dir, 'nested'), ['init', '-q'])
    writeFileSync(join(dir, 'nested', 'x.txt'), 'x\n')
    await assertUntrackedDirectorySnapshot(depsAt(dir), DEFAULT_CONFIG, ['nested'], false)
    const res = failed(await runAction(depsAt(dir), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'discard', paths: ['nested'] } }))
    expect(res.ok, 'a nested repository is refused instead of deleted').toBe(false)
    expect(res.error.code).toBe('nested-repo')
    expect(existsSync(join(dir, 'nested', '.git')), 'the inner repository is intact').toBe(true)
    expect(existsSync(join(dir, 'nested', 'x.txt')), 'nothing inside it was removed').toBe(true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('discard refuses a submodule-style entry (its .git is a file)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-submod-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    await runGit(dir, ['commit', '--allow-empty', '-qm', 'init'])
    const { mkdirSync, writeFileSync, existsSync } = await import('node:fs')
    mkdirSync(join(dir, 'sub'))
    writeFileSync(join(dir, 'sub', '.git'), 'gitdir: ../.git/modules/sub\n')
    writeFileSync(join(dir, 'sub', 'y.txt'), 'y\n')
    writeFileSync(join(dir, 'sub', 'z.txt'), 'z\n')
    // An unresolved gitdir file is expanded by -uall; collapse its two leaves
    // so the selected row reaches the .git-file repository guard.
    const config = { ...DEFAULT_CONFIG, maxChanges: 1 }
    await assertUntrackedDirectorySnapshot(depsAt(dir), config, ['sub'], true)
    const res = failed(await runAction(depsAt(dir), config, { sessionId: SID, action: { kind: 'discard', paths: ['sub'] } }))
    expect(res.ok, 'a submodule-shaped entry is refused too').toBe(false)
    expect(res.error.code).toBe('nested-repo')
    expect(existsSync(join(dir, 'sub', '.git')), 'the gitdir file is intact').toBe(true)
    expect(existsSync(join(dir, 'sub', 'y.txt')), 'the entry is untouched').toBe(true)
    expect(existsSync(join(dir, 'sub', 'z.txt')), 'neither leaf was removed').toBe(true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('discard refuses a bare repository directory (no .git, HEAD + objects + refs)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-bare-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    await runGit(dir, ['commit', '--allow-empty', '-qm', 'init'])
    await runGit(dir, ['init', '--bare', '-q', 'bare.git'])
    const { existsSync } = await import('node:fs')
    const expanded = succeeded(await snapshotForSession(depsAt(dir), DEFAULT_CONFIG, SID))
    expect(expanded.ok).toBe(true)
    expect(expanded.value.untrackedCollapsed ?? false).toBe(false)
    expect(expanded.value.changes.length > 1).toBeTruthy()
    expect(expanded.value.changes.every(c => c.path.startsWith('bare.git/') && c.status === 'untracked' && !c.isDirectory), 'bare repository files are expanded by default').toBeTruthy()
    const config = { ...DEFAULT_CONFIG, maxChanges: 1 }
    await assertUntrackedDirectorySnapshot(depsAt(dir), config, ['bare.git'], true)
    const res = failed(await runAction(depsAt(dir), config, { sessionId: SID, action: { kind: 'discard', paths: ['bare.git'] } }))
    expect(res.ok, 'a bare repository is refused too').toBe(false)
    expect(res.error.code).toBe('nested-repo')
    expect(existsSync(join(dir, 'bare.git', 'HEAD')), 'the bare repository is intact').toBe(true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('a plain directory that merely contains a repository is still discarded as a whole (#46 boundary)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-outerdir-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    await runGit(dir, ['commit', '--allow-empty', '-qm', 'init'])
    const { mkdirSync, writeFileSync, existsSync } = await import('node:fs')
    mkdirSync(join(dir, 'outer', 'inner'), { recursive: true })
    await runGit(join(dir, 'outer', 'inner'), ['init', '-q'])
    writeFileSync(join(dir, 'outer', 'inner', 'z.txt'), 'z\n')
    writeFileSync(join(dir, 'outer', 'ordinary.txt'), 'ordinary\n')
    // The nested repository row plus the ordinary file exceed the cap and
    // collapse to outer. Only an entry that is itself a repository is refused.
    const config = { ...DEFAULT_CONFIG, maxChanges: 1 }
    await assertUntrackedDirectorySnapshot(depsAt(dir), config, ['outer'], true)
    const res = succeeded(await runAction(depsAt(dir), config, { sessionId: SID, action: { kind: 'discard', paths: ['outer'] } }))
    expect(res.ok).toBe(true)
    expect(existsSync(join(dir, 'outer')), 'the containing directory goes away as a whole').toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('a failed untracked removal surfaces as an error instead of a silent success', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-discfail-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    const { writeFileSync, existsSync, readFileSync } = await import('node:fs')
    writeFileSync(join(dir, 't.txt'), 'v1\n')
    await runGit(dir, ['add', 't.txt'])
    await runGit(dir, ['commit', '-qm', 'add t'])
    writeFileSync(join(dir, 't.txt'), 'v2\n')
    writeFileSync(join(dir, 'u.txt'), 'junk\n')
    const deps = depsAt(dir)
    deps.fs.remove = async () => { throw new Error('EACCES: permission denied') }
    // The batch carries a tracked path too: it never reaches `git restore`
    // (the untracked deletions run first and abort), so the message must say
    // so — "could not discard 1" alone would hide the un-restored tracked half.
    const res = failed(await runAction(deps, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'discard', paths: ['u.txt', 't.txt'] } }))
    expect(res.ok, 'the removal failure is reported, not swallowed').toBe(false)
    expect(res.error.code).toBe('git-error')
    expect(res.error.message, 'names the path that failed').toMatch(/could not discard 1 path\(s\): u\.txt: EACCES/)
    expect(res.error.message, 'also names the tracked half that was skipped').toMatch(/1 tracked path\(s\) not restored$/)
    expect(existsSync(join(dir, 'u.txt')), 'the file is still there — the ui must not claim success').toBe(true)
    expect(readFileSync(join(dir, 't.txt'), 'utf8'), 'the tracked file really was not restored').toBe('v2\n')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('a directory of three plain files named like bare markers is not mistaken for a repository', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-lookalike-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    await runGit(dir, ['commit', '--allow-empty', '-qm', 'init'])
    const { mkdirSync, writeFileSync, existsSync } = await import('node:fs')
    mkdirSync(join(dir, 'plain'))
    writeFileSync(join(dir, 'plain', 'HEAD'), 'not a repo\n')
    writeFileSync(join(dir, 'plain', 'objects'), 'a file, not a directory\n')
    writeFileSync(join(dir, 'plain', 'refs'), 'a file, not a directory\n')
    // The bare-layout check types the markers: only a HEAD *file* beside
    // objects/ and refs/ *directories* counts, so this ordinary folder must
    // be discarded rather than refused as a repository.
    const config = { ...DEFAULT_CONFIG, maxChanges: 1 }
    await assertUntrackedDirectorySnapshot(depsAt(dir), config, ['plain'], true)
    const res = succeeded(await runAction(depsAt(dir), config, { sessionId: SID, action: { kind: 'discard', paths: ['plain'] } }))
    expect(res.ok, 'files named like bare markers do not make a repository').toBe(true)
    expect(existsSync(join(dir, 'plain')), 'the ordinary directory is discarded as a whole').toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('a bare repository whose objects/ is a symlink to a directory is still refused', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-baresym-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    await runGit(dir, ['commit', '--allow-empty', '-qm', 'init'])
    await runGit(dir, ['init', '--bare', '-q', 'bare.git'])
    const { mkdirSync, existsSync } = await import('node:fs')
    // Shared-object layouts point objects/ at a sibling directory. The marker
    // typing must follow the symlink: refusing is the safe direction here.
    rmSync(join(dir, 'bare.git', 'objects'), { recursive: true, force: true })
    mkdirSync(join(dir, 'shared-objects'))
    if (!linkOrSkip(t, join(dir, 'shared-objects'), join(dir, 'bare.git', 'objects'), 'dir')) return
    const config = { ...DEFAULT_CONFIG, maxChanges: 1 }
    await assertUntrackedDirectorySnapshot(depsAt(dir), config, ['bare.git'], true)
    const res = failed(await runAction(depsAt(dir), config, { sessionId: SID, action: { kind: 'discard', paths: ['bare.git'] } }))
    expect(res.ok, 'a bare repository with a symlinked objects/ is refused too').toBe(false)
    expect(res.error.code).toBe('nested-repo')
    expect(existsSync(join(dir, 'bare.git', 'HEAD')), 'the bare repository is intact').toBe(true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('a dangling objects symlink (shared store gone) is still refused as a repository', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-baredangle-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    await runGit(dir, ['commit', '--allow-empty', '-qm', 'init'])
    await runGit(dir, ['init', '--bare', '-q', 'bare.git'])
    const { existsSync, rmSync: rm } = await import('node:fs')
    // A shared-object layout whose target is not there right now (unmounted
    // volume, moved directory). refs/ and HEAD are still real data, so the
    // entry must count as a repository rather than be deleted as a stale dir.
    rm(join(dir, 'bare.git', 'objects'), { recursive: true, force: true })
    if (!linkOrSkip(t, join(dir, 'nowhere-objects'), join(dir, 'bare.git', 'objects'), 'dangling-dir')) return
    const config = { ...DEFAULT_CONFIG, maxChanges: 1 }
    await assertUntrackedDirectorySnapshot(depsAt(dir), config, ['bare.git'], true)
    const res = failed(await runAction(depsAt(dir), config, { sessionId: SID, action: { kind: 'discard', paths: ['bare.git'] } }))
    expect(res.ok, 'a bare repository with a dangling objects/ symlink is refused').toBe(false)
    expect(res.error.code).toBe('nested-repo')
    expect(existsSync(join(dir, 'bare.git', 'HEAD')), 'its HEAD/refs were not deleted').toBe(true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('a bare repository whose refs/ or HEAD is a dangling symlink is refused too', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-baredangle2-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    await runGit(dir, ['commit', '--allow-empty', '-qm', 'init'])
    const { writeFileSync, existsSync, rmSync: rm } = await import('node:fs')
    // Same rule for the other two markers: an unreadable symlink is a store
    // that is not where it should be, not an ordinary untracked directory.
    await runGit(dir, ['init', '--bare', '-q', 'refs-link.git'])
    rm(join(dir, 'refs-link.git', 'refs'), { recursive: true, force: true })
    if (!linkOrSkip(t, join(dir, 'nowhere-refs'), join(dir, 'refs-link.git', 'refs'), 'dangling-dir')) return
    const config = { ...DEFAULT_CONFIG, maxChanges: 2 }
    await assertUntrackedDirectorySnapshot(depsAt(dir), config, ['refs-link.git'], true)
    const viaRefs = failed(await runAction(depsAt(dir), config, { sessionId: SID, action: { kind: 'discard', paths: ['refs-link.git'] } }))
    expect(viaRefs.ok, 'a dangling refs/ symlink stays a repository').toBe(false)
    expect(viaRefs.error.code).toBe('nested-repo')
    expect(existsSync(join(dir, 'refs-link.git', 'HEAD')), 'its HEAD was not deleted').toBe(true)

    // A plain directory whose HEAD is a dangling symlink, beside real objects/
    // and refs/ directories, is refused for the same reason.
    const { mkdirSync } = await import('node:fs')
    mkdirSync(join(dir, 'head-link', 'objects'), { recursive: true })
    mkdirSync(join(dir, 'head-link', 'refs'), { recursive: true })
    writeFileSync(join(dir, 'head-link', 'objects', 'x'), 'x\n')
    writeFileSync(join(dir, 'head-link', 'objects', 'y'), 'y\n')
    if (!linkOrSkip(t, join(dir, 'nowhere-head'), join(dir, 'head-link', 'HEAD'))) return
    await assertUntrackedDirectorySnapshot(depsAt(dir), config, ['head-link', 'refs-link.git'], true)
    const viaHead = failed(await runAction(depsAt(dir), config, { sessionId: SID, action: { kind: 'discard', paths: ['head-link'] } }))
    expect(viaHead.ok, 'a dangling HEAD symlink stays a repository').toBe(false)
    expect(viaHead.error.code).toBe('nested-repo')
    expect(existsSync(join(dir, 'head-link')), 'the entry was not removed').toBe(true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('a repository appearing after the batch pre-flight is caught by the per-path re-check', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-race-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    await runGit(dir, ['commit', '--allow-empty', '-qm', 'init'])
    const { mkdirSync, writeFileSync, existsSync } = await import('node:fs')
    mkdirSync(join(dir, 'morph'))
    await runGit(join(dir, 'morph'), ['init', '-q'])
    writeFileSync(join(dir, 'morph', 'x.txt'), 'x\n')
    const deps = depsAt(dir)
    await assertUntrackedDirectorySnapshot(deps, DEFAULT_CONFIG, ['morph'], false)
    // `morph` really is a nested repository, but the pre-flight's probe of its
    // `.git` misses (ENOENT) — the shape of a repository appearing after the
    // batch scan. Only the last-moment re-check in the remove loop sees it.
    const realStat = deps.fs.stat
    let probes = 0
    deps.fs.stat = async (p) => {
      if (p.endsWith(`${sep}morph${sep}.git`)) {
        probes += 1
        if (probes === 1) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' })
      }
      return realStat(p)
    }
    const res = failed(await runAction(deps, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'discard', paths: ['morph'] } }))
    expect(res.ok, 'the racing repository is refused instead of deleted').toBe(false)
    expect(res.error.code).toBe('nested-repo')
    expect(probes >= 2, 'the entry was probed again immediately before removal').toBeTruthy()
    expect(existsSync(join(dir, 'morph', '.git')), 'the repository that appeared mid-request is intact').toBe(true)
    expect(existsSync(join(dir, 'morph', 'x.txt')), 'nothing inside it was removed').toBe(true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('a mid-batch repository refusal says earlier paths were already deleted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-racepart-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    await runGit(dir, ['commit', '--allow-empty', '-qm', 'init'])
    const { mkdirSync, writeFileSync, existsSync } = await import('node:fs')
    // `aa` sorts first and is deleted for real; `morph` is the repository whose
    // pre-flight probe is made to miss, so the refusal lands after `aa` is gone.
    mkdirSync(join(dir, 'aa'))
    writeFileSync(join(dir, 'aa', 'a.txt'), 'a\n')
    writeFileSync(join(dir, 'aa', 'b.txt'), 'b\n')
    mkdirSync(join(dir, 'morph'))
    await runGit(join(dir, 'morph'), ['init', '-q'])
    writeFileSync(join(dir, 'morph', 'x.txt'), 'x\n')
    const deps = depsAt(dir)
    // Two ordinary leaves plus the nested repository exceed the cap, while
    // both collapsed directory rows fit and can be classified by the action.
    const config = { ...DEFAULT_CONFIG, maxChanges: 2 }
    await assertUntrackedDirectorySnapshot(deps, config, ['aa', 'morph'], true)
    const realStat = deps.fs.stat
    let probes = 0
    deps.fs.stat = async (p) => {
      if (p.endsWith(`${sep}morph${sep}.git`)) {
        probes += 1
        if (probes === 1) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' })
      }
      return realStat(p)
    }
    const res = failed(await runAction(deps, config, { sessionId: SID, action: { kind: 'discard', paths: ['aa', 'morph'] } }))
    expect(res.ok).toBe(false)
    // A generic `nested-repo` here would claim the batch was untouched while
    // `aa` is already gone; the partial code is what makes the copy honest.
    expect(res.error.code).toBe('nested-repo-partial')
    expect(res.error.message).toMatch(/1 path\(s\) already removed/)
    expect(probes >= 2, 'the repository was re-checked after the earlier deletion').toBeTruthy()
    expect(existsSync(join(dir, 'aa')), 'the earlier path really was deleted').toBe(false)
    expect(existsSync(join(dir, 'morph', '.git')), 'the repository is intact').toBe(true)
    expect(existsSync(join(dir, 'morph', 'x.txt')), 'the later entry contents were not removed').toBe(true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('snapshot counts reflect the full change set even when the list is truncated (H2)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-trunc-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    await runGit(dir, ['commit', '--allow-empty', '-qm', 'init'])
    const { writeFileSync } = await import('node:fs')
    for (let i = 0; i < 5; i++) writeFileSync(join(dir, `f${i}.txt`), 'x\n')
    const cap = { ...DEFAULT_CONFIG, maxChanges: 2 }
    const res = succeeded(await snapshotForSession(depsAt(dir), cap, SID))
    expect(res.ok).toBe(true)
    expect(res.value.truncated).toBe(true)
    expect(res.value.changes.length, 'the list is capped').toBe(2)
    expect(res.value.untracked, 'but counts reflect all 5 files').toBe(5)
    expect(res.value.dirty).toBe(true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('a huge change set skips the per-file stats fan-out and marks stats partial (issue #16)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-huge-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    await runGit(dir, ['commit', '--allow-empty', '-qm', 'init'])
    const { writeFileSync } = await import('node:fs')
    // 250 untracked files > STATS_FANOUT_LIMIT (200): the untracked numstat
    // fan-out would otherwise spawn one `git diff --no-index` per file.
    for (let i = 0; i < 250; i++) writeFileSync(join(dir, `u${i}.txt`), 'a\nb\nc\n')
    const res = succeeded(await snapshotForSession(depsAt(dir), DEFAULT_CONFIG, SID))
    expect(res.ok).toBe(true)
    const st = res.value.stats
    expect(st.untracked, 'counts stay exact').toBe(250)
    expect(st.fileCount).toBe(250)
    expect(st.partial, 'stats flagged partial above the fan-out limit').toBe(true)
    expect(st.lastChangeAt, 'mtime fan-out skipped').toBe(null)
    expect(st.insertions, 'untracked line counting skipped (only tracked diffs counted)').toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('snapshot expands an untracked directory into file entries (issue #41)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-expand-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    await runGit(dir, ['commit', '--allow-empty', '-qm', 'init'])
    const { mkdirSync, writeFileSync } = await import('node:fs')
    mkdirSync(join(dir, 'newdir', 'sub'), { recursive: true })
    writeFileSync(join(dir, 'newdir', 'a.txt'), 'a\nb\n')
    writeFileSync(join(dir, 'newdir', 'sub', 'b.txt'), 'c\n')
    const res = succeeded(await snapshotForSession(depsAt(dir), DEFAULT_CONFIG, SID))
    expect(res.ok).toBe(true)
    expect(res.value.changes.map(c => c.path).sort()).toEqual(['newdir/a.txt', 'newdir/sub/b.txt'])
    expect(res.value.changes.every(c => c.status === 'untracked' && !c.isDirectory), 'untracked entries are file-level').toBeTruthy()
    expect(res.value.untracked).toBe(2)
    expect(res.value.stats.fileCount).toBe(2)
    expect(res.value.stats.insertions, 'untracked lines stay exact below the numstat ceiling').toBe(3)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('a nested git repository keeps its single directory entry (issue #41)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-nested-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    await runGit(dir, ['commit', '--allow-empty', '-qm', 'init'])
    const { mkdirSync, writeFileSync } = await import('node:fs')
    mkdirSync(join(dir, 'nested'))
    await runGit(join(dir, 'nested'), ['init', '-q'])
    writeFileSync(join(dir, 'nested', 'x.txt'), 'x\n')
    const res = succeeded(await snapshotForSession(depsAt(dir), DEFAULT_CONFIG, SID))
    expect(res.ok).toBe(true)
    const nested = res.value.changes.find(c => c.path === 'nested')!
    expect(nested, 'the nested repository is listed').toBeTruthy()
    expect(nested.isDirectory, 'a nested repository cannot be expanded into files').toBe(true)
    expect(nested.status).toBe('untracked')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('untracked line counting stops at its own ceiling (issue #41)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-numstat-cap-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    await runGit(dir, ['commit', '--allow-empty', '-qm', 'init'])
    const { writeFileSync } = await import('node:fs')
    // Exactly the ceiling: the fan-out runs and the counts stay exact.
    for (let i = 0; i < 32; i++) writeFileSync(join(dir, `u${i}.txt`), 'a\nb\n')
    const exact = succeeded(await snapshotForSession(depsAt(dir), DEFAULT_CONFIG, SID))
    expect(exact.value.stats.untracked).toBe(32)
    expect(exact.value.stats.insertions).toBe(64)
    expect(exact.value.stats.partial).toBe(false)
    // One past it: counts stay exact but no per-file git process is spawned for
    // the untracked lines, so the stats degrade explicitly.
    writeFileSync(join(dir, 'u32.txt'), 'a\nb\n')
    const capped = succeeded(await snapshotForSession(depsAt(dir), DEFAULT_CONFIG, SID))
    expect(capped.value.stats.untracked).toBe(33)
    expect(capped.value.stats.insertions, 'untracked line counting skipped past the ceiling').toBe(0)
    expect(capped.value.stats.partial).toBe(true)
    expect(capped.value.stats.lastChangeAt! > 0, 'the cheap mtime pass still ran (its own ceiling is higher)').toBeTruthy()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('a huge untracked directory falls back to collapsed entries instead of flooding the list (issue #41)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-collapse-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    await runGit(dir, ['commit', '--allow-empty', '-qm', 'init'])
    const { mkdirSync, writeFileSync } = await import('node:fs')
    mkdirSync(join(dir, 'newdir'))
    for (let i = 0; i < 4; i++) writeFileSync(join(dir, 'newdir', `f${i}.txt`), 'x\n')
    const res = succeeded(await snapshotForSession(depsAt(dir), { ...DEFAULT_CONFIG, maxChanges: 2 }, SID))
    expect(res.ok).toBe(true)
    expect(res.value.changes.map(c => c.path), 'the fallback collapses the untracked directory').toEqual(['newdir'])
    expect(res.value.changes[0]!.isDirectory).toBe(true)
    expect(res.value.untrackedCollapsed, 'the snapshot says why the directory was not expanded').toBe(true)
    expect(res.value.truncated, 'collapsing keeps the list within the cap').toBe(false)
    expect(res.value.stats.untracked).toBe(1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('truncatedReason reports the list cap when the change set overflows maxChanges (issue #41)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-reason-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    const { writeFileSync } = await import('node:fs')
    for (let i = 0; i < 5; i++) writeFileSync(join(dir, `f${i}.txt`), 'a\n')
    await runGit(dir, ['add', '.'])
    await runGit(dir, ['commit', '-qm', 'base'])
    for (let i = 0; i < 5; i++) writeFileSync(join(dir, `f${i}.txt`), 'b\n')
    const res = succeeded(await snapshotForSession(depsAt(dir), { ...DEFAULT_CONFIG, maxChanges: 2 }, SID))
    expect(res.ok).toBe(true)
    expect(res.value.truncated).toBe(true)
    expect(res.value.truncatedReason).toBe('cap')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('fullChanges lifts the list cap so an expanded snapshot carries every change', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-full-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    const { writeFileSync } = await import('node:fs')
    for (let i = 0; i < 5; i++) writeFileSync(join(dir, `f${i}.txt`), 'a\n')
    await runGit(dir, ['add', '.'])
    await runGit(dir, ['commit', '-qm', 'base'])
    for (let i = 0; i < 5; i++) writeFileSync(join(dir, `f${i}.txt`), 'b\n')
    const config = { ...DEFAULT_CONFIG, maxChanges: 2 }
    const capped = succeeded(await snapshotForSession(depsAt(dir), config, SID))
    expect(capped.ok).toBe(true)
    expect(capped.value.truncated, 'the default cap truncates the list').toBe(true)
    expect(capped.value.changes.length, 'the capped list carries only the prefix').toBe(2)
    const full = succeeded(await snapshotForSession(depsAt(dir), config, SID, { fullChanges: true }))
    expect(full.ok).toBe(true)
    expect(full.value.truncated, 'the expanded snapshot is complete').toBe(false)
    expect(full.value.changes.length, 'every change arrives past the normal cap').toBe(5)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('discard-all clears the working tree but keeps the index and never lies about a lossy status', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-discall-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    const { writeFileSync, existsSync, readFileSync } = await import('node:fs')
    writeFileSync(join(dir, 'tracked.txt'), 'original\n')
    writeFileSync(join(dir, 'staged.txt'), 'staged-base\n')
    await runGit(dir, ['add', '.'])
    await runGit(dir, ['commit', '-qm', 'base'])
    // Working-tree modification (unstaged) + a new untracked file + a staged
    // edit: discard-all must take the first two and leave the index alone.
    writeFileSync(join(dir, 'tracked.txt'), 'dirty\n')
    writeFileSync(join(dir, 'staged.txt'), 'staged-edit\n')
    await runGit(dir, ['add', 'staged.txt'])
    writeFileSync(join(dir, 'new.txt'), 'untracked\n')
    const res = succeeded(await runAction(depsAt(dir), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'discard-all' } }))
    expect(res.ok, JSON.stringify(res)).toBe(true)
    assertSnapshot(res)
    expect(readFileSync(join(dir, 'tracked.txt'), 'utf8'), 'the working-tree edit was restored').toBe('original\n')
    expect(existsSync(join(dir, 'new.txt')), 'the untracked file was deleted').toBe(false)
    expect(readFileSync(join(dir, 'staged.txt'), 'utf8'), 'the staged edit survives — discard-all never touches the index').toBe('staged-edit\n')
    expect(res.snapshot.changes.map(c => [c.path, c.staged]), 'only the staged row remains').toEqual([['staged.txt', true]])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('discard-all on a clean working tree is a no-op success', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-discall0-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    await runGit(dir, ['commit', '--allow-empty', '-qm', 'init'])
    const res = succeeded(await runAction(depsAt(dir), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'discard-all' } }))
    expect(res.ok, 'nothing to discard is still a success').toBe(true)
    assertSnapshot(res)
    expect(res.snapshot.changes.length).toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('planAction refuses a raw discard-all instead of planning a bare restore', () => {
  const plan = planAction({ kind: 'discard-all' }, false)
  expect('error' in plan, 'discard-all never reaches the planner from runAction').toBeTruthy()
})

it('diff of a clean tracked file is empty, not an all-new file (N4)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-clean-diff-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(dir, 'tracked.txt'), 'line1\nline2\n')
    await runGit(dir, ['add', '.'])
    await runGit(dir, ['commit', '-qm', 'add tracked'])
    // A clean tracked path has no worktree diff; the --no-index synthesis must
    // NOT kick in (that would render the whole file as an addition).
    const res = succeeded(await askQuery(depsAt(dir), DEFAULT_CONFIG, { kind: 'diff', path: 'tracked.txt', base: 'worktree' }))
    expect(res.ok).toBe(true)
    expect(res.value.text.trim(), 'clean tracked file yields an empty diff').toBe('')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('history hash-jump ignores filters and returns total -1 (N5)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-hexjump-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    await runGit(dir, ['commit', '--allow-empty', '-qm', 'one'])
    await runGit(dir, ['commit', '--allow-empty', '-qm', 'two'])
    const all = succeeded(await askQuery(depsAt(dir), DEFAULT_CONFIG, { kind: 'history', limit: 10, skip: 0 }))
    const head = all.value.commits[0]!.hash
    const jump = succeeded(await askQuery(depsAt(dir), DEFAULT_CONFIG, { kind: 'history', limit: 10, skip: 0, search: head }))
    expect(jump.ok).toBe(true)
    expect(jump.value.total, 'hash-jump reports -1 (page-by-fill), not a fixed count').toBe(-1)
    expect(jump.value.commits.length >= 1).toBeTruthy()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('history keeps a detached HEAD chain visible (visible-refset rides HEAD)', async () => {
  // Bisect / rebase-in-flight / checkout <sha> shape: a commit no branch,
  // remote, or tag points at. The visible-refset walk must still list it
  // (`--all` officially covers refs/ "along with HEAD"); a branches-only
  // refset would drop it from the graph and desync the total count.
  const dir = mkdtempSync(join(tmpdir(), 'gp-detached-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    await runGit(dir, ['commit', '--allow-empty', '-qm', 'one'])
    await runGit(dir, ['commit', '--allow-empty', '-qm', 'two'])
    const at = (expr: string) => execFileSync('git', ['rev-parse', expr], { cwd: dir, encoding: 'utf8' }).trim()
    const dangling = execFileSync(
      'git',
      ['commit-tree', at('HEAD^{tree}'), '-p', at('HEAD'), '-m', 'detached'],
      { cwd: dir, encoding: 'utf8' },
    ).trim()
    await runGit(dir, ['checkout', '-q', '--detach', dangling])
    const res = succeeded(await askQuery(depsAt(dir), DEFAULT_CONFIG, { kind: 'history', limit: 10, skip: 0 }))
    expect(res.ok).toBe(true)
    expect(res.value.kind).toBe('history')
    expect(res.value.commits.some(c => c.hash === dangling), 'the ref-less detached HEAD commit must appear in the history').toBeTruthy()
    expect(res.value.total, 'page log and count share the refset').toBe(3)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('image-diff refuses a worktree symlink escaping the repo root (N6)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-symlink-'))
  const secret = mkdtempSync(join(tmpdir(), 'gp-secret-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    await runGit(dir, ['commit', '--allow-empty', '-qm', 'init'])
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(secret, 'secret.png'), 'SECRET-BYTES-OUTSIDE-REPO')
    // A .png symlink in the worktree pointing outside the repo root.
    if (!linkOrSkip(t, join(secret, 'secret.png'), join(dir, 'evil.png'))) return
    const res = succeeded(await askQuery(depsAt(dir), DEFAULT_CONFIG, { kind: 'image-diff', path: 'evil.png', base: 'worktree' }))
    expect(res.ok).toBe(true)
    // The escaping side is refused → no bytes leak into the pane.
    expect(res.value.new, 'symlinked-out file is not read into the image pane').toBe(undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(secret, { recursive: true, force: true })
  }
})

it('file-content refuses a worktree symlink escaping the repo root', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-fc-esc-'))
  const secret = mkdtempSync(join(tmpdir(), 'gp-fc-secret-'))
  try {
    await runGit(dir, ['init', '-q'])
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(secret, 'id_rsa'), 'PRIVATE-KEY-OUTSIDE-REPO')
    if (!linkOrSkip(t, join(secret, 'id_rsa'), join(dir, 'leak.txt'))) return
    const res = failed(await runQuery(depsAt(dir), DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'file-content', path: 'leak.txt' } }))
    expect(res.ok, 'a symlink escaping the root is refused').toBe(false)
    expect(res.error.code).toBe('invalid-path')
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(secret, { recursive: true, force: true })
  }
})

/** Build a throwaway repo with one commit and a dirty working file. */
async function freshRepo (prefix: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  await runGit(dir, ['init', '-q'])
  await runGit(dir, ['config', 'user.email', 't@t.co'])
  await runGit(dir, ['config', 'user.name', 'Tester'])
  const { writeFileSync } = await import('node:fs')
  writeFileSync(join(dir, 'a.txt'), 'one\n')
  await runGit(dir, ['add', 'a.txt'])
  await runGit(dir, ['commit', '-qm', 'init'])
  return dir
}

it('tag-create (lightweight + annotated) then tag-delete flow through run + tags query', async () => {
  const dir = await freshRepo('gp-tag-')
  try {
    const d = depsAt(dir)
    const head = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'history', limit: 1, skip: 0 }))
    const hash = head.value.commits[0]!.hash
    const light = succeeded(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'tag-create', name: 'v1.0', commit: hash } }))
    expect(light.ok, 'lightweight tag created').toBe(true)
    const ann = succeeded(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'tag-create', name: 'v2.0', commit: hash, message: 'release two' } }))
    expect(ann.ok, 'annotated tag created').toBe(true)
    const listed = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'tags' }))
    const names = listed.value.tags.map(t => t.name).sort()
    expect(names).toEqual(['v1.0', 'v2.0'])
    const del = succeeded(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'tag-delete', name: 'v1.0' } }))
    expect(del.ok, 'tag deleted').toBe(true)
    const after = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'tags' }))
    expect(after.value.tags.map(t => t.name)).toEqual(['v2.0'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('tag-delete of a missing tag maps to not-found', async () => {
  const dir = await freshRepo('gp-tag-nf-')
  try {
    const res = failed(await runAction(depsAt(dir), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'tag-delete', name: 'nope' } }))
    expect(res.ok).toBe(false)
    expect(res.error.code).toBe('not-found')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('branch-delete: safe -d, the unmerged refusal, then the acknowledged -D', async () => {
  const dir = await freshRepo('gp-branch-del-')
  try {
    const d = depsAt(dir)
    const current = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir }).toString().trim()
    await runGit(dir, ['branch', 'merged-work'])

    // A merged branch deletes on the first (safe) attempt.
    const safe = succeeded(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'branch-delete', name: 'merged-work' } }))
    expect(safe.ok, 'a branch merged into HEAD deletes with -d').toBe(true)

    // An unmerged branch is refused by -d and keeps existing; nothing is lost.
    await runGit(dir, ['checkout', '-qb', 'unmerged-work'])
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(dir, 'branch-only.txt'), 'work\n')
    await runGit(dir, ['add', 'branch-only.txt'])
    await runGit(dir, ['commit', '-qm', 'feat: unmerged branch work'])
    await runGit(dir, ['checkout', '-q', current])
    const refused = failed(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'branch-delete', name: 'unmerged-work' } }))
    expect(refused.ok).toBe(false)
    expect(refused.error.code).toBe('branch-unmerged')
    const stillThere = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'branches' }))
    expect(stillThere.value.local.some(b => b.name === 'unmerged-work'), 'the refusal deleted nothing').toBeTruthy()

    // The acknowledged force deletes it.
    const forced = succeeded(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'branch-delete', name: 'unmerged-work', force: true } }))
    expect(forced.ok, 'the forced -D deletes the unmerged branch').toBe(true)
    const after = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'branches' }))
    expect(!after.value.local.some(b => b.name === 'unmerged-work')).toBeTruthy()

    // git refuses to delete the branch this worktree has checked out.
    const checkedOut = failed(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'branch-delete', name: current } }))
    expect(checkedOut.ok).toBe(false)
    expect(checkedOut.error.code).toBe('branch-checked-out')

    const missing = failed(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'branch-delete', name: 'nope' } }))
    expect(missing.ok).toBe(false)
    expect(missing.error.code).toBe('not-found')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('branch-delete-remote deletes on the configured remote and prunes the tracking ref', async () => {
  const dir = await freshRepo('gp-remote-del-')
  const bare = mkdtempSync(join(tmpdir(), 'gp-remote-bare-'))
  try {
    const current = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir }).toString().trim()
    await runGit(bare, ['init', '-q', '--bare'])
    // Make the bare repository's HEAD the branch we push, so deleting it there
    // is refused by git's own "current branch" rule.
    await runGit(bare, ['symbolic-ref', 'HEAD', `refs/heads/${current}`])
    await runGit(dir, ['remote', 'add', 'origin', bare])
    await runGit(dir, ['push', '-q', '-u', 'origin', current])
    await runGit(dir, ['branch', 'feat/x'])
    await runGit(dir, ['push', '-q', 'origin', 'feat/x'])
    await runGit(dir, ['fetch', '-q', 'origin'])

    const d = depsAt(dir)
    const res = succeeded(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'branch-delete-remote', ref: 'refs/remotes/origin/feat/x' } }))
    expect(res.ok, 'the remote branch is deleted').toBe(true)
    const remoteBranches = execFileSync('git', ['--git-dir', bare, 'for-each-ref', '--format=%(refname:short)', 'refs/heads'], { cwd: dir }).toString().trim().split('\n')
    expect(!remoteBranches.includes('feat/x'), 'the remote ref is gone').toBeTruthy()
    const tracking = execFileSync('git', ['for-each-ref', '--format=%(refname:short)', 'refs/remotes'], { cwd: dir }).toString().trim().split('\n')
    expect(!tracking.includes('origin/feat/x'), 'the local tracking ref is pruned by the push').toBeTruthy()
    const local = execFileSync('git', ['for-each-ref', '--format=%(refname:short)', 'refs/heads'], { cwd: dir }).toString().trim().split('\n')
    expect(local.includes('feat/x'), 'the local branch and its commits are untouched').toBeTruthy()

    // The server refuses deleting the branch its HEAD points at.
    const refused = failed(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'branch-delete-remote', ref: `refs/remotes/origin/${current}` } }))
    expect(refused.ok).toBe(false)
    expect(refused.error.code).toBe('push-rejected')

    // A ref naming no configured remote is refused before any push runs.
    const unknown = failed(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'branch-delete-remote', ref: 'refs/remotes/nope/x' } }))
    expect(unknown.ok).toBe(false)
    expect(unknown.error.code).toBe('not-found')
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(bare, { recursive: true, force: true })
  }
})

it('stash push → list → apply → drop lifecycle', async () => {
  const dir = await freshRepo('gp-stash-')
  try {
    const d = depsAt(dir)
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(dir, 'a.txt'), 'one\ntwo\n')
    const push = succeeded(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'stash-push', message: 'wip change' } }))
    expect(push.ok, 'stash push ok').toBe(true)
    assertSnapshot(push)
    expect(push.snapshot.dirty, 'work tree clean after stash').toBe(false)
    const list = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'stash-list' }))
    expect(list.value.entries.length).toBe(1)
    expect(list.value.entries[0]!.index).toBe(0)
    expect(list.value.entries[0]!.message).toBe('wip change')
    expect(list.value.entries[0]!.sha, 'stash entry carries a SHA').toMatch(/^[0-9a-f]{7,64}$/)
    const sha = list.value.entries[0]!.sha
    const apply = succeeded(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'stash-apply', index: 0, sha } }))
    expect(apply.ok, 'apply restores the change').toBe(true)
    assertSnapshot(apply)
    expect(apply.snapshot.dirty, 'work tree dirty again').toBe(true)
    const stillThere = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'stash-list' }))
    expect(stillThere.value.entries.length, 'apply keeps the stash entry').toBe(1)
    const drop = succeeded(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'stash-drop', index: 0, sha } }))
    expect(drop.ok, 'drop ok').toBe(true)
    const empty = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'stash-list' }))
    expect(empty.value.entries.length, 'stack empty after drop').toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('stash-push with only untracked files reports failure (not a silent no-op)', async () => {
  const dir = await freshRepo('gp-stash-ut-')
  try {
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(dir, 'brand-new.txt'), 'untracked only\n')
    const push = failed(await runAction(depsAt(dir), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'stash-push', message: 'x' } }))
    expect(push.ok, 'nothing to stash is a failure, not ok').toBe(false)
    expect(push.error.message ?? '').toMatch(/No local changes to save/i)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('a stale stash index/sha is rejected before the destructive op runs', async () => {
  const dir = await freshRepo('gp-stash-stale-')
  try {
    const d = depsAt(dir)
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(dir, 'a.txt'), 'first\n')
    await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'stash-push', message: 'first' } })
    const list = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'stash-list' }))
    const staleSha = list.value.entries[0]!.sha
    // A second stash pushes to index 0 and shifts the first to index 1; the
    // client still holds the OLD (index 0, staleSha) pairing.
    writeFileSync(join(dir, 'a.txt'), 'second\n')
    await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'stash-push', message: 'second' } })
    const drop = failed(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'stash-drop', index: 0, sha: staleSha } }))
    expect(drop.ok, 'index 0 now holds a different stash → rejected').toBe(false)
    expect(drop.error.code).toBe('not-found')
    const after = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'stash-list' }))
    expect(after.value.entries.length, 'nothing was dropped').toBe(2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('stash pop that conflicts reports conflict and keeps the stash entry', async () => {
  const dir = await freshRepo('gp-stash-cf-')
  try {
    const d = depsAt(dir)
    const { writeFileSync } = await import('node:fs')
    // Stash an edit, then commit a *different* edit to the same line; popping
    // now triggers a real 3-way merge conflict (not a "local changes" refusal),
    // and git keeps the stash entry so recovery stays possible.
    writeFileSync(join(dir, 'a.txt'), 'stashed\n')
    await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'stash-push', message: 'first' } })
    const sha = (succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'stash-list' }))).value.entries[0]!.sha
    writeFileSync(join(dir, 'a.txt'), 'committed\n')
    await runGit(dir, ['add', 'a.txt'])
    await runGit(dir, ['commit', '-qm', 'conflicting commit'])
    const pop = failed(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'stash-pop', index: 0, sha } }))
    expect(pop.ok, 'pop into a conflicting commit fails').toBe(false)
    expect(pop.error.code).toBe('conflict')
    const kept = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'stash-list' }))
    expect(kept.value.entries.length, 'conflicted pop keeps the stash entry').toBe(1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('revert appends a reverse commit and undoes the change (work tree kept)', async () => {
  const dir = await freshRepo('gp-revert-')
  try {
    const d = depsAt(dir)
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(dir, 'a.txt'), 'two\n')
    await runGit(dir, ['add', 'a.txt'])
    await runGit(dir, ['commit', '-qm', 'feat: two'])
    const head = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'history', limit: 1, skip: 0 }))
    const hash = head.value.commits[0]!.hash
    const res = succeeded(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'revert', commit: hash } }))
    expect(res.ok, 'revert succeeds').toBe(true)
    expect((await readFile(join(dir, 'a.txt'), 'utf8')), 'the change is undone on disk').toBe('one\n')
    const msg = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'last-commit-message' }))
    expect(msg.value.message, 'HEAD is a reverse commit').toMatch(/^Revert /)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('revert into a conflicting dirty work tree is refused (local-changes-block)', async () => {
  const dir = await freshRepo('gp-revert-dirty-')
  try {
    const d = depsAt(dir)
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(dir, 'a.txt'), 'two\n')
    await runGit(dir, ['add', 'a.txt'])
    await runGit(dir, ['commit', '-qm', 'feat: two'])
    const hash = (succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'history', limit: 1, skip: 0 }))).value.commits[0]!.hash
    // An uncommitted edit to the same file git would overwrite on revert.
    writeFileSync(join(dir, 'a.txt'), 'local edit\n')
    const res = failed(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'revert', commit: hash } }))
    expect(res.ok, 'revert refuses rather than clobbering the dirty file').toBe(false)
    expect(res.error.code).toBe('local-changes-block')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('a content-conflicting revert is auto-aborted and reported as revert-conflict', async () => {
  const dir = await freshRepo('gp-revert-cf-')
  try {
    const d = depsAt(dir)
    const { writeFileSync } = await import('node:fs')
    // init(a=one) → two(a=two) → three(a=three). Reverting the middle "two"
    // commit while HEAD is "three" produces a content conflict on a.txt.
    writeFileSync(join(dir, 'a.txt'), 'two\n')
    await runGit(dir, ['add', 'a.txt'])
    await runGit(dir, ['commit', '-qm', 'two'])
    const two = (succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'history', limit: 1, skip: 0 }))).value.commits[0]!.hash
    writeFileSync(join(dir, 'a.txt'), 'three\n')
    await runGit(dir, ['add', 'a.txt'])
    await runGit(dir, ['commit', '-qm', 'three'])
    const res = failed(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'revert', commit: two } }))
    expect(res.ok, 'the conflicting revert fails').toBe(false)
    expect(res.error.code).toBe('revert-conflict')
    // Auto-abort cleared the sequencer: no REVERT_HEAD, work tree intact + clean.
    expect(() => execFileSync('git', ['rev-parse', '--verify', '--quiet', 'REVERT_HEAD'], { cwd: dir }), 'REVERT_HEAD is gone (revert aborted)').toThrow()
    expect((await readFile(join(dir, 'a.txt'), 'utf8')), 'the work tree is restored').toBe('three\n')
    const snap = succeeded(await snapshotForSession(d, DEFAULT_CONFIG, SID))
    expect(snap.value.dirty, 'no half-applied conflict left behind').toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('reverting a merge commit is reported as revert-merge, leaving no stuck state', async () => {
  const dir = await freshRepo('gp-revert-merge-')
  try {
    const d = depsAt(dir)
    const { writeFileSync } = await import('node:fs')
    const base = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim()
    // Diverge a feature branch and the base on different files, then merge
    // --no-ff so HEAD is a (conflict-free) merge commit.
    await runGit(dir, ['checkout', '-q', '-b', 'feature'])
    writeFileSync(join(dir, 'c.txt'), 'c\n')
    await runGit(dir, ['add', 'c.txt'])
    await runGit(dir, ['commit', '-qm', 'feat: c'])
    await runGit(dir, ['checkout', '-q', base])
    writeFileSync(join(dir, 'd.txt'), 'd\n')
    await runGit(dir, ['add', 'd.txt'])
    await runGit(dir, ['commit', '-qm', 'feat: d'])
    await runGit(dir, ['merge', '--no-ff', '-m', 'merge feature', 'feature'])
    const mergeSha = (succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'history', limit: 1, skip: 0 }))).value.commits[0]!.hash
    const res = failed(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'revert', commit: mergeSha } }))
    expect(res.ok, 'reverting a merge commit from the panel is refused').toBe(false)
    expect(res.error.code).toBe('revert-merge')
    // git refuses before creating REVERT_HEAD → no mid-revert state, no spurious abort.
    expect(() => execFileSync('git', ['rev-parse', '--verify', '--quiet', 'REVERT_HEAD'], { cwd: dir }), 'no REVERT_HEAD left behind').toThrow()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('reset --mixed moves HEAD back and keeps the change in the work tree', async () => {
  const dir = await freshRepo('gp-reset-mixed-')
  try {
    const d = depsAt(dir)
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(dir, 'a.txt'), 'two\n')
    await runGit(dir, ['add', 'a.txt'])
    await runGit(dir, ['commit', '-qm', 'feat: two'])
    const hist = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'history', limit: 5, skip: 0 }))
    const first = hist.value.commits.find(c => c.subject === 'init')!.hash
    const res = succeeded(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'reset', commit: first, mode: 'mixed' } }))
    expect(res.ok, 'reset --mixed succeeds').toBe(true)
    assertSnapshot(res)
    expect(res.snapshot.dirty, 'the undone change is now uncommitted').toBe(true)
    expect((await readFile(join(dir, 'a.txt'), 'utf8')), 'the file content is retained').toBe('two\n')
    const msg = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'last-commit-message' }))
    expect(msg.value.message, 'HEAD moved back to the first commit').toBe('init')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('reset --hard moves HEAD back and discards the work-tree change', async () => {
  const dir = await freshRepo('gp-reset-hard-')
  try {
    const d = depsAt(dir)
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(dir, 'a.txt'), 'two\n')
    await runGit(dir, ['add', 'a.txt'])
    await runGit(dir, ['commit', '-qm', 'feat: two'])
    const first = (succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'history', limit: 5, skip: 0 }))).value.commits.find(c => c.subject === 'init')!.hash
    const res = succeeded(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'reset', commit: first, mode: 'hard' } }))
    expect(res.ok, 'reset --hard succeeds').toBe(true)
    assertSnapshot(res)
    expect(res.snapshot.dirty, 'the work tree is clean after a hard reset').toBe(false)
    expect((await readFile(join(dir, 'a.txt'), 'utf8')), 'the change is discarded on disk').toBe('one\n')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('reset to a nonexistent commit maps to not-found', async () => {
  const dir = await freshRepo('gp-reset-nf-')
  try {
    const res = failed(await runAction(depsAt(dir), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'reset', commit: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', mode: 'mixed' } }))
    expect(res.ok).toBe(false)
    expect(res.error.code).toBe('not-found')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('reset / revert reject an option-injecting commit', async () => {
  const dir = await freshRepo('gp-undo-inject-')
  try {
    const d = depsAt(dir)
    const r1 = failed(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'reset', commit: '--hard', mode: 'hard' } }))
    expect(r1.ok).toBe(false)
    expect(r1.error.code).toBe('invalid-name')
    const r2 = failed(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'revert', commit: '-n' } }))
    expect(r2.ok).toBe(false)
    expect(r2.error.code).toBe('invalid-name')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('pull-preview on a branch without an upstream reports hasUpstream:false', async () => {
  const dir = await freshRepo('gp-pp-noup-')
  try {
    const res = succeeded(await askQuery(depsAt(dir), DEFAULT_CONFIG, { kind: 'pull-preview' }))
    expect(res.ok).toBe(true)
    expect(res.value.kind).toBe('pull-preview')
    expect(res.value.hasUpstream).toBe(false)
    expect(res.value.commits).toBe(0)
    expect(res.value.files).toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('pull-preview reports the incoming fast-forward scope (commits/files/+-lines)', async () => {
  const { writeFileSync } = await import('node:fs')
  const base = mkdtempSync(join(tmpdir(), 'gp-pp-up-'))
  const origin = join(base, 'origin.git')
  const a = join(base, 'a')
  const b = join(base, 'b')
  try {
    // `--initial-branch` pins origin's HEAD: a bare repo created without it
    // points HEAD at the machine's default branch name, and `git push` never
    // repoints an unborn HEAD, so B's clone below would land on a branch with
    // no upstream wherever that default is not `main` (CI runners: master).
    execFileSync('git', ['init', '-q', '--bare', '--initial-branch=main', origin])
    // Clone A, seed one commit, push main as the upstream.
    execFileSync('git', ['clone', '-q', origin, a])
    await runGit(a, ['config', 'user.email', 't@t.co'])
    await runGit(a, ['config', 'user.name', 'Tester'])
    writeFileSync(join(a, 'f1.txt'), 'l1\nl2\nl3\n')
    await runGit(a, ['add', 'f1.txt'])
    await runGit(a, ['commit', '-qm', 'c1'])
    await runGit(a, ['branch', '-M', 'main'])
    await runGit(a, ['push', '-q', '-u', 'origin', 'main'])
    // Clone B from the same origin — its main tracks origin/main, up to date.
    execFileSync('git', ['clone', '-q', origin, b])
    await runGit(b, ['config', 'user.email', 't@t.co'])
    await runGit(b, ['config', 'user.name', 'Tester'])
    // A advances origin by one commit touching two files.
    writeFileSync(join(a, 'f1.txt'), 'l1\nl2-changed\nl3\nl4\n')
    writeFileSync(join(a, 'f2.txt'), 'new1\nnew2\n')
    await runGit(a, ['add', '.'])
    await runGit(a, ['commit', '-qm', 'c2'])
    await runGit(a, ['push', '-q'])
    // B fetches (objects now local) → it is one commit behind.
    await runGit(b, ['fetch', '-q'])
    const res = succeeded(await askQuery(depsAt(b), DEFAULT_CONFIG, { kind: 'pull-preview' }))
    expect(res.ok).toBe(true)
    expect(res.value.kind).toBe('pull-preview')
    expect(res.value.hasUpstream).toBe(true)
    expect(res.value.commits, 'one commit behind').toBe(1)
    expect(res.value.files, 'two files changed (f1 modified, f2 added)').toBe(2)
    expect(res.value.insertions >= 3, 'incoming insertions counted').toBeTruthy()
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

it('push-preview on a branch without an upstream reports hasUpstream:false', async () => {
  const dir = await freshRepo('gp-push-noup-')
  try {
    const res = succeeded(await askQuery(depsAt(dir), DEFAULT_CONFIG, { kind: 'push-preview' }))
    expect(res.ok).toBe(true)
    expect(res.value.kind).toBe('push-preview')
    expect(res.value.hasUpstream).toBe(false)
    expect(res.value.commits).toBe(0)
    expect(res.value.files).toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('push-preview reports the outgoing scope (commits/files/+-lines)', async () => {
  const { writeFileSync } = await import('node:fs')
  const base = mkdtempSync(join(tmpdir(), 'gp-push-up-'))
  const origin = join(base, 'origin.git')
  const a = join(base, 'a')
  try {
    execFileSync('git', ['init', '-q', '--bare', origin])
    execFileSync('git', ['clone', '-q', origin, a])
    await runGit(a, ['config', 'user.email', 't@t.co'])
    await runGit(a, ['config', 'user.name', 'Tester'])
    writeFileSync(join(a, 'f1.txt'), 'l1\nl2\nl3\n')
    await runGit(a, ['add', 'f1.txt'])
    await runGit(a, ['commit', '-qm', 'c1'])
    await runGit(a, ['branch', '-M', 'main'])
    await runGit(a, ['push', '-q', '-u', 'origin', 'main'])
    // Two local commits touching two files, not yet pushed → strictly ahead.
    writeFileSync(join(a, 'f1.txt'), 'l1\nl2-changed\nl3\nl4\n')
    await runGit(a, ['commit', '-aqm', 'c2'])
    writeFileSync(join(a, 'f2.txt'), 'new1\nnew2\n')
    await runGit(a, ['add', 'f2.txt'])
    await runGit(a, ['commit', '-qm', 'c3'])
    const res = succeeded(await askQuery(depsAt(a), DEFAULT_CONFIG, { kind: 'push-preview' }))
    expect(res.ok).toBe(true)
    expect(res.value.kind).toBe('push-preview')
    expect(res.value.hasUpstream).toBe(true)
    expect(res.value.commits, 'two commits ahead').toBe(2)
    expect(res.value.files, 'two files changed (f1 modified, f2 added)').toBe(2)
    expect(res.value.insertions >= 3, 'outgoing insertions counted').toBeTruthy()
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

it('push advances upstream and only follows missing reachable annotated tags', async () => {
  const { writeFileSync } = await import('node:fs')
  const base = mkdtempSync(join(tmpdir(), 'gp-push-act-'))
  const origin = join(base, 'origin.git')
  const a = join(base, 'a')
  try {
    execFileSync('git', ['init', '-q', '--bare', origin])
    execFileSync('git', ['clone', '-q', origin, a])
    await runGit(a, ['config', 'user.email', 't@t.co'])
    await runGit(a, ['config', 'user.name', 'Tester'])
    writeFileSync(join(a, 'f1.txt'), 'x\n')
    await runGit(a, ['add', 'f1.txt'])
    await runGit(a, ['commit', '-qm', 'c1'])
    await runGit(a, ['branch', '-M', 'main'])
    await runGit(a, ['push', '-q', '-u', 'origin', 'main'])
    await runGit(a, ['config', 'push.followTags', 'false'])
    await runGit(a, ['tag', '-a', '-m', 'published', 'existing'])
    await runGit(a, ['push', '-q', 'origin', 'refs/tags/existing'])
    const remote = (args: string[]) => execFileSync('git', ['--git-dir', origin, ...args], { encoding: 'utf8' }).trim()
    const originalTag = remote(['rev-parse', 'refs/tags/existing'])
    await runGit(a, ['tag', '-a', '-m', 'release', 'reachable'])
    await runGit(a, ['tag', 'lightweight'])
    await runGit(a, ['checkout', '-qb', 'other'])
    await runGit(a, ['commit', '--allow-empty', '-qm', 'unpushed side'])
    await runGit(a, ['tag', '-a', '-m', 'side', 'unreachable'])
    await runGit(a, ['checkout', '-q', 'main'])
    writeFileSync(join(a, 'f1.txt'), 'x\ny\n')
    await runGit(a, ['commit', '-aqm', 'c2'])
    await runGit(a, ['tag', '-fa', '-m', 'different', 'existing'])
    const res = succeeded(await runAction(depsAt(a), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'push' } }))
    expect(res.ok).toBe(true)
    assertSnapshot(res)
    // Origin now points at the local tip; the snapshot is back to synced.
    const local = execFileSync('git', ['-C', a, 'rev-parse', 'HEAD']).toString().trim()
    const remoteTip = execFileSync('git', ['--git-dir', origin, 'rev-parse', 'refs/heads/main']).toString().trim()
    expect(remoteTip, 'origin/main fast-forwarded to the pushed tip').toBe(local)
    expect(res.snapshot.ahead).toBe(0)
    expect(res.snapshot.behind).toBe(0)
    expect(remote(['tag', '--list'])).toBe('existing\nreachable')
    expect(remote(['rev-parse', 'refs/tags/existing']), 'same-name remote tag is skipped').toBe(originalTag)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

it('publish creates the remote branch and sets upstream (push -u)', async () => {
  const { writeFileSync } = await import('node:fs')
  const base = mkdtempSync(join(tmpdir(), 'gp-publish-'))
  const origin = join(base, 'origin.git')
  const a = join(base, 'a')
  try {
    execFileSync('git', ['init', '-q', '--bare', origin])
    execFileSync('git', ['clone', '-q', origin, a])
    await runGit(a, ['config', 'user.email', 't@t.co'])
    await runGit(a, ['config', 'user.name', 'Tester'])
    writeFileSync(join(a, 'f1.txt'), 'x\n')
    await runGit(a, ['add', 'f1.txt'])
    await runGit(a, ['commit', '-qm', 'c1'])
    await runGit(a, ['branch', '-M', 'feature/x'])
    await runGit(a, ['tag', '-a', '-m', 'release', 'v1.0'])
    // No upstream yet: snapshot reflects that before publishing.
    const before = succeeded(await snapshotForSession(depsAt(a), DEFAULT_CONFIG, SID))
    expect(before.ok).toBe(true)
    expect(before.value.hasUpstream).toBe(false)
    const res = succeeded(await runAction(depsAt(a), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'publish', remote: before.value.remote!.name } }))
    expect(res.ok).toBe(true)
    assertSnapshot(res)
    // The same-named branch now exists on origin and HEAD tracks it.
    const remoteTip = execFileSync('git', ['--git-dir', origin, 'rev-parse', 'refs/heads/feature/x']).toString().trim()
    const local = execFileSync('git', ['-C', a, 'rev-parse', 'HEAD']).toString().trim()
    expect(remoteTip).toBe(local)
    expect(res.snapshot.hasUpstream, 'upstream set after publish').toBe(true)
    expect(execFileSync('git', ['--git-dir', origin, 'tag', '--list'], { encoding: 'utf8' }).trim()).toBe('v1.0')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

it('push reports a tag that arrived while the remote branch refused a non-fast-forward', async () => {
  const base = mkdtempSync(join(tmpdir(), 'gp-push-stale-tag-'))
  try {
    const a = join(base, 'work')
    const peer = join(base, 'peer')
    const origin = join(base, 'origin.git')
    await runGit(base, ['init', '-q', '--bare', '-b', 'main', origin])
    await runGit(base, ['clone', '-q', origin, a])
    await runGit(a, ['config', 'user.email', 't@t.co'])
    await runGit(a, ['config', 'user.name', 'Tester'])
    await runGit(a, ['commit', '--allow-empty', '-qm', 'base'])
    await runGit(a, ['push', '-q', '-u', 'origin', 'main'])
    await runGit(base, ['clone', '-q', origin, peer])
    await runGit(peer, ['config', 'user.email', 't@t.co'])
    await runGit(peer, ['config', 'user.name', 'Tester'])
    await runGit(peer, ['commit', '--allow-empty', '-qm', 'peer advanced'])
    await runGit(peer, ['push', '-q'])
    await runGit(a, ['commit', '--allow-empty', '-qm', 'local advanced'])
    await runGit(a, ['tag', '-a', '-m', 'reachable', 'v1'])
    const rev = (dir: string, ref: string) => execFileSync('git', ['-C', dir, 'rev-parse', ref], { encoding: 'utf8' }).trim()
    const push = () => runAction(depsAt(a), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'push' } })
    const result = failed(await push())
    expect(result.ok).toBe(false)
    expect(result.error.code).toBe('push-partial')
    expect(result.error.message).toMatch(/Updated: refs\/tags\/v1.*Rejected: refs\/heads\/main \(non-fast-forward\)/)
    expect(rev(origin, 'refs/heads/main')).toBe(rev(peer, 'HEAD'))
    expect(rev(origin, 'refs/tags/v1')).toBe(rev(a, 'refs/tags/v1'))

    const again = failed(await push())
    expect(again.ok).toBe(false)
    expect(again.error.code, 'now only the stale branch is rejected; no tag changes').toBe('push-non-fast-forward')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

it('publish preserves branch creation and upstream tracking when a tag is refused', async () => {
  const base = mkdtempSync(join(tmpdir(), 'gp-publish-protected-tag-'))
  try {
    const a = join(base, 'work')
    const origin = join(base, 'origin.git')
    await runGit(base, ['init', '-q', '--bare', origin])
    await runGit(base, ['init', '-q', '-b', 'main', a])
    await runGit(a, ['config', 'user.email', 't@t.co'])
    await runGit(a, ['config', 'user.name', 'Tester'])
    await runGit(a, ['remote', 'add', 'origin', origin])
    await runGit(a, ['commit', '--allow-empty', '-qm', 'first'])
    await runGit(a, ['tag', '-a', '-m', 'protected', 'protected'])
    // Use per-ref update policy so Git can accept the branch and reject the tag.
    const hooks = join(base, 'hooks')
    await mkdir(hooks)
    await runGit(origin, ['config', 'core.hooksPath', hooks])
    await writeFile(join(hooks, 'update'), '#!/bin/sh\n[ "$1" != refs/tags/protected ]\n', { mode: 0o755 })
    const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim()
    const d = depsAt(a)
    const result = failed(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'publish', remote: 'origin' } }))
    expect(result.ok).toBe(false)
    expect(result.error.code).toBe('push-partial')
    expect(result.error.message).toMatch(/Updated: refs\/heads\/main.*Rejected: refs\/tags\/protected/)
    expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(git(a, 'rev-parse', 'HEAD'))
    expect(git(a, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('origin/main')
    expect(git(origin, 'tag', '--list')).toBe('')

    const retry = failed(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'push' } }))
    expect(retry.ok).toBe(false)
    expect(retry.error.code, 'an unchanged branch does not count as an update').toBe('push-tag-rejected')
    expect(retry.error.message).toMatch(/refs\/tags\/protected/)
    expect(retry.error.message).not.toMatch(/fetch|git pull/i)

    await runGit(a, ['branch', '--unset-upstream'])
    const republish = failed(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'publish', remote: 'origin' } }))
    expect(republish.ok).toBe(false)
    expect(republish.error.code, 'an up-to-date branch with new tracking config does not count as a remote update').toBe('push-tag-rejected')
    expect(git(a, 'rev-parse', '--abbrev-ref', '@{upstream}'), 'publish still installs upstream for an up-to-date branch').toBe('origin/main')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

it('tag-push touches only the selected tag and remote, even on detached HEAD', async () => {
  const base = mkdtempSync(join(tmpdir(), 'gp-tag-push-'))
  try {
    const a = join(base, 'work')
    const origin = join(base, 'origin.git')
    const fork = join(base, 'fork repo.git')
    await runGit(base, ['init', '-q', '-b', 'main', a])
    await runGit(base, ['init', '-q', '--bare', origin])
    await runGit(base, ['init', '-q', '--bare', fork])
    await runGit(a, ['config', 'user.email', 't@t.co'])
    await runGit(a, ['config', 'user.name', 'Tester'])
    await runGit(a, ['config', 'push.followTags', 'true'])
    await runGit(a, ['remote', 'add', 'origin', origin])
    await runGit(a, ['remote', 'add', 'my/fork', origin])
    await runGit(a, ['remote', 'set-url', '--push', 'my/fork', fork])
    await runGit(a, ['config', 'remote.my/fork.mirror', 'true'])
    await runGit(a, ['commit', '--allow-empty', '-qm', 'first'])
    await runGit(a, ['tag', 'release/v1'])
    await runGit(a, ['tag', '-a', '-m', 'an annotation', 'release/v2'])
    await runGit(a, ['tag', '-a', '-m', 'not selected', 'other'])
    await runGit(a, ['commit', '--allow-empty', '-qm', 'second'])
    await runGit(a, ['branch', 'release/v1'])
    await runGit(a, ['branch', 'branch-only'])
    await runGit(a, ['checkout', '-q', '--detach'])
    const refs = (dir: string) => execFileSync('git', ['--git-dir', dir, 'for-each-ref', '--format=%(refname)'], { encoding: 'utf8' }).trim()
    const rev = (dir: string, ref: string) => execFileSync('git', ['-C', dir, 'rev-parse', ref], { encoding: 'utf8' }).trim()
    const d = depsAt(a)
    const before = succeeded(await snapshotForSession(d, DEFAULT_CONFIG, SID))
    expect(before.ok).toBe(true)
    expect(before.value.branch).toBe(null)
    expect(before.value.pushRemotes).toEqual(['my/fork', 'origin'])
    const expectedRoot = realpathSync.native(a)
    const push = (name: string, overrides: Partial<Extract<GitAction, { kind: 'tag-push' }>> = {}) => runAction(d, DEFAULT_CONFIG, {
      sessionId: SID, action: { kind: 'tag-push', name, remote: 'my/fork', expectedRoot, ...overrides },
    })
    for (const [name, overrides, code] of [
      ['release/v1', { remote: 'unconfigured' }, 'not-found'],
      ['release/v1', { expectedRoot: base }, 'invalid-repo'],
      ['release/v1', { remote: '--all' }, 'invalid-name'],
      ['release/v1:refs/heads/main', {}, 'invalid-name'],
      ['branch-only', {}, 'not-found'],
    ] as const) {
      const refused = failed(await push(name, overrides))
      expect(refused.ok).toBe(false)
      expect(refused.error.code).toBe(code)
    }
    await runGit(a, ['config', 'remotes.origin', 'my/fork'])
    const group = failed(await push('release/v1', { remote: 'origin' }))
    expect(group.ok).toBe(false)
    expect(group.error.message).toMatch(/remote group/)
    await runGit(a, ['config', '--unset', 'remotes.origin'])
    expect(refs(fork), 'no remote writes on preflight refusal').toBe('')
    const lightOid = rev(a, 'refs/tags/release/v1')
    expect(await push('release/v1')).toEqual({ ok: true, kind: 'tag-pushed' })
    expect(refs(fork)).toBe('refs/tags/release/v1')
    expect(rev(fork, 'refs/tags/release/v1'), 'selected tag, not the same-name branch').toBe(lightOid)
    expect(await push('release/v2')).toEqual({ ok: true, kind: 'tag-pushed' })
    expect(refs(fork)).toBe('refs/tags/release/v1\nrefs/tags/release/v2')
    expect(rev(fork, 'refs/tags/release/v2'), 'annotation object is preserved').toBe(rev(a, 'refs/tags/release/v2'))
    expect((await push('release/v2')).ok, 'an identical remote tag is a successful no-op').toBe(true)
    await runGit(a, ['tag', '-f', 'release/v1'])
    const conflict = await push('release/v1')
    expect(conflict).toEqual({ ok: false, error: { code: 'tag-exists-remote' } })
    expect(rev(fork, 'refs/tags/release/v1')).toBe(lightOid)
    expect(refs(origin), 'the fetch URL and other remote are untouched').toBe('')
    expect(execFileSync('git', ['-C', a, 'config', '--get', 'remote.my/fork.mirror'], { encoding: 'utf8' }).trim(), 'repository config was not changed').toBe('true')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

it('tag-push accepts an effective global remote, rewrite rules and a pushurl-only remote', async () => {
  const base = mkdtempSync(join(tmpdir(), 'gp-tag-push-config-'))
  try {
    const a = join(base, 'work')
    const origin = join(base, 'origin.git')
    const other = join(base, 'other.git')
    const globalConfig = join(base, 'global.config')
    const separateConfig = join(base, 'separate.config')
    await runGit(base, ['init', '-q', '--bare', origin])
    await runGit(base, ['init', '-q', '--bare', other])
    await runGit(base, ['init', '-q', '-b', 'main', a])
    await runGit(a, ['config', 'user.email', 't@t.co'])
    await runGit(a, ['config', 'user.name', 'Tester'])
    await runGit(a, ['config', '--file', globalConfig, 'remote.Team/Global.url', 'fetch-alias:other.git'])
    await runGit(a, ['config', '--file', globalConfig, `url.${other}.insteadOf`, 'fetch-alias:other.git'])
    await runGit(a, ['config', '--file', globalConfig, `url.${origin}.pushInsteadOf`, 'fetch-alias:other.git'])
    await runGit(a, ['config', 'remote.pushonly.pushurl', other])
    await runGit(a, ['config', 'remote.noaddress.fetch', '+refs/heads/*:refs/remotes/noaddress/*'])
    await runGit(a, ['config', '--file', globalConfig, 'remote.cleared.url', origin])
    await runGit(a, ['config', 'remote.cleared.url', ''])
    await runGit(a, ['config', '--file', separateConfig, 'user.name', 'Standalone profile'])
    await runGit(a, ['commit', '--allow-empty', '-qm', 'first'])
    await runGit(a, ['tag', 'v1'])
    await runGit(a, ['tag', 'v2'])
    const d = depsAt(a)
    const calls: (readonly string[])[] = []
    const wrapped: SnapshotDeps = {
      ...d,
      run: {
        run(argv, opts) {
          calls.push(argv)
          return d.run.run(argv, { ...opts, env: { GIT_CONFIG: separateConfig, GIT_CONFIG_GLOBAL: globalConfig, ...opts.env } })
        },
      },
    }
    const push = (name: string, remote: string) => runAction(wrapped, DEFAULT_CONFIG, {
      sessionId: SID, action: { kind: 'tag-push', name, remote, expectedRoot: realpathSync.native(a) },
    })
    for (const remote of ['team/Global', 'noaddress', 'cleared']) {
      expect(failed(await push('v1', remote)).error.code, remote).toBe('not-found')
    }
    expect(!calls.some(argv => argv.includes('push')), 'no write command for unverified addresses or inexact names').toBeTruthy()
    expect(await push('v1', 'Team/Global')).toEqual({ ok: true, kind: 'tag-pushed' })
    expect(await push('v2', 'pushonly')).toEqual({ ok: true, kind: 'tag-pushed' })
    expect(execFileSync('git', ['-C', origin, 'tag', '--list'], { encoding: 'utf8' }).trim()).toBe('v1')
    expect(execFileSync('git', ['-C', other, 'tag', '--list'], { encoding: 'utf8' }).trim()).toBe('v2')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

it('tag-push refuses clipped destination probes and never samples after exit zero', async () => {
  const dir = await freshRepo('gp-tag-push-receipt-')
  try {
    await runGit(dir, ['tag', 'v1'])
    const d = depsAt(dir)
    const request: GitActionRequest = { sessionId: SID, action: { kind: 'tag-push', name: 'v1', remote: 'origin', expectedRoot: realpathSync.native(dir) } }
    const good = { exitCode: 0, stdout: '', stderr: '', cancelled: false, timedOut: false, stdoutLossy: false }
    for (const [list, address, code] of [
      [{ stdout: 'origin\n', stdoutLossy: true }, {}, 'git-error'],
      [{ stdout: 'origin' }, {}, 'git-error'],
      [{ stdout: 'other\n' }, {}, 'not-found'],
      [{ stdout: 'origin\n', exitCode: 2 }, {}, 'git-error'],
      [{ stdout: 'origin\n' }, { stdout: 'remote.origin.url\nrepo.git\0', stdoutLossy: true }, 'git-error'],
      [{ stdout: 'origin\n' }, { stdout: 'remote.origin.url\nrepo.git' }, 'git-error'],
      [{ stdout: 'origin\n' }, { stdout: 'remote.origin.url\nrepo.git\0' }, undefined],
    ] as const) {
      let pushed = false
      const seen: (readonly string[])[] = []
      const run: GitRunner = {
        run(argv, opts) {
          if (pushed) throw new Error('post-push snapshot simulated failure')
          seen.push(argv)
          if (argv[1] === 'remote') return Promise.resolve({ ...good, ...list })
          if (argv[1] === 'config' && argv.includes('--name-only')) return Promise.resolve({ ...good, exitCode: 1 })
          if (argv[1] === 'config' && argv.includes('--get-regexp')) return Promise.resolve({ ...good, ...address })
          if (argv.includes('push')) {
            pushed = true
            expect(argv.slice(0, 4)).toEqual(['git', '-c', 'remote.origin.mirror=false', 'push'])
            return Promise.resolve(good)
          }
          return d.run.run(argv, opts)
        },
      }
      const result = await runAction({ ...d, run }, DEFAULT_CONFIG, request)
      expect(pushed).toBe(code === undefined)
      if (code === undefined) expect(result).toEqual({ ok: true, kind: 'tag-pushed' })
      else expect(failed(result).error.code).toBe(code)
      expect(!seen.some(argv => argv.join(' ') === 'git rev-parse --verify HEAD')).toBeTruthy()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('publish rejects a hostile remote name before spawning git', async () => {
  const dir = await freshRepo('gp-publish-bad-')
  try {
    const res = failed(await runAction(depsAt(dir), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'publish', remote: '--upload-pack=touch /tmp/pwn' } }))
    expect(res.ok).toBe(false)
    expect(res.error.code).toBe('invalid-name')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('publish refuses a detached HEAD instead of leaking a git refspec hint', async () => {
  const dir = await freshRepo('gp-publish-detached-')
  try {
    await runGit(dir, ['checkout', '-q', '--detach'])
    const res = failed(await runAction(depsAt(dir), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'publish', remote: 'origin' } }))
    expect(res.ok).toBe(false)
    expect(res.error.code).toBe('no-branch')
    expect(!/refspec|full refname/i.test(res.error.message ?? ''), 'no raw git hint reaches the client').toBeTruthy()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('publish reports a branch probe that never ran as itself, not as a detached HEAD', async () => {
  const dir = await freshRepo('gp-publish-probe-')
  // Fail only the publish branch probe; workspace resolution and the unborn
  // check still run for real against the temp repo.
  const failing = {
    spawn (spec: StandInSpawnInput) {
      const argv = spec.argv ?? []
      if (argv.includes('symbolic-ref') && argv.includes('--short')) throw new Error('spawn git ENOENT')
      return subprocess.spawn(spec)
    },
  } satisfies SubprocessLike
  try {
    const deps = { ...depsAt(dir), run: createGitRunner(failing, DEFAULT_CONFIG.timeoutMs, DEFAULT_CONFIG.maxBytes) }
    const res = failed(await runAction(deps, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'publish', remote: 'origin' } }))
    expect(res.ok).toBe(false)
    expect(res.error.code, 'a probe that never ran says nothing about the branch').toBe('git-unavailable')
    expect(res.error.message ?? '', 'the underlying spawn failure rides along').toMatch(/ENOENT/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('publish refuses a repository with no commits to send', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-publish-unborn-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    const res = failed(await runAction(depsAt(dir), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'publish', remote: 'origin' } }))
    expect(res.ok).toBe(false)
    expect(res.error.code).toBe('no-branch')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('snapshot flags a same-named remote branch at HEAD when the branch has no upstream', async () => {
  const { writeFileSync } = await import('node:fs')
  const base = mkdtempSync(join(tmpdir(), 'gp-su-snapshot-'))
  const origin = join(base, 'origin.git')
  const a = join(base, 'a')
  try {
    execFileSync('git', ['init', '-q', '--bare', origin])
    execFileSync('git', ['clone', '-q', origin, a])
    await runGit(a, ['config', 'user.email', 't@t.co'])
    await runGit(a, ['config', 'user.name', 'Tester'])
    writeFileSync(join(a, 'f1.txt'), 'x\n')
    await runGit(a, ['add', 'f1.txt'])
    await runGit(a, ['commit', '-qm', 'c1'])
    await runGit(a, ['branch', '-M', 'feature/x'])
    await runGit(a, ['push', '-q', '-u', 'origin', 'feature/x'])
    await runGit(a, ['branch', '--unset-upstream'])
    await runGit(a, ['fetch', '-q', 'origin'])
    const snap = succeeded(await snapshotForSession(depsAt(a), DEFAULT_CONFIG, SID))
    expect(snap.ok).toBe(true)
    expect(snap.value.hasUpstream).toBe(false)
    expect(snap.value.remoteCandidates!.map(r => r.name), 'the candidate list names the remote at HEAD').toEqual(['origin'])
    // A local commit moves HEAD away: publishing is the right action again.
    writeFileSync(join(a, 'f2.txt'), 'y\n')
    await runGit(a, ['add', 'f2.txt'])
    await runGit(a, ['commit', '-qm', 'c2'])
    const moved = succeeded(await snapshotForSession(depsAt(a), DEFAULT_CONFIG, SID))
    expect(moved.ok).toBe(true)
    expect(moved.value.hasUpstream).toBe(false)
    expect(moved.value.remoteCandidates, 'a moved HEAD leaves no candidate').toEqual([])
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

it('snapshot lists every remote with the same-named branch at HEAD, not just origin', async () => {
  const { writeFileSync } = await import('node:fs')
  const base = mkdtempSync(join(tmpdir(), 'gp-su-multi-'))
  const origin = join(base, 'origin.git')
  const icode = join(base, 'icode.git')
  const a = join(base, 'a')
  try {
    execFileSync('git', ['init', '-q', '--bare', origin])
    execFileSync('git', ['init', '-q', '--bare', icode])
    execFileSync('git', ['clone', '-q', origin, a])
    await runGit(a, ['config', 'user.email', 't@t.co'])
    await runGit(a, ['config', 'user.name', 'Tester'])
    writeFileSync(join(a, 'f.txt'), 'x\n')
    await runGit(a, ['add', 'f.txt'])
    await runGit(a, ['commit', '-qm', 'c1'])
    await runGit(a, ['branch', '-M', 'feature/x'])
    await runGit(a, ['remote', 'add', 'icode', icode])
    await runGit(a, ['push', '-q', 'icode', 'feature/x'])
    await runGit(a, ['fetch', '-q', 'icode'])

    // Only icode has the branch; origin is configured but has no same-named
    // ref. The candidate list still offers icode even though it is not primary.
    const onlyIcode = succeeded(await snapshotForSession(depsAt(a), DEFAULT_CONFIG, SID))
    expect(onlyIcode.ok).toBe(true)
    expect(onlyIcode.value.remote!.name, 'origin stays the primary remote').toBe('origin')
    expect(onlyIcode.value.remoteCandidates!.map(r => r.name), 'the candidate list still offers icode').toEqual(['icode'])

    // Push to origin as well: both remotes are candidates now.
    await runGit(a, ['push', '-q', 'origin', 'feature/x'])
    await runGit(a, ['fetch', '-q', 'origin'])
    const both = succeeded(await snapshotForSession(depsAt(a), DEFAULT_CONFIG, SID))
    expect(both.ok).toBe(true)
    expect(both.value.remoteCandidates!.map(r => r.name).sort()).toEqual(['icode', 'origin'])

    // The action accepts the non-primary candidate and writes its tracking ref.
    const res = succeeded(await runAction(depsAt(a), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'set-upstream', remote: 'icode' } }))
    expect(res.ok).toBe(true)
    assertSnapshot(res)
    expect(res.snapshot.hasUpstream).toBe(true)
    expect(execFileSync('git', ['-C', a, 'config', '--get', 'branch.feature/x.remote']).toString().trim()).toBe('icode')
    expect(execFileSync('git', ['-C', a, 'config', '--get', 'branch.feature/x.merge']).toString().trim()).toBe('refs/heads/feature/x')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

it('set-upstream attaches an existing remote-tracking branch without touching the remote', async () => {
  const { writeFileSync } = await import('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'gp-su-action-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    writeFileSync(join(dir, 'a.txt'), 'one\n')
    await runGit(dir, ['add', 'a.txt'])
    await runGit(dir, ['commit', '-qm', 'init'])
    await runGit(dir, ['branch', '-M', 'feature/x'])
    // A URL that cannot be reached: the action must be a local config write. If
    // it tried to push or fetch, this test would fail instead of passing.
    await runGit(dir, ['remote', 'add', 'origin', join(dir, 'missing.git')])
    await runGit(dir, ['update-ref', 'refs/remotes/origin/feature/x', 'HEAD'])
    const before = succeeded(await snapshotForSession(depsAt(dir), DEFAULT_CONFIG, SID))
    expect(before.ok).toBe(true)
    expect(before.value.remoteCandidates!.map(r => r.name)).toEqual(['origin'])

    const res = succeeded(await runAction(depsAt(dir), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'set-upstream', remote: 'origin' } }))
    expect(res.ok).toBe(true)
    assertSnapshot(res)
    expect(res.snapshot.hasUpstream).toBe(true)
    expect(res.snapshot.remoteCandidates, 'tracked branches stop offering the action').toEqual([])
    expect(res.snapshot.ahead).toBe(0)
    expect(res.snapshot.behind).toBe(0)
    const remoteName = execFileSync('git', ['-C', dir, 'config', '--get', 'branch.feature/x.remote']).toString().trim()
    const mergeRef = execFileSync('git', ['-C', dir, 'config', '--get', 'branch.feature/x.merge']).toString().trim()
    expect(remoteName).toBe('origin')
    expect(mergeRef).toBe('refs/heads/feature/x')

    // A second press in another window is stale: the host refuses to replace a
    // tracking config that appeared after the snapshot.
    const again = failed(await runAction(depsAt(dir), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'set-upstream', remote: 'origin' } }))
    expect(again.ok).toBe(false)
    expect(again.error.code).toBe('has-upstream')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('set-upstream refuses a remote branch that no longer exists', async () => {
  const dir = await freshRepo('gp-su-missing-')
  try {
    await runGit(dir, ['remote', 'add', 'origin', join(dir, 'missing.git')])
    const res = failed(await runAction(depsAt(dir), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'set-upstream', remote: 'origin' } }))
    expect(res.ok).toBe(false)
    expect(res.error.code).toBe('upstream-missing')
    // A tracking ref under an unconfigured remote must not become an upstream.
    const branch = execFileSync('git', ['-C', dir, 'symbolic-ref', '--short', 'HEAD']).toString().trim()
    await runGit(dir, ['update-ref', `refs/remotes/fake/${branch}`, 'HEAD'])
    const fake = failed(await runAction(depsAt(dir), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'set-upstream', remote: 'fake' } }))
    expect(fake.ok).toBe(false)
    expect(fake.error.code).toBe('upstream-missing')
    let remoteConfig = ''
    try {
      remoteConfig = execFileSync('git', ['-C', dir, 'config', '--get', `branch.${branch}.remote`]).toString().trim()
    } catch (_error) {
      // exit 1 means the key is absent — exactly what this asserts.
    }
    expect(remoteConfig, 'no config was written').toBe('')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('set-upstream rejects a hostile remote name and a detached HEAD', async () => {
  const dir = await freshRepo('gp-su-bad-')
  try {
    const hostile = failed(await runAction(depsAt(dir), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'set-upstream', remote: '--upload-pack=touch /tmp/pwn' } }))
    expect(hostile.ok).toBe(false)
    expect(hostile.error.code).toBe('invalid-name')
    await runGit(dir, ['checkout', '-q', '--detach'])
    const detached = failed(await runAction(depsAt(dir), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'set-upstream', remote: 'origin' } }))
    expect(detached.ok).toBe(false)
    expect(detached.error.code).toBe('no-branch')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── literals, ceilings and partial reads (review 2026-10-31) ───────────────

/** A fresh repo with the given files committed; returns its path. */
async function repoWith (files: Record<string, string | Buffer>): Promise<string> {
  const { writeFileSync, mkdirSync } = await import('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'gp-lit-'))
  await runGit(dir, ['init', '-q'])
  await runGit(dir, ['config', 'user.email', 't@t.co'])
  await runGit(dir, ['config', 'user.name', 'Tester'])
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true })
    writeFileSync(join(dir, path), content)
  }
  await runGit(dir, ['add', '-A'])
  await runGit(dir, ['commit', '-qm', 'fixture'])
  return dir
}

it('discard matches paths literally: a [bracket] name never touches its siblings', async () => {
  const { writeFileSync, readFileSync } = await import('node:fs')
  const dir = await repoWith({ 'app/[id].tsx': '1', 'app/i.tsx': '1' })
  try {
    writeFileSync(join(dir, 'app/[id].tsx'), 'edited')
    writeFileSync(join(dir, 'app/i.tsx'), 'PRECIOUS')
    const res = succeeded(await runAction(depsAt(dir), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'discard', paths: ['app/[id].tsx'] } }))
    expect(res.ok).toBe(true)
    expect(readFileSync(join(dir, 'app/[id].tsx'), 'utf8'), 'the selected file is restored').toBe('1')
    expect(readFileSync(join(dir, 'app/i.tsx'), 'utf8'), 'the glob neighbour keeps its change').toBe('PRECIOUS')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('discard of pathspec magic does not reach other paths', async () => {
  const { writeFileSync, readFileSync } = await import('node:fs')
  const dir = await repoWith({ 'a.txt': '1' })
  try {
    writeFileSync(join(dir, 'a.txt'), 'changed')
    // `:/` is pathspec magic for "the whole tree"; it must not select anything.
    const res = await runAction(depsAt(dir), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'discard', paths: [':/'] } })
    expect(readFileSync(join(dir, 'a.txt'), 'utf8'), 'a magic pathspec cannot stand in for the tree').toBe('changed')
    if (res.ok) expect.fail('discarding a path that is not in the change set must not report success')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('branch-checkout never falls back to restoring a path', async () => {
  const { writeFileSync, readFileSync } = await import('node:fs')
  const dir = await repoWith({ 'f.txt': '1' })
  try {
    writeFileSync(join(dir, 'f.txt'), 'PRECIOUS')
    // `git checkout f.txt` would restore the file from the index and exit 0.
    const asPath = failed(await runAction(depsAt(dir), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'branch-checkout', name: 'f.txt' } }))
    expect(asPath.ok, 'a name that is also a path is not a switch').toBe(false)
    expect(readFileSync(join(dir, 'f.txt'), 'utf8'), 'the work tree is untouched').toBe('PRECIOUS')
    // `.` would revert the whole work tree.
    const dot = failed(await runAction(depsAt(dir), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'branch-checkout', name: '.' } }))
    expect(dot.ok).toBe(false)
    expect(dot.error.code).toBe('invalid-name')
    expect(readFileSync(join(dir, 'f.txt'), 'utf8')).toBe('PRECIOUS')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('discarding a dangling symlink removes the link instead of silently keeping it', async (t) => {
  const { existsSync } = await import('node:fs')
  const dir = await repoWith({ 'a.txt': '1' })
  try {
    if (!linkOrSkip(t, join(dir, 'does-not-exist'), join(dir, 'dangling'))) return
    const res = await runAction(depsAt(dir), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'discard', paths: ['dangling'] } })
    expect(res.ok, JSON.stringify(res.ok ? null : res.error)).toBe(true)
    expect(existsSync(join(dir, 'dangling')), 'the link itself is gone').toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('the polling status does not rewrite the index', async () => {
  const { writeFileSync } = await import('node:fs')
  const dir = await repoWith({ 'a.txt': '1' })
  try {
    // A stat-dirty work tree is what makes `git status` refresh (and lock) the
    // index; GIT_OPTIONAL_LOCKS=0 keeps that refresh out of .git/index.
    writeFileSync(join(dir, 'a.txt'), '2')
    const index = join(dir, '.git', 'index')
    const before = (await stat(index)).mtimeMs
    await new Promise(resolve => setTimeout(resolve, 20))
    const snap = succeeded(await snapshotForSession(depsAt(dir), DEFAULT_CONFIG, SID, {}))
    expect(snap.ok).toBe(true)
    const after = (await stat(index)).mtimeMs
    expect(after, 'status must not take the index lock just to poll').toBe(before)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('file-lines refuses .git in any spelling and caps the reply', async () => {
  const { writeFileSync } = await import('node:fs')
  const dir = await repoWith({ 'a.txt': '1' })
  try {
    const configJson = join(dir, '.git', 'config')
    const secret = 'https://user:{{PASSWORD_secret}}@example.com/r.git'
    writeFileSync(configJson, `[remote "origin"]\n\turl = ${secret}\n`)
    for (const path of ['.git/config', '.GIT/config', '.git/../.git/config']) {
      const res = failed(await runQuery(depsAt(dir), DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'file-lines', path, base: 'worktree', start: 1, end: 3 } }))
      expect(res.ok, `${path} must be refused`).toBe(false)
    }
    const image = failed(await runQuery(depsAt(dir), DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'image-diff', path: '.git/x.png', base: 'worktree' } }))
    expect(image.ok, 'a .git path is refused before either side is read').toBe(false)
    expect(image.error.code).toBe('invalid-path')

    writeFileSync(join(dir, 'long.txt'), Array.from({ length: FILE_LINES_MAX_LINES + 500 }, (_, i) => `l${i + 1}`).join('\n') + '\n')
    await runGit(dir, ['add', 'long.txt'])
    const first = succeeded(await askQuery(depsAt(dir), DEFAULT_CONFIG, { kind: 'file-lines', path: 'long.txt', base: 'worktree', start: 1, end: 1e9 }))
    expect(first.ok).toBe(true)
    expect(first.value.lines.length, 'one request never returns more than the ceiling').toBe(FILE_LINES_MAX_LINES)
    expect(first.value.eof, 'the client asks again for the rest').toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('a clipped diff read is reported as truncated, not as the whole commit', async () => {
  const { writeFileSync } = await import('node:fs')
  const dir = await repoWith({ 'a.txt': '1', 'b.txt': '1' })
  try {
    writeFileSync(join(dir, 'a.txt'), '2')
    writeFileSync(join(dir, 'b.txt'), '2')
    await runGit(dir, ['add', '-A'])
    await runGit(dir, ['commit', '-qm', 'change both'])
    const base = depsAt(dir)
    // Only the name-status read is clipped: the file list then lost its head.
    const lossy: SnapshotDeps = { ...base, run: { run: async (argv, opts) => {
      const res = await base.run.run(argv, opts)
      return argv[1] === 'show' && argv.includes('--name-status') ? { ...res, stdoutLossy: true } : res
    } } }
    const res = succeeded(await askQuery(lossy, DEFAULT_CONFIG, { kind: 'show', ref: 'HEAD' }))
    expect(res.ok).toBe(true)
    expect(res.value.truncated, 'the summary says the numbers are partial').toBe(true)
    expect(res.value.stats, 'a half-read file list is not parsed').toEqual([])
    expect(res.value.insertions).toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('history fails rather than serving a page that lost its newest commits', async () => {
  const dir = await repoWith({ 'a.txt': '1' })
  try {
    await runGit(dir, ['commit', '--allow-empty', '-qm', 'second'])
    const base = depsAt(dir)
    const lossy: SnapshotDeps = { ...base, run: { run: async (argv, opts) => {
      const res = await base.run.run(argv, opts)
      return argv[1] === 'log' && argv.includes('--topo-order') ? { ...res, stdoutLossy: true } : res
    } } }
    const res = failed(await runQuery(lossy, DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'history', limit: 100, skip: 0 } }))
    expect(res.ok, 'a clipped newest-first page is an error, not a shorter history').toBe(false)
    expect(res.error.message).toMatch(/output cap/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('a mixed selection commits the index side as staged and leaves the rest staged', async () => {
  const { writeFileSync, readFileSync } = await import('node:fs')
  const dir = await repoWith({ 'a.txt': 'base', 'g.txt': 'base' })
  try {
    writeFileSync(join(dir, 'a.txt'), 'staged')
    await runGit(dir, ['add', 'a.txt'])
    writeFileSync(join(dir, 'a.txt'), 'WORKTREE')
    writeFileSync(join(dir, 'g.txt'), 'staged-g')
    await runGit(dir, ['add', 'g.txt'])

    const res = await runAction(depsAt(dir), DEFAULT_CONFIG, {
      sessionId: SID,
      action: { kind: 'commit', message: 'only a from the index', paths: ['a.txt'], indexOnly: ['a.txt'] },
    })
    expect(res.ok, JSON.stringify(res.ok ? null : res.error)).toBe(true)
    expect(execFileSync('git', ['show', 'HEAD:a.txt'], { cwd: dir }).toString(), 'the staged content is committed verbatim').toBe('staged')
    expect(execFileSync('git', ['show', 'HEAD:g.txt'], { cwd: dir }).toString(), 'an unselected staged path stays out').toBe('base')
    expect(readFileSync(join(dir, 'a.txt'), 'utf8'), 'the unstaged hunks are still in the work tree').toBe('WORKTREE')
    const status = execFileSync('git', ['status', '--porcelain'], { cwd: dir }).toString()
    expect(status, 'the work tree change is still unstaged').toMatch(/^ M a\.txt$/m)
    expect(status, 'the unselected path is still staged').toMatch(/^M {2}g\.txt$/m)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('a mixed selection commits a worktree-side deletion', async () => {
  const { writeFileSync } = await import('node:fs')
  const dir = await repoWith({ 'keep.txt': 'k', 'drop.txt': 'd' })
  try {
    writeFileSync(join(dir, 'keep.txt'), 'staged-keep')
    await runGit(dir, ['add', 'keep.txt'])
    rmSync(join(dir, 'drop.txt'))

    // keep is selected on the index side, drop on the work-tree side: the
    // commit runs through the temporary index, which was seeded from HEAD —
    // without an explicit removal the deleted file would ride along.
    const res = await runAction(depsAt(dir), DEFAULT_CONFIG, {
      sessionId: SID,
      action: { kind: 'commit', message: 'keep from index, drop from work tree', paths: ['keep.txt', 'drop.txt'], indexOnly: ['keep.txt'] },
    })
    expect(res.ok, JSON.stringify(res.ok ? null : res.error)).toBe(true)
    const tree = execFileSync('git', ['ls-tree', '-r', '--name-only', 'HEAD'], { cwd: dir }).toString()
    expect(tree).toMatch(/keep\.txt/)
    expect(tree, 'the selected deletion must reach the commit').not.toMatch(/drop\.txt/)
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: dir }).toString().trim(), 'nothing of the selection is left over').toBe('')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('openFile only hands HTML previews to the OS', async () => {
  const dir = await repoWith({ 'ok.html': '<p>hi</p>', 'run.command': 'echo pwned', 'x.exe': 'MZ' })
  const spawned: (readonly string[])[] = []
  const spawn = async (argv: readonly string[]) => { spawned.push(argv); return 0 }
  try {
    const { openWithSystem } = await import('../src/host/open-with-system.ts')
    const deps = depsAt(dir)
    const html = await openWithSystem(deps, dir, 'ok.html', spawn, 'darwin')
    expect(html.ok).toBe(true)
    for (const path of ['run.command', 'x.exe']) {
      const refused = await openWithSystem(deps, dir, path, spawn, 'darwin')
      expect(refused.ok, `${path} must not reach the system opener`).toBe(false)
    }
    expect(spawned.length, 'only the HTML preview was opened').toBe(1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('a remote URL never carries its credential into the snapshot', async () => {
  const dir = await repoWith({ 'a.txt': '1' })
  try {
    await runGit(dir, ['remote', 'add', 'origin', 'https://user:{{PASSWORD_secret}}@github.com/owner/repo.git'])
    const snap = succeeded(await snapshotForSession(depsAt(dir), DEFAULT_CONFIG, SID, {}))
    expect(snap.ok).toBe(true)
    expect(snap.value.remote!.url).toBe('https://github.com/owner/repo.git')
    expect(snap.value.remote!.webUrl).toBe('https://github.com/owner/repo')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── compare with a revision, and file history (context-menu feature) ───────

/**
 * A repository of this test's own. The shared fixtures are mutated by earlier
 * tests (a stage→commit round trip commits `a.txt`), so a test that asserts on
 * "committed vs working" content must own its history.
 */
async function scratchRepo (files: Record<string, string | Buffer>): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'gp-scratch-'))
  // The default branch name is the runner's to choose (`master` on CI): pin it,
  // or a test asserting on `refs/heads/main` fails only off this machine.
  await runGit(dir, ['init', '-q', '-b', 'main'])
  await runGit(dir, ['config', 'user.email', 't@t.co'])
  await runGit(dir, ['config', 'user.name', 'Tester'])
  const { writeFileSync } = await import('node:fs')
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content)
  await runGit(dir, ['add', '-A'])
  await runGit(dir, ['commit', '-qm', 'base'])
  return dir
}

it('diff base rev compares a stored revision against the work tree', async () => {
  const { writeFileSync, rmSync } = await import('node:fs')
  const dir = await scratchRepo({ 'a.txt': 'line1\nline10\n', 'kept.txt': 'kept\n' })
  try {
    const d = depsAt(dir)
    const query = <K extends GitQuery['kind']> (q: GitQuery & { readonly kind: K }) => askQuery<K>(d, DEFAULT_CONFIG, q)
    // A second commit on top, then a staged edit, then an unstaged one: HEAD,
    // the index and the work tree now hold three different versions. Without
    // that, `base: rev` and `base: worktree` answer byte-identically and a host
    // that read `rev` as a work-tree diff would pass every assertion here.
    // A tag on the first commit names the older version by a full ref (`~` and
    // `^` are rev metacharacters this host refuses, by design).
    await runGit(dir, ['tag', 'v1'])
    writeFileSync(join(dir, 'a.txt'), 'line2\nline20\n')
    await runGit(dir, ['add', 'a.txt'])
    await runGit(dir, ['commit', '-qm', 'second'])
    const previous = 'refs/tags/v1'
    writeFileSync(join(dir, 'a.txt'), 'line3\nline30\n')
    await runGit(dir, ['add', 'a.txt'])
    writeFileSync(join(dir, 'a.txt'), 'line4\nline40\n')
    const rev = succeeded(await query({ kind: 'diff', path: 'a.txt', base: 'rev', rev: previous }))
    expect(rev.ok).toBe(true)
    // Old side is the named commit, new side the working file: the index holds
    // v3 and must not be what the new side shows.
    expect(rev.value.text).toMatch(/^-line1$/m)
    expect(rev.value.text).toMatch(/^-line10$/m)
    expect(rev.value.text).toMatch(/^\+line4$/m)
    expect(rev.value.text).toMatch(/^\+line40$/m)
    expect(rev.value.text, 'the index version never appears').not.toMatch(/line3/)
    expect(rev.value.newLines, 'the new side is the working file').toBe(2)
    // The same pair expressed as a full ref, and as HEAD: HEAD is v2, so its
    // old side differs from `previous`'s.
    const asHead = succeeded(await query({ kind: 'diff', path: 'a.txt', base: 'rev', rev: 'HEAD' }))
    expect(asHead.value.text).toMatch(/^-line2$/m)
    expect(asHead.value.text, 'HEAD is the second commit').not.toMatch(/^-line1$/m)
    const asRef = succeeded(await query({ kind: 'diff', path: 'a.txt', base: 'rev', rev: 'refs/heads/main' }))
    expect(asRef.value.text, 'a full ref names the same commit as HEAD here').toBe(asHead.value.text)
    // Work-tree base is the index→work-tree diff, so it must not match the rev
    // answer; this is the regression the capability gate exists for.
    const worktree = succeeded(await query({ kind: 'diff', path: 'a.txt', base: 'worktree' }))
    expect(worktree.value.text, 'rev and worktree are different comparisons').not.toBe(rev.value.text)

    // A file the revision does not contain but the work tree has is synthesized
    // as all-new, like the work-tree base does.
    writeFileSync(join(dir, 'fresh.txt'), 'new\n')
    const untracked = succeeded(await query({ kind: 'diff', path: 'fresh.txt', base: 'rev', rev: 'HEAD' }))
    expect(untracked.ok).toBe(true)
    expect(untracked.value.text).toMatch(/^\+new$/m)
    expect(untracked.value.newLines).toBe(1)

    // Tracked on the other side only: `git rm --cached` leaves the file on disk
    // and out of the index, so `git diff <rev> -- path` calls it a deletion. The
    // comparison must show both real versions instead of hiding the working one.
    await runGit(dir, ['rm', '--cached', '-q', '-f', 'a.txt'])
    writeFileSync(join(dir, 'a.txt'), 'line4\nline40\n')
    const untrackedVsRev = succeeded(await query({ kind: 'diff', path: 'a.txt', base: 'rev', rev: 'HEAD' }))
    expect(untrackedVsRev.ok).toBe(true)
    expect(untrackedVsRev.value.text, 'the old side is the revision\'s blob').toMatch(/^-line2$/m)
    expect(untrackedVsRev.value.text, 'the new side is the working file').toMatch(/^\+line4$/m)
    expect(untrackedVsRev.value.text, 'not reported as a deletion').not.toMatch(/^deleted file mode/m)
    expect(untrackedVsRev.value.newLines).toBe(2)
    await runGit(dir, ['add', 'a.txt'])

    // Present in the revision, gone from the work tree: a deletion, not an
    // empty diff, and no trailing control (newLines 0).
    rmSync(join(dir, 'kept.txt'))
    const deleted = succeeded(await query({ kind: 'diff', path: 'kept.txt', base: 'rev', rev: 'HEAD' }))
    expect(deleted.ok).toBe(true)
    expect(deleted.value.text).toMatch(/^-kept$/m)
    expect(deleted.value.newLines).toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('an untracked file in a linked worktree compares against the revision', async () => {
  const { writeFileSync, rmSync, mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const dir = await scratchRepo({ 'a.txt': 'v1\n' })
  // `.git` is a *file* in a linked worktree, so a scratch file written under it
  // would fail; the synthesis has to ask git for the real directory.
  const wt = join(mkdtempSync(join(tmpdir(), 'gp-wt-')), 'linked')
  try {
    await runGit(dir, ['worktree', 'add', '-q', wt, '-b', 'side'])
    const d = depsAt(wt)
    const query = <K extends GitQuery['kind']> (q: GitQuery & { readonly kind: K }) => askQuery<K>(d, DEFAULT_CONFIG, q)
    // Tracked on the branch, dropped from the index in the worktree: the file is
    // untracked here but exists in HEAD, the exact case that reads as a deletion.
    await runGit(wt, ['rm', '--cached', '-qf', 'a.txt'])
    writeFileSync(join(wt, 'a.txt'), 'v2\n')
    const res = succeeded(await query({ kind: 'diff', path: 'a.txt', base: 'rev', rev: 'HEAD' }))
    expect(res.ok).toBe(true)
    expect(res.value.text, 'the old side is the revision').toMatch(/^-v1$/m)
    expect(res.value.text, 'the new side is the working file').toMatch(/^\+v2$/m)
    expect(res.value.text).not.toMatch(/^deleted file mode/m)
    // Nothing was left behind in the worktree or the shared git directory.
    const leftovers = execFileSync('git', ['status', '--porcelain'], { cwd: wt, encoding: 'utf8' })
    expect(leftovers, 'the scratch file is not a working-tree entry').not.toMatch(/gp-compare/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('an untracked file identical to the revision is an empty diff, not a deletion', async () => {
  const { rmSync } = await import('node:fs')
  const dir = await scratchRepo({ 'a.txt': 'v1\n' })
  try {
    const query = <K extends GitQuery['kind']> (q: GitQuery & { readonly kind: K }) => askQuery<K>(depsAt(dir), DEFAULT_CONFIG, q)
    // Untracked but present in HEAD: `git diff <rev> -- path` calls it a
    // deletion, so the synthesized side must answer "no change" instead of
    // leaving that stale deletion in place.
    await runGit(dir, ['rm', '--cached', '-qf', 'a.txt'])
    const same = succeeded(await query({ kind: 'diff', path: 'a.txt', base: 'rev', rev: 'HEAD' }))
    expect(same.ok).toBe(true)
    expect(same.value.text, 'identical sides produce an empty diff').toBe('')
    expect(same.value.newLines, 'no hunk means no new-side count to offer (the view hides trailing expansion)').toBe(0)

    // And when the sides differ the synthesized answer keeps both.
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(dir, 'a.txt'), 'v2\n')
    const diff = succeeded(await query({ kind: 'diff', path: 'a.txt', base: 'rev', rev: 'HEAD' }))
    expect(diff.value.text, 'the old side is the revision').toMatch(/^-v1$/m)
    expect(diff.value.text, 'the new side is the working file').toMatch(/^\+v2$/m)
    expect(diff.value.text).not.toMatch(/^deleted file mode/m)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('diff and image-diff refuse .git paths on every base', async () => {
  const { rmSync } = await import('node:fs')
  const dir = await scratchRepo({ 'a.txt': 'v1\n' })
  try {
    const query = <K extends GitQuery['kind']> (q: GitQuery & { readonly kind: K }) => askQuery<K>(depsAt(dir), DEFAULT_CONFIG, q)
    for (const base of ['worktree', 'staged', 'rev', 'commit'] as const) {
      // The revision each base compares against, built here so the query carries
      // exactly the field its own base needs.
      const requestFor = (kind: 'diff' | 'image-diff', path: string): GitQuery => base === 'rev'
        ? { kind, path, base, rev: 'HEAD' }
        : base === 'commit'
          ? { kind, path, base, commit: 'HEAD' }
          : { kind, path, base }
      for (const path of ['.git/config', '.GIT/config', 'sub/.git/config']) {
        const res = failed(await query(requestFor('diff', path)))
        expect(res.ok, `${base} diff must refuse ${path}`).toBe(false)
        expect(res.error.code).toBe('invalid-path')
        const image = failed(await query(requestFor('image-diff', '.git/x.png')))
        expect(image.ok, `${base} image-diff must refuse .git`).toBe(false)
        expect(image.error.code).toBe('invalid-path')
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('branches drops the remote symbolic HEAD and keeps a real branch ending in /HEAD', async () => {
  const { rmSync } = await import('node:fs')
  const dir = await scratchRepo({ 'a.txt': 'v1\n' })
  try {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim()
    await runGit(dir, ['update-ref', 'refs/remotes/origin/main', head])
    await runGit(dir, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'])
    await runGit(dir, ['update-ref', 'refs/remotes/origin/feature/HEAD', head])
    const res = succeeded(await askQuery(depsAt(dir), DEFAULT_CONFIG, { kind: 'branches' }))
    expect(res.ok).toBe(true)
    const refs = res.value.remote.map(b => b.ref)
    expect(!refs.includes('refs/remotes/origin/HEAD'), 'the symbolic HEAD is not a branch').toBeTruthy()
    expect(!res.value.remote.some(b => b.name === 'origin'), 'and does not appear as a bare remote name').toBeTruthy()
    expect(refs.includes('refs/remotes/origin/feature/HEAD'), 'a real branch named feature/HEAD survives').toBeTruthy()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('image-diff refuses a directory even when its name ends in an image suffix', async () => {
  const { rmSync, mkdirSync, writeFileSync } = await import('node:fs')
  const dir = await scratchRepo({ 'a.txt': 'v1\n' })
  try {
    const query = <K extends GitQuery['kind']> (q: GitQuery & { readonly kind: K }) => askQuery<K>(depsAt(dir), DEFAULT_CONFIG, q)
    mkdirSync(join(dir, 'assets.png'))
    writeFileSync(join(dir, 'assets.png', 'x.txt'), 'x\n')
    const working = failed(await query({ kind: 'image-diff', path: 'assets.png', base: 'worktree' }))
    expect(working.ok, 'a directory is not a picture').toBe(false)
    expect(working.error.code).toBe('invalid-path')

    // Also when the directory is gone from the work tree but the revision still
    // stores a tree: the revision-side type check has to reject it too.
    await runGit(dir, ['add', '-A'])
    await runGit(dir, ['commit', '-qm', 'dir'])
    rmSync(join(dir, 'assets.png'), { recursive: true, force: true })
    const rev = failed(await query({ kind: 'image-diff', path: 'assets.png', base: 'rev', rev: 'HEAD' }))
    expect(rev.ok, 'a revision-side tree is not a picture').toBe(false)
    expect(rev.error.code).toBe('invalid-path')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('commit-checkout detaches HEAD at the commit and keeps untracked files', async () => {
  const { writeFileSync, readFileSync, rmSync } = await import('node:fs')
  const dir = await scratchRepo({ 'a.txt': 'v1\n' })
  try {
    const d = depsAt(dir)
    // Tag the base commit *before* building on top of it: a tag on the new HEAD
    // would make `rev-parse HEAD` equal `rev-parse v1` before the action runs,
    // and the detach assertion below could never fail.
    await runGit(dir, ['tag', 'v1'])
    writeFileSync(join(dir, 'a.txt'), 'v2\n')
    await runGit(dir, ['add', 'a.txt'])
    await runGit(dir, ['commit', '-qm', 'second'])
    writeFileSync(join(dir, 'b.txt'), 'scratch\n')
    const res = succeeded(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'commit-checkout', commit: 'refs/tags/v1' } }))
    expect(res.ok).toBe(true)
    // `symbolic-ref` exits non-zero exactly when HEAD is detached (no ref to name).
    let branch = ''
    try { branch = execFileSync('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim() } catch { branch = '' }
    expect(branch, 'HEAD is detached').toBe('')
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim()).toBe(execFileSync('git', ['rev-parse', 'refs/tags/v1'], { cwd: dir, encoding: 'utf8' }).trim())
    // The work tree follows the detached commit: "checkout" moves HEAD *and*
    // rewrites tracked files, which is what the confirmation promises.
    expect(readFileSync(join(dir, 'a.txt'), 'utf8'), 'the tracked file follows the checked-out commit').toBe('v1\n')
    const kept = execFileSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' })
    expect(kept, 'the untracked file is still there').toMatch(/\?\? b\.txt/)
    const bad = failed(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'commit-checkout', commit: '--orphan' } }))
    expect(bad.ok).toBe(false)
    expect(bad.error.code).toBe('invalid-name')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('a staged deletion still compares against the revision', async () => {
  const { rmSync } = await import('node:fs')
  const dir = await scratchRepo({ 'a.txt': 'v1\n' })
  try {
    const d = depsAt(dir)
    const query = <K extends GitQuery['kind']> (q: GitQuery & { readonly kind: K }) => askQuery<K>(d, DEFAULT_CONFIG, q)
    // `git rm` stages the deletion and removes the file: the path is gone from
    // both the index and the working tree, but HEAD still has it. The answer is
    // a deletion hunk — not an empty diff (the synthesized side has nothing to
    // compare against, and an empty reply would read as "no changes").
    await runGit(dir, ['rm', '-q', 'a.txt'])
    const res = succeeded(await query({ kind: 'diff', path: 'a.txt', base: 'rev', rev: 'HEAD' }))
    expect(res.ok).toBe(true)
    expect(res.value.text, 'the revision content appears as a deletion').toMatch(/^-v1$/m)
    expect(res.value.newLines, 'no new side to expand').toBe(0)
    const worktree = succeeded(await query({ kind: 'diff', path: 'a.txt', base: 'worktree' }))
    expect(worktree.value.text.trim(), 'the work-tree comparison is empty, as it must be').toBe('')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('diff base rev refuses a directory: it is a single-file comparison', async () => {
  const { writeFileSync, rmSync, mkdirSync } = await import('node:fs')
  const dir = await scratchRepo({ 'x.txt': 'x\n' })
  try {
    const d = depsAt(dir)
    mkdirSync(join(dir, 'd'), { recursive: true })
    writeFileSync(join(dir, 'd', 'x.txt'), 'x\n')
    await runGit(dir, ['add', 'd/x.txt'])
    await runGit(dir, ['commit', '-qm', 'dir'])
    writeFileSync(join(dir, 'd', 'y.txt'), 'y\n')
    // A tracked directory path: one path, many files. The pane is a single-file
    // diff, so the answer would draw the second file's headers as a change.
    const asDir = failed(await runQuery(d, DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'diff', path: 'd', base: 'rev', rev: 'HEAD' } }))
    expect(asDir.ok).toBe(false)
    expect(asDir.error.code).toBe('invalid-path')
    // Gone from the working tree but still a tree in the revision: the working
    // path cannot be stat'ed, so the revision is asked what its entry is.
    rmSync(join(dir, 'd'), { recursive: true, force: true })
    const goneInWorktree = failed(await runQuery(d, DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'diff', path: 'd', base: 'rev', rev: 'HEAD' } }))
    expect(goneInWorktree.ok).toBe(false)
    expect(goneInWorktree.error.code).toBe('invalid-path')
    // A file inside it still works.
    const asFile = succeeded(await runQuery(d, DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'diff', path: 'd/x.txt', base: 'rev', rev: 'HEAD' } }))
    expect(asFile.ok).toBe(true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('branches and tags carry their full ref name', async () => {
  const { rmSync } = await import('node:fs')
  const dir = await scratchRepo({ 'a.txt': 'a\n' })
  try {
    const d = depsAt(dir)
    const query = <K extends GitQuery['kind']> (q: GitQuery & { readonly kind: K }) => askQuery<K>(d, DEFAULT_CONFIG, q)
    // A branch and a tag that share a name: `refname:short` spells them
    // `heads/foo` / `tags/foo`, so a client that prefixes the short name again
    // builds a ref that does not exist.
    await runGit(dir, ['branch', 'feature'])
    await runGit(dir, ['tag', 'feature'])
    await runGit(dir, ['branch', 'same-name'])
    await runGit(dir, ['tag', 'same-name'])
    const branches = succeeded(await query({ kind: 'branches' }))
    expect(branches.ok).toBe(true)
    const colliding = branches.value.local.find(b => b.ref === 'refs/heads/same-name')!
    expect(colliding, 'the branch is listed').toBeTruthy()
    // `refname:short` disambiguates the colliding pair by prefixing it, which is
    // why a client cannot rebuild the ref from the name.
    expect(colliding.name, 'the short name carries the disambiguating prefix').toBe('heads/same-name')
    const tags = succeeded(await query({ kind: 'tags' }))
    expect(tags.ok).toBe(true)
    const collidingTag = tags.value.tags.find(tag => tag.ref === 'refs/tags/same-name')!
    expect(collidingTag, 'the tag is listed with its own full ref').toBeTruthy()
    expect(collidingTag.name).toBe('tags/same-name')
    expect(!branches.value.remote.some(b => b.name.endsWith('/HEAD') || b.name === 'HEAD'), 'a remote HEAD is not offered as a comparison target').toBeTruthy()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('diff base rev guards: unsafe rev, unknown base, unsafe path', async () => {
  const d = deps()
  const bad = failed(await runQuery(d, DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'diff', path: 'a.txt', base: 'rev', rev: '--output=/tmp/x' } }))
  expect(bad.ok).toBe(false)
  expect(bad.error.code).toBe('invalid-name')
  const meta = failed(await runQuery(d, DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'diff', path: 'a.txt', base: 'rev', rev: 'a..b' } }))
  expect(meta.ok).toBe(false)
  // An unknown base must be rejected, not silently answered as a work-tree
  // diff. Only the wire schema narrows `base`, so a client can still send a
  // name the type does not admit: this case hands the endpoint that body.
  const hostileBase: { kind: 'diff'; path: string; base: string } = { kind: 'diff', path: 'a.txt', base: 'nonsense' }
  const unknown = failed(await runQuery(d, DEFAULT_CONFIG, { sessionId: SID, query: hostileBase as GitQuery }))
  expect(unknown.ok).toBe(false)
  expect(unknown.error.code).toBe('invalid-name')
  const escape = failed(await runQuery(d, DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'diff', path: '../x', base: 'rev', rev: 'HEAD' } }))
  expect(escape.ok).toBe(false)
  expect(escape.error.code).toBe('invalid-path')
  // A ref this repository does not have exits 128 with *empty* stdout. Serving
  // that would read as "no differences" against a branch that no longer exists.
  const missing = failed(await runQuery(d, DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'diff', path: 'a.txt', base: 'rev', rev: 'refs/heads/does-not-exist' } }))
  expect(missing.ok).toBe(false)
  expect(missing.error.code).toBe('git-error')
  expect(missing.error.message, 'git says which revision it refused').toMatch(/does-not-exist/)
})

it('image-diff base rev compares the stored picture against the work tree', async () => {
  const { writeFileSync, rmSync } = await import('node:fs')
  const dir = await scratchRepo({ 'img.png': Buffer.from('PNG-v1-bytes') })
  try {
    const d = depsAt(dir)
    const query = <K extends GitQuery['kind']> (q: GitQuery & { readonly kind: K }) => askQuery<K>(d, DEFAULT_CONFIG, q)
    const b64 = (s: string) => Buffer.from(s).toString('base64')
    const url = (s: string) => `data:image/png;base64,${b64(s)}`
    writeFileSync(join(dir, 'img.png'), Buffer.from('PNG-v2-bytes'))
    const rev = succeeded(await query({ kind: 'image-diff', path: 'img.png', base: 'rev', rev: 'HEAD' }))
    expect(rev.ok).toBe(true)
    expect(rev.value.old).toBe(url('PNG-v1-bytes'))
    expect(rev.value.new).toBe(url('PNG-v2-bytes'))
    const bad = failed(await query({ kind: 'image-diff', path: 'img.png', base: 'rev', rev: '-x' }))
    expect(bad.ok).toBe(false)
    expect(bad.error.code).toBe('invalid-name')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('image-diff separates a revision without the picture from an unknown revision', async () => {
  const { writeFileSync, rmSync } = await import('node:fs')
  const dir = await scratchRepo({ 'a.txt': 'a\n' })
  try {
    const d = depsAt(dir)
    const query = <K extends GitQuery['kind']> (q: GitQuery & { readonly kind: K }) => askQuery<K>(d, DEFAULT_CONFIG, q)
    await runGit(dir, ['tag', 'base'])
    writeFileSync(join(dir, 'img.png'), Buffer.from('PNG-new-bytes'))
    await runGit(dir, ['add', 'img.png'])
    await runGit(dir, ['commit', '-qm', 'feat: add picture'])
    // The revision exists and simply predates the picture: one side only, and
    // that is a correct answer, not an error.
    const first = succeeded(await query({ kind: 'image-diff', path: 'img.png', base: 'rev', rev: 'refs/tags/base' }))
    expect(first.ok).toBe(true)
    expect(first.value.old, 'the revision has no such path').toBe(undefined)
    expect(first.value.new).toBe(`data:image/png;base64,${Buffer.from('PNG-new-bytes').toString('base64')}`)
    // A revision the repository does not know leaves the oid unresolved too;
    // without asking the rev itself it would render as this same one-sided
    // "added" answer.
    const missing = failed(await query({ kind: 'image-diff', path: 'img.png', base: 'rev', rev: 'refs/heads/does-not-exist' }))
    expect(missing.ok).toBe(false)
    expect(missing.error.code).toBe('git-error')
    expect(missing.error.message).toMatch(/does-not-exist/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('history exactPath selects only the commits that touch that file', async () => {
  const { writeFileSync, rmSync } = await import('node:fs')
  const dir = await scratchRepo({ 'a.txt': 'a\n' })
  try {
    const d = depsAt(dir)
    const query = <K extends GitQuery['kind']> (q: GitQuery & { readonly kind: K }) => askQuery<K>(d, DEFAULT_CONFIG, q)
    writeFileSync(join(dir, 'ab.txt'), 'sibling\n')
    await runGit(dir, ['add', 'ab.txt'])
    await runGit(dir, ['commit', '-qm', 'feat: add ab'])
    // `[` is a glob metacharacter that is a legal filename on Windows, where
    // `*` and `?` are not; `-A` stages it without a pathspec whose glob rules
    // `git add <pattern>` would apply to the literal name.
    writeFileSync(join(dir, 'star[1].txt'), 'glob\n')
    await runGit(dir, ['add', '-A'])
    await runGit(dir, ['commit', '-qm', 'feat: add star'])

    const mine = succeeded(await query({ kind: 'history', limit: 20, skip: 0, exactPath: 'a.txt' }))
    expect(mine.ok).toBe(true)
    expect(mine.value.commits.map(c => c.subject), 'exact match, not a substring').toEqual(['base'])
    // A filtered page carries the ancestry walk, so the graph is not half-empty
    // behind the filter.
    expect(Array.isArray(mine.value.topology), 'a filtered page carries its ancestry').toBeTruthy()

    // Literal pathspec: a name with glob metacharacters selects itself.
    const literal = succeeded(await query({ kind: 'history', limit: 20, skip: 0, exactPath: 'star[1].txt' }))
    expect(literal.value.commits.map(c => c.subject)).toEqual(['feat: add star'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('history exactPath guards: exclusive with other filters, safe path only', async () => {
  const d = deps()
  const query = <K extends GitQuery['kind']> (q: GitQuery & { readonly kind: K }) => askQuery<K>(d, DEFAULT_CONFIG, q)
  const both = failed(await query({ kind: 'history', limit: 5, skip: 0, exactPath: 'a.txt', search: 'add' }))
  expect(both.ok).toBe(false)
  expect(both.error.code).toBe('invalid-name')
  const withSearch = failed(await query({ kind: 'history', limit: 5, skip: 0, exactPath: 'a.txt', pathSearch: 'a' }))
  expect(withSearch.ok).toBe(false)
  const escape = failed(await query({ kind: 'history', limit: 5, skip: 0, exactPath: '../etc/passwd' }))
  expect(escape.ok).toBe(false)
  const empty = failed(await query({ kind: 'history', limit: 5, skip: 0, exactPath: '' }))
  expect(empty.ok).toBe(false)
})

it('the snapshot declares the menu capabilities', async () => {
  const res = succeeded(await snapshotForSession(deps(), DEFAULT_CONFIG, SID))
  expect(res.ok).toBe(true)
  expect(res.value.capabilities).toEqual({
    revDiff: true, pathHistory: true, commitCheckout: true, branchDelete: true, remoteBranchDelete: true, tagPush: true,
    branchCreate: true, branchMerge: true, cherryPick: true, syncMerge: true, flow: true, flowWorktree: true,
  })
})

// ── issue #118: create branch / merge / cherry-pick ─────────────────────────

it('branch-create writes a ref without switching (#118)', async () => {
  const dir = await freshRepo('gp-branch-create-')
  const { existsSync } = await import('node:fs')
  try {
    const d = depsAt(dir)
    const current = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir }).toString().trim()
    const head = () => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir }).toString().trim()
    const before = head()

    const created = succeeded(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'branch-create', name: 'feature/x', start: `refs/heads/${current}` } }))
    expect(created.ok, 'the branch is created at the start point').toBe(true)
    const branches = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'branches' }))
    expect(branches.value.local.some(b => b.name === 'feature/x'), 'the branch list carries it').toBeTruthy()
    expect(head(), 'creating moves nothing: HEAD stays where it was').toBe(before)
    expect(execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir }).toString().trim(), 'the current branch is unchanged').toBe(current)

    // A taken name is refused with its own code; nothing about the repo changed.
    const dup = failed(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'branch-create', name: 'feature/x', start: `refs/heads/${current}` } }))
    expect(dup.ok).toBe(false)
    expect(dup.error.code).toBe('branch-exists')

    // An unknown start point resolves nowhere.
    const unknown = failed(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'branch-create', name: 'y', start: 'nosuchref' } }))
    expect(unknown.ok).toBe(false)
    expect(unknown.error.code).toBe('not-found')
    expect(existsSync(join(dir, '.git', 'refs', 'heads', 'y')), 'nothing was created').toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('branch-merge fast-forwards, and a conflict aborts back to the pre-merge state (#118)', async () => {
  const dir = await freshRepo('gp-merge-')
  try {
    const d = depsAt(dir)
    const current = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir }).toString().trim()
    const head = () => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir }).toString().trim()
    const clean = () => execFileSync('git', ['status', '--porcelain'], { cwd: dir }).toString().trim() === ''
    const midMerge = () => {
      try { execFileSync('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: dir, stdio: 'pipe' }); return true } catch { return false }
    }
    const { writeFileSync } = await import('node:fs')

    // Fast-forward: the side branch is strictly ahead of the current one.
    await runGit(dir, ['checkout', '-qb', 'side'])
    writeFileSync(join(dir, 'side.txt'), 'side\n')
    await runGit(dir, ['add', 'side.txt'])
    await runGit(dir, ['commit', '-qm', 'feat: side'])
    const sideSha = head()
    await runGit(dir, ['checkout', '-q', current])
    const ff = succeeded(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'branch-merge', name: 'refs/heads/side' } }))
    expect(ff.ok, 'a clean merge lands').toBe(true)
    expect(head(), 'it fast-forwarded to the side tip').toBe(sideSha)
    expect(clean(), 'a fast-forward leaves no changes behind').toBeTruthy()

    // Conflict: both branches change the same line of the same file after the
    // side tip, so git cannot resolve it — the host must abort, not park the
    // shared worktree mid-merge.
    await runGit(dir, ['checkout', '-qb', 'other'])
    writeFileSync(join(dir, 'a.txt'), 'other-version\n')
    await runGit(dir, ['add', 'a.txt'])
    await runGit(dir, ['commit', '-qm', 'other: rewrite a'])
    await runGit(dir, ['checkout', '-q', current])
    writeFileSync(join(dir, 'a.txt'), 'current-version\n')
    await runGit(dir, ['add', 'a.txt'])
    await runGit(dir, ['commit', '-qm', 'current: rewrite a'])
    const beforeConflict = head()
    const conflicted = failed(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'branch-merge', name: 'refs/heads/other' } }))
    expect(conflicted.ok).toBe(false)
    expect(conflicted.error.code, 'the conflict is its own code, not a raw git error').toBe('merge-conflict')
    expect(head(), 'the abort restored HEAD').toBe(beforeConflict)
    expect(clean(), 'the work tree is back to the pre-merge state').toBeTruthy()
    expect(midMerge(), 'no MERGE_HEAD survives the abort').toBe(false)

    // An unknown target resolves nowhere (the full ref never guesses).
    const unknown = failed(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'branch-merge', name: 'refs/heads/nope' } }))
    expect(unknown.ok).toBe(false)
    expect(unknown.error.code).toBe('not-found')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('cherry-pick applies a commit; conflict, empty and merge-commit outcomes restore the state (#118)', async () => {
  const dir = await freshRepo('gp-pick-')
  try {
    const d = depsAt(dir)
    const current = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir }).toString().trim()
    const head = () => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir }).toString().trim()
    const clean = () => execFileSync('git', ['status', '--porcelain'], { cwd: dir }).toString().trim() === ''
    const inSequencer = () => {
      try { execFileSync('git', ['rev-parse', '-q', '--verify', 'CHERRY_PICK_HEAD'], { cwd: dir, stdio: 'pipe' }); return true } catch { return false }
    }
    const { writeFileSync, existsSync } = await import('node:fs')

    // A side branch edits the same line differently, then the current branch
    // edits it again: picking the side commit conflicts.
    await runGit(dir, ['checkout', '-qb', 'side'])
    writeFileSync(join(dir, 'a.txt'), 'side\n')
    await runGit(dir, ['add', 'a.txt'])
    await runGit(dir, ['commit', '-qm', 'side: rewrite a'])
    const sideSha = head()
    await runGit(dir, ['checkout', '-q', current])
    writeFileSync(join(dir, 'a.txt'), 'current\n')
    await runGit(dir, ['add', 'a.txt'])
    await runGit(dir, ['commit', '-qm', 'current: rewrite a'])
    const before = head()

    const conflicted = failed(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'cherry-pick', commit: sideSha } }))
    expect(conflicted.ok).toBe(false)
    expect(conflicted.error.code).toBe('pick-conflict')
    expect(head(), 'the abort restored HEAD').toBe(before)
    expect(clean(), 'the work tree is back to the pre-pick state').toBeTruthy()
    expect(inSequencer(), 'no CHERRY_PICK_HEAD survives the abort').toBe(false)

    // Picking HEAD's own commit would be an empty change: cancelled, sequencer
    // cleared, nothing committed.
    const empty = failed(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'cherry-pick', commit: before } }))
    expect(empty.ok).toBe(false)
    expect(empty.error.code).toBe('pick-empty')
    expect(head(), 'an empty pick commits nothing').toBe(before)
    expect(clean()).toBeTruthy()
    expect(inSequencer(), 'the empty pick leaves no sequencer state behind').toBe(false)

    // The happy path: a commit neither branch conflicts with lands as a new one.
    await runGit(dir, ['checkout', '-qb', 'pick-me'])
    writeFileSync(join(dir, 'picked.txt'), 'picked\n')
    await runGit(dir, ['add', 'picked.txt'])
    await runGit(dir, ['commit', '-qm', 'feat: picked content'])
    const pickSha = head()
    await runGit(dir, ['checkout', '-q', current])
    const picked = succeeded(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'cherry-pick', commit: pickSha } }))
    expect(picked.ok, 'a clean pick lands as a new commit on the current branch').toBe(true)
    expect(existsSync(join(dir, 'picked.txt')), 'its change is in the work tree').toBeTruthy()
    expect(head(), 'HEAD moved to the picked commit').not.toBe(before)
    expect(clean()).toBeTruthy()

    // Cherry-picking a merge commit needs a mainline parent the panel cannot
    // choose; the refusal is named for the pick, not for revert.
    await runGit(dir, ['checkout', '-qb', 'm-side'])
    writeFileSync(join(dir, 'side-only.txt'), 'x\n')
    await runGit(dir, ['add', 'side-only.txt'])
    await runGit(dir, ['commit', '-qm', 'side: separate file'])
    await runGit(dir, ['checkout', '-q', current])
    writeFileSync(join(dir, 'main-only.txt'), 'x\n')
    await runGit(dir, ['add', 'main-only.txt'])
    await runGit(dir, ['commit', '-qm', 'current: separate file'])
    await runGit(dir, ['merge', '--no-ff', 'm-side', '-m', 'merge m-side'])
    const mergeSha = head()
    const mergePick = failed(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'cherry-pick', commit: mergeSha } }))
    expect(mergePick.ok).toBe(false)
    expect(mergePick.error.code).toBe('pick-merge')
    expect(clean(), 'the refusal never touched the work tree').toBeTruthy()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('file-version reads the requested base, normalizes worktree EOL, and reports absence', async () => {
  const { writeFileSync, truncateSync } = await import('node:fs')
  const dir = await repoWith({ 'a.txt': 'committed\n', 'crlf.txt': 'x\r\ny\r\n' })
  try {
    writeFileSync(join(dir, 'a.txt'), 'staged\n')
    await runGit(dir, ['add', 'a.txt'])
    writeFileSync(join(dir, 'a.txt'), 'worktree\n')
    const d = depsAt(dir)
    const read = <K extends GitQuery['kind']> (query: GitQuery & { readonly kind: K }) => askQuery<K>(d, DEFAULT_CONFIG, query)

    const commit = succeeded(await read({ kind: 'file-version', path: 'a.txt', base: 'commit', commit: 'HEAD' }))
    expect(commit.ok).toBe(true)
    expect(commit.value.variant).toBe('text')
    expect(commit.value.content, 'commit base reads the committed blob').toBe('committed\n')

    const staged = succeeded(await read({ kind: 'file-version', path: 'a.txt', base: 'staged' }))
    expect(staged.value.variant).toBe('text')
    expect(staged.value.content, 'staged base reads the index, not the work tree').toBe('staged\n')

    const worktree = succeeded(await read({ kind: 'file-version', path: 'a.txt', base: 'worktree' }))
    expect(worktree.value.variant).toBe('text')
    expect(worktree.value.content, 'worktree base reads the file on disk').toBe('worktree\n')

    const crlf = succeeded(await read({ kind: 'file-version', path: 'crlf.txt', base: 'worktree' }))
    expect(crlf.value.variant).toBe('text')
    expect(crlf.value.content, 'worktree bodies are normalized like the diff new side').toBe('x\ny\n')

    const absent = succeeded(await read({ kind: 'file-version', path: 'nope.txt', base: 'commit', commit: 'HEAD' }))
    expect(absent.value.variant).toBe('absent')
    const absentStaged = succeeded(await read({ kind: 'file-version', path: 'nope.txt', base: 'staged' }))
    expect(absentStaged.value.variant).toBe('absent')

    // A sparse file crosses the envelope without writing the bytes.
    writeFileSync(join(dir, 'huge.txt'), '')
    truncateSync(join(dir, 'huge.txt'), FILE_COPY_MAX_BYTES)
    const huge = succeeded(await read({ kind: 'file-version', path: 'huge.txt', base: 'worktree' }))
    expect(huge.value.variant).toBe('tooLarge')
    expect(huge.value.size, 'the size names the limit the view hit').toBe(FILE_COPY_MAX_BYTES)

    // The git-backed side is sized before reading, so an over-envelope blob is
    // never collected. A sparse file keeps the fixture cheap (git compresses it).
    writeFileSync(join(dir, 'huge-commit.txt'), '')
    truncateSync(join(dir, 'huge-commit.txt'), FILE_COPY_MAX_BYTES)
    await runGit(dir, ['add', 'huge-commit.txt'])
    await runGit(dir, ['commit', '-qm', 'fixture: huge blob'])
    const hugeCommit = succeeded(await read({ kind: 'file-version', path: 'huge-commit.txt', base: 'commit', commit: 'HEAD' }))
    expect(hugeCommit.value.variant).toBe('tooLarge')
    expect(hugeCommit.value.size, 'the blob size is read without materializing the body').toBe(FILE_COPY_MAX_BYTES)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('file-version refuses binary bodies and submodule gitlinks instead of stringifying them', async () => {
  const { writeFileSync } = await import('node:fs')
  const dir = await repoWith({ 'bin.dat': Buffer.from([0x61, 0x00, 0x62]) })
  try {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir }).toString().trim()
    await runGit(dir, ['update-index', '--add', '--cacheinfo', `160000,${head},sub`])
    await runGit(dir, ['commit', '-qm', 'fixture: gitlink'])
    const d = depsAt(dir)

    const bin = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'file-version', path: 'bin.dat', base: 'commit', commit: 'HEAD' }))
    expect(bin.value.variant, 'a NUL byte is not text').toBe('binary')

    const sub = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'file-version', path: 'sub', base: 'commit', commit: 'HEAD' }))
    expect(sub.value.variant, 'a gitlink is not a file body').toBe('binary')

    // A worktree NUL is caught by the same rule.
    writeFileSync(join(dir, 'bin.dat'), Buffer.from([0x61, 0x00, 0x62]))
    const binWorktree = succeeded(await askQuery(d, DEFAULT_CONFIG, { kind: 'file-version', path: 'bin.dat', base: 'worktree' }))
    expect(binWorktree.value.variant).toBe('binary')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('file-version refuses unsafe paths and real git errors instead of reporting an absent side', async () => {
  const { writeFileSync } = await import('node:fs')
  const dir = await repoWith({ 'a.txt': 'committed\n' })
  try {
    const d = depsAt(dir)
    const read = <K extends GitQuery['kind']> (query: GitQuery & { readonly kind: K }) => askQuery<K>(d, DEFAULT_CONFIG, query)

    for (const path of ['../escape.txt', '/etc/hosts', '.git/config', 'src/.git/HEAD']) {
      const res = failed(await read({ kind: 'file-version', path, base: 'worktree' }))
      expect(res.ok, `${path} is refused`).toBe(false)
      expect(res.error.code, `${path} reports invalid-path`).toBe('invalid-path')
    }

    // A rev git cannot resolve is a failure, not "this version has no such
    // file": the absent classifier must stay narrow enough to tell them apart.
    const badRev = failed(await read({ kind: 'file-version', path: 'a.txt', base: 'commit', commit: 'nope-rev' }))
    expect(badRev.ok, 'an unresolvable rev is an error').toBe(false)
    expect(badRev.error.code).toBe('git-error')

    // Present on disk, absent from the index: the staged side has no such path.
    writeFileSync(join(dir, 'loose.txt'), 'loose\n')
    const loose = succeeded(await read({ kind: 'file-version', path: 'loose.txt', base: 'staged' }))
    expect(loose.ok).toBe(true)
    expect(loose.value.variant, 'a never-staged path has no index side').toBe('absent')

    // One byte inside the envelope still reads (the worktree read asks for
    // FILE_COPY_MAX_BYTES - 1, because its bound is inclusive).
    const edge = 'a'.repeat(FILE_COPY_MAX_BYTES - 1)
    writeFileSync(join(dir, 'edge.txt'), edge)
    const edgeRead = succeeded(await read({ kind: 'file-version', path: 'edge.txt', base: 'worktree' }))
    expect(edgeRead.value.variant).toBe('text')
    expect(edgeRead.value.size).toBe(FILE_COPY_MAX_BYTES - 1)
    expect(edgeRead.value.content!.length).toBe(FILE_COPY_MAX_BYTES - 1)

    // A NUL past the head sniff window stays text, the way the diff and the
    // file browser classify the same bytes.
    writeFileSync(join(dir, 'late-nul.txt'), 'a'.repeat(9000) + '\u0000' + 'tail')
    const late = succeeded(await read({ kind: 'file-version', path: 'late-nul.txt', base: 'worktree' }))
    expect(late.value.variant, 'the sniff window is the head, not the whole body').toBe('text')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── ADR-0036: merge-based sync for a diverged branch ────────────────────────

/** A bare origin plus two working clones, with the branch name resolved from
 * the first checkout so a host whose default is master still works. */
async function divergedPair (root: string, shared: string | null = null): Promise<{
  origin: string
  work: string
  other: string
  branch: string
}> {
  const origin = join(root, 'origin.git')
  const work = join(root, 'work')
  const other = join(root, 'other')
  const { writeFileSync } = await import('node:fs')
  await runGit(root, ['init', '-q', '--bare', 'origin.git'])
  await runGit(root, ['clone', '-q', origin, 'work'])
  await runGit(work, ['config', 'user.email', 't@t.co'])
  await runGit(work, ['config', 'user.name', 'Tester'])
  const branch = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: work }).toString().trim()
  writeFileSync(join(work, shared ?? 'base.txt'), 'base\n')
  await runGit(work, ['add', '.'])
  await runGit(work, ['commit', '-qm', 'base'])
  await runGit(work, ['push', '-q', '-u', 'origin', branch])
  await runGit(root, ['clone', '-q', origin, 'other'])
  await runGit(other, ['config', 'user.email', 't@t.co'])
  await runGit(other, ['config', 'user.name', 'Tester'])
  return { origin, work, other, branch }
}

it('pull-merge merges the upstream, and the following push fast-forwards the remote (ADR-0036)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gp-sync-'))
  try {
    const { origin, work, other, branch } = await divergedPair(root)
    const { writeFileSync } = await import('node:fs')
    // Two commits on the remote side.
    writeFileSync(join(other, 'remote1.txt'), 'r1\n')
    await runGit(other, ['add', 'remote1.txt'])
    await runGit(other, ['commit', '-qm', 'remote: one'])
    writeFileSync(join(other, 'remote2.txt'), 'r2\n')
    await runGit(other, ['add', 'remote2.txt'])
    await runGit(other, ['commit', '-qm', 'remote: two'])
    await runGit(other, ['push', '-q', 'origin', branch])
    // Two commits on the local side, on top of the same base.
    writeFileSync(join(work, 'local1.txt'), 'l1\n')
    await runGit(work, ['add', 'local1.txt'])
    await runGit(work, ['commit', '-qm', 'local: one'])
    writeFileSync(join(work, 'local2.txt'), 'l2\n')
    await runGit(work, ['add', 'local2.txt'])
    await runGit(work, ['commit', '-qm', 'local: two'])

    const d = depsAt(work)
    const merged = succeeded(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'pull-merge' } }))
    expect(merged.ok, JSON.stringify(merged)).toBe(true)
    assertSnapshot(merged)
    expect(merged.snapshot.behind, 'the upstream tip is now an ancestor').toBe(0)
    expect(merged.snapshot.ahead, 'two local commits plus the merge commit').toBe(3)
    const parents = execFileSync('git', ['rev-list', '--parents', '-n', '1', 'HEAD'], { cwd: work })
      .toString().trim().split(/\s+/)
    expect(parents.length, 'the merge commit has two parents').toBe(3)
    expect(execFileSync('git', ['cat-file', '-e', 'HEAD^2'], { cwd: work, stdio: 'pipe' }) && true, 'the second parent is the upstream tip').toBeTruthy()

    const pushed = succeeded(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'push' } }))
    expect(pushed.ok, JSON.stringify(pushed)).toBe(true)
    assertSnapshot(pushed)
    expect(pushed.snapshot.ahead).toBe(0)
    expect(pushed.snapshot.behind).toBe(0)
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: work }).toString().trim(), 'the remote fast-forwarded to the merge commit; nothing was forced').toBe(execFileSync('git', ['rev-parse', `refs/heads/${branch}`], { cwd: origin }).toString().trim())
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('pull-merge aborts a conflict back to the pre-merge state (ADR-0036)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gp-sync-conflict-'))
  try {
    const { work, other, branch } = await divergedPair(root, 'shared.txt')
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(other, 'shared.txt'), 'remote\n')
    await runGit(other, ['add', 'shared.txt'])
    await runGit(other, ['commit', '-qm', 'remote: rewrite shared'])
    await runGit(other, ['push', '-q', 'origin', branch])
    writeFileSync(join(work, 'shared.txt'), 'local\n')
    await runGit(work, ['add', 'shared.txt'])
    await runGit(work, ['commit', '-qm', 'local: rewrite shared'])
    const before = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: work }).toString().trim()

    const d = depsAt(work)
    const conflicted = failed(await runAction(d, DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'pull-merge' } }))
    expect(conflicted.ok).toBe(false)
    expect(conflicted.error.code).toBe('merge-conflict')
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: work }).toString().trim(), 'HEAD restored').toBe(before)
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: work }).toString().trim(), 'work tree restored').toBe('')
    let midMerge = true
    try { execFileSync('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: work, stdio: 'pipe' }) } catch { midMerge = false }
    expect(midMerge, 'no MERGE_HEAD survives the abort').toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('pull-merge refuses without an upstream, and refuses a foreign in-progress operation (ADR-0036)', async () => {
  // The shared `repo` has no tracking branch: a clear no-upstream, not a merge.
  const none = failed(await runAction(deps(), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'pull-merge' } }))
  expect(none.ok).toBe(false)
  expect(none.error.code).toBe('no-upstream')

  // A rebase directory from another actor must be refused before any merge
  // starts; the operation-in-progress copy is what the status bar shows.
  const dir = mkdtempSync(join(tmpdir(), 'gp-sync-busy-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    await runGit(dir, ['commit', '--allow-empty', '-qm', 'init'])
    const { mkdirSync } = await import('node:fs')
    mkdirSync(join(dir, '.git', 'rebase-merge'))
    const busy = failed(await runAction(depsAt(dir), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'pull-merge' } }))
    expect(busy.ok).toBe(false)
    expect(busy.error.code).toBe('operation-in-progress')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('pull-merge refuses a dirty worktree without stashing it (ADR-0036)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gp-sync-dirty-'))
  try {
    const { work, other, branch } = await divergedPair(root)
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(other, 'base.txt'), 'remote version\n')
    await runGit(other, ['add', 'base.txt'])
    await runGit(other, ['commit', '-qm', 'remote: rewrite base'])
    await runGit(other, ['push', '-q', 'origin', branch])
    writeFileSync(join(work, 'base.txt'), 'local dirty version\n')
    const before = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: work }).toString().trim()

    const res = failed(await runAction(depsAt(work), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'pull-merge' } }))
    expect(res.ok).toBe(false)
    expect(res.error.code, '--no-autostash leaves the refusal to git').toBe('local-changes-block')
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: work }).toString().trim(), 'HEAD untouched').toBe(before)
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: work }).toString(), 'the dirty file stays dirty').toMatch(/base\.txt/)
    expect(execFileSync('git', ['stash', 'list'], { cwd: work }).toString().trim(), 'nothing was stashed').toBe('')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('pull-merge merges a local upstream without fetching (ADR-0036)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-sync-local-upstream-'))
  try {
    const { writeFileSync } = await import('node:fs')
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    writeFileSync(join(dir, 'base.txt'), 'base\n')
    await runGit(dir, ['add', 'base.txt'])
    await runGit(dir, ['commit', '-qm', 'base'])
    const branch = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: dir }).toString().trim()
    await runGit(dir, ['checkout', '-qb', 'local-base'])
    writeFileSync(join(dir, 'upstream.txt'), 'upstream\n')
    await runGit(dir, ['add', 'upstream.txt'])
    await runGit(dir, ['commit', '-qm', 'local-base: ahead'])
    await runGit(dir, ['checkout', '-q', branch])
    writeFileSync(join(dir, 'main.txt'), 'main\n')
    await runGit(dir, ['add', 'main.txt'])
    await runGit(dir, ['commit', '-qm', 'main: ahead'])
    await runGit(dir, ['branch', '--set-upstream-to=local-base', branch])

    const res = succeeded(await runAction(depsAt(dir), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'pull-merge' } }))
    expect(res.ok, JSON.stringify(res)).toBe(true)
    assertSnapshot(res)
    expect(res.snapshot.behind).toBe(0)
    const parents = execFileSync('git', ['rev-list', '--parents', '-n', '1', 'HEAD'], { cwd: dir })
      .toString().trim().split(/\s+/)
    expect(parents.length, 'the local upstream was merged, not fetched').toBe(3)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('pull-merge refuses a foreign MERGE_HEAD before touching anything (ADR-0036)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-sync-foreign-'))
  try {
    const { writeFileSync } = await import('node:fs')
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    await runGit(dir, ['commit', '--allow-empty', '-qm', 'init'])
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir }).toString().trim()
    writeFileSync(join(dir, '.git', 'MERGE_HEAD'), `${head}\n`)

    const res = failed(await runAction(depsAt(dir), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'pull-merge' } }))
    expect(res.ok).toBe(false)
    expect(res.error.code).toBe('operation-in-progress')
    expect(execFileSync('git', ['rev-parse', '--verify', 'MERGE_HEAD'], { cwd: dir }).toString().trim(), 'the foreign state is left exactly as it was').toBe(head)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('pull-merge overrides merge.ff=only for an explicit diverged sync (ADR-0036)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gp-sync-ff-only-'))
  try {
    const { work, other, branch } = await divergedPair(root)
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(other, 'remote.txt'), 'r\n')
    await runGit(other, ['add', 'remote.txt'])
    await runGit(other, ['commit', '-qm', 'remote: ahead'])
    await runGit(other, ['push', '-q', 'origin', branch])
    writeFileSync(join(work, 'local.txt'), 'l\n')
    await runGit(work, ['add', 'local.txt'])
    await runGit(work, ['commit', '-qm', 'local: ahead'])
    await runGit(work, ['config', 'merge.ff', 'only'])

    const res = succeeded(await runAction(depsAt(work), DEFAULT_CONFIG, { sessionId: SID, action: { kind: 'pull-merge' } }))
    expect(res.ok, JSON.stringify(res)).toBe(true)
    assertSnapshot(res)
    expect(res.snapshot.behind).toBe(0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
