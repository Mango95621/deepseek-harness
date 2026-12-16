/**
 * The Git overview's row menus: a branch row and a commit row. Pure builders,
 * asserted without React — the destructive entries must open the overview's
 * own dialogs (never act directly), and the busy flag disables the writes.
 */
import { expect, it } from 'vitest'

import type { GitKey } from '../src/client/locales.ts'
import type { MenuCallbacks, MenuEnv } from '../src/client/menu-actions.ts'
import type { BranchTargetValue, CommitTargetValue, MenuIdentity } from '../src/client/menu-owners.ts'
import type { OverviewMenuCommands, OverviewMenuFacts } from '../src/client/overview-menu.ts'
import { MENU_KIND, branchMenuActions, commitMenuActions } from '../src/client/testkit.ts'

/** One command a menu entry ran, as the case recorded it. */
type LogRow =
  | ['switch', string]
  | ['filter', string | null]
  | ['tag', string]
  | ['pushTag', string | undefined, string, readonly string[]]
  | ['delete', string]
  | ['deleteRemote', string | undefined]
  | ['create', string, string]
  | ['merge', string, string]
  | ['pick', string]
  | ['revert', string]
  | ['reset', string]
  | ['checkout', string]
  | ['flowStart', string]
  | ['flowStart', string, string]
  | ['flowFinish', string, string]
  | ['flowIntegrate']
  | ['quote', string]

const t = (key: GitKey): string => key
const CALLBACKS: MenuCallbacks = { compareRevision: () => {}, compareRef: () => {}, showHistory: () => {}, quote: () => {} }
/** The translate, the absent menu service and the facts a row reads. */
const env = (canQuote = false): MenuEnv => ({
  t,
  menus: undefined,
  facts: { isGit: true, revDiff: true, pathHistory: true, canQuote },
  callbacks: CALLBACKS,
  writeClipboard: async () => true,
})

function commands (log: LogRow[]): OverviewMenuCommands {
  return {
    switchBranch: value => log.push(['switch', value.name]),
    filterRef: ref => log.push(['filter', ref]),
    openTagCreate: value => log.push(['tag', value.hash]),
    pushTag: (value, name, remotes) => log.push(['pushTag', value.ref, name, remotes]),
    openBranchDelete: value => log.push(['delete', value.name]),
    openRemoteBranchDelete: value => log.push(['deleteRemote', value.ref]),
    openBranchCreate: target => log.push(['create', target.start, target.label]),
    openBranchMerge: target => log.push(['merge', target.start, target.label]),
    openCherryPick: value => log.push(['pick', value.hash]),
    openRevert: value => log.push(['revert', value.hash]),
    openReset: value => log.push(['reset', value.hash]),
    openCheckout: value => log.push(['checkout', value.hash]),
    openFlowStart: (flow, base) => log.push(base === undefined ? ['flowStart', flow] : ['flowStart', flow, base]),
    openFlowFinish: (flow, branchName) => log.push(['flowFinish', flow, branchName]),
    openFlowIntegrate: () => log.push(['flowIntegrate']),
    quote: text => log.push(['quote', text]),
  }
}

const identity: MenuIdentity = { sessionId: 's', owner: 'p', repo: '' }
const branch: BranchTargetValue = { ...identity, name: 'main', isCurrent: false, isRemote: false }
const commit: CommitTargetValue = { ...identity, hash: 'a1b2c3d4e5', shortHash: 'a1b2c3d', subject: 'fix: the thing' }

it('a branch row offers switch, history and the copy', () => {
  const log: LogRow[] = []
  const actions = branchMenuActions(branch, env(), commands(log), { busy: false })
  expect(actions.map(a => a.id)).toEqual(['switch-branch', 'show-history', 'copy-branch'])
  void actions[0]!.run!()
  void actions[1]!.run!()
  expect(log).toEqual([['switch', 'main'], ['filter', 'main']])
})

it('the current branch has no switch entry', () => {
  const actions = branchMenuActions({ ...branch, isCurrent: true }, env(), commands([]), { busy: false })
  expect(actions.map(a => a.id)).toEqual(['show-history', 'copy-branch'])
})

