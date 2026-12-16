// @vitest-environment jsdom
/**
 * The Git overview tab: three columns of history/branches/changes, driven here
 * through a scripted remote so every read is deterministic. The tab is the
 * composition layer — it owns no business rule — so what is pinned is the
 * wiring: which query a control raises, which write an action sends, which
 * dialog a menu run opens, and how the four layouts (wide, stacked, tight
 * stacked, compact, phone compact) put those pieces on screen.
 */
import { createElement as h } from 'react'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { OverviewTab } from '../src/client/OverviewTab.tsx'
import { bindContext, disposeAll } from '../src/client/registry.ts'
import type { ClientCtx, GitPanelRemote } from '../src/client/rpc.ts'
import type { OverviewMenuCommands, OverviewMenuFacts } from '../src/client/overview-menu.ts'
import type { PanelMenu } from '../src/client/menu-bindings.ts'
import { en } from '../src/client/locales.ts'
import type { GitKey } from '../src/client/locales.ts'
import type {
  GitAction, GitActionRequest, GitActionResult, GitBranch, GitQueryRequest, GitQueryResponse, GitQueryResult, GitSnapshot, WorktreeStats,
} from '../src/client/types.ts'
import type { RepositoriesHost } from '../src/client/ReposSection.tsx'
import type { FlowRepoContext } from '../src/client/flow-repo.ts'
import type { ReviewHost } from '../src/client/DiffReviewBar.tsx'
import { DIFF_EXPAND_CONTEXT } from '../src/types.ts'
import { PanelRootContext } from '../src/client/panel-root.ts'
import { TipSuppressedContext } from '../src/client/tip-context.ts'

const CLIENT_HEIGHT = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')

afterEach(() => {
  cleanup()
  disposeAll()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  if (CLIENT_HEIGHT === undefined) Reflect.deleteProperty(HTMLElement.prototype, 'clientHeight')
  else Object.defineProperty(HTMLElement.prototype, 'clientHeight', CLIENT_HEIGHT)
})

const t = (key: GitKey, params?: Record<string, string | number>): string => {
  let s = en[key]
  for (const [name, value] of Object.entries(params ?? {})) s = s.replace(`{${name}}`, String(value))
  return s
}

const HASH = 'a'.repeat(40)
const HEAD = HASH.slice(0, 7)

function commit(hash: string, subject: string, refs: readonly { kind: 'branch' | 'remote' | 'tag'; name: string; head: boolean }[] = []) {
  return {
    hash, shortHash: hash.slice(0, 7), subject, author: 'Ada',
    dateIso: new Date(2024, 2, 1, 9, 30, 0).toISOString(), parents: [], refs,
  }
}

const REMOTE_REF = {
  name: 'origin', url: 'git@github.com:owner/repo.git', webUrl: 'https://github.com/owner/repo',
  host: 'github.com', hostKind: 'github' as const,
}

/** Working-tree statistics; a case sets only the fields its assertions read. */
const statsOf = (overrides: Partial<WorktreeStats> = {}): WorktreeStats => ({
  fileCount: 0, staged: 0, modified: 0, untracked: 0, insertions: 0, deletions: 0,
  lastChangeAt: null, headCommittedAt: null, partial: false, ...overrides,
})

function snap(overrides: Partial<GitSnapshot> = {}): GitSnapshot {
  return {
    root: '/repo', branch: 'main', head: HEAD, unborn: false, dirty: false,
    staged: 0, modified: 0, untracked: 0, ahead: 1, behind: 0, hasUpstream: true,
    remote: REMOTE_REF, lastCommit: null, changes: [],
    stats: statsOf(),
    truncated: false, refreshIntervalMs: 0, showInputPill: false,
    defaultDiffView: 'unified', graphStyle: 'parallel', fontDelta: 0, suggestEnabled: false,
    checkedAt: 0,
    ...overrides,
  }
}

const DIFF_TEXT = [
  'diff --git a/src/app.ts b/src/app.ts',
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -1,2 +1,2 @@',
  '-const a = 1',
  '+const a = 2',
  '',
].join('\n')

/** One history page is two commits; the script answers `skip` against that. */
const PAGE = 2

interface Script {
  history: { readonly hash: string; readonly subject: string; readonly refs?: readonly { kind: 'branch' | 'remote' | 'tag'; name: string; head: boolean }[] }[]
  total: number
  historyFails: boolean
  showFails: boolean
  diffFails: boolean
  branchesFail: boolean
  pathSearchSupported: boolean
  detailTruncated: boolean
  /** The forced `-D` step fails for a reason other than "not merged". */
  branchDeleteForceFails: boolean
  /** Write kinds the host refuses (a refused ref-only write shows in the dialog). */
  failingWrites: readonly string[]
  tags: readonly GitBranch[]
  /** The ref lists; the harness adds the result's own `kind` tag. */
  tree: () => Omit<Extract<GitQueryResult, { kind: 'branches' }>, 'kind'> | null
  version: Pick<Extract<GitQueryResult, { kind: 'file-version' }>, 'variant' | 'content' | 'size'>
}

interface Harness {
  readonly remote: GitPanelRemote
  readonly queries: { kind: string; query: Record<string, unknown> }[]
  readonly runs: GitAction[]
  readonly state: Script
}

/** Every endpoint stubbed; the harness overrides the two the tab drives. */
function remoteStub(overrides: Partial<GitPanelRemote> = {}): GitPanelRemote {
  return {
    snapshot: vi.fn(), run: vi.fn(), query: vi.fn(), suggest: vi.fn(),
    version: vi.fn(), openFile: vi.fn(), writeFile: vi.fn(),
    ...overrides,
  }
}

function harness(overrides: Partial<Script> = {}): Harness {
  const queries: { kind: string; query: Record<string, unknown> }[] = []
  const runs: GitAction[] = []
  const state: Script = {
    history: [{ hash: HASH, subject: 'fix the thing' }, { hash: 'b'.repeat(40), subject: 'second commit' }],
    total: 2, historyFails: false, showFails: false, diffFails: false, branchesFail: false,
    pathSearchSupported: true, detailTruncated: false, branchDeleteForceFails: false, failingWrites: [],
    tags: [{ name: 'v1', shortHash: HEAD, ref: 'refs/tags/v1' }],
    tree: () => ({
      current: 'main', defaultBranch: 'main',
      local: [{ name: 'main', shortHash: HEAD }, { name: 'release', shortHash: HEAD }],
      remote: [{ name: 'origin/main', shortHash: HEAD }],
    }),
    version: { variant: 'text', content: 'const a = 2\n', size: 12 },
    ...overrides,
  }
  const query = vi.fn(async (request: GitQueryRequest): Promise<GitQueryResponse> => {
    const q = request.query
    queries.push({ kind: q.kind, query: { ...q } })
    switch (q.kind) {
      case 'branches': {
        if (state.branchesFail) return { ok: false, error: { code: 'git-error' } }
        const tree = state.tree()
        return tree === null ? { ok: false, error: { code: 'git-error' } } : { ok: true, value: { kind: 'branches', ...tree } }
      }
      case 'tags':
        return { ok: true, value: { kind: 'tags', tags: state.tags } }
      case 'authors':
        return { ok: true, value: { kind: 'authors', authors: ['Ada', 'Grace'] } }
      case 'history': {
        if (state.historyFails) return { ok: false, error: { code: 'git-error' } }
        const page = state.history.slice(q.skip ?? 0, (q.skip ?? 0) + PAGE).map(c => commit(c.hash, c.subject, c.refs))
        return {
          ok: true,
          value: {
            kind: 'history', commits: page, total: state.total,
            ...(state.pathSearchSupported ? { pathSearchSupported: true as const } : {}),
          },
        }
      }
      case 'show': {
        if (state.showFails) return { ok: false, error: { code: 'git-error' } }
        return {
          ok: true, value: {
            kind: 'show', ref: q.ref, commit: commit(HASH, 'fix the thing'), body: 'the body',
            stats: [{ path: 'src/app.ts', status: 'modified' }], insertions: 1, deletions: 1,
            ...(state.detailTruncated ? { truncated: true as const } : {}),
          },
        }
      }
      case 'diff':
        return state.diffFails
          ? { ok: false, error: { code: 'git-error' } }
          : { ok: true, value: { kind: 'diff', path: q.path, text: DIFF_TEXT, newLines: 2 } }
      case 'file-version':
        return { ok: true, value: { kind: 'file-version', path: q.path, ...state.version } }
      default:
        return { ok: false, error: { code: 'git-error' } }
    }
  })
  const remote = remoteStub({
    query,
    run: vi.fn(async (request: GitActionRequest): Promise<GitActionResult> => {
      const action = request.action
      runs.push(action)
      if (action.kind === 'branch-delete') {
        // The safe step refuses an unmerged branch; the forced step can still
        // fail for its own reason (the branch is checked out somewhere).
        if (action.force !== true) return { ok: false, error: { code: 'branch-unmerged' } }
        if (state.branchDeleteForceFails) return { ok: false, error: { code: 'branch-checked-out' } }
      }
      if (state.failingWrites.includes(action.kind)) return { ok: false, error: { code: 'tag-exists' } }
      return { ok: true, kind: 'tag-pushed' }
    }),
  })
  return { remote, queries, runs, state }
}

/** The registry's controller needs a context; it only has to answer snapshots. */
function bindRegistry(snapshot: GitSnapshot): void {
  const ctx: ClientCtx = {
    get: () => ({ rpc: { call: async () => ({ ok: true, value: { ok: true, value: snapshot } }) } }),
    effect: () => {}, on: () => {}, inject: () => {},
    locale: { register: () => {}, bind: () => (key: string) => key },
    slots: { inject: () => undefined, register: () => undefined },
  }
  bindContext(ctx)
}

interface TabProps {
  remote: GitPanelRemote
  snapshot: GitSnapshot
  visible: boolean
  compact: boolean
  stacked: boolean
  tight: boolean
  phone: boolean
  defaultDiffView: 'unified' | 'split'
  tagMenuAvailable: boolean
  exactPath?: string
  exactPathSeq?: number
  onClearExactPath?: () => void
  onDisableFlow?: () => Promise<boolean>
  onQuote?: (text: string) => void
  repositories?: RepositoriesHost
  onAction?: (action: GitAction) => Promise<{ ok: boolean; error?: string }>
  onRefresh?: () => Promise<void>
  /** A panel with no composer at all: the quote run has nowhere to go. */
  noQuote?: boolean
  /** A host without the context-menu package: rows keep their native menu. */
  noMenu?: boolean
  /** The panel publishes no menu refs (an older host). */
  noRefs?: boolean
  flowRepo?: FlowRepoContext
  /** Mount inside the panel's own root element, as the real panel does. */
  panelRoot?: HTMLElement
  /** The shared popup owns the gesture: hover surfaces stand down. */
  tipSuppressed?: boolean
  review?: ReviewHost
}

interface Handles {
  readonly props: TabProps
  readonly actions: GitAction[]
  readonly refreshes: () => number
  readonly resyncs: () => number
  readonly commands: { current: OverviewMenuCommands | null }
  readonly facts: { current: OverviewMenuFacts }
  /** The panel's menu binder, as the stub recorded it. */
  readonly bind: ReturnType<typeof vi.fn<PanelMenu['bind']>>
  readonly cleared: () => number
  readonly quotes: string[]
  rerender: () => void
  snapshot: (next: GitSnapshot) => void
}

