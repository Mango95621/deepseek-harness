/**
 * Unit: the GitRunner env contract — GIT_LITERAL_PATHSPECS is injected only for
 * the whitelisted subcommands that receive a work-tree path list after `--`.
 * A glob metacharacter in a work-tree name (`app/[id].tsx`) must stay literal
 * for those commands, while pathspec consumers (`check-ignore`, `stash push`)
 * must never see the flag: it makes them go fatal.
 */
import { expect, it, vi } from 'vitest'

import { createGitRunner } from '../src/host/index.ts'
import { FILE_COPY_MAX_BYTES } from '../src/types.ts'
import type { GitRunner, SubprocessLike } from '../src/host/git.ts'
import { collectMode } from './subprocess-double.ts'

type SpawnSpec = Parameters<SubprocessLike['spawn']>[0]
type SpawnHandle = ReturnType<SubprocessLike['spawn']>

/** Recording fake subprocess: captures each spawn spec, answers empty output. */
function recordingSubprocess(): { specs: SpawnSpec[]; spawn (spec: SpawnSpec): SpawnHandle } {
  const specs: SpawnSpec[] = []
  return {
    specs,
    spawn(spec: SpawnSpec) {
      specs.push(spec)
      const output = { readFrom: () => ({ text: '', lossy: false, nextOffset: 0 }) }
      return {
        done: Promise.resolve({ exitCode: 0, signal: null }),
        collected: { stdout: output, stderr: output },
      }
    },
  }
}

const runner = (subprocess: SubprocessLike): GitRunner => createGitRunner(subprocess, 5000, 1024)

async function envFor(argv: string[], opts: Omit<Parameters<GitRunner['run']>[1], 'cwd'> = {}): Promise<NodeJS.ProcessEnv> {
  const subprocess = recordingSubprocess()
  await runner(subprocess).run(argv, { cwd: '/repo', ...opts })
  expect(subprocess.specs.length, `one spawn for ${argv.join(' ')}`).toBe(1)
  return subprocess.specs[0]!.env!
}

it('a whitelisted subcommand with a -- path list runs literal', async () => {
  const env = await envFor(['git', 'diff', '--', 'app/[id].tsx'])
  expect(env.GIT_LITERAL_PATHSPECS).toBe('1')
})

it('mutating whitelisted subcommands run literal too', async () => {
  for (const argv of [
    ['git', 'restore', '--', 'app/[id].tsx'],
    ['git', 'rm', '--cached', '--', 'app/[id].tsx'],
    ['git', 'update-index', '--add', '--', 'app/[id].tsx'],
  ]) {
    expect((await envFor(argv)).GIT_LITERAL_PATHSPECS, argv.join(' ')).toBe('1')
  }
})

it('pathspec consumers keep expansion even after a --', async () => {
  for (const argv of [
    ['git', 'check-ignore', '--', 'app/[id].tsx'],
    ['git', 'stash', 'push', '-u', '--', 'app/[id].tsx'],
  ]) {
    expect((await envFor(argv)).GIT_LITERAL_PATHSPECS, argv.join(' ')).toBe(undefined)
  }
})

it('pattern-composing subcommands pin the default expansion on', async () => {
  // The history search builds `:(top,icase)*<escaped>*`, whose meaning depends on
  // git's default wildmatch. Leaving these unset would inherit a GIT_*PATHSPECS
  // setting from the shell and turn a correct pattern into an empty result.
  for (const argv of [
    ['git', 'log', '--oneline', '--'],
    ['git', 'rev-list', 'HEAD', '--'],
    ['git', 'log', '--format=%H'],
  ]) {
    const env = await envFor(argv)
    expect(env.GIT_LITERAL_PATHSPECS, argv.join(' ')).toBe('0')
    expect(env.GIT_NOGLOB_PATHSPECS, argv.join(' ')).toBe('0')
    expect(env.GIT_GLOB_PATHSPECS, argv.join(' ')).toBe('0')
  }
})

it('a whitelisted subcommand without -- keeps the default expansion', async () => {
  const env = await envFor(['git', 'diff', 'HEAD'])
  expect(env.GIT_LITERAL_PATHSPECS).toBe(undefined)
})

