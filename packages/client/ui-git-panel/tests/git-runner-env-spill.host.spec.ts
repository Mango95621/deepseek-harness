/**
 * The environment the git runner pins, and how it resolves a read that spilled.
 *
 * Every command runs through one runner, so the environment it derives from the
 * argv is the only thing standing between an inherited `GIT_LITERAL_PATHSPECS`
 * and a pathspec that silently matches nothing (or matches too much). The
 * subprocess double here records the spawn spec instead of running git, and
 * scripts the collected reader so both spill outcomes are reachable.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, expect, it } from 'vitest'
import { createGitRunner, type SubprocessLike } from '../src/host/git.ts'
import { tailReader } from './subprocess-double.ts'
import type { SubprocessOutputReader } from '@deepseek-ai/dsh-subprocess'

const dirs: string[] = []

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

/** One recorded spawn, plus the handle the runner is handed back. */
interface Recorded {
  readonly argv: readonly string[]
  readonly env: Readonly<Record<string, string | undefined>> | undefined
  readonly stdin: unknown
  readonly stdout: { readonly maxBytes?: number; readonly spill?: { readonly maxBytes?: number } } | undefined
}

/** A subprocess service that answers with scripted reads and records the spawn. */
function standIn (script: { stdout?: SubprocessOutputReader; stderr?: SubprocessOutputReader } = {}): {
  readonly seen: Recorded[]
  readonly service: SubprocessLike
} {
  const seen: Recorded[] = []
  return {
    seen,
    service: {
      spawn (spec) {
        const stdout = spec.stdio?.stdout
        seen.push({
          argv: spec.argv ?? [],
          env: spec.env,
          stdin: spec.stdio?.stdin,
          stdout: typeof stdout === 'object' && stdout !== null && 'maxBytes' in stdout ? stdout : undefined,
        })
        return {
          done: Promise.resolve({ exitCode: 0, signal: null }),
          // A case that scripts no reader never reads the stream; the host face
          // still requires one, so it serves an empty retained tail.
          collected: {
            stdout: script.stdout ?? tailReader(() => ({ text: '', lossy: false })),
            stderr: script.stderr ?? tailReader(() => ({ text: '', lossy: false })),
          },
        }
      },
    },
  }
}

/** A reader that always serves one retained tail. */
function reader (text: string, lossy = false, spillPath?: string): SubprocessOutputReader {
  return { readFrom: (from: number) => ({ text, lossy, nextOffset: from, ...(spillPath === undefined ? {} : { spillPath }) }) }
}

/** The env the runner derived for one argv. */
async function envFor (argv: readonly string[], script: Parameters<typeof standIn>[0] = {}): Promise<Recorded['env']> {
  const { seen, service } = standIn(script)
  await createGitRunner(service, 1000, 4096).run(argv, { cwd: process.cwd() })
  return seen[0]!.env
}

it('pins the pathspec expansion mode for the subcommands this panel composes', () => {
  return envFor(['git', 'log', '--oneline']).then((env) => {
    // An inherited GIT_*PATHSPECS setting would change the pattern's meaning;
    // '0' restores git's own default wildmatch for each mode.
    expect(env).toMatchObject({ GIT_LITERAL_PATHSPECS: '0', GIT_NOGLOB_PATHSPECS: '0', GIT_GLOB_PATHSPECS: '0' })
  })
})

it('pins literal pathspecs only for a path list this plugin passes after --', () => {
  return Promise.all([
    envFor(['git', 'diff', '--', 'app/[id].tsx']),
    envFor(['git', 'checkout', 'main', '--']),
    // Without the separator there is no path list, so nothing is pinned.
    envFor(['git', 'diff', 'app/[id].tsx']),
    // check-ignore consumes the pathspec itself and goes fatal under the flag.
    envFor(['git', 'check-ignore', '--', 'x']),
    // Neither set names this subcommand.
    envFor(['git', 'status', '--porcelain']),
    // argv with no subcommand at all.
    envFor(['git']),
  ]).then(([diff, checkout, bare, ignore, status, none]) => {
    expect(diff).toMatchObject({ GIT_LITERAL_PATHSPECS: '1' })
    expect(checkout).toMatchObject({ GIT_LITERAL_PATHSPECS: '1' })
    expect(bare?.GIT_LITERAL_PATHSPECS).toBeUndefined()
    expect(ignore?.GIT_LITERAL_PATHSPECS).toBeUndefined()
    expect(status?.GIT_LITERAL_PATHSPECS).toBeUndefined()
    expect(none?.GIT_LITERAL_PATHSPECS).toBeUndefined()
  })
})

it('reports an absent collected stream as empty output', async () => {
  const { service } = standIn()
  const run = await createGitRunner(service, 1000, 4096).run(['git', 'status'], { cwd: process.cwd() })
  expect(run).toMatchObject({ stdout: '', stderr: '', exitCode: 0, stdoutLossy: false })
})

it('sends stdin only for a command that was given data', async () => {
  const { seen, service } = standIn()
  const runner = createGitRunner(service, 1000, 4096)
  await runner.run(['git', 'update-index', '-z', '--index-info'], { cwd: process.cwd(), stdinData: '100644 abc\tfile\0' })
  await runner.run(['git', 'status'], { cwd: process.cwd() })
  // The temp-index commit feeds a whole index through stdin; every other
  // command runs with stdin closed so git can never wait on a terminal.
  expect(seen[0]!.stdin).toEqual({ data: '100644 abc\tfile\0' })
  expect(seen[1]!.stdin).toBe('ignore')
})

it('keeps a bounded read off the spill path when the caller refuses to spill', async () => {
  // A caller that needs the bytes exactly — a pinned blob read, a file body —
  // asks for no spill store, so a read past the cap is reported lossy rather
  // than answered from a file the caller would have to check.
  const { seen, service } = standIn()
  await createGitRunner(service, 1000, 8192).run(['git', 'cat-file', 'blob', 'abc'], { cwd: process.cwd(), spill: false })
  expect(seen[0]!.stdout?.maxBytes).toBe(8192)
  expect(seen[0]!.stdout?.spill, 'no spill store was requested').toBeUndefined()
})

it('serves the spill file when the in-memory read was lossy', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-runner-spill-'))
  dirs.push(dir)
  const spill = join(dir, 'spill.txt')
  writeFileSync(spill, 'the whole stream')
  const { service } = standIn({ stdout: reader('the tail', true, spill), stderr: reader('') })
  const run = await createGitRunner(service, 1000, 4096).run(['git', 'diff'], { cwd: process.cwd() })
  expect(run.stdout).toBe('the whole stream')
  expect(run.stdoutLossy, 'a recovered read is not lossy').toBe(false)
})

it('marks the read lossy when the spill file cannot be read after all', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-runner-spill-'))
  dirs.push(dir)
  const { service } = standIn({ stdout: reader('the tail', true, join(dir, 'gone.txt')), stderr: reader('') })
  const run = await createGitRunner(service, 1000, 4096).run(['git', 'diff'], { cwd: process.cwd() })
  expect(run.stdout).toBe('the tail')
  expect(run.stdoutLossy).toBe(true)
})
