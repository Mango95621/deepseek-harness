/**
 * Which repository row a live session directory belongs to (ADR-0041).
 *
 * The follow switch may only ever move the panel within the session's own
 * repository family. The load-bearing properties: the most specific row wins,
 * so a worktree nested in the main checkout is never mistaken for the main row;
 * a row the host refused (disabled) or a foreign checkout (`role: 'repo'`,
 * scanned nested repositories and `.code-workspace` roots) stops the walk
 * instead of falling back to an ancestor row; and a session created in a linked
 * worktree follows the workspace row it carries. Path comparison must survive
 * trailing separators, POSIX prefix lookalikes, and Windows drive-letter case.
 */
import { expect, it } from 'vitest'

import { checkoutForDirectory, atCheckoutRoot, planFollow } from '../src/client/testkit.ts'
import type { GitRepoEntry } from '../src/client/types.ts'
import type { FollowPlan, FollowPlanInput } from '../src/client/follow-checkout.ts'

/** A repository list row; only the fields the lookup reads. */
function row (path: string, root: string, extra: Partial<GitRepoEntry> = {}): GitRepoEntry {
  return { path, root, name: root.split('/').at(-1) || root, kind: path === '' ? 'workspace' : 'nested', ...extra }
}

const MAIN = row('', '/repo', { role: 'main' })
const LINKED = row('.agents/worktrees/feat/x', '/repo/.agents/worktrees/feat/x', { role: 'linked' })

it('a session in its own checkout follows the workspace row', () => {
  expect(checkoutForDirectory('/repo', [MAIN, LINKED])).toBe(MAIN)
  expect(checkoutForDirectory('/repo/src/deep', [MAIN, LINKED])).toBe(MAIN)
  expect(checkoutForDirectory('/repo/', [MAIN, LINKED]), 'a trailing separator is the same directory').toBe(MAIN)
})

it('a linked worktree nested in the main checkout wins over the main row', () => {
  const rows = [LINKED, MAIN]
  expect(checkoutForDirectory('/repo/.agents/worktrees/feat/x', rows)).toBe(LINKED)
  expect(checkoutForDirectory('/repo/.agents/worktrees/feat/x/src', rows)).toBe(LINKED)
  expect(checkoutForDirectory('/repo/.agents/worktrees/feat/x/', rows)).toBe(LINKED)
})

it('the longest root wins regardless of row order', () => {
  const nested = row('.agents/worktrees/feat/x/a', '/repo/.agents/worktrees/feat/x/a', { role: 'linked' })
  expect(checkoutForDirectory('/repo/.agents/worktrees/feat/x/a/src', [MAIN, LINKED, nested])).toBe(nested)
  expect(checkoutForDirectory('/repo/.agents/worktrees/feat/x/src', [MAIN, LINKED, nested])).toBe(LINKED)
})

it('a session created in a linked worktree follows the workspace row it carries', () => {
  // The workspace row is the session's own checkout whatever git calls it;
  // the primary work tree is then just another row.
  const own = row('', '/repo/.agents/worktrees/feat/x', { role: 'linked' })
  const primary = row('../..', '/repo', { role: 'main' })
  expect(checkoutForDirectory('/repo/.agents/worktrees/feat/x/src', [own, primary])).toBe(own)
  expect(checkoutForDirectory('/repo/src', [own, primary])).toBe(primary)
})

it('a disabled row is never followed and never falls back to its parent', () => {
  const stale = row('gone', '/repo/gone', { role: 'linked', disabled: 'stale' })
  const outside = row('../spike', '/repo/spike', { role: 'linked', disabled: 'outside' })
  expect(checkoutForDirectory('/repo/gone', [MAIN, stale])).toBe(undefined)
  expect(checkoutForDirectory('/repo/gone/src', [MAIN, stale])).toBe(undefined)
  expect(checkoutForDirectory('/repo/spike', [MAIN, outside])).toBe(undefined)
  // A disabled row elsewhere changes nothing.
  expect(checkoutForDirectory('/repo/src', [MAIN, stale])).toBe(MAIN)
})

