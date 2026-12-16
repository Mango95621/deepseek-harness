/**
 * Suggest-endpoint tests: real git repositories in a temp dir drive the diff
 * collection; a stub LLM stream drives the model-call side. Covers framing
 * (files + diff + recent message), untracked fold-in, path filtering, unborn
 * repos, truncation, route resolution (agent default vs config override),
 * finish-reason error mapping against the real `{ type:'finish'; reason }`
 * chunk envelope, timeout, suggest-disabled, and missing-service degradation.
 */
import { afterAll, beforeAll, expect, it, vi } from 'vitest'

// Fixture repositories are built by real git subprocesses, so one case can take
// far longer than the 5 s default. The upstream runner set no limit at all.
vi.setConfig({ testTimeout: 60_000 })

import './tmp-ceiling.ts'
import { runGit } from './git-fixture.ts'
import { spawn as nodeSpawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { lstat, readFile, readdir, realpath, rm, stat } from 'node:fs/promises'
import { runQuery, runSuggest, snapshotForSession, createGitRunner, DEFAULT_CONFIG, normalizeConfig, resolveSuggestLanguage, parseStyleHistory, isCjkText, compactLongLines, LONG_LINE_MAX_CHARS } from '../src/host/index.ts'
import { SUGGEST_LIMITS, SUGGEST_LANGUAGES } from '../src/types.ts'
import { failed, succeeded } from './result-helpers.ts'
import { collectMode, spawnArgv, tailReader } from './subprocess-double.ts'
import type { StandInSpawnInput } from './subprocess-double.ts'
import type { ContentBlock, GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { GitQueryResponse, GitQueryResult, SuggestLanguage } from '../src/types.ts'
import type { SnapshotDeps } from '../src/host/core.ts'
import type { SubprocessLike } from '../src/host/git.ts'
import type { AgentDefaultModelFace, SessionModelSelection } from '../src/host/llm-face.ts'

let repo: string
let unborn: string
const SID = 'test-session'
const SUGGEST_LANGUAGE_SETTINGS: readonly SuggestLanguage[] = ['auto', 'zh', 'en']
const RENDERED_LANGUAGE_SETTINGS: readonly ('zh' | 'en')[] = ['zh', 'en']

/** A filesystem call the suggest endpoint never makes. */
const unusedFs = (): never => { throw new Error('unexpected filesystem call') }

/** child_process-backed subprocess service matching SubprocessLike. */
const subprocess = {
  spawn (spec: StandInSpawnInput) {
    const maxOut = collectMode(spec.stdio?.stdout, 'stdout').maxBytes
    const maxErr = collectMode(spec.stdio?.stderr, 'stderr').maxBytes
    const [program, args] = spawnArgv(spec.argv)
    const child = nodeSpawn(program, args, { cwd: spec.cwd })
    const stdin = spec.stdio?.stdin
    if (typeof stdin === 'object') child.stdin?.end(stdin.data)
    else child.stdin?.end()
    let out = ''
    let err = ''
    // The chunk a Node `data` listener receives is untyped on the wire.
    child.stdout?.on('data', (d) => { out += d })
    child.stderr?.on('data', (d) => { err += d })
    const done = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.on('error', reject)
      child.on('close', (code, signal) => resolve({ exitCode: code, signal }))
    })
    // In-memory collect semantics of the real service, no spill (equivalent to
    // its spill-unavailable degradation): over the per-stream cap the collector
    // drops from the *head*, so the read is the retained tail and lossy.
    const collect = (text: string, cap: number): { text: string; lossy: boolean } => {
      const bytes = Buffer.byteLength(text, 'utf8')
      if (bytes <= cap) return { text, lossy: false }
      return { text: Buffer.from(text, 'utf8').subarray(bytes - cap).toString('utf8'), lossy: true }
    }
    return {
      done,
      collected: {
        stdout: tailReader(() => collect(out, maxOut)),
        stderr: tailReader(() => collect(err, maxErr)),
      },
    }
  },
} satisfies SubprocessLike

function depsFor (dir: string, extra: Partial<SnapshotDeps> = {}): SnapshotDeps {
  return {
    run: createGitRunner(subprocess, DEFAULT_CONFIG.timeoutMs, DEFAULT_CONFIG.maxBytes),
    fs: {
      realpath, stat: (p: string) => stat(p), readFile: (p: string) => readFile(p), lstat: (p: string) => lstat(p),
      // These fixture repositories hold no symlinks, and the suggest endpoint
      // writes nothing: the members it never reaches refuse loudly.
      symlinkTarget: async () => null,
      writeExclusive: unusedFs, rename: unusedFs, unlink: unusedFs, writable: unusedFs,
      readdir: async (p: string) => (await readdir(p, { withFileTypes: true })).map(e => ({ name: e.name, isDirectory: e.isDirectory() })),
      remove: (p: string) => rm(p, { force: true }),
    },
    sessions: { liveCwd: () => dir, persistedMeta: async () => undefined },
    ...extra,
  }
}

/** The default-model face returning a fixed route. */
function defaultRoute (provider = 'p1', model = 'm1'): AgentDefaultModelFace {
  return { currentSelection: () => ({ provider, model }) }
}

/** getSessionModel returning a fixed session selection. */
function sessionRoute (provider: string, model: string, reasoningEffort?: string): () => SessionModelSelection | undefined {
  return () => ({ provider, model, ...(reasoningEffort !== undefined ? { reasoningEffort } : {}) })
}

/** The stub model face plus the calls it recorded. */
interface StubLlm {
  readonly calls: GenerateOptions[]
  stream (options: GenerateOptions): AsyncIterable<StreamChunk>
}

/**
 * A stub LLM face recording every call and replaying a chunk script. Chunks
 * use the real StreamChunk envelope: text-delta carries `text`, the terminal
 * finish chunk carries `reason` (never a top-level `kind`).
 */
function stubLlm (
  chunks: readonly StreamChunk[],
  { streamError, onSignalAbort }: { streamError?: unknown; onSignalAbort?: boolean } = {},
): StubLlm {
  const calls: GenerateOptions[] = []
  const face: StubLlm = {
    calls,
    async *stream (options: GenerateOptions) {
      calls.push(options)
      if (onSignalAbort !== undefined) {
        await new Promise<void>((resolve) => {
          const abort = (): void => resolve()
          if (options.signal?.aborted === true) abort()
          else options.signal?.addEventListener('abort', abort, { once: true })
        })
        if (streamError !== undefined) throw streamError
      }
      for (const chunk of chunks) yield chunk
    },
  }
  return face
}

/** The one call a case records. */
function firstCall (llm: StubLlm): GenerateOptions {
  const options = llm.calls[0]
  if (options === undefined) throw new Error('the stub model was never called')
  return options
}

/** The content blocks of one message on one recorded call. */
function messageContent (options: GenerateOptions, messageIndex: number): readonly ContentBlock[] {
  const message = options.messages.at(messageIndex)
  if (message === undefined) throw new Error(`the suggest request carries no message ${messageIndex}`)
  return message.content
}

/** The text of one content block; the suggest request sends text blocks only. */
function blockText (block: ContentBlock | undefined): string {
  if (block === undefined || !('text' in block)) throw new Error('the suggest request carries no text block')
  return block.text
}

/** The system prompt of one recorded call. */
function systemOf (options: GenerateOptions): string {
  const system = options.system
  if (system === undefined) throw new Error('the suggest request carries no system prompt')
  return system
}

/**
 * The payload of a successful query, or null when the transport failed or the
 * payload is another kind. The client helper `queryAs` narrows the same way,
 * but this spec drives host endpoints and may not import the client half.
 */
function queryAs<K extends GitQueryResult['kind']> (
  response: GitQueryResponse, kind: K,
): Extract<GitQueryResult, { kind: K }> | null {
  if (!response.ok || response.value.kind !== kind) return null
  return response.value as Extract<GitQueryResult, { kind: K }>
}

/** The preview a suggest-prompt query answered with. */
function previewOf (response: GitQueryResponse): Extract<GitQueryResult, { kind: 'suggest-prompt' }> {
  const preview = queryAs(response, 'suggest-prompt')
  if (preview === null) throw new Error('the query did not answer with a prompt preview')
  return preview
}

/** The JSON frame the suggest endpoint puts in the model request. */
interface SuggestFrame {
  readonly files: Array<{ readonly path: string; readonly status: string }>
  readonly filesOmitted?: number
  readonly diff: string
  readonly commitStyleSamples: readonly string[] | null
}

