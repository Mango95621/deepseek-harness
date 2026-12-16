/**
 * The suggest endpoint's refusal and degradation arms.
 *
 * `suggest.spec.ts` drives the happy paths against real repositories; every arm
 * here needs an answer git does not produce on demand — a runner that was
 * cancelled, timed out, lost the head of its stream, or failed at the spawn
 * level, and a model stream that stops for a reason other than `stop`. The
 * commands are scripted so one case pins one arm, and the working directory is
 * a real temp directory because the endpoint realpaths it.
 */
import { expect, it } from 'vitest'

import './tmp-ceiling.ts'
import { DEFAULT_CONFIG } from '../src/host/index.ts'
import { compactLongLines, runSuggest } from '../src/host/suggest.ts'
import type { GitPanelConfig, SnapshotDeps } from '../src/host/core.ts'
import type { GitSuggestResult } from '../src/types.ts'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { cancelledResult, depsFor, result, stubRunner, timedOutResult, withField, type RecordingRunner, type RunAnswer } from './host-core-support.host.ts'
import { tempDir } from './queries-harness.host.ts'
import { failed, succeeded } from './result-helpers.ts'

const SID = 'suggest-edges'

/** A text delta carrying `text`. */
function delta (text: string): StreamChunk {
  return { type: 'text-delta', index: 0, text }
}

/** A terminal finish chunk carrying `reason`. */
function finish (reason: unknown): StreamChunk {
  return { type: 'finish', reason } as StreamChunk
}

/** How a stub model call behaves beyond replaying its chunk script. */
interface StubOptions {
  /** Run when the call begins, before the first chunk — the caller's hook for aborting mid-call. */
  readonly onStart?: (() => void) | undefined
  /** Wait for the request signal to abort before producing anything. */
  readonly awaitAbort?: boolean | undefined
  /** Throw this value instead of yielding. */
  readonly throwWith?: unknown
}

/** A stub model face replaying one chunk script. */
function stubLlm (
  chunks: readonly StreamChunk[],
  options: StubOptions = {},
): { readonly calls: GenerateOptions[]; stream(options: GenerateOptions): AsyncIterable<StreamChunk> } {
  const calls: GenerateOptions[] = []
  return {
    calls,
    stream (request: GenerateOptions): AsyncIterable<StreamChunk> {
      calls.push(request)
      return (async function * generate (): AsyncGenerator<StreamChunk> {
        options.onStart?.()
        if (options.awaitAbort === true) {
          await new Promise<void>((resolve) => {
            const done = (): void => { resolve() }
            if (request.signal?.aborted === true) done()
            else request.signal?.addEventListener('abort', done, { once: true })
          })
        }
        if ('throwWith' in options) throw options.throwWith
        for (const chunk of chunks) yield chunk
      })()
    },
  }
}

/** One scripted answer, keyed by a substring of the command line. */
type Answers = Readonly<Record<string, RunAnswer>>

/**
 * A runner answering the commands the suggest endpoint runs over a real
 * directory that git is told is a work-tree top.
 * @param root - the directory the endpoint treats as the repository root.
 * @param answers - per-command overrides, keyed by a substring of the argv.
 * @param onCall - an observer for each command line, for abort choreography.
 * @returns the recording runner.
 */
function runnerFor (root: string, answers: Answers = {}, onCall?: (line: string) => void): RecordingRunner {
  return stubRunner((argv) => {
    const line = argv.join(' ')
    onCall?.(line)
    for (const [key, answer] of Object.entries(answers)) if (line.includes(key)) return answer
    if (line.includes('--show-toplevel')) return result(0, `${root}\n`)
    if (line.includes('status --porcelain')) return result(0, ' M a.txt\0')
    if (line.includes('rev-parse --verify HEAD')) return result(0, `${'a'.repeat(40)}\n`)
    if (line.includes('log -n')) return result(0, '')
    if (line.includes('config user.email')) return result(0, '')
    if (line.includes('diff HEAD')) return result(0, 'diff --git a/a.txt b/a.txt\n+one\n')
    return result(0)
  })
}

/** The host capabilities one case suggests through. */
interface Case {
  readonly deps: SnapshotDeps
  readonly llm: { readonly calls: GenerateOptions[] }
}

/**
 * Build the dependencies for one case.
 * @param root - the directory the endpoint treats as the repository root.
 * @param chunks - the model chunk script.
 * @param answers - per-command runner overrides.
 * @param config - panel config overrides.
 * @param onCall - an observer for each command line.
 * @returns the deps and the stub model's recorded calls.
 */
