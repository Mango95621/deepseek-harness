// @vitest-environment jsdom
/**
 * usePanelMenu: the panel's context-menu wiring.
 *
 * Two rules shape it, and both are what these cases pin: the captured value is
 * built when the gesture runs (a repository picked after a row rendered is
 * never read stale), and the owner re-checks the panel's live session,
 * repository and browse root before it offers anything — a menu that outlives
 * the surface that raised it must not act on a path that no longer exists under
 * the root the panel shows now.
 */
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import type { ClientCtx } from '../src/client/rpc.ts'
import type { ContextMenusService, MenuAction, MenuSnapshot, MenuTriggerHandlers, UseContextMenu } from '../src/client/menu-types.ts'
import type { GitMenuValue, MenuKind, TreeTargetValue } from '../src/client/menu-owners.ts'
import { MENU_KIND, menuOwner } from '../src/client/menu-owners.ts'
import type { ChangesMenuCommands, ChangesMenuFacts } from '../src/client/changes-menu.ts'
import type { OverviewMenuCommands, OverviewMenuFacts } from '../src/client/overview-menu.ts'
import type { ReposMenuCommands, ReposMenuFacts } from '../src/client/repos-menu.ts'
import type { GitKey } from '../src/client/locales.ts'
import type { ReviewSample } from '../src/client/review-view.ts'
import type { GitSnapshot } from '../src/client/types.ts'
import { usePanelMenu, type PanelMenuInputs } from '../src/client/use-panel-menu.ts'

const t = (key: GitKey): string => key

const snapshot = (root = '/repo'): GitSnapshot => ({
  root, branch: 'main', head: 'abc1234', unborn: false, dirty: false,
  staged: 0, modified: 0, untracked: 0, ahead: 0, behind: 0, hasUpstream: true,
  remote: null, lastCommit: null, changes: [], truncated: false,
  stats: {
    fileCount: 0, staged: 0, modified: 0, untracked: 0, insertions: 0, deletions: 0,
    lastChangeAt: null, headCommittedAt: null, partial: false,
  },
  refreshIntervalMs: 0, showInputPill: true, defaultDiffView: 'split', graphStyle: 'compact', fontDelta: 0,
  suggestEnabled: false, checkedAt: 1,
})

const noops = <T extends object>(keys: readonly string[]): T =>
  Object.fromEntries(keys.map(key => [key, () => {}])) as T

const overviewCommands = (): OverviewMenuCommands => noops<OverviewMenuCommands>([
  'switchBranch', 'filterRef', 'openTagCreate', 'pushTag', 'openRevert', 'openReset', 'openCheckout',
  'openBranchDelete', 'openRemoteBranchDelete', 'openBranchCreate', 'openBranchMerge', 'openFlowStart',
  'openFlowFinish', 'openFlowIntegrate', 'openCherryPick', 'quote',
])

const changesCommands = (): ChangesMenuCommands => noops<ChangesMenuCommands>([
  'openDiff', 'stage', 'openDiscard', 'stashApply', 'stashPop', 'openStashDrop',
])

interface Harness {
  readonly compared: string[]
  readonly quoted: string[]
  readonly targets: Array<{ readonly kind: string; readonly value: Record<string, unknown> }>
  /** The targets as the platform holds them, evaluated when the test asks. */
  readonly gestures: Array<() => { readonly kind: string; readonly value: Record<string, unknown> }>
  /** The repository tag the panel shows, read live by the hook. */
  repo: string
  /** Notices the menu service was asked to show. */
  readonly notices: Array<{ readonly text: string; readonly success: boolean | undefined }>
  /** The aligned Git sample the panel shows, read live. */
  snapshotValue: GitSnapshot | null
  /** The session's working directory face, read live. */
  directory: MenuSnapshot<unknown> | undefined
  /** The review entries' sample, read live. */
  review: ReviewSample | null
  inputs: PanelMenuInputs
}