it('a remote row switches through the tracking map, not as a local name', () => {
  const log: LogRow[] = []
  const actions = branchMenuActions({ ...branch, isRemote: true }, env(), commands(log), { busy: false })
  expect(actions[0]!.label).toBe('menu.switchToTracking')
  void actions[0]!.run!()
  expect(log).toEqual([['switch', 'main']])
})

it('a busy overview offers the writes but disabled', () => {
  const actions = branchMenuActions(branch, env(), commands([]), { busy: true })
  expect(actions[0]!.disabled).toBe(true)
})

it('a host with the branch-delete capability offers the delete for a local row', () => {
  const log: LogRow[] = []
  const actions = branchMenuActions(branch, env(), commands(log), { busy: false, branchDelete: true })
  expect(actions.map(a => a.id)).toEqual(['switch-branch', 'show-history', 'copy-branch', 'delete-branch'])
  const del = actions[3]!
  expect(del.danger).toBe(true)
  expect(del.separatorBefore, 'the delete sits below its own separator').toBe(true)
  expect(del.disabled).toBe(false)
  void del.run!()
  expect(log, 'the entry only opens the confirmation').toEqual([['delete', 'main']])
})

it('the branch-delete entry is gated on the host capability', () => {
  const actions = branchMenuActions(branch, env(), commands([]), { busy: false })
  expect(!actions.some(a => a.id === 'delete-branch')).toBeTruthy()
})

it('the checked-out branch and remote rows offer no delete', () => {
  const current = branchMenuActions({ ...branch, isCurrent: true }, env(), commands([]), { busy: false, branchDelete: true })
  expect(!current.some(a => a.id === 'delete-branch'), 'git refuses deleting the checked-out branch').toBeTruthy()
  const remote = branchMenuActions({ ...branch, isRemote: true }, env(), commands([]), { busy: false, branchDelete: true })
  expect(!remote.some(a => a.id === 'delete-branch'), 'the panel never deletes a remote ref').toBeTruthy()
})

it('a busy overview disables the branch delete too', () => {
  const actions = branchMenuActions(branch, env(), commands([]), { busy: true, branchDelete: true })
  expect(actions.find(a => a.id === 'delete-branch')!.disabled).toBe(true)
})

it('a remote row offers the remote delete only with the capability and its full ref', () => {
  const remote = { ...branch, isRemote: true, ref: 'refs/remotes/origin/feature/x' }
  const log: LogRow[] = []
  const actions = branchMenuActions(remote, env(), commands(log), { busy: false, remoteBranchDelete: true })
  expect(actions.map(a => a.id)).toEqual(['switch-branch', 'show-history', 'copy-branch', 'delete-remote-branch'])
  const del = actions[3]!
  expect(del.danger).toBe(true)
  expect(del.separatorBefore).toBe(true)
  void del.run!()
  expect(log, 'the entry only opens the confirmation').toEqual([['deleteRemote', 'refs/remotes/origin/feature/x']])
})

it('the remote delete is gated on its capability and on the tracking ref', () => {
  const withRef = { ...branch, isRemote: true, ref: 'refs/remotes/origin/feature/x' }
  const gated: OverviewMenuFacts[] = [{ busy: false }, { busy: false, remoteBranchDelete: true }]
  for (const facts of gated) {
    const actions = branchMenuActions(withRef, env(), commands([]), facts)
    const offered = actions.some(a => a.id === 'delete-remote-branch')
    expect(offered, 'capability gates the entry').toBe(facts.remoteBranchDelete === true)
  }
  const noRef = branchMenuActions({ ...branch, isRemote: true }, env(), commands([]), { busy: false, remoteBranchDelete: true })
  expect(!noRef.some(a => a.id === 'delete-remote-branch'), 'an older host without ref offers no entry').toBeTruthy()
  const local = branchMenuActions({ ...branch, ref: 'refs/heads/main' }, env(), commands([]), { busy: false, remoteBranchDelete: true })
  expect(!local.some(a => a.id === 'delete-remote-branch'), 'a local row uses the local entry instead').toBeTruthy()
})

it('a busy overview disables the remote delete too', () => {
  const remote = { ...branch, isRemote: true, ref: 'refs/remotes/origin/x' }
  const actions = branchMenuActions(remote, env(), commands([]), { busy: true, remoteBranchDelete: true })
  expect(actions.find(a => a.id === 'delete-remote-branch')!.disabled).toBe(true)
})

