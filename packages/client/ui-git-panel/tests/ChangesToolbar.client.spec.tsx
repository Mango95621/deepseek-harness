// @vitest-environment jsdom
/**
 * The changes list's action bar. Each control is pinned on two facts an
 * operator reads before pressing: the accessible name (what the control is) and
 * whether it is available now. The upload control is one button whose name and
 * action follow the branch's push intent (publish / set-upstream / sync /
 * push), and an unavailable one still explains itself on hover.
 */
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ChangesToolbar } from '../src/client/ChangesToolbar.tsx'
import { en } from '../src/client/locales.ts'
import type { GitKey } from '../src/client/locales.ts'
import type { GitSnapshot } from '../src/client/types.ts'

afterEach(cleanup)

const t = (key: GitKey, params?: Record<string, string | number>): string => {
  let s = en[key]
  for (const [name, value] of Object.entries(params ?? {})) s = s.replace(`{${name}}`, String(value))
  return s
}

const REMOTE = { name: 'origin', url: 'git@github.com:owner/repo.git', webUrl: 'https://github.com/owner/repo', host: 'github.com', hostKind: 'github' as const }

/** A tracked branch strictly ahead: the plain `push` intent. */
function snap(overrides: Partial<GitSnapshot> = {}): GitSnapshot {
  return {
    root: '/home/dev/repo', checkedAt: 0, branch: 'main', head: 'abc1234', unborn: false, dirty: true,
    staged: 1, modified: 1, untracked: 0, ahead: 1, behind: 0, hasUpstream: true,
    remote: REMOTE, lastCommit: null, changes: [{ path: 'a.txt', status: 'modified', staged: false, isDirectory: false }],
    stats: {
      fileCount: 1, staged: 1, modified: 1, untracked: 0, insertions: 1, deletions: 0,
      lastChangeAt: null, headCommittedAt: null, partial: false,
    },
    truncated: false, refreshIntervalMs: 0, showInputPill: false,
    defaultDiffView: 'unified', graphStyle: 'parallel', fontDelta: 0, suggestEnabled: false,
    ...overrides,
  }
}

type Props = Parameters<typeof ChangesToolbar>[0]

function bar(overrides: Partial<Props> = {}, snapshot: GitSnapshot = snap()) {
  const handlers = {
    onPickView: vi.fn(), onStagePicked: vi.fn(), onStageAll: vi.fn(), onUnstageAll: vi.fn(),
    onDiscard: vi.fn(), onDiscardAll: vi.fn(), onStash: vi.fn(), onSync: vi.fn(),
    onPush: vi.fn(), onSetUpstream: vi.fn(), onPublish: vi.fn(), onRefresh: vi.fn(async () => {}),
  }
  const view = render(<ChangesToolbar
    snapshot={snapshot} busy={false} hasDiscardTargets={false} stageTargets={[]} viewMode="flat" t={t}
    {...handlers} {...overrides}
  />)
  return { ...view, ...handlers }
}

/** Hover the anchor and read the bubble the operator would see. */
function tipOf(el: Element): string {
  fireEvent.pointerEnter(el, { pointerType: 'pen' })
  const bubble = document.querySelector('[role="tooltip"]')
  return bubble?.textContent ?? ''
}

it('groups every action under the bar name and keeps the view switch out of the busy lock', () => {
  const { getByRole } = bar({ busy: true })
  const group = getByRole('group', { name: en['changes.actions'] })
  const viewToggle = group.querySelector('.gp-changes__viewbtn') as HTMLButtonElement
  // The switch only changes how rows are laid out, not the work tree.
  expect(viewToggle.disabled).toBe(false)
  expect(viewToggle.getAttribute('data-view')).toBe('flat')
})