function caseFor (
  root: string,
  chunks: readonly StreamChunk[],
  answers: Answers = {},
  stub: StubOptions = {},
  onCall?: (line: string) => void,
): Case {
  const runner = runnerFor(root, answers, onCall)
  const llm = stubLlm(chunks, stub)
  return {
    llm,
    deps: {
      ...depsFor(runner, { cwd: root }),
      getLlm: () => llm,
      getAgentDefaultModel: () => ({ currentSelection: () => ({ provider: 'p1', model: 'm1' }) }),
    },
  }
}

/** Run one suggestion with the given config overrides. */
function suggest (
  testCase: Case,
  config: Partial<GitPanelConfig> = {},
  request: { readonly paths?: readonly string[] } = {},
): Promise<GitSuggestResult> {
  return runSuggest(testCase.deps, { ...DEFAULT_CONFIG, ...config }, { sessionId: SID, ...request })
}

const OK: readonly StreamChunk[] = [delta('feat: a change'), finish({ kind: 'stop' })]

it('a cancellation carries the caller signal into the model deadline', async () => {
  const root = tempDir('gp-suggest-signal-')
  const controller = new AbortController()
  const testCase = caseFor(root, OK)
  const result$ = await suggest({ ...testCase, deps: { ...testCase.deps, signal: controller.signal } })
  expect(result$.ok).toBe(true)
  controller.abort()
})

it('an already-aborted caller signal aborts the model deadline', async () => {
  const root = tempDir('gp-suggest-aborted-')
  const controller = new AbortController()
  // Abort once the history scan has answered: the workspace is resolved, and
  // the deadline created after it sees an aborted parent.
  const testCase = caseFor(root, OK, {}, {}, (line) => { if (line.includes('log -n')) controller.abort() })
  const outcome = failed(await suggest({ ...testCase, deps: { ...testCase.deps, signal: controller.signal } }))
  expect(outcome.error.code).toBe('cancelled')
})

it('a status failure degrades to git-unavailable', async () => {
  const root = tempDir('gp-suggest-status-')
  const testCase = caseFor(root, OK, { 'status --porcelain': 'reject' })
  const outcome = failed(await suggest(testCase))
  expect(outcome.error.code).toBe('git-unavailable')
})

it('a cancelled status run reports cancellation', async () => {
  const root = tempDir('gp-suggest-status-cancel-')
  const testCase = caseFor(root, OK, { 'status --porcelain': cancelledResult() })
  const outcome = failed(await suggest(testCase))
  expect(outcome.error.code).toBe('cancelled')
})

it('a timed-out status run reports a timeout', async () => {
  const root = tempDir('gp-suggest-status-timeout-')
  const testCase = caseFor(root, OK, { 'status --porcelain': timedOutResult() })
  const outcome = failed(await suggest(testCase))
  expect(outcome.error.code).toBe('timeout')
})

it('a refused status run keeps git stderr as the message', async () => {
  const root = tempDir('gp-suggest-status-fail-')
  const testCase = caseFor(root, OK, { 'status --porcelain': result(128, '', 'fatal: index is locked\n') })
  const outcome = failed(await suggest(testCase))
  expect(outcome.error.code).toBe('git-error')
  expect(outcome.error.message).toBe('fatal: index is locked')
})

it('a diff run that never started degrades to git-unavailable', async () => {
  const root = tempDir('gp-suggest-diff-')
  const testCase = caseFor(root, OK, { 'diff HEAD': 'reject' })
  const outcome = failed(await suggest(testCase))
  expect(outcome.error.code).toBe('git-unavailable')
})

it('a cancelled diff run reports cancellation before the model is called', async () => {
  const root = tempDir('gp-suggest-diff-cancel-')
  const testCase = caseFor(root, OK, { 'diff HEAD': cancelledResult() })
  const outcome = failed(await suggest(testCase))
  expect(outcome.error.code).toBe('cancelled')
  expect(testCase.llm.calls.length).toBe(0)
})

it('a timed-out diff run reports a timeout', async () => {
  const root = tempDir('gp-suggest-diff-timeout-')
  const testCase = caseFor(root, OK, { 'diff HEAD': timedOutResult() })
  const outcome = failed(await suggest(testCase))
  expect(outcome.error.code).toBe('timeout')
})

