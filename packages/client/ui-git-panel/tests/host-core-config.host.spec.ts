/**
 * Config readers, small pure helpers, and the cwd/mtime/command seams of
 * `src/host/core.ts`.
 *
 * These are the pieces a snapshot never exercises: `normalizeConfig` degrades a
 * hand-edited profile, the readers fall back rather than mounting nowhere, and
 * `runCommand` has to keep a spawn-level failure apart from a git answer.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import './tmp-ceiling.ts'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_CONFIG,
  mapWorkspaceFailure,
  maxChangeMtime,
  normalizeConfig,
  parsePushRemoteNames,
  readBool,
  readChangesView,
  readCodeWorkspace,
  readDiffView,
  readFontDelta,
  readGraphStyle,
  readMarkerStyle,
  readPlacement,
  readSuggestLanguage,
  readSuggestPrompt,
  resolveSessionCwd,
  runCommand,
} from '../src/host/core.ts'
import { MAX_BYTES_LIMITS, REPO_LIMITS, SUGGEST_LANGUAGE_DEFAULT, SUGGEST_LIMITS, SUGGEST_PROMPT_MAX_BYTES } from '../src/types.ts'
import type { Failed } from './result-helpers.ts'
import type { GitChange, GitFailure, GitSnapshotResult } from '../src/types.ts'
import { constantRunner, depsFor, result, stubRunner, type TestDeps } from './host-core-support.host.ts'

/** A schemastery volatile reference, as `resolveConfig` wraps a live field. */
function volatile<T> (value: T): { get(): T } {
  return { get: () => value }
}