it('stage-picked is unavailable with nothing picked and stages exactly the picked paths', () => {
  const empty = bar()
  expect((empty.getByRole('button', { name: en['changes.stagePicked'] }) as HTMLButtonElement).disabled).toBe(true)
  cleanup()
  const picked = bar({ stageTargets: ['src/a.txt', 'src/b.txt'] })
  fireEvent.click(picked.getByRole('button', { name: en['changes.stagePicked'] }))
  expect(picked.onStagePicked).toHaveBeenCalledWith(['src/a.txt', 'src/b.txt'])
})

it('each batch action follows its own precondition', () => {
  const clean = bar({}, snap({ changes: [], staged: 0, modified: 0, untracked: 0 }))
  const disabled = (name: string): boolean => (clean.getByRole('button', { name }) as HTMLButtonElement).disabled
  expect(disabled(en['changes.stageAll'])).toBe(true)
  expect(disabled(en['changes.unstageAll'])).toBe(true)
  expect(disabled(en['changes.discardPicked'])).toBe(true)
  expect(disabled(en['changes.discardAll'])).toBe(true)
  expect(disabled(en['changes.stash'])).toBe(true)
  cleanup()
  const armed = bar({ hasDiscardTargets: true })
  const enabled = (name: string): boolean => !(armed.getByRole('button', { name }) as HTMLButtonElement).disabled
  expect(enabled(en['changes.stageAll'])).toBe(true)
  expect(enabled(en['changes.unstageAll'])).toBe(true)
  expect(enabled(en['changes.discardPicked'])).toBe(true)
  expect(enabled(en['changes.stash'])).toBe(true)
})

it('a batch press runs the bulk action rather than any per-row one', () => {
  const { getByRole, onStageAll, onUnstageAll, onDiscard, onStash } = bar({ hasDiscardTargets: true })
  fireEvent.click(getByRole('button', { name: en['changes.stageAll'] }))
  fireEvent.click(getByRole('button', { name: en['changes.unstageAll'] }))
  fireEvent.click(getByRole('button', { name: en['changes.discardPicked'] }))
  fireEvent.click(getByRole('button', { name: en['changes.stash'] }))
  expect([onStageAll, onUnstageAll, onDiscard, onStash].map(fn => fn.mock.calls.length)).toEqual([1, 1, 1, 1])
})

it('discard-all stays available for an untracked-only tree', () => {
  const { getByRole, onDiscardAll } = bar({}, snap({ staged: 0, modified: 0, untracked: 3 }))
  fireEvent.click(getByRole('button', { name: en['changes.discardAll'] }))
  expect(onDiscardAll).toHaveBeenCalledTimes(1)
})

it('refresh reports its own flight and ignores a second press until it settles', async () => {
  let release = (): void => {}
  const onRefresh = vi.fn(() => new Promise<void>((resolve) => { release = resolve }))
  const { getByRole } = bar({ onRefresh })
  const button = getByRole('button', { name: en['changes.refresh'] }) as HTMLButtonElement
  expect(button.getAttribute('aria-busy')).toBe('false')
  // A second press before the first read settles: the read guard, not the
  // busy attribute, is what stops a duplicate request.
  act(() => { fireEvent.click(button); fireEvent.click(button, { detail: 2 }) })
  expect(onRefresh).toHaveBeenCalledTimes(1)
  expect(button.getAttribute('aria-busy')).toBe('true')
  expect(button.className).toContain('gp-changes__refresh--busy')
  await act(async () => { release(); await Promise.resolve() })
  await waitFor(() => expect(button.getAttribute('aria-busy')).toBe('false'))
  expect(button.className).not.toContain('gp-changes__refresh--busy')
})

it('a busy bar disables the work-tree actions but never the view switch', () => {
  const { getByRole, container } = bar({ busy: true, hasDiscardTargets: true, stageTargets: ['a.txt'] })
  const buttons = [...container.querySelectorAll('.gp-toolbar button')] as HTMLButtonElement[]
  const locked = buttons.filter(b => b.className.includes('gp-changes__') && !b.className.includes('viewbtn'))
  expect(locked.length).toBeGreaterThan(0)
  expect(locked.every(b => b.disabled)).toBe(true)
  expect((getByRole('button', { name: en['changes.refresh'] }) as HTMLButtonElement).disabled).toBe(true)
})

