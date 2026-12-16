/**
 * Menu path joins: the tree addresses entries relative to the browse root with
 * '/', the platform's file actions want an absolute path spelled the way the
 * root is.
 */
import { expect, it } from 'vitest'

import { absPath, baseName, imageSideLabel, platformPathFor, revisionName } from '../src/client/testkit.ts'

it('absPath joins a POSIX root and a relative path', () => {
  expect(absPath('/work/repo', 'src/a.ts')).toBe('/work/repo/src/a.ts')
  expect(absPath('/work/repo', '')).toBe('/work/repo')
  expect(absPath('/work/repo\\nested', 'src/a.ts')).toBe('/work/repo\\nested/src/a.ts')
  expect(absPath('/work/dir\\', '\\file.ts'), 'literal POSIX backslashes are not trimmed').toBe('/work/dir\\/\\file.ts')
})

it('absPath keeps the root separator style on Windows', () => {
  expect(absPath('C:\\work\\repo', 'src/a.ts')).toBe('C:\\work\\repo\\src\\a.ts')
  expect(absPath('C:\\work\\repo', 'src/a/b.ts')).toBe('C:\\work\\repo\\src\\a\\b.ts')
  expect(absPath('C:/work/repo', 'src/a.ts')).toBe('C:/work/repo/src/a.ts')
  expect(absPath('\\\\server\\share\\repo', 'src/a.ts')).toBe('\\\\server\\share\\repo\\src\\a.ts')
  expect(absPath('//server/share/repo', 'src/a.ts')).toBe('//server/share/repo/src/a.ts')
})

it('absPath does not double a trailing separator', () => {
  expect(absPath('/work/repo/', 'src/a.ts')).toBe('/work/repo/src/a.ts')
  expect(absPath('C:\\work\\repo\\', 'src/a.ts')).toBe('C:\\work\\repo\\src\\a.ts')
})

it('absPath tolerates a leading ./ and repeated separators in the relative part', () => {
  expect(absPath('/work', './src//a.ts')).toBe('/work/src/a.ts')
  expect(absPath('/work', '/src/a.ts')).toBe('/work/src/a.ts')
})

it('absPath returns the relative path when no root is known', () => {
  expect(absPath(null, 'src/a.ts')).toBe('src/a.ts')
  expect(absPath('', 'src/a.ts')).toBe('src/a.ts')
})

it('absPath joins onto the filesystem root without doubling it', () => {
  expect(absPath('/', 'src/a.ts')).toBe('/src/a.ts')
})

it('baseName returns the last segment for both separator styles', () => {
  expect(baseName('src/a.ts')).toBe('a.ts')
  expect(baseName('C:\\work\\a.ts')).toBe('a.ts')
  expect(baseName('a.ts')).toBe('a.ts')
  expect(baseName('src/dir/')).toBe('')
})

it('platformPathFor prefers the captured root over the panel browse root', () => {
  const value = { sessionId: 's', owner: 'o', repo: '', path: 'src/a.ts', root: '/nested/repo', ignored: false }
  expect(platformPathFor(value, '/session/cwd')).toBe('/nested/repo/src/a.ts')
  expect(platformPathFor({ ...value, root: null }, '/session/cwd')).toBe('/session/cwd/src/a.ts')
})

it('revisionName inserts the side label before the extension', () => {
  expect(revisionName('src/logo.png', 'a1b2c3d')).toBe('logo@a1b2c3d.png')
  expect(revisionName('C:\\art\\logo.svg', 'HEAD')).toBe('logo@HEAD.svg')
  // A dotfile has no extension to keep behind the suffix.
  expect(revisionName('.env', 'HEAD')).toBe('.env@HEAD')
  expect(revisionName('src/Makefile', 'staged')).toBe('Makefile@staged')
})

it('imageSideLabel names the version each base compares against', () => {
  // The label names the *old side's version*, not the comparison: a staged diff
  // compares HEAD, a work-tree diff compares the index, and a commit diff
  // compares the commit's parent.
  expect(imageSideLabel('commit', 'a1b2c3d4e5f6', undefined)).toBe('a1b2c3d^')
  expect(imageSideLabel('staged', undefined, undefined)).toBe('HEAD')
  expect(imageSideLabel('rev', undefined, 'refs/heads/feature/x'), 'the rev tail, not the whole ref').toBe('x')
  expect(imageSideLabel('rev', undefined, 'v1.2.0')).toBe('v1.2.0')
  expect(imageSideLabel('worktree', undefined, undefined)).toBe('index')
  expect(imageSideLabel(undefined, undefined, undefined)).toBe(undefined)
})