it('a tag row shares the branch menu but offers no branch delete', () => {
  // Tags render through the branch row, so they reach this builder: a tag is
  // not a refs/heads entry and `git branch -d <tag>` would name a same-named
  // branch or fail, so the delete must not be offered for one.
  const actions = branchMenuActions({ ...branch, isTag: true }, env(), commands([]), { busy: false, branchDelete: true })
  expect(!actions.some(a => a.id === 'delete-branch')).toBeTruthy()
  expect(actions.map(a => a.id), 'neither branch-only entry is offered').toEqual(['show-history', 'copy-branch'])
})

it('tag push uses the canonical ref, not a potentially ambiguous display name', () => {
  const log: LogRow[] = []
  const translate: MenuEnv = { ...env(), t: (key: GitKey, params?: Record<string, string | number>) => `${key}${params?.remote ? `:${params.remote}` : ''}` }
  const tag = { ...branch, name: 'tags/release/v1', isTag: true, ref: 'refs/tags/release/v1' }
  const facts: OverviewMenuFacts = { busy: false, currentBranch: null, tagPushRemotes: ['team/publish'] }
  const push = branchMenuActions(tag, translate, commands(log), facts).find(a => a.id === 'push-tag')!
  expect(push.label).toBe('tag.pushTo:team/publish')
  expect(push.disabled, 'detached HEAD is not a blocker').toBe(false)
  void push.run!()
  expect(log).toEqual([['pushTag', 'refs/tags/release/v1', 'release/v1', ['team/publish']]])
  const choose = branchMenuActions(tag, translate, commands(log), { ...facts, busy: true, tagPushRemotes: ['backup', 'origin'] }).find(a => a.id === 'push-tag')!
  expect(choose.label).toBe('tag.pushChoose')
  expect(choose.disabled).toBe(true)
  const { ref: _ref, ...tagWithoutRef } = tag
  for (const row of [branch, tagWithoutRef, { ...tag, ref: 'refs/heads/release/v1' }]) {
    expect(!branchMenuActions(row, env(), commands([]), facts).some(a => a.id === 'push-tag')).toBeTruthy()
  }
  expect(!branchMenuActions(tag, env(), commands([]), { ...facts, tagPushRemotes: [] }).some(a => a.id === 'push-tag')).toBeTruthy()
})

it('a commit row copies its identities, quotes it, then the write dialogs', () => {
  const log: LogRow[] = []
  const actions = commitMenuActions(commit, env(true), commands(log), { busy: false, commitCheckout: true })
  expect(actions.map(a => a.id)).toEqual([
    'copy-hash', 'copy-short-hash', 'copy-subject', 'quote-commit', 'create-tag', 'checkout', 'revert', 'reset',
  ])
  void actions[3]!.run!()
  expect(log, 'the quote carries the short hash and subject').toEqual([['quote', 'a1b2c3d fix: the thing']])
  // The dialog entries open dialogs, they never act on the row.
  void actions[5]!.run!()
  void actions[6]!.run!()
  void actions[7]!.run!()
  expect(log.slice(1)).toEqual([['checkout', 'a1b2c3d4e5'], ['revert', 'a1b2c3d4e5'], ['reset', 'a1b2c3d4e5']])
  expect(actions[5]!.danger, 'checking a commit out keeps the work tree').toBe(undefined)
  expect(actions[6]!.danger).toBe(true)
  expect(actions[7]!.danger).toBe(true)
  expect(actions[6]!.separatorBefore, 'the rewrites sit below one separator').toBe(true)
  expect(actions[7]!.separatorBefore, 'reset shares that separator instead of adding a second one').toBe(undefined)
})

it('a host without commit-checkout offers no checkout entry', () => {
  const actions = commitMenuActions(commit, env(true), commands([]), { busy: false })
  expect(!actions.some(a => a.id === 'checkout'), 'the entry is only offered when the host implements the action').toBeTruthy()
  expect(actions.some(a => a.id === 'reset'), 'the other entries stay').toBeTruthy()
})

