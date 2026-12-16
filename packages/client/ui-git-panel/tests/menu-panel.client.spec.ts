/**
 * The panel's dispatch: which platform target family a captured value becomes,
 * and what it carries. The browser's relative path must reach the platform as an
 * absolute one; an image pane must reach it as a data URL with no path at all.
 */
import { expect, it } from 'vitest'

import { panelMenuOwner, MENU_KIND } from '../src/client/testkit.ts'
import type { ChangesMenuCommands, ChangesMenuFacts } from '../src/client/changes-menu.ts'
import type { GitKey } from '../src/client/locales.ts'
import type { MenuCallbacks, MenuEnv, MenuFacts } from '../src/client/menu-actions.ts'
import type { ChangeTargetValue, GitMenuValue, MenuKind, MenuOwner } from '../src/client/menu-owners.ts'
import type { ContextMenusService, MenuAction, MenuSource, MenuTrigger } from '../src/client/menu-types.ts'
import type { OverviewMenuCommands, OverviewMenuFacts } from '../src/client/overview-menu.ts'
import type { GitSnapshot, WorktreeStats } from '../src/client/types.ts'

const t = (key: GitKey): string => key

/** Untouched by these families; a snapshot still carries it. */
const NO_STATS: WorktreeStats = {
  fileCount: 0, staged: 0, modified: 0, untracked: 0, insertions: 0, deletions: 0,
  lastChangeAt: null, headCommittedAt: null, partial: false,
}

/** A complete snapshot; each case varies the fields its family reads. */
function snapshotOf (overrides: Partial<GitSnapshot> = {}): GitSnapshot {
  return {
    root: '/fixture', dirty: false, staged: 0, modified: 0, untracked: 0,
    lastCommit: null, changes: [], stats: NO_STATS, truncated: false,
    refreshIntervalMs: 30_000, showInputPill: true, defaultDiffView: 'unified',
    graphStyle: 'compact', fontDelta: 0, suggestEnabled: true, checkedAt: 1,
    branch: 'main', head: 'abc1234', unborn: false, hasUpstream: false, ahead: 0, behind: 0,
    remote: null,
    ...overrides,
  }
}

const FACTS: MenuFacts = { isGit: false, revDiff: false, pathHistory: false }
const CALLBACKS: MenuCallbacks = {
  compareRevision: () => {}, compareRef: () => {}, showHistory: () => {}, quote: () => {},
}

/** Every overview run the menu may call; a case overrides the one it exercises. */
function overviewCommands (overrides: Partial<OverviewMenuCommands> = {}): OverviewMenuCommands {
  return {
    switchBranch: () => {}, filterRef: () => {}, openTagCreate: () => {}, pushTag: () => {}, openRevert: () => {},
    openReset: () => {}, openCheckout: () => {}, openBranchDelete: () => {}, openRemoteBranchDelete: () => {},
    openBranchCreate: () => {}, openBranchMerge: () => {}, openFlowStart: () => {}, openFlowFinish: () => {},
    openFlowIntegrate: () => {}, openCherryPick: () => {}, quote: () => {},
    ...overrides,
  }
}

/** Every change run the menu may call; a case overrides the ones it exercises. */
function changesCommands (overrides: Partial<ChangesMenuCommands> = {}): ChangesMenuCommands {
  return {
    openDiff: () => {}, stage: () => {}, openDiscard: () => {},
    stashApply: () => {}, stashPop: () => {}, openStashDrop: () => {},
    ...overrides,
  }
}

/** The platform's menu service with the members these cases exercise. */
function menusWith (resolve: ContextMenusService['resolve']): ContextMenusService {
  return { register: () => () => {}, notify: () => {}, close: () => {}, resolve }
}

/** The browser menu's environment: a translate, the platform service and facts. */
function menuEnv (menus: ContextMenusService | undefined, facts: MenuFacts = FACTS): MenuEnv {
  return { t, menus, facts, writeClipboard: async () => true }
}