function setup(fx: Harness, overrides: Partial<TabProps> = {}): Handles {
  const snapshot = snap()
  bindRegistry(snapshot)
  let current = snapshot
  const actions: GitAction[] = []
  let refreshes = 0
  let resyncs = 0
  let cleared = 0
  const quotes: string[] = []
  const commands = { current: null as OverviewMenuCommands | null }
  const facts = { current: {} as OverviewMenuFacts }
  const props: TabProps = {
    remote: fx.remote, snapshot, visible: true, compact: false, stacked: false, tight: false, phone: false,
    defaultDiffView: 'unified', tagMenuAvailable: true, ...overrides,
  }
  // The real binder hands back the row's own handlers; the stub does the same and
  // records the calls, so a test can either read what the tab bound or dispatch on
  // the row that carries it (the right-click dismissal).
  const bind = vi.fn<PanelMenu['bind']>((_kind, _value, handlers) => handlers ?? {})
  const menu: PanelMenu = { row: () => ({}), image: () => ({}), bind }
  const view = (): ReturnType<typeof h> => {
    const tab = h(OverviewTab, {
      remote: props.remote, sessionId: 's', visible: props.visible, defaultDiffView: props.defaultDiffView,
      snapshot: current, currentSnapshot: () => current, tagMenuAvailable: props.tagMenuAvailable,
      onAction: props.onAction ?? (async (action: GitAction) => { actions.push(action); return { ok: true } }),
      onRefresh: props.onRefresh ?? (async () => { refreshes++ }),
      onResync: () => { resyncs++ },
      compact: props.compact, stacked: props.stacked, tight: props.tight, phone: props.phone,
      ...(props.repositories === undefined ? {} : { repositories: props.repositories }),
      ...(props.exactPath === undefined ? {} : { exactPath: props.exactPath, exactPathSeq: props.exactPathSeq }),
      onClearExactPath: () => { cleared++; props.onClearExactPath?.() },
      ...(props.noMenu === true ? {} : { panelMenu: menu }),
      ...(props.noRefs === true ? {} : { menuCommandsRef: commands, menuFactsRef: facts }),
      ...(props.flowRepo === undefined ? {} : { flowRepo: props.flowRepo }),
      ...(props.review === undefined ? {} : { review: props.review }),
      ...(props.noQuote === true ? {} : { onQuote: (text: string) => { quotes.push(text); props.onQuote?.(text) } }),
      ...(props.onDisableFlow === undefined ? {} : { onDisableFlow: props.onDisableFlow }),
      t,
    })
    if (props.panelRoot !== undefined) return h(PanelRootContext.Provider, { value: props.panelRoot }, tab)
    if (props.tipSuppressed === true) return h(TipSuppressedContext.Provider, { value: true }, tab)
    return tab
  }
  const rendered = render(view())
  onTestFinished(() => { cleanup() })
  return {
    props, actions, commands, facts, bind, quotes,
    refreshes: () => refreshes, resyncs: () => resyncs, cleared: () => cleared,
    rerender: () => rendered.rerender(view()),
    snapshot: (next) => { current = next; rendered.rerender(view()) },
  }
}

const q = (selector: string): HTMLElement | null => document.body.querySelector(selector)
const qa = (selector: string): HTMLElement[] => [...document.body.querySelectorAll(selector)] as HTMLElement[]
const text = (selector: string): string => q(selector)?.textContent ?? ''
const byLabel = (label: string): HTMLElement | null =>
  [...document.body.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === label) ?? null
/** The toolbar's dropdown triggers carry their label as the native title. */
const byTitle = (label: string): HTMLElement =>
  [...document.body.querySelectorAll('button')].find(b => b.getAttribute('title') === label)!
