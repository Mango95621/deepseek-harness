/**
 * Package-tree helpers: source-root recognition, the projection of a `src`
 * skeleton into source-root rows, and segment validation. Pure functions — the
 * host query's readdir/containment wiring is covered by host-integration.
 */
import { expect, it } from 'vitest'

import {
  sourceRootOf,
  isPackageSegment,
  projectSourceRoots,
  MAX_PROJECTED_ROOTS,
} from '../src/client/testkit.ts'

it('sourceRootOf recognises conventional source roots at any depth', () => {
  expect(sourceRootOf('')).toBe(null)
  expect(sourceRootOf('src')).toBe(null)
  expect(sourceRootOf('com/example')).toBe(null)
  expect(sourceRootOf('src/main/java')).toBe('src/main/java')
  expect(sourceRootOf('module-a/src/main/java')).toBe('module-a/src/main/java')
  expect(sourceRootOf('module-a/src/main/kotlin/com/example')).toBe('module-a/src/main/kotlin')
  expect(sourceRootOf('src/test/java/com/example/demo')).toBe('src/test/java')
  expect(sourceRootOf('src/androidTest/kotlin/com/example')).toBe('src/androidTest/kotlin')
  expect(sourceRootOf('src/main/resources'), 'resources is not a package root').toBe(null)
  expect(sourceRootOf('src/resources/java'), 'the tail must match as a whole').toBe(null)
})

it('sourceRootOf picks the innermost root of a nested layout', () => {
  expect(sourceRootOf('gen/src/main/java/com/x/src/main/java/com/y')).toBe('gen/src/main/java/com/x/src/main/java')
})

it('isPackageSegment accepts Java identifiers and rejects shell-ish names', () => {
  expect(isPackageSegment('com')).toBe(true)
  expect(isPackageSegment('$Proxy')).toBe(true)
  expect(isPackageSegment('_impl')).toBe(true)
  expect(isPackageSegment('中文包')).toBe(true)
  expect(isPackageSegment('foo-bar')).toBe(false)
  expect(isPackageSegment('1abc')).toBe(false)
  expect(isPackageSegment('')).toBe(false)
  expect(isPackageSegment('a/b')).toBe(false)
})

it('projectSourceRoots lifts main/test children out of src', () => {
  const roots = projectSourceRoots(
    ['main', 'test'],
    new Map([['main', ['java', 'resources']], ['test', ['java']]]),
  )
  expect(roots).toEqual(['src/main/java', 'src/main/resources', 'src/test/java'])
})

it('projectSourceRoots keeps a plain src child and an empty source set', () => {
  const roots = projectSourceRoots(['main', 'assets', 'test'], new Map([['main', []], ['test', ['java']]]))
  expect(roots).toEqual(['src/main', 'src/assets', 'src/test/java'])
})

it('projectSourceRoots refuses a lookalike layout with no real source root', () => {
  // `src/main/js` is a common web layout, not a JVM source set: hiding `src`
  // and `main` there would be wording the physical tree does not support.
  expect(projectSourceRoots(['main'], new Map([['main', ['js']]]))).toBe(null)
  expect(projectSourceRoots(['assets'], new Map())).toBe(null)
  expect(projectSourceRoots([], new Map())).toBe(null)
})

it('projectSourceRoots refuses a projection over the cap instead of truncating', () => {
  const wide = Array.from({ length: MAX_PROJECTED_ROOTS + 1 }, (_, index) => `p${index}`)
  expect(projectSourceRoots(['main'], new Map([['main', wide]]))).toBe(null)
})