it('foreign checkouts are refused, not attributed to the enclosing repository', () => {
  const site = row('site', '/repo/site', { role: 'repo' })
  const external = row('/elsewhere/tools', '/elsewhere/tools', { kind: 'external', role: 'repo' })
  expect(checkoutForDirectory('/repo/site/src', [MAIN, site])).toBe(undefined)
  expect(checkoutForDirectory('/repo/site', [MAIN, site])).toBe(undefined)
  expect(checkoutForDirectory('/elsewhere/tools/src', [external])).toBe(undefined)
  // Outside the foreign row, the session's own checkout still matches.
  expect(checkoutForDirectory('/repo/src', [MAIN, site])).toBe(MAIN)
  // A row without a role is not proof of the session's family either.
  const roleless = row('libs/a', '/repo/libs/a')
  expect(checkoutForDirectory('/repo/libs/a/src', [MAIN, roleless])).toBe(undefined)
})

it('prefix lookalikes are not descendants', () => {
  expect(checkoutForDirectory('/repo-extra', [MAIN])).toBe(undefined)
  expect(checkoutForDirectory('/repo-extra/src', [MAIN])).toBe(undefined)
  expect(checkoutForDirectory('/repository', [MAIN])).toBe(undefined)
})

it('windows paths compare case-insensitively and by either separator', () => {
  const win = row('.agents/worktrees/x', 'C:\\Work\\Repo\\.agents\\worktrees\\x', { role: 'linked' })
  const main = row('', 'C:\\Work\\Repo', { role: 'main' })
  expect(checkoutForDirectory('c:/work/repo/.agents/worktrees/x/src', [main, win])).toBe(win)
  expect(checkoutForDirectory('C:/WORK/REPO/src', [main, win])).toBe(main)
  expect(checkoutForDirectory('C:/Work/Repo-extra', [main])).toBe(undefined)
  // POSIX is case-sensitive.
  expect(checkoutForDirectory('/Repo', [MAIN])).toBe(undefined)
})

it('an empty or missing directory follows nothing', () => {
  expect(checkoutForDirectory(null, [MAIN])).toBe(undefined)
  expect(checkoutForDirectory(undefined, [MAIN])).toBe(undefined)
  expect(checkoutForDirectory('', [MAIN])).toBe(undefined)
  expect(checkoutForDirectory('/repo', [])).toBe(undefined)
})

it('atCheckoutRoot separates the exact root from a subdirectory', () => {
  const row = { path: '', root: '/repo', name: 'repo', kind: 'workspace', role: 'main' }
  expect(atCheckoutRoot('/repo', row)).toBe(true)
  expect(atCheckoutRoot('/repo/', row), 'a trailing separator still names the root').toBe(true)
  expect(atCheckoutRoot('/repo/sub', row), 'a subdirectory is not the root').toBe(false)
  const windows = { path: 'C:\\Repo', root: 'C:\\Repo', name: 'repo', kind: 'workspace', role: 'main' }
  expect(atCheckoutRoot('c:/repo', windows), 'Windows paths compare case-insensitively').toBe(true)
  expect(atCheckoutRoot(null, row)).toBe(false)
})

const SITE = row('site', '/repo/site', { role: 'repo' })

const FOLLOW_READY = {
  enabled: true, known: true, cwd: null, pending: null, refetched: null, force: false, manual: null, releasedRevision: null,
}

function plan (overrides: Partial<FollowPlanInput> = {}): FollowPlan {
  return planFollow({
    sessionDirectory: LINKED.root,
    repos: [MAIN, LINKED, SITE],
    repo: '',
    followSession: true,
    followSessionKnown: true,
    hasRepoPick: false,
    pickRevision: 0,
    repoListReady: true,
    listIncomplete: false,
    repoProbeFailed: false,
    state: { ...FOLLOW_READY },
    ...overrides,
  })
}

it('planFollow follows an exact checkout on the first run', () => {
  const decision = plan()
  expect(decision.action).toEqual({ kind: 'follow', path: LINKED.path })
  expect(decision.state.cwd).toBe(LINKED.root)
  expect(decision.state.pending).toBe(null)
})

it('planFollow keeps a manual pick on the first run of a mount', () => {
  const decision = plan({ repo: SITE.path, hasRepoPick: true })
  expect(decision.action).toEqual({ kind: 'none' })
  expect(decision.state.manual, 'the pick is recorded as the protected selection').toBe(SITE.path)
  expect(decision.state.pending, 'the directory stays pending as the fallback target').toBe(LINKED.root)
})