it('the commit HEAD already points at offers no checkout', () => {
  // The snapshot carries the short hash; the row carries the full one. Equality
  // never holds in production, so the check has to compare prefixes.
  const actions = commitMenuActions(commit, env(true), commands([]), { busy: false, head: 'a1b2c3d', commitCheckout: true })
  expect(!actions.some(a => a.id === 'checkout'), 'detaching a HEAD that is already there is a no-op').toBeTruthy()
  expect(actions.some(a => a.id === 'reset'), 'the other entries stay').toBeTruthy()
})

it('without a composer the commit row offers no quote entry', () => {
  const actions = commitMenuActions(commit, env(false), commands([]), { busy: false })
  expect(!actions.some(a => a.id === 'quote-commit')).toBeTruthy()
})

it('the commit menu names the kind it belongs to', () => {
  expect(MENU_KIND.commit).toBe('gitPanel.commit')
})

// ── create branch / merge / cherry-pick (issue #118) ────────────────────────

it('a host with the create/merge capabilities offers both entries for a local row (#118)', () => {
  const log: LogRow[] = []
  const facts: OverviewMenuFacts = { busy: false, branchCreate: true, branchMerge: true, currentBranch: 'main', flow: true }
  const actions = branchMenuActions({ ...branch, name: 'feature/x', ref: 'refs/heads/feature/x' }, env(), commands(log), facts)
  expect(actions.map(a => a.id), 'the Git Flow finish and the two writes sit with the switch, above the history and copy entries').toEqual(['switch-branch', 'flow-finish', 'create-branch', 'merge-branch', 'show-history', 'copy-branch'])
  // Both entries only open their dialogs — and both carry the full ref.
  void actions[2]!.run!()
  void actions[3]!.run!()
  expect(log).toEqual([
    ['create', 'refs/heads/feature/x', 'feature/x'],
    ['merge', 'refs/heads/feature/x', 'feature/x'],
  ])
})

it('the current branch keeps create but gets no merge entry (#118)', () => {
  const facts: OverviewMenuFacts = { busy: false, branchCreate: true, branchMerge: true, currentBranch: 'main' }
  const actions = branchMenuActions({ ...branch, name: 'main', isCurrent: true, ref: 'refs/heads/main' }, env(), commands([]), facts)
  expect(actions.some(a => a.id === 'create-branch'), 'creating from the branch you are on is the common case').toBeTruthy()
  expect(!actions.some(a => a.id === 'merge-branch'), 'merging a branch into itself is a no-op').toBeTruthy()
})

it('a detached HEAD offers no merge entry (#118)', () => {
  const facts: OverviewMenuFacts = { busy: false, branchCreate: true, branchMerge: true, currentBranch: null }
  const actions = branchMenuActions({ ...branch, name: 'feature/x', ref: 'refs/heads/feature/x' }, env(), commands([]), facts)
  expect(actions.some(a => a.id === 'create-branch'), 'a ref write needs no branch to land on').toBeTruthy()
  expect(!actions.some(a => a.id === 'merge-branch'), 'a merge needs somewhere to land').toBeTruthy()
})

it('create and merge are gated on the host capabilities (#118)', () => {
  const gated: OverviewMenuFacts[] = [
    { busy: false },
    { busy: false, currentBranch: 'main' },
    { busy: false, branchCreate: true },
    { busy: false, branchMerge: true, currentBranch: 'main' },
  ]
  for (const facts of gated) {
    const actions = branchMenuActions({ ...branch, name: 'feature/x', ref: 'refs/heads/feature/x' }, env(), commands([]), facts)
    expect(actions.some(a => a.id === 'create-branch'), `create gating: ${JSON.stringify(facts)}`).toBe(facts.branchCreate === true)
    expect(actions.some(a => a.id === 'merge-branch'), `merge gating: ${JSON.stringify(facts)}`).toBe(facts.branchMerge === true && facts.currentBranch != null)
  }
})

