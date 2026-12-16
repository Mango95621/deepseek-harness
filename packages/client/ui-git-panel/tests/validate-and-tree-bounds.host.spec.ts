/**
 * Two host-side bounds that no endpoint reaches on its own terms: the pathspec
 * that names exactly one browsable file, and the caps the package projection
 * puts on one directory listing.
 */
import { expect, it } from 'vitest'
import { exactPathspec, historyPathspec, isGitInternalPath, isSafePath } from '../src/host/validate.ts'
import { MAX_PROJECTED_ROOTS, projectSourceRoots, sourceRootOf } from '../src/host/package-tree.ts'

it('anchors an exact file pathspec at the repository root with globbing off', () => {
  // A file whose own name carries glob metacharacters selects itself and
  // nothing else; the prefix keeps it relative to the repository root.
  expect(exactPathspec('*.ts')).toBe(':(top,literal)*.ts')
  expect(exactPathspec('app/[id].tsx')).toBe(':(top,literal)app/[id].tsx')
  expect(exactPathspec('src/a b.txt')).toBe(':(top,literal)src/a b.txt')
})

it('names git’s own directory whatever the path’s case or depth', () => {
  expect(isGitInternalPath('.git')).toBe(true)
  expect(isGitInternalPath('.GIT/config')).toBe(true)
  expect(isGitInternalPath('sub/.git/hooks/pre-commit')).toBe(true)
  expect(isGitInternalPath('sub\\.git\\config')).toBe(true)
  expect(isGitInternalPath('src/gitkeep')).toBe(false)
  // The traversal check runs first, so a path that leaves the root never gets
  // as far as the pathspec.
  expect(isSafePath('sub/.git/config')).toBe(true)
  // `.` segments neither descend nor climb, so they leave the depth alone.
  expect(isSafePath('.')).toBe(true)
  expect(isSafePath('a/./b')).toBe(true)
  expect(historyPathspec('a*b')).toBe(':(top,icase)*a\\*b*')
})

it('gives up projecting source roots past the row ceiling', () => {
  // A source set with no directory of its own still yields one row, so a long
  // enough child list crosses the ceiling between iterations — and past it the
  // physical tree is shown instead of a partial projection.
  const childless = Array.from({ length: MAX_PROJECTED_ROOTS + 1 }, (_, index) => `set${index}`)
  expect(projectSourceRoots(childless, new Map())).toBeNull()
  expect(projectSourceRoots(childless.slice(0, MAX_PROJECTED_ROOTS), new Map()), 'exactly at the ceiling is still projected').toBeNull()
})

it('projects a conventional source set and keeps a lookalike layout physical', () => {
  const projected = projectSourceRoots(['main', 'empty'], new Map([['main', ['java']], ['empty', []]]))
  expect(projected).toEqual(['src/main/java', 'src/empty'])
  // No projected row is a real source root, so this is a JS project that merely
  // looks like a Maven skeleton.
  expect(projectSourceRoots(['main'], new Map([['main', ['resources']]]))).toBeNull()
  expect(sourceRootOf('src/main/java')).toBe('src/main/java')
  expect(sourceRootOf('src/main/resources')).toBeNull()
})
