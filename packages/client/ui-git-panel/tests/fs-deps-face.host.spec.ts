/**
 * The filesystem face the host hands to the snapshot service.
 *
 * `createFsDeps` is the one place the production wiring is built, so the two
 * answers a caller can act on wrongly are pinned here: a path that is not a
 * symlink is `null` rather than an error (the caller then reads the file
 * itself), and a path the process may not write says so before the write path
 * promises a save.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, expect, it } from 'vitest'
import { createFsDeps } from '../src/host/fs-deps.ts'

const dirs: string[] = []

afterAll(() => {
  for (const dir of dirs) {
    expect(isUnderTempDir(dir)).toBe(true)
    rmSync(dir, { recursive: true, force: true })
  }
})

/** Refuse to delete anything that is not this suite's own temp directory. */
function isUnderTempDir (dir: string): boolean {
  return dir.startsWith(realpathSync.native(tmpdir())) || dirname(dir) === realpathSync.native(tmpdir())
}

function workDir (): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'gp-fs-deps-')))
  dirs.push(dir)
  return dir
}

it('answers null for a path that is no symlink, and for one that is gone', async () => {
  const dir = workDir()
  const fs = createFsDeps()
  const plain = join(dir, 'plain.txt')
  writeFileSync(plain, 'x')
  expect(await fs.symlinkTarget(plain), 'a regular file is not a link').toBeNull()
  expect(await fs.symlinkTarget(join(dir, 'gone.txt')), 'a missing path is not an error').toBeNull()
  mkdirSync(join(dir, 'sub'))
  expect(await fs.symlinkTarget(join(dir, 'sub')), 'a directory is not a link').toBeNull()
})

it('answers the target text for a link', async (t) => {
  const dir = workDir()
  const target = join(dir, 'target')
  mkdirSync(target)
  const link = join(dir, 'link')
  try {
    // A directory link is a junction on Windows, which needs no privilege;
    // lstat still reports it as a symbolic link.
    symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    // Only the platform refusing symlinks is a reason to skip.
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'EPERM' && code !== 'EACCES') throw error
    t.skip('symlinks are unavailable here: ' + String(code))
    return
  }
  expect(await createFsDeps().symlinkTarget(link)).toBe(target)
})

it('reports whether this process may write a path', async () => {
  const dir = workDir()
  const fs = createFsDeps()
  const file = join(dir, 'writable.txt')
  writeFileSync(file, 'x')
  expect(await fs.writable(file)).toBe(true)
  expect(await fs.writable(dir)).toBe(true)
  expect(await fs.writable(join(dir, 'gone.txt')), 'a missing path is not writable').toBe(false)
})