it('a remote row needs its full tracking ref for create and merge (#118)', () => {
  const facts: OverviewMenuFacts = { busy: false, branchCreate: true, branchMerge: true, currentBranch: 'main' }
  const log: LogRow[] = []
  const actions = branchMenuActions({ ...branch, name: 'origin/feature/x', isRemote: true, ref: 'refs/remotes/origin/feature/x' }, env(), commands(log), facts)
  const create = actions.find(a => a.id === 'create-branch')!
  const merge = actions.find(a => a.id === 'merge-branch')!
  expect(create !== undefined && merge !== undefined).toBeTruthy()
  void create.run!()
  void merge.run!()
  expect(log, 'the remote row acts on the full tracking ref, not the short display name').toEqual([
    ['create', 'refs/remotes/origin/feature/x', 'origin/feature/x'],
    ['merge', 'refs/remotes/origin/feature/x', 'origin/feature/x'],
  ])
  const noRef = branchMenuActions({ ...branch, name: 'origin/feature/x', isRemote: true }, env(), commands([]), facts)
  expect(!noRef.some(a => a.id === 'create-branch'), 'a short origin/x is display text, not an address').toBeTruthy()
  expect(!noRef.some(a => a.id === 'merge-branch'), 'and merging it would guess at the ref').toBeTruthy()
})

it('a tag row gets no create or merge entry (#118)', () => {
  const facts: OverviewMenuFacts = { busy: false, branchCreate: true, branchMerge: true, currentBranch: 'main' }
  const actions = branchMenuActions({ ...branch, isTag: true }, env(), commands([]), facts)
  expect(!actions.some(a => a.id === 'create-branch')).toBeTruthy()
  expect(!actions.some(a => a.id === 'merge-branch')).toBeTruthy()
})

it('a busy overview disables create and merge too (#118)', () => {
  const actions = branchMenuActions(branch, env(), commands([]), { busy: true, branchCreate: true, branchMerge: true, currentBranch: 'main' })
  expect(actions.find(a => a.id === 'create-branch')!.disabled).toBe(true)
  expect(actions.find(a => a.id === 'merge-branch')!.disabled).toBe(true)
})

it('a commit row offers create-branch and cherry-pick with the capabilities (#118)', () => {
  const log: LogRow[] = []
  const facts: OverviewMenuFacts = { busy: false, branchCreate: true, cherryPick: true, currentBranch: 'main' }
  const actions = commitMenuActions(commit, env(), commands(log), facts)
  expect(actions.map(a => a.id)).toEqual([
    'copy-hash', 'copy-short-hash', 'copy-subject', 'create-tag', 'create-branch', 'cherry-pick', 'revert', 'reset',
  ])
  void actions[4]!.run!()
  void actions[5]!.run!()
  expect(log, 'the create starts at the full hash; the pick only opens its dialog').toEqual([
    ['create', 'a1b2c3d4e5', 'a1b2c3d'],
    ['pick', 'a1b2c3d4e5'],
  ])
  expect(actions[4]!.danger, 'a branch create rewrites nothing').toBe(undefined)
  expect(actions[5]!.danger, 'a cherry-pick adds a commit; it rewrites nothing').toBe(undefined)
})

it('create-branch and cherry-pick are gated on capabilities and a current branch (#118)', () => {
  const gated: OverviewMenuFacts[] = [
    { busy: false },
    { busy: false, currentBranch: 'main' },
    { busy: false, branchCreate: true, cherryPick: true },
  ]
  for (const facts of gated) {
    const actions = commitMenuActions(commit, env(), commands([]), facts)
    expect(actions.some(a => a.id === 'create-branch'), `create gating: ${JSON.stringify(facts)}`).toBe(facts.branchCreate === true)
    expect(actions.some(a => a.id === 'cherry-pick'), `pick gating: ${JSON.stringify(facts)}`).toBe(facts.cherryPick === true && facts.currentBranch != null)
  }
  // Detached HEAD: the pick would land nowhere the user can follow.
  const detached = commitMenuActions(commit, env(), commands([]), {
    busy: false, branchCreate: true, cherryPick: true, currentBranch: null,
  })
  expect(detached.some(a => a.id === 'create-branch')).toBeTruthy()
  expect(!detached.some(a => a.id === 'cherry-pick')).toBeTruthy()
})

/** Facts a branch row sees once the branch list has loaded a flow-shaped repo. */
const FLOW_FACTS: OverviewMenuFacts = { busy: false, flow: true, flowDevelop: 'develop', flowMains: ['main', 'master'], currentBranch: 'feature/login' }