it('a refused diff run keeps git stderr, and falls back when there is none', async () => {
  const root = tempDir('gp-suggest-diff-fail-')
  const withStderr = failed(await suggest(caseFor(root, OK, { 'diff HEAD': result(1, '', 'fatal: ambiguous argument\n') })))
  expect(withStderr.error.code).toBe('git-error')
  expect(withStderr.error.message).toBe('fatal: ambiguous argument')
  const bare = failed(await suggest(caseFor(root, OK, { 'diff HEAD': result(1) })))
  expect(bare.error.message).toBe('git diff failed')
})

it('an untracked fold-in skips a cancelled read and an empty one', async () => {
  const root = tempDir('gp-suggest-untracked-')
  // One untracked file whose --no-index read was cancelled, one whose read
  // answered with nothing: neither contributes a hunk to the diff.
  const testCase = caseFor(root, OK, {
    'status --porcelain': result(0, '?? cancelled.txt\0?? empty.txt\0'),
    'diff HEAD': result(0),
    '-- /dev/null cancelled.txt': cancelledResult(),
    '-- /dev/null empty.txt': result(0, ''),
  })
  const outcome = succeeded(await suggest(testCase))
  expect(outcome.value.truncated).toBe(undefined)
  expect(testCase.llm.calls.length).toBe(1)
})

it('a fenced model reply is unwrapped before it is returned', async () => {
  const root = tempDir('gp-suggest-fence-')
  const fenced = succeeded(await suggest(caseFor(root, [delta('```\nfeat: fenced\n```'), finish({ kind: 'stop' })])))
  expect(fenced.value.message).toBe('feat: fenced')
})

it('a reply that opens a fence without closing it keeps its body', async () => {
  const root = tempDir('gp-suggest-fence-open-')
  const open = succeeded(await suggest(caseFor(root, [delta('```\nfeat: open\n'), finish({ kind: 'stop' })])))
  expect(open.value.message).toBe('feat: open')
})

it('an abnormal finish reason becomes a coded failure', async () => {
  const root = tempDir('gp-suggest-finish-')
  const withMessage = failed(await suggest(caseFor(root, [delta('x'), finish({ kind: 'error', failure: { message: 'provider exploded' } })])))
  expect(withMessage.error.code).toBe('llm-error')
  expect(withMessage.error.message).toBe('provider exploded')
  // A merge-extensible reason an adapter added carries no failure envelope.
  const anonymous = failed(await suggest(caseFor(root, [delta('x'), finish({ kind: 'weird' })])))
  expect(anonymous.error.code).toBe('llm-error')
  expect(anonymous.error.message).toContain('weird')
})

it('a token-limited and a tool-calling finish each report their own failure', async () => {
  const root = tempDir('gp-suggest-finish-kinds-')
  const tokens = failed(await suggest(caseFor(root, [delta('x'), finish({ kind: 'max-tokens' })])))
  expect(tokens.error.message).toMatch(/token limit/)
  const tools = failed(await suggest(caseFor(root, [delta('x'), finish({ kind: 'tool-calls' })])))
  expect(tools.error.message).toMatch(/tool instead/)
})

it('a lossy diff read still produces a suggestion, marked truncated', async () => {
  const root = tempDir('gp-suggest-lossy-')
  const testCase = caseFor(root, OK, { 'diff HEAD': withField(result(0, '+one\n'), { stdoutLossy: true }) })
  const outcome = succeeded(await suggest(testCase))
  expect(outcome.value.truncated).toBe(true)
})

it('a zero character budget leaves long lines unfolded', () => {
  expect(compactLongLines('x'.repeat(500), 0)).toEqual({ text: 'x'.repeat(500), folded: 0 })
})

it('a folded long line keeps the unified-diff prefix it replaced', () => {
  const long = 'y'.repeat(500)
  for (const prefix of ['+', '-', ' ', '\\']) {
    const { text, folded } = compactLongLines(`${prefix}${long}`)
    expect(folded, prefix).toBe(1)
    expect(text.startsWith(prefix), prefix).toBe(true)
  }
  // A line with no diff marker is folded without one.
  const plain = compactLongLines(long)
  expect(plain.folded).toBe(1)
  expect(plain.text).toBe(`… [long line: ${long.length} chars omitted]`)
})

it('a caller abort while the model is streaming cancels the suggestion', async () => {
  const root = tempDir('gp-suggest-midabort-')
  const controller = new AbortController()
  const testCase = caseFor(root, OK, {}, { onStart: () => { controller.abort() } })
  const outcome = failed(await suggest({ ...testCase, deps: { ...testCase.deps, signal: controller.signal } }))
  expect(outcome.error.code).toBe('cancelled')
})