it('the view switch names the state and the action, and flips to the other view', () => {
  const { getByRole, onPickView } = bar()
  const treeLabel = en['changes.viewSwitch'].replace('{current}', en['changes.viewFlat']).replace('{next}', en['changes.viewTree'])
  const toggle = getByRole('button', { name: treeLabel })
  fireEvent.click(toggle)
  expect(onPickView).toHaveBeenCalledWith('tree')
  cleanup()
  const tree = bar({ viewMode: 'tree' })
  const flatLabel = en['changes.viewSwitch'].replace('{current}', en['changes.viewTree']).replace('{next}', en['changes.viewFlat'])
  expect(tree.getByRole('button', { name: flatLabel }).getAttribute('data-view')).toBe('tree')
})

it('the upload control offers a publish for a local-only branch and publishes', () => {
  const { getByRole, onPublish } = bar({}, snap({ hasUpstream: false, ahead: 0 }))
  fireEvent.click(getByRole('button', { name: en['status.publishTitle'] }))
  expect(onPublish).toHaveBeenCalledTimes(1)
})

it('the upload control attaches the upstream when a remote already carries the branch at HEAD', () => {
  const { getByRole, onSetUpstream } = bar({}, snap({ hasUpstream: false, ahead: 0, remoteCandidates: [REMOTE] }))
  fireEvent.click(getByRole('button', { name: en['status.setUpstream'] }))
  expect(onSetUpstream).toHaveBeenCalledTimes(1)
})

it('the upload control syncs a diverged branch and pushes a strictly ahead one', () => {
  const diverged = bar({}, snap({ ahead: 2, behind: 1, capabilities: { syncMerge: true } }))
  fireEvent.click(diverged.getByRole('button', { name: en['status.syncTitle'] }))
  expect(diverged.onSync).toHaveBeenCalledTimes(1)
  cleanup()
  const ahead = bar()
  fireEvent.click(ahead.getByRole('button', { name: en['status.pushTitle'] }))
  expect(ahead.onPush).toHaveBeenCalledTimes(1)
})

it('an upload control with no available intent keeps its action name and explains itself on hover', () => {
  const { getByRole, onSync, onPush, onSetUpstream, onPublish } = bar({}, snap({ branch: null, hasUpstream: false, ahead: 0 }))
  const button = getByRole('button', { name: en['status.pushTitle'] }) as HTMLButtonElement
  expect(button.disabled).toBe(true)
  // A refused control performs none of the four remote writes, however it is
  // activated.
  fireEvent.click(button)
  expect(onSync.mock.calls.length + onPush.mock.calls.length + onSetUpstream.mock.calls.length + onPublish.mock.calls.length).toBe(0)
  expect(tipOf(button)).toBe(en['changes.noRemoteTarget'])
})

it('the set-upstream tip names the action it would take', () => {
  const { getByRole } = bar({}, snap({ hasUpstream: false, ahead: 0, remoteCandidates: [REMOTE] }))
  expect(tipOf(getByRole('button', { name: en['status.setUpstream'] }))).toBe(en['status.setUpstreamTitle'])
})

it('the push tip appends the tag follow-up only on a host that pushes tags', () => {
  const plain = bar()
  expect(tipOf(plain.getByRole('button', { name: en['status.pushTitle'] }))).toBe(en['status.pushTitle'])
  cleanup()
  const tags = bar({}, snap({ capabilities: { tagPush: true } }))
  expect(tipOf(tags.getByRole('button', { name: en['status.pushTitle'] })))
    .toBe(`${en['status.pushTitle']}\n${en['status.followTagsHint']}`)
})
