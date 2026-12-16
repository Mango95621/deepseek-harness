// @vitest-environment jsdom
/**
 * The diverged-sync confirmation (ADR-0036). It owns the two-step chain with
 * one busy lock, so the cases that matter are the ones where the two halves
 * disagree: a merge failure is the dialog's own error, a push failure has
 * nothing left to retry and belongs to the caller, and either one must be
 * dropped when the checkout moved out from under the confirmation.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { JSX } from 'react'
import { SyncConfirmModal } from '../src/client/SyncConfirmModal.tsx'
import type { ActionReply } from '../src/client/op-runner.ts'
import type { OpT } from '../src/client/ops-modals.tsx'
import { en } from '../src/client/locales.ts'
import type { GitAction, GitRemote, GitSnapshot } from '../src/client/types.ts'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const t: OpT = (key, params) => {
  let text = en[key]
  for (const [name, value] of Object.entries(params ?? {})) text = text.replaceAll(`{${name}}`, String(value))
  return text
}

const REMOTE: GitRemote = { name: 'origin', url: 'git@github.com:acme/repo.git', webUrl: 'https://github.com/acme/repo', host: 'github.com', hostKind: 'github' }

/** A branch diverged from its upstream: the only state the sync control offers. */
const EMPTY_STATS = {
  fileCount: 0, staged: 0, modified: 0, untracked: 0, insertions: 0, deletions: 0,
  lastChangeAt: null, headCommittedAt: null, partial: false,
}

function snapshot(over: Partial<GitSnapshot> = {}): GitSnapshot {
  return {
    root: '/repo', branch: 'main', head: 'aaa1111', unborn: false, dirty: false,
    staged: 0, modified: 0, untracked: 0, ahead: 3, behind: 2, hasUpstream: true,
    remoteCandidates: [], remote: REMOTE, lastCommit: null, changes: [],
    stats: EMPTY_STATS,
    truncated: false, refreshIntervalMs: 0, showInputPill: false, defaultDiffView: 'split',
    graphStyle: 'compact', fontDelta: 0, suggestEnabled: false, checkedAt: 1,
    capabilities: { syncMerge: true },
    ...over,
  }
}

const AFTER = snapshot({ head: 'bbb2222', ahead: 1, behind: 0 })

const confirmButton = (): HTMLButtonElement => screen.getByRole('button', { name: en['sync.confirm'] })

interface Harness {
  readonly onAction: ReturnType<typeof vi.fn>
  readonly onClose: ReturnType<typeof vi.fn>
  readonly onError: ReturnType<typeof vi.fn>
  readonly onBusyChange: ReturnType<typeof vi.fn>
  readonly view: ReturnType<typeof render>
  rerender: (over: Partial<GitSnapshot>) => void
}

function open(
  over: Partial<GitSnapshot> = {},
  reply: ActionReply | ((action: GitAction) => Promise<ActionReply>) = { ok: true },
): Harness {
  const onAction = vi.fn(typeof reply === 'function' ? reply : async (): Promise<ActionReply> => reply)
  const onClose = vi.fn()
  const onError = vi.fn()
  const onBusyChange = vi.fn()
  const element = (snap: GitSnapshot): JSX.Element =>
    <SyncConfirmModal snapshot={snap} onAction={onAction} onClose={onClose} onBusyChange={onBusyChange} onError={onError} t={t} />
  const view = render(element(snapshot(over)))
  return { onAction, onClose, onError, onBusyChange, view, rerender: next => view.rerender(element(snapshot(next))) }
}

/** A chain whose merge lands immediately and whose push the test settles itself. */
function chainToPush(): {
  action: (action: GitAction) => Promise<ActionReply>
  pushed: () => boolean
  settlePush: (reply: ActionReply) => Promise<void>
} {
  let release: (reply: ActionReply) => void = () => {}
  const pending = new Promise<ActionReply>((resolve) => { release = resolve })
  let pushed = false
  return {
    action: (action) => {
      if (action.kind === 'pull-merge') return Promise.resolve({ ok: true, snapshot: AFTER })
      pushed = true
      return pending
    },
    pushed: () => pushed,
    settlePush: async (reply) => { await act(async () => { release(reply); await pending }) },
  }
}

