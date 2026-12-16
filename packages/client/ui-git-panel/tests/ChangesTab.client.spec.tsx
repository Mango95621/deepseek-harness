// @vitest-environment jsdom
/**
 * The changes tab: the change list and its rows, the action bar, the commit
 * box and the write dialogs, in all three layouts. Driven through the real
 * component with a stub host: every assertion is either what the operator sees
 * or the action the gesture sends.
 *
 * Queries are gated on the query signal, so most specs mount the tab hidden
 * (deterministic, no controller); the specs that need the live signal bind a
 * stub client context, which is the same seam the registry suite uses.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ChangesTab } from '../src/client/ChangesTab.tsx'
import { diffSummary } from '../src/client/DiffView.tsx'
import { bindContext, disposeAll } from '../src/client/registry.ts'
import { rememberCommitMode } from '../src/client/commit-mode.ts'
import type { ClientCtx, GitPanelRemote } from '../src/client/rpc.ts'
import type { ActionReply } from '../src/client/op-runner.ts'
import type { ChangesMenuCommands, ChangesMenuFacts } from '../src/client/changes-menu.ts'
import type { GitAction, GitActionResult, GitChange, GitErrorCode, GitOpenFileResult, GitQueryRequest, GitQueryResponse, GitSnapshot, GitSnapshotResult, GitSuggestRequest, GitSuggestResult, GitVersionInfo, GitWriteFileResult, StashEntry } from '../src/client/types.ts'
import type { PanelMenu } from '../src/client/menu-bindings.ts'
import type { MenuTriggerHandlers } from '../src/client/menu-types.ts'
import { MENU_KIND } from '../src/client/menu-owners.ts'
import { en } from '../src/client/locales.ts'
import type { GitKey } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  disposeAll()
  // The clipboard and timer specs stub globals; a failed assertion must not
  // leave those stubs behind for the next spec in this file.
  vi.unstubAllGlobals()
  vi.useRealTimers()
  // The split commit button remembers its mode per session, in the tab's own
  // store; drop the choice so one spec cannot arm the next.
  rememberCommitMode(SESSION, 'commit')
  localStorage.clear()
  sessionStorage.clear()
})

const t = (key: GitKey, params?: Record<string, string | number>): string => {
  let s = en[key]
  for (const [name, value] of Object.entries(params ?? {})) s = s.replace(`{${name}}`, String(value))
  return s
}

const REMOTE = { name: 'origin', url: 'git@github.com:owner/repo.git', webUrl: 'https://github.com/owner/repo', host: 'github.com', hostKind: 'github' as const }

/** The session every spec mounts under, so state keyed by session id resets. */
const SESSION = 's1'

function change(overrides: Partial<GitChange> = {}): GitChange {
  return { path: 'src/a.ts', status: 'modified', staged: false, isDirectory: false, ...overrides }
}

const STAGED = change({ path: 'src/staged.ts', status: 'added', staged: true })
const MODIFIED = change({ path: 'src/mod.ts' })
const UNTRACKED = change({ path: 'src/new.ts', status: 'untracked' })

const EMPTY_STATS = {
  fileCount: 0, staged: 0, modified: 0, untracked: 0, insertions: 0, deletions: 0,
  lastChangeAt: null, headCommittedAt: null, partial: false,
}
const STATS = { ...EMPTY_STATS, fileCount: 3, staged: 1, modified: 1, untracked: 1, insertions: 5, deletions: 2 }

function snap(overrides: Partial<GitSnapshot> = {}): GitSnapshot {
  return {
    root: '/repo', checkedAt: 0, branch: 'main', head: 'abc1234', unborn: false, dirty: true,
    staged: 1, modified: 1, untracked: 1, ahead: 1, behind: 0, hasUpstream: true,
    remote: REMOTE, lastCommit: null, changes: [STAGED, MODIFIED, UNTRACKED],
    stats: STATS,
    truncated: false, refreshIntervalMs: 0, showInputPill: false,
    defaultDiffView: 'unified', graphStyle: 'parallel', fontDelta: 0, suggestEnabled: true, changesView: 'flat',
    ...overrides,
  }
}

const DIFF_TEXT = ['diff --git a/src/mod.ts b/src/mod.ts', '--- a/src/mod.ts', '+++ b/src/mod.ts', '@@ -1,1 +1,1 @@', '-old line', '+new line'].join('\n')

/** An AI-suggest answer the case names; the field is unused by the tab's callers. */
function suggestStub(answer: GitSuggestResult) {
  return vi.fn(async (_request: GitSuggestRequest): Promise<GitSuggestResult> => answer)
}

/** A query answer for one of the kinds the tab reads directly. */
function queryStub(answer: GitQueryResponse) {
  return vi.fn(async (_request: GitQueryRequest): Promise<GitQueryResponse> => answer)
}

/** The host face the tab reads directly (queries and AI suggest). */
function stubRemote(overrides: Partial<GitPanelRemote> = {}): GitPanelRemote {
  return {
    snapshot: async (): Promise<GitSnapshotResult> => ({ ok: true, value: snap() }),
    run: async (): Promise<GitActionResult> => ({ ok: true, snapshot: snap() }),
    query: queryStub({ ok: true, value: { kind: 'stash-list', entries: [] } }),
    suggest: suggestStub({ ok: true, value: { message: 'generated message' } }),
    version: async (): Promise<GitVersionInfo> => ({ current: '0.0.0', updateAvailable: false, checkedRemote: false }),
    openFile: async (): Promise<GitOpenFileResult> => ({ ok: true, absolutePath: '/repo/src/mod.ts' }),
    writeFile: async (): Promise<GitWriteFileResult> => ({ ok: false, error: { code: 'not-editable' } }),
    ...overrides,
  }
}

/** The panel's menu face; only the generic binder is read back. */
function panelMenuStub(bind: PanelMenu['bind']): PanelMenu {
  const none = (): MenuTriggerHandlers => ({})
  return { row: none, image: none, bind }
}

type Props = Parameters<typeof ChangesTab>[0]

function tab(overrides: Partial<Props> = {}, snapshot: GitSnapshot = snap()) {
  const onAction = overrides.onAction ?? vi.fn(async (): Promise<ActionReply> => ({ ok: true, snapshot }))
  const extras = {
    onRefresh: vi.fn(async () => {}),
    onSetFullChanges: vi.fn(async () => {}),
    onSetChangesView: vi.fn(async () => true),
    onAction,
  }
  const remote = overrides.remote ?? stubRemote()
  const view = render(<ChangesTab
    remote={remote} sessionId="s1" visible={false} snapshot={snapshot}
    compact={false} stacked={false} cramped={false} t={t}
    {...extras} {...overrides}
  />)
  const actions = (): GitAction[] => vi.mocked(onAction).mock.calls.map(call => call[0] as GitAction)
  const lastAction = (): GitAction => actions()[actions().length - 1] as GitAction
  /** Press by accessible name; the list and toolbar share several names. */
  const press = (name: string | RegExp, root: HTMLElement = document.body) => act(() => {
    fireEvent.click(within(root).getByRole('button', { name }))
  })
  return { ...view, remote, ...extras, actions, lastAction, press }
}

