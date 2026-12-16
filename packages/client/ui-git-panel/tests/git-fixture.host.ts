/**
 * Host half of the shared git test scaffolding: a child_process-backed
 * `subprocess` service matching the host's `SubprocessLike` face, and the
 * configured `GitRunner` the host builds from the same face.
 *
 * Split from `git-fixture.ts` by dependency: this module is the only one that
 * reaches `src/host/`, so it carries the host face's name (`*.host.ts`) and a
 * Client-face spec imports the pure `git-fixture.ts` instead. `runGit` is
 * re-exported so a host-face spec imports the one module its face owns.
 *
 * Repositories are real (temporary directories); only the subprocess service is
 * a stand-in. Callers that create fixtures under a temp dir still import
 * `tmp-ceiling.ts` themselves — this module starts no git process on import.
 */
import { spawn as nodeSpawn } from 'node:child_process'
import type { SubprocessLike, GitRunner } from '../src/host/git.ts'
import { createGitRunner, DEFAULT_CONFIG } from '../src/host/index.ts'
import type { StandInSpawnInput } from './subprocess-double.ts'
import { collectMode, spawnArgv, tailReader } from './subprocess-double.ts'

export { runGit } from './git-fixture.ts'

/**
 * child_process-backed subprocess service matching SubprocessLike.
 * Keeps the same byte-bounded tail as a provider with unavailable spill storage.
 * Full spill recovery is exercised separately against the pinned real providers.
 *
 * The reader returns the fields the GitRunner consumes (`text`, `lossy`) plus
 * the `nextOffset` the host face requires; a stand-in read is not resumable, so
 * that offset is the one the caller asked for.
 */
export const subprocess = {
  spawn (spec: StandInSpawnInput) {
    const maxOut = collectMode(spec.stdio?.stdout, 'stdout').maxBytes
    const maxErr = collectMode(spec.stdio?.stderr, 'stderr').maxBytes
    if (spec.signal?.aborted) {
      const error = new Error('aborted before spawn')
      error.name = 'AbortError'
      throw error
    }
    const [program, args] = spawnArgv(spec.argv)
    const child = nodeSpawn(program, args, {
      cwd: spec.cwd,
      env: { ...process.env, ...(spec.env ?? {}) },
    })
    let out = Buffer.alloc(0)
    let err = Buffer.alloc(0)
    let outLossy = false
    let errLossy = false
    child.stdout?.on('data', (d: Buffer) => {
      outLossy ||= out.length + d.length > maxOut
      out = Buffer.concat([out, d]).subarray(-maxOut)
    })
    child.stderr?.on('data', (d: Buffer) => {
      errLossy ||= err.length + d.length > maxErr
      err = Buffer.concat([err, d]).subarray(-maxErr)
    })
    const done = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      let settled = false
      let aborting = false
      let killTimer: NodeJS.Timeout | undefined
      const cleanup = () => {
        settled = true
        clearTimeout(killTimer)
        spec.signal?.removeEventListener('abort', onAbort)
        child.removeListener('error', onError)
        child.removeListener('close', onClose)
      }
      const onError = (error: Error) => { cleanup(); reject(error) }
      const onClose = (code: number | null, signal: NodeJS.Signals | null) => { cleanup(); resolve({ exitCode: code, signal }) }
      const onAbort = () => {
        if (settled || aborting) return
        aborting = true
        // Node terminates Windows children immediately; POSIX gets TERM then KILL.
        killTimer = setTimeout(() => { if (!settled) child.kill('SIGKILL') }, spec.graceMs ?? 200)
        child.kill('SIGTERM')
      }
      child.once('error', onError)
      child.once('close', onClose)
      spec.signal?.addEventListener('abort', onAbort, { once: true })
      if (spec.signal?.aborted) onAbort()
    })
    const stdin = spec.stdio?.stdin
    if (typeof stdin === 'object') child.stdin?.end(stdin.data)
    else child.stdin?.end()
    return {
      done,
      collected: {
        stdout: tailReader(() => ({ text: out.toString('utf8'), lossy: outLossy })),
        stderr: tailReader(() => ({ text: err.toString('utf8'), lossy: errLossy })),
      },
    }
  },
} satisfies SubprocessLike

/** The git runner the host builds: same subprocess face, same configured limits. */
export function gitRunner (): GitRunner {
  return createGitRunner(subprocess, DEFAULT_CONFIG.timeoutMs, DEFAULT_CONFIG.maxBytes)
}