it('planFollow keeps the manual pick on later runs of the same directory', () => {
  // Without the explicit record the second run would fall through to the
  // follow: `first` is false and the pending window alone is not a promise.
  const state = { ...FOLLOW_READY, cwd: LINKED.root, pending: LINKED.root, manual: SITE.path }
  const decision = plan({ repos: [MAIN, LINKED, SITE], repo: SITE.path, hasRepoPick: true, state })
  expect(decision.action).toEqual({ kind: 'none' })
  expect(decision.state.manual).toBe(SITE.path)
})

it('planFollow re-arms the follow when the host refuses the manual pick', () => {
  // The repair cleared the selection (repo is back to '', nothing is recorded
  // as picked). The pending directory is what lets the same mount follow it.
  const state = { ...FOLLOW_READY, cwd: LINKED.root, pending: LINKED.root, manual: SITE.path }
  const decision = plan({ repos: [MAIN, LINKED, SITE], repo: '', hasRepoPick: false, state })
  expect(decision.action).toEqual({ kind: 'follow', path: LINKED.path })
  expect(decision.state.manual, 'the released pick is no longer protected').toBe(null)
  expect(decision.state.pending).toBe(null)
})

it('planFollow clears the protected pick when the directory changes', () => {
  const state = { ...FOLLOW_READY, cwd: LINKED.root, pending: LINKED.root, manual: SITE.path }
  const decision = plan({
    sessionDirectory: MAIN.root,
    repos: [MAIN, LINKED, SITE],
    repo: SITE.path,
    hasRepoPick: true,
    state,
  })
  expect(decision.action).toEqual({ kind: 'follow', path: MAIN.path })
  expect(decision.state.manual).toBe(null)
})

it('planFollow lets a directory change re-arm the follow past a manual pick', () => {
  const decision = plan({
    sessionDirectory: MAIN.root,
    repo: SITE.path,
    hasRepoPick: true,
    state: { ...FOLLOW_READY, cwd: LINKED.root, pending: null },
  })
  expect(decision.action).toEqual({ kind: 'follow', path: MAIN.path })
  expect(decision.state.cwd).toBe(MAIN.root)
})

it('planFollow keeps a manual pick made while the list refetch is pending', () => {
  // The session entered a directory no row names yet; the one refetch is in
  // flight when the user picks another checkout. The pick must survive the
  // list that lands afterwards.
  const decision = plan({
    repos: [MAIN, SITE],
    repo: SITE.path,
    hasRepoPick: true,
    state: { ...FOLLOW_READY, cwd: LINKED.root, pending: LINKED.root, refetched: LINKED.root },
  })
  expect(decision.action).toEqual({ kind: 'none' })
  expect(decision.state.manual).toBe(SITE.path)
  expect(decision.state.pending, 'the directory stays pending behind the pick').toBe(LINKED.root)
})

it('planFollow keeps a manual pick when the worktree probe failed', () => {
  const decision = plan({
    repos: [MAIN],
    repo: SITE.path,
    hasRepoPick: true,
    listIncomplete: true,
    repoProbeFailed: true,
    state: { ...FOLLOW_READY, cwd: LINKED.root, pending: LINKED.root },
  })
  expect(decision.action).toEqual({ kind: 'none' })
  expect(decision.state.manual).toBe(SITE.path)
  expect(decision.state.pending, 'an incomplete list keeps the directory pending, not decided').toBe(LINKED.root)
})

it('planFollow keeps a manual pick when the list is only truncated', () => {
  // Absence from a list cut at its row ceiling is not evidence the checkout is
  // gone, exactly as for a failed probe (ADR-0035 §3). Following still works off
  // the rows it does carry — see the covering-row case below.
  const decision = plan({
    repos: [MAIN],
    repo: SITE.path,
    hasRepoPick: true,
    listIncomplete: true,
    state: { ...FOLLOW_READY, cwd: LINKED.root, pending: LINKED.root },
  })
  expect(decision.action).toEqual({ kind: 'none' })
  expect(decision.state.manual).toBe(SITE.path)
})

it('planFollow follows a covering row when the list was only truncated', () => {
  // A truncated list is not a failed probe: the row that covers the directory is
  // known, so the session can follow it. Treating truncation as "probe failed"
  // parked the session on the enclosing checkout with no way to notice.
  // A worktree created during the session: the last list only knows the
  // enclosing main checkout, so the follow lands there until the row arrives.
  const directory = MAIN.root + '/.agents/worktrees/feat/fresh'
  const state = { ...FOLLOW_READY, cwd: directory, pending: directory, refetched: directory }
  const decision = plan({
    sessionDirectory: directory, repos: [MAIN], repo: SITE.path, state,
    listIncomplete: true, repoProbeFailed: false,
  })
  expect(decision.action).toEqual({ kind: 'follow', path: MAIN.path })
})