/** Whether the platform target's value is the object the platform hands back. */
function isPlatformValue (value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** The value recorded for one asked target. */
function askedValue (target: MenuTrigger): Record<string, unknown> {
  if (!isPlatformValue(target.value)) throw new Error('the platform target carries an object value')
  return target.value
}

/**
 * The accessors the panel always provides, with inert values: each case
 * overrides the ones the family it exercises reads.
 */
const PANEL_FACES = {
  browseRoot: (): string | null => null,
  callbacks: (): MenuCallbacks => CALLBACKS,
  snapshot: (): GitSnapshot | null => null,
  active: (): boolean => true,
  overview: () => ({ commands: overviewCommands(), facts: (): OverviewMenuFacts => ({ busy: false }) }),
  changes: () => ({
    commands: changesCommands(), facts: (): ChangesMenuFacts => ({ busy: false }),
    pick: (): ReadonlySet<string> => new Set<string>(),
  }),
  repos: () => ({ commands: { fetch: () => {} }, facts: () => ({ canFetch: true }) }),
  observe: (): readonly MenuSource[] => [],
}

/** A `contextMenus` service that records the target it was asked to resolve. */
function recorder () {
  const asked: MenuTrigger[] = []
  const service = menusWith((target: MenuTrigger) => {
    asked.push(target)
    // One canned view per family, so the projection keeps the kind's own
    // entries and the assertions see a realistic group.
    const views = target.kind === 'directory'
      ? [
        { id: 'open-in-app.directory/reveal', label: 'Reveal' },
        { id: 'open-in-app.directory/copyPath', label: 'Copy path' },
      ]
      : [{ id: 'file-actions.image/copy', label: 'Copy image' }]
    return {
      source: { getSnapshot: () => views },
      ready: Promise.resolve(),
      select: () => {},
      dispose: () => {},
    }
  })
  return { service, asked }
}

function owner (service: ContextMenusService | undefined, browseRoot = '/work/repo', facts: MenuFacts = FACTS): MenuOwner {
  return panelMenuOwner({
    ...PANEL_FACES,
    env: () => menuEnv(service, facts),
    browseRoot: () => browseRoot,
    identity: () => ({ sessionId: 's', repo: '' }),
  })
}

/** The faces one panel fixture varies. */
interface PanelFixture {
  sessionId?: string
  repo?: string
  browseRoot?: string
  canFetch?: boolean
}

/** A panel showing one repository, with the menu owners' optional faces. */
function panel (service: ContextMenusService | undefined, faces: PanelFixture = {}): MenuOwner {
  const { sessionId = 's', repo = '', browseRoot = '/work/repo', canFetch = true } = faces
  return panelMenuOwner({
    ...PANEL_FACES,
    env: () => menuEnv(service),
    browseRoot: () => browseRoot,
    identity: () => ({ sessionId, repo }),
    repos: () => ({ commands: { fetch: () => {} }, facts: () => ({ canFetch }) }),
  })
}

const identity = { sessionId: 's', owner: 'p', repo: '' }

/**
 * The two groups as the platform merges them: the borrowed (platform) entries
 * first, then the plugin's own. Both are contributions in their own right, which
 * is what keeps a slow platform from taking the plugin's entries with it.
 */
async function merged (owner: MenuOwner, kind: MenuKind, value: GitMenuValue, signal: AbortSignal): Promise<readonly MenuAction[]> {
  return [...await owner.borrowed(kind, value, signal), ...owner.own(kind, value)]
}

it('a file row asks the platform for the absolute path', async () => {
  const { service, asked } = recorder()
  await merged(owner(service), MENU_KIND.file, { ...identity, path: 'src/a.ts', root: null, ignored: false }, new AbortController().signal)
  expect(asked[0]).toEqual({ kind: 'file', value: { sessionId: 's', path: '/work/repo/src/a.ts' } })
})

it('a directory row asks the directory family', async () => {
  const { service, asked } = recorder()
  await merged(owner(service), MENU_KIND.directory, { ...identity, path: 'src', root: null, ignored: false }, new AbortController().signal)
  expect(asked[0]!.kind).toBe('directory')
  expect(askedValue(asked[0]!).path).toBe('/work/repo/src')
})

it('an image pane asks the image family with the data URL and no path', async () => {
  const { service, asked } = recorder()
  const actions = await merged(owner(service), MENU_KIND.image, {
    ...identity, url: 'data:image/png;base64,AA', name: 'logo@a1b2c3d.png', mediaType: 'image/png',
  }, new AbortController().signal)
  expect(asked[0]).toEqual({
    kind: 'image',
    value: { url: 'data:image/png;base64,AA', name: 'logo@a1b2c3d.png', mediaType: 'image/png' },
  })
  expect('path' in askedValue(asked[0]!), 'no path: the picture is not a workspace file').toBe(false)
  expect(actions.map(a => a.id)).toEqual(['file-actions.image/copy'])
})

it('without the menu service a tree row resolves to nothing (its entries all need it)', async () => {
  // The platform group and the composer entry are both absent here: the group
  // needs the service, and the quote entry needs a composer this stub lacks.
  const actions = await merged(owner(undefined),
    MENU_KIND.file, { ...identity, path: 'a.ts', root: null, ignored: false }, new AbortController().signal,
  )
  expect(actions.map(a => a.id)).toEqual([])
})

it('an image shows nothing without the menu service (its only group is the platform one)', async () => {
  const actions = await merged(owner(undefined),
    MENU_KIND.image, { ...identity, url: 'data:image/png;base64,AA' }, new AbortController().signal,
  )
  expect(actions).toEqual([])
})

it('a value of the wrong family resolves to no actions instead of a wrong menu', async () => {
  const { service } = recorder()
  // An image value captured under the file kind: no root to resolve against.
  const actions = await merged(owner(service), MENU_KIND.file, { ...identity, url: 'data:,' }, new AbortController().signal)
  expect(actions).toEqual([])
})

it('a repository switch under an open menu resolves to nothing', async () => {
  const { service, asked } = recorder()
  const switched = panelMenuOwner({
    ...PANEL_FACES,
    env: () => menuEnv(service),
    browseRoot: () => '/work/repo',
    identity: () => ({ sessionId: 's', repo: 'other-repo' }),
  })
  const actions = await merged(switched,
    MENU_KIND.file, { ...identity, repo: '', path: 'a.ts', root: null, ignored: false }, new AbortController().signal,
  )
  expect(actions).toEqual([])
  expect(asked, 'the platform is never even asked').toEqual([])
})

it('tag push revalidates the owner, real checkout, capability and displayed destinations at click time', () => {
  let active = true
  let live = identity
  let busy = false
  const capable = snapshotOf({ root: '/work/repo', capabilities: { tagPush: true }, pushRemotes: ['origin'] })
  let snapshot: GitSnapshot | null = capable
  const fired: Array<{ name: string; remotes: readonly string[] }> = []
  const tag: GitMenuValue = {
    ...identity, name: 'v1', ref: 'refs/tags/v1', checkoutRoot: capable.root,
    isCurrent: false, isRemote: false, isTag: true,
  }
  const panel = panelMenuOwner({
    ...PANEL_FACES,
    env: () => menuEnv(undefined), callbacks: () => CALLBACKS,
    identity: () => live, snapshot: () => snapshot, active: () => active,
    overview: () => ({
      commands: overviewCommands({ pushTag: (_row, name, remotes) => { fired.push({ name, remotes }) } }),
      facts: () => ({ busy }),
    }),
  })
  const resolve = (): MenuAction | undefined => panel.own(MENU_KIND.branch, tag).find(a => a.id === 'push-tag')
  const open = resolve()
  expect(open).toBeTruthy()
  if (open === undefined) throw new Error('a tag row offers its push entry')
  for (const changed of [null, { ...capable, root: '/elsewhere' }, { ...capable, pushRemotes: ['backup'] }, { ...capable, capabilities: {} }, { ...capable, pushRemotes: [] }]) {
    snapshot = changed
    void open.run?.()
    if (changed?.pushRemotes?.[0] !== 'backup') expect(resolve()).toBe(undefined)
  }
  snapshot = capable
  for (const moved of [{ ...identity, repo: 'nested' }, { ...identity, sessionId: 'other' }]) {
    live = moved
    expect(resolve()).toBe(undefined)
    void open.run?.()
  }
  live = identity
  active = false
  expect(resolve()).toBe(undefined)
  void open.run?.()
  active = true
  busy = true
  expect(resolve()?.disabled).toBe(true)
  void open.run?.()
  expect(fired).toEqual([])
  busy = false
  void open.run?.()
  expect(fired).toEqual([{ name: 'v1', remotes: ['origin'] }])
})

it('a browse-root switch under an open menu resolves to nothing', async () => {
  const { service, asked } = recorder()
  const moved = panelMenuOwner({
    ...PANEL_FACES,
    env: () => menuEnv(service),
    browseRoot: () => '/work/other',
    identity: () => ({ sessionId: 's', repo: '' }),
  })
  const actions = await merged(moved,
    MENU_KIND.file, { ...identity, path: 'a.ts', root: '/work/repo', ignored: false }, new AbortController().signal,
  )
  expect(actions).toEqual([])
  expect(asked).toEqual([])
})

it('an unresolved root (null) still asks the platform: the tree may not know its root yet', async () => {
  const { service, asked } = recorder()
  const actions = await merged(owner(service),
    MENU_KIND.file, { ...identity, path: 'a.ts', root: null, ignored: false }, new AbortController().signal,
  )
  // The browser contributes nothing of its own without a composer; the platform
  // group is still asked, resolved against the panel's browse root.
  expect(asked).toEqual([{ kind: 'file', value: { sessionId: 's', path: '/work/repo/a.ts' } }])
  expect(actions.map(a => a.id), 'this stub offers no file views').toEqual([])
})

it('a session switch under an open menu resolves to nothing', async () => {
  const { service } = recorder()
  const other = panelMenuOwner({
    ...PANEL_FACES,
    env: () => menuEnv(service),
    browseRoot: () => '/work/repo',
    identity: () => ({ sessionId: 'other-session', repo: '' }),
  })
  const actions = await merged(other,
    MENU_KIND.file, { ...identity, path: 'a.ts', root: null, ignored: false }, new AbortController().signal,
  )
  expect(actions).toEqual([])
})

it('a repository row asks the platform for the row\'s own absolute root', async () => {
  const { service, asked } = recorder()
  const actions = await merged(owner(service),
    MENU_KIND.repos, { ...identity, repo: 'apps/cli', root: '/work/apps/cli' }, new AbortController().signal,
  )
  expect(asked[0], 'the platform directory family, addressed by the row absolute root').toEqual({
    kind: 'directory',
    value: { sessionId: 's', path: '/work/apps/cli' },
  })
  expect(actions.map(a => a.id)).toEqual([
    'open-in-app.directory/reveal', 'open-in-app.directory/copyPath', 'fetch-remote',
  ])
})

it('a repository row survives a repository pick inside the panel', async () => {
  const { service, asked } = recorder()
  // The panel moved to another checkout after the row was captured: a chooser
  // row still names its own root, so its menu stays valid.
  const switched = panel(service, { repo: 'other' })
  const actions = await merged(switched,
    MENU_KIND.repos, { ...identity, repo: 'apps/cli', root: '/work/apps/cli' }, new AbortController().signal,
  )
  expect(asked.length).toBe(1)
  expect(actions.length > 0).toBeTruthy()
})

it('a repository row without a root resolves to nothing', async () => {
  const { service, asked } = recorder()
  const actions = await merged(owner(service),
    MENU_KIND.repos, { ...identity, repo: '', root: '' }, new AbortController().signal,
  )
  expect(actions).toEqual([])
  expect(asked, 'an unknown root is never sent to the platform').toEqual([])
})

it('a session switch still empties a repository row', async () => {
  const { service } = recorder()
  const actions = await merged(panel(service, { sessionId: 'other' }),
    MENU_KIND.repos, { ...identity, repo: 'apps/cli', root: '/work/apps/cli' }, new AbortController().signal,
  )
  expect(actions).toEqual([])
})

it('a change action keeps its Git root while the old entries survive a vanished row', async () => {
  let active = true
  let snapshot: GitSnapshot | null = snapshotOf({ root: '/work/git', changes: [{ path: 'a.ts', status: 'modified', staged: false, isDirectory: false }] })
  const calls: Array<[string, boolean]> = []
  const reviewed: string[] = []
  const commands = changesCommands({
    openDiff: (...args) => { calls.push(args) },
    openReview: (path) => { reviewed.push(path) },
  })
  const face = panelMenuOwner({
    ...PANEL_FACES,
    env: () => menuEnv(undefined),
    browseRoot: () => '/work/independent-browser',
    identity: () => identity,
    snapshot: () => snapshot,
    active: () => active,
    callbacks: () => CALLBACKS,
    changes: () => ({ commands, facts: () => ({ busy: false }), pick: () => new Set<string>() }),
  })
  const value: ChangeTargetValue = { ...identity, path: 'a.ts', staged: false, checkoutRoot: '/work/git' }
  const actions = face.own(MENU_KIND.change, value)
  expect(actions.map(a => a.id), 'an independent browse root does not invalidate a Git change').toEqual(['open-diff', 'open-review', 'stage', 'discard'])
  await actions[0]!.run?.()
  expect(calls).toEqual([['a.ts', false]])
  snapshot = { ...snapshot, root: '/work/other' }
  await actions[0]!.run?.()
  expect(calls.length, 'captured actions cannot move to the new Git root').toBe(1)
  expect(face.own(MENU_KIND.change, value)).toEqual([])
  snapshot = snapshotOf({ root: '/work/git', changes: [] })
  const withoutRow = face.own(MENU_KIND.change, value)
  expect(withoutRow.map(a => a.id), 'a stale or vanished row keeps the entries that never needed it').toEqual(['open-diff', 'stage', 'discard'])
  await withoutRow[0]!.run?.()
  expect(calls.length, 'open diff acts on the captured path, not on a fresh list membership').toBe(2)
  const capturedReview = actions.find(a => a.id === 'open-review')
  await capturedReview?.run?.()
  expect(reviewed, 'a captured review entry refuses once its row is gone').toEqual([])
  await actions[0]!.run?.()
  expect(calls.length).toBe(3)
  snapshot = snapshotOf({ root: '/work/git', changes: [{ path: 'a.ts', status: 'modified', staged: true, isDirectory: false }] })
  expect(face.own(MENU_KIND.change, value).map(a => a.id), 'the other side is not the captured row').toEqual(['open-diff', 'stage', 'discard'])
  snapshot = snapshotOf({ root: '/work/git', changes: [{ path: 'a.ts', status: 'modified', staged: false, isDirectory: false }] })
  active = false
  await withoutRow[0]!.run?.()
  expect(calls.length, 'an unmounted owner cannot dispatch').toBe(3)
  expect(face.own(MENU_KIND.change, value)).toEqual([])
  active = true
  snapshot = null
  expect(face.own(MENU_KIND.change, value)).toEqual([])
})

it('a change borrows only the official sidebar action for its captured Git path', async () => {
  const asked: MenuTrigger[] = []
  const selected: string[] = []
  let snapshot: GitSnapshot = snapshotOf({ root: 'C:\\checkout with spaces', changes: [{ path: '新目录/new.ts', status: 'modified', staged: true, isDirectory: false }] })
  let active = true
  const service = menusWith((target: MenuTrigger) => {
    asked.push(target)
    return { ready: Promise.resolve(), source: { getSnapshot: () => [
      { id: 'open-in-app.file/sidebar', label: 'Sidebar', disabled: false, icon: { key: 'official.sidebar' } },
      { id: 'open-in-app.file/float', label: 'Float' },
    ] }, select: (id: string) => selected.push(id), dispose: () => {} }
  })
  const face = panelMenuOwner({
    ...PANEL_FACES,
    env: () => menuEnv(service), browseRoot: () => '/unrelated/files',
    identity: () => ({ ...identity, repo: 'linked' }), snapshot: () => snapshot, active: () => active,
  })
  const checkoutRoot = snapshot.root
  const value: ChangeTargetValue = { ...identity, repo: 'linked', path: '新目录/new.ts', staged: true, checkoutRoot }
  const [action] = await face.borrowed(MENU_KIND.change, value, new AbortController().signal)
  expect(asked[0]).toEqual({ kind: 'file', value: { sessionId: 's', path: 'C:\\checkout with spaces\\新目录\\new.ts' } })
  expect(action?.id).toBe('open-in-app.file/sidebar')
  expect(action?.label).toBe('menu.viewFile')
  expect(action?.icon).toEqual({ key: 'official.sidebar' })
  await action?.run?.()
  expect(selected).toEqual(['open-in-app.file/sidebar'])
  snapshot = { ...snapshot, root: 'C:\\other' }
  await action?.run?.()
  expect(selected.length).toBe(1)
  snapshot = { ...snapshot, root: checkoutRoot, changes: [{ ...snapshot.changes[0]!, isDirectory: true }] }
  expect(await face.borrowed(MENU_KIND.change, value, new AbortController().signal), 'directory folding is not a file').toEqual([])
  snapshot = { ...snapshot, changes: [{ ...snapshot.changes[0]!, isDirectory: false }] }
  active = false
  await action?.run?.()
  expect(selected.length, 'unmounted owner cannot dispatch').toBe(1)
})

it('a change is discarded when the Git root moves while the official menu is preparing', async () => {
  let release: () => void = () => {}
  const ready = new Promise<void>((resolve) => { release = resolve })
  let snapshot: GitSnapshot = snapshotOf({ root: '/git', changes: [{ path: 'a.ts', status: 'modified', staged: false, isDirectory: false }] })
  let asked = 0
  const menus = menusWith(() => {
    asked += 1
    return { ready, source: { getSnapshot: () => [{ id: 'open-in-app.file/sidebar', label: 'Sidebar' }] }, select: () => {}, dispose: () => {} }
  })
  const face = panelMenuOwner({
    ...PANEL_FACES,
    env: () => menuEnv(menus),
    identity: () => identity, snapshot: () => snapshot, active: () => true,
  })
  const pending = face.borrowed(MENU_KIND.change, { ...identity, path: 'a.ts', staged: false, checkoutRoot: '/git' }, new AbortController().signal)
  expect(asked, 'the asynchronous official query really started').toBe(1)
  snapshot = { ...snapshot, root: '/new' }
  release()
  expect(await pending).toEqual([])
})

it('a formerly ordinary change row cannot open review after becoming a folded directory', async () => {
  const reviewed: string[] = []
  let snapshot: GitSnapshot = snapshotOf({ root: '/git', changes: [{ path: 'a.ts', status: 'modified', staged: false, isDirectory: false }] })
  const face = panelMenuOwner({
    ...PANEL_FACES,
    env: () => menuEnv(undefined), identity: () => identity, snapshot: () => snapshot, active: () => true,
    callbacks: () => CALLBACKS,
    changes: () => ({
      commands: changesCommands({ openReview: (path) => { reviewed.push(path) } }),
      facts: () => ({ busy: false }),
      pick: () => new Set<string>(),
    }),
  })
  const value: ChangeTargetValue = { ...identity, path: 'a.ts', staged: false, checkoutRoot: '/git' }
  const action = face.own(MENU_KIND.change, value).find(action => action.id === 'open-review')
  expect(action).toBeTruthy()
  snapshot = { ...snapshot, changes: [{ ...snapshot.changes[0]!, isDirectory: true }] }
  await action?.run?.()
  expect(reviewed).toEqual([])
  expect(!face.own(MENU_KIND.change, value).some(action => action.id === 'open-review')).toBeTruthy()
})
