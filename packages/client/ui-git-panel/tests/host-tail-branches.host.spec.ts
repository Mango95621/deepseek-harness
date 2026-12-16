/**
 * Single-arm gaps in the framework-neutral helpers around the git runner: the
 * repository scanner's ordering, the runner's own reading of a handle that
 * collected nothing, and the worktree-spelling proof's consistency guards.
 *
 * Each case here exists because the arm is reachable only from a shape the
 * larger suites never produce — a directory with two siblings to order, a
 * provider whose handle kept no stream, a realpath that lands somewhere other
 * than the requested spelling. The spelling cases drive a scripted filesystem
 * so the answer does not depend on the host's Unicode normalization.
 */
import { expect, it } from 'vitest'

import './tmp-ceiling.ts'
import { join, sep } from 'node:path'
import type { SubprocessLike } from '../src/host/git.ts'
import type { GitChange } from '../src/types.ts'
import { createGitRunner } from '../src/host/git.ts'
import { scanRepos } from '../src/host/repos.ts'
import { isWorktreePathAlias, resolveWorktreePathAliases } from '../src/host/worktree-path-aliases.ts'
import { fsWith, mkdirIn, tempDir } from './queries-harness.host.ts'
import type { StandInSpawnInput } from './subprocess-double.ts'
import { tailReader } from './subprocess-double.ts'

/**
 * A handle the provider kept no stream for: some dispositions collect nothing,
 * and the runner must read that as empty output rather than fail the command.
 */
const collectorless: SubprocessLike = {
  spawn (spec: StandInSpawnInput) {
    const echo = `ran ${(spec.argv ?? []).join(' ')}`
    return spec.argv?.[1] === 'status'
      ? { done: Promise.resolve({ exitCode: 0, signal: null }), collected: {} }
      : {
        done: Promise.resolve({ exitCode: 0, signal: null }),
        collected: { stdout: tailReader(() => ({ text: echo, lossy: false })) },
      }
  },
}

it('the repository scan orders its siblings by path', async () => {
  const root = tempDir('gp-scan-')
  for (const name of ['alpha', 'beta', 'gamma']) mkdirIn(root, `${name}/.git`)
  // The scan sorts its directory listing. A listing that is neither ascending
  // nor descending is what makes the comparator answer in both directions, and
  // the order a listing arrives in is the host's to choose — so it is scripted.
  const listed = ['beta', 'alpha', 'gamma'].map(name => ({ name, isDirectory: true }))
  const fs = fsWith({ readdir: async (path: string) => path === root ? listed : [] })
  const found = await scanRepos(fs, root)
  expect(found.map(row => row.path)).toEqual(['alpha', 'beta', 'gamma'])
  expect(found.map(row => row.name)).toEqual(['alpha', 'beta', 'gamma'])
})

it('a handle with no collected stream reads as empty output', async () => {
  const run = createGitRunner(collectorless, 5_000, 4_096)
  const bare = await run.run(['git', 'status'], { cwd: tempDir('gp-nostream-') })
  expect(bare.exitCode).toBe(0)
  expect(bare.stdout).toBe('')
  expect(bare.stderr).toBe('')
  const kept = await run.run(['git', 'log'], { cwd: tempDir('gp-nostream-') })
  expect(kept.stdout).toBe('ran git log')
  expect(kept.stderr).toBe('')
})

/** A filesystem face a case scripts: realpath answers, and one lstat shape. */
interface ScriptedPathFs {
  readonly fs: {
    realpath(path: string): Promise<string>
    lstat(path: string): Promise<{ isSymbolicLink(): boolean; isDirectory(): boolean }>
  }
  readonly realpaths: string[]
}

/**
 * Build the filesystem face the spelling proof probes, where `resolve` maps a
 * requested path to the path it actually names.
 * @param resolve - the path one realpath request answers with.
 * @param directories - the prefixes that report as directories.
 * @returns the scripted face plus every path a case asked about, in order.
 */
function scriptedPathFs (resolve: (path: string) => string, directories: readonly string[] = []): ScriptedPathFs {
  const realpaths: string[] = []
  const directorySet = new Set(directories)
  return {
    realpaths,
    fs: {
      async realpath (path) { realpaths.push(path); return resolve(path) },
      async lstat (path) { return { isSymbolicLink: () => false, isDirectory: () => directorySet.has(path) } },
    },
  }
}

it('a native spelling differing from git only by case proves an alias', async () => {
  // A root that already ends in the separator skips the prefix join, and the
  // shared `dir` prefix is the one authority both spellings agree on.
  const root = `${join(tempDir('gp-alias-'), 'repo')}${sep}`
  const gitPath = 'dir/Café.md'
  const nativePath = 'dir/café.md'
  const resolved = `${root}${nativePath.split('/').join(sep)}`
  const scripted = scriptedPathFs(() => resolved, [join(root, 'dir')])
  expect(await isWorktreePathAlias({ fs: scripted.fs }, root, gitPath, nativePath)).toBe(true)
})

