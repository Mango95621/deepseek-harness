// @vitest-environment jsdom
/**
 * The publish confirmation (`git push -u <remote> HEAD`). Two behaviours carry
 * the weight: the scope captured at open time — a repository, branch, HEAD or
 * primary-remote change under the dialog invalidates the confirmation instead
 * of publishing something the user never approved — and the partial-push
 * refusal, which retires the control and so must be reported outside the dialog
 * rather than swallowed by it.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { PublishModal } from '../src/client/PublishModal.tsx'
import type { ActionReply } from '../src/client/op-runner.ts'
import type { OpT } from '../src/client/ops-modals.tsx'
import { en } from '../src/client/locales.ts'
import type { GitAction, GitRemote, GitSnapshot } from '../src/client/types.ts'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

/** An `onAction` whose reply the test chooses, so the dialog can be observed mid-flight. */
function deferred(): { action: (action: GitAction) => Promise<ActionReply>; settle: (reply: ActionReply) => Promise<void> } {
  let release: (reply: ActionReply) => void = () => {}
  const pending = new Promise<ActionReply>((resolve) => { release = resolve })
  return {
    action: () => pending,
    settle: async (reply) => { await act(async () => { release(reply); await pending }) },
  }
}

const t: OpT = (key, params) => {
  let text = en[key]
  for (const [name, value] of Object.entries(params ?? {})) text = text.replaceAll(`{${name}}`, String(value))
  return text
}

const REMOTE: GitRemote = { name: 'origin', url: 'git@github.com:acme/repo.git', webUrl: 'https://github.com/acme/repo', host: 'github.com', hostKind: 'github' }

/** A branch that exists only locally: no upstream, no same-named remote branch. */
const EMPTY_STATS = {
  fileCount: 0, staged: 0, modified: 0, untracked: 0, insertions: 0, deletions: 0,
  lastChangeAt: null, headCommittedAt: null, partial: false,
}

function snapshot(over: Partial<GitSnapshot> = {}): GitSnapshot {
  return {
    root: '/repo', branch: 'topic', head: 'abc1234', unborn: false, dirty: false,
    staged: 0, modified: 0, untracked: 0, ahead: 0, behind: 0, hasUpstream: false,
    remoteCandidates: [], remote: REMOTE, lastCommit: null, changes: [],
    stats: EMPTY_STATS,
    truncated: false, refreshIntervalMs: 0, showInputPill: false, defaultDiffView: 'split',
    graphStyle: 'compact', fontDelta: 0, suggestEnabled: false, checkedAt: 1,
    ...over,
  }
}

interface Harness {
  readonly onAction: ReturnType<typeof vi.fn>
  readonly onClose: ReturnType<typeof vi.fn>
  readonly onReport: ReturnType<typeof vi.fn>
  readonly onBusyChange: ReturnType<typeof vi.fn>
  readonly view: ReturnType<typeof render>
}

function open(
  over: Partial<GitSnapshot> = {},
  reply: ActionReply = { ok: true },
  props: Partial<Parameters<typeof PublishModal>[0]> = {},
): Harness {
  const onAction = vi.fn(async (_action: GitAction): Promise<ActionReply> => reply)
  const onClose = vi.fn()
  const onReport = vi.fn()
  const onBusyChange = vi.fn()
  const element = (snap: GitSnapshot): ReturnType<typeof render> =>
    render(
      <PublishModal
        snapshot={snap} onAction={onAction} onClose={onClose} onReport={onReport} t={t} onBusyChange={onBusyChange} {...props}
      />,
    )
  return { onAction, onClose, onReport, onBusyChange, view: element(snapshot(over)) }
}

const confirmButton = (): HTMLButtonElement => screen.getByRole('button', { name: en['status.publishConfirm'] })

it('names the branch and the remote that would carry it', () => {
  open()
  expect(screen.getByRole('dialog', { name: en['status.publishConfirmTitle'] })).not.toBeNull()
  const body = en['status.publishConfirmBody'].replace('{branch}', 'topic').replace('{remote}', 'origin')
  expect(screen.getByText(body)).not.toBeNull()
})