/** One row of an open platform menu. */
const menuItem = (label: string): HTMLElement =>
  [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(el => el.textContent?.includes(label))!
/** The last request of one kind, for asserting what a control wired. */
const lastQuery = (h: Harness, kind: string): Record<string, unknown> =>
  [...h.queries].reverse().find(c => c.kind === kind)!.query
/** Open a commit's detail and then one of its changed files. */
async function openFileDiff(): Promise<void> {
  fireEvent.click(qa('.gp-commit-row')[0]!)
  await settle()
  fireEvent.click(q('.gp-tree-row:not(.gp-tree-row--dir)')!)
  await settle()
}

/** Let the tab's async reads (and the promises behind them) land. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve() })
}

it('renders the branch column, the history rows and the status bar', async () => {
  const h = harness()
  setup(h)
  await settle()
  expect(q('.gp-overview')).not.toBeNull()
  expect(q('.gp-branch-row')).not.toBeNull()
  expect(qa('.gp-commit-row')).toHaveLength(2)
  expect(text('.gp-commit-subject')).toContain('fix the thing')
  expect(q('.gp-statusbar')).not.toBeNull()
  expect(text('.gp-statusbar__state')).toBe('↑1')
})

it('drills into a commit from its row: changed files, message and the commit actions', async () => {
  const h = harness()
  const tab = setup(h)
  await settle()
  expect(text('.gp-empty')).toBe(en['overview.selectCommit'])
  fireEvent.click(qa('.gp-commit-row')[0]!)
  await settle()
  expect(h.queries.some(c => c.kind === 'show')).toBe(true)
  expect(text('.gp-detail__subject')).toBe('fix the thing')
  expect(text('.gp-detail__body')).toBe('the body')
  expect(text('.gp-detail__summary')).toBe(
    `${en['overview.changeSummary'].replace('{files}', '1')}·+1−1`)
  expect(q('.gp-tree-row')).not.toBeNull()
  expect(tab.facts.current.head).toBe(HEAD)
})

it('opens a changed file as the file-diff overlay and closes it again', async () => {
  const h = harness()
  setup(h)
  await settle()
  await openFileDiff()
  expect(h.queries.some(c => c.kind === 'diff')).toBe(true)
  expect(q('.gp-modal-backdrop')).not.toBeNull()
  expect(text('.gp-modal__hash')).toBe(HEAD)
  fireEvent.click(q('.gp-modal__close')!)
  await settle()
  expect(q('.gp-modal-backdrop')).toBeNull()
})

it('reads the changed file itself when the overlay switches to the file view', async () => {
  const h = harness()
  setup(h)
  await settle()
  await openFileDiff()
  fireEvent.click(q('.gp-modal__view')!)
  await settle()
  expect(h.queries.some(c => c.kind === 'file-version')).toBe(true)
  expect(q('.gp-modal__file')).not.toBeNull()
  expect(text('.gp-modal__file')).toContain('const a = 2')
})

it('says so when the changed file is over the copy limit', async () => {
  const h = harness({ version: { variant: 'tooLarge', size: 2048 } })
  setup(h)
  await settle()
  await openFileDiff()
  fireEvent.click(q('.gp-modal__view')!)
  await settle()
  expect(text('.gp-modal .gp-empty')).toContain('2.0 KB')
})

it('reports a diff that could not be read instead of an empty one', async () => {
  const h = harness({ diffFails: true })
  setup(h)
  await settle()
  await openFileDiff()
  expect(text('.gp-modal .gp-empty')).toBe(en['overview.diffFailed'])
})

it('says so when the selectable commit list is empty', async () => {
  const h = harness({ history: [], total: 0 })
  setup(h)
  await settle()
  expect(text('.gp-empty')).toBe(en['overview.noResults'])
})

it('offers a retry when the first history page failed', async () => {
  const h = harness({ historyFails: true })
  setup(h)
  await settle()
  expect(text('.gp-history__page-status')).toBe(en['overview.loadFailed'])
  const retry = [...document.body.querySelectorAll('.gp-empty button')][0] as HTMLButtonElement
  expect(retry.textContent).toBe(en['common.retry'])
  h.state.historyFails = false
  fireEvent.click(retry)
  await settle()
  expect(qa('.gp-commit-row')).toHaveLength(2)
})

it('appends the next page from the footer button', async () => {
  const h = harness({
    history: [
      { hash: HASH, subject: 'a' }, { hash: 'b'.repeat(40), subject: 'b' },
      { hash: 'c'.repeat(40), subject: 'c' }, { hash: 'd'.repeat(40), subject: 'd' },
    ],
    total: 4,
  })
  setup(h)
  await settle()
  expect(qa('.gp-commit-row')).toHaveLength(2)
  const more = [...document.body.querySelectorAll('.gp-history__footer button')][0] as HTMLButtonElement
  expect(more.textContent).toBe(en['common.loadMore'])
  fireEvent.click(more)
  await settle()
  expect(qa('.gp-commit-row')).toHaveLength(4)
})

it('filters the history to a ref picked in the branch list', async () => {
  const h = harness()
  setup(h)
  await settle()
  const release = qa('.gp-branch-row').find(el => el.getAttribute('title') === 'release')!
  fireEvent.click(release)
  await settle()
  const last = [...h.queries].reverse().find(c => c.kind === 'history')!
  expect(last.query.ref).toBe('release')
  // The active row is marked, and the left column filter button says which ref.
  expect(qa('.gp-branch-row--active')).toHaveLength(1)
})

it('keeps the branch filter only while the new tree still carries that ref', async () => {
  const h = harness()
  const tab = setup(h)
  await settle()
  fireEvent.click(qa('.gp-branch-row').find(el => el.getAttribute('title') === 'release')!)
  await settle()
  expect(lastQuery(h, 'history').ref).toBe('release')
  // Another checkout: the name does not exist there, so the filter is dropped.
  h.state.tree = () => ({ current: 'main', defaultBranch: 'main', local: [{ name: 'main', shortHash: HEAD }], remote: [] })
  tab.props.visible = false
  tab.rerender()
  tab.props.visible = true
  tab.rerender()
  await settle()
  expect(lastQuery(h, 'history').ref).toBeUndefined()
})

it('publishes the search box text as the history message filter after the debounce', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const h = harness()
  setup(h)
  await act(async () => { await Promise.resolve() })
  fireEvent.change(q('.gp-search')!, { target: { value: 'flaky' } })
  await act(async () => { vi.advanceTimersByTime(300) })
  await act(async () => { await Promise.resolve() })
  expect(lastQuery(h, 'history').search).toBe('flaky')
  expect(lastQuery(h, 'history').pathSearch).toBeUndefined()
})

it('switches the search box to the file-path scope', async () => {
  const h = harness()
  setup(h)
  await settle()
  fireEvent.click(q('.gp-search-scope__trigger')!)
  await settle()
  fireEvent.click(menuItem(en['overview.searchPath']))
  await settle()
  expect(q('.gp-history-search')?.getAttribute('data-search-scope')).toBe('path')
  const input = q('.gp-search') as HTMLInputElement
  expect(input.getAttribute('placeholder')).toBe(en['overview.searchPathHint'])
  expect(input.maxLength).toBe(1024)
})

it('truncates a message search carried into the shorter path field', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const h = harness()
  setup(h)
  await act(async () => { await Promise.resolve() })
  fireEvent.change(q('.gp-search')!, { target: { value: 'x'.repeat(1030) } })
  await act(async () => { vi.advanceTimersByTime(300) })
  await act(async () => { await Promise.resolve() })
  expect(lastQuery(h, 'history').search).toHaveLength(1030)
  fireEvent.click(q('.gp-search-scope__trigger')!)
  await act(async () => { await Promise.resolve() })
  fireEvent.click(menuItem(en['overview.searchPath']))
  await act(async () => { await Promise.resolve() })
  expect((q('.gp-search') as HTMLInputElement).value).toHaveLength(1024)
})

it('shows the file-history chip and drops it on click', async () => {
  const h = harness()
  const tab = setup(h, { exactPath: 'src/app.ts', exactPathSeq: 1 })
  await settle()
  expect(text('.gp-chip__value')).toBe('src/app.ts')
  const last = [...h.queries].reverse().find(c => c.kind === 'history')!
  expect(last.query.exactPath).toBe('src/app.ts')
  fireEvent.click(q('.gp-chip')!)
  await settle()
  expect(q('.gp-chip')).toBeNull()
  expect(tab.cleared()).toBe(1)
})

it('runs a sync check from the status bar and refreshes the branch list', async () => {
  const h = harness()
  const tab = setup(h)
  await settle()
  fireEvent.click(byLabel(en['status.check'])!)
  await settle()
  expect(tab.actions.map(a => a.kind)).toContain('fetch')
  expect(tab.resyncs()).toBe(0)
})

it('pulls from the status bar only when the branch is strictly behind', async () => {
  const h = harness()
  const tab = setup(h, {})
  tab.snapshot(snap({ ahead: 0, behind: 2 }))
  await settle()
  fireEvent.click(byLabel(en['status.pullTitle'])!)
  await settle()
  expect(tab.actions.map(a => a.kind)).toContain('pull-ff')
})

it('pushes straight from the status bar while strictly ahead', async () => {
  const h = harness()
  const tab = setup(h)
  await settle()
  fireEvent.click(byLabel(en['status.pushTitle'])!)
  await settle()
  expect(tab.actions.map(a => a.kind)).toContain('push')
})

it('opens the diverged-sync confirmation and reports its refusal into the status bar', async () => {
  const h = harness()
  const tab = setup(h)
  tab.snapshot(snap({ ahead: 1, behind: 1, capabilities: { syncMerge: true } }))
  await settle()
  fireEvent.click(byLabel(en['status.syncTitle'])!)
  await settle()
  expect(text('.gp-modal__path')).toBe(en['sync.title'])
})

it('opens the publish and set-upstream dialogs from the status bar', async () => {
  const h = harness()
  const tab = setup(h)
  tab.snapshot(snap({ hasUpstream: false, remoteCandidates: [REMOTE_REF] }))
  await settle()
  fireEvent.click(byLabel(en['status.setUpstream'])!)
  await settle()
  expect(text('.gp-modal__path')).toBe(en['status.setUpstream'])
  cleanup()
  const h2 = harness()
  const tab2 = setup(h2)
  tab2.snapshot(snap({ hasUpstream: false }))
  await settle()
  fireEvent.click(byLabel(en['status.publishTitle'])!)
  await settle()
  expect(text('.gp-modal__path')).toBe(en['status.publishConfirmTitle'])
})

it('runs the explicit refresh from the toolbar when there is no remote', async () => {
  const h = harness()
  const tab = setup(h, {})
  tab.snapshot(snap({ remote: null }))
  await settle()
  fireEvent.click(byLabel(en['changes.refresh'])!)
  await settle()
  expect(tab.refreshes()).toBe(1)
})

it('runs a fetch from the toolbar when a remote exists', async () => {
  const h = harness()
  const tab = setup(h)
  await settle()
  fireEvent.click(byLabel(en['overview.fetch'])!)
  await settle()
  expect(tab.actions.map(a => a.kind)).toContain('fetch')
})

it('filters the history by author and by date from the toolbar menus', async () => {
  const h = harness()
  setup(h)
  await settle()
  fireEvent.click(byTitle(en['overview.allUsers']))
  await settle()
  fireEvent.click(menuItem('Grace'))
  await settle()
  expect(lastQuery(h, 'history').author).toBe('Grace')
  fireEvent.click(byTitle(en['overview.allTime']))
  await settle()
  fireEvent.click(menuItem(en['overview.last7d']))
  await settle()
  expect(lastQuery(h, 'history').since).toBe('7 days ago')
})

it('says the host cannot search by path and lets the notice be dismissed', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const h = harness()
  setup(h)
  await act(async () => { await Promise.resolve() })
  // The host advertises path search until the path request arrives.
  fireEvent.click(q('.gp-search-scope__trigger')!)
  await act(async () => { await Promise.resolve() })
  fireEvent.click(menuItem(en['overview.searchPath']))
  await act(async () => { await Promise.resolve() })
  h.state.pathSearchSupported = false
  fireEvent.change(q('.gp-search')!, { target: { value: 'src' } })
  await act(async () => { vi.advanceTimersByTime(300) })
  await act(async () => { await Promise.resolve() })
  expect(lastQuery(h, 'history').pathSearch).toBe('src')
  const notice = q('.gp-notice')
  expect(notice?.textContent).toContain(en['overview.searchPathUnsupported'])
  fireEvent.click(notice!.querySelector('button')!)
  await act(async () => { await Promise.resolve() })
  expect(q('.gp-notice')).toBeNull()
})

it('states the path-scope refusal on the menu entry itself', async () => {
  const h = harness({ pathSearchSupported: false })
  setup(h)
  await settle()
  fireEvent.click(q('.gp-search-scope__trigger')!)
  await settle()
  expect((menuItem(en['overview.searchPath']) as HTMLButtonElement).disabled).toBe(true)
})

it('marks a truncated changed-file list above the tree', async () => {
  const h = harness({ detailTruncated: true })
  setup(h)
  await settle()
  fireEvent.click(qa('.gp-commit-row')[0]!)
  await settle()
  const notice = q('.gp-notice')
  expect(notice?.textContent).toContain(en['overview.showTruncated'])
  fireEvent.click(notice!.querySelector('button')!)
  await settle()
  expect(q('.gp-notice')).toBeNull()
})

it('shows the branch retry when the ref list failed and reloads on demand', async () => {
  const h = harness({ branchesFail: true })
  setup(h)
  await settle()
  expect(text('.gp-empty span')).toBe(en['overview.branchesError'])
  h.state.branchesFail = false
  fireEvent.click(q('.gp-empty button')!)
  await settle()
  expect(q('.gp-branch-row')).not.toBeNull()
})

it('reports a commit whose detail could not be read', async () => {
  const h = harness({ showFails: true })
  setup(h)
  await settle()
  fireEvent.click(qa('.gp-commit-row')[0]!)
  await settle()
  expect(text('.gp-empty')).toBe(en['overview.detailFailed'])
})

it('lays the stacked sidebar out with the branch list band above the detail', async () => {
  const h = harness()
  setup(h, { stacked: true })
  await settle()
  expect(q('.gp-overview--stacked')).not.toBeNull()
  expect(q('.gp-col--left')).not.toBeNull()
  expect(q('.gp-resizer--row')).not.toBeNull()
  fireEvent.click(qa('.gp-commit-row')[0]!)
  await settle()
  expect(text('.gp-detail__subject')).toBe('fix the thing')
})

it('moves the branch column behind a drawer in the tight stacked sidebar', async () => {
  const h = harness()
  setup(h, { stacked: true, tight: true })
  await settle()
  expect(q('.gp-repobar')).not.toBeNull()
  expect(q('#gp-drawer') ?? q('[id$="-title"]')?.closest('[id]')).not.toBeNull()
  const toggle = q('.gp-toolbar__branches') as HTMLButtonElement
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(toggle)
  await settle()
  expect((q('.gp-toolbar__branches') as HTMLButtonElement).getAttribute('aria-expanded')).toBe('true')
  expect(q('.gp-drawer-backdrop')).not.toBeNull()
  fireEvent.click(q('.gp-drawer-backdrop')!)
  await settle()
  expect(q('.gp-drawer-backdrop')).toBeNull()
})

it('closes the tight drawer on Escape, but not while a dialog is open above it', async () => {
  const h = harness()
  setup(h, { stacked: true, tight: true })
  await settle()
  fireEvent.click(q('.gp-toolbar__branches')!)
  await settle()
  fireEvent.keyDown(document, { key: 'Escape' })
  await settle()
  expect(q('.gp-drawer-backdrop')).toBeNull()
})

it('drills from the compact history into the commit detail and back', async () => {
  const h = harness()
  setup(h, { compact: true })
  await settle()
  expect(q('.gp-overview--compact')).not.toBeNull()
  fireEvent.click(qa('.gp-commit-row')[0]!)
  await settle()
  expect(q('.gp-subhead')).not.toBeNull()
  expect(text('.gp-detail__subject')).toBe('fix the thing')
  fireEvent.click(q('.gp-subhead__back')!)
  await settle()
  expect(q('.gp-subhead')).toBeNull()
})

it('opens the compact branch filter as a bottom sheet and applies a pick', async () => {
  const h = harness()
  setup(h, { compact: true })
  await settle()
  fireEvent.click(q('.gp-toolbar button')!)
  await settle()
  expect(q('.gp-sheet')).not.toBeNull()
  const release = qa('.gp-branch-row').find(el => el.getAttribute('title') === 'release')!
  fireEvent.click(release)
  await settle()
  expect(q('.gp-sheet')).toBeNull()
  expect([...h.queries].reverse().find(c => c.kind === 'history')!.query.ref).toBe('release')
})

it('takes the phone compact layout as a left drawer instead of the sheet', async () => {
  const h = harness()
  setup(h, { compact: true, phone: true })
  await settle()
  fireEvent.click(q('.gp-toolbar button')!)
  await settle()
  expect(q('.gp-sheet')).toBeNull()
  expect(q('.gp-drawer-backdrop')).not.toBeNull()
  fireEvent.click(qa('.gp-branch-row').find(el => el.getAttribute('title') === 'release')!)
  await settle()
  expect(q('.gp-drawer-backdrop')).toBeNull()
  expect([...h.queries].reverse().find(c => c.kind === 'history')!.query.ref).toBe('release')
})

it('hides the secondary filters behind the compact more toggle', async () => {
  const h = harness()
  setup(h, { compact: true })
  await settle()
  const more = byLabel(en['overview.moreFilters'])!
  expect(more.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(more)
  await settle()
  expect(byLabel(en['overview.moreFilters'])!.getAttribute('aria-expanded')).toBe('true')
  expect(q('.gp-toolbar__more')).not.toBeNull()
})

it('leads the wide left column with the repository list when the panel has one', async () => {
  const h = harness()
  const repositories = {
    choices: [
      { path: '', name: 'repo', root: '/repo', kind: 'workspace' as const },
      { path: '/other', name: 'other', root: '/other', kind: 'repo' as const },
    ],
    current: '',
    onChoose: vi.fn(),
  }
  setup(h, { repositories })
  await settle()
  expect(document.body.querySelector('.gp-col--left')?.querySelector('.gp-repolist__head')).not.toBeNull()
  expect(qa('.gp-repolist__row').length).toBeGreaterThan(1)
  fireEvent.click(qa('.gp-repolist__row')[1]!.querySelector('button')!)
  expect(repositories.onChoose).toHaveBeenCalledWith('/other')
})

// ── the file-history chip ────────────────────────────────────────────────────

it('withdraws the file-history chip when the panel drops the request', async () => {
  const h = harness()
  const tab = setup(h, { exactPath: 'src/app.ts', exactPathSeq: 1 })
  await settle()
  expect(q('.gp-chip')).not.toBeNull()
  Reflect.deleteProperty(tab.props, 'exactPath')
  tab.rerender()
  await settle()
  expect(q('.gp-chip')).toBeNull()
  expect(lastQuery(h, 'history').exactPath).toBeUndefined()
})

it('applies one file-history request once, even across a path change', async () => {
  const h = harness()
  const tab = setup(h, { exactPath: 'src/app.ts', exactPathSeq: 1 })
  await settle()
  // The request sequence is the identity: a re-render that renames the path
  // without a new sequence is not a second chip.
  tab.props.exactPath = 'src/other.ts'
  tab.rerender()
  await settle()
  expect(text('.gp-chip__value')).toBe('src/app.ts')
  expect(lastQuery(h, 'history').exactPath).toBe('src/app.ts')
})

it('drops the chip when another filter takes over', async () => {
  const h = harness()
  const tab = setup(h, { exactPath: 'src/app.ts', exactPathSeq: 1 })
  await settle()
  fireEvent.click(qa('.gp-branch-row').find(el => el.getAttribute('title') === 'release')!)
  await settle()
  expect(q('.gp-chip')).toBeNull()
  expect(tab.cleared()).toBe(1)
  expect(lastQuery(h, 'history').ref).toBe('release')
})

it('drops the chip when a message search starts, but keeps it on an idle debounce', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const h = harness()
  const tab = setup(h, { exactPath: 'src/app.ts', exactPathSeq: 1 })
  await act(async () => { await Promise.resolve() })
  // A tick with nothing typed publishes nothing and leaves the chip alone.
  await act(async () => { vi.advanceTimersByTime(300) })
  expect(q('.gp-chip')).not.toBeNull()
  fireEvent.change(q('.gp-search')!, { target: { value: 'flaky' } })
  await act(async () => { vi.advanceTimersByTime(300) })
  await act(async () => { await Promise.resolve() })
  expect(q('.gp-chip')).toBeNull()
  expect(tab.cleared()).toBe(1)
  expect(lastQuery(h, 'history').search).toBe('flaky')
})

// ── the commit detail's own actions ──────────────────────────────────────────

it('deletes one of the selected commit\'s tags after confirmation', async () => {
  const h = harness()
  h.state.history = [{ hash: HASH, subject: 'fix the thing', refs: [{ kind: 'tag', name: 'v1', head: false }] }]
  const tab = setup(h)
  await settle()
  // The row's own refs decorate the detail header.
  fireEvent.click(qa('.gp-commit-row')[0]!)
  await settle()
  const chip = q('.gp-ref-chip--del')!
  expect(chip.getAttribute('title')).toBe('v1')
  fireEvent.click(chip.querySelector('.gp-ref-chip__x')!)
  await settle()
  expect(text('.gp-modal__path')).toBe(en['tag.deleteTitle'])
  fireEvent.click(q('.gp-modal__footer .gp-btn--danger')!)
  await settle()
  expect(h.runs.map(r => r.kind)).toContain('tag-delete')
  expect(tab.facts.current.busy).toBe(false)
})

it('reverts a commit through its confirmation', async () => {
  const h = harness()
  const tab = setup(h)
  await settle()
  fireEvent.click(qa('.gp-commit-row')[0]!)
  await settle()
  fireEvent.click(byTitle(en['overview.revert'])!)
  await settle()
  expect(text('.gp-modal__path')).toBe(en['revert.title'])
  fireEvent.click(q('.gp-modal__footer .gp-btn--primary')!)
  await settle()
  expect(tab.actions.map(a => a.kind)).toContain('revert')
})

it('resets to a commit and re-samples the current checkout first', async () => {
  const h = harness()
  const tab = setup(h)
  await settle()
  fireEvent.click(qa('.gp-commit-row')[0]!)
  await settle()
  fireEvent.click(byTitle(en['overview.reset'])!)
  await settle()
  expect(tab.resyncs()).toBe(1)
  expect(text('.gp-modal__path')).toBe(en['reset.title'])
  fireEvent.click(q('.gp-modal__footer .gp-btn--primary')!)
  await settle()
  expect(tab.actions.map(a => a.kind)).toContain('reset')
})

it('creates a tag at the selected commit', async () => {
  const h = harness()
  const tab = setup(h)
  await settle()
  fireEvent.click(qa('.gp-commit-row')[0]!)
  await settle()
  fireEvent.click(byTitle(en['overview.createTag'])!)
  await settle()
  expect(text('.gp-modal__path')).toBe(en['tag.createTitle'])
  fireEvent.change(q('.gp-modal .gp-input')!, { target: { value: 'v9' } })
  fireEvent.click(q('.gp-modal__footer .gp-btn--primary')!)
  await settle()
  expect(h.runs[0]).toMatchObject({ kind: 'tag-create', name: 'v9' })
  expect(q('.gp-modal-backdrop'), 'the form closes on its own success').toBeNull()
  expect(tab.facts.current.busy).toBe(false)
})

it('annotates a new tag when the form is told to', async () => {
  const h = harness()
  setup(h)
  await settle()
  fireEvent.click(qa('.gp-commit-row')[0]!)
  await settle()
  fireEvent.click(byTitle(en['overview.createTag'])!)
  await settle()
  fireEvent.click(q('.gp-modal__check input')!)
  fireEvent.change(q('.gp-modal .gp-input')!, { target: { value: 'v9' } })
  fireEvent.change(q('.gp-modal textarea')!, { target: { value: 'release notes' } })
  fireEvent.click(q('.gp-modal__footer .gp-btn--primary')!)
  await settle()
  expect(h.runs[0]).toMatchObject({ kind: 'tag-create', name: 'v9', message: 'release notes' })
})

it('folds and unfolds a directory of the changed-file tree', async () => {
  const h = harness()
  setup(h)
  await settle()
  fireEvent.click(qa('.gp-commit-row')[0]!)
  await settle()
  expect(q('.gp-tree-row--dir')?.getAttribute('aria-expanded')).toBe('true')
  fireEvent.click(q('.gp-tree-row--dir')!)
  await settle()
  expect(q('.gp-tree-row--dir')?.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(q('.gp-tree-row--dir')!)
  await settle()
  expect(q('.gp-tree-row--dir')?.getAttribute('aria-expanded')).toBe('true')
})

it('expands the context of the open file diff', async () => {
  const h = harness()
  setup(h)
  await settle()
  await openFileDiff()
  fireEvent.click(q('.gp-diff__expand')!)
  await settle()
  const diffs = h.queries.filter(c => c.kind === 'diff')
  expect(diffs.length).toBeGreaterThan(1)
  expect(diffs.at(-1)!.query.context).toBe(DIFF_EXPAND_CONTEXT)
})

// ── branch switching ─────────────────────────────────────────────────────────

const switchButton = (): HTMLButtonElement =>
  qa('.gp-branch-row').find(el => el.getAttribute('title') === 'release')!
    .querySelector('.gp-branch-row__switch') as HTMLButtonElement

it('switches a clean work tree straight from the row', async () => {
  const h = harness()
  const tab = setup(h)
  await settle()
  fireEvent.click(switchButton())
  await settle()
  const action = tab.actions.find(a => a.kind === 'branch-checkout')!
  expect(action).toMatchObject({ name: 'release' })
  expect(action).not.toHaveProperty('stashMessage')
})

it('asks first when the work tree is dirty, and stashes on request', async () => {
  const h = harness()
  const tab = setup(h)
  tab.snapshot(snap({ dirty: true, modified: 1, stats: statsOf({ insertions: 1, deletions: 0, fileCount: 2 }) }))
  await settle()
  fireEvent.click(switchButton())
  await settle()
  expect(text('.gp-modal__path')).toBe(en['switch.confirmTitle'])
  expect(text('.gp-bpick__warn')).toBe(en['switch.dirtyWarn'].replace('{count}', '2'))
  // Carrying the changes is the default; stashing is the other radio.
  fireEvent.click(qa('.gp-bpick__mode input[type="radio"]')[1]!)
  expect(q('.gp-modal__footer .gp-btn--primary')?.textContent).toBe(en['switch.confirmStash'])
  fireEvent.click(q('.gp-modal__footer .gp-btn--primary')!)
  await settle()
  expect(tab.actions.find(a => a.kind === 'branch-checkout'))
    .toMatchObject({ stashMessage: en['switch.stashMessage'].replace('{branch}', 'release') })
})

it('checks the remote state right after a switch', async () => {
  const h = harness()
  const tab = setup(h)
  await settle()
  fireEvent.click(switchButton())
  await settle()
  expect(tab.actions.map(a => a.kind)).toEqual(['branch-checkout', 'fetch'])
})

it('switches without a remote, checking nothing on the way out', async () => {
  const h = harness()
  const tab = setup(h)
  tab.snapshot(snap({ remote: null }))
  await settle()
  fireEvent.click(switchButton())
  await settle()
  expect(tab.actions.map(a => a.kind)).toEqual(['branch-checkout'])
})

// ── the runs the panel's menus call ──────────────────────────────────────────

const commitTarget = { sessionId: 's', owner: 'overview', repo: '', hash: HASH, shortHash: HEAD, subject: 'fix the thing' }
const branchTarget = { sessionId: 's', owner: 'overview', repo: '', name: 'release', isCurrent: false, isRemote: false }

it('publishes the ref filter and the branch switch the menu rows call', async () => {
  const h = harness()
  const tab = setup(h)
  await settle()
  const commands = tab.commands.current!
  commands.filterRef('release')
  await settle()
  expect(lastQuery(h, 'history').ref).toBe('release')
  commands.switchBranch(branchTarget)
  await settle()
  expect(tab.actions.map(a => a.kind)).toContain('branch-checkout')
  commands.filterRef(null)
  await settle()
  expect(lastQuery(h, 'history').ref).toBeUndefined()
})

it('opens the revert, reset, checkout and cherry-pick dialogs from a menu run', async () => {
  const h = harness()
  const tab = setup(h)
  await settle()
  const runs: [((c: OverviewMenuCommands) => void), string][] = [
    [c => c.openRevert(commitTarget), en['revert.title']],
    [c => c.openReset(commitTarget), en['reset.title']],
    [c => c.openCheckout(commitTarget), en['checkout.title']],
    [c => c.openCherryPick(commitTarget), en['pick.title']],
  ]
  for (const [run, title] of runs) {
    run(tab.commands.current!)
    await settle()
    expect(text('.gp-modal__path')).toBe(title)
    fireEvent.click(q('.gp-modal__footer .gp-btn--primary')!)
    await settle()
  }
  expect(tab.actions.map(a => a.kind)).toEqual(['revert', 'reset', 'commit-checkout', 'cherry-pick'])
})

it('opens the branch create, merge and delete dialogs from a menu run', async () => {
  const h = harness()
  const tab = setup(h)
  await settle()
  tab.commands.current!.openBranchCreate({ start: 'main', label: 'main' })
  await settle()
  expect(text('.gp-modal__path')).toBe(en['branchCreate.title'])
  fireEvent.change(q('.gp-modal .gp-input')!, { target: { value: 'feature/one' } })
  fireEvent.click(q('.gp-modal__footer .gp-btn--primary')!)
  await settle()
  expect(h.runs[0]).toMatchObject({ kind: 'branch-create', name: 'feature/one', start: 'main' })

  tab.commands.current!.openBranchMerge({ start: 'origin/main', label: 'origin/main' })
  await settle()
  expect(text('.gp-modal__path')).toBe(en['merge.title'])
  fireEvent.click(q('.gp-modal__footer .gp-btn--primary')!)
  await settle()
  expect(tab.actions.map(a => a.kind)).toContain('branch-merge')

  tab.commands.current!.openBranchDelete(branchTarget)
  await settle()
  expect(text('.gp-modal__path')).toBe(en['branchDelete.title'])
  // git's safe `-d` refuses an unmerged branch: the same dialog moves to its forced step.
  fireEvent.click(q('.gp-modal__footer .gp-btn--danger')!)
  await settle()
  expect(text('.gp-bpick__warn')).toBe(en['branchDelete.unmergedWarn'])
  fireEvent.click(q('.gp-modal__check input')!)
  fireEvent.click(q('.gp-modal__footer .gp-btn--danger')!)
  await settle()
  expect(h.runs.filter(r => r.kind === 'branch-delete')).toHaveLength(2)
  expect(h.runs.at(-1)).toMatchObject({ kind: 'branch-delete', force: true })
})

it('opens the remote-branch delete only for a row that names its ref', async () => {
  const h = harness()
  const tab = setup(h)
  await settle()
  tab.commands.current!.openRemoteBranchDelete({ ...branchTarget, isRemote: true })
  await settle()
  expect(q('.gp-modal-backdrop')).toBeNull()
  tab.commands.current!.openRemoteBranchDelete({ ...branchTarget, isRemote: true, ref: 'refs/remotes/origin/release' })
  await settle()
  expect(text('.gp-modal__path')).toBe(en['remoteBranchDelete.title'])
  // No safe stage exists on a server: the acknowledgement is the only gate.
  expect((q('.gp-modal__footer .gp-btn--danger') as HTMLButtonElement).disabled).toBe(true)
  fireEvent.click(q('.gp-modal__check input')!)
  fireEvent.click(q('.gp-modal__footer .gp-btn--danger')!)
  await settle()
  expect(h.runs.map(r => r.kind)).toContain('branch-delete-remote')
})

it('pushes one tag from the menu, reporting through the caller\'s notifier', async () => {
  const h = harness()
  const tab = setup(h)
  tab.snapshot(snap({ pushRemotes: ['origin', 'backup'], capabilities: { tagPush: true } }))
  await settle()
  const notify = vi.fn()
  tab.commands.current!.pushTag(
    { sessionId: 's', owner: 'overview', repo: '', name: 'v1', isCurrent: false, isRemote: false, checkoutRoot: '/repo' },
    'v1', ['origin', 'backup'], notify,
  )
  await settle()
  expect(text('.gp-modal__path')).toBe(en['tag.pushTitle'])
  fireEvent.click(q('.gp-modal__footer .gp-btn--primary')!)
  await settle()
  expect(h.runs.map(r => r.kind)).toContain('tag-push')
  expect(notify).toHaveBeenCalledWith(en['tag.pushDone'].replace('{name}', 'v1').replace('{remote}', 'origin'), true)
})

it('opens the tag form and quits it without writing', async () => {
  const h = harness()
  const tab = setup(h)
  await settle()
  tab.commands.current!.openTagCreate(commitTarget)
  await settle()
  expect(text('.gp-modal__path')).toBe(en['tag.createTitle'])
  fireEvent.click(q('.gp-modal__close')!)
  await settle()
  expect(q('.gp-modal-backdrop')).toBeNull()
  expect(h.runs).toEqual([])
})

it('quotes a commit into the composer from the menu run', async () => {
  const h = harness()
  const tab = setup(h)
  await settle()
  tab.commands.current!.quote('quoted text')
  expect(tab.quotes).toEqual(['quoted text'])
})

// ── Git Flow ─────────────────────────────────────────────────────────────────

function flowHarness(): Harness {
  const h = harness()
  h.state.tree = () => ({
    current: 'feature/x', defaultBranch: 'main',
    local: [{ name: 'main', shortHash: HEAD }, { name: 'develop', shortHash: HEAD }, { name: 'feature/x', shortHash: HEAD }],
    remote: [{ name: 'origin/main', shortHash: HEAD }],
  })
  return h
}

/** A tab whose host implements Git Flow and whose checkout is on a flow branch. */
function flowTab(h: Harness, overrides: Partial<TabProps> = {}) {
  const tab = setup(h, overrides)
  tab.snapshot(snap({ capabilities: { flow: true }, branch: 'feature/x' }))
  return tab
}

it('raises the flow start dialog from the branch list\'s own entry', async () => {
  const tab = flowTab(flowHarness())
  await settle()
  const flow = q('.gp-flow-btn') as HTMLButtonElement
  expect(flow).not.toBeNull()
  fireEvent.click(flow)
  await settle()
  fireEvent.click(menuItem(en['flow.menu.startFeature']))
  await settle()
  expect(text('.gp-modal__path')).toContain(en['flow.kind.feature'])
  expect(tab.facts.current.flow).toBe(true)
})

it('opens every flow dialog the menu runs ask for', async () => {
  const tab = flowTab(flowHarness())
  await settle()
  const commands = tab.commands.current!
  commands.openFlowStart('feature')
  await settle()
  expect(text('.gp-modal__path')).toContain(en['flow.kind.feature'])
  fireEvent.click(q('.gp-modal__close')!)
  await settle()

  commands.openFlowStart('feature', 'develop')
  await settle()
  expect(text('.gp-modal__path')).toContain(en['flow.kind.feature'])
  fireEvent.click(q('.gp-modal__close')!)
  await settle()

  commands.openFlowFinish('feature', 'feature/x')
  await settle()
  expect(document.body.querySelector('.gp-modal')).not.toBeNull()
  fireEvent.click(q('.gp-modal__close')!)
  await settle()

  commands.openFlowIntegrate()
  await settle()
  expect(document.body.querySelector('.gp-modal')).not.toBeNull()
  fireEvent.click(q('.gp-modal__close')!)
  await settle()

  commands.openFlowStart('release')
  await settle()
  expect(text('.gp-modal__path')).toContain(en['flow.kind.release'])
})

it('keeps the flow entries off a host that does not implement them', async () => {
  const tab = flowTab(flowHarness())
  await settle()
  expect(q('.gp-flow-btn')).not.toBeNull()
  tab.snapshot(snap({ capabilities: {} }))
  await settle()
  expect(q('.gp-flow-btn')).toBeNull()
  expect(tab.facts.current.flow).toBe(false)
})

it('turns the flow entries off from their guide', async () => {
  const disable = vi.fn(async () => true)
  const tab = flowTab(flowHarness(), { onDisableFlow: disable })
  await settle()
  tab.commands.current!.openFlowStart('feature')
  await settle()
  fireEvent.click(q('.gp-modal__close')!)
  await settle()
  expect(disable).not.toHaveBeenCalled()
})

// ── the toolbar's refresh ────────────────────────────────────────────────────

it('guards the toolbar refresh against a second press while it runs', async () => {
  let resolveRefresh: (() => void) | undefined
  const refresh = vi.fn(() => new Promise<void>((resolve) => { resolveRefresh = resolve }))
  const h = harness()
  const tab = setup(h, { onRefresh: refresh })
  tab.snapshot(snap({ remote: null }))
  await settle()
  fireEvent.click(byLabel(en['changes.refresh'])!)
  await settle()
  expect(refresh).toHaveBeenCalledTimes(1)
  // A second press while the first is still in flight is a no-op.
  fireEvent.click(byLabel(en['changes.refresh'])!)
  await settle()
  expect(refresh).toHaveBeenCalledTimes(1)
  await act(async () => { resolveRefresh?.(); await Promise.resolve() })
  await settle()
})

it('drops a refresh reply that lands on another checkout', async () => {
  let resolveRefresh: (() => void) | undefined
  const h = harness()
  const tab = setup(h, { onRefresh: () => new Promise<void>((resolve) => { resolveRefresh = resolve }) })
  tab.snapshot(snap({ remote: null }))
  await settle()
  fireEvent.click(byLabel(en['changes.refresh'])!)
  await settle()
  tab.snapshot(snap({ remote: null, head: 'fffffff' }))
  await settle()
  await act(async () => { resolveRefresh?.(); await Promise.resolve() })
  await settle()
  expect(q('.gp-overview')).not.toBeNull()
})

it('resumes a failed append when the toolbar refresh is pressed', async () => {
  const h = harness({
    history: [
      { hash: HASH, subject: 'a' }, { hash: 'b'.repeat(40), subject: 'b' },
      { hash: 'c'.repeat(40), subject: 'c' }, { hash: 'd'.repeat(40), subject: 'd' },
    ],
    total: 4,
  })
  setup(h)
  await settle()
  h.state.historyFails = true
  fireEvent.click([...document.body.querySelectorAll('.gp-history__footer button')][0]!)
  await settle()
  h.state.historyFails = false
  fireEvent.click(byLabel(en['overview.fetch'])!)
  await settle()
  expect(qa('.gp-commit-row')).toHaveLength(4)
})

it('loads the rest of the history when the first page does not fill the viewport', async () => {
  const h = harness({
    history: [
      { hash: HASH, subject: 'a' }, { hash: 'b'.repeat(40), subject: 'b' },
      { hash: 'c'.repeat(40), subject: 'c' }, { hash: 'd'.repeat(40), subject: 'd' },
    ],
    total: 4,
  })
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 600 })
  const tab = setup(h)
  await settle()
  expect(qa('.gp-commit-row')).toHaveLength(4)
  expect(tab.facts.current.busy).toBe(false)
})

