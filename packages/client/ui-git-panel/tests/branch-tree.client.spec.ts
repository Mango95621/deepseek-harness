/**
 * Branch-tree tests: flat ref names → nested dirs, input order preserved.
 */
import { expect, it } from 'vitest'

import { buildBranchTree, buildLocalBranchSection, pinPrimaryFirst, primaryBranchName, primaryRemoteRef } from '../src/client/testkit.ts'
import type { BranchTreeDir, BranchTreeLeaf, BranchTreeNode } from '../src/client/branch-tree.ts'
import type { GitBranch } from '../src/client/types.ts'

/** A branch ref fixture: the two fields git always reports, plus the case's own. */
const br = (name: string, extra: Partial<GitBranch> = {}): GitBranch => ({ name, shortHash: 'abc1234', ...extra })

/** The node at that position; a missing node fails the case. */
function nodeAt (nodes: readonly BranchTreeNode[], index: number): BranchTreeNode {
  const node = nodes[index]
  if (node === undefined) throw new Error(`expected a node at ${index}`)
  return node
}

/** The directory node at that position; a leaf there fails the case. */
function dirAt (nodes: readonly BranchTreeNode[], index: number): BranchTreeDir {
  const node = nodeAt(nodes, index)
  if (node.kind !== 'dir') throw new Error(`expected a directory node at ${index}`)
  return node
}

/** The leaf node at that position; a directory there fails the case. */
function leafAt (nodes: readonly BranchTreeNode[], index: number): BranchTreeLeaf {
  const node = nodeAt(nodes, index)
  if (node.kind !== 'leaf') throw new Error(`expected a leaf node at ${index}`)
  return node
}

it('folds a dir where its first member appeared, leaves stay at root', () => {
  const tree = buildBranchTree([br('main'), br('feat/a'), br('pr-38')])
  expect(tree.map(n => [n.kind, n.label])).toEqual([['leaf', 'main'], ['dir', 'feat'], ['leaf', 'pr-38']])
  const dir = dirAt(tree, 1)
  expect(dir.path).toBe('feat')
  expect(dir.self).toBe(null)
  expect(dir.children.length).toBe(1)
  expect(nodeAt(dir.children, 0).kind).toBe('leaf')
  expect(nodeAt(dir.children, 0).label).toBe('a')
  expect(nodeAt(dir.children, 0).path).toBe('feat/a')
})

it('groups sibling branches into one dir, keeping input order', () => {
  const tree = buildBranchTree([br('feat/b'), br('feat/a')])
  expect(tree.length).toBe(1)
  expect(tree[0]!.kind).toBe('dir')
  expect(dirAt(tree, 0).children.map(c => c.label)).toEqual(['b', 'a'])
})

it('nests dirs', () => {
  const tree = buildBranchTree([br('feat/a/x'), br('feat/a/y'), br('feat/b')])
  const feat = dirAt(tree, 0)
  expect(feat.label).toBe('feat')
  expect(feat.children.map(c => [c.kind, c.label])).toEqual([['dir', 'a'], ['leaf', 'b']])
  const a = dirAt(feat.children, 0)
  expect(a.path).toBe('feat/a')
  expect(a.children.map(c => c.label)).toEqual(['x', 'y'])
})

it('merges a single-child dir chain into its full path', () => {
  const tree = buildBranchTree([br('a/b/c/x')])
  expect(tree[0]!.kind).toBe('dir')
  expect(tree[0]!.label).toBe('a/b/c')
  expect(tree[0]!.path).toBe('a/b/c')
  expect(dirAt(tree, 0).children.map(c => c.label)).toEqual(['x'])
})

it('keeps a dir visible when its only child is a leaf', () => {
  const tree = buildBranchTree([br('feat/x')])
  expect(tree.length).toBe(1)
  expect(tree[0]!.kind).toBe('dir')
  expect(tree[0]!.label).toBe('feat')
  expect(dirAt(tree, 0).children.map(c => c.label)).toEqual(['x'])
})

it('attaches a branch named like its dir to self, not a duplicate leaf', () => {
  const feat = br('feat')
  const tree = buildBranchTree([feat, br('feat/a')])
  expect(tree.length).toBe(1)
  expect(tree[0]!.kind).toBe('dir')
  expect(tree[0]!.label).toBe('feat')
  expect(dirAt(tree, 0).self).toBe(feat)
  expect(dirAt(tree, 0).children.map(c => c.label)).toEqual(['a'])
})