const groupRow = (label: string): HTMLElement => screen.getByText(new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')} \\(`))

/** The change row showing this file name, whatever group it sits in. */
const rowOf = (name: string): HTMLElement => screen.getByText(name).closest('.gp-file-row') as HTMLElement

/** Check one row's box; the group headers carry boxes of their own. */
function check(name: string): void {
  act(() => { fireEvent.click(within(rowOf(name)).getByRole('checkbox')) })
}

it('lists each group with its rows and the honest counts', () => {
  tab()
  expect(groupRow(en['changes.groupStaged']).textContent).toBe(`${en['changes.groupStaged']} (1)`)
  expect(screen.getByText('staged.ts')).toBeTruthy()
  expect(screen.getByText('mod.ts')).toBeTruthy()
  expect(screen.getByText('new.ts')).toBeTruthy()
  expect(screen.queryByText(en['changes.noChanges'])).toBeNull()
})

it('says so when the work tree is clean, keeping the group frame', () => {
  tab({}, snap({ changes: [], staged: 0, modified: 0, untracked: 0, stats: EMPTY_STATS }))
  expect(screen.getByText(en['changes.noChanges'])).toBeTruthy()
  expect(groupRow(en['changes.groupStaged']).textContent).toBe(`${en['changes.groupStaged']} (0)`)
})

it('stages the checked rows through the bar and the row itself', async () => {
  const view = tab()
  check('mod.ts')
  const stagePicked = screen.getByRole('button', { name: en['changes.stagePicked'] }) as HTMLButtonElement
  expect(stagePicked.disabled).toBe(false)
  await view.press(en['changes.stagePicked'])
  expect(view.lastAction()).toEqual({ kind: 'stage', paths: ['src/mod.ts'] })
  // The row's own control stages just that file.
  await view.press(en['changes.stage'], rowOf('mod.ts'))
  expect(view.lastAction()).toEqual({ kind: 'stage', paths: ['src/mod.ts'] })
})

it('runs the batch actions the bar offers', async () => {
  const view = tab()
  await view.press(en['changes.stageAll'])
  await view.press(en['changes.unstageAll'])
  await view.press(en['changes.discardAll'])
  expect(view.actions().map(a => a.kind)).toEqual(['stage-all', 'unstage-all'])
  // "Discard all" is destructive: it asks first.
  expect(screen.getByRole('dialog', { name: en['changes.discardAllTitle'] })).toBeTruthy()
})

it('discards one row on the second press of its own button', async () => {
  const view = tab()
  const row = screen.getByText('mod.ts').closest('.gp-file-row') as HTMLElement
  const discard = within(row).getByRole('button', { name: en['changes.discard'] })
  act(() => { fireEvent.click(discard) })
  // The first press only arms: the button now asks for the confirmation.
  const armed = within(row).getByRole('button', { name: en['changes.discardConfirm'] })
  act(() => { fireEvent.click(armed) })
  await waitFor(() => expect(view.lastAction()).toEqual({ kind: 'discard', paths: ['src/mod.ts'] }))
})

it('sends one push for a double press on the push control', async () => {
  const view = tab()
  const push = screen.getByRole('button', { name: en['status.pushTitle'] })
  act(() => { fireEvent.click(push); fireEvent.click(push) })
  await waitFor(() => expect(view.actions().filter(a => a.kind === 'push').length).toBe(1))
})

it('opens the sync confirmation for a diverged branch and pushes once the merge lands', async () => {
  const diverged = snap({ ahead: 2, behind: 1, capabilities: { syncMerge: true } })
  // The host answers the merge with the snapshot the merge produced: level with
  // the upstream and one commit to send.
  const onAction = vi.fn(async (action: GitAction): Promise<ActionReply> =>
    ({ ok: true, snapshot: action.kind === 'pull-merge' ? snap({ ahead: 1, behind: 0, capabilities: { syncMerge: true } }) : diverged }))
  const view = tab({ onAction }, diverged)
  await view.press(en['status.syncTitle'])
  const dialog = screen.getByRole('dialog', { name: en['sync.title'] })
  await act(async () => {
    fireEvent.click(within(dialog).getByRole('button', { name: en['sync.confirm'] }))
  })
  // Merge first, then the ordinary push the merge just made fast-forwardable.
  await waitFor(() => expect(view.actions().map(a => a.kind)).toEqual(['pull-merge', 'push']))
})


it('asks which remote to attach before setting the upstream', async () => {
  const view = tab({}, snap({ hasUpstream: false, ahead: 0, remoteCandidates: [REMOTE] }))
  await view.press(en['status.setUpstream'])
  expect(screen.getByRole('dialog').getAttribute('aria-label')).toBe(en['status.setUpstream'])
  expect(view.actions()).toEqual([])
})

it('publishes only after the modal confirms', async () => {
  const view = tab({}, snap({ hasUpstream: false, ahead: 0 }))
  await view.press(en['status.publishTitle'])
  const dialog = screen.getByRole('dialog')
  expect(dialog.getAttribute('aria-label')).toBe(en['status.publishConfirmTitle'])
  await act(async () => {
    fireEvent.click(within(dialog).getByRole('button', { name: en['status.publishConfirm'] }))
  })
  await waitFor(() => expect(view.actions().map(a => a.kind)).toContain('publish'))
})

it('offers a branch with nothing to push no remote write at all', () => {
  const view = tab({}, snap({ branch: null, hasUpstream: false, ahead: 0 }))
  expect(view.actions()).toEqual([])
  expect((screen.getByRole('button', { name: en['status.pushTitle'] }) as HTMLButtonElement).disabled).toBe(true)
})

it('surfaces a failed action and lets the reader dismiss it', async () => {
  const onAction = vi.fn(async (): Promise<ActionReply> => ({ ok: false, error: 'git said no' }))
  tab({ onAction })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: en['changes.stageAll'] })) })
  expect(screen.getByText('git said no')).toBeTruthy()
  act(() => { fireEvent.click(screen.getByRole('button', { name: en['common.close'] })) })
  expect(screen.queryByText('git said no')).toBeNull()
})

it('falls back to the generic sentence when a failure carries no text', async () => {
  const onAction = vi.fn(async (): Promise<ActionReply> => ({ ok: false }))
  tab({ onAction })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: en['changes.stageAll'] })) })
  expect(screen.getByText(en['error.generic'])).toBeTruthy()
})

it('reports a thrown action as its message', async () => {
  const onAction = vi.fn(async (): Promise<ActionReply> => { throw new Error('transport died') })
  tab({ onAction })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: en['changes.stageAll'] })) })
  expect(screen.getByText('transport died')).toBeTruthy()
})

it('writes the view switch through the settings write and rolls back a refused one', async () => {
  const onSetChangesView = vi.fn(async () => false)
  const view = tab({ onSetChangesView })
  const toggle = (): string => (view.container.querySelector('.gp-changes__viewbtn') as HTMLElement).getAttribute('data-view') ?? ''
  expect(toggle()).toBe('flat')
  await act(async () => { fireEvent.click(view.container.querySelector('.gp-changes__viewbtn') as Element) })
  expect(onSetChangesView).toHaveBeenCalledWith('tree')
  // The write did not land, so the switch falls back to what the snapshot says.
  await waitFor(() => expect(toggle()).toBe('flat'))
})

it('nests the rows under their directories in the tree view', () => {
  const view = tab({}, snap({ changesView: 'tree' }))
  const firstDir = view.container.querySelector('.gp-dir-row') as HTMLElement
  expect(firstDir).not.toBeNull()
  const before = view.container.querySelectorAll('.gp-file-row').length
  const toggle = firstDir.querySelector('.gp-dir-row__toggle') as Element
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  act(() => { fireEvent.click(toggle) })
  expect((view.container.querySelector('.gp-dir-row__toggle') as Element).getAttribute('aria-expanded')).toBe('false')
  expect(view.container.querySelectorAll('.gp-file-row').length).toBeLessThan(before)
})

it('discards a whole directory through its confirm dialog', async () => {
  const view = tab({}, snap({ changesView: 'tree' }))
  // The first directory holds only staged rows, which have nothing to discard.
  const discardLabel = en['changes.dirDiscard']
  const dir = [...view.container.querySelectorAll('.gp-dir-row')]
    .find(row => row.querySelector(`[aria-label="${discardLabel}"]`) !== null) as HTMLElement
  await view.press(en['changes.dirDiscard'], dir)
  const dialog = screen.getByRole('dialog')
  expect(dialog.getAttribute('aria-label')).toBe(t('changes.discardDirTitle', { name: 'src' }))
  await act(async () => {
    fireEvent.click(within(dialog).getByRole('button', { name: en['changes.discard'] }))
  })
  await waitFor(() => expect(view.lastAction()).toEqual({ kind: 'discard', paths: ['src/mod.ts'] }))
})

it('opens the stash dialog from the bar and pushes the typed message', async () => {
  const view = tab()
  await view.press(en['changes.stash'])
  const dialog = screen.getByRole('dialog', { name: en['stash.title'] })
  const field = within(dialog).getByRole('textbox')
  fireEvent.change(field, { target: { value: '  wip  ' } })
  await act(async () => {
    fireEvent.click(within(dialog).getByRole('button', { name: en['stash.save'] }))
  })
  await waitFor(() => expect(view.lastAction()).toEqual({ kind: 'stash-push', message: '  wip  ' }))
})

it('names why the list is incomplete, per host reason', () => {
  const captruncated = tab({}, snap({ truncated: true, truncatedReason: 'cap' }))
  expect(captruncated.container.querySelector('.gp-notice')?.textContent).toContain(t('changes.truncatedCap', { n: 3 }))
  cleanup()
  const lossy = tab({}, snap({ truncated: true, truncatedReason: 'lossy' }))
  expect(lossy.container.querySelector('.gp-notice')?.textContent).toContain(en['changes.truncatedLossy'])
  cleanup()
  const unknown = tab({}, snap({ truncated: true }))
  expect(unknown.container.querySelector('.gp-notice')?.textContent).toContain(en['changes.truncatedUnknown'])
})

it('banners a collapsed untracked list until the reader dismisses it', () => {
  const view = tab({}, snap({ untrackedCollapsed: true }))
  const notice = view.container.querySelector('.gp-notice') as HTMLElement
  expect(notice.textContent).toContain(en['changes.untrackedCollapsed'])
  expect(notice.getAttribute('role')).toBe('status')
  act(() => { fireEvent.click(within(notice).getByRole('button', { name: en['common.close'] })) })
  expect(view.container.querySelector('.gp-notice')).toBeNull()
})

it('expands the capped list and collapses it again', async () => {
  const onSetFullChanges = vi.fn(async () => {})
  const view = tab({ onSetFullChanges }, snap({ truncated: true }))
  const bar = view.container.querySelector('.gp-changes__expandbar') as HTMLElement
  expect(bar.textContent).toContain(en['changes.truncatedCap'].replace('{n}', '3'))
  await act(async () => {
    fireEvent.click(within(bar).getByRole('button', { name: en['changes.expandAll'] }))
  })
  expect(onSetFullChanges).toHaveBeenCalledWith(true)
  await waitFor(() => expect(view.container.querySelector('.gp-changes__expandbar')?.textContent).toContain(en['changes.expandedAll'].replace('{n}', '3')))
  await act(async () => {
    fireEvent.click(within(view.container.querySelector('.gp-changes__expandbar') as HTMLElement).getByRole('button', { name: en['changes.collapseList'] }))
  })
  expect(onSetFullChanges).toHaveBeenLastCalledWith(false)
  await waitFor(() => expect(view.container.querySelector('.gp-changes__expandbar')?.textContent).toContain(en['changes.truncatedCap'].replace('{n}', '3')))
})

it('keeps the expand bar honest when the expansion fails', async () => {
  const onSetFullChanges = vi.fn(async () => { throw new Error('no') })
  const view = tab({ onSetFullChanges }, snap({ truncated: true }))
  await act(async () => {
    fireEvent.click(within(view.container.querySelector('.gp-changes__expandbar') as HTMLElement).getByRole('button', { name: en['changes.expandAll'] }))
  })
  await waitFor(() => expect(screen.getByText(en['error.generic'])).toBeTruthy())
  expect(view.container.querySelector('.gp-changes__expandbar')?.textContent).toContain(en['changes.truncatedCap'].replace('{n}', '3'))
})