it('develop offers the two flow starts and integrate', () => {
  const log: LogRow[] = []
  const develop = { ...branch, name: 'develop' }
  const actions = branchMenuActions(develop, env(), commands(log), FLOW_FACTS)
  expect(actions.map(a => a.id)).toEqual([
    'switch-branch', 'flow-start-feature', 'flow-start-release', 'flow-integrate', 'show-history', 'copy-branch',
  ])
  void actions[1]!.run!()
  void actions[2]!.run!()
  void actions[3]!.run!()
  expect(log).toEqual([['flowStart', 'feature', 'develop'], ['flowStart', 'release', 'develop'], ['flowIntegrate']])
})

it('the main line offers the hotfix start', () => {
  const log: LogRow[] = []
  const main = { ...branch, name: 'main' }
  const actions = branchMenuActions(main, env(), commands(log), FLOW_FACTS)
  expect(actions.some(a => a.id === 'flow-start-hotfix')).toBeTruthy()
  void actions.find(a => a.id === 'flow-start-hotfix')!.run!()
  expect(log).toEqual([['flowStart', 'hotfix', 'main']])
})

it('a repository that also keeps master offers the hotfix start on that row too', () => {
  const log: LogRow[] = []
  const master = { ...branch, name: 'master' }
  const actions = branchMenuActions(master, env(), commands(log), FLOW_FACTS)
  const start = actions.find(a => a.id === 'flow-start-hotfix')!
  expect(start !== undefined, 'master must carry the entry').toBeTruthy()
  void start.run!()
  expect(log, 'the clicked row is the base, not main').toEqual([['flowStart', 'hotfix', 'master']])
})

it('a flow branch row offers its finish entry and names the branch', () => {
  const log: LogRow[] = []
  const feature = { ...branch, name: 'feature/login', isCurrent: true }
  const actions = branchMenuActions(feature, env(), commands(log), FLOW_FACTS)
  const finish = actions.find(a => a.id === 'flow-finish')!
  expect(finish !== undefined).toBeTruthy()
  expect(finish.label).toBe('flow.menu.finishFeature')
  void finish.run!()
  expect(log).toEqual([['flowFinish', 'feature', 'feature/login']])

  const release = branchMenuActions({ ...branch, name: 'release/1.2.0' }, env(), commands([]), FLOW_FACTS)
  expect(release.find(a => a.id === 'flow-finish')!.label).toBe('flow.menu.finishRelease')
  const hotfix = branchMenuActions({ ...branch, name: 'hotfix/1.2.1' }, env(), commands([]), FLOW_FACTS)
  expect(hotfix.find(a => a.id === 'flow-finish')!.label).toBe('flow.menu.finishHotfix')
})

it('integrate is disabled unless a feature branch is checked out', () => {
  const develop = { ...branch, name: 'develop' }
  for (const currentBranch of ['main', 'develop', 'release/1.2.0', 'hotfix/1.2.1', null]) {
    const actions = branchMenuActions(develop, env(), commands([]), { ...FLOW_FACTS, currentBranch })
    expect(actions.find(a => a.id === 'flow-integrate')!.disabled, `current=${currentBranch}`).toBe(true)
  }
  const onFeature = branchMenuActions(develop, env(), commands([]), FLOW_FACTS)
  expect(onFeature.find(a => a.id === 'flow-integrate')!.disabled).toBe(false)
})

it('flow entries stay off rows the convention does not know', () => {
  const actions = branchMenuActions({ ...branch, name: 'release-candidate' }, env(), commands([]), FLOW_FACTS)
  expect(!actions.some(a => a.id.startsWith('flow-'))).toBeTruthy()
})

it('flow entries are hidden on a host without the flow capability', () => {
  const facts: OverviewMenuFacts = { ...FLOW_FACTS, flow: false }
  const onDevelop = branchMenuActions({ ...branch, name: 'develop' }, env(), commands([]), facts)
  const onFeature = branchMenuActions({ ...branch, name: 'feature/login' }, env(), commands([]), facts)
  expect(![...onDevelop, ...onFeature].some(a => a.id.startsWith('flow-')), 'an older host has no flow actions to run').toBeTruthy()
})