it('self attaches to a dir created by an earlier-ordered descendant', () => {
  const feat = br('feat')
  const tree = buildBranchTree([br('feat/a'), feat])
  expect(tree.length).toBe(1)
  expect(tree[0]!.kind).toBe('dir')
  expect(tree[0]!.label).toBe('feat')
  expect(dirAt(tree, 0).self).toBe(feat)
})

it('folds remote refs under the remote name', () => {
  const tree = buildBranchTree([br('origin/main'), br('origin/feat/a'), br('origin/feat/b')])
  expect(tree.length).toBe(1)
  const origin = dirAt(tree, 0)
  expect(origin.label).toBe('origin')
  expect(origin.children.map(c => [c.kind, c.label])).toEqual([['leaf', 'main'], ['dir', 'feat']])
  expect(dirAt(origin.children, 1).children.map(c => c.label)).toEqual(['a', 'b'])
})

it('preserves input order across mixed leaves and dirs', () => {
  const tree = buildBranchTree([br('z'), br('a/x'), br('b'), br('a/y')])
  expect(tree.map(n => n.label)).toEqual(['z', 'a', 'b'])
  expect(dirAt(tree, 1).children.map(c => c.label)).toEqual(['x', 'y'])
})

it('leaves carry the original branch object', () => {
  const main = br('main', { ahead: 2, behind: 3 })
  const leaf = br('feat/a')
  const tree = buildBranchTree([main, leaf])
  expect(leafAt(tree, 0).branch).toBe(main)
  expect(leafAt(tree, 0).branch.ahead).toBe(2)
  expect(leafAt(tree, 0).branch.behind).toBe(3)
  expect(leafAt(dirAt(tree, 1).children, 0).branch).toBe(leaf)
})

it('empty input yields an empty tree', () => {
  expect(buildBranchTree([])).toEqual([])
})

it('skips names with no non-empty segment', () => {
  const tree = buildBranchTree([br(''), br('/'), br('main')])
  expect(tree.map(n => n.label)).toEqual(['main'])
})

it('drops empty segments (a//b behaves like a/b)', () => {
  const tree = buildBranchTree([br('a//b')])
  expect(tree.length).toBe(1)
  expect(tree[0]!.label).toBe('a')
  expect(nodeAt(dirAt(tree, 0).children, 0).label).toBe('b')
  expect(nodeAt(dirAt(tree, 0).children, 0).path).toBe('a/b')
})

it('never mutates the input array or branch objects', () => {
  const input = [br('feat/a'), br('feat'), br('main')]
  const snapshot = JSON.stringify(input)
  const first = input[0]
  buildBranchTree(input)
  expect(JSON.stringify(input)).toBe(snapshot)
  expect(input.length).toBe(3)
  expect(input[0]).toBe(first)
  expect(Object.keys(input[1]!)).toEqual(['name', 'shortHash'])
})

it('does not merge a dir that carries a self branch', () => {
  const feat = br('feat')
  const tree = buildBranchTree([feat, br('feat/a/x')])
  expect(tree[0]!.label).toBe('feat')
  expect(tree[0]!.path).toBe('feat')
  expect(dirAt(tree, 0).self).toBe(feat)
  expect(dirAt(tree, 0).children.map(c => [c.kind, c.label])).toEqual([['dir', 'a']])
  expect(dirAt(dirAt(tree, 0).children, 0).children.map(c => c.label)).toEqual(['x'])
})

it('every node path is its parent path plus its display label', () => {
  const input = [
    br('main'), br('feat/branch-tree'), br('feat/steady-state'), br('pr-38'),
    br('origin/main'), br('origin/feat/branch-tree'), br('origin/feat/dropdown'),
    br('release/1.0'), br('release/2.0'), br('a/b/c/x'),
  ]
  const tree = buildBranchTree(input)
  const seen: string[] = []
  const walk = (nodes: readonly BranchTreeNode[], prefix: string): void => {
    for (const node of nodes) {
      // The label is what the row shows, so it is relative to the parent row;
      // a chain-merged dir keeps its whole merged chain (e.g. 'a/b/c' at root).
      expect(node.path, `${node.path} vs ${prefix}${node.label}`).toBe(`${prefix}${node.label}`)
      if (node.kind === 'leaf') { seen.push(node.path); continue }
      if (node.self !== null) seen.push(node.self.name)
      walk(node.children, `${node.path}/`)
    }
  }
  walk(tree, '')
  expect([...seen].sort()).toEqual(input.map(b => b.name).sort())
})