it('commits the typed draft and clears the box', async () => {
  const view = tab()
  const field = view.container.querySelector('.gp-commitbox__msg') as HTMLTextAreaElement
  fireEvent.change(field, { target: { value: '  fix the rows  ' } })
  await view.press(en['commit.commit'])
  expect(view.lastAction()).toEqual({ kind: 'commit', message: 'fix the rows' })
  await waitFor(() => expect((view.container.querySelector('.gp-commitbox__msg') as HTMLTextAreaElement).value).toBe(''))
})

it('scopes the commit to the checked rows', async () => {
  const view = tab()
  check('mod.ts')
  fireEvent.change(view.container.querySelector('.gp-commitbox__msg') as Element, { target: { value: 'msg' } })
  await view.press(en['commit.commit'])
  expect(view.lastAction()).toEqual({ kind: 'commit', message: 'msg', paths: ['src/mod.ts'] })
})

it('refuses an empty commit message', async () => {
  const view = tab()
  await act(async () => {
    fireEvent.click(view.container.querySelector('.gp-commit-split__main') as Element)
  })
  expect(view.actions()).toEqual([])
})

it('amends HEAD when the box is checked, prefilling the previous message once', async () => {
  const query = queryStub({ ok: true, value: { kind: 'last-commit-message', message: 'previous subject' } })
  const remote = stubRemote({ query })
  const view = tab({ remote })
  fireEvent.click(view.container.querySelector('.gp-commitbox__amend input') as Element)
  // The prefill reads the host; without the query signal it stays unfilled.
  expect((view.container.querySelector('.gp-commitbox__msg') as HTMLTextAreaElement).value).toBe('')
  fireEvent.change(view.container.querySelector('.gp-commitbox__msg') as Element, { target: { value: 'amend this' } })
  await view.press(en['commit.commit'])
  expect(view.lastAction()).toEqual({ kind: 'commit', message: 'amend this', amend: true })
})

it('arms the commit-and-push mode from the caret menu and chains the two writes', async () => {
  const view = tab()
  fireEvent.change(view.container.querySelector('.gp-commitbox__msg') as Element, { target: { value: 'msg' } })
  act(() => { fireEvent.click(view.container.querySelector('.gp-commit-split__caret') as Element) })
  const item = await screen.findByRole('menuitem', { name: new RegExp(en['commit.commitPush']) })
  await act(async () => { fireEvent.click(item) })
  await view.press(en['commit.commitPush'])
  await waitFor(() => expect(view.actions().map(a => a.kind)).toEqual(['commit', 'push']))
})

it('reports a skipped push half without unwinding the commit', async () => {
  const onAction = vi.fn(async (action: GitAction): Promise<ActionReply> => action.kind === 'commit'
    ? { ok: true, snapshot: snap({ hasUpstream: false, ahead: 1 }) }
    : { ok: true, snapshot: snap() })
  const view = tab({ onAction })
  fireEvent.change(view.container.querySelector('.gp-commitbox__msg') as Element, { target: { value: 'msg' } })
  act(() => { fireEvent.click(view.container.querySelector('.gp-commit-split__caret') as Element) })
  await act(async () => { fireEvent.click(await screen.findByRole('menuitem', { name: new RegExp(en['commit.commitPush']) })) })
  await view.press(en['commit.commitPush'])
  await waitFor(() => expect(view.container.textContent).toContain(t('commit.skipNoUpstream', { n: 1 })))
  expect(view.actions().map(a => a.kind)).toEqual(['commit'])
})

it('names the commit half when the push half is rejected after it landed', async () => {
  const onAction = vi.fn(async (action: GitAction): Promise<ActionReply> => action.kind === 'push'
    ? { ok: false, error: 'remote refused' }
    : { ok: true, snapshot: snap() })
  const view = tab({ onAction })
  fireEvent.change(view.container.querySelector('.gp-commitbox__msg') as Element, { target: { value: 'msg' } })
  act(() => { fireEvent.click(view.container.querySelector('.gp-commit-split__caret') as Element) })
  await act(async () => { fireEvent.click(await screen.findByRole('menuitem', { name: new RegExp(en['commit.commitPush']) })) })
  await view.press(en['commit.commitPush'])
  await waitFor(() => expect(view.container.textContent).toContain(t('commit.pushPartial', { reason: 'remote refused' })))
})

it('stops the chain when the commit half failed', async () => {
  const onAction = vi.fn(async (): Promise<ActionReply> => ({ ok: false, error: 'nothing staged' }))
  const view = tab({ onAction })
  fireEvent.change(view.container.querySelector('.gp-commitbox__msg') as Element, { target: { value: 'msg' } })
  act(() => { fireEvent.click(view.container.querySelector('.gp-commit-split__caret') as Element) })
  await act(async () => { fireEvent.click(await screen.findByRole('menuitem', { name: new RegExp(en['commit.commitPush']) })) })
  await view.press(en['commit.commitPush'])
  await waitFor(() => expect(screen.getByText('nothing staged')).toBeTruthy())
  expect(view.actions().map(a => a.kind)).toEqual(['commit'])
})

it('names the mode the button will run, and warns in the menu when the push cannot follow', () => {
  const view = tab({}, snap({ hasUpstream: false }))
  expect(view.container.querySelector('.gp-commit-split__main')?.textContent).toBe(en['commit.commit'])
  act(() => { fireEvent.click(view.container.querySelector('.gp-commit-split__caret') as Element) })
  expect(screen.getByText(en['commit.menuNoPush'])).toBeTruthy()
})

it('arms the plain commit row of the menu back from the chained one', async () => {
  const view = tab()
  act(() => { fireEvent.click(view.container.querySelector('.gp-commit-split__caret') as Element) })
  await act(async () => { fireEvent.click(await screen.findByRole('menuitem', { name: new RegExp(en['commit.commitPush']) })) })
  expect(view.container.querySelector('.gp-commit-split__main')?.textContent).toBe(en['commit.commitPush'])
  act(() => { fireEvent.click(view.container.querySelector('.gp-commit-split__caret') as Element) })
  await act(async () => { fireEvent.click(await screen.findByRole('menuitem', { name: new RegExp(`^${en['commit.commit']}$`) })) })
  // The primary button names the action a press will run, whichever row armed it.
  expect(view.container.querySelector('.gp-commit-split__main')?.textContent).toBe(en['commit.commit'])
})

it('writes the message the AI generated and reports the provider refusal', async () => {
  const suggest = suggestStub({ ok: false, error: { code: 'llm-unavailable' } })
  tab({ remote: stubRemote({ suggest }) })
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: en['commit.suggest'] }))
  })
  await waitFor(() => expect(screen.getByText(en['error.llmUnavailable'])).toBeTruthy())
})

it('fills the box from the AI and says when the diff was truncated', async () => {
  const suggest = suggestStub({ ok: true, value: { message: 'generated subject', truncated: true } })
  const view = tab({ remote: stubRemote({ suggest }) })
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: en['commit.suggest'] }))
  })
  await waitFor(() => expect((view.container.querySelector('.gp-commitbox__msg') as HTMLTextAreaElement).value).toBe('generated subject'))
  expect(screen.getByText(en['commit.suggestTruncated'])).toBeTruthy()
})

it('asks before overwriting an amend draft with a generated message', async () => {
  const suggest = suggestStub({ ok: true, value: { message: 'generated subject' } })
  const view = tab({ remote: stubRemote({ suggest }) })
  act(() => { fireEvent.click(view.container.querySelector('.gp-commitbox__amend input') as Element) })
  fireEvent.change(view.container.querySelector('.gp-commitbox__msg') as Element, { target: { value: 'my own draft' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: en['commit.suggest'] })) })
  expect(suggest).not.toHaveBeenCalled()
  expect(screen.getByText(en['commit.suggestOverwrite'])).toBeTruthy()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: en['commit.suggest'] })) })
  await waitFor(() => expect(suggest).toHaveBeenCalledTimes(1))
})

it('scopes the suggestion to the checked paths', async () => {
  const suggest = suggestStub({ ok: true, value: { message: 'm' } })
  tab({ remote: stubRemote({ suggest }) })
  check('mod.ts')
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: en['commit.suggest'] })) })
  await waitFor(() => expect(suggest).toHaveBeenCalledTimes(1))
  expect(suggest.mock.calls[0]?.[0]).toEqual({ sessionId: 's1', paths: ['src/mod.ts'] })
})

it('refuses to generate with nothing to read', () => {
  const view = tab({}, snap({ changes: [], staged: 0, modified: 0, untracked: 0 }))
  const button = screen.getByRole('button', { name: en['commit.suggest'] }) as HTMLButtonElement
  expect(button.disabled).toBe(true)
  expect(view.actions()).toEqual([])
})

it('hides the AI entry on a host that does not offer it', () => {
  tab({}, snap({ suggestEnabled: false }))
  expect(screen.queryByRole('button', { name: en['commit.suggest'] })).toBeNull()
})

it('commits and pushes from the accelerator, ignoring the keys it must not take', async () => {
  const view = tab()
  const root = view.container.querySelector('.gp-changes') as HTMLElement
  fireEvent.change(view.container.querySelector('.gp-commitbox__msg') as Element, { target: { value: 'msg' } })
  const chord = { key: 'k', code: 'KeyK', ctrlKey: true, altKey: true }
  fireEvent.keyDown(root, { ...chord, shiftKey: true })
  fireEvent.keyDown(root, { ...chord, repeat: true })
  expect(view.actions()).toEqual([])
  fireEvent.keyDown(root, chord)
  await waitFor(() => expect(view.actions().map(a => a.kind)).toEqual(['commit', 'push']))
})

it('leaves the accelerator to a field that takes typed text', () => {
  const view = tab()
  fireEvent.change(view.container.querySelector('.gp-commitbox__msg') as Element, { target: { value: 'msg' } })
  const root = view.container.querySelector('.gp-changes') as HTMLElement
  // A comment field elsewhere in the tab: the chord belongs to whatever is
  // being typed in, not to the commit button.
  const textarea = document.createElement('textarea')
  root.appendChild(textarea)
  fireEvent.keyDown(textarea, { key: 'k', code: 'KeyK', ctrlKey: true, altKey: true })
  expect(view.actions()).toEqual([])
})