/** An `onAction` that answers the merge on demand, so the test controls the timing. */
function deferredChain(): { action: (action: GitAction) => Promise<ActionReply>; settle: (reply: ActionReply) => Promise<void> } {
  let release: (reply: ActionReply) => void = () => {}
  const pending = new Promise<ActionReply>((resolve) => { release = resolve })
  return { action: () => pending, settle: async (reply) => { await act(async () => { release(reply); await pending }) } }
}

it('states the divergence and what the sync does about it', () => {
  open()
  expect(screen.getByRole('dialog', { name: en['sync.title'] })).not.toBeNull()
  const body = en['sync.body'].replace('{ahead}', '3').replace('{behind}', '2').replace('{branch}', 'main')
  expect(screen.getByText(body)).not.toBeNull()
  expect(screen.getByText(en['ops.aiHint'])).not.toBeNull()
})

it('renders an empty branch name rather than a placeholder', () => {
  open({ branch: null })
  const body = en['sync.body'].replace('{ahead}', '3').replace('{behind}', '2').replace('{branch}', '')
  expect(screen.getByText(body)).not.toBeNull()
})

it('appends the follow-tags note for a host that pushes tags', () => {
  open({ capabilities: { syncMerge: true, tagPush: true } })
  const body = en['sync.body'].replace('{ahead}', '3').replace('{behind}', '2').replace('{branch}', 'main')
  expect(screen.getByText(`${body} ${en['status.followTagsHint']}`)).not.toBeNull()
})

it('merges then pushes and closes on success', async () => {
  const calls: string[] = []
  const { onAction, onClose, onBusyChange } = open({}, (action) => {
    calls.push(action.kind)
    return Promise.resolve(action.kind === 'pull-merge' ? { ok: true, snapshot: AFTER } : { ok: true })
  })
  fireEvent.click(confirmButton())
  await waitFor(() => { expect(onClose).toHaveBeenCalledTimes(1) })
  expect(calls).toEqual(['pull-merge', 'push'])
  expect(onBusyChange.mock.calls).toEqual([[true], [false]])
  expect(onAction).toHaveBeenCalledTimes(2)
})

it('keeps a merge failure in the dialog and unlocks it again', async () => {
  const { onError, onClose, onBusyChange } = open({}, { ok: false, error: 'merge conflicted' })
  fireEvent.click(confirmButton())
  await waitFor(() => { expect(screen.getByText('merge conflicted')).not.toBeNull() })
  expect(onError, 'the dialog can retry a merge; it owns the message').not.toHaveBeenCalled()
  expect(onClose).not.toHaveBeenCalled()
  expect(onBusyChange.mock.calls).toEqual([[true], [false]])
})

it('falls back to the generic text when a merge fails without a message', async () => {
  open({}, { ok: false })
  fireEvent.click(confirmButton())
  await waitFor(() => { expect(screen.getByText(en['error.generic'])).not.toBeNull() })
})

it('hands a push failure to the caller, which has nothing left to retry', async () => {
  const c = chainToPush()
  const onError = vi.fn()
  const onClose = vi.fn()
  const onBusyChange = vi.fn()
  render(
    <SyncConfirmModal
      snapshot={snapshot()} onAction={vi.fn(c.action)} onClose={onClose} onBusyChange={onBusyChange} onError={onError} t={t}
    />,
  )
  fireEvent.click(confirmButton())
  await waitFor(() => { expect(c.pushed()).toBe(true) })
  await c.settlePush({ ok: false })
  expect(onError).toHaveBeenCalledWith(t('sync.pushFailed', { reason: en['error.generic'] }))
  expect(onClose).toHaveBeenCalledTimes(1)
  expect(onBusyChange.mock.calls).toEqual([[true], [false]])
})

