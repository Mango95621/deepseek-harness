/**
 * The panel owner's per-family dispatch: every captured kind reaches its own
 * builder, and the decisions only the live panel can make — a change row that is
 * still on screen, a popup whose signal was aborted, a picture with no suggested
 * name — resolve from the panel's state at that moment.
 */
import { expect, it } from 'vitest'

import { MENU_KIND, panelMenuOwner } from '../src/client/testkit.ts'
import type { ContextMenusService, MenuAction, MenuSource, MenuTrigger } from '../src/client/menu-types.ts'
import type { GitChange, GitSnapshot } from '../src/client/types.ts'
import type { GitKey } from '../src/client/locales.ts'

const t = (key: GitKey): string => key

const FACTS = { isGit: true, revDiff: true, pathHistory: true }
const ROOT = '/work/repo'

/** A `contextMenus` service that records the target it was asked to resolve. */
function recorder () {
  const asked: MenuTrigger[] = []
  const service: ContextMenusService = {
    register: () => () => {},
    notify: () => {},
    close: () => {},
    resolve: (target) => {
      asked.push(target)
      const views = target.kind === 'image'
        ? [{ id: 'file-actions.image/copy', label: 'Copy image' }]
        : [{ id: 'open-in-app.file/float', label: 'Float' }]
      return { source: { getSnapshot: () => views }, ready: Promise.resolve(), select: () => {}, dispose: () => {} }
    },
  }
  return { asked, service }
}

/** The aligned sample the owner reads; the menu paths here read its root and
 * changes, and the rest is the shape the controller publishes. */
const sample = (changes: GitChange[]): GitSnapshot => ({
  root: ROOT, branch: 'main', head: 'abc1234', unborn: false, dirty: false,
  staged: 0, modified: 0, untracked: 0, ahead: 0, behind: 0, hasUpstream: true,
  remote: null, lastCommit: null, changes,
  stats: {
    fileCount: changes.length, staged: 0, modified: 0, untracked: 0, insertions: 0, deletions: 0,
    lastChangeAt: null, headCommittedAt: null, partial: false,
  },
  truncated: false, refreshIntervalMs: 0, showInputPill: true, defaultDiffView: 'split', graphStyle: 'compact', fontDelta: 0,
  suggestEnabled: false, checkedAt: 1,
})

/** One run a family's command recorded, as the cases assert on it. */
interface Fired {
  readonly run: string
  readonly v?: unknown
  readonly path?: string
  readonly sha?: string
}

/** The live snapshot and activity flag, so a case can move them mid-test. */
function state (changes: GitChange[] = [{ path: 'a.ts', status: 'modified', staged: false, isDirectory: false }]): { changes: GitChange[]; active: boolean } {
  return { changes, active: true }
}

/** The panel owner under test over one live `state`. */
function ownerWith (
  service: ContextMenusService | undefined,
  live: { changes: GitChange[]; active: boolean } = state(),
): { panel: ReturnType<typeof panelMenuOwner>; fired: Fired[]; sources: MenuSource[] } {
  const fired: Fired[] = []
  const sources: MenuSource[] = [{ subscribe: () => () => {} }]
  const panel = panelMenuOwner({
    env: () => ({ t, menus: service, facts: FACTS, writeClipboard: async () => true }),
    browseRoot: () => ROOT,
    identity: () => ({ sessionId: 's', repo: '' }),
    snapshot: () => sample(live.changes),
    active: () => live.active,
    callbacks: () => ({ compareRevision: () => {}, compareRef: () => {}, showHistory: () => {}, quote: () => {} }),
    overview: () => ({
      commands: {
        switchBranch: v => fired.push({ run: 'switch', v }),
        filterRef: () => {},
        openTagCreate: v => fired.push({ run: 'tag', v }),
        pushTag: () => {},
        openRevert: () => {},
        openReset: () => {},
        openCheckout: () => {},
        openBranchDelete: () => {},
        openRemoteBranchDelete: () => {},
        openBranchCreate: () => {},
        openBranchMerge: () => {},
        openFlowStart: () => {},
        openFlowFinish: () => {},
        openFlowIntegrate: () => {},
        openCherryPick: () => {},
        quote: () => {},
      },
      facts: () => ({ busy: false }),
    }),
    changes: () => ({
      commands: {
        openDiff: () => {},
        openReview: path => fired.push({ run: 'review', path }),
        stage: () => {},
        openDiscard: () => {},
        stashApply: sha => fired.push({ run: 'apply', sha }),
        stashPop: () => {},
        openStashDrop: () => {},
      },
      facts: () => ({ busy: false }),
      pick: () => new Set(),
    }),
    repos: () => ({ commands: { fetch: () => {} }, facts: () => ({ canFetch: true }) }),
    observe: () => sources,
  })
  return { panel, fired, sources }
}