it('folds the commit editor on a cramped panel and opens it on a tap', async () => {
  const view = tab({ cramped: true })
  expect(view.container.querySelector('.gp-commitbar')).not.toBeNull()
  expect(view.container.querySelector('.gp-commitbox')).toBeNull()
  await act(async () => {
    fireEvent.click(view.container.querySelector('.gp-commitbar__open') as Element)
  })
  expect(view.container.querySelector('.gp-commitbox')).not.toBeNull()
  await act(async () => {
    fireEvent.click(within(view.container.querySelector('.gp-commitbox') as HTMLElement).getByRole('button', { name: en['commit.collapse'] }))
  })
  expect(view.container.querySelector('.gp-commitbar')).not.toBeNull()
})

it('shows the first line of the draft on the folded bar and folds it again on an outside press', async () => {
  const show = tab({ cramped: true })
  await act(async () => { fireEvent.click(show.container.querySelector('.gp-commitbar__open') as Element) })
  const field = show.container.querySelector('.gp-commitbox__msg') as HTMLTextAreaElement
  fireEvent.change(field, { target: { value: 'first line\nsecond' } })
  act(() => { fireEvent.pointerDown(document.body) })
  await waitFor(() => expect(show.container.querySelector('.gp-commitbar__draft')?.textContent).toBe('first line'))
})

it('folds the editor as soon as the caret leaves it', async () => {
  const view = tab({ cramped: true })
  await act(async () => { fireEvent.click(view.container.querySelector('.gp-commitbar__open') as Element) })
  const field = view.container.querySelector('.gp-commitbox__msg') as HTMLTextAreaElement
  act(() => { field.focus() })
  expect(view.container.querySelector('.gp-commitbar')).toBeNull()
  // The caret is what holds it open; a press that takes the caret away folds it.
  act(() => { fireEvent.pointerDown(document.body) })
  act(() => { field.blur() })
  await waitFor(() => expect(view.container.querySelector('.gp-commitbar')).not.toBeNull())
})

it('generates from the folded bar in one tap, opening the editor first', async () => {
  const suggest = suggestStub({ ok: true, value: { message: 'from the bar' } })
  const view = tab({ cramped: true, remote: stubRemote({ suggest }) })
  await act(async () => {
    fireEvent.click(within(view.container.querySelector('.gp-commitbar') as HTMLElement).getByRole('button', { name: en['commit.suggest'] }))
  })
  expect(view.container.querySelector('.gp-commitbox')).not.toBeNull()
  await waitFor(() => expect((view.container.querySelector('.gp-commitbox__msg') as HTMLTextAreaElement).value).toBe('from the bar'))
})

it('lays the stacked layout out as two bands with a divider between them', () => {
  const view = tab({ stacked: true })
  expect(view.container.querySelector('.gp-changes--stacked')).not.toBeNull()
  const divider = view.container.querySelector('.gp-resizer--row') as HTMLElement
  expect(divider.getAttribute('aria-orientation')).toBe('horizontal')
  expect(view.container.querySelector('.gp-changes__left')).not.toBeNull()
  expect(view.container.querySelector('.gp-changes__right')).not.toBeNull()
})

it('drills from the list into the diff and back in the compact layout', async () => {
  const view = tab({ compact: true })
  expect(view.container.querySelector('.gp-changes__left')).not.toBeNull()
  act(() => { fireEvent.click(screen.getByText('mod.ts')) })
  expect(view.container.querySelector('.gp-changes__right')).not.toBeNull()
  expect(view.container.querySelector('.gp-changes__left')).toBeNull()
  await view.press(en['changes.backToList'])
  expect(view.container.querySelector('.gp-changes__left')).not.toBeNull()
})

it('offers no side-by-side view on a compact panel', () => {
  const view = tab({ compact: true })
  act(() => { fireEvent.click(screen.getByText('mod.ts')) })
  expect(within(view.container).queryByRole('button', { name: en['diff.toSplit'] })).toBeNull()
  expect(within(view.container).getByRole('button', { name: en['diff.before'] })).toBeTruthy()
})

it('shows the docked repository list only when the panel supplies one', () => {
  const host = { choices: [{ path: '', name: 'repo', root: '/repo', kind: 'workspace' }, { path: '/other', name: 'other', root: '/other', kind: 'repo' }], current: '', onChoose: () => {} }
  const view = tab({ repositories: host as NonNullable<Props['repositories']> })
  expect(view.container.querySelector('.gp-repolist')).not.toBeNull()
  cleanup()
  const without = tab()
  expect(without.container.querySelector('.gp-repolist')).toBeNull()
})

it('publishes the runs, facts and picks the menu owner reads', async () => {
  const menuCommandsRef = { current: null } as { current: ChangesMenuCommands | null }
  const menuFactsRef = { current: { busy: false } } as { current: ChangesMenuFacts }
  const menuPickRef = { current: new Set<string>() } as { current: ReadonlySet<string> }
  const view = tab({ menuCommandsRef, menuFactsRef, menuPickRef })
  expect(menuFactsRef.current.busy).toBe(false)
  check('mod.ts')
  expect([...menuPickRef.current]).toEqual(['src/mod.ts:w'])
  await act(async () => { menuCommandsRef.current?.stage(['src/a.ts'], false) })
  expect(view.lastAction()).toEqual({ kind: 'stage', paths: ['src/a.ts'] })
  await act(async () => { menuCommandsRef.current?.stage(['src/a.ts'], true) })
  expect(view.lastAction()).toEqual({ kind: 'unstage', paths: ['src/a.ts'] })
  act(() => { menuCommandsRef.current?.openDiff('src/a.ts', true) })
  expect(screen.getByText('mod.ts')).toBeTruthy()
})

it('opens the batch-discard dialog from a menu entry, but never over an empty pick', async () => {
  const menuCommandsRef = { current: null } as { current: ChangesMenuCommands | null }
  tab({ menuCommandsRef })
  await act(async () => { menuCommandsRef.current?.openDiscard([]) })
  expect(screen.queryByRole('dialog')).toBeNull()
  await act(async () => { menuCommandsRef.current?.openDiscard(['src/mod.ts', 'src/a.ts']) })
  const dialog = screen.getByRole('dialog')
  expect(dialog.textContent).toContain(en['changes.discardPickedBody'].replace('{count}', '2'))
})

it('binds the row, directory and stash menus through the panel menu', () => {
  const bind = vi.fn((): MenuTriggerHandlers => ({}))
  const panelMenu = panelMenuStub(bind)
  const view = tab({ panelMenu }, snap({ changesView: 'tree' }))
  expect(bind).toHaveBeenCalled()
  expect(view.container.querySelector('.gp-changes__vrow')).not.toBeNull()
})

// ── the live query signal: the stash stack, the diff, the amend prefill ────

/** The client context the registry binds; only the connection is read back. */
function liveContext(remote: GitPanelRemote): ClientCtx {
  const call = async (_channel: string, endpoint: string): Promise<unknown> => {
    if (endpoint === 'dbGitPanel/snapshot') {
      return { ok: true, value: { ok: true, value: { root: '/repo', checkedAt: 1, stateFingerprint: 'same', refreshIntervalMs: 300_000, changes: [] } } }
    }
    return { ok: true, value: await remote.query({ sessionId: 's1', query: { kind: 'stash-list' } }) }
  }
  return {
    get: () => ({ rpc: { call } }),
    effect: () => {}, on: () => {}, inject: () => {},
    locale: { register: () => {}, bind: () => (key: string) => key },
    slots: { inject: () => undefined, register: () => undefined },
  } as ClientCtx
}

const STASHES: readonly StashEntry[] = [
  { index: 0, sha: 'aaa1111', message: 'WIP on main', branch: 'main', relTime: '2m ago' },
  { index: 1, sha: 'bbb2222', message: 'older', branch: null, relTime: '' },
]

/** Answers every query a ready tab makes: the stash stack, the amend prefill
 * and the picked file's diff. */
function liveQuery(request: GitQueryRequest): Promise<GitQueryResponse> {
  if (request.query.kind === 'stash-list') return Promise.resolve({ ok: true, value: { kind: 'stash-list', entries: STASHES } })
  if (request.query.kind === 'last-commit-message') return Promise.resolve({ ok: true, value: { kind: 'last-commit-message', message: 'previous subject' } })
  if (request.query.kind !== 'diff') throw new Error(`this spec scripts no ${request.query.kind} query`)
  return Promise.resolve({ ok: true, value: { kind: 'diff', path: request.query.path, text: DIFF_TEXT, newLines: 2 } })
}

/** A host that answers every query the tab makes while its signal is ready. */
function liveRemote(overrides: Partial<GitPanelRemote> = {}): GitPanelRemote {
  return stubRemote({ query: vi.fn(liveQuery), ...overrides })
}

/** Mounts the tab against a bound context, so the query signal turns ready. */
async function liveTab(overrides: Partial<Props> = {}, snapshot: GitSnapshot = snap()) {
  const remote = overrides.remote ?? liveRemote()
  bindContext(liveContext(remote))
  const view = tab({ remote, visible: true, ...overrides }, snapshot)
  await waitFor(() => expect(view.container.querySelector('.gp-stash')).not.toBeNull())
  return view
}