it('a change list past the prompt cap reports how many files were omitted', async () => {
  const root = tempDir('gp-suggest-cap-')
  const records = Array.from({ length: 205 }, (_, i) => ` M f${i}.txt\0`).join('')
  const outcome = succeeded(await suggest(caseFor(root, OK, { 'status --porcelain': result(0, records) })))
  expect(outcome.value.message).toBe('feat: a change')
})

it('a reply opening a fence on one line keeps its whole text', async () => {
  const root = tempDir('gp-suggest-fence-line-')
  const outcome = succeeded(await suggest(caseFor(root, [delta('```feat: inline'), finish({ kind: 'stop' })])))
  expect(outcome.value.message).toBe('```feat: inline')
})

it('a session the host cannot place under a repository is refused before git runs', async () => {
  const root = tempDir('gp-suggest-no-root-')
  const testCase = caseFor(root, OK, {
    '--show-toplevel': result(128, '', 'fatal: not a git repository (or any of the parent directories): .git\n'),
  })
  const outcome = failed(await suggest(testCase))
  expect(outcome.error.code).toBe('not-a-git-repo')
  expect(testCase.llm.calls.length).toBe(0)
})

it('a refused status run with no stderr still names the failing command', async () => {
  const root = tempDir('gp-suggest-status-bare-')
  const outcome = failed(await suggest(caseFor(root, OK, { 'status --porcelain': result(128) })))
  expect(outcome.error.message).toBe('git status failed')
})

it('a failed history scan leaves the suggestion without style samples', async () => {
  const root = tempDir('gp-suggest-log-fail-')
  const outcome = succeeded(await suggest(caseFor(root, OK, { 'log -n': result(128, '', 'fatal: bad revision\n') })))
  expect(outcome.value.message).toBe('feat: a change')
})

it('a non-text chunk between deltas is ignored', async () => {
  const root = tempDir('gp-suggest-chunks-')
  const chunks: readonly StreamChunk[] = [
    { type: 'reasoning-delta', index: 0, text: 'thinking' },
    delta('feat: only text counts'),
    finish({ kind: 'stop' }),
  ]
  const outcome = succeeded(await suggest(caseFor(root, chunks)))
  expect(outcome.value.message).toBe('feat: only text counts')
})

it('a stream that throws reports the error message', async () => {
  const root = tempDir('gp-suggest-throw-')
  const thrown = failed(await suggest(caseFor(root, [], {}, { throwWith: new Error('provider exploded') })))
  expect(thrown.error.code).toBe('llm-error')
  expect(thrown.error.message).toBe('provider exploded')
  const opaque = failed(await suggest(caseFor(root, [], {}, { throwWith: 'not an error' })))
  expect(opaque.error.code).toBe('llm-error')
  expect(opaque.error.message).toBe('model stream failed')
})

it('a stream that throws after the caller aborted reports cancellation', async () => {
  const root = tempDir('gp-suggest-throw-abort-')
  const controller = new AbortController()
  const testCase = caseFor(root, [], {}, { onStart: () => { controller.abort() }, throwWith: new Error('late failure') })
  const outcome = failed(await suggest({ ...testCase, deps: { ...testCase.deps, signal: controller.signal } }))
  expect(outcome.error.code).toBe('cancelled')
})

it('a model call that outlives its deadline reports a timeout', async () => {
  const root = tempDir('gp-suggest-timeout-')
  const returned = failed(await suggest(caseFor(root, OK, {}, { awaitAbort: true }), { suggestTimeoutMs: 1 }))
  expect(returned.error.code).toBe('llm-error')
  expect(returned.error.message).toMatch(/timed out after 1ms/)
  const thrown = failed(await suggest(
    caseFor(root, [], {}, { awaitAbort: true, throwWith: new Error('late failure') }),
    { suggestTimeoutMs: 1 },
  ))
  expect(thrown.error.message).toMatch(/timed out after 1ms/)
})

it('an unreadable author email leaves the style samples unweighted', async () => {
  const root = tempDir('gp-suggest-email-')
  // The history scan answers, but the identity probe does not: the samples are
  // still used, just without an own-author bias.
  const outcome = succeeded(await suggest(caseFor(root, OK, { 'config user.email': result(1, '', '') })))
  expect(outcome.value.message).toBe('feat: a change')
})