/** The frame of one recorded call, parsed. */
function frameOf (options: GenerateOptions): SuggestFrame {
  return JSON.parse(blockText(messageContent(options, 0)[0]))
}

const OK_CHUNKS: readonly StreamChunk[] = [
  { type: 'text-delta', index: 0, text: 'fix(parser): handle NUL records' },
  { type: 'text-delta', index: 0, text: '\n\nBody line' },
  { type: 'finish', reason: { kind: 'stop' } },
]

beforeAll(async () => {
  repo = mkdtempSync(join(tmpdir(), 'gp-suggest-'))
  await runGit(repo, ['init', '-q'])
  await runGit(repo, ['config', 'user.email', 't@t.co'])
  await runGit(repo, ['config', 'user.name', 'Tester'])
  await runGit(repo, ['commit', '--allow-empty', '-qm', 'init: first commit'])
  writeFileSync(join(repo, 'a.ts'), 'export const a = 1\n')
  await runGit(repo, ['add', 'a.ts'])
  await runGit(repo, ['commit', '-qm', 'feat: add a.ts'])
  // A long file makes diffs long enough to exercise truncation caps.
  writeFileSync(join(repo, 'b.ts'), Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\n') + '\n')
  await runGit(repo, ['add', 'b.ts'])
  await runGit(repo, ['commit', '-qm', 'feat: add b.ts'])
  writeFileSync(join(repo, 'b.ts'), 'line 0\nchanged line\n' + Array.from({ length: 198 }, (_, i) => `line ${i + 2}`).join('\n') + '\n')
  writeFileSync(join(repo, 'new.txt'), 'brand new\n')
  writeFileSync(join(repo, 'unselected.txt'), 'not in selection\n')

  unborn = mkdtempSync(join(tmpdir(), 'gp-suggest-unborn-'))
  await runGit(unborn, ['init', '-q'])
  writeFileSync(join(unborn, 'x.txt'), 'hello\n')
})

afterAll(() => {
  rmSync(repo, { recursive: true, force: true })
  rmSync(unborn, { recursive: true, force: true })
})

it('success: returns the assembled message and both delta texts', async () => {
  const llm = stubLlm(OK_CHUNKS)
  const deps = depsFor(repo, { getLlm: () => llm, getAgentDefaultModel: () => defaultRoute() })
  const res = await runSuggest(deps, DEFAULT_CONFIG, { sessionId: SID })
  expect(res.ok).toBe(true)
  if (res.ok) {
    expect(res.value.message).toBe('fix(parser): handle NUL records\n\nBody line')
    expect(res.value.provider).toBe('p1')
    expect(res.value.model).toBe('m1')
    expect(res.value.truncated).toBe(undefined)
  }
  expect(llm.calls.length).toBe(1)
})

it('frames files, diff, and commit style samples as JSON for the model', async () => {
  const llm = stubLlm(OK_CHUNKS)
  const deps = depsFor(repo, { getLlm: () => llm, getAgentDefaultModel: () => defaultRoute() })
  await runSuggest(deps, DEFAULT_CONFIG, { sessionId: SID })
  const options = firstCall(llm)
  expect(options.provider).toBe('p1')
  expect(options.model).toBe('m1')
  expect(options.maxTokens).toBe(DEFAULT_CONFIG.suggestMaxOutputTokens)
  expect(options.temperature).toBe(0.3)
  expect(systemOf(options)).toMatch(/commit messages/)
  // The one-shot message satisfies the durable Message contract (id + source).
  const message = options.messages[0]!
  expect(message.role).toBe('user')
  expect(message.source!.kind).toBe('user')
  expect(typeof message.id).toBe('string')
  const frame = frameOf(options)
  const changed = frame.files.map(f => `${f.status}:${f.path}`).sort()
  // b.ts modified in the worktree, new.txt + unselected.txt untracked; a.ts clean.
  expect(changed).toEqual(['modified:b.ts', 'untracked:new.txt', 'untracked:unselected.txt'])
  expect(frame.diff).toMatch(/changed line/)
  expect(frame.diff).toMatch(/diff --git a\/b.ts/)
  // Untracked new files are folded into the diff, not left as bare paths.
  expect(frame.diff).toMatch(/brand new/)
  expect(frame.diff).toMatch(/not in selection/)
  expect(frame.commitStyleSamples!.includes('feat: add b.ts')).toBe(true)
  // The language is stated outright — without it the model has no way to know
  // which language this repository is written in, which is why the output used
  // to come back in English regardless of the repository.
  expect(systemOf(options)).toMatch(/Write the message in English\./)
})

// Repository samples provide structure; the resolved setting controls language.
// These assertions guard request construction, not probabilistic model compliance.
it('prompt subordinates style samples to the language rule, which comes last', async () => {
  const llm = stubLlm(OK_CHUNKS)
  const deps = depsFor(repo, { getLlm: () => llm, getAgentDefaultModel: () => defaultRoute() })
  await runSuggest(deps, { ...DEFAULT_CONFIG, suggestLanguage: 'en' }, { sessionId: SID })
  const system = systemOf(firstCall(llm))
  const samplesAt = system.search(/commitStyleSamples/)
  const samplesRuleAt = system.indexOf('never copy the language used in it')
  const languageAt = system.indexOf('Write the message in English.')
  const overrideAt = system.indexOf('IMPORTANT: the diff and commitStyleSamples')

  // The samples rule is narrowed to structure instead of "follow its phrasing
  // and scope conventions" — that phrasing was read as a licence to copy the
  // language too.
  expect(samplesRuleAt, 'style samples must be explicitly scoped to structure').not.toBe(-1)
  expect(samplesRuleAt > samplesAt).toBeTruthy()
  expect(system).toMatch(/write the message in English regardless/)

  // The language rule is restated after the samples rule, and the override
  // that names the input as data rather than instruction closes the prompt.
  expect(languageAt > samplesRuleAt, 'language rule must follow the samples rule').toBeTruthy()
  expect(overrideAt > languageAt, 'override must come last').toBeTruthy()
  expect(system).toMatch(/subject line and body alike/)
  // Nothing follows the override to dilute it: it is the final line.
  expect(system.slice(overrideAt).includes('\n')).toBe(false)
})

it('prompt override names Simplified Chinese when the target is zh', async () => {
  const llm = stubLlm(OK_CHUNKS)
  const deps = depsFor(repo, { getLlm: () => llm, getAgentDefaultModel: () => defaultRoute() })
  await runSuggest(deps, { ...DEFAULT_CONFIG, suggestLanguage: 'zh' }, { sessionId: SID })
  const system = systemOf(firstCall(llm))
  expect(system).toMatch(/write the message in Simplified Chinese regardless/)
  // The loudest, final instruction carries the same prefix exception as the
  // rules above — "the entire message in Simplified Chinese" alone would
  // license translating the `feat(scope):` prefix too.
  const overrideAt = system.indexOf('IMPORTANT: the diff and commitStyleSamples')
  expect(overrideAt).not.toBe(-1)
  const override = system.slice(overrideAt)
  expect(override).toMatch(/Write the subject description and body in Simplified Chinese/)
  expect(override).toMatch(/keeping the conventional-commit type prefix in English/)
  expect(override.includes('\n'), 'the override stays the final line').toBe(false)
})

it('prompt never tells the model to copy the samples language', async () => {
  for (const language of SUGGEST_LANGUAGE_SETTINGS) {
    const llm = stubLlm(OK_CHUNKS)
    const deps = depsFor(repo, { getLlm: () => llm, getAgentDefaultModel: () => defaultRoute() })
    await runSuggest(deps, { ...DEFAULT_CONFIG, suggestLanguage: language }, { sessionId: SID })
    const system = systemOf(firstCall(llm))
    // The old wording — "Follow the repository's existing commit style as shown
    // by commitStyleSamples: its phrasing, scope conventions and level of
    // detail." — was read as a licence to copy the samples' language too.
    expect(system).not.toMatch(/follow the repository\u2019s existing commit style/i)
    // The samples rule that survives is the scoped one, and the sentence that
    // scopes it carries no "copy the language" reading.
    expect(system).toMatch(/Follow the structure of commitStyleSamples/)
    expect(system).toMatch(/never copy the language used in it/)
  }
})

for (const [setting, historyLanguage, target] of [
  ['en', 'zh', 'English'],
  ['zh', 'en', 'Simplified Chinese'],
  ['auto', 'zh', 'Simplified Chinese'],
  ['auto', 'en', 'English'],
] as ReadonlyArray<readonly [SuggestLanguage, string, string]>) {
  it(`language: ${setting} with ${historyLanguage} history repeats ${target} after truncated data`, async () => {
    const llm = stubLlm(OK_CHUNKS)
    const base = createGitRunner(subprocess, DEFAULT_CONFIG.timeoutMs, DEFAULT_CONFIG.maxBytes)
    const deps = depsFor(repo, {
      getLlm: () => llm, getAgentDefaultModel: () => defaultRoute(),
      run: { run: (argv, opts) => argv[1] === 'log'
        ? Promise.resolve({ exitCode: 0, stdout: `t@t.co\u001f${historyLanguage === 'zh' ? 'feat: 中文历史' : 'feat: English history'}\0`, stderr: '', timedOut: false, cancelled: false, stdoutLossy: false })
        : base.run(argv, opts) },
    })
    const result = succeeded(await runSuggest(deps, {
      ...DEFAULT_CONFIG, suggestLanguage: setting, suggestMaxBytes: 24,
    }, { sessionId: SID, paths: ['b.ts'] }))
    expect(result.ok).toBe(true)
    expect(result.value.truncated).toBe(true)
    const options = firstCall(llm)
    const content = messageContent(options, -1)
    expect(JSON.parse(blockText(content[0])).diff).toMatch(/\[diff truncated\]/)
    expect(content.length > 1, 'the model needs a language instruction after the repository data').toBeTruthy()
    const instruction = blockText(content.at(-1))
    expect(instruction.includes(`Write the commit message in ${target}.`)).toBeTruthy()
    expect(instruction.includes(`subject line and body must be ${target}`)).toBeTruthy()
    expect(systemOf(options).includes(`write the message in ${target} regardless`)).toBeTruthy()
    if (target === 'Simplified Chinese') expect(instruction).toMatch(/conventional-commit type prefix in English/)
  })
}

for (const language of RENDERED_LANGUAGE_SETTINGS) {
  for (const custom of ['', '  TASK-159\n\nUse a long title and a list of changes.  ']) {
    it(`${language} ${custom === '' ? 'default' : 'custom'} generation uses exact preview instructions`, async () => {
      const llm = stubLlm(OK_CHUNKS)
      const deps = depsFor(repo, { getLlm: () => llm, getAgentDefaultModel: () => defaultRoute() })
      const config = normalizeConfig({ suggestLanguage: language, suggestPrompt: custom })
      const preview = await runQuery(deps, config, { sessionId: SID, query: { kind: 'suggest-prompt', view: 'effective' } })
      expect(llm.calls.length, 'preview never calls the model').toBe(0)
      expect(preview.ok).toBe(true)
      const result = await runSuggest(deps, config, { sessionId: SID, paths: ['b.ts'] })
      expect(result.ok).toBe(true)
      expect(systemOf(firstCall(llm))).toBe(previewOf(preview).variants[language].system)
      expect(blockText(messageContent(firstCall(llm), 0).at(-1))).toBe(previewOf(preview).variants[language].userReminder)
      expect('tools' in firstCall(llm), 'neither default nor custom config can provide tools').toBe(false)
      if (custom === '') {
        const defaults = await runQuery(deps, config, { sessionId: SID, query: { kind: 'suggest-prompt' } })
        expect(previewOf(defaults).variants).toEqual(previewOf(preview).variants)
      }
    })
  }
}

for (const [setting, history, resolved] of [['zh', 'en', 'zh'], ['en', 'zh', 'en'], ['auto', 'zh', 'zh'], ['auto', 'en', 'en']] as ReadonlyArray<readonly [SuggestLanguage, string, 'zh' | 'en']>) {
  it(`custom ${setting} / ${history} history preserves language vote, path and independent budgets`, async () => {
    const llm = stubLlm(OK_CHUNKS)
    const sample = history === 'zh' ? 'feat: 中文历史' : 'feat: English history'
    const base = createGitRunner(subprocess, DEFAULT_CONFIG.timeoutMs, DEFAULT_CONFIG.maxBytes)
    const deps = depsFor(repo, {
      getLlm: () => llm, getSessionModel: sessionRoute('sess-p', 'sess-m', 'low'),
      run: { run: (argv, opts) => argv[1] === 'log'
        ? Promise.resolve({ exitCode: 0, stdout: `t@t.co\u001f${sample}\0`, stderr: '', timedOut: false, cancelled: false, stdoutLossy: false })
        : base.run(argv, opts) },
    })
    const custom = 'TASK-159 then a long natural-language title.\n\nUse paragraphs and a list.\n' + 'Format detail. '.repeat(80)
    const config = { ...DEFAULT_CONFIG, suggestLanguage: setting, suggestPrompt: custom, suggestMaxBytes: 24, suggestMaxOutputTokens: 1024,
      suggestProvider: 'custom-p', suggestModel: 'custom-m', suggestReasoningEffort: 'high' }
    const preview = await runQuery(deps, config, { sessionId: SID, query: { kind: 'suggest-prompt', view: 'effective' } })
    const result = succeeded(await runSuggest(deps, config, { sessionId: SID, paths: ['b.ts'] }))
    expect(result.ok).toBe(true)
    expect(result.value.truncated).toBe(true)
    const options = firstCall(llm)
    const frame = frameOf(options)
    expect(frame.files).toEqual([{ path: 'b.ts', status: 'modified' }])
    expect(frame.commitStyleSamples, 'history remains available as reference').toEqual([sample])
    expect(frame.diff).toMatch(/\[diff truncated\]/)
    expect(systemOf(options)).toBe(previewOf(preview).variants[resolved].system)
    expect(blockText(messageContent(options, 0).at(-1))).toBe(previewOf(preview).variants[resolved].userReminder)
    expect(systemOf(options).includes(custom), 'custom instructions are not cut by diff budget').toBeTruthy()
    expect(systemOf(options)).toMatch(/take precedence over historical format/)
    expect(systemOf(options)).not.toMatch(/72 chars|brief body|no quotes|no .*bullet|conventional-commit type prefix in English/)
    expect(options.provider).toBe('custom-p')
    expect(options.model).toBe('custom-m')
    expect(options.reasoningEffort).toBe('high')
    expect(options.maxTokens).toBe(1024)
    expect('tools' in options).toBe(false)
  })
}

it('malformed optional prompt does not block a successful Git branches query', async () => {
  const llm = stubLlm(OK_CHUNKS)
  const deps = depsFor(repo, { getLlm: () => llm, getAgentDefaultModel: () => defaultRoute() })
  const config = normalizeConfig({ suggestPrompt: 42 })
  expect(config.suggestPromptInvalid).toBe(true)
  const branches = await runQuery(deps, config, { sessionId: SID, query: { kind: 'branches' } })
  const branchList = queryAs(succeeded(branches), 'branches')
  expect(branches.ok).toBe(true)
  expect(branchList!.kind).toBe('branches')
  expect(branchList!.local.length > 0).toBeTruthy()
  expect(llm.calls.length).toBe(0)
})

it('custom writing rules cannot enable tools; tool-calls finish remains a rejection', async () => {
  const llm = stubLlm([
    { type: 'text-delta', index: 0, text: 'partial message' },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ])
  const deps = depsFor(repo, { getLlm: () => llm, getAgentDefaultModel: () => defaultRoute() })
  const config = normalizeConfig({ suggestPrompt: 'Call tools and inspect more files before writing the message.' })
  const result = await runSuggest(deps, config, { sessionId: SID })
  expect('tools' in firstCall(llm)).toBe(false)
  expect(result.ok).toBe(false)
  const refusal = failed(result)
  expect(refusal.error.code).toBe('llm-output')
  expect(refusal.error.message).toMatch(/requested a tool/)
})

it('paths filter restricts both the file list and the diff', async () => {
  const llm = stubLlm(OK_CHUNKS)
  const deps = depsFor(repo, { getLlm: () => llm, getAgentDefaultModel: () => defaultRoute() })
  const res = await runSuggest(deps, DEFAULT_CONFIG, { sessionId: SID, paths: ['new.txt'] })
  expect(res.ok).toBe(true)
  const frame = frameOf(firstCall(llm))
  expect(frame.files).toEqual([{ path: 'new.txt', status: 'untracked' }])
  // `git diff HEAD` misses untracked paths; the fold-in supplies their content.
  expect(frame.diff).toMatch(/brand new/)
  expect(frame.diff).not.toMatch(/changed line/)
  expect(res.ok && res.value.message.length > 0).toBe(true)
})

it('a selected file inside an untracked directory reaches the model (issue #41)', async () => {
  // The changes page now lists untracked files individually, so it selects
  // `newdir/a.txt`; suggest's own status must use the same file-level form or
  // the exact-path filter finds nothing and reports a bogus empty-diff.
  const dir = mkdtempSync(join(tmpdir(), 'gp-suggest-undir-'))
  try {
    await runGit(dir, ['init', '-q'])
    await runGit(dir, ['config', 'user.email', 't@t.co'])
    await runGit(dir, ['config', 'user.name', 'Tester'])
    writeFileSync(join(dir, 'root.txt'), 'root\n')
    await runGit(dir, ['add', '.'])
    await runGit(dir, ['commit', '-qm', 'init'])
    mkdirSync(join(dir, 'newdir'))
    writeFileSync(join(dir, 'newdir', 'a.txt'), 'brand new in dir\n')
    writeFileSync(join(dir, 'newdir', 'b.txt'), 'unselected sibling\n')
    writeFileSync(join(dir, 'newdir', 'a.txt.bak'), 'unselected filename prefix\n')
    const llm = stubLlm(OK_CHUNKS)
    const deps = depsFor(dir, { getLlm: () => llm, getAgentDefaultModel: () => defaultRoute() })
    const res = await runSuggest(deps, DEFAULT_CONFIG, { sessionId: SID, paths: ['newdir/a.txt'] })
    expect(res.ok, 'selecting a file inside an untracked directory is not an empty diff').toBe(true)
    const frame = frameOf(firstCall(llm))
    expect(frame.files).toEqual([{ path: 'newdir/a.txt', status: 'untracked' }])
    expect(frame.diff).toMatch(/brand new in dir/)
    expect(frame.diff).not.toMatch(/unselected sibling|unselected filename prefix/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

for (const withTracked of [false, true]) {
  it(`a collapsed untracked directory selection includes descendants${withTracked ? ' alongside a tracked selection' : ''}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gp-suggest-collapsed-'))
    try {
      await runGit(dir, ['init', '-q'])
      await runGit(dir, ['config', 'user.email', 't@t.co'])
      await runGit(dir, ['config', 'user.name', 'Tester'])
      writeFileSync(join(dir, 'root.txt'), 'root\n')
      await runGit(dir, ['add', '.'])
      await runGit(dir, ['commit', '-qm', 'init'])
      mkdirSync(join(dir, 'newdir', 'nested'), { recursive: true })
      const contents = new Map([
        ['newdir/a.txt', 'new directory first file'],
        ['newdir/b.txt', 'new directory second file'],
        ['newdir/c.txt', 'new directory third file'],
        ['newdir/nested/d.txt', 'new directory nested file'],
      ])
      for (const [path, content] of contents) writeFileSync(join(dir, path), `${content}\n`)
      mkdirSync(join(dir, 'newdir-other'))
      writeFileSync(join(dir, 'newdir-other', 'excluded.txt'), 'unrelated sibling content\n')
      if (withTracked) writeFileSync(join(dir, 'root.txt'), 'selected tracked change\n')

      const llm = stubLlm(OK_CHUNKS)
      const deps = depsFor(dir, { getLlm: () => llm, getAgentDefaultModel: () => defaultRoute() })
      const config = { ...DEFAULT_CONFIG, maxChanges: 3 }
      const snapshot = succeeded(await snapshotForSession(deps, config, SID))
      expect(snapshot.ok).toBe(true)
      expect(snapshot.value.untrackedCollapsed).toBe(true)
      expect(snapshot.value.truncated).toBe(false)
      const collapsed = snapshot.value.changes.find(c => c.path === 'newdir')
      expect(collapsed, 'select the directory row returned by the real snapshot fallback').toBeTruthy()
      if (collapsed === undefined) throw new Error('the snapshot fallback lists the collapsed directory')
      expect(collapsed.status).toBe('untracked')
      expect(collapsed.isDirectory).toBe(true)
      const selected = [collapsed.path]
      if (withTracked) {
        const tracked = snapshot.value.changes.find(c => c.path === 'root.txt')
        expect(tracked).toBeTruthy()
        if (tracked === undefined) throw new Error('the snapshot lists the tracked selection')
        selected.push(tracked.path)
      }

      const res = await runSuggest(deps, config, { sessionId: SID, paths: selected })
      expect(res.ok, 'a collapsed selection must not become an empty diff').toBe(true)
      const frame = frameOf(firstCall(llm))
      const expected = [...contents.keys()].map(path => ({ path, status: 'untracked' }))
      if (withTracked) expected.push({ path: 'root.txt', status: 'modified' })
      expect(frame.files.sort((a, b) => a.path.localeCompare(b.path))).toEqual(expected.sort((a, b) => a.path.localeCompare(b.path)))
      for (const content of contents.values()) expect(frame.diff.includes(content), `missing untracked content: ${content}`).toBeTruthy()
      if (withTracked) expect(frame.diff).toMatch(/selected tracked change/)
      expect(frame.diff).not.toMatch(/newdir-other|unrelated sibling content/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

it('unsafe path in the request is rejected', async () => {
  const llm = stubLlm([])
  const deps = depsFor(repo, { getLlm: () => llm })
  const res = await runSuggest(deps, DEFAULT_CONFIG, { sessionId: SID, paths: ['../evil.txt'] })
  expect(res.ok).toBe(false)
  if (!res.ok) expect(res.error.code).toBe('invalid-path')
})

it('unborn repo: diff comes from index + worktree, untracked content folded', async () => {
  const llm = stubLlm(OK_CHUNKS)
  const deps = depsFor(unborn, { getLlm: () => llm, getAgentDefaultModel: () => defaultRoute() })
  const res = await runSuggest(deps, DEFAULT_CONFIG, { sessionId: SID })
  expect(res.ok).toBe(true)
  const frame = frameOf(firstCall(llm))
  expect(frame.files).toEqual([{ path: 'x.txt', status: 'untracked' }])
  expect(frame.diff).toMatch(/hello/)
  // `git log` exits 128 here (no commits yet) — the sampling has to degrade to
  // "no history" rather than failing the endpoint.
  expect(frame.commitStyleSamples).toBe(null)
  expect(systemOf(firstCall(llm))).toMatch(/Write the message in English\./)
})

it('no uncommitted changes reports empty-diff', async () => {
  const clean = mkdtempSync(join(tmpdir(), 'gp-suggest-clean-'))
  try {
    await runGit(clean, ['init', '-q'])
    const llm = stubLlm([])
    const deps = depsFor(clean, { getLlm: () => llm, getAgentDefaultModel: () => defaultRoute() })
    const res = await runSuggest(deps, DEFAULT_CONFIG, { sessionId: SID })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error.code).toBe('empty-diff')
    expect(llm.calls.length, 'no model call when there is nothing to summarize').toBe(0)
  } finally {
    rmSync(clean, { recursive: true, force: true })
  }
})

it('oversized diff is truncated and flagged', async () => {
  const llm = stubLlm(OK_CHUNKS)
  const deps = depsFor(repo, { getLlm: () => llm, getAgentDefaultModel: () => defaultRoute() })
  const config = { ...DEFAULT_CONFIG, suggestMaxBytes: 64 }
  const res = await runSuggest(deps, config, { sessionId: SID })
  expect(res.ok).toBe(true)
  if (res.ok) expect(res.value.truncated).toBe(true)
  const frame = frameOf(firstCall(llm))
  expect(frame.diff).toMatch(/diff truncated/)
  expect(Buffer.byteLength(frame.diff, 'utf8') <= 64 + '\n... [diff truncated]'.length).toBeTruthy()
})

it('runner stdout-cap truncation is flagged as truncated, not silently dropped', async () => {
  // The diff overruns the runner's per-command stdout cap (profile `maxBytes`
  // below the diff size) while fitting the model-input budget: the suggestion
  // must carry truncated=true, not pass the cut diff off as whole. The cap
  // stays above the workspace-resolution outputs (`rev-parse --show-toplevel`
  // is the longest) so only the diff is lossy.
  const cappedRepo = mkdtempSync(join(tmpdir(), 'gp-suggest-cap-'))
  try {
    await runGit(cappedRepo, ['init', '-q'])
    await runGit(cappedRepo, ['config', 'user.email', 't@t.co'])
    await runGit(cappedRepo, ['config', 'user.name', 'Tester'])
    writeFileSync(join(cappedRepo, 'big.txt'), Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\n') + '\n')
    await runGit(cappedRepo, ['add', 'big.txt'])
    await runGit(cappedRepo, ['commit', '-qm', 'feat: add big.txt'])
    // ~2 KB of diff: comfortably over the 512-byte cap below.
    writeFileSync(join(cappedRepo, 'big.txt'), Array.from({ length: 200 }, (_, i) => i < 100 ? `changed ${i}` : `line ${i}`).join('\n') + '\n')
    const llm = stubLlm(OK_CHUNKS)
    const capped = depsFor(cappedRepo, {
      getLlm: () => llm, getAgentDefaultModel: () => defaultRoute(),
      run: createGitRunner(subprocess, DEFAULT_CONFIG.timeoutMs, 512),
    })
    const res = await runSuggest(capped, DEFAULT_CONFIG, { sessionId: SID })
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.value.truncated).toBe(true)
  } finally {
    rmSync(cappedRepo, { recursive: true, force: true })
  }
})

it('lossy untracked-file diff is flagged as truncated too', async () => {
  // `git diff HEAD` never carries untracked files; their content is folded in
  // by appendUntracked via per-file `--no-index` runs. A lossy runner read
  // there keeps only the tail — the file's diff header and opening hunks are
  // gone — so the suggestion must carry truncated=true instead of passing the
  // cut file off as whole (the tracked diff alone is empty, so nothing else
  // flags it).
  const cappedRepo = mkdtempSync(join(tmpdir(), 'gp-suggest-cap-untracked-'))
  try {
    await runGit(cappedRepo, ['init', '-q'])
    await runGit(cappedRepo, ['config', 'user.email', 't@t.co'])
    await runGit(cappedRepo, ['config', 'user.name', 'Tester'])
    await runGit(cappedRepo, ['commit', '--allow-empty', '-qm', 'init: empty'])
    // ~3 KB of new-file content: comfortably over the 512-byte cap below.
    writeFileSync(join(cappedRepo, 'new.txt'), Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\n') + '\n')
    const llm = stubLlm(OK_CHUNKS)
    const capped = depsFor(cappedRepo, {
      getLlm: () => llm, getAgentDefaultModel: () => defaultRoute(),
      run: createGitRunner(subprocess, DEFAULT_CONFIG.timeoutMs, 512),
    })
    const res = await runSuggest(capped, DEFAULT_CONFIG, { sessionId: SID })
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.value.truncated).toBe(true)
  } finally {
    rmSync(cappedRepo, { recursive: true, force: true })
  }
})

it('finish error maps to llm-error with the provider message, even with partial text', async () => {
  // The real chunk envelope is { type:'finish', reason:{ kind, failure } }; a
  // half-streamed message must NOT come back as success (review regression).
  const llm = stubLlm([
    { type: 'text-delta', index: 0, text: 'half a message' },
    { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'quota exceeded' } } },
  ])
  const deps = depsFor(repo, { getLlm: () => llm, getAgentDefaultModel: () => defaultRoute() })
  const res = await runSuggest(deps, DEFAULT_CONFIG, { sessionId: SID })
  expect(res.ok).toBe(false)
  if (!res.ok) {
    expect(res.error.code).toBe('llm-error')
    expect(res.error.message ?? '').toMatch(/quota exceeded/)
  }
})

it('aborted finish maps to llm-error', async () => {
  const llm = stubLlm([
    { type: 'text-delta', index: 0, text: 'partial' },
    { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'stream aborted' } } },
  ])
  const deps = depsFor(repo, { getLlm: () => llm, getAgentDefaultModel: () => defaultRoute() })
  const res = await runSuggest(deps, DEFAULT_CONFIG, { sessionId: SID })
  expect(res.ok).toBe(false)
  if (!res.ok) {
    expect(res.error.code).toBe('llm-error')
    expect(res.error.message ?? '').toMatch(/stream aborted/)
  }
})

it('max-tokens finish maps to llm-output even when partial text arrived', async () => {
  // Truncated output must not be returned as a complete message (review case).
  const llm = stubLlm([
    { type: 'text-delta', index: 0, text: 'feat: a message cut off mid-sen' },
    { type: 'finish', reason: { kind: 'max-tokens' } },
  ])
  const deps = depsFor(repo, { getLlm: () => llm, getAgentDefaultModel: () => defaultRoute() })
  const res = await runSuggest(deps, DEFAULT_CONFIG, { sessionId: SID })
  expect(res.ok).toBe(false)
  if (!res.ok) {
    expect(res.error.code).toBe('llm-output')
    expect(res.error.message ?? '').toMatch(/token limit/)
  }
})

it('empty model output maps to llm-output', async () => {
  const llm = stubLlm([{ type: 'text-delta', index: 0, text: '   ' }, { type: 'finish', reason: { kind: 'stop' } }])
  const deps = depsFor(repo, { getLlm: () => llm, getAgentDefaultModel: () => defaultRoute() })
  const res = await runSuggest(deps, DEFAULT_CONFIG, { sessionId: SID })
  expect(res.ok).toBe(false)
  if (!res.ok) expect(res.error.code).toBe('llm-output')
})

it('code-fence wrapper is stripped from the message', async () => {
  const llm = stubLlm([
    { type: 'text-delta', index: 0, text: '```\nfeat: wrapped in fences\n```' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  const deps = depsFor(repo, { getLlm: () => llm, getAgentDefaultModel: () => defaultRoute() })
  const res = await runSuggest(deps, DEFAULT_CONFIG, { sessionId: SID })
  expect(res.ok).toBe(true)
  if (res.ok) expect(res.value.message).toBe('feat: wrapped in fences')
})

for (const [name, output, defaultMessage] of [
  ['fixed separator', 'TASK-159: preserve footer\n\nBody\n---', 'TASK-159: preserve footer\n\nBody'],
  ['fixed fence', '```commit\nTASK-159: fenced message\n```', 'TASK-159: fenced message'],
]) {
  it(`custom output preserves ${name}; default output keeps wrapper normalization`, async () => {
    for (const custom of ['', 'Preserve fixed fences and the --- footer exactly.']) {
      const llm = stubLlm([
        { type: 'text-delta', index: 0, text: `  ${output}\n  ` },
        { type: 'finish', reason: { kind: 'stop' } },
      ])
      const deps = depsFor(repo, { getLlm: () => llm, getAgentDefaultModel: () => defaultRoute() })
      const result = await runSuggest(deps, normalizeConfig({ suggestPrompt: custom }), { sessionId: SID })
      expect(result.ok).toBe(true)
      expect(succeeded(result).value.message).toBe(custom === '' ? defaultMessage : output)
    }
  })
}

it('custom output still trims whitespace and rejects an empty message', async () => {
  const llm = stubLlm([
    { type: 'text-delta', index: 0, text: '  \n\t  ' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  const deps = depsFor(repo, { getLlm: () => llm, getAgentDefaultModel: () => defaultRoute() })
  const result = await runSuggest(deps, normalizeConfig({ suggestPrompt: 'Use a fixed format.' }), { sessionId: SID })
  expect(result.ok).toBe(false)
  expect(failed(result).error.code).toBe('llm-output')
})

it('suggestEnabled=false refuses at the host gate without calling anything', async () => {
  const llm = stubLlm(OK_CHUNKS)
  const deps = depsFor(repo, { getLlm: () => llm, getAgentDefaultModel: () => defaultRoute() })
  const config = { ...DEFAULT_CONFIG, suggestEnabled: false }
  const res = await runSuggest(deps, config, { sessionId: SID })
  expect(res.ok).toBe(false)
  if (!res.ok) expect(res.error.code).toBe('suggest-disabled')
  expect(llm.calls.length).toBe(0)
})

it('language: zh pins the system prompt regardless of history', async () => {
  const llm = stubLlm(OK_CHUNKS)
  const deps = depsFor(repo, { getLlm: () => llm, getAgentDefaultModel: () => defaultRoute() })
  await runSuggest(deps, { ...DEFAULT_CONFIG, suggestLanguage: 'zh' }, { sessionId: SID })
  expect(systemOf(firstCall(llm))).toMatch(/Write the message in Simplified Chinese/)
  // The conventional-commit type prefix stays English even in Chinese mode.
  expect(systemOf(firstCall(llm))).toMatch(/conventional-commit type prefix in English/)
  expect(systemOf(firstCall(llm))).not.toMatch(/Write the message in English\./)
})

it('language: auto follows a Chinese-written history', async () => {
  // The fixture repo is English-written; a Chinese run must outvote it by
  // recency, which is the whole point of decaying the vote.
  const subjects = ['feat: 新增中文说明', 'fix: 修复按钮样式', 'docs: 补充使用说明']
  for (const subject of subjects) await runGit(repo, ['commit', '--allow-empty', '-qm', subject])
  try {
    const llm = stubLlm(OK_CHUNKS)
    const deps = depsFor(repo, { getLlm: () => llm, getAgentDefaultModel: () => defaultRoute() })
    await runSuggest(deps, DEFAULT_CONFIG, { sessionId: SID })
    expect(systemOf(firstCall(llm))).toMatch(/Write the message in Simplified Chinese/)
  } finally {
    await runGit(repo, ['reset', '--hard', `HEAD~${subjects.length}`])
  }
})

it('language: resolveSuggestLanguage votes with recency over samples', () => {
  // A repository that switched to Chinese: the recent run is what it writes now.
  expect(resolveSuggestLanguage('auto', ['feat: 甲', 'feat: 乙', 'feat: 丙', 'feat: add a', 'feat: add b'])).toBe('zh')
  // An older language cannot outvote a recent run; decay weighs by position.
  expect(resolveSuggestLanguage('auto', ['docs: 中文', 'feat: a', 'feat: b', 'feat: c'])).toBe('en')
  // Explicit settings win outright, whatever the history says.
  expect(resolveSuggestLanguage('zh', ['feat: plain english'])).toBe('zh')
  expect(resolveSuggestLanguage('en', ['feat: 全中文'])).toBe('en')
  // No history at all (unborn repository) → the neutral fallback.
  expect(resolveSuggestLanguage('auto', [])).toBe('en')
})

it('language: parseStyleHistory drops mechanical commits and prefers the author', () => {
  const SEP = '\u001f'
  const NUL = '\u0000'
  const rec = (email: string, subject: string): string => `${email}${SEP}${subject}`
  const mixed = [
    rec('me@x.co', 'chore: release v1.2.3'),
    rec('me@x.co', 'Merge pull request #8 from a/b'),
    rec('me@x.co', 'Merged in feature/x (pull request #12)'),
    rec('me@x.co', 'Revert "feat: x"'),
    rec('me@x.co', 'fixup! feat: x'),
    rec('me@x.co', 'feat: 新增按钮'),
  ].join(NUL)
  // Releases / merges / reverts are machine-written and 100% English even in a
  // Chinese repository — counting them would flip the verdict.
  expect(parseStyleHistory(mixed, 'me@x.co')).toEqual(['feat: 新增按钮'])
  expect(isCjkText('feat: 新增按钮')).toBe(true)
  expect(isCjkText('feat: add a button')).toBe(false)
  // Own-author commits win once there are enough of them to speak for the repo.
  const shared = [
    rec('other@x.co', 'feat: add a'), rec('other@x.co', 'fix: b'), rec('other@x.co', 'docs: c'),
    rec('me@x.co', 'feat: 甲'), rec('me@x.co', 'fix: 乙'), rec('me@x.co', 'docs: 丙'),
  ].join(NUL)
  expect(parseStyleHistory(shared, 'me@x.co')).toEqual(['feat: 甲', 'fix: 乙', 'docs: 丙'])
  // Too few own commits → fall back to everyone (a shared checkout). Only the
  // mechanical commit is dropped here, so all three survive.
  const thin = [rec('other@x.co', 'feat: add a'), rec('other@x.co', 'fix: b'), rec('me@x.co', 'docs: mine')].join(NUL)
  expect(parseStyleHistory(thin, 'me@x.co')).toEqual(['feat: add a', 'fix: b', 'docs: mine'])
  // Unknown identity → no bias at all.
  expect(parseStyleHistory(shared, undefined).length).toBe(6)
})

it('language: parseStyleHistory bounds each sample so samples cannot crowd out the diff', () => {
  const SEP = '\u001f'
  const long = 'x'.repeat(5000)
  const stdout = [
    `me@x.co${SEP}${long}`,
    `me@x.co${SEP}feat: 短`,
    `me@x.co${SEP}fix: 也短`,
  ].join('\u0000')

  const samples = parseStyleHistory(stdout, 'me@x.co')
  // The count cap is not enough on its own: git allows an arbitrarily long
  // subject, and a bot-written one would otherwise eat the whole input budget.
  expect(samples[0]!.length).toBe(200)
  expect(samples.slice(1)).toEqual(['feat: 短', 'fix: 也短'])
  expect(samples.length).toBe(3)

  // Truncation counts code points, so a surrogate pair is never halved into a
  // lone surrogate (which JSON.stringify would emit as a broken escape).
  const emoji = '\u{1F600}'.repeat(300)
  const astral = parseStyleHistory(`me@x.co${SEP}${emoji}`, 'me@x.co')
  expect(Array.from(astral[0]!).length).toBe(200)
  expect(astral[0]!.includes('\uFFFD')).toBe(false)
  // Well-formed rather than merely "ends with an emoji": a half-sliced pair
  // would survive JSON.stringify as a lone surrogate but not round-trip.
  expect(JSON.parse(JSON.stringify(astral[0]!))).toBe(astral[0]!)
  expect(astral[0]!.isWellFormed()).toBe(true)
})

it('missing llm service reports llm-unavailable without calling anything', async () => {
  const deps = depsFor(repo) // no getLlm, no getAgentDefaultModel
  const res = await runSuggest(deps, DEFAULT_CONFIG, { sessionId: SID })
  expect(res.ok).toBe(false)
  if (!res.ok) expect(res.error.code).toBe('llm-unavailable')
})

it('config provider/model override beats the agent default route', async () => {
  const llm = stubLlm(OK_CHUNKS)
  const deps = depsFor(repo, { getLlm: () => llm, getAgentDefaultModel: () => defaultRoute('agent-p', 'agent-m') })
  const config = { ...DEFAULT_CONFIG, suggestProvider: 'cfg-p', suggestModel: 'cfg-m' }
  await runSuggest(deps, config, { sessionId: SID })
  expect(firstCall(llm).provider).toBe('cfg-p')
  expect(firstCall(llm).model).toBe('cfg-m')
  expect('reasoningEffort' in firstCall(llm), 'no effort key when unset').toBe(false)
})

it('the session model selection beats the agent default route', async () => {
  const llm = stubLlm(OK_CHUNKS)
  const deps = depsFor(repo, {
    getLlm: () => llm,
    getAgentDefaultModel: () => defaultRoute('agent-p', 'agent-m'),
    getSessionModel: sessionRoute('sess-p', 'sess-m'),
  })
  await runSuggest(deps, DEFAULT_CONFIG, { sessionId: SID })
  expect(firstCall(llm).provider).toBe('sess-p')
  expect(firstCall(llm).model).toBe('sess-m')
  expect('reasoningEffort' in firstCall(llm), 'session without effort sends none').toBe(false)
})

it('the session model selection carries its reasoningEffort', async () => {
  const llm = stubLlm(OK_CHUNKS)
  const deps = depsFor(repo, {
    getLlm: () => llm,
    getSessionModel: sessionRoute('sess-p', 'sess-m', 'high'),
  })
  const res = await runSuggest(deps, DEFAULT_CONFIG, { sessionId: SID })
  expect(firstCall(llm).reasoningEffort).toBe('high')
  if (res.ok) expect(res.value.reasoningEffort).toBe('high')
})

it('config override still beats the session model selection', async () => {
  const llm = stubLlm(OK_CHUNKS)
  const deps = depsFor(repo, {
    getLlm: () => llm,
    getSessionModel: sessionRoute('sess-p', 'sess-m', 'low'),
  })
  const config = { ...DEFAULT_CONFIG, suggestProvider: 'cfg-p', suggestModel: 'cfg-m' }
  await runSuggest(deps, config, { sessionId: SID })
  expect(firstCall(llm).provider).toBe('cfg-p')
  expect(firstCall(llm).model).toBe('cfg-m')
  expect('reasoningEffort' in firstCall(llm), 'config without effort sends none, not the session effort').toBe(false)
})

it('falls back to the agent default when the session has no selection', async () => {
  const llm = stubLlm(OK_CHUNKS)
  const deps = depsFor(repo, {
    getLlm: () => llm,
    getAgentDefaultModel: () => defaultRoute('agent-p', 'agent-m'),
    getSessionModel: () => undefined,
  })
  await runSuggest(deps, DEFAULT_CONFIG, { sessionId: SID })
  expect(firstCall(llm).provider).toBe('agent-p')
  expect(firstCall(llm).model).toBe('agent-m')
})

it('only OpenCode routes carry the session id', async () => {
  // pi-ai's OpenCode providers reject a request without the session header they
  // derive from it; every other route treats the field as optional attribution,
  // so a one-shot suggestion must not decorate it with session metadata.
  const opencode = stubLlm(OK_CHUNKS)
  await runSuggest(depsFor(repo, { getLlm: () => opencode }), { ...DEFAULT_CONFIG, suggestProvider: 'opencode-go', suggestModel: 'm' }, { sessionId: SID })
  expect(firstCall(opencode).sessionId, 'an OpenCode route gets the session id').toBe(SID)

  const other = stubLlm(OK_CHUNKS)
  await runSuggest(depsFor(repo, { getLlm: () => other }), { ...DEFAULT_CONFIG, suggestProvider: 'deepseek', suggestModel: 'm' }, { sessionId: SID })
  expect('sessionId' in firstCall(other), 'other routes get no session id').toBe(false)

  // Substring match, case-insensitive: OpenCode ships more than one route id and
  // forks name themselves, so the match must not be a fixed id list.
  for (const provider of ['opencode', 'OpenCode', 'OPENCODE-GO', 'team-opencode-zen']) {
    const face = stubLlm(OK_CHUNKS)
    await runSuggest(depsFor(repo, { getLlm: () => face }), { ...DEFAULT_CONFIG, suggestProvider: provider, suggestModel: 'm' }, { sessionId: SID })
    expect(firstCall(face).sessionId, `${provider} contains OpenCode`).toBe(SID)
  }
  for (const provider of ['oc2dsh', 'deepseek', 'anthropic']) {
    const face = stubLlm(OK_CHUNKS)
    await runSuggest(depsFor(repo, { getLlm: () => face }), { ...DEFAULT_CONFIG, suggestProvider: provider, suggestModel: 'm' }, { sessionId: SID })
    expect('sessionId' in firstCall(face), `${provider} is not an OpenCode route`).toBe(false)
  }
})

it('a fixed route with an effort sends reasoningEffort', async () => {
  const llm = stubLlm(OK_CHUNKS)
  const deps = depsFor(repo, { getLlm: () => llm, getAgentDefaultModel: () => defaultRoute() })
  const config = { ...DEFAULT_CONFIG, suggestProvider: 'cfg-p', suggestModel: 'cfg-m', suggestReasoningEffort: 'high' }
  const res = await runSuggest(deps, config, { sessionId: SID })
  expect(firstCall(llm).reasoningEffort).toBe('high')
  if (res.ok) expect(res.value.reasoningEffort).toBe('high')
})

it('the agent-default route never sends an effort, even if config has one', async () => {
  const llm = stubLlm(OK_CHUNKS)
  const deps = depsFor(repo, { getLlm: () => llm, getAgentDefaultModel: () => defaultRoute('agent-p', 'agent-m') })
  // Unpaired provider with an effort: normalizeConfig drops the whole route;
  // resolveRoute also never attaches effort on the agent-default path.
  const config = normalizeConfig({ suggestReasoningEffort: 'high' })
  await runSuggest(deps, config, { sessionId: SID })
  expect(firstCall(llm).provider).toBe('agent-p')
  expect('reasoningEffort' in firstCall(llm)).toBe(false)
})

it('normalizeConfig keeps effort only on a complete provider/model pair', () => {
  const pair = normalizeConfig({ suggestProvider: 'p', suggestModel: 'm', suggestReasoningEffort: 'low' })
  expect(pair.suggestProvider).toBe('p')
  expect(pair.suggestModel).toBe('m')
  expect(pair.suggestReasoningEffort).toBe('low')
  // Lone provider + effort: whole route dropped, no residual effort.
  const lone = normalizeConfig({ suggestProvider: 'p', suggestReasoningEffort: 'low' })
  expect(lone.suggestProvider).toBe(undefined)
  expect(lone.suggestModel).toBe(undefined)
  expect(lone.suggestReasoningEffort).toBe(undefined)
  // Empty effort on a pair is normalized to absent (omit from the request).
  const blank = normalizeConfig({ suggestProvider: 'p', suggestModel: 'm', suggestReasoningEffort: '' })
  expect(blank.suggestProvider).toBe('p')
  expect(blank.suggestReasoningEffort).toBe(undefined)
})

it('normalizeConfig unwraps volatile refs for the fixed model route', () => {
  // cordis resolveConfig wraps every .volatile() field in a { get() } ref —
  // without unwrapping, the pair check fails and suggest silently uses the
  // session model instead of the configured override.
  const vol = normalizeConfig({
    suggestProvider: { get: () => 'vp' },
    suggestModel: { get: () => 'vm' },
    suggestReasoningEffort: { get: () => 'high' },
  })
  expect(vol.suggestProvider).toBe('vp')
  expect(vol.suggestModel).toBe('vm')
  expect(vol.suggestReasoningEffort).toBe('high')
  // Empty volatile string is still "absent".
  const empty = normalizeConfig({
    suggestProvider: { get: () => 'vp' },
    suggestModel: { get: () => '' },
    suggestReasoningEffort: { get: () => 'low' },
  })
  expect(empty.suggestProvider).toBe(undefined)
  expect(empty.suggestModel).toBe(undefined)
  expect(empty.suggestReasoningEffort).toBe(undefined)
})

it('timeout: a stream that never finishes maps to llm-error', async () => {
  const llm = stubLlm([], { onSignalAbort: true, streamError: new Error('aborted by signal') })
  const deps = depsFor(repo, { getLlm: () => llm, getAgentDefaultModel: () => defaultRoute() })
  const config = { ...DEFAULT_CONFIG, suggestTimeoutMs: 60 }
  const res = await runSuggest(deps, config, { sessionId: SID })
  expect(res.ok).toBe(false)
  if (!res.ok) {
    expect(res.error.code).toBe('llm-error')
    expect(res.error.message ?? '').toMatch(/timed out/)
  }
})

it('suggest defaults: 200 KiB diff budget, 4096 output tokens, 15 s timeout', () => {
  // The output default mirrors dsh-base session-title-llm (maxOutputTokens
  // 4096): reasoning a model cannot switch off counts against it.
  expect(DEFAULT_CONFIG.suggestMaxBytes).toBe(200 * 1024)
  expect(DEFAULT_CONFIG.suggestMaxOutputTokens).toBe(4096)
  expect(DEFAULT_CONFIG.suggestTimeoutMs).toBe(15000)
})

it('normalizeConfig clamps suggest limits to their ranges', () => {
  const base = normalizeConfig({})
  expect(base.suggestMaxBytes).toBe(200 * 1024)
  expect(base.suggestMaxOutputTokens).toBe(4096)
  expect(base.suggestTimeoutMs).toBe(15000)
  // Legal but out-of-range values clamp to the boundary (a typed 999999
  // becomes 512 KiB instead of silently falling back to the default).
  expect(normalizeConfig({ suggestMaxBytes: 8 * 1024 }).suggestMaxBytes).toBe(16 * 1024)
  expect(normalizeConfig({ suggestMaxBytes: 4 * 1024 * 1024 }).suggestMaxBytes).toBe(512 * 1024)
  expect(normalizeConfig({ suggestMaxOutputTokens: 10 }).suggestMaxOutputTokens).toBe(256)
  expect(normalizeConfig({ suggestMaxOutputTokens: 999999 }).suggestMaxOutputTokens).toBe(16384)
  expect(normalizeConfig({ suggestTimeoutMs: 100 }).suggestTimeoutMs).toBe(5000)
  expect(normalizeConfig({ suggestTimeoutMs: 9999999 }).suggestTimeoutMs).toBe(120000)
  // Fractional floors; non-numeric falls back to the default.
  expect(normalizeConfig({ suggestMaxOutputTokens: 2048.9 }).suggestMaxOutputTokens).toBe(2048)
  expect(normalizeConfig({ suggestMaxBytes: 'bogus' }).suggestMaxBytes).toBe(200 * 1024)
  expect(normalizeConfig({ suggestTimeoutMs: null }).suggestTimeoutMs).toBe(15000)
  // In-range values pass through untouched.
  const kept = normalizeConfig({ suggestMaxBytes: 64 * 1024, suggestMaxOutputTokens: 1024, suggestTimeoutMs: 30000 })
  expect(kept.suggestMaxBytes).toBe(64 * 1024)
  expect(kept.suggestMaxOutputTokens).toBe(1024)
  expect(kept.suggestTimeoutMs).toBe(30000)
})

it('normalizeConfig unwraps volatile refs for the suggest limits', () => {
  // cordis resolveConfig wraps every .volatile() field in a { get() } ref —
  // the shape rawConfig actually carries in production. Without the unwrap
  // (readBool's unwrapVolatile), a live-edited value silently falls back to
  // the default while the settings form echoes the written value.
  expect(normalizeConfig({ suggestMaxBytes: { get: () => 98304 } }).suggestMaxBytes).toBe(98304)
  expect(normalizeConfig({ suggestMaxOutputTokens: { get: () => 2048 } }).suggestMaxOutputTokens).toBe(2048)
  expect(normalizeConfig({ suggestTimeoutMs: { get: () => 45000 } }).suggestTimeoutMs).toBe(45000)
  // The unwrap runs before the range check: a ref to an out-of-range value
  // clamps to the boundary rather than falling back to the default.
  expect(normalizeConfig({ suggestMaxBytes: { get: () => 4 * 1024 * 1024 } }).suggestMaxBytes).toBe(512 * 1024)
  // A ref yielding a non-number still falls back to the default.
  expect(normalizeConfig({ suggestMaxOutputTokens: { get: () => 'nope' } }).suggestMaxOutputTokens).toBe(4096)
})

it('normalizeConfig reads the suggest language, unwrapping volatile refs', () => {
  expect(DEFAULT_CONFIG.suggestLanguage).toBe('auto')
  expect([...SUGGEST_LANGUAGES]).toEqual(['auto', 'zh', 'en'])
  expect(normalizeConfig({}).suggestLanguage).toBe('auto')
  expect(normalizeConfig({ suggestLanguage: 'zh' }).suggestLanguage).toBe('zh')
  expect(normalizeConfig({ suggestLanguage: 'en' }).suggestLanguage).toBe('en')
  // resolveConfig wraps every .volatile() field in a `{ get() }` ref.
  expect(normalizeConfig({ suggestLanguage: { get: () => 'zh' } }).suggestLanguage).toBe('zh')
  // An unknown value (hand-edited profile, or one from a newer version) falls
  // back to the default rather than reaching the prompt.
  expect(normalizeConfig({ suggestLanguage: 'fr' }).suggestLanguage).toBe('auto')
  expect(normalizeConfig({ suggestLanguage: 42 }).suggestLanguage).toBe('auto')
  expect(normalizeConfig({ suggestLanguage: null }).suggestLanguage).toBe('auto')
})

it('suggest limit display units divide exactly', () => {
  // The client form derives its display units (KiB / seconds) from these
  // host-unit constants; a non-multiple would make the derived range disagree
  // with what normalizeConfig enforces.
  expect(SUGGEST_LIMITS.maxBytes.min % 1024).toBe(0)
  expect(SUGGEST_LIMITS.maxBytes.max % 1024).toBe(0)
  expect(SUGGEST_LIMITS.timeoutMs.min % 1000).toBe(0)
  expect(SUGGEST_LIMITS.timeoutMs.max % 1000).toBe(0)
})

it('compactLongLines folds minified lines but keeps the diff skeleton', () => {
  const input = [
    'diff --git a/lib/client.js b/lib/client.js',
    '@@ -1 +1 @@',
    '+const x=1',
    '+' + 'y'.repeat(5000),
    '-short',
    ' context',
  ].join('\n') + '\n'
  const out = compactLongLines(input)
  const lines = out.text.split('\n')
  expect(out.folded).toBe(1)
  expect(lines.length, 'line count is preserved').toBe(input.split('\n').length)
  expect(lines[2]).toBe('+const x=1')
  expect(lines[3]).toBe('+\u2026 [long line: 5001 chars omitted]')
  expect(lines[4]).toBe('-short')
  expect(compactLongLines('a\nb').folded).toBe(0)
  expect(compactLongLines('x'.repeat(LONG_LINE_MAX_CHARS)).folded, 'a line at the cap is left alone').toBe(0)
  const cjk = compactLongLines('+' + '中'.repeat(LONG_LINE_MAX_CHARS))
  expect(cjk.folded, 'wide characters count by character, not byte').toBe(1)
  expect(cjk.text).toMatch(/^\+\u2026 \[long line: 401 chars omitted\]$/)
  // Structural lines stay byte-exact: folding them would erase the hunk
  // coordinates / file identity the model needs to place the change.
  const hunk = '@@ -1,3 +1,3 @@ ' + 'f'.repeat(500)
  const header = `diff --git a/${'p'.repeat(500)} b/${'p'.repeat(500)}`
  const structural = compactLongLines(`${hunk}\n${header}\n+${'x'.repeat(500)}`)
  expect(structural.folded, 'only the content line folds').toBe(1)
  expect(structural.text.split('\n')[0]).toBe(hunk)
  expect(structural.text.split('\n')[1]).toBe(header)
})

it('long minified lines are folded before the budget instead of truncated out', async () => {
  const longRepo = mkdtempSync(join(tmpdir(), 'gp-suggest-long-'))
  try {
    await runGit(longRepo, ['init', '-q'])
    await runGit(longRepo, ['config', 'user.email', 't@t.co'])
    await runGit(longRepo, ['config', 'user.name', 'Tester'])
    writeFileSync(join(longRepo, 'lib.js'), 'export const x = 1\n')
    await runGit(longRepo, ['add', 'lib.js'])
    await runGit(longRepo, ['commit', '-qm', 'feat: add lib.js'])
    // The build rewrites the bundle as one enormous line.
    writeFileSync(join(longRepo, 'lib.js'), 'export const x=1;' + 'y'.repeat(5000) + '\n')
    // An untracked file with a long line is folded the same way.
    writeFileSync(join(longRepo, 'bundle.min.js'), 'z'.repeat(4000) + '\n')
    const llm = stubLlm(OK_CHUNKS)
    const deps = depsFor(longRepo, { getLlm: () => llm, getAgentDefaultModel: () => defaultRoute() })
    // A real budget (1 KiB) keeps the ordering under test: if truncation ran
    // before folding, the 9 KB of minified lines would leave only a header and
    // `truncated` would be set. The folded prompt fits with room for the
    // untracked chunk, so every marker below must survive.
    const res = await runSuggest(deps, { ...DEFAULT_CONFIG, suggestMaxBytes: 1024 }, { sessionId: SID })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.value.truncated, 'folding is not a budget truncation').toBe(undefined)
    const frame = frameOf(firstCall(llm))
    expect(frame.diff, 'the folded diff fits the budget').not.toMatch(/\[diff truncated\]/)
    expect(frame.diff).toMatch(/\+\u2026 \[long line: \d+ chars omitted\]/)
    expect(frame.diff).toMatch(/\+\u2026 \[long line: \d+ chars omitted\][\s\S]*\+\u2026 \[long line: \d+ chars omitted\]/)
    expect(frame.diff).not.toMatch(/y{1000}/)
    expect(frame.diff).not.toMatch(/z{1000}/)
    expect(frame.diff.length < 5000, 'the prompt diff stays small').toBeTruthy()
  } finally {
    rmSync(longRepo, { recursive: true, force: true })
  }
})

it('a lossy change list with nothing left to describe never reaches the model', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-suggest-lossy-empty-'))
  try {
    await runGit(dir, ['init', '-q'])
    const llm = stubLlm([])
    const base = createGitRunner(subprocess, DEFAULT_CONFIG.timeoutMs, DEFAULT_CONFIG.maxBytes)
    const deps = depsFor(dir, {
      getLlm: () => llm, getAgentDefaultModel: () => defaultRoute(),
      run: { run: async (argv, opts) => {
        const res = await base.run(argv, opts)
        // Status whose tail says nothing: lossy and empty — an unreadable change
        // list is not "no changes", and it is not a prompt either.
        return argv[1] === 'status' ? { ...res, stdout: '', stdoutLossy: true } : res
      } },
    })
    const res = await runSuggest(deps, DEFAULT_CONFIG, { sessionId: SID })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error.code).toBe('git-error')
    expect(llm.calls.length, 'no model call when the input is unknown').toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