describe('normalizeConfig', () => {
  it('returns the documented defaults for an empty profile', () => {
    expect(normalizeConfig(undefined)).toEqual(DEFAULT_CONFIG)
    expect(normalizeConfig({})).toEqual(DEFAULT_CONFIG)
  })

  it('keeps only positive finite integers, flooring the rest', () => {
    const config = normalizeConfig({ timeoutMs: 12.9, maxChanges: 7, refreshIntervalMs: 250 })
    expect(config.timeoutMs).toBe(12)
    expect(config.maxChanges).toBe(7)
    expect(config.refreshIntervalMs).toBe(250)
    // 0, a fraction below 1 and a non-finite value all fall back.
    expect(normalizeConfig({ timeoutMs: 0 }).timeoutMs).toBe(DEFAULT_CONFIG.timeoutMs)
    expect(normalizeConfig({ timeoutMs: 0.5 }).timeoutMs).toBe(DEFAULT_CONFIG.timeoutMs)
    expect(normalizeConfig({ timeoutMs: Number.POSITIVE_INFINITY }).timeoutMs).toBe(DEFAULT_CONFIG.timeoutMs)
    expect(normalizeConfig({ timeoutMs: 'fast' }).timeoutMs).toBe(DEFAULT_CONFIG.timeoutMs)
  })

  it('clamps a limited field into range and defaults anything non-numeric', () => {
    expect(normalizeConfig({ repoLimit: 5 }).repoLimit).toBe(REPO_LIMITS.min)
    expect(normalizeConfig({ repoLimit: 500 }).repoLimit).toBe(REPO_LIMITS.max)
    expect(normalizeConfig({ repoLimit: 42.8 }).repoLimit).toBe(42)
    expect(normalizeConfig({ repoLimit: null }).repoLimit).toBe(REPO_LIMITS.default)
    expect(normalizeConfig({ maxBytes: 1 }).maxBytes).toBe(MAX_BYTES_LIMITS.min)
    expect(normalizeConfig({ maxBytes: Number.MAX_SAFE_INTEGER }).maxBytes).toBe(MAX_BYTES_LIMITS.max)
    expect(normalizeConfig({ suggestMaxBytes: 1 }).suggestMaxBytes).toBe(SUGGEST_LIMITS.maxBytes.min)
    expect(normalizeConfig({ suggestMaxOutputTokens: 1 }).suggestMaxOutputTokens).toBe(SUGGEST_LIMITS.maxOutputTokens.min)
    expect(normalizeConfig({ suggestTimeoutMs: 1 }).suggestTimeoutMs).toBe(SUGGEST_LIMITS.timeoutMs.min)
  })

  it('clamps a volatile-limited field through its live getter', () => {
    const config = normalizeConfig({ repoLimit: volatile(500), suggestTimeoutMs: volatile(Number.NaN) })
    expect(config.repoLimit).toBe(REPO_LIMITS.max)
    expect(config.suggestTimeoutMs).toBe(SUGGEST_LIMITS.timeoutMs.default)
  })

  it('reads booleans through their volatile refs', () => {
    const config = normalizeConfig({
      detectCheckouts: false,
      followSessionCheckout: volatile(false),
      filesFollowRepo: volatile(true),
      collapseReposOnPick: 'yes',
      allowFileEdit: false,
      compactPackages: 0,
      flowEnabled: false,
      hideComposer: true,
      suggestEnabled: volatile(false),
    })
    expect(config.detectCheckouts).toBe(false)
    expect(config.followSessionCheckout).toBe(false)
    expect(config.filesFollowRepo).toBe(true)
    expect(config.collapseReposOnPick).toBe(DEFAULT_CONFIG.collapseReposOnPick)
    expect(config.allowFileEdit).toBe(false)
    expect(config.compactPackages).toBe(DEFAULT_CONFIG.compactPackages)
    expect(config.flowEnabled).toBe(false)
    expect(config.hideComposer).toBe(true)
    expect(config.suggestEnabled).toBe(false)
  })

  it('derives markerStyle from the legacy switch only when the field is unset', () => {
    expect(normalizeConfig({}).markerStyle).toBe('pill')
    expect(normalizeConfig({ showInputPill: false }).markerStyle).toBe('off')
    expect(normalizeConfig({ showInputPill: volatile(false) }).markerStyle).toBe('off')
    // An explicit style wins over the legacy flag, and an unknown one falls back.
    expect(normalizeConfig({ markerStyle: 'plain', showInputPill: false }).markerStyle).toBe('plain')
    expect(normalizeConfig({ markerStyle: volatile('color') }).markerStyle).toBe('color')
    expect(normalizeConfig({ markerStyle: 'sparkle' }).markerStyle).toBe('pill')
  })

  it('unwraps the volatile refs of the remaining enum fields', () => {
    const config = normalizeConfig({
      placement: volatile('sidebar'),
      defaultDiffView: volatile('split'),
      changesView: volatile('tree'),
      graphStyle: volatile('compact'),
      fontDelta: volatile(-1),
      suggestLanguage: volatile('zh'),
    })
    expect(config.placement).toBe('sidebar')
    expect(config.defaultDiffView).toBe('split')
    expect(config.changesView).toBe('tree')
    expect(config.graphStyle).toBe('compact')
    expect(config.fontDelta).toBe(-1)
    expect(config.suggestLanguage).toBe('zh')
    const fallbacks = normalizeConfig({
      placement: 'top',
      defaultDiffView: 'sideways',
      changesView: 'grid',
      graphStyle: 'dots',
      fontDelta: 2,
      suggestLanguage: 'fr',
    })
    expect(fallbacks.placement).toBe(DEFAULT_CONFIG.placement)
    expect(fallbacks.defaultDiffView).toBe(DEFAULT_CONFIG.defaultDiffView)
    expect(fallbacks.changesView).toBe(DEFAULT_CONFIG.changesView)
    expect(fallbacks.graphStyle).toBe(DEFAULT_CONFIG.graphStyle)
    expect(fallbacks.fontDelta).toBe(0)
    expect(fallbacks.suggestLanguage).toBe(SUGGEST_LANGUAGE_DEFAULT)
  })

  it('accepts a provider route only when both halves are supplied', () => {
    expect(normalizeConfig({ suggestProvider: 'p', suggestModel: 'm' })).toMatchObject({ suggestProvider: 'p', suggestModel: 'm' })
    expect(normalizeConfig({ suggestProvider: 'p', suggestModel: '' }).suggestProvider).toBeUndefined()
    expect(normalizeConfig({ suggestProvider: '', suggestModel: 'm' }).suggestModel).toBeUndefined()
    expect(normalizeConfig({ suggestProvider: volatile('p') }).suggestProvider).toBeUndefined()
    expect(normalizeConfig({ suggestProvider: volatile('p'), suggestModel: volatile('m'), suggestReasoningEffort: volatile('high') }))
      .toMatchObject({ suggestProvider: 'p', suggestModel: 'm', suggestReasoningEffort: 'high' })
    const noEffort = normalizeConfig({ suggestProvider: 'p', suggestModel: 'm', suggestReasoningEffort: '' })
    expect(noEffort.suggestReasoningEffort).toBeUndefined()
  })

  it('keeps a custom suggest prompt, and flags only an unusable one', () => {
    expect(normalizeConfig({ suggestPrompt: '  rules  ' })).toMatchObject({ suggestPrompt: '  rules  ' })
    expect(normalizeConfig({ suggestPrompt: '   ' })).toMatchObject({ suggestPrompt: '' })
    expect(normalizeConfig({ suggestPrompt: undefined })).toMatchObject({ suggestPrompt: '' })
    expect(normalizeConfig({ suggestPrompt: 'x'.repeat(SUGGEST_PROMPT_MAX_BYTES + 1) }))
      .toMatchObject({ suggestPrompt: '', suggestPromptInvalid: true })
  })
})