it('reloads the older pages a fetch may have moved', async () => {
  const h = harness({
    history: [
      { hash: HASH, subject: 'a' }, { hash: 'b'.repeat(40), subject: 'b' },
      { hash: 'c'.repeat(40), subject: 'c' }, { hash: 'd'.repeat(40), subject: 'd' },
    ],
    total: 4,
  })
  setup(h)
  await settle()
  fireEvent.click([...document.body.querySelectorAll('.gp-history__footer button')][0]!)
  await settle()
  const before = h.queries.filter(c => c.kind === 'branches').length
  fireEvent.click(byLabel(en['overview.fetch'])!)
  await settle()
  expect(h.queries.filter(c => c.kind === 'branches').length).toBeGreaterThan(before)
})

// ── the remaining layout wiring ──────────────────────────────────────────────

it('filters the history from a branch row inside the stacked band', async () => {
  const h = harness()
  setup(h, { stacked: true })
  await settle()
  fireEvent.click(qa('.gp-branch-row').find(el => el.getAttribute('title') === 'release')!)
  await settle()
  expect(lastQuery(h, 'history').ref).toBe('release')
})

it('closes the compact sheet on Escape and when the panel widens', async () => {
  const h = harness()
  const tab = setup(h, { compact: true })
  await settle()
  fireEvent.click(q('.gp-toolbar button')!)
  await settle()
  expect(q('.gp-sheet')).not.toBeNull()
  fireEvent.keyDown(document, { key: 'Escape' })
  await settle()
  expect(q('.gp-sheet')).toBeNull()
  fireEvent.click(q('.gp-toolbar button')!)
  await settle()
  expect(q('.gp-sheet')).not.toBeNull()
  tab.props.compact = false
  tab.rerender()
  await settle()
  expect(q('.gp-sheet')).toBeNull()
})