it('the prompt and optional-locks env is always on', async () => {
  const env = await envFor(['git', 'status', '--porcelain=v1', '-z'])
  expect(env.GIT_TERMINAL_PROMPT).toBe('0')
  expect(env.GIT_OPTIONAL_LOCKS).toBe('0')
})

it('caller-supplied env overrides the pinned pathspec mode', async () => {
  // opts.env spreads last, so a caller can still force a mode the runner pins.
  const env = await envFor(['git', 'log', '--format=%H'], { env: { GIT_LITERAL_PATHSPECS: '1' } })
  expect(env.GIT_LITERAL_PATHSPECS).toBe('1')
})

it('a per-run collect ceiling can be raised for one read and is clamped', async () => {
  // The commit file view promises the shared copy envelope even when the
  // profile's maxBytes is lower; only that read may opt into the wider collect.
  const subprocess = recordingSubprocess()
  await runner(subprocess).run(['git', 'cat-file', 'blob', 'HEAD:a.txt'], {
    cwd: '/repo',
    collectMaxBytes: 4096,
  })
  const stdio = subprocess.specs[0]!.stdio
  const stdout = collectMode(stdio.stdout, 'stdout')
  const stderr = collectMode(stdio.stderr, 'stderr')
  expect(stdout.maxBytes, 'stdout uses the per-run ceiling').toBe(4096)
  expect(stderr.maxBytes, 'stderr keeps the configured ceiling').toBe(1024)
  expect('collect' in stdout, 'host output mode is flat').toBe(false)
  expect('collect' in stderr, 'host output mode is flat').toBe(false)
  expect(stdout, 'stdout keeps the configured 16x complete spill budget').toEqual({ maxBytes: 4096, spill: { maxBytes: 1024 * 16 } })
  expect(stderr, 'stderr never requests an unused spill artifact').toEqual({ maxBytes: 1024 })

  const huge = recordingSubprocess()
  await runner(huge).run(['git', 'cat-file', 'blob', 'HEAD:a.txt'], {
    cwd: '/repo',
    collectMaxBytes: 64 * 1024 * 1024,
  })
  const cap = collectMode(huge.specs[0]!.stdio.stdout, 'stdout').maxBytes
  expect(cap <= FILE_COPY_MAX_BYTES + 64 * 1024, `an arbitrary request is clamped (${cap})`).toBeTruthy()
})

it('pre-aborted spawn is classified as cancellation, not a spawn failure', async () => {
  const controller = new AbortController()
  controller.abort()
  const subprocess: SubprocessLike = {
    spawn(spec) {
      expect(spec.signal!.aborted).toBe(true)
      const error = new Error('aborted before spawn')
      error.name = 'AbortError'
      throw error
    },
  }
  expect(await runner(subprocess).run(['git', 'status'], { cwd: '/repo', signal: controller.signal })).toEqual({
    exitCode: null, stdout: '', stderr: '', timedOut: false, cancelled: true, stdoutLossy: false,
  })
})

it('non-aborted synchronous spawn failures still reject', async () => {
  const error = new Error('missing executable')
  const subprocess: SubprocessLike = { spawn() { throw error } }
  await expect(runner(subprocess).run(['git', 'status'], { cwd: '/repo' })).rejects.toSatisfy(actual => actual === error)
})

it('caller cancellation of done preserves cancellation classification', async () => {
  const controller = new AbortController()
  const subprocess: SubprocessLike = {
    spawn(spec) {
      return { done: new Promise<never>((_, reject) => {
        spec.signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      }), collected: {} }
    },
  }
  const running = runner(subprocess).run(['git', 'status'], { cwd: '/repo', signal: controller.signal })
  controller.abort()
  const result = await running
  expect(result.cancelled).toBe(true)
  expect(result.timedOut).toBe(false)
})

it('timeout retains precedence when caller and runner signals both abort', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout'] })
  const controller = new AbortController()
  let rejectDone: ((reason?: unknown) => void) | undefined
  const subprocess: SubprocessLike = {
    spawn() { return { done: new Promise<never>((_, reject) => { rejectDone = reject }), collected: {} } },
  }
  const running = createGitRunner(subprocess, 20, 4).run(['git', 'status'], { cwd: '/repo', signal: controller.signal })
  controller.abort()
  vi.advanceTimersByTime(20)
  rejectDone!(new Error('aborted'))
  const result = await running
  expect(result.cancelled).toBe(false)
  expect(result.timedOut).toBe(true)
})