it('loads the stash stack and runs apply, pop and drop on its entries', async () => {
  const view = await liveTab()
  const section = view.container.querySelector('.gp-stash') as HTMLElement
  act(() => { fireEvent.click(within(section).getByText(new RegExp(en['stash.section']))) })
  const rows = view.container.querySelectorAll('.gp-stash-row')
  expect(rows.length).toBe(2)
  await act(async () => { fireEvent.click(within(rows[0] as HTMLElement).getByRole('button', { name: en['stash.apply'] })) })
  await waitFor(() => expect(view.lastAction()).toEqual({ kind: 'stash-apply', index: 0, sha: 'aaa1111' }))
  await act(async () => { fireEvent.click(within(rows[0] as HTMLElement).getByRole('button', { name: en['stash.pop'] })) })
  await waitFor(() => expect(view.lastAction()).toEqual({ kind: 'stash-pop', index: 0, sha: 'aaa1111' }))
  await act(async () => { fireEvent.click(within(rows[0] as HTMLElement).getByRole('button', { name: en['stash.drop'] })) })
  const dialog = screen.getByRole('dialog', { name: en['stash.dropTitle'] })
  await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: en['stash.drop'] })) })
  await waitFor(() => expect(view.lastAction()).toEqual({ kind: 'stash-drop', index: 0, sha: 'aaa1111' }))
})

it('folds the stash section away again', async () => {
  const view = await liveTab()
  const head = view.container.querySelector('.gp-stash .gp-group-head') as HTMLElement
  act(() => { fireEvent.click(head) })
  expect(view.container.querySelectorAll('.gp-stash-row').length).toBe(2)
  act(() => { fireEvent.click(head) })
  expect(view.container.querySelectorAll('.gp-stash-row').length).toBe(0)
})

it('runs the stash half of the menu commands by sha', async () => {
  const menuCommandsRef = { current: null } as { current: ChangesMenuCommands | null }
  const view = await liveTab({ menuCommandsRef })
  await act(async () => { menuCommandsRef.current?.stashApply('aaa1111') })
  await waitFor(() => expect(view.lastAction()).toEqual({ kind: 'stash-apply', index: 0, sha: 'aaa1111' }))
  await act(async () => { menuCommandsRef.current?.stashPop('bbb2222') })
  await waitFor(() => expect(view.lastAction()).toEqual({ kind: 'stash-pop', index: 1, sha: 'bbb2222' }))
  await act(async () => { menuCommandsRef.current?.openStashDrop('bbb2222', 'older') })
  expect(screen.getByRole('dialog', { name: en['stash.dropTitle'] })).toBeTruthy()
  act(() => { fireEvent.click(screen.getByRole('button', { name: en['common.cancel'] })) })
  expect(screen.queryByRole('dialog')).toBeNull()
  // A sha the stack no longer holds is dropped, not retargeted.
  await act(async () => { menuCommandsRef.current?.stashApply('gone') })
  expect(view.actions().length).toBe(2)
  await act(async () => { menuCommandsRef.current?.openStashDrop('gone', '') })
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('shows the picked file diff and its header controls', async () => {
  const view = await liveTab()
  await act(async () => { fireEvent.click(screen.getByText('mod.ts')) })
  await waitFor(() => expect(view.container.textContent).toContain('new line'))
  expect((view.container.querySelector('.gp-diff__path') as HTMLElement).getAttribute('aria-label'))
    .toBe(`${en['files.copyPath']} src/mod.ts`)
  // The header reports the counts of the diff on screen (the stats bar above
  // the list counts the work tree, not this file).
  const toolbar = view.container.querySelector('.gp-diff__toolbar') as HTMLElement
  expect(toolbar.querySelector('.gp-stats__add')?.textContent).toBe(`+${diffSummary(DIFF_TEXT).add}`)
  await act(async () => {
    fireEvent.click(within(view.container.querySelector('.gp-diff__toolbar') as HTMLElement).getByRole('button', { name: en['diff.expandAll'] }))
  })
  await waitFor(() => expect(view.container.querySelector('.gp-diff__expand')?.getAttribute('aria-pressed')).toBe('true'))
})

it('offers the platform review tab for the picked file', async () => {
  const onOpenReviewView = vi.fn()
  const view = await liveTab({ onOpenReviewView, review: { add: () => true, nextIndex: () => 1 } })
  await act(async () => { fireEvent.click(screen.getByText('mod.ts')) })
  await waitFor(() => expect(view.container.querySelector('.gp-diff__review-btn')).not.toBeNull())
  act(() => { fireEvent.click(view.container.querySelector('.gp-diff__review-btn') as Element) })
  expect(onOpenReviewView).toHaveBeenCalledWith('src/mod.ts')
})

it('prefills the amend box from the last commit', async () => {
  const view = await liveTab()
  act(() => { fireEvent.click(view.container.querySelector('.gp-commitbox__amend input') as Element) })
  await waitFor(() => expect((view.container.querySelector('.gp-commitbox__msg') as HTMLTextAreaElement).value).toBe('previous subject'))
})

it('reports a failed stash read through the tab error banner', async () => {
  const remote = liveRemote({ query: queryStub({ ok: false, error: { code: 'timeout' } }) })
  bindContext(liveContext(remote))
  const view = tab({ remote, visible: true })
  await waitFor(() => expect(view.container.textContent).toContain(en['error.generic']))
})

it('places the two-press confirmation in the panel while the query surface is live', async () => {
  await liveTab()
  const row = rowOf('mod.ts')
  act(() => { fireEvent.click(within(row).getByRole('button', { name: en['changes.discard'] })) })
  await waitFor(() => expect(document.querySelector('.gp-tip')?.textContent).toBe(en['changes.discardTipArmed']))
})

// ── guards the disabled button cannot express, and the dialogs' own exits ──

it('refuses a write while another one is in flight', async () => {
  let release = (): void => {}
  const onAction = vi.fn(() => new Promise<ActionReply>((resolve) => { release = () => resolve({ ok: true, snapshot: snap() }) }))
  const menuCommandsRef = { current: null } as { current: ChangesMenuCommands | null }
  const menuFactsRef = { current: { busy: false } } as { current: ChangesMenuFacts }
  const view = tab({ onAction, menuCommandsRef, menuFactsRef })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: en['changes.stageAll'] })) })
  expect(menuFactsRef.current.busy).toBe(true)
  // The panel menu is not gated by the bar's disabled buttons, so the run
  // itself has to refuse the second write.
  await act(async () => { menuCommandsRef.current?.stage(['src/a.ts'], false) })
  expect(view.actions().length).toBe(1)
  await act(async () => { release(); await Promise.resolve() })
  await waitFor(() => expect(menuFactsRef.current.busy).toBe(false))
})

it('expands a capped list and reports the whole list as loaded', async () => {
  const view = tab({}, snap({ truncated: true }))
  const bar = view.container.querySelector('.gp-changes__expandbar') as HTMLElement
  await act(async () => { fireEvent.click(within(bar).getByRole('button', { name: en['changes.expandAll'] })) })
  expect(view.onSetFullChanges).toHaveBeenCalledWith(true)
  await waitFor(() => expect(view.container.textContent).toContain(t('changes.expandedAll', { n: 3 })))
})

it('sorts each list by path, so the rows read in one order', () => {
  const view = tab({}, snap({ changes: [change({ path: 'src/b.ts' }), change({ path: 'src/a.ts' }), change({ path: 'src/s.ts', staged: true })] }))
  const names = [...view.container.querySelectorAll('.gp-changes__list .gp-file-row .gp-tree-name')].map(n => n.firstChild?.textContent)
  expect(names).toEqual(['s.ts', 'a.ts', 'b.ts'])
})

it('drops a pick whose row left the work tree', () => {
  const view = tab()
  check('mod.ts')
  expect((screen.getByRole('button', { name: en['changes.stagePicked'] }) as HTMLButtonElement).disabled).toBe(false)
  view.rerender(<ChangesTab
    remote={view.remote} sessionId={SESSION} visible={false} snapshot={snap({ changes: [STAGED, UNTRACKED] })}
    compact={false} stacked={false} cramped={false} t={t}
    onAction={view.onAction} onRefresh={view.onRefresh} onSetFullChanges={view.onSetFullChanges}
    onSetChangesView={view.onSetChangesView}
  />)
  expect((screen.getByRole('button', { name: en['changes.stagePicked'] }) as HTMLButtonElement).disabled).toBe(true)
})

it('unchecks a picked row, folds a group and refolds a directory', () => {
  const view = tab({}, snap({ changesView: 'tree' }))
  check('mod.ts')
  check('mod.ts')
  expect((screen.getByRole('button', { name: en['changes.stagePicked'] }) as HTMLButtonElement).disabled).toBe(true)
  const head = groupRow(en['changes.groupUnstaged']).closest('.gp-group-head') as HTMLElement
  act(() => { fireEvent.click(head) })
  expect(view.container.querySelectorAll('.gp-file-row').length).toBeLessThan(3)
  act(() => { fireEvent.click(head) })
  expect(view.container.querySelectorAll('.gp-file-row').length).toBe(3)
  const toggle = view.container.querySelectorAll('.gp-dir-row__toggle')[1] as Element
  act(() => { fireEvent.click(toggle) })
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  act(() => { fireEvent.click(toggle) })
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
})

it('closes each write dialog from its own exit', async () => {
  const view = tab()
  const cancel = (): void => {
    act(() => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: en['common.cancel'] })) })
    expect(screen.queryByRole('dialog')).toBeNull()
  }
  await view.press(en['changes.stash'])
  cancel()

  check('mod.ts')
  await view.press(en['changes.discardPicked'])
  cancel()

  await view.press(en['changes.discardAll'])
  cancel()

  cleanup()
  const tree = tab({}, snap({ changesView: 'tree' }))
  const discardLabel = en['changes.dirDiscard']
  const dir = [...tree.container.querySelectorAll('.gp-dir-row')]
    .find(row => row.querySelector(`[aria-label="${discardLabel}"]`) !== null) as HTMLElement
  await tree.press(en['changes.dirDiscard'], dir)
  cancel()
})

