/**
 * The composer marker's two halves.
 *
 * The two checkout kinds name different things: a primary checkout by its
 * directory plus the branch, a linked worktree by its branch plus the kind. The
 * worktree directory is usually the branch name already, so repeating both
 * would print the same long string twice — the layout fix keeps long names from
 * overflowing the pill, but only this rule stops it from showing the same name
 * on both sides.
 */
import { expect, it } from 'vitest'

import { pillLabel } from '../src/client/testkit.ts'

const DETACHED = '游离 HEAD'
const WORKTREE = 'worktree'

it('a primary checkout is named by its directory and branch', () => {
  expect(pillLabel('/Users/x/workspace/dsh-git-panel', 'feat/pill', 'main', DETACHED, WORKTREE)).toEqual({ head: 'dsh-git-panel', suffix: 'feat/pill', linked: false })
})

it('a detached primary checkout keeps the detached copy inside the parentheses', () => {
  expect(pillLabel('/Users/x/workspace/dsh-git-panel', null, 'main', DETACHED, WORKTREE)).toEqual({ head: 'dsh-git-panel', suffix: DETACHED, linked: false })
})

it('a host without the role field keeps the primary form', () => {
  expect(pillLabel('/Users/x/workspace/dsh-git-panel', 'main', undefined, DETACHED, WORKTREE)).toEqual({ head: 'dsh-git-panel', suffix: 'main', linked: false })
})

it('a linked worktree is named by its branch, with the kind in the parentheses', () => {
  expect(pillLabel('/Users/x/workspace/dsh-git-panel/.agents/worktrees/fix-pill', 'feat/pill-worktree-label', 'linked', DETACHED, WORKTREE)).toEqual({ head: 'feat/pill-worktree-label', suffix: WORKTREE, linked: true })
})

it('a detached linked worktree falls back to its directory name', () => {
  expect(pillLabel('/Users/x/workspace/dsh-git-panel/.agents/worktrees/fix-pill', null, 'linked', DETACHED, WORKTREE)).toEqual({ head: 'fix-pill', suffix: WORKTREE, linked: true })
})

it('the directory name survives both separator styles and a trailing slash', () => {
  expect(pillLabel('/srv/repos/dsh-git-panel/', 'main', 'main', DETACHED, WORKTREE).head).toBe('dsh-git-panel')
  expect(pillLabel('C:\\repos\\dsh-git-panel', 'main', 'main', DETACHED, WORKTREE).head).toBe('dsh-git-panel')
  expect(pillLabel('/', null, 'linked', DETACHED, WORKTREE).head, 'a separator-only root keeps its path').toBe('/')
})