function harness (options: {
  readonly sessionId?: string | undefined
  readonly active?: boolean
  readonly menus?: boolean
  /** Whether the platform's review tab opens or refuses to. */
  readonly forge?: 'refuse' | 'open'
} = {}): Harness {
  const compared: string[] = []
  const quoted: string[] = []
  const targets: Array<{ readonly kind: string; readonly value: Record<string, unknown> }> = []
  const notices: Array<{ readonly text: string; readonly success: boolean | undefined }> = []
  /** The targets as the platform holds them: a thunk, evaluated at the gesture. */
  const gestures: Array<() => { readonly kind: string; readonly value: Record<string, unknown> }> = []
  const menus: ContextMenusService = {
    register: () => () => {},
    resolve: () => { throw new Error('the panel registers no resolvable target') },
    notify: (text, success) => { notices.push({ text, success }) },
    close: () => {},
    ...(options.active === false ? {} : { active: { getSnapshot: () => null, subscribe: () => () => {} } }),
  }
  const ctx: ClientCtx = {
    get: (key: string) => {
      if (key === 'forgeChanges') {
        return options.forge === 'open'
          ? { open: () => {} }
          : { open: () => { throw new Error('there is no review tab') } }
      }
      return key === 'contextMenus' && options.menus !== false ? menus : undefined
    },
    effect () {}, on () {}, inject () {},
    slots: { inject () {}, register () {} },
    locale: { register () {}, bind: () => (key: string) => key },
  }
  const useContextMenu: UseContextMenu = () => ({
    getTriggerProps: (target): MenuTriggerHandlers & { 'data-menu': string } => {
      if (target !== undefined) {
        const gesture = (): { kind: string; value: Record<string, unknown> } =>
          (typeof target === 'function' ? target() : target) as { kind: string; value: Record<string, unknown> }
        gestures.push(gesture)
        targets.push(gesture())
      }
      return { 'data-menu': 'panel' }
    },
  })
  const control: Harness = {
    compared, quoted, targets, gestures, repo: '', notices,
    snapshotValue: snapshot(),
    directory: undefined,
    review: null,
    inputs: {} as PanelMenuInputs,
  }
  control.inputs = {
    ctx,
    t,
    sessionId: 'sessionId' in options ? options.sessionId : 'sess',
    get repo () { return control.repo },
    browseRoot: () => '/repo',
    snapshot: () => control.snapshotValue,
    reviewSample: () => control.review,
    get directory () { return control.directory },
    useContextMenu,
    observe: () => [],
    isGit: () => true,
    capabilities: () => ({ revDiff: true, pathHistory: false }),
    onCompareRevision: () => compared.push('revision'),
    onCompareRef: () => compared.push('ref'),
    onShowHistory: () => compared.push('history'),
    onQuote: text => quoted.push(text),
    overviewCommands,
    overviewFacts: (): OverviewMenuFacts => ({ busy: false }),
    changesCommands,
    changesFacts: (): ChangesMenuFacts => ({ busy: false }),
    changesPick: () => new Set<string>(),
    reposCommands: (): ReposMenuCommands => ({ fetch: () => {} }),
    reposFacts: (): ReposMenuFacts => ({ canFetch: true }),
  }
  return control
}

const mountPanel = (h: Harness) => renderHook(() => usePanelMenu(h.inputs))

/** The target the platform was handed last, as it would be at gesture time. */
const lastTarget = (h: Harness): { readonly kind: string; readonly value: Record<string, unknown> } => {
  const target = h.targets.at(-1)
  if (target === undefined) throw new Error('the platform was handed no target')
  return target
}

/** The owner id the panel bound, captured from a bound row. */
const bindRow = (h: Harness, api: ReturnType<typeof usePanelMenu>, path = 'a.ts'): string => {
  api.row(path, MENU_KIND.file, false)
  return String(lastTarget(h).value.owner)
}