it('folds a nested remote ref set into origin + feat', () => {
  const tree = buildBranchTree([br('origin/main'), br('origin/feat/branch-tree'), br('origin/feat/dropdown-menu')])
  expect(tree.map(n => [n.kind, n.label])).toEqual([['dir', 'origin']])
  const origin = dirAt(tree, 0)
  expect(origin.children.map(c => [c.kind, c.label, c.path])).toEqual([
    ['leaf', 'main', 'origin/main'],
    ['dir', 'feat', 'origin/feat'],
  ])
  expect(dirAt(origin.children, 1).children.map(c => c.label)).toEqual(['branch-tree', 'dropdown-menu'])
})

it('a merged chain under a dir is labelled relative to it', () => {
  const tree = buildBranchTree([br('feat/x'), br('feat/a/b/y')])
  expect(tree.map(n => [n.kind, n.label])).toEqual([['dir', 'feat']])
  expect(dirAt(tree, 0).children.map(c => [c.kind, c.label, c.path])).toEqual([
    ['leaf', 'x', 'feat/x'],
    ['dir', 'a/b', 'feat/a/b'],
  ])
})

it('primaryBranchName prefers the repo default, then main, then master', () => {
  const local = [br('feat/x'), br('main'), br('master')]
  expect(primaryBranchName(local, 'master')).toBe('master')
  expect(primaryBranchName(local, 'develop')).toBe('main')
  expect(primaryBranchName(local, null)).toBe('main')
  expect(primaryBranchName([br('master'), br('feat/x')], null)).toBe('master')
  expect(primaryBranchName([br('develop'), br('feat/x')], null)).toBe(null)
  expect(primaryBranchName([], 'main')).toBe(null)
})

it('pinPrimaryFirst moves the primary ref to the front, order otherwise stable', () => {
  const branches = [br('feat/x'), br('main'), br('pr-38')]
  expect(pinPrimaryFirst(branches, 'main').map(b => b.name)).toEqual(['main', 'feat/x', 'pr-38'])
  // Already first, no match or no primary: the very same array comes back.
  expect(pinPrimaryFirst(branches, 'feat/x')).toBe(branches)
  expect(pinPrimaryFirst(branches, 'release')).toBe(branches)
  expect(pinPrimaryFirst(branches, null)).toBe(branches)
  // Remote tracking refs pin by their full name.
  const remote = [br('origin/release'), br('origin/main')]
  expect(pinPrimaryFirst(remote, 'origin/main').map(b => b.name)).toEqual(['origin/main', 'origin/release'])
})

it('primaryRemoteRef resolves the remote primary from the remote refs alone', () => {
  // PR #39 R1: with no local `main` / `develop`, the remote section must still
  // lead with its own primary ref, so this never consults the local list.
  const remote = [br('origin/feature'), br('origin/main')]
  expect(primaryRemoteRef(remote, 'origin', 'main')).toBe('origin/main')
  expect(primaryRemoteRef([br('origin/feature'), br('origin/develop')], 'origin', 'develop')).toBe('origin/develop')
  // The repo default wins; main / master are only fallbacks.
  expect(primaryRemoteRef([br('origin/main'), br('origin/develop')], 'origin', 'develop')).toBe('origin/develop')
  expect(primaryRemoteRef([br('origin/master')], 'origin', 'main')).toBe('origin/master')
  expect(primaryRemoteRef(remote, 'origin', null)).toBe('origin/main')
  // Another remote's refs, no remote name and a missing fallback: nothing to pin.
  expect(primaryRemoteRef([br('upstream/main')], 'origin', 'main')).toBe(null)
  expect(primaryRemoteRef(remote, null, 'main')).toBe(null)
  expect(primaryRemoteRef([br('origin/release')], 'origin', null)).toBe(null)
})

it('the pinned remote primary folds to the first row of its dir', () => {
  const remote = [br('origin/feature'), br('origin/develop')]
  const tree = buildBranchTree(pinPrimaryFirst(remote, primaryRemoteRef(remote, 'origin', 'develop')))
  expect(dirAt(tree, 0).children.map(c => c.path)).toEqual(['origin/develop', 'origin/feature'])
})

it('folds a wide level of dirs in input order', () => {
  // R2: dirs are indexed by absolute path, so a wide level must still group and
  // keep host order (regression guard for the old per-level sibling rescan).
  const wide = Array.from({ length: 2000 }, (_, i) => br(`d${i}/x`))
  const tree = buildBranchTree(wide)
  expect(tree.length).toBe(2000)
  expect([nodeAt(tree, 0).label, nodeAt(tree, 1999).label]).toEqual(['d0', 'd1999'])
  expect([nodeAt(tree, 0).path, nodeAt(dirAt(tree, 1999).children, 0).path]).toEqual(['d0', 'd1999/x'])
})

