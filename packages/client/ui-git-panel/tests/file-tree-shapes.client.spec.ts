/**
 * File-tree shapes beyond the plain nested case: a path spelled with a
 * duplicate or empty segment must fold into the tree it names rather than
 * minting a second node, a directory whose single child is a file is not
 * collapsed, and a nested directory chain collapses to its deepest segment
 * while keeping the leaf's own path.
 */
import { expect, it } from 'vitest'

import { buildFileTree } from '../src/client/testkit.ts'

it('a repeated and a padded segment fold into the one directory they name', () => {
  const tree = buildFileTree([
    { path: 'src/a.ts', meta: 'modified' },
    { path: 'src//a.ts', meta: 'added' },
    { path: '/src/a.ts', meta: 'deleted' },
  ])
  expect(tree).toHaveLength(1)
  expect(tree[0]!.name).toBe('src')
  // One node per (name, dir-ness): the second spelling adds no sibling.
  expect(tree[0]!.children).toHaveLength(1)
  expect(tree[0]!.children[0]!.name).toBe('a.ts')
  // The first leaf wins; later spellings of the same path do not overwrite it.
  expect(tree[0]!.children[0]!.meta).toBe('modified')
})

it('a directory holds a file and a same-named directory apart', () => {
  const tree = buildFileTree([{ path: 'a/b' }, { path: 'a/b/c' }])
  expect(tree[0]!.name).toBe('a')
  // `a/b` is a file, `a/b/c` needs `b` as a directory: the name collides but
  // the two nodes are distinct, and the directory sorts first.
  expect(tree[0]!.children.map(child => [child.name, child.dir])).toEqual([['b', true], ['b', false]])
  expect(tree[0]!.children[0]!.path).toBe('a/b')
})

it('a single-child directory whose only child is a file is left as it is', () => {
  const tree = buildFileTree([{ path: 'only/leaf.ts', meta: 1 }])
  expect(tree[0]!.name).toBe('only')
  expect(tree[0]!.children[0]!.name).toBe('leaf.ts')
  expect(tree[0]!.children[0]!.meta).toBe(1)
})

it('a collapsed chain keeps the deepest segment path and its children', () => {
  const tree = buildFileTree([{ path: 'a/b/c/d/e.ts' }, { path: 'a/b/c/other.ts' }])
  expect(tree.map(node => node.name)).toEqual(['a/b/c'])
  expect(tree[0]!.path).toBe('a/b/c')
  expect(tree[0]!.children.map(child => child.name)).toEqual(['d', 'other.ts'])
})