const own = (owner: string, kind: MenuKind, value: GitMenuValue): readonly MenuAction[] => {
  const face = menuOwner(owner)
  if (face === undefined) throw new Error('no owner was registered for the panel')
  return face.own(kind, value)
}

afterEach(cleanup)

it('a panel without a session hands every row its own handlers untouched', () => {
  const h = harness({ sessionId: undefined })
  const { result } = mountPanel(h)
  const handlers = { tabIndex: -1 }
  expect(result.current.row('a.ts', MENU_KIND.file, false), 'no session means no menu').toEqual({})
  expect(result.current.row('a.ts', MENU_KIND.file, false, handlers), 'the row keeps what it passed').toBe(handlers)
  expect(result.current.image({ url: 'data:image/png;base64,AA' }), 'no picture menu either').toEqual({})
  expect(result.current.image({ url: 'data:image/png;base64,AA' }, handlers)).toBe(handlers)
  expect(result.current.bind(MENU_KIND.commit, { hash: 'h', shortHash: 'h', subject: 's' })).toEqual({})
  expect(result.current.bind(MENU_KIND.commit, { hash: 'h', shortHash: 'h', subject: 's' }, handlers)).toBe(handlers)
  expect(h.targets, 'nothing was bound').toEqual([])
})

it('a row is bound to the panel identity the gesture finds', () => {
  const h = harness()
  const { result } = mountPanel(h)
  expect(result.current.row('src/a.ts', MENU_KIND.file, true, { tabIndex: -1 }), 'the platform props replace the row handlers').toEqual({ 'data-menu': 'panel' })

  const target = lastTarget(h)
  expect(target.kind).toBe(MENU_KIND.file)
  expect(target.value).toMatchObject({ sessionId: 'sess', path: 'src/a.ts', root: '/repo', ignored: true })
  expect(target.value.owner, 'the owner is this panel instance').toBeTypeOf('string')
})

it('the captured repository is read when the gesture runs, not when the row rendered', () => {
  const h = harness()
  const { result, rerender } = mountPanel(h)
  result.current.row('a.ts', MENU_KIND.file, false)
  const gesture = h.gestures.at(-1)
  expect(gesture?.().value.repo, 'the row captured the selection at the time').toBe('')

  // The panel moves to another repository; the row is not re-rendered, and the
  // platform evaluates the target it already holds when the gesture runs.
  h.repo = 'linked'
  act(() => { rerender() })
  expect(gesture?.().value.repo, 'a repository picked since the row rendered is not read stale').toBe('linked')
})

it('a picture pane is bound to the picture it shows', () => {
  const h = harness()
  const { result } = mountPanel(h)
  result.current.image({ url: 'data:image/png;base64,AA', name: 'before.png', mediaType: 'image/png' })
  const target = lastTarget(h)
  expect(target.kind).toBe(MENU_KIND.image)
  expect(target.value).toEqual({
    sessionId: 'sess', owner: target.value.owner, repo: '',
    url: 'data:image/png;base64,AA', name: 'before.png', mediaType: 'image/png',
  })
})