it('a resolved path that leaves the repository-relative segment set proves nothing', async () => {
  // Git's spelling is a link into the repository's own metadata; the resolved
  // path has no usable segments, so the proof refuses instead of comparing a
  // `.git` tree with a work-tree name.
  const root = join(tempDir('gp-alias-git-'), 'repo')
  const resolved = `${root}${sep}.git${sep}config`
  const scripted = scriptedPathFs(() => resolved)
  expect(await isWorktreePathAlias({ fs: scripted.fs }, root, 'link.html', 'link.html')).toBe(false)
})

it('a resolved path with another segment count proves nothing', async () => {
  // The two spellings are compared segment by segment; a resolution that does
  // not name the same number of directories below the root cannot be an
  // alternate spelling of the requested path.
  const root = join(tempDir('gp-alias-short-'), 'repo')
  const scripted = scriptedPathFs(() => join(root, 'only'))
  const changes: GitChange[] = [{ path: 'deep/name.html', status: 'modified', staged: false, isDirectory: false }]
  expect(await resolveWorktreePathAliases({ fs: scripted.fs }, root, changes)).toEqual([])
})

it('a change at the root contributes no candidate path', async () => {
  const root = tempDir('gp-alias-root-')
  const scripted = scriptedPathFs(() => join(root, 'x'))
  // A deleted top-level file has no ancestor to offer, and an empty path is
  // never a candidate.
  const changes: GitChange[] = [{ path: 'gone.txt', status: 'deleted', staged: false, isDirectory: false }]
  expect(await resolveWorktreePathAliases({ fs: scripted.fs }, root, changes)).toEqual([])
  expect(scripted.realpaths).toEqual([])
})

it('an absent candidate is skipped and the walk continues to its ancestor', async () => {
  const root = tempDir('gp-alias-missing-')
  const realpaths: string[] = []
  const missing = Object.assign(new Error('no such file'), { code: 'ENOENT' })
  const fs = {
    async realpath (path: string): Promise<string> { realpaths.push(path); throw missing },
    async lstat (): Promise<{ isSymbolicLink(): boolean; isDirectory(): boolean }> {
      return { isSymbolicLink: () => false, isDirectory: () => false }
    },
  }
  // A deleted leaf contributes its ancestor only: the candidate is `dir`, and
  // its own absence climbs to the root rather than stopping the walk.
  const changes: GitChange[] = [{ path: 'dir/gone.txt', status: 'deleted', staged: false, isDirectory: false }]
  expect(await resolveWorktreePathAliases({ fs }, root, changes)).toEqual([])
  expect(realpaths.length).toBe(1)
})

it('an unsafe git spelling is refused before any probe', async () => {
  const root = tempDir('gp-alias-unsafe-')
  const scripted = scriptedPathFs(() => join(root, 'config'))
  expect(await isWorktreePathAlias({ fs: scripted.fs }, root, '.git/config', 'config')).toBe(false)
  expect(scripted.realpaths).toEqual([])
})

it('an abort before the proof is refused before any probe', async () => {
  const root = tempDir('gp-alias-abort-')
  const controller = new AbortController()
  controller.abort()
  const scripted = scriptedPathFs(() => join(root, 'a'))
  expect(await isWorktreePathAlias({ fs: scripted.fs, signal: controller.signal }, root, 'a', 'b')).toBe(false)
  expect(scripted.realpaths).toEqual([])
})

it('a change list naming only git metadata contributes no candidate', async () => {
  const root = tempDir('gp-alias-empty-')
  const scripted = scriptedPathFs(() => join(root, 'x'))
  const changes: GitChange[] = [{ path: '.git/config', status: 'modified', staged: false, isDirectory: false }]
  expect(await resolveWorktreePathAliases({ fs: scripted.fs }, root, changes)).toEqual([])
  expect(scripted.realpaths).toEqual([])
})

it('a probe that cannot read one candidate abandons that candidate only', async () => {
  // EACCES is not absence: the walk stops for this candidate rather than
  // climbing past the directory that refused it.
  const root = tempDir('gp-alias-denied-')
  const realpaths: string[] = []
  const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' })
  const fs = {
    async realpath (path: string): Promise<string> { realpaths.push(path); throw denied },
    async lstat (): Promise<{ isSymbolicLink(): boolean; isDirectory(): boolean }> {
      return { isSymbolicLink: () => false, isDirectory: () => false }
    },
  }
  const changes: GitChange[] = [{ path: 'secret.txt', status: 'modified', staged: false, isDirectory: false }]
  expect(await resolveWorktreePathAliases({ fs }, root, changes)).toEqual([])
  expect(realpaths.length).toBe(1)
})
