/**
 * File-tree tests: flat paths → nested tree with single-child collapse.
 */
import { expect, it } from 'vitest'

import { buildFileTree } from '../src/client/testkit.ts'

it('nests files under directories, dirs before files, sorted', () => {
  const tree = buildFileTree([
    { path: 'src/z.ts', meta: 'modified' },
    { path: 'src/a.ts', meta: 'added' },
    { path: 'readme.md', meta: 'modified' },
  ])
  // top level: src (dir) before readme.md (file)
  expect(tree[0]!.dir).toBe(true)
  expect(tree[0]!.name).toBe('src')
  expect(tree[1]!.name).toBe('readme.md')
  // src children sorted a before z
  expect(tree[0]!.children[0]!.name).toBe('a.ts')
  expect(tree[0]!.children[1]!.name).toBe('z.ts')
  // leaf carries meta passthrough
  expect(tree[0]!.children[0]!.meta).toBe('added')
})

it('collapses a single-child directory chain into a/b', () => {
  const tree = buildFileTree([{ path: 'a/b/c/file.ts', meta: 'added' }])
  expect(tree[0]!.dir).toBe(true)
  expect(tree[0]!.name).toBe('a/b/c')
  expect(tree[0]!.children[0]!.name).toBe('file.ts')
})