it('the overview, change and repository rows capture the fields only they know', () => {
  const h = harness()
  const { result } = mountPanel(h)

  result.current.bind(MENU_KIND.commit, { hash: 'deadbeef', shortHash: 'deadbee', subject: 'fix' })
  expect(lastTarget(h).value).toMatchObject({ sessionId: 'sess', repo: '', hash: 'deadbeef', shortHash: 'deadbee' })

  // A change row also captures the checkout its Git entries must act on.
  result.current.bind(MENU_KIND.change, { path: 'a.ts', staged: false })
  expect(lastTarget(h).value, 'a change row carries the panel checkout root').toMatchObject({ path: 'a.ts', checkoutRoot: '/repo' })

  // A branch row names its own checkout: the panel keeps it only while it is
  // still the checkout the panel shows.
  result.current.bind(MENU_KIND.branch, { name: 'main', isCurrent: true, isRemote: false, checkoutRoot: '/repo' })
  expect(lastTarget(h).value).toMatchObject({ name: 'main', checkoutRoot: '/repo' })
  result.current.bind(MENU_KIND.branch, { name: 'main', isCurrent: true, isRemote: false, checkoutRoot: '/other' })
  expect(lastTarget(h).value, 'a row from another checkout loses the aligned root').toMatchObject({ checkoutRoot: null })

  // A repository row names its own checkout, so it keeps the tag it carries.
  result.current.bind(MENU_KIND.repos, { root: '/other' }, { tabIndex: -1 })
  expect(lastTarget(h).value, 'the row keeps its own repository tag').toMatchObject({ root: '/other' })

  // A panel with no sample yet claims no checkout for its change rows.
  h.snapshotValue = null
  result.current.bind(MENU_KIND.change, { path: 'a.ts', staged: false })
  expect(lastTarget(h).value, 'a change row with no sample claims no checkout').toMatchObject({ checkoutRoot: null })
  h.snapshotValue = snapshot()
})

it('the shared popup target is published only where the platform can be observed', () => {
  const observable = harness()
  expect(mountPanel(observable).result.current.active, 'the panel exposes what the popup shows').not.toBeUndefined()

  const opaque = harness({ active: false })
  expect(mountPanel(opaque).result.current.active, 'a platform face that cannot be observed exposes nothing').toBeUndefined()
})

it('the owner resolves the panel’s own entries when the menu asks', () => {
  const h = harness()
  const { result } = mountPanel(h)
  const owner = bindRow(h, result.current)
  expect(menuOwner(owner), 'the panel registered its owner').not.toBeUndefined()
  expect(menuOwner(owner)?.observe(), 'an open menu follows what the panel observes').toEqual([])
  expect(own(owner, MENU_KIND.commit, {
    sessionId: 'sess', owner, repo: '', hash: 'deadbeef', shortHash: 'deadbee', subject: 'fix',
  }).length, 'a commit row offers the Git entries').toBeGreaterThan(0)
  expect(h.compared, 'and nothing runs until an entry is clicked').toEqual([])
})

it('a row whose session, repository or root moved resolves to nothing', () => {
  const h = harness()
  const { result } = mountPanel(h)
  const owner = bindRow(h, result.current)
  const tree: TreeTargetValue = { sessionId: 'sess', owner, repo: '', path: 'a.ts', root: '/elsewhere', ignored: false }
  expect(own(owner, MENU_KIND.file, { ...tree }), 'a root the browser has left is not acted on').toEqual([])
  expect(own(owner, MENU_KIND.file, { ...tree, root: '/repo', sessionId: 'other' })).toEqual([])
  expect(own(owner, MENU_KIND.file, { ...tree, root: '/repo', repo: 'linked' })).toEqual([])
  expect(own(owner, MENU_KIND.repos, { sessionId: 'sess', owner, repo: '', root: '' }), 'a repository row with no root has nothing to offer').toEqual([])
  // A repository row names its own checkout, so the panel's selection does not
  // invalidate it: its entries come from the row's own root.
  expect(own(owner, MENU_KIND.repos, { sessionId: 'sess', owner, repo: 'linked', root: '/other' }).length,
    'a repository row with a root offers its entries').toBeGreaterThan(0)

  // A change row needs the checkout it captured to still be the panel's.
  const change = { sessionId: 'sess', owner, repo: '', path: 'a.ts', checkoutRoot: '/repo', staged: false }
  expect(own(owner, MENU_KIND.change, change).length, 'a change row offers its entries').toBeGreaterThan(0)
  expect(own(owner, MENU_KIND.change, { ...change, checkoutRoot: '/moved' }), 'a row from another checkout is not acted on').toEqual([])
})

