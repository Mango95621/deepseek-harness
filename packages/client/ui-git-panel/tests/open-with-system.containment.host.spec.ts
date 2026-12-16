/**
 * The containment gate in front of the OS default handler.
 *
 * `openWithSystem` is the only host endpoint that hands a repository path to
 * another program, so every case here is about what must NOT reach the opener:
 * a non-HTML extension, a traversal spelling, a path that resolves outside the
 * browse root, and anything below `.git`. The opener itself is injected, so no
 * process runs and the assertions are about the argv that would have run.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, expect, it } from 'vitest'
import { createFsDeps } from '../src/host/fs-deps.ts'
import { openWithSystem } from '../src/host/open-with-system.ts'
import type { SnapshotDeps } from '../src/host/core.ts'
import { linkOrSkip } from './fs-helpers.ts'
import { failed, succeeded } from './result-helpers.ts'

const dirs: string[] = []

afterAll(() => {
  for (const dir of dirs) {
    // Refuse to delete anything that is not this suite's own temp directory.
    expect(isUnderTempDir(dir)).toBe(true)
    rmSync(dir, { recursive: true, force: true })
  }
})

/** The temp dir may be spelled with a short name; only its realpath is comparable. */
function isUnderTempDir (dir: string): boolean {
  return dir.startsWith(realpathSync.native(tmpdir())) || dirname(dir) === realpathSync.native(tmpdir())
}

/** A browse root of this test's own, with the files each case names. */
function root (files: readonly string[] = []): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'gp-open-sys-')))
  dirs.push(dir)
  for (const file of files) {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), '<p>hi</p>')
  }
  return dir
}

/** Only the fs face matters here; git is never reached by this endpoint. */
function deps (): SnapshotDeps {
  return {
    run: { run: async () => { throw new Error('this endpoint runs no git command') } },
    fs: createFsDeps(),
    sessions: { liveCwd: () => undefined, persistedMeta: async () => undefined },
  }
}

/** An opener that records the argv it was handed instead of running it. */
function recorder (code: number | null = 0): {
  readonly argv: readonly (readonly string[])[]
  readonly spawn: (argv: readonly string[]) => Promise<number | null>
} {
  const argv: (readonly string[])[] = []
  return { argv, spawn: async (next) => { argv.push(next); return code } }
}

it('opens an HTML preview with the platform opener and reports the path it opened', async () => {
  const dir = root(['docs/page.html', 'docs/fragment.htm'])
  const { argv, spawn } = recorder()
  const opened = succeeded(await openWithSystem(deps(), dir, 'docs/page.html', spawn, 'linux'))
  expect(opened.ok).toBe(true)
  expect(opened.absolutePath).toBe(join(dir, 'docs/page.html'))
  expect(argv).toEqual([['xdg-open', join(dir, 'docs/page.html')]])
  // `.htm` is a preview the panel renders too, so it stays openable.
  const fragment = await openWithSystem(deps(), dir, 'docs/fragment.htm', spawn, 'linux')
  expect(fragment.ok).toBe(true)
})

it('refuses a path that is not an HTML preview without running the opener', async () => {
  const dir = root(['run.command', 'x.exe', 'notes.txt', 'README'])
  const { argv, spawn } = recorder()
  for (const path of ['run.command', 'x.exe', 'notes.txt', 'README']) {
    const refused = failed(await openWithSystem(deps(), dir, path, spawn, 'darwin'))
    expect(refused.ok, `${path} must not reach the system opener`).toBe(false)
    expect(refused.error, `${path} is refused as a path`).toEqual({ code: 'invalid-path', message: path })
  }
  expect(argv, 'the opener was never handed an argv').toEqual([])
})

it('refuses a traversal or absolute spelling before any filesystem read', async () => {
  const dir = root(['page.html'])
  const { argv, spawn } = recorder()
  for (const path of ['../page.html', '/etc/passwd.html', 'nested/../../page.html', 'C:/x.html', '\\\\host\\share.html', '']) {
    const refused = failed(await openWithSystem(deps(), dir, path, spawn, 'linux'))
    expect(refused.error.code, `${path} is refused as a path`).toBe('invalid-path')
  }
  expect(argv).toEqual([])
})

it('reports a preview that is gone as file-not-found', async () => {
  const dir = root()
  const { spawn } = recorder()
  const refused = failed(await openWithSystem(deps(), dir, 'gone.html', spawn, 'linux'))
  expect(refused.error).toEqual({ code: 'file-not-found', message: 'gone.html' })
})

it('refuses an HTML file whose realpath leaves the browse root', async (t) => {
  const inside = root()
  const outside = root(['outside.html'])
  if (!linkOrSkip(t, join(outside, 'outside.html'), join(inside, 'linked.html'))) return
  const { argv, spawn } = recorder()
  const refused = failed(await openWithSystem(deps(), inside, 'linked.html', spawn, 'linux'))
  expect(refused.error.code).toBe('invalid-path')
  expect(argv, 'a file outside the root never reaches the opener').toEqual([])
})

it('keeps the preview endpoint out of git\u2019s own directory', async () => {
  const dir = root(['page.html'])
  mkdirSync(join(dir, '.git'), { recursive: true })
  writeFileSync(join(dir, '.git', 'hook.html'), '<p>hi</p>')
  const { argv, spawn } = recorder()
  const refused = failed(await openWithSystem(deps(), dir, '.git/hook.html', spawn, 'linux'))
  expect(refused.error, 'git metadata is not workspace content').toEqual({ code: 'invalid-path', message: '.git/hook.html' })
  expect(argv).toEqual([])
})

it('reports a host with no desktop opener instead of choosing one', async () => {
  const dir = root(['page.html'])
  const { argv, spawn } = recorder()
  const refused = failed(await openWithSystem(deps(), dir, 'page.html', spawn, 'freebsd'))
  expect(refused.error).toEqual({ code: 'git-error', message: 'no system opener on this platform' })
  expect(argv).toEqual([])
})

it('reports the opener\u2019s own exit code when it fails', async () => {
  const dir = root(['page.html'])
  const { spawn } = recorder(3)
  const refused = failed(await openWithSystem(deps(), dir, 'page.html', spawn, 'darwin'))
  expect(refused.error).toEqual({ code: 'git-error', message: 'the system opener exited 3' })
})

it('treats an opener that could not be started as a failed run', async () => {
  const dir = root(['page.html'])
  const refused = failed(await openWithSystem(deps(), dir, 'page.html', async () => null, 'darwin'))
  expect(refused.error).toEqual({ code: 'git-error', message: 'the system opener exited null' })
})
