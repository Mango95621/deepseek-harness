/**
 * Naming the repository a Git Flow start runs in, when the primary checkout
 * cannot be described. A primary the host named by a path that is only
 * separators has no directory name to take, and an empty display label names
 * nothing: the first still has the row's own checkout name to fall back on,
 * the second must say "cannot say" rather than keep a blank name.
 */
import { expect, it } from 'vitest'

import { flowRepoContext } from '../src/client/testkit.ts'
import type { GitRepoEntry } from '../src/types.ts'

function row(path: string, over: Partial<GitRepoEntry> = {}): GitRepoEntry {
  return { path, root: path === '' ? '/primary' : `/primary/${path}`, name: 'checkout', kind: 'workspace', ...over }
}

it('a primary path with no segments leaves the checkout name as the repository name', () => {
  // The list named a primary, but its path carries no directory name (only
  // separators). The row's own display name is the remaining evidence, and the
  // pool prefix stays the primary path the host gave.
  const repos = [row('', { root: '/primary', name: 'dsh-worktree', role: 'main', primaryRoot: '/'.repeat(3) })]
  expect(flowRepoContext(repos, '')).toEqual({ name: 'dsh-worktree', poolBase: '/'.repeat(3) })
})

it('a primary named by its real directory name wins over the checkout name', () => {
  // The control for the case above: with a usable primary path the repository
  // is named after it, not after the linked checkout the row describes.
  const repos = [row('', { root: '/primary', name: 'dsh-panel-feature', role: 'main', primaryRoot: '/w/dsh-panel' })]
  expect(flowRepoContext(repos, '')).toEqual({ name: 'dsh-panel', poolBase: '/w/dsh-panel' })
})

it('an empty display label cannot name the repository', () => {
  // A workspace file may carry `"name": ""`. The label is present, so it wins
  // over every fallback — and an empty name is not a name.
  const repos = [row('', { root: '/primary', name: 'checkout', role: 'main', label: '' })]
  expect(flowRepoContext(repos, '')).toBeNull()
})

it('a label names a repository the list could otherwise not prove', () => {
  // The label is the workspace file's own naming; without it, a linked
  // checkout with no primary path proves nothing.
  const labelled = [row('', { root: '/primary', name: 'checkout', role: 'linked', label: 'monorepo' })]
  expect(flowRepoContext(labelled, '')).toBeNull()
  const mainRow = [row('', { root: '/primary', name: 'checkout', role: 'main', label: 'monorepo' })]
  expect(flowRepoContext(mainRow, '')).toEqual({ name: 'monorepo', poolBase: '' })
})

it('a selection the list does not carry has no repository context', () => {
  const repos = [row('', { root: '/primary', name: 'checkout', role: 'main' })]
  expect(flowRepoContext(repos, 'elsewhere')).toBeNull()
})