it('a change row offers the review tab only while its checkout is the panel’s', async () => {
  const h = harness()
  const { result, rerender } = mountPanel(h)
  const owner = bindRow(h, result.current)
  const row = { sessionId: 'sess', repo: '', path: 'a.ts', checkoutRoot: '/repo', staged: false }

  // Without a directory the session is browsing, there is no tab to open.
  expect(own(owner, MENU_KIND.change, { ...row, owner }).some(action => action.id === 'open-review')).toBe(false)

  // The review entry needs the row to still be a file of the checkout the panel
  // shows, and the session to be browsing that same checkout.
  h.snapshotValue = { ...h.snapshotValue!, changes: [{ path: 'a.ts', status: 'modified', staged: false, isDirectory: false }] }
  h.directory = { getSnapshot: () => '/repo', subscribe: () => () => {} }
  h.review = { root: '/repo', fresh: true }
  act(() => { rerender() })
  const actions = own(owner, MENU_KIND.change, { ...row, owner })
  const review = actions.find(action => action.id === 'open-review')
  expect(review, 'the entry is offered for a file of the current checkout').not.toBeUndefined()

  // The platform tab refuses to open: the panel says so where the dismissed
  // popup cannot hide it.
  await review?.run?.()
  expect(h.notices, 'a refused review tab is reported through the menu toast').toEqual([
    { text: 'diff.openReviewViewFailed', success: false },
  ])

  // A host with no menu service has no toast to report through; the click is
  // still contained rather than thrown at the row.
  const bare = harness({ menus: false })
  const withoutPackage = mountPanel(bare)
  const bareOwner = bindRow(bare, withoutPackage.result.current)
  bare.snapshotValue = { ...bare.snapshotValue!, changes: [{ path: 'a.ts', status: 'modified', staged: false, isDirectory: false }] }
  bare.directory = { getSnapshot: () => '/repo', subscribe: () => () => {} }
  bare.review = { root: '/repo', fresh: true }
  act(() => { withoutPackage.rerender() })
  const silent = own(bareOwner, MENU_KIND.change, { ...row, owner: bareOwner }).find(action => action.id === 'open-review')
  await silent?.run?.()
  expect(bare.notices, 'a panel with no toast reports nothing and throws nothing').toEqual([])

  // A tab that opens is the quiet path: there is nothing to report.
  const opened = harness({ forge: 'open' })
  const withTab = mountPanel(opened)
  const tabOwner = bindRow(opened, withTab.result.current)
  opened.snapshotValue = { ...opened.snapshotValue!, changes: [{ path: 'a.ts', status: 'modified', staged: false, isDirectory: false }] }
  opened.directory = { getSnapshot: () => '/repo', subscribe: () => () => {} }
  opened.review = { root: '/repo', fresh: true }
  act(() => { withTab.rerender() })
  const entry = own(tabOwner, MENU_KIND.change, { ...row, owner: tabOwner }).find(action => action.id === 'open-review')
  await entry?.run?.()
  expect(opened.notices, 'a review tab that opens is reported nowhere').toEqual([])
})

it('the platform entries are borrowed only where the package can answer', async () => {
  const hosted = harness()
  const mounted = mountPanel(hosted)
  const owner = bindRow(hosted, mounted.result.current)
  const signal = new AbortController().signal
  expect(await menuOwner(owner)?.borrowed(MENU_KIND.branch, {
    sessionId: 'sess', owner, repo: '', name: 'main', isCurrent: true, isRemote: false,
  }, signal), 'the plugin owns this family alone').toEqual([])

  // A host without the menu package: the family that would borrow one has no
  // service to ask.
  const bare = harness({ menus: false })
  const withoutPackage = mountPanel(bare)
  const bareOwner = bindRow(bare, withoutPackage.result.current)
  expect(await menuOwner(bareOwner)?.borrowed(MENU_KIND.file, {
    sessionId: 'sess', owner: bareOwner, repo: '', path: 'a.ts', root: '/repo', ignored: false,
  }, signal), 'a panel with no menu service borrows nothing').toEqual([])
})