it('folds a wide sibling list under one dir without reordering', () => {
  const wide = Array.from({ length: 3000 }, (_, i) => br(`feat/b${i}`))
  const tree = buildBranchTree(wide)
  expect(tree.length).toBe(1)
  expect(tree[0]!.label).toBe('feat')
  expect(dirAt(tree, 0).children.length).toBe(3000)
  expect([nodeAt(dirAt(tree, 0).children, 0).label, nodeAt(dirAt(tree, 0).children, 2999).label]).toEqual(['b0', 'b2999'])
})

it('keeps a wide, deep ref set linked to the right parents', () => {
  const items: GitBranch[] = []
  for (let i = 0; i < 500; i++) items.push(br(`team${i}/feature/one`), br(`team${i}/feature/two`), br(`team${i}/hotfix`))
  items.push(br('team0/feature')) // a ref named like its dir attaches as `self`
  const tree = buildBranchTree(items)
  const seen: string[] = []
  const walk = (nodes: readonly BranchTreeNode[], prefix: string): void => {
    for (const node of nodes) {
      expect(node.path).toBe(`${prefix}${node.label}`)
      if (node.kind === 'leaf') { seen.push(node.path); continue }
      if (node.self !== null) { expect(node.self.name).toBe(node.path); seen.push(node.self.name) }
      walk(node.children, `${node.path}/`)
    }
  }
  walk(tree, '')
  expect(seen.length).toBe(items.length)
  expect([...seen].sort()).toEqual(items.map(b => b.name).sort())
})

it('buildLocalBranchSection pins the current branch, then the primary', () => {
  const branches = [br('feat/x'), br('main'), br('pr-38'), br('release/1.0')]
  const { pinned, nodes } = buildLocalBranchSection(branches, 'feat/x', 'main')
  expect(pinned.map(b => b.name), 'current first, primary second').toEqual(['feat/x', 'main'])
  expect(pinned[0], 'the original object is pinned').toBe(branches[0])
  // Both left the tree; the rest keeps the input order.
  expect(nodes.map(n => n.label)).toEqual(['pr-38', 'release'])
})

it('a current branch that is also the primary pins once', () => {
  const branches = [br('feat/x'), br('main')]
  const { pinned, nodes } = buildLocalBranchSection(branches, 'main', 'main')
  expect(pinned.map(b => b.name)).toEqual(['main'])
  expect(nodes.map(n => n.label)).toEqual(['feat'])
})

it('a slashed current branch is pinned in full and never duplicated in the tree', () => {
  const branches = [br('feat/x'), br('feat/y'), br('main')]
  const { pinned, nodes } = buildLocalBranchSection(branches, 'feat/x', 'main')
  expect(pinned.map(b => b.name)).toEqual(['feat/x', 'main'])
  const leaves: string[] = []
  const walk = (list: readonly BranchTreeNode[]): void => {
    for (const node of list) {
      if (node.kind === 'leaf') leaves.push(node.path)
      else walk(node.children)
    }
  }
  walk(nodes)
  expect(leaves, 'the pinned ref is gone from its directory').toEqual(['feat/y'])
  expect(nodes.map(n => n.label)).toEqual(['feat'])
})

it('a detached HEAD, a stale current or a missing primary pins only what exists', () => {
  const branches = [br('main'), br('feat/x'), br('pr-38')]
  // Detached HEAD: only the primary is pinned.
  const detached = buildLocalBranchSection(branches, null, 'main')
  expect(detached.pinned.map(b => b.name)).toEqual(['main'])
  expect(detached.nodes.map(n => n.label)).toEqual(['feat', 'pr-38'])
  // Nothing to pin: the tree is the plain one.
  const none = buildLocalBranchSection(branches, null, null)
  expect(none.pinned).toEqual([])
  expect(none.nodes).toEqual(buildBranchTree(branches))
  // A primary missing locally, and a current that is no longer in the list.
  const missing = buildLocalBranchSection(branches, 'feat/x', 'release')
  expect(missing.pinned.map(b => b.name)).toEqual(['feat/x'])
  expect(missing.nodes.map(n => n.label)).toEqual(['main', 'pr-38'])
  const stale = buildLocalBranchSection(branches, 'gone', 'main')
  expect(stale.pinned.map(b => b.name)).toEqual(['main'])
})

it('buildLocalBranchSection never mutates its input', () => {
  const branches = [br('main'), br('feat/x')]
  const snapshot = JSON.stringify(branches)
  buildLocalBranchSection(branches, 'feat/x', 'main')
  expect(JSON.stringify(branches)).toBe(snapshot)
  expect(branches.length).toBe(2)
})