const identity = { sessionId: 's', owner: 'p', repo: '' }

/** The review entry among a family's actions; every case here expects it. */
function reviewEntry (actions: readonly MenuAction[]): MenuAction {
  const found = actions.find(a => a.id === 'open-review')
  if (found === undefined) throw new Error('expected the review entry')
  return found
}

it('the owner publishes its own observe sources', () => {
  const { panel, sources } = ownerWith(undefined)
  expect(panel.observe()).toBe(sources)
})

it('a plain branch row reaches the branch builder', () => {
  const { panel } = ownerWith(undefined)
  const ids = panel.own(MENU_KIND.branch, { ...identity, name: 'main', isCurrent: false, isRemote: false }).map(a => a.id)
  expect(ids).toContain('switch-branch')
  expect(ids).toContain('copy-branch')
})

it('a commit row reaches the commit builder and its write dialog', () => {
  const { panel, fired } = ownerWith(undefined)
  const actions = panel.own(MENU_KIND.commit, { ...identity, hash: 'abc1234', shortHash: 'abc1234', subject: 'Subject' })
  expect(actions.map(a => a.id)).toContain('copy-hash')
  const tag = actions.find(a => a.id === 'create-tag')
  if (tag === undefined) throw new Error('expected the tag entry')
  void tag.run!()
  expect(fired.map(f => f.run)).toEqual(['tag'])
})

it('a change directory row and a stash row reach their own builders', () => {
  const { panel, fired } = ownerWith(undefined)
  const dir = panel.own(MENU_KIND.changeDir, { ...identity, path: 'src', staged: false, paths: ['src/a.ts'], discardable: ['src/a.ts'] })
  expect(dir.map(a => a.id)).toEqual(['stage-dir', 'discard-dir'])
  const stash = panel.own(MENU_KIND.stash, { ...identity, sha: 'a'.repeat(40), label: 'wip' })
  expect(stash.map(a => a.id)).toEqual(['stash-apply', 'stash-pop', 'copy-message', 'stash-drop'])
  void stash[0]!.run!()
  expect(fired.map(f => f.run)).toEqual(['apply'])
})

it('the review entry runs while the row is still a file of the checkout', () => {
  const { panel, fired } = ownerWith(undefined)
  const action = reviewEntry(panel.own(MENU_KIND.change, { ...identity, path: 'a.ts', checkoutRoot: ROOT, staged: false }))
  void action.run!()
  expect(fired).toEqual([{ run: 'review', path: 'a.ts' }])
})

it('the captured review entry refuses once its row left the list', () => {
  const live = state()
  const { panel, fired } = ownerWith(undefined, live)
  const action = reviewEntry(panel.own(MENU_KIND.change, { ...identity, path: 'a.ts', checkoutRoot: ROOT, staged: false }))
  live.changes = []
  void action.run!()
  expect(fired, 'a row that left the list opens nothing').toEqual([])
})

it('an aborted popup gets no borrowed group even after the platform answered', async () => {
  const { asked, service } = recorder()
  const { panel } = ownerWith(service)
  const controller = new AbortController()
  controller.abort()
  const actions = await panel.borrowed(MENU_KIND.file, { ...identity, path: 'a.ts', root: null, ignored: false }, controller.signal)
  expect(actions).toEqual([])
  expect(asked.length, 'the platform was asked before the signal was read').toBe(1)
})

it('a picture with no suggested name reaches the platform with the URL alone', async () => {
  const { asked, service } = recorder()
  const { panel } = ownerWith(service)
  const actions = await panel.borrowed(MENU_KIND.image, { ...identity, url: 'data:image/png;base64,AA' }, new AbortController().signal)
  expect(asked[0]).toEqual({ kind: 'image', value: { url: 'data:image/png;base64,AA' } })
  expect(actions.map(a => a.id)).toEqual(['file-actions.image/copy'])
})

it('a picture that carries a name and a media type passes both through', async () => {
  const { asked, service } = recorder()
  const { panel } = ownerWith(service)
  await panel.borrowed(
    MENU_KIND.image,
    { ...identity, url: 'data:image/png;base64,AA', name: 'logo@HEAD.png', mediaType: 'image/png' },
    new AbortController().signal,
  )
  expect(asked[0]).toEqual({
    kind: 'image',
    value: { url: 'data:image/png;base64,AA', name: 'logo@HEAD.png', mediaType: 'image/png' },
  })
})