it('falls back to HEAD and origin when the snapshot names neither', () => {
  open({ branch: null, remote: null })
  const body = en['status.publishConfirmBody'].replace('{branch}', 'HEAD').replace('{remote}', 'origin')
  expect(screen.getByText(body)).not.toBeNull()
})

it('appends the follow-tags note only when the host pushes tags', () => {
  open({ capabilities: { tagPush: true } })
  // The note rides the same text node, on its own line; the DOM matcher reads
  // it with whitespace collapsed.
  const body = en['status.publishConfirmBody'].replace('{branch}', 'topic').replace('{remote}', 'origin')
  expect(screen.getByText(`${body} ${en['status.followTagsHint']}`)).not.toBeNull()
  cleanup()
  open()
  expect(screen.queryByText(en['status.followTagsHint'])).toBeNull()
})

it('sends the publish action for the confirmed remote and closes on success', async () => {
  const { onAction, onClose, onBusyChange } = open()
  fireEvent.click(confirmButton())
  await waitFor(() => { expect(onClose).toHaveBeenCalledTimes(1) })
  expect(onAction).toHaveBeenCalledWith({ kind: 'publish', remote: 'origin' })
  expect(onBusyChange.mock.calls, 'the opener locks for the request and unlocks after').toEqual([[true], [false]])
})

it('shows the busy overlay and locks the dialog while publishing', async () => {
  let release: ((reply: ActionReply) => void) | undefined
  const onAction = vi.fn(() => new Promise<ActionReply>((resolve) => { release = resolve }))
  render(<PublishModal snapshot={snapshot()} onAction={onAction} onClose={vi.fn()} onReport={vi.fn()} t={t} />)
  fireEvent.click(confirmButton())
  await waitFor(() => { expect(screen.getByText(en['status.publishing'])).not.toBeNull() })
  expect(confirmButton().disabled).toBe(true)
  expect(screen.getByRole('button', { name: en['common.close'] }).hasAttribute('disabled')).toBe(true)
  expect(onAction).toHaveBeenCalledTimes(1)
  fireEvent.click(confirmButton())
  expect(onAction, 'a double press does not publish twice').toHaveBeenCalledTimes(1)
  release?.({ ok: true })
  await waitFor(() => { expect(screen.queryByText(en['status.publishing'])).toBeNull() })
})

it('keeps a refusal inside the dialog so the user can read it', async () => {
  const { onReport, onClose } = open({}, { ok: false, error: 'remote rejected the branch' })
  fireEvent.click(confirmButton())
  await waitFor(() => { expect(screen.getByText('remote rejected the branch')).not.toBeNull() })
  expect(onReport, 'an ordinary failure stays in the dialog').not.toHaveBeenCalled()
  expect(onClose).not.toHaveBeenCalled()
})

it('falls back to the generic message when the refusal carries no text', async () => {
  open({}, { ok: false })
  fireEvent.click(confirmButton())
  await waitFor(() => { expect(screen.getByText(en['error.generic'])).not.toBeNull() })
})

it('reports a partial push outside the dialog, which then closes', async () => {
  const { onReport, onClose } = open({}, { ok: false, error: 'tag rejected', errorCode: 'push-partial' })
  fireEvent.click(confirmButton())
  await waitFor(() => { expect(onClose).toHaveBeenCalledTimes(1) })
  expect(onReport).toHaveBeenCalledWith('tag rejected')
})

it('reports a partial push with no message as the generic failure', async () => {
  const { onReport } = open({}, { ok: false, errorCode: 'push-partial' })
  fireEvent.click(confirmButton())
  await waitFor(() => { expect(onReport).toHaveBeenCalledWith(en['error.generic']) })
})

it('surfaces a thrown transport failure as an Error message', async () => {
  const onAction = vi.fn(async (): Promise<ActionReply> => { throw new Error('socket closed') })
  render(<PublishModal snapshot={snapshot()} onAction={onAction} onClose={vi.fn()} onReport={vi.fn()} t={t} />)
  fireEvent.click(confirmButton())
  await waitFor(() => { expect(screen.getByText('socket closed')).not.toBeNull() })
})

it('surfaces a non-Error rejection as the generic failure', async () => {
  const onAction = vi.fn(async (): Promise<ActionReply> => { throw 'nope' })
  render(<PublishModal snapshot={snapshot()} onAction={onAction} onClose={vi.fn()} onReport={vi.fn()} t={t} />)
  fireEvent.click(confirmButton())
  await waitFor(() => { expect(screen.getByText(en['error.generic'])).not.toBeNull() })
})