it('closes the remote dialogs from their own exits', async () => {
  const diverged = tab({}, snap({ ahead: 2, behind: 1, capabilities: { syncMerge: true } }))
  await diverged.press(en['status.syncTitle'])
  act(() => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: en['common.cancel'] })) })
  expect(screen.queryByRole('dialog')).toBeNull()
  cleanup()
  const publish = tab({}, snap({ hasUpstream: false, ahead: 0 }))
  await publish.press(en['status.publishTitle'])
  act(() => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: en['common.cancel'] })) })
  expect(screen.queryByRole('dialog')).toBeNull()
  cleanup()
  const upstream = tab({}, snap({ hasUpstream: false, ahead: 0, remoteCandidates: [REMOTE] }))
  await upstream.press(en['status.setUpstream'])
  act(() => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: en['common.cancel'] })) })
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('closes the directory discard when its rows all leave the work tree', async () => {
  const view = tab({}, snap({ changesView: 'tree' }))
  const discardLabel = en['changes.dirDiscard']
  const dir = [...view.container.querySelectorAll('.gp-dir-row')]
    .find(row => row.querySelector(`[aria-label="${discardLabel}"]`) !== null) as HTMLElement
  await view.press(en['changes.dirDiscard'], dir)
  expect(screen.getByRole('dialog')).toBeTruthy()
  view.rerender(<ChangesTab
    remote={view.remote} sessionId={SESSION} visible={false} snapshot={snap({ changes: [STAGED, UNTRACKED], changesView: 'tree' })}
    compact={false} stacked={false} cramped={false} t={t}
    onAction={view.onAction} onRefresh={view.onRefresh} onSetFullChanges={view.onSetFullChanges}
    onSetChangesView={view.onSetChangesView}
  />)
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
})

it('maps every suggest failure the host can report', async () => {
  const cases: Array<[GitErrorCode, string | undefined, string]> = [
    ['empty-diff', undefined, en['error.emptyDiff']],
    ['suggest-disabled', undefined, en['error.suggestDisabled']],
    ['suggest-prompt-invalid', undefined, t('error.suggestPromptInvalid', { max: 16 })],
    ['llm-error', undefined, en['error.llmFailed']],
    ['llm-output', 'provider said no', `${en['error.llmFailed']}: provider said no`],
    ['timeout', 'slow', 'slow'],
    ['git-error', undefined, en['error.generic']],
  ]
  for (const [code, detail, expected] of cases) {
    const suggest = suggestStub({ ok: false, error: { code, ...(detail === undefined ? {} : { message: detail }) } })
    const view = tab({ remote: stubRemote({ suggest }) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: en['commit.suggest'] })) })
    await waitFor(() => expect(view.container.textContent).toContain(expected))
    cleanup()
  }
})

it('reports a suggest that threw as its message', async () => {
  const suggest = vi.fn(async (_request: GitSuggestRequest): Promise<GitSuggestResult> => { throw new Error('socket closed') })
  const view = tab({ remote: stubRemote({ suggest }) })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: en['commit.suggest'] })) })
  await waitFor(() => expect(view.container.textContent).toContain('socket closed'))
})

it('stages a whole directory from its own row', async () => {
  const view = tab({}, snap({ changesView: 'tree' }))
  // The first directory holds the staged side, whose action puts rows back in
  // the index rather than adding them to it.
  await view.press(en['changes.dirUnstage'], view.container.querySelector('.gp-dir-row') as HTMLElement)
  expect(view.lastAction()).toEqual({ kind: 'unstage', paths: ['src/staged.ts'] })
})

// ── third pass: the states a pending write creates ────────────────────────

/** The commit field with a draft typed into it. */
const draftField = (view: ReturnType<typeof tab>): HTMLElement => view.container.querySelector('.gp-commitbox__msg') as HTMLElement

it('names the half that is running while a commit-and-push chain is in flight', async () => {
  const pending: Array<() => void> = []
  const onAction = vi.fn(() => new Promise<ActionReply>((resolve) => { pending.push(() => resolve({ ok: true, snapshot: snap() })) }))
  const view = tab({ onAction })
  fireEvent.change(draftField(view), { target: { value: 'msg' } })
  act(() => { fireEvent.click(view.container.querySelector('.gp-commit-split__caret') as Element) })
  await act(async () => { fireEvent.click(await screen.findByRole('menuitem', { name: new RegExp(en['commit.commitPush']) })) })
  await act(async () => { fireEvent.click(view.container.querySelector('.gp-commit-split__main') as Element) })
  await waitFor(() => expect(view.container.querySelector('.gp-commit-split__main')?.textContent).toBe(en['commit.committing']))
  // The commit landed: the button now names the push half.
  await act(async () => { (pending.shift() as () => void)(); await Promise.resolve() })
  await waitFor(() => expect(view.container.querySelector('.gp-commit-split__main')?.textContent).toBe(en['status.pushing']))
  await act(async () => { (pending.shift() as () => void)(); await Promise.resolve() })
  await waitFor(() => expect(view.container.querySelector('.gp-commit-split__main')?.textContent).toBe(en['commit.commitPush']))
})

it('refuses the accelerator while a write is already running', async () => {
  let release = (): void => {}
  const onAction = vi.fn(() => new Promise<ActionReply>((resolve) => { release = () => resolve({ ok: true, snapshot: snap() }) }))
  const view = tab({ onAction })
  fireEvent.change(draftField(view), { target: { value: 'msg' } })
  const root = view.container.querySelector('.gp-changes') as HTMLElement
  const chord = { key: 'k', code: 'KeyK', ctrlKey: true, altKey: true }
  fireEvent.keyDown(root, chord)
  await waitFor(() => expect(view.actions().length).toBe(1))
  fireEvent.keyDown(root, chord)
  expect(view.actions().length).toBe(1)
  await act(async () => { release(); await Promise.resolve() })
})

it('refuses an empty message from the accelerator', async () => {
  const view = tab()
  fireEvent.keyDown(view.container.querySelector('.gp-changes') as HTMLElement, { key: 'k', code: 'KeyK', ctrlKey: true, altKey: true })
  await waitFor(() => expect(view.container.textContent).toContain(en['error.emptyMessage']))
  expect(view.actions()).toEqual([])
})

it('takes the accelerator from the commit field itself', async () => {
  const view = tab()
  const field = draftField(view)
  fireEvent.change(field, { target: { value: 'msg' } })
  fireEvent.keyDown(field, { key: 'k', code: 'KeyK', ctrlKey: true, altKey: true })
  await waitFor(() => expect(view.actions().map(a => a.kind)).toEqual(['commit', 'push']))
})

it('yields the accelerator to an overlay that owns the keyboard', async () => {
  const view = tab()
  fireEvent.change(draftField(view), { target: { value: 'msg' } })
  const overlay = document.createElement('div')
  overlay.setAttribute('data-gp-overlay', '')
  document.body.appendChild(overlay)
  fireEvent.keyDown(view.container.querySelector('.gp-changes') as HTMLElement, { key: 'k', code: 'KeyK', ctrlKey: true, altKey: true })
  expect(view.actions()).toEqual([])
  overlay.remove()
})

it('reports a chain that threw as its message', async () => {
  const onAction = vi.fn(async () => { throw new Error('transport died') })
  const view = tab({ onAction })
  fireEvent.change(draftField(view), { target: { value: 'msg' } })
  act(() => { fireEvent.click(view.container.querySelector('.gp-commit-split__caret') as Element) })
  await act(async () => { fireEvent.click(await screen.findByRole('menuitem', { name: new RegExp(en['commit.commitPush']) })) })
  await act(async () => { fireEvent.click(view.container.querySelector('.gp-commit-split__main') as Element) })
  await waitFor(() => expect(view.container.textContent).toContain('transport died'))
})

it('reports a plain commit that failed', async () => {
  const onAction = vi.fn(async (): Promise<ActionReply> => ({ ok: false, error: 'hook rejected' }))
  const view = tab({ onAction })
  fireEvent.change(draftField(view), { target: { value: 'msg' } })
  await act(async () => { fireEvent.click(view.container.querySelector('.gp-commit-split__main') as Element) })
  await waitFor(() => expect(view.container.textContent).toContain('hook rejected'))
  // A failed commit keeps the draft: the message is not the host's to lose.
  expect((draftField(view) as HTMLTextAreaElement).value).toBe('msg')
})

it('keeps the stash-drop dialog and its error when the drop is refused', async () => {
  const onAction = vi.fn(async (): Promise<ActionReply> => ({ ok: false, error: 'stash is busy' }))
  const menuCommandsRef = { current: null } as { current: ChangesMenuCommands | null }
  await liveTab({ menuCommandsRef, onAction })
  await act(async () => { menuCommandsRef.current?.openStashDrop('aaa1111', 'WIP on main') })
  const dialog = screen.getByRole('dialog', { name: en['stash.dropTitle'] })
  await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: en['stash.drop'] })) })
  await waitFor(() => expect(within(dialog).getAllByText('stash is busy').length).toBeGreaterThan(0))
  expect(screen.getByRole('dialog', { name: en['stash.dropTitle'] })).toBeTruthy()
})

it('keeps the batch-discard dialog open when the discard is refused', async () => {
  const onAction = vi.fn(async (): Promise<ActionReply> => ({ ok: false, error: 'locked' }))
  const view = tab({ onAction })
  check('mod.ts')
  await view.press(en['changes.discardPicked'])
  const dialog = screen.getByRole('dialog')
  await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: en['changes.discard'] })) })
  await waitFor(() => expect(within(dialog).getAllByText('locked').length).toBeGreaterThan(0))
  expect(screen.queryByRole('dialog')).not.toBeNull()
})