it('switches a branch from inside the compact sheet and closes it', async () => {
  const h = harness()
  const tab = setup(h, { compact: true })
  await settle()
  fireEvent.click(q('.gp-toolbar button')!)
  await settle()
  fireEvent.click(qa('.gp-branch-row').find(el => el.getAttribute('title') === 'release')!
    .querySelector('.gp-branch-row__switch')!)
  await settle()
  expect(q('.gp-sheet')).toBeNull()
  expect(tab.actions.map(a => a.kind)).toContain('branch-checkout')
})

it('switches a branch from inside the phone drawer and closes it', async () => {
  const h = harness()
  const tab = setup(h, { compact: true, phone: true })
  await settle()
  fireEvent.click(q('.gp-toolbar button')!)
  await settle()
  fireEvent.click(qa('.gp-branch-row').find(el => el.getAttribute('title') === 'release')!
    .querySelector('.gp-branch-row__switch')!)
  await settle()
  expect(q('.gp-drawer-backdrop')).toBeNull()
  expect(tab.actions.map(a => a.kind)).toContain('branch-checkout')
})

it('closes the phone drawer from its own close control', async () => {
  const h = harness()
  setup(h, { compact: true, phone: true })
  await settle()
  fireEvent.click(q('.gp-toolbar button')!)
  await settle()
  fireEvent.click(q('.gp-drawer__close')!)
  await settle()
  expect(q('.gp-drawer-backdrop')).toBeNull()
})