it('drops a confirmation whose repository scope moved under it', async () => {
  const onClose = vi.fn()
  const onAction = vi.fn(async (): Promise<ActionReply> => ({ ok: true }))
  const view = render(<PublishModal snapshot={snapshot()} onAction={onAction} onClose={onClose} onReport={vi.fn()} t={t} />)
  expect(screen.queryByRole('dialog')).not.toBeNull()
  view.rerender(<PublishModal snapshot={snapshot({ head: 'def5678' })} onAction={onAction} onClose={onClose} onReport={vi.fn()} t={t} />)
  expect(screen.queryByRole('dialog'), 'a moved HEAD is a different publish target').toBeNull()
})

it('asks the opener to close when an upstream appears for the same branch', async () => {
  const onClose = vi.fn()
  const onAction = vi.fn(async (): Promise<ActionReply> => ({ ok: true }))
  const view = render(<PublishModal snapshot={snapshot()} onAction={onAction} onClose={onClose} onReport={vi.fn()} t={t} />)
  expect(onClose).not.toHaveBeenCalled()
  view.rerender(<PublishModal snapshot={snapshot({ hasUpstream: true })} onAction={onAction} onClose={onClose} onReport={vi.fn()} t={t} />)
  expect(onClose, 'the branch no longer needs publishing').toHaveBeenCalledTimes(1)
})

it('refuses a press whose snapshot stopped qualifying without a scope change', async () => {
  const onAction = vi.fn(async (): Promise<ActionReply> => ({ ok: true }))
  const element = (over: Partial<GitSnapshot>): JSX.Element =>
    <PublishModal snapshot={snapshot(over)} onAction={onAction} onClose={vi.fn()} onReport={vi.fn()} t={t} />
  const view = render(element({}))
  // A same-named remote branch appears: publishing is no longer the action, yet
  // root, branch, HEAD and the remote name are untouched, so the dialog is up.
  view.rerender(element({ remoteCandidates: [REMOTE] }))
  expect(screen.getByRole('dialog')).not.toBeNull()
  fireEvent.click(confirmButton())
  expect(onAction, 'the write is resolved against the fresh snapshot, not the opened one').not.toHaveBeenCalled()
})

it('preserves a refusal when the refresh that retires publish reveals it', async () => {
  const onReport = vi.fn()
  const onClose = vi.fn()
  const onAction = vi.fn(async (): Promise<ActionReply> => ({ ok: false, error: 'rejected', errorCode: 'push-tag-rejected' }))
  const view = render(<PublishModal snapshot={snapshot()} onAction={onAction} onClose={onClose} onReport={onReport} t={t} />)
  fireEvent.click(confirmButton())
  await waitFor(() => { expect(screen.getByText('rejected')).not.toBeNull() })
  // `push -u` set tracking without sending the branch: the control is gone, but
  // the reason the push failed must still reach the user.
  view.rerender(<PublishModal snapshot={snapshot({ hasUpstream: true })} onAction={onAction} onClose={onClose} onReport={onReport} t={t} />)
  expect(onClose).toHaveBeenCalledTimes(1)
  expect(onReport).toHaveBeenCalledWith('rejected')
})

it('ignores a confirm press once the target no longer qualifies', async () => {
  const onAction = vi.fn(async (): Promise<ActionReply> => ({ ok: true }))
  const view = render(<PublishModal snapshot={snapshot()} onAction={onAction} onClose={vi.fn()} onReport={vi.fn()} t={t} />)
  view.rerender(<PublishModal snapshot={snapshot({ remote: null })} onAction={onAction} onClose={vi.fn()} onReport={vi.fn()} t={t} />)
  const stale = document.querySelector<HTMLButtonElement>('.gp-modal__footer .gp-btn--primary')
  expect(stale, 'the dialog renders itself away once the remote is gone').toBeNull()
  expect(onAction).not.toHaveBeenCalled()
})

it('closes without publishing when the user cancels', () => {
  const { onClose, onAction } = open()
  fireEvent.click(screen.getByRole('button', { name: en['common.cancel'] }))
  expect(onClose).toHaveBeenCalledTimes(1)
  expect(onAction).not.toHaveBeenCalled()
})