it('reports a push failure that named its own reason', async () => {
  const c = chainToPush()
  const onError = vi.fn()
  const onClose = vi.fn()
  render(
    <SyncConfirmModal
      snapshot={snapshot()} onAction={vi.fn(c.action)} onClose={onClose} onBusyChange={vi.fn()} onError={onError} t={t}
    />,
  )
  fireEvent.click(confirmButton())
  await waitFor(() => { expect(c.pushed()).toBe(true) })
  await c.settlePush({ ok: false, error: 'tag rejected' })
  expect(onError).toHaveBeenCalledWith(t('sync.pushFailed', { reason: 'tag rejected' }))
  expect(onClose).toHaveBeenCalledTimes(1)
})

it('accepts the post-merge HEAD as the checkout the user approved', async () => {
  const c = chainToPush()
  const onError = vi.fn()
  const onClose = vi.fn()
  const element = (snap: GitSnapshot): JSX.Element =>
    <SyncConfirmModal snapshot={snap} onAction={vi.fn(c.action)} onClose={onClose} onBusyChange={vi.fn()} onError={onError} t={t} />
  const view = render(element(snapshot()))
  fireEvent.click(confirmButton())
  await waitFor(() => { expect(c.pushed()).toBe(true) })
  // The merge moved HEAD; the modal has not necessarily painted that yet when
  // the push half fails, and the merged tip is still the checkout the user
  // confirmed the merge for.
  view.rerender(element(AFTER))
  await c.settlePush({ ok: false, error: 'rejected', snapshot: AFTER })
  expect(onError).toHaveBeenCalledWith(t('sync.pushFailed', { reason: 'rejected' }))
})

it('drops a push failure whose checkout moved somewhere else entirely', async () => {
  const c = chainToPush()
  const onError = vi.fn()
  const onClose = vi.fn()
  const element = (snap: GitSnapshot): JSX.Element =>
    <SyncConfirmModal snapshot={snap} onAction={vi.fn(c.action)} onClose={onClose} onBusyChange={vi.fn()} onError={onError} t={t} />
  const view = render(element(snapshot()))
  fireEvent.click(confirmButton())
  await waitFor(() => { expect(c.pushed()).toBe(true) })
  view.rerender(element(snapshot({ head: 'ccc3333' })))
  await c.settlePush({ ok: false, error: 'rejected', snapshot: AFTER })
  expect(onError, 'the failure belongs to a checkout the user did not confirm').not.toHaveBeenCalled()
  expect(onClose).toHaveBeenCalledTimes(1)
})

it('drops a merge failure whose scope moved, and leaves no stale error', async () => {
  const d = deferredChain()
  const onError = vi.fn()
  const element = (snap: GitSnapshot): JSX.Element =>
    <SyncConfirmModal snapshot={snap} onAction={vi.fn(d.action)} onClose={vi.fn()} onBusyChange={vi.fn()} onError={onError} t={t} />
  const view = render(element(snapshot()))
  fireEvent.click(confirmButton())
  view.rerender(element(snapshot({ head: 'ccc3333' })))
  await d.settle({ ok: false, error: 'merge conflicted' })
  view.rerender(element(snapshot()))
  expect(screen.queryByText('merge conflicted'), 'the dialog that comes back starts clean').toBeNull()
  expect(onError).not.toHaveBeenCalled()
})

it('surfaces a thrown failure as an Error message', async () => {
  open({}, async () => { throw new Error('socket closed') })
  fireEvent.click(confirmButton())
  await waitFor(() => { expect(screen.getByText('socket closed')).not.toBeNull() })
})

it('surfaces a non-Error rejection as the generic text', async () => {
  open({}, async () => { throw 'nope' })
  fireEvent.click(confirmButton())
  await waitFor(() => { expect(screen.getByText(en['error.generic'])).not.toBeNull() })
})

it('releases the opener lock even when the failure arrives after unmounting', async () => {
  const d = deferredChain()
  const onBusyChange = vi.fn()
  const view = render(
    <SyncConfirmModal
      snapshot={snapshot()} onAction={vi.fn(d.action)} onClose={vi.fn()} onBusyChange={onBusyChange} onError={vi.fn()} t={t}
    />,
  )
  fireEvent.click(confirmButton())
  view.unmount()
  await d.settle({ ok: false, error: 'merge conflicted' })
  expect(onBusyChange.mock.calls).toEqual([[true], [false]])
})

