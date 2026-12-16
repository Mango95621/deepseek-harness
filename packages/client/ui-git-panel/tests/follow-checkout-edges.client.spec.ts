/**
 * Follow-checkout shapes the common cases do not reach: a checkout at the
 * filesystem root (which covers everything below it and whose own path
 * normalizes to a single separator), a directory that did not move and has no
 * pending answer, and a manual pick that names the very row already covering
 * the directory — there is nothing to switch to, so the pick is let go.
 */
import { expect, it } from 'vitest'

import { atCheckoutRoot, checkoutForDirectory, planFollow } from '../src/client/testkit.ts'
import type { FollowPlanInput, FollowPlanState } from '../src/client/follow-checkout.ts'
import type { GitRepoEntry } from '../src/types.ts'

const ROOT_ROW: GitRepoEntry = { path: '', root: '/', name: 'root', kind: 'workspace', role: 'main' }

function baseState(over: Partial<FollowPlanState> = {}): FollowPlanState {
  return {
    enabled: true, known: true, cwd: null, pending: null, refetched: null, force: false, manual: null, releasedRevision: null,
    ...over,
  }
}

function input(over: Partial<FollowPlanInput> = {}): FollowPlanInput {
  return {
    sessionDirectory: '/srv/app',
    repos: [ROOT_ROW],
    repo: '',
    followSession: true,
    followSessionKnown: true,
    hasRepoPick: false,
    pickRevision: 0,
    repoListReady: true,
    listIncomplete: false,
    repoProbeFailed: false,
    state: baseState(),
    ...over,
  }
}

it('a checkout at the filesystem root covers every absolute path below it', () => {
  expect(checkoutForDirectory('/srv/app', [ROOT_ROW])).toBe(ROOT_ROW)
  // The root is also its own exact checkout, and its descendants are not.
  expect(atCheckoutRoot('/', ROOT_ROW)).toBe(true)
  expect(atCheckoutRoot('/srv', ROOT_ROW)).toBe(false)
  // A root spelled with trailing separators is the same directory.
  expect(atCheckoutRoot('/srv/', { root: '/srv' })).toBe(true)
})

it('a directory that did not move and has no pending answer does nothing at all', () => {
  const state = baseState({ cwd: '/srv/app' })
  const plan = planFollow(input({ state }))
  // The previous run already decided this directory (pending is null): the
  // effect must not re-decide, and must not touch the state it was given.
  expect(plan.action).toEqual({ kind: 'none' })
  expect(plan.state).toEqual(state)
  expect(plan.state).not.toBe(state)
})

it('a manual pick naming the row that already covers the directory is let go', () => {
  // The pick names the workspace row at the directory itself, which is exactly
  // what following would select: keeping it protected would only hold a pending
  // answer open for a switch that can never happen.
  const state = baseState({ cwd: '/', pending: '/' })
  const plan = planFollow(input({
    state,
    sessionDirectory: '/',
    repo: '',
    hasRepoPick: true,
    pickRevision: 1,
  }))
  expect(plan.action).toEqual({ kind: 'none' })
  expect(plan.state.manual, 'the pick is released').toBe(null)
  expect(plan.state.pending, 'and nothing is left waiting').toBe(null)
  expect(plan.state.force).toBe(false)
})

it('a pick naming the covering row still asks once whether a closer checkout exists', () => {
  // Directory below the row rather than at it: the pick is released the same
  // way, but the panel refetches once before following the enclosing row.
  const state = baseState({ cwd: '/srv/app', pending: '/srv/app' })
  const plan = planFollow(input({ state, repo: '', hasRepoPick: true, pickRevision: 1 }))
  expect(plan.action).toEqual({ kind: 'refetch' })
  expect(plan.state.manual).toBe(null)
  expect(plan.state.refetched).toBe('/srv/app')
})