it('closes the batch-discard dialog once the checked rows are gone', async () => {
  const view = tab()
  check('mod.ts')
  await view.press(en['changes.discardPicked'])
  expect(screen.getByRole('dialog')).toBeTruthy()
  view.rerender(<ChangesTab
    remote={view.remote} sessionId={SESSION} visible={false} snapshot={snap({ changes: [STAGED, UNTRACKED] })}
    compact={false} stacked={false} cramped={false} t={t}
    onAction={view.onAction} onRefresh={view.onRefresh} onSetFullChanges={view.onSetFullChanges}
    onSetChangesView={view.onSetChangesView}
  />)
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
})

it('discards all the working-tree changes once the reader confirms', async () => {
  const view = tab()
  await view.press(en['changes.discardAll'])
  const dialog = screen.getByRole('dialog', { name: en['changes.discardAllTitle'] })
  expect(dialog.textContent).toContain(t('changes.discardAllUntracked', { count: 1 }))
  expect(dialog.textContent).toContain(t('changes.discardAllStaged', { count: 1 }))
  await act(async () => {
    fireEvent.click(within(dialog).getByRole('button', { name: en['changes.discard'] }))
  })
  await waitFor(() => expect(view.lastAction()).toEqual({ kind: 'discard-all' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
})

it('names only the warnings a discard-all would actually hit', async () => {
  const view = tab({}, snap({ staged: 0, untracked: 0, changes: [MODIFIED], stats: { ...STATS, staged: 0, untracked: 0, fileCount: 1 } }))
  await view.press(en['changes.discardAll'])
  const dialog = screen.getByRole('dialog')
  expect(dialog.textContent).not.toContain(en['changes.discardAllUntracked'].replace('{count}', '1'))
  expect(dialog.textContent).not.toContain(en['changes.discardAllStaged'].replace('{count}', '1'))
})

it('counts a directory discard from the untracked side too', async () => {
  const view = tab({}, snap({ changesView: 'tree' }))
  const dirs = [...view.container.querySelectorAll('.gp-dir-row')]
  const untrackedDir = dirs[dirs.length - 1] as HTMLElement
  await view.press(en['changes.dirDiscard'], untrackedDir)
  const dialog = screen.getByRole('dialog')
  await act(async () => {
    fireEvent.click(within(dialog).getByRole('button', { name: en['changes.discard'] }))
  })
  await waitFor(() => expect(view.lastAction()).toEqual({ kind: 'discard', paths: ['src/new.ts'] }))
})

it('keeps a directory discard open when it is refused', async () => {
  const onAction = vi.fn(async (): Promise<ActionReply> => ({ ok: false, error: 'still locked' }))
  const view = tab({ onAction }, snap({ changesView: 'tree' }))
  const discardLabel = en['changes.dirDiscard']
  const dir = [...view.container.querySelectorAll('.gp-dir-row')]
    .find(row => row.querySelector(`[aria-label="${discardLabel}"]`) !== null) as HTMLElement
  await view.press(en['changes.dirDiscard'], dir)
  const dialog = screen.getByRole('dialog')
  await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: en['changes.discard'] })) })
  await waitFor(() => expect(within(dialog).getAllByText('still locked').length).toBeGreaterThan(0))
  expect(screen.queryByRole('dialog')).not.toBeNull()
})

it('ignores the second press of a double click on a row discard', async () => {
  const view = tab()
  const discard = within(rowOf('mod.ts')).getByRole('button', { name: en['changes.discard'] })
  act(() => { fireEvent.click(discard, { detail: 2 }) })
  // A double click is one gesture: the second press must not confirm a discard.
  expect(view.actions()).toEqual([])
  expect(within(rowOf('mod.ts')).getByRole('button', { name: en['changes.discard'] })).toBeTruthy()
})

it('unstages a row and picks the whole group from its header', async () => {
  const view = tab()
  await view.press(en['changes.unstage'], rowOf('staged.ts'))
  expect(view.lastAction()).toEqual({ kind: 'unstage', paths: ['src/staged.ts'] })
  const head = groupRow(en['changes.groupUnstaged']).closest('.gp-group-head') as HTMLElement
  act(() => { fireEvent.click(within(head).getByRole('checkbox')) })
  expect((screen.getByRole('button', { name: en['changes.stagePicked'] }) as HTMLButtonElement).disabled).toBe(false)
  // Pressing it again clears the group.
  act(() => { fireEvent.click(within(head).getByRole('checkbox')) })
  expect((screen.getByRole('button', { name: en['changes.stagePicked'] }) as HTMLButtonElement).disabled).toBe(true)
})

it('reads the busy commit box while the AI is generating', async () => {
  let release = (): void => {}
  const suggest = vi.fn((_request: GitSuggestRequest): Promise<GitSuggestResult> => new Promise((resolve) => { release = () => resolve({ ok: true, value: { message: 'generated' } }) }))
  const view = tab({ remote: stubRemote({ suggest }) })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: en['commit.suggest'] })) })
  expect(view.container.querySelector('.gp-commitbox__msg-wrap')?.className).toContain('gp-commitbox__msg-wrap--busy')
  expect(view.container.querySelector('.gp-commitbox__spin')).not.toBeNull()
  expect((draftField(view) as HTMLTextAreaElement).readOnly).toBe(true)
  expect(screen.getByText(en['commit.suggesting'])).toBeTruthy()
  // A second press while the field is locked is refused by the run itself.
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: en['commit.suggest'] })) })
  expect(suggest).toHaveBeenCalledTimes(1)
  await act(async () => { release(); await Promise.resolve() })
  await waitFor(() => expect((draftField(view) as HTMLTextAreaElement).value).toBe('generated'))
})

it('offers no AI entry on the folded bar of a host that does not suggest', () => {
  const view = tab({ cramped: true }, snap({ suggestEnabled: false, defaultDiffView: 'split' }))
  expect(within(view.container.querySelector('.gp-commitbar') as HTMLElement).queryByRole('button', { name: en['commit.suggest'] })).toBeNull()
})

it('maps the remembered split view to unified on a compact panel', async () => {
  const view = await liveTab({ compact: true }, snap({ defaultDiffView: 'split' }))
  await act(async () => { fireEvent.click(screen.getByText('mod.ts')) })
  await waitFor(() => expect(view.container.querySelector('.gp-diff__scroll')).not.toBeNull())
  // There is no room for two columns, so the remembered preference renders as
  // the unified body and the side-by-side switch is not even offered.
  expect(view.container.querySelector('.gp-diff__unified')).not.toBeNull()
  expect(view.container.querySelector('.gp-diff__side')).toBeNull()
  expect(within(view.container).queryByRole('button', { name: en['diff.toSplit'] })).toBeNull()
})

it('enlarges the diff in place and copies its path', async () => {
  const writeText = vi.fn(async () => {})
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const view = await liveTab()
  await act(async () => { fireEvent.click(screen.getByText('mod.ts')) })
  await waitFor(() => expect(view.container.querySelector('.gp-diff')?.className).toContain('gp-diff'))
  act(() => { fireEvent.click(view.container.querySelector('.gp-diff__modal-btn') as Element) })
  expect(view.container.querySelector('.gp-diff-backdrop')).not.toBeNull()
  expect(view.container.querySelector('.gp-diff')?.getAttribute('role')).toBe('dialog')
  act(() => { fireEvent.click(view.container.querySelector('.gp-diff-backdrop') as Element) })
  expect(view.container.querySelector('.gp-diff')?.getAttribute('role')).toBeNull()
  act(() => { fireEvent.click(view.container.querySelector('.gp-diff__path') as Element) })
  await waitFor(() => expect(writeText).toHaveBeenCalledWith('src/mod.ts'))
  vi.unstubAllGlobals()
})

it('closes the commit action menu when the reader dismisses it', () => {
  const view = tab()
  const caret = view.container.querySelector('.gp-commit-split__caret') as Element
  act(() => { fireEvent.click(caret) })
  expect(caret.getAttribute('aria-expanded')).toBe('true')
  act(() => { fireEvent.pointerDown(document.body) })
  expect(view.container.querySelector('.gp-commit-split__caret')?.getAttribute('aria-expanded')).toBe('false')
})

it('binds the stash menu on a panel that offers one, and leaves it off otherwise', async () => {
  const bind = vi.fn((): MenuTriggerHandlers => ({ tabIndex: -1 }))
  await liveTab({ panelMenu: panelMenuStub(bind) })
  const head = document.querySelector('.gp-stash .gp-group-head') as HTMLElement
  act(() => { fireEvent.click(head) })
  const row = document.querySelector('.gp-stash-row') as HTMLElement
  expect(row.getAttribute('tabindex')).toBe('-1')
  expect(bind).toHaveBeenCalledWith(MENU_KIND.stash, expect.objectContaining({ sha: 'aaa1111' }))
})

it('measures the list viewport once the scroller reports a height', async () => {
  const view = tab()
  const list = view.container.querySelector('.gp-changes__list') as HTMLElement
  Object.defineProperty(list, 'clientHeight', { value: 400, configurable: true })
  act(() => { list.dispatchEvent(new Event('scroll')) })
  expect(view.container.querySelectorAll('.gp-changes__vrow').length).toBeGreaterThan(0)
})

it('skips the amend prefill when the box was switched off before it answered', async () => {
  let release = (): void => {}
  const query = vi.fn((request: GitQueryRequest): Promise<GitQueryResponse> => request.query.kind === 'last-commit-message'
    ? new Promise((resolve) => { release = () => resolve({ ok: true, value: { kind: 'last-commit-message', message: 'stale subject' } }) })
    : liveQuery(request))
  const remote = liveRemote({ query })
  const view = await liveTab({ remote })
  const amendBox = (): Element => view.container.querySelector('.gp-commitbox__amend input') as Element
  act(() => { fireEvent.click(amendBox()) })
  act(() => { fireEvent.click(amendBox()) })
  await act(async () => { release(); await Promise.resolve() })
  expect((draftField(view) as HTMLTextAreaElement).value).toBe('')
})