it('drops a thrown failure that lands after unmounting', async () => {
  let fail: (error: unknown) => void = () => {}
  const view = render(
    <SyncConfirmModal
      snapshot={snapshot()}
      onAction={vi.fn((): Promise<ActionReply> => new Promise((_resolve, reject) => { fail = reject }))}
      onClose={vi.fn()}
      onBusyChange={vi.fn()}
      onError={vi.fn()}
      t={t}
    />,
  )
  fireEvent.click(confirmButton())
  view.unmount()
  await act(async () => { fail(new Error('socket closed')) })
  expect(document.querySelector('.gp-modal-backdrop')).toBeNull()
})

it('swallows a second press that lands before React repaints the busy state', async () => {
  const d = deferredChain()
  const onAction = vi.fn(d.action)
  render(<SyncConfirmModal snapshot={snapshot()} onAction={onAction} onClose={vi.fn()} onBusyChange={vi.fn()} onError={vi.fn()} t={t} />)
  act(() => {
    fireEvent.click(confirmButton())
    fireEvent.click(confirmButton())
  })
  expect(onAction).toHaveBeenCalledTimes(1)
  await d.settle({ ok: false, error: 'merge conflicted' })
})

it('refuses a press whose snapshot stopped diverging', async () => {
  const onAction = vi.fn(async (): Promise<ActionReply> => ({ ok: true }))
  const onClose = vi.fn()
  const element = (snap: GitSnapshot): JSX.Element =>
    <SyncConfirmModal snapshot={snap} onAction={onAction} onClose={onClose} onBusyChange={vi.fn()} onError={vi.fn()} t={t} />
  const view = render(element(snapshot()))
  // Root, branch and HEAD are untouched, so the dialog is still up and its
  // confirm is enabled — but the branch is no longer diverged.
  view.rerender(element(snapshot({ behind: 0 })))
  expect(screen.getByRole('dialog')).not.toBeNull()
  fireEvent.click(confirmButton())
  expect(onAction, 'the chain is resolved against the fresh snapshot').not.toHaveBeenCalled()
  expect(onClose).toHaveBeenCalled()
})

it('disables the confirm and asks the opener to close once the checkout moves', async () => {
  const onClose = vi.fn()
  const element = (snap: GitSnapshot): JSX.Element =>
    <SyncConfirmModal
      snapshot={snap} onAction={vi.fn(async (): Promise<ActionReply> => ({ ok: true }))}
      onClose={onClose} onBusyChange={vi.fn()} onError={vi.fn()} t={t}
    />
  const view = render(element(snapshot()))
  expect(confirmButton().disabled).toBe(false)
  view.rerender(element(snapshot({ head: 'ccc3333' })))
  expect(confirmButton().disabled).toBe(true)
  expect(onClose, 'a stale confirmation is dropped, not retargeted').toHaveBeenCalledTimes(1)
})

it('refuses a press whose checkout moved under an unrepainted button', async () => {
  const onAction = vi.fn(async (): Promise<ActionReply> => ({ ok: true }))
  const onClose = vi.fn()
  const element = (snap: GitSnapshot): JSX.Element =>
    <SyncConfirmModal snapshot={snap} onAction={onAction} onClose={onClose} onBusyChange={vi.fn()} onError={vi.fn()} t={t} />
  const view = render(element(snapshot()))
  // Both the re-parent and the press are handed to React before it paints, so
  // the button the browser delivered the click to is still the enabled one.
  const button = confirmButton()
  act(() => { view.rerender(element(snapshot({ head: 'ccc3333' }))) })
  fireEvent.click(button)
  expect(onAction, 'the write resolves against the committed snapshot, not the pressed one').not.toHaveBeenCalled()
  expect(onClose).toHaveBeenCalled()
})

it('closes without syncing when the user cancels', () => {
  const { onClose, onAction } = open()
  fireEvent.click(screen.getByRole('button', { name: en['common.cancel'] }))
  expect(onClose).toHaveBeenCalledTimes(1)
  expect(onAction).not.toHaveBeenCalled()
})