describe('config readers', () => {
  it('readPlacement accepts every mount and falls back otherwise', () => {
    expect(readPlacement('all', 'tab')).toBe('all')
    expect(readPlacement('tab', 'all')).toBe('tab')
    expect(readPlacement('sidebar', 'all')).toBe('sidebar')
    expect(readPlacement('elsewhere', 'tab')).toBe('tab')
    expect(readPlacement(undefined, 'sidebar')).toBe('sidebar')
  })

  it('readMarkerStyle accepts every documented appearance', () => {
    for (const style of ['off', 'pill', 'color', 'plain'] as const) {
      expect(readMarkerStyle(style, 'pill')).toBe(style)
      expect(readMarkerStyle(volatile(style), 'off')).toBe(style)
    }
    expect(readMarkerStyle('shine', 'off')).toBe('off')
  })

  it('readDiffView and readChangesView and readGraphStyle accept their pairs', () => {
    expect(readDiffView('unified', 'split')).toBe('unified')
    expect(readDiffView('split', 'unified')).toBe('split')
    expect(readDiffView('inline', 'unified')).toBe('unified')
    expect(readChangesView('flat', 'tree')).toBe('flat')
    expect(readChangesView('tree', 'flat')).toBe('tree')
    expect(readChangesView('list', 'flat')).toBe('flat')
    expect(readGraphStyle('parallel', 'compact')).toBe('parallel')
    expect(readGraphStyle(volatile('compact'), 'parallel')).toBe('compact')
    expect(readGraphStyle('curvy', 'parallel')).toBe('parallel')
  })

  it('readFontDelta keeps only the three steps', () => {
    expect(readFontDelta(-1)).toBe(-1)
    expect(readFontDelta(1)).toBe(1)
    expect(readFontDelta(0)).toBe(0)
    expect(readFontDelta(volatile(1))).toBe(1)
    expect(readFontDelta('big')).toBe(0)
  })

  it('readSuggestLanguage accepts the shared list and refuses the rest', () => {
    expect(readSuggestLanguage('auto', 'zh')).toBe('auto')
    expect(readSuggestLanguage('zh', 'auto')).toBe('zh')
    expect(readSuggestLanguage(volatile('en'), 'auto')).toBe('en')
    expect(readSuggestLanguage('ja', 'auto')).toBe('auto')
    expect(readSuggestLanguage(7, 'zh')).toBe('zh')
  })

  it('readSuggestPrompt reports why a value is unusable', () => {
    expect(readSuggestPrompt(undefined)).toEqual({ suggestPrompt: '' })
    expect(readSuggestPrompt('')).toEqual({ suggestPrompt: '' })
    expect(readSuggestPrompt('rule')).toEqual({ suggestPrompt: 'rule' })
    expect(readSuggestPrompt(volatile('rule'))).toEqual({ suggestPrompt: 'rule' })
    expect(readSuggestPrompt(42)).toEqual({ suggestPrompt: '', suggestPromptInvalid: true })
    const exploding = { get: (): string => { throw new Error('volatile getter failed') } }
    expect(readSuggestPrompt(exploding)).toEqual({ suggestPrompt: '', suggestPromptInvalid: true })
  })

  it('readBool unwraps a volatile ref', () => {
    expect(readBool(true, false)).toBe(true)
    expect(readBool(false, true)).toBe(false)
    expect(readBool(volatile(true), false)).toBe(true)
    expect(readBool('true', true)).toBe(true)
  })

  it('readCodeWorkspace trims a preserved name and maps a blank one to off', () => {
    expect(readCodeWorkspace('  hub.code-workspace  ', 'off')).toBe('hub.code-workspace')
    expect(readCodeWorkspace('   ', 'auto')).toBe('off')
    expect(readCodeWorkspace(volatile(' lab.code-workspace '), 'off')).toBe('lab.code-workspace')
    expect(readCodeWorkspace(undefined, 'auto')).toBe('auto')
    expect(readCodeWorkspace(12, 'auto')).toBe('auto')
  })
})