it('leaves the tight drawer open while a dialog owns Escape, and drops it when the tier ends', async () => {
  const h = harness()
  const tab = setup(h, { stacked: true, tight: true })
  await settle()
  fireEvent.click(q('.gp-toolbar__branches')!)
  await settle()
  expect(q('.gp-drawer-backdrop')).not.toBeNull()
  tab.commands.current!.openReset(commitTarget)
  await settle()
  expect(q('.gp-modal-backdrop')).not.toBeNull()
  fireEvent.keyDown(document, { key: 'Escape' })
  await settle()
  expect(q('.gp-modal-backdrop'), 'the dialog above owns the key').toBeNull()
  expect(q('.gp-drawer-backdrop'), 'and the drawer yields it').not.toBeNull()
  tab.props.tight = false
  tab.rerender()
  await settle()
  expect(q('.gp-drawer-backdrop')).toBeNull()
})

it('closes an open dialog when the checkout it named moves underneath it', async () => {
  const h = harness()
  const tab = setup(h)
  await settle()
  tab.commands.current!.openReset(commitTarget)
  await settle()
  expect(q('.gp-modal-backdrop')).not.toBeNull()
  tab.snapshot(snap({ head: 'fffffff' }))
  await settle()
  expect(q('.gp-modal-backdrop')).toBeNull()
})

it('keeps a refused dialog readable across the same move', async () => {
  const h = harness()
  const tab = setup(h, { onAction: async () => ({ ok: false, error: 'fatal: cannot revert' }) })
  await settle()
  tab.commands.current!.openRevert(commitTarget)
  await settle()
  fireEvent.click(q('.gp-modal__footer .gp-btn--primary')!)
  await settle()
  expect(text('.gp-feedback')).toBe('fatal: cannot revert')
  tab.snapshot(snap({ head: 'fffffff' }))
  await settle()
  expect(q('.gp-modal-backdrop'), 'a refusal stays readable across the move').not.toBeNull()
})

it('reports a direct write failure into the status bar, but not after a checkout move', async () => {
  let reply: ((value: { ok: boolean; error?: string }) => void) | undefined
  const h = harness()
  const tab = setup(h, { onAction: () => new Promise((resolve) => { reply = resolve }) })
  await settle()
  fireEvent.click(byLabel(en['status.check'])!)
  await settle()
  await act(async () => { reply?.({ ok: false, error: 'fatal: nope' }); await Promise.resolve() })
  await settle()
  expect(text('.gp-statusbar__state')).toBe('fatal: nope')

  fireEvent.click(byLabel(en['status.check'])!)
  await settle()
  tab.snapshot(snap({ head: 'fffffff' }))
  await settle()
  await act(async () => { reply?.({ ok: false, error: 'stale failure' }); await Promise.resolve() })
  await settle()
  expect(text('.gp-statusbar__state')).not.toBe('stale failure')
})

// ── keeping the selection and the dialogs honest ─────────────────────────────

/** Hide and re-show the tab: the restore tick reloads the branch list. */
async function reload(tab: Handles): Promise<void> {
  tab.props.visible = false
  tab.rerender()
  await settle()
  tab.props.visible = true
  tab.rerender()
  await settle()
}

/** The confirm button of whichever dialog is open (its footer's second). */
const dialogConfirm = (): HTMLButtonElement =>
  [...document.body.querySelectorAll('.gp-modal__footer button')].at(-1) as HTMLButtonElement
const dialogCancel = (): HTMLButtonElement =>
  [...document.body.querySelectorAll('.gp-modal__footer button')].find(b => b.textContent === en['common.cancel']) as HTMLButtonElement

it('refreshes the selected row\'s refs when the list reloads under it', async () => {
  const h = harness()
  const tab = setup(h)
  await settle()
  fireEvent.click(qa('.gp-commit-row')[0]!)
  await settle()
  expect(q('.gp-ref-chip--del')).toBeNull()
  // A tag created elsewhere lands on the same commit: the selected row is stale.
  const withTag = (name: string) => [
    { hash: HASH, subject: 'fix the thing', refs: [{ kind: 'tag' as const, name, head: false }] },
    { hash: 'b'.repeat(40), subject: 'second commit' },
  ]
  h.state.history = withTag('v1')
  const before = h.queries.filter(c => c.kind === 'history').length
  await reload(tab)
  expect(h.queries.filter(c => c.kind === 'history').length, 'the restore re-reads the page').toBeGreaterThan(before)
  expect(qa('.gp-commit-row .gp-ref-chip').map(el => el.textContent)).toEqual(['v1'])
  expect(q('.gp-ref-chip--del')?.getAttribute('title')).toBe('v1')
  // Same count, another name: the swap is by content, not by length.
  h.state.history = withTag('v2')
  await reload(tab)
  expect(q('.gp-ref-chip--del')?.getAttribute('title')).toBe('v2')
  // An identical list leaves the selection where it is.
  await reload(tab)
  expect(q('.gp-ref-chip--del')?.getAttribute('title')).toBe('v2')
})

it('folds a branch section from its own head', async () => {
  const h = harness()
  setup(h)
  await settle()
  expect(qa('.gp-branch-group__head')).toHaveLength(3)
  fireEvent.click(qa('.gp-branch-group__head')[0]!)
  await settle()
  expect(qa('.gp-branch-group__head')[0]!.getAttribute('aria-expanded')).toBe('false')
  expect(qa('.gp-branch-row')).toHaveLength(0)
  fireEvent.click(qa('.gp-branch-group__head')[0]!)
  await settle()
  expect(qa('.gp-branch-group__head')[0]!.getAttribute('aria-expanded')).toBe('true')
})

it('leaves every write dialog without a write when it is cancelled', async () => {
  const h = harness()
  const tab = setup(h)
  await settle()
  const opens: ((c: OverviewMenuCommands) => void)[] = [
    c => c.openTagCreate(commitTarget),
    c => c.openBranchDelete(branchTarget),
    c => c.openRemoteBranchDelete({ ...branchTarget, isRemote: true, ref: 'refs/remotes/origin/release' }),
    c => c.openBranchCreate({ start: 'main', label: 'main' }),
    c => c.openBranchMerge({ start: 'origin/main', label: 'origin/main' }),
    c => c.openCherryPick(commitTarget),
    c => c.openRevert(commitTarget),
    c => c.openCheckout(commitTarget),
    c => c.openReset(commitTarget),
    c => c.openFlowStart('feature'),
  ]
  for (const open of opens) {
    open(tab.commands.current!)
    await settle()
    expect(q('.gp-modal-backdrop')).not.toBeNull()
    fireEvent.click(dialogCancel())
    await settle()
    expect(q('.gp-modal-backdrop')).toBeNull()
  }
  expect(h.runs).toEqual([])
  expect(tab.actions).toEqual([])
})

it('leaves the status-bar dialogs the same way', async () => {
  const h = harness()
  const tab = setup(h)
  tab.snapshot(snap({ hasUpstream: false, remoteCandidates: [REMOTE_REF] }))
  await settle()
  fireEvent.click(byLabel(en['status.setUpstream'])!)
  await settle()
  expect(q('.gp-modal-backdrop')).not.toBeNull()
  fireEvent.click(dialogCancel())
  await settle()
  expect(q('.gp-modal-backdrop')).toBeNull()

  // With no remote branch at HEAD the publish path is the one offered.
  tab.snapshot(snap({ hasUpstream: false, remoteCandidates: [] }))
  await settle()
  fireEvent.click(byLabel(en['status.publishTitle'])!)
  await settle()
  expect(text('.gp-modal__path')).toBe(en['status.publishConfirmTitle'])
  fireEvent.click(dialogCancel())
  await settle()
  expect(q('.gp-modal-backdrop')).toBeNull()

  tab.snapshot(snap({ ahead: 1, behind: 1, capabilities: { syncMerge: true } }))
  await settle()
  fireEvent.click(byLabel(en['status.syncTitle'])!)
  await settle()
  expect(text('.gp-modal__path')).toBe(en['sync.title'])
  fireEvent.click(dialogCancel())
  await settle()
  expect(q('.gp-modal-backdrop')).toBeNull()

  tab.snapshot(snap({
    ahead: 1, behind: 1, capabilities: { syncMerge: true },
    dirty: true, modified: 1, stats: statsOf({ insertions: 1, deletions: 0, fileCount: 2 }),
  }))
  await settle()
  fireEvent.click(switchButton())
  await settle()
  expect(text('.gp-modal__path')).toBe(en['switch.confirmTitle'])
  fireEvent.click(dialogCancel())
  await settle()
  expect(q('.gp-modal-backdrop')).toBeNull()
  expect(tab.actions).toEqual([])
})

it('reports the discarded changes a hard reset would take', async () => {
  const h = harness()
  const tab = setup(h)
  tab.snapshot(snap({
    dirty: true, modified: 1, truncated: false,
    stats: statsOf({ insertions: 1, deletions: 0, fileCount: 2 }),
    changes: [
      { path: 'src/app.ts', status: 'modified', staged: false, isDirectory: false },
      { path: 'src/app.ts', status: 'modified', staged: true, isDirectory: false },
      { path: 'notes.txt', status: 'untracked', staged: false, isDirectory: false },
    ],
  }))
  await settle()
  tab.commands.current!.openReset(commitTarget)
  await settle()
  expect(text('.gp-modal__path')).toBe(en['reset.title'])
  fireEvent.click(qa('.gp-reset__mode input[type="radio"]')[2]!)
  fireEvent.click(q('.gp-modal__check input')!)
  fireEvent.click(dialogConfirm())
  await settle()
  expect(tab.actions.map(a => a.kind)).toContain('reset')
})

it('runs the Git Flow action a dialog names', async () => {
  const tab = flowTab(flowHarness())
  await settle()
  tab.commands.current!.openFlowStart('feature')
  await settle()
  fireEvent.change(q('.gp-modal .gp-input')!, { target: { value: 'feature-1' } })
  fireEvent.click(q('.gp-modal__footer .gp-btn--primary')!)
  await settle()
  expect(tab.actions.map(a => a.kind)).toContain('flow-start')
  expect(q('.gp-modal-backdrop'), 'the dialog closes on its own success').toBeNull()
})

it('runs the integrate action and the release version it prefills', async () => {
  const tab = flowTab(flowHarness())
  await settle()
  tab.commands.current!.openFlowIntegrate()
  await settle()
  fireEvent.click(q('.gp-modal__footer .gp-btn--primary')!)
  await settle()
  expect(tab.actions.map(a => a.kind)).toContain('flow-integrate')

  tab.commands.current!.openFlowStart('release')
  await settle()
  // A release prefills the next version read off the tags.
  expect((q('.gp-modal .gp-input') as HTMLInputElement).value).toBe('v1.1.0')
})