it('closes the notice banners from their own controls', async () => {
  const suggest = suggestStub({ ok: true, value: { message: 'generated', truncated: true } })
  tab({ remote: stubRemote({ suggest }) })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: en['commit.suggest'] })) })
  const notice = await screen.findByText(en['commit.suggestTruncated'])
  act(() => { fireEvent.click(within(notice.closest('.gp-notice') as HTMLElement).getByRole('button', { name: en['common.close'] })) })
  expect(screen.queryByText(en['commit.suggestTruncated'])).toBeNull()
  cleanup()
  const truncated = tab({}, snap({ truncated: true }))
  const banner = truncated.container.querySelector('.gp-notice') as HTMLElement
  act(() => { fireEvent.click(within(banner).getByRole('button', { name: en['common.close'] })) })
  expect(truncated.container.querySelector('.gp-notice')).toBeNull()
})

it('shows a pending expansion as loading, with no control to press', async () => {
  let release = (): void => {}
  const onSetFullChanges = vi.fn(() => new Promise<void>((resolve) => { release = resolve }))
  const view = tab({ onSetFullChanges }, snap({ truncated: true }))
  const bar = view.container.querySelector('.gp-changes__expandbar') as HTMLElement
  await act(async () => { fireEvent.click(within(bar).getByRole('button', { name: en['changes.expandAll'] })) })
  const pending = view.container.querySelector('.gp-changes__expandbar') as HTMLElement
  expect(pending.textContent).toContain(en['changes.expanding'])
  expect(within(pending).queryByRole('button')).toBeNull()
  await act(async () => { release(); await Promise.resolve() })
})

it('opens the diff for the side a menu entry names', async () => {
  const menuCommandsRef = { current: null } as { current: ChangesMenuCommands | null }
  const view = await liveTab({ menuCommandsRef })
  await act(async () => { menuCommandsRef.current?.openDiff('src/mod.ts', true) })
  await waitFor(() => expect(view.container.querySelector('.gp-diff')).not.toBeNull())
  expect(view.container.querySelector('.gp-diff__path')?.getAttribute('aria-label')).toBe(`${en['files.copyPath']} src/mod.ts`)
})

it('withdraws the two-press confirmation once the arming deadline passes', () => {
  vi.useFakeTimers()
  try {
    const view = tab()
    const discard = within(rowOf('mod.ts')).getByRole('button', { name: en['changes.discard'] })
    act(() => { fireEvent.click(discard) })
    expect(within(rowOf('mod.ts')).getByRole('button', { name: en['changes.discardConfirm'] })).toBeTruthy()
    // One stray click hours later must not discard: the arm has a deadline.
    act(() => { vi.advanceTimersByTime(4_000) })
    expect(within(rowOf('mod.ts')).getByRole('button', { name: en['changes.discard'] })).toBeTruthy()
    expect(view.actions()).toEqual([])
  } finally {
    vi.useRealTimers()
  }
})

it('keeps a pick whose row is still in the work tree', () => {
  const view = tab()
  check('mod.ts')
  view.rerender(<ChangesTab
    remote={view.remote} sessionId={SESSION} visible={false} snapshot={snap({ changes: [STAGED, MODIFIED, UNTRACKED, change({ path: 'src/extra.ts' })] })}
    compact={false} stacked={false} cramped={false} t={t}
    onAction={view.onAction} onRefresh={view.onRefresh} onSetFullChanges={view.onSetFullChanges}
    onSetChangesView={view.onSetChangesView}
  />)
  expect((screen.getByRole('button', { name: en['changes.stagePicked'] }) as HTMLButtonElement).disabled).toBe(false)
})

it('carries the staged half of a pick as the index-only scope of a commit', async () => {
  const view = tab()
  check('staged.ts')
  fireEvent.change(draftField(view), { target: { value: 'msg' } })
  await view.press(en['commit.commit'])
  expect(view.lastAction()).toEqual({ kind: 'commit', message: 'msg', paths: ['src/staged.ts'], indexOnly: ['src/staged.ts'] })
})

it('keeps the view switch when the settings write lands', async () => {
  const view = tab({ onSetChangesView: vi.fn(async () => true) })
  await act(async () => { fireEvent.click(view.container.querySelector('.gp-changes__viewbtn') as Element) })
  await waitFor(() => expect(view.container.querySelector('.gp-changes__viewbtn')?.getAttribute('data-view')).toBe('tree'))
})

it('keeps the stash dialog open, with its error, when the push is refused', async () => {
  const onAction = vi.fn(async (): Promise<ActionReply> => ({ ok: false, error: 'nothing to stash' }))
  const view = tab({ onAction })
  await view.press(en['changes.stash'])
  const dialog = screen.getByRole('dialog', { name: en['stash.title'] })
  await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: en['stash.save'] })) })
  await waitFor(() => expect(within(dialog).getAllByText('nothing to stash').length).toBeGreaterThan(0))
  // The draft is kept for the retry.
  expect((within(dialog).getByRole('textbox') as HTMLInputElement).value).toBe('')
})

it('closes the batch-discard dialog once the discard lands', async () => {
  const view = tab()
  check('mod.ts')
  await view.press(en['changes.discardPicked'])
  const dialog = screen.getByRole('dialog')
  await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: en['changes.discard'] })) })
  await waitFor(() => expect(view.lastAction()).toEqual({ kind: 'discard', paths: ['src/mod.ts'] }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
})

it('keeps the discard-all dialog open when the host refuses', async () => {
  const onAction = vi.fn(async (): Promise<ActionReply> => ({ ok: false, error: 'status was lossy' }))
  const view = tab({ onAction })
  await view.press(en['changes.discardAll'])
  const dialog = screen.getByRole('dialog')
  await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: en['changes.discard'] })) })
  await waitFor(() => expect(within(dialog).getAllByText('status was lossy').length).toBeGreaterThan(0))
  expect(screen.queryByRole('dialog')).not.toBeNull()
})

it('drops a stash command whose sha the stack no longer holds', async () => {
  const menuCommandsRef = { current: null } as { current: ChangesMenuCommands | null }
  const view = await liveTab({ menuCommandsRef })
  await act(async () => { menuCommandsRef.current?.stashPop('gone') })
  await act(async () => { menuCommandsRef.current?.openStashDrop('gone', '') })
  expect(view.actions()).toEqual([])
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('opens the worktree side of a file from a menu entry', async () => {
  const menuCommandsRef = { current: null } as { current: ChangesMenuCommands | null }
  await liveTab({ menuCommandsRef })
  await act(async () => { menuCommandsRef.current?.openDiff('src/mod.ts', false) })
  await waitFor(() => expect(document.querySelector('.gp-diff')).not.toBeNull())
})

it('reports a failure that is not an Error as a sentence', async () => {
  // A transport adapter may reject with anything; the banner still has to say
  // something readable.
  const onAction = vi.fn(async (): Promise<ActionReply> => { throw 'plain reason' })
  const view = tab({ onAction })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: en['changes.stageAll'] })) })
  await waitFor(() => expect(view.container.textContent).toContain(en['error.generic']))
})

it('reports a chain rejection that is not an Error as a sentence', async () => {
  const onAction = vi.fn(async () => { throw 'plain reason' })
  const view = tab({ onAction })
  fireEvent.change(draftField(view), { target: { value: 'msg' } })
  act(() => { fireEvent.click(view.container.querySelector('.gp-commit-split__caret') as Element) })
  await act(async () => { fireEvent.click(await screen.findByRole('menuitem', { name: new RegExp(en['commit.commitPush']) })) })
  await act(async () => { fireEvent.click(view.container.querySelector('.gp-commit-split__main') as Element) })
  await waitFor(() => expect(view.container.textContent).toContain(en['error.generic']))
})

it('reports a suggest rejection that is not an Error as a sentence', async () => {
  const suggest = vi.fn(async (_request: GitSuggestRequest): Promise<GitSuggestResult> => { throw 'plain reason' })
  const view = tab({ remote: stubRemote({ suggest }) })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: en['commit.suggest'] })) })
  await waitFor(() => expect(view.container.textContent).toContain(en['error.generic']))
})

it('folds the cramped editor on a press outside it, and not on a notice', async () => {
  const view = tab({ cramped: true, remote: stubRemote({ suggest: suggestStub({ ok: true, value: { message: 'm' } }) }) })
  await act(async () => { fireEvent.click(view.container.querySelector('.gp-commitbar__open') as Element) })
  const box = view.container.querySelector('.gp-commitbox') as HTMLElement
  act(() => { fireEvent.pointerDown(box) })
  expect(view.container.querySelector('.gp-commitbox')).not.toBeNull()
  // A notice banner sits above the editor while a generation runs.
  const notice = document.createElement('div')
  notice.className = 'gp-notice'
  document.body.appendChild(notice)
  act(() => { fireEvent.pointerDown(notice) })
  expect(view.container.querySelector('.gp-commitbox')).not.toBeNull()
  notice.remove()
  act(() => { fireEvent.pointerDown(document.body) })
  await waitFor(() => expect(view.container.querySelector('.gp-commitbar')).not.toBeNull())
})

it('holds the cramped editor open while a generation would lose its draft', async () => {
  let release = (): void => {}
  const suggest = vi.fn((_request: GitSuggestRequest): Promise<GitSuggestResult> => new Promise((resolve) => { release = () => resolve({ ok: true, value: { message: 'generated' } }) }))
  const view = tab({ cramped: true, remote: stubRemote({ suggest }) })
  await act(async () => { fireEvent.click(view.container.querySelector('.gp-commitbar__open') as Element) })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: en['commit.suggest'] })) })
  act(() => { fireEvent.pointerDown(document.body) })
  expect(view.container.querySelector('.gp-commitbox')).not.toBeNull()
  await act(async () => { release(); await Promise.resolve() })
})