describe('parsePushRemoteNames', () => {
  it('keeps one name per remote, dropping unsafe and non-push lines', () => {
    const stdout = [
      'origin\thttps://example.test/a.git (fetch)',
      'origin\thttps://example.test/a.git (push)',
      'origin\thttps://example.test/mirror.git (push)',
      'bad name\thttps://example.test/b.git (push)',
      '-leading\thttps://example.test/c.git (push)',
      'icode\thttps://example.test/d.git (push)\r',
      'noise without a tab',
    ].join('\n')
    expect(parsePushRemoteNames(stdout)).toEqual(['origin', 'icode'])
  })

  it('answers no names for empty output', () => {
    expect(parsePushRemoteNames('')).toEqual([])
  })
})

describe('mapWorkspaceFailure', () => {
  it('carries a git-unavailable detail through as the message', () => {
    const failure: Failed<GitSnapshotResult> = { ok: false, error: { code: 'git-unavailable', detail: 'spawn git ENOENT' } }
    expect(mapWorkspaceFailure(failure))
      .toEqual({ code: 'git-unavailable', message: 'spawn git ENOENT' })
  })

  it('drops the fields a code without a detail does not carry', () => {
    // The wire may carry a field this code does not declare: `unverified`
    // belongs to `invalid-repo`, and the mapping must drop it here.
    const failure = { ok: false, error: { code: 'not-a-git-repo', cwd: '/tmp/x', unverified: true } } as const
    expect(mapWorkspaceFailure(failure)).toEqual({ code: 'not-a-git-repo' })
    const invalid: Failed<GitSnapshotResult> = { ok: false, error: { code: 'invalid-repo' } }
    expect(mapWorkspaceFailure(invalid)).toEqual({ code: 'invalid-repo' })
  })

  it('names every code the union carries', () => {
    const codes: GitFailure[] = [
      { code: 'cwd-unavailable', sessionId: 's' },
      { code: 'timeout' },
      { code: 'cancelled' },
    ]
    for (const error of codes) {
      expect(mapWorkspaceFailure({ ok: false, error }).code).toBe(error.code)
    }
  })
})

describe('resolveSessionCwd', () => {
  it('prefers the live header over the persisted one', async () => {
    const deps = depsFor(constantRunner(result(0)), {
      liveCwd: () => '/live',
      persistedMeta: async () => ({ cwd: '/persisted' }),
    })
    const resolved = await resolveSessionCwd(deps, 's')
    expect(resolved).toEqual({ ok: true, cwd: '/live' })
  })

  it('falls back to the persisted cwd when the live one is absent or empty', async () => {
    for (const live of [undefined, '']) {
      const deps = depsFor(constantRunner(result(0)), {
        liveCwd: () => live,
        persistedMeta: async () => ({ cwd: '/persisted' }),
      })
      expect(await resolveSessionCwd(deps, 's')).toEqual({ ok: true, cwd: '/persisted' })
    }
  })

  it('reports cwd-unavailable when neither lookup names a directory', async () => {
    for (const meta of [undefined, {}, { cwd: '' }] as const) {
      const deps = depsFor(constantRunner(result(0)), {
        liveCwd: () => undefined,
        persistedMeta: async () => meta,
      })
      expect(await resolveSessionCwd(deps, 'gone'))
        .toEqual({ ok: false, failure: { ok: false, error: { code: 'cwd-unavailable', sessionId: 'gone' } } })
    }
  })
})