it('planFollow refetches once for a directory no row names', () => {
  const state = { ...FOLLOW_READY }
  const first = plan({ repos: [MAIN], state })
  expect(first.action).toEqual({ kind: 'refetch' })
  expect(first.state.refetched).toBe(LINKED.root)
  const second = plan({ repos: [MAIN], state: first.state })
  expect(second.action).toEqual({ kind: 'none' })
})

it('planFollow waits out a failed probe and follows once the row arrives', () => {
  const state = { ...FOLLOW_READY, cwd: LINKED.root, pending: LINKED.root, refetched: LINKED.root }
  const failed = plan({ repos: [MAIN], repoProbeFailed: true, state })
  expect(failed.action).toEqual({ kind: 'none' })
  expect(failed.state.pending).toBe(LINKED.root)
  const recovered = plan({ repos: [MAIN, LINKED], repoProbeFailed: false, state: failed.state })
  expect(recovered.action).toEqual({ kind: 'follow', path: LINKED.path })
  expect(recovered.state.pending).toBe(null)
})

it('planFollow treats the first ready sample as an observation, not a flip', () => {
  const decision = plan({
    followSessionKnown: false,
    state: { ...FOLLOW_READY, known: false },
  })
  expect(decision.action).toEqual({ kind: 'none' })
  expect(decision.state.known).toBe(false)
  const observed = plan({ state: { ...FOLLOW_READY, known: false } })
  expect(observed.action).toEqual({ kind: 'follow', path: LINKED.path })
  expect(observed.state.known).toBe(true)
  expect(observed.state.force).toBe(false)
})

it('planFollow follows past a manual pick when the setting is turned on', () => {
  const decision = plan({
    repo: SITE.path,
    hasRepoPick: true,
    state: { ...FOLLOW_READY, enabled: false, force: true },
  })
  expect(decision.action).toEqual({ kind: 'follow', path: LINKED.path })
  expect(decision.state.force).toBe(false)
})

it('planFollow does nothing with the setting off or the list unready', () => {
  expect(plan({ followSession: false }).action).toEqual({ kind: 'none' })
  expect(plan({ repoListReady: false }).action).toEqual({ kind: 'none' })
  expect(plan({ sessionDirectory: null }).action).toEqual({ kind: 'none' })
})

it('planFollow does not switch to the checkout already selected', () => {
  const decision = plan({ sessionDirectory: MAIN.root, repo: '', repos: [MAIN] })
  expect(decision.action).toEqual({ kind: 'none' })
  expect(decision.state.pending).toBe(null)
})

it('planFollow does not take a pick the move released as new intent', () => {
  // The directory moved and released the user's SITE pick: the selection still
  // names SITE, but nothing was clicked after the move, so the follow resumes.
  const decision = plan({
    repo: SITE.path,
    hasRepoPick: true,
    pickRevision: 2,
    state: { ...FOLLOW_READY, cwd: LINKED.root, pending: LINKED.root, releasedRevision: 2 },
  })
  expect(decision.action).toEqual({ kind: 'follow', path: LINKED.path })
  expect(decision.state.manual).toBe(null)
})

it('planFollow takes a later pick of the released row as new intent', () => {
  // The repair dropped the refused SITE pick and the user clicked SITE again:
  // the selector is the same, the revision is not.
  const decision = plan({
    repo: SITE.path,
    hasRepoPick: true,
    pickRevision: 3,
    state: { ...FOLLOW_READY, cwd: LINKED.root, pending: LINKED.root, releasedRevision: 2 },
  })
  expect(decision.action).toEqual({ kind: 'none' })
  expect(decision.state.manual).toBe(SITE.path)
  expect(decision.state.pending).toBe(LINKED.root)
})

it('planFollow records a re-pick while the released scan is still pending', () => {
  const decision = plan({
    repo: SITE.path,
    hasRepoPick: true,
    pickRevision: 4,
    repoListReady: false,
    state: { ...FOLLOW_READY, cwd: LINKED.root, pending: LINKED.root, releasedRevision: 3 },
  })
  expect(decision.action).toEqual({ kind: 'none' })
  expect(decision.state.manual, 'the answer that lands later cannot replay the older intent').toBe(SITE.path)
})