it('swallows a second press that lands before React repaints the busy state', async () => {
  const d = deferred()
  const onAction = vi.fn(d.action)
  render(<PublishModal snapshot={snapshot()} onAction={onAction} onClose={vi.fn()} onReport={vi.fn()} t={t} />)
  // Both presses are timed inside one commit, so the second still sees the
  // enabled button; only the in-flight ref can refuse it.
  act(() => {
    fireEvent.click(confirmButton())
    fireEvent.click(confirmButton())
  })
  expect(onAction).toHaveBeenCalledTimes(1)
  await d.settle({ ok: true })
})

it('refuses to dismiss the dialog while the publish is in flight', async () => {
  const d = deferred()
  const onClose = vi.fn()
  render(<PublishModal snapshot={snapshot()} onAction={d.action} onClose={onClose} onReport={vi.fn()} t={t} />)
  fireEvent.click(confirmButton())
  fireEvent.click(screen.getByRole('button', { name: en['common.cancel'] }))
  expect(onClose, 'dismissing mid-flight would swallow the outcome').not.toHaveBeenCalled()
  await d.settle({ ok: true })
  expect(onClose).toHaveBeenCalledTimes(1)
})

it('does not report a partial push whose scope moved first', async () => {
  const d = deferred()
  const onClose = vi.fn()
  const onReport = vi.fn()
  const onAction = vi.fn(d.action)
  const view = render(<PublishModal snapshot={snapshot()} onAction={onAction} onClose={onClose} onReport={onReport} t={t} />)
  fireEvent.click(confirmButton())
  view.rerender(<PublishModal snapshot={snapshot({ head: 'def5678' })} onAction={onAction} onClose={onClose} onReport={onReport} t={t} />)
  expect(screen.queryByRole('dialog')).toBeNull()
  await d.settle({ ok: false, error: 'tag rejected', errorCode: 'push-partial' })
  expect(onReport, 'the refusal belongs to a publish the user no longer sees').not.toHaveBeenCalled()
  expect(onClose).toHaveBeenCalled()
})

it('drops an ordinary failure whose scope moved, and leaves no stale error', async () => {
  const d = deferred()
  const onAction = vi.fn(d.action)
  const onClose = vi.fn()
  const element = (head: string): JSX.Element =>
    <PublishModal snapshot={snapshot({ head })} onAction={onAction} onClose={onClose} onReport={vi.fn()} t={t} />
  const view = render(element('abc1234'))
  fireEvent.click(confirmButton())
  view.rerender(element('def5678'))
  await d.settle({ ok: false, error: 'rejected' })
  view.rerender(element('abc1234'))
  expect(screen.queryByText('rejected'), 'the dialog that comes back starts clean').toBeNull()
})

it('drops a thrown failure whose scope moved', async () => {
  let fail: (error: unknown) => void = () => {}
  const onAction = vi.fn((): Promise<ActionReply> => new Promise((_resolve, reject) => { fail = reject }))
  const onClose = vi.fn()
  const element = (head: string): JSX.Element =>
    <PublishModal snapshot={snapshot({ head })} onAction={onAction} onClose={onClose} onReport={vi.fn()} t={t} />
  const view = render(element('abc1234'))
  fireEvent.click(confirmButton())
  view.rerender(element('def5678'))
  await act(async () => { fail(new Error('socket closed')) })
  view.rerender(element('abc1234'))
  expect(screen.queryByText('socket closed')).toBeNull()
})

it('does not report a success as a partial push after unmounting', async () => {
  let release: ((reply: ActionReply) => void) | undefined
  const onAction = vi.fn(() => new Promise<ActionReply>((resolve) => { release = resolve }))
  const onClose = vi.fn()
  const onReport = vi.fn()
  const view = render(<PublishModal snapshot={snapshot()} onAction={onAction} onClose={onClose} onReport={onReport} t={t} />)
  fireEvent.click(confirmButton())
  view.unmount()
  release?.({ ok: false, error: 'dismissed', errorCode: 'push-partial' })
  await Promise.resolve()
  expect(onReport).not.toHaveBeenCalled()
})
