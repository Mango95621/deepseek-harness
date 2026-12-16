/**
 * Joining onto a filesystem root: the root itself has no name left once its
 * separators are trimmed, so the join has to hand back the separator rather than
 * an empty string — an empty platform path would resolve to the session cwd.
 */
import { expect, it } from 'vitest'

import { absPath } from '../src/client/testkit.ts'

it('a root that is only a separator joins to itself, not to nothing', () => {
  expect(absPath('/', '')).toBe('/')
  expect(absPath('//', '')).toBe('/')
  expect(absPath('C:\\', '')).toBe('C:')
})

it('the filesystem root still takes a path below it', () => {
  expect(absPath('/', './src/a.ts')).toBe('/src/a.ts')
  expect(absPath('//server/share/', 'src/a.ts')).toBe('//server/share/src/a.ts')
})