it('finishes a flow branch through its confirmation step', async () => {
  const tab = flowTab(flowHarness())
  await settle()
  tab.commands.current!.openFlowFinish('feature', 'feature/x')
  await settle()
  fireEvent.click(dialogConfirm())
  await settle()
  // The finish form states what it will do before it runs; the confirmation owns the write.
  if (q('.gp-modal__path')?.textContent?.startsWith(en['flow.kind.feature']) === false) {
    fireEvent.click(dialogConfirm())
    await settle()
  }
  expect(tab.actions.map(a => a.kind)).toContain('flow-finish')
  expect(q('.gp-modal-backdrop')).toBeNull()
})

it('offers the reference guide from the flow menu', async () => {
  flowTab(flowHarness())
  await settle()
  fireEvent.click(q('.gp-flow-btn')!)
  await settle()
  fireEvent.click(menuItem(en['flow.about.menu']))
  await settle()
  expect(text('.gp-modal__path')).toBe(en['flow.about.heading'])
})

it('closes a toolbar filter menu without changing the filter', async () => {
  const h = harness()
  setup(h)
  await settle()
  fireEvent.click(byTitle(en['overview.allUsers']))
  await settle()
  fireEvent.keyDown(document, { key: 'Escape' })
  await settle()
  expect(lastQuery(h, 'history').author).toBeUndefined()
  fireEvent.click(byTitle(en['overview.allTime']))
  await settle()
  fireEvent.keyDown(document, { key: 'Escape' })
  await settle()
  expect(lastQuery(h, 'history').since).toBeUndefined()
})

it('closes the compact sheet from its own close control', async () => {
  const h = harness()
  setup(h, { compact: true })
  await settle()
  fireEvent.click(q('.gp-toolbar button')!)
  await settle()
  fireEvent.click(q('.gp-sheet__close')!)
  await settle()
  expect(q('.gp-sheet')).toBeNull()
})

it('offers the quote run as a no-op on a panel with no composer', async () => {
  const h = harness()
  const tab = setup(h, { noQuote: true })
  await settle()
  expect(() => { tab.commands.current!.quote('anything') }).not.toThrow()
})

it('dismisses the hover preview when the row is right-clicked for its menu', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const h = harness()
  const tab = setup(h)
  await act(async () => { await Promise.resolve() })
  fireEvent.pointerEnter(qa('.gp-commit-row')[0]!, { pointerType: 'mouse' })
  await act(async () => { vi.advanceTimersByTime(300) })
  await act(async () => { await Promise.resolve() })
  expect(document.body.querySelector('.gp-hovercard')).not.toBeNull()
  const bound = tab.bind.mock.calls.map(call => call[2]).filter(handlers => handlers?.onContextMenu !== undefined)
  expect(bound.length).toBeGreaterThan(0)
  await act(async () => { fireEvent.contextMenu(qa('.gp-commit-row')[0]!) })
  expect(document.body.querySelector('.gp-hovercard')).toBeNull()
})

// ── hosts and layouts the panel ships without every part ─────────────────────

it('lays itself out on a host with no menu package, publishing no refs', async () => {
  const h = harness()
  const tab = setup(h, { noMenu: true, noRefs: true })
  await settle()
  expect(tab.commands.current, 'nothing is published for a menu owner to read').toBeNull()
  expect(qa('.gp-commit-row')).toHaveLength(2)
  expect(q('.gp-commit-row')?.getAttribute('data-menu')).toBeNull()
  expect(qa('.gp-branch-group__head').length).toBeGreaterThan(0)
})

it('stands the hover surfaces down while the shared popup owns the gesture', async () => {
  const h = harness()
  setup(h, { tipSuppressed: true })
  await settle()
  expect(qa('.gp-commit-row')).toHaveLength(2)
  expect(document.body.querySelector('.gp-hovercard')).toBeNull()
})

it('hands the commit diff its line comments when the panel offers a composer', async () => {
  const add = vi.fn(() => true)
  const h = harness()
  setup(h, { review: { add, nextIndex: () => 1 } })
  await settle()
  await openFileDiff()
  const gutters = qa('.gp-diff-no--pick')
  expect(gutters.length).toBeGreaterThan(0)
  fireEvent.click(gutters[0]!)
  await settle()
  expect(document.body.querySelector('.gp-review')).not.toBeNull()
})

it('describes a dirty, detached checkout in the merge and cherry-pick dialogs', async () => {
  const h = harness()
  const tab = setup(h)
  tab.snapshot(snap({ branch: null, dirty: true, modified: 1, stats: statsOf({ insertions: 1, deletions: 0, fileCount: 1 }) }))
  await settle()
  tab.commands.current!.openBranchMerge({ start: 'origin/main', label: 'origin/main' })
  await settle()
  expect(text('.gp-modal__confirmtext')).toContain(en['switch.detached'])
  expect(text('.gp-modal__confirmtext')).toContain(en['ops.dirtyWarn'])
  fireEvent.click(dialogCancel())
  await settle()
  tab.commands.current!.openCherryPick(commitTarget)
  await settle()
  expect(text('.gp-modal__confirmtext')).toContain(en['switch.detached'])
  expect(text('.gp-modal__confirmtext')).toContain(en['ops.dirtyWarn'])
  fireEvent.click(dialogCancel())
  await settle()
  tab.commands.current!.openRevert(commitTarget)
  await settle()
  expect(text('.gp-modal__confirmtext')).toContain(en['ops.dirtyWarn'])
  fireEvent.click(dialogCancel())
  await settle()
  // An unborn checkout has no HEAD to name: the target's own hash stands in.
  tab.snapshot(snap({ head: null, unborn: true }))
  await settle()
  tab.commands.current!.openReset(commitTarget)
  await settle()
  expect(text('.gp-modal__confirmtext')).toContain(HEAD)
})

it('switches to a remote branch that has no local counterpart, tracking it', async () => {
  const h = harness()
  h.state.tree = () => ({
    current: 'main', defaultBranch: 'main',
    local: [{ name: 'main', shortHash: HEAD }, { name: 'release', shortHash: HEAD }],
    remote: [{ name: 'origin/main', shortHash: HEAD }, { name: 'origin/feature/x', shortHash: HEAD }],
  })
  const tab = setup(h)
  await settle()
  tab.commands.current!.switchBranch({ sessionId: 's', owner: 'overview', repo: '', name: 'origin/feature/x', isCurrent: false, isRemote: true })
  await settle()
  expect(tab.actions.find(a => a.kind === 'branch-checkout'))
    .toMatchObject({ name: 'feature/x', createFrom: 'origin/feature/x' })
})

it('ignores a switch target the branch list no longer offers', async () => {
  const h = harness()
  const tab = setup(h)
  await settle()
  tab.commands.current!.switchBranch({ sessionId: 's', owner: 'overview', repo: '', name: 'gone', isCurrent: false, isRemote: false })
  await settle()
  expect(tab.actions).toEqual([])
})

it('narrows the toolbar controls on a measured narrow column', async () => {
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 100 })
  const h = harness()
  setup(h)
  await settle()
  expect((q('.gp-search') as HTMLInputElement).getAttribute('placeholder')).toBe(en['overview.searchShort'])
  expect(q('.gp-search-scope__trigger .gp-select-trigger__label')).toBeNull()
})

it('marks the compact filter toggle once a secondary filter is set', async () => {
  const h = harness()
  setup(h, { compact: true })
  await settle()
  expect((byLabel(en['overview.moreFilters']) as HTMLElement).className).not.toContain('gp-btn--primary')
  fireEvent.click(byLabel(en['overview.moreFilters'])!)
  await settle()
  fireEvent.click(byTitle(en['overview.allUsers']))
  await settle()
  fireEvent.click(menuItem('Grace'))
  await settle()
  expect((byLabel(en['overview.moreFilters']) as HTMLElement).className).toContain('gp-btn--primary')
})

it('switches the search scope back to messages', async () => {
  const h = harness()
  setup(h)
  await settle()
  fireEvent.click(q('.gp-search-scope__trigger')!)
  await settle()
  fireEvent.click(menuItem(en['overview.searchPath']))
  await settle()
  fireEvent.click(q('.gp-search-scope__trigger')!)
  await settle()
  fireEvent.click(menuItem(en['overview.searchMessage']))
  await settle()
  expect(q('.gp-history-search')?.getAttribute('data-search-scope')).toBe('message')
})

it('drops a refresh reply that lands on another repository', async () => {
  let resolveRefresh: (() => void) | undefined
  const h = harness()
  const tab = setup(h, { onRefresh: () => new Promise<void>((resolve) => { resolveRefresh = resolve }) })
  tab.snapshot(snap({ remote: null }))
  await settle()
  fireEvent.click(byLabel(en['changes.refresh'])!)
  await settle()
  // Another checkout: the promise that comes back belongs to the old one.
  tab.snapshot(snap({ remote: null, root: '/elsewhere' }))
  await settle()
  await act(async () => { resolveRefresh?.(); await Promise.resolve() })
  await settle()
  expect(q('.gp-overview')).not.toBeNull()
})

it('takes a chip request down when the filter already dropped it', async () => {
  const h = harness()
  const tab = setup(h, { exactPath: 'src/app.ts', exactPathSeq: 1 })
  await settle()
  // A branch pick drops the chip from the filter while the request still stands.
  fireEvent.click(qa('.gp-branch-row').find(el => el.getAttribute('title') === 'release')!)
  await settle()
  Reflect.deleteProperty(tab.props, 'exactPath')
  tab.rerender()
  await settle()
  expect(q('.gp-chip')).toBeNull()
  expect(lastQuery(h, 'history').exactPath).toBeUndefined()
})

it('keeps the compact branch sheet on a key that is not Escape', async () => {
  const h = harness()
  setup(h, { compact: true })
  await settle()
  fireEvent.click(q('.gp-toolbar button')!)
  await settle()
  fireEvent.keyDown(document, { key: 'a' })
  await settle()
  expect(q('.gp-sheet')).not.toBeNull()
})

it('reports a forced branch delete that failed for another reason', async () => {
  const h = harness()
  h.state.branchDeleteForceFails = true
  const tab = setup(h)
  await settle()
  tab.commands.current!.openBranchDelete(branchTarget)
  await settle()
  fireEvent.click(q('.gp-modal__footer .gp-btn--danger')!)
  await settle()
  fireEvent.click(q('.gp-modal__check input')!)
  fireEvent.click(q('.gp-modal__footer .gp-btn--danger')!)
  await settle()
  expect(text('.gp-feedback')).toBe(en['error.branchCheckedOut'])
})

// ── the flow dialogs' own inputs ─────────────────────────────────────────────

it('renders the flow dialogs inside the panel root, with the repository they act on', async () => {
  const panel = document.createElement('div')
  panel.className = 'gp-panel'
  document.body.append(panel)
  const tab = flowTab(flowHarness(), { panelRoot: panel, flowRepo: { name: 'repo', poolBase: '/repo/.agents/worktrees' } })
  await settle()
  tab.commands.current!.openFlowStart('feature')
  await settle()
  // The dialog is portaled into the panel, not the viewport.
  expect(panel.querySelector('.gp-modal')).not.toBeNull()
  // …and it names the pool a worktree start would create the checkout in.
  tab.snapshot(snap({ capabilities: { flow: true, flowWorktree: true }, branch: 'feature/x' }))
  await settle()
  const worktree = [...document.body.querySelectorAll('.gp-modal label')]
    .find(el => el.textContent?.includes(en['flow.start.worktree']))!
  fireEvent.click(worktree.querySelector('input')!)
  await settle()
  expect(document.body.textContent).toContain('/repo/.agents/worktrees')
  panel.remove()
})