describe('runCommand', () => {
  const argv = ['git', 'status'] as const

  it('answers the runner result when the spawn succeeded', async () => {
    const runner = constantRunner(result(0, 'clean'))
    const answer = await runCommand(runner, argv, '/repo', 'status')
    expect('run' in answer && answer.run.stdout).toBe('clean')
    expect(runner.calls[0]?.options.cwd).toBe('/repo')
  })

  it('reports a spawn-level failure instead of throwing', async () => {
    const runner = constantRunner('reject')
    const answer = await runCommand(runner, argv, '/repo', 'status')
    expect('failure' in answer && answer.failure instanceof Error).toBe(true)
  })

  it('forwards only the options a call actually supplies', async () => {
    const runner = stubRunner(() => result(0))
    await runCommand(runner, argv, '/repo', 'status')
    const bare = runner.calls[0]!.options
    expect(bare.signal).toBeUndefined()
    expect(bare.stdinData).toBeUndefined()
    expect(bare.env).toBeUndefined()
    expect(bare.collectMaxBytes).toBeUndefined()
    expect(bare.spill).toBeUndefined()
  })

  it('passes a string stdin as data and an object stdin as data plus env', async () => {
    const runner = stubRunner(() => result(0))
    await runCommand(runner, argv, '/repo', 'commit', undefined, 'payload')
    expect(runner.calls[0]?.options.stdinData).toBe('payload')
    expect(runner.calls[0]?.options.env).toBeUndefined()
    await runCommand(runner, argv, '/repo', 'commit', undefined, { data: 'body', env: { GIT_AUTHOR_NAME: 'me' } })
    expect(runner.calls[1]?.options.stdinData).toBe('body')
    expect(runner.calls[1]?.options.env).toEqual({ GIT_AUTHOR_NAME: 'me' })
    // An object with neither field supplies neither option.
    await runCommand(runner, argv, '/repo', 'commit', undefined, {})
    expect(runner.calls[2]?.options.stdinData).toBeUndefined()
    expect(runner.calls[2]?.options.env).toBeUndefined()
  })

  it('forwards the per-run collect ceiling and an explicit no-spill flag', async () => {
    const controller = new AbortController()
    const runner = stubRunner(() => result(0))
    await runCommand(runner, argv, '/repo', 'show', controller.signal, undefined, { collectMaxBytes: 4096, spill: false })
    expect(runner.calls[0]?.options.signal).toBe(controller.signal)
    expect(runner.calls[0]?.options.collectMaxBytes).toBe(4096)
    expect(runner.calls[0]?.options.spill).toBe(false)
  })

  it('does not forward an extra object that names nothing', async () => {
    const runner = stubRunner(() => result(0))
    await runCommand(runner, argv, '/repo', 'show', undefined, undefined, {})
    expect(runner.calls[0]?.options.collectMaxBytes).toBeUndefined()
    expect(runner.calls[0]?.options.spill).toBeUndefined()
  })
})

describe('maxChangeMtime', () => {
  let root: string
  beforeAll(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'gp-core-mtime-')))
    mkdirSync(join(root, 'dir'))
    writeFileSync(join(root, 'a.txt'), 'a')
    writeFileSync(join(root, 'b.txt'), 'b')
    writeFileSync(join(root, 'nan.txt'), 'n')
    utimesSync(join(root, 'a.txt'), 1_000, 1_000)
    utimesSync(join(root, 'b.txt'), 3_000, 3_000)
  })
  afterAll(() => {
    expect(realpathSync.native(root)).toBe(root)
    rmSync(root, { recursive: true, force: true })
  })

  const change = (path: string, extra: Partial<GitChange> = {}): GitChange => ({ path, status: 'modified', staged: false, isDirectory: false, ...extra })

  it('answers the newest mtime among the changed files', async () => {
    const deps: TestDeps = depsFor(constantRunner(result(0)))
    expect(await maxChangeMtime(deps, root, [change('a.txt'), change('b.txt')])).toBe(3_000_000)
    expect(await maxChangeMtime(deps, root, [change('a.txt')])).toBe(1_000_000)
  })

  it('skips directories, missing paths and a non-finite mtime', async () => {
    const deps: TestDeps = depsFor(constantRunner(result(0)))
    const changes = [change('dir', { isDirectory: true }), change('gone.txt'), change('a.txt')]
    expect(await maxChangeMtime(deps, root, changes)).toBe(1_000_000)
  })

  it('answers null when nothing could be measured and caps the fan-out', async () => {
    const deps: TestDeps = depsFor(constantRunner(result(0)))
    expect(await maxChangeMtime(deps, root, [])).toBeNull()
    expect(await maxChangeMtime(deps, root, [change('dir', { isDirectory: true })])).toBeNull()
    // The cap keeps only the leading slice; the newest file sits past it.
    expect(await maxChangeMtime(deps, root, [change('a.txt'), change('b.txt')], 1)).toBe(1_000_000)
  })

  it('ignores a stat that answers a non-finite mtime', async () => {
    const base = depsFor(constantRunner(result(0))).fs
    const deps = depsFor(constantRunner(result(0)), {
      fs: { ...base, stat: async () => ({ mtimeMs: Number.NaN, size: 0, mode: 0, isDirectory: () => false, isFile: () => true }) },
    })
    expect(await maxChangeMtime(deps, root, [change('a.txt')])).toBeNull()
  })
})