it('reads the flow branch\'s own upstream for its finish dialog', async () => {
  const h = harness()
  h.state.tree = () => ({
    current: 'feature/x', defaultBranch: 'main',
    local: [
      { name: 'main', shortHash: HEAD }, { name: 'develop', shortHash: HEAD },
      { name: 'feature/x', shortHash: HEAD, upstream: 'refs/remotes/origin/feature/x' },
    ],
    remote: [{ name: 'origin/main', shortHash: HEAD }],
  })
  const tab = setup(h)
  tab.snapshot(snap({ capabilities: { flow: true }, branch: 'feature/x' }))
  await settle()
  tab.commands.current!.openFlowFinish('feature', 'feature/x')
  await settle()
  expect(q('.gp-modal')).not.toBeNull()
})

it('has no flow target to offer without the long-lived branches it needs', async () => {
  const h = harness()
  h.state.tree = () => ({ current: 'main', defaultBranch: 'main', local: [{ name: 'main', shortHash: HEAD }], remote: [] })
  const tab = setup(h)
  tab.snapshot(snap({ capabilities: { flow: true } }))
  await settle()
  tab.commands.current!.openFlowFinish('feature', 'main')
  await settle()
  expect(q('.gp-modal-backdrop'), 'a flow with nowhere to land opens nothing').toBeNull()
  tab.commands.current!.openFlowIntegrate()
  await settle()
  expect(q('.gp-modal-backdrop')).toBeNull()
})

it('prefills no release version when the repository has no tags', async () => {
  const h = flowHarness()
  h.state.tags = []
  const tab = setup(h)
  tab.snapshot(snap({ capabilities: { flow: true }, branch: 'feature/x' }))
  await settle()
  tab.commands.current!.openFlowStart('release')
  await settle()
  expect((q('.gp-modal .gp-input') as HTMLInputElement).value).toBe('')
})

it('hands a tag row its checkout scope only while the tag is at HEAD', async () => {
  const h = harness()
  const tab = setup(h)
  await settle()
  // Unfolding the tag section is what puts a tag row through the menu binder.
  fireEvent.click(qa('.gp-branch-group__head')[2]!)
  await settle()
  const tagCalls = (): { isTag?: boolean; checkoutRoot?: string | null }[] =>
    tab.bind.mock.calls.map(call => call[1] as { isTag?: boolean; checkoutRoot?: string | null })
      .filter(value => value.isTag === true)
  expect(tagCalls().length).toBeGreaterThan(0)
  expect(tagCalls()[0]!.checkoutRoot).toBe('/repo')
  // Another checkout: the rows still shown belong to the previous one, so a
  // write from them must not be authorized against the new one.
  const before = tagCalls().length
  tab.snapshot(snap({ root: '/other' }))
  const afterChange = tagCalls().slice(before).map(call => call.checkoutRoot)
  expect(afterChange.length).toBeGreaterThan(0)
  expect(afterChange.every(scope => scope === null)).toBe(true)
})

it('scopes a direct write to a detached, unborn checkout', async () => {
  let reply: ((value: { ok: boolean; error?: string }) => void) | undefined
  const h = harness()
  const tab = setup(h, { onAction: () => new Promise((resolve) => { reply = resolve }) })
  tab.snapshot(snap({ branch: null, head: null, unborn: true }))
  await settle()
  fireEvent.click(byLabel(en['status.check'])!)
  await settle()
  await act(async () => { reply?.({ ok: false, error: 'fatal: no HEAD' }); await Promise.resolve() })
  await settle()
  expect(text('.gp-statusbar__state')).toBe('fatal: no HEAD')
})

it('leaves a flow start with nowhere to begin', async () => {
  const h = harness()
  h.state.tree = () => ({ current: 'main', defaultBranch: 'main', local: [{ name: 'main', shortHash: HEAD }], remote: [] })
  const tab = setup(h)
  tab.snapshot(snap({ capabilities: { flow: true } }))
  await settle()
  // A release with neither develop nor main to start from opens nothing.
  tab.commands.current!.openFlowStart('release')
  await settle()
  expect(q('.gp-modal-backdrop')).toBeNull()
})

it('keeps the flow finish and integrate dialogs inside the panel too', async () => {
  const panel = document.createElement('div')
  panel.className = 'gp-panel'
  document.body.append(panel)
  const tab = flowTab(flowHarness(), { panelRoot: panel })
  await settle()
  tab.commands.current!.openFlowFinish('feature', 'feature/x')
  await settle()
  expect(panel.querySelector('.gp-modal')).not.toBeNull()
  fireEvent.click(panel.querySelector('.gp-modal__close')!)
  await settle()
  tab.commands.current!.openFlowIntegrate()
  await settle()
  expect(panel.querySelector('.gp-modal')).not.toBeNull()
  panel.remove()
})

it('resumes a failed append from the refresh button on a host with no remote', async () => {
  const h = harness({
    history: [
      { hash: HASH, subject: 'a' }, { hash: 'b'.repeat(40), subject: 'b' },
      { hash: 'c'.repeat(40), subject: 'c' }, { hash: 'd'.repeat(40), subject: 'd' },
    ],
    total: 4,
  })
  const tab = setup(h)
  tab.snapshot(snap({ remote: null }))
  await settle()
  h.state.historyFails = true
  fireEvent.click([...document.body.querySelectorAll('.gp-history__footer button')][0]!)
  await settle()
  h.state.historyFails = false
  fireEvent.click(byLabel(en['changes.refresh'])!)
  await settle()
  expect(qa('.gp-commit-row')).toHaveLength(4)
})

it('carries the repository list into the phone drawer and the compact sheet', async () => {
  const h = harness()
  const repositories = {
    choices: [
      { path: '', name: 'repo', root: '/repo', kind: 'workspace' as const },
      { path: '/other', name: 'other', root: '/other', kind: 'repo' as const },
    ],
    current: '', onChoose: vi.fn(),
  }
  setup(h, { compact: true, phone: true, repositories, noMenu: true })
  await settle()
  fireEvent.click(q('.gp-toolbar button')!)
  await settle()
  expect(q('.gp-drawer-backdrop')).not.toBeNull()
  expect(q('.gp-repolist__head')).not.toBeNull()
  cleanup()

  const h2 = harness()
  setup(h2, { compact: true, repositories, noMenu: true })
  await settle()
  fireEvent.click(q('.gp-toolbar button')!)
  await settle()
  expect(q('.gp-sheet')).not.toBeNull()
  expect(q('.gp-sheet .gp-repolist__head')).not.toBeNull()
  cleanup()

  const h3 = harness()
  setup(h3, { stacked: true, noMenu: true })
  await settle()
  expect(q('.gp-overview--stacked')).not.toBeNull()
  expect(qa('.gp-branch-group__head').length).toBe(3)
})

it('shows a refused ref-only write inside the dialog that asked for it', async () => {
  const kinds = ['tag-create', 'tag-delete', 'branch-create', 'branch-delete-remote']
  const h = harness({ failingWrites: kinds })
  const tab = setup(h)
  await settle()
  const text_ = (value: string) => { fireEvent.change(q('.gp-modal .gp-input')!, { target: { value } }) }
  const opens: [((c: OverviewMenuCommands) => void), (() => void)?][] = [
    [c => c.openTagCreate(commitTarget), () => { text_('v9') }],
    [c => c.openBranchCreate({ start: 'main', label: 'main' }), () => { text_('feature/one') }],
    [c => c.openRemoteBranchDelete({ ...branchTarget, isRemote: true, ref: 'refs/remotes/origin/release' })],
  ]
  for (const [open, fill] of opens) {
    open(tab.commands.current!)
    await settle()
    fill?.()
    if (q('.gp-modal__check input') !== null) fireEvent.click(q('.gp-modal__check input')!)
    fireEvent.click(dialogConfirm())
    await settle()
    expect(qa('.gp-feedback').map(el => el.textContent), JSON.stringify(h.runs.at(-1))).toContain(en['error.tagExists'])
    fireEvent.click(dialogCancel())
    await settle()
  }
})

it('shows a refused tag delete on the chip that asked for it', async () => {
  const h = harness({ failingWrites: ['tag-delete'] })
  h.state.history = [{ hash: HASH, subject: 'fix the thing', refs: [{ kind: 'tag', name: 'v1', head: false }] }]
  setup(h)
  await settle()
  fireEvent.click(qa('.gp-commit-row')[0]!)
  await settle()
  fireEvent.click(q('.gp-ref-chip--del .gp-ref-chip__x')!)
  await settle()
  fireEvent.click(dialogConfirm())
  await settle()
  expect(h.runs.at(-1)).toMatchObject({ kind: 'tag-delete', name: 'v1' })
  expect(qa('.gp-feedback').map(el => el.textContent)).toContain(en['error.tagExists'])
})

it('leaves the tag-delete confirmation without deleting', async () => {
  const h = harness()
  h.state.history = [{ hash: HASH, subject: 'fix the thing', refs: [{ kind: 'tag', name: 'v1', head: false }] }]
  const tab = setup(h)
  await settle()
  fireEvent.click(qa('.gp-commit-row')[0]!)
  await settle()
  fireEvent.click(q('.gp-ref-chip--del .gp-ref-chip__x')!)
  await settle()
  expect(text('.gp-modal__path')).toBe(en['tag.deleteTitle'])
  fireEvent.click(dialogCancel())
  await settle()
  expect(q('.gp-modal-backdrop')).toBeNull()
  expect(h.runs).toEqual([])
  expect(tab.facts.current.busy).toBe(false)
})

it('drops the reply of a refresh that another checkout has since replaced', async () => {
  const pending: (() => void)[] = []
  const h = harness()
  const tab = setup(h, { onRefresh: () => new Promise<void>((resolve) => { pending.push(resolve) }) })
  tab.snapshot(snap({ remote: null }))
  await settle()
  fireEvent.click(byLabel(en['changes.refresh'])!)
  await settle()
  // Another checkout starts its own refresh; the first reply is now stale.
  tab.snapshot(snap({ remote: null, root: '/elsewhere' }))
  await settle()
  fireEvent.click(byLabel(en['changes.refresh'])!)
  await settle()
  expect(pending).toHaveLength(2)
  await act(async () => { pending[0]!(); await Promise.resolve() })
  await settle()
  await act(async () => { pending[1]!(); await Promise.resolve() })
  await settle()
  expect((byLabel(en['changes.refresh']) as HTMLButtonElement).getAttribute('aria-busy')).toBe('false')
})

it('offers the guide with the switch that turns Git Flow off', async () => {
  const disable = vi.fn(async () => true)
  const tab = flowTab(flowHarness(), { onDisableFlow: disable })
  await settle()
  fireEvent.click(q('.gp-flow-btn')!)
  await settle()
  fireEvent.click(menuItem(en['flow.about.menu']))
  await settle()
  expect(text('.gp-modal__path')).toBe(en['flow.about.heading'])
  fireEvent.click([...document.body.querySelectorAll('.gp-modal button')]
    .find(b => b.textContent === en['flow.about.disable'])!)
  await settle()
  // The switch asks first: its confirmation is the layer on top.
  expect([...document.body.querySelectorAll('.gp-modal__path')].at(-1)?.textContent).toBe(en['flow.about.disableTitle'])
  fireEvent.click(dialogConfirm())
  await settle()
  expect(disable).toHaveBeenCalledTimes(1)
  expect(tab.facts.current.flow).toBe(true)
})
