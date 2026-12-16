// @vitest-environment jsdom
/**
 * The "set upstream" chooser. Its first job is that the user picks the remote
 * explicitly: the candidate list is frozen at open (a fetch must not move the
 * rows under the pointer), origin is preselected and focused, and the write is
 * resolved against the *latest* snapshot so a remote that vanished is refused
 * rather than silently swapped. Its second job is the confirmation's lifetime:
 * a moved checkout drops it, a changed candidate set closes an untouched one,
 * and a failure keeps it — with its reason — on screen.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { JSX } from 'react'
import { SetUpstreamModal } from '../src/client/SetUpstreamModal.tsx'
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

const remote = (name: string, over: Partial<GitRemote> = {}): GitRemote =>
  ({ name, url: `git@github.com:acme/${name}.git`, webUrl: null, host: 'github.com', hostKind: 'github', ...over })

const ORIGIN = remote('origin')
const FORK = remote('fork', { host: null, url: 'https://gitlab.com/me/repo.git' })

/** A local branch with no upstream and at least one remote carrying it. */
const EMPTY_STATS = {
  fileCount: 0, staged: 0, modified: 0, untracked: 0, insertions: 0, deletions: 0,
  lastChangeAt: null, headCommittedAt: null, partial: false,
}

function snapshot(over: Partial<GitSnapshot> = {}): GitSnapshot {
  return {
    root: '/repo', branch: 'topic', head: 'abc1234', unborn: false, dirty: false,
    staged: 0, modified: 0, untracked: 0, ahead: 0, behind: 0, hasUpstream: false,
    remoteCandidates: [ORIGIN, FORK], remote: ORIGIN, lastCommit: null, changes: [],
    stats: EMPTY_STATS,
    truncated: false, refreshIntervalMs: 0, showInputPill: false, defaultDiffView: 'split',
    graphStyle: 'compact', fontDelta: 0, suggestEnabled: false, checkedAt: 1,
    ...over,
  }
}

const confirmButton = (): HTMLButtonElement => screen.getByRole('button', { name: en['status.setUpstream'] })
const radios = (): HTMLInputElement[] => screen.getAllByRole('radio')

interface Harness {
  readonly onAction: ReturnType<typeof vi.fn>
  readonly onClose: ReturnType<typeof vi.fn>
  readonly onBusyChange: ReturnType<typeof vi.fn>
  rerender: (over: Partial<GitSnapshot>) => void
  unmount: () => void
}

function open(
  over: Partial<GitSnapshot> = {},
  reply: ActionReply | ((action: GitAction) => Promise<ActionReply>) = { ok: true },
  probe?: (element: JSX.Element) => void,
): Harness {
  const onAction = vi.fn(typeof reply === 'function' ? reply : async (): Promise<ActionReply> => reply)
  const onClose = vi.fn()
  const onBusyChange = vi.fn()
  const element = (snap: GitSnapshot): JSX.Element =>
    <SetUpstreamModal snapshot={snap} onAction={onAction} onClose={onClose} t={t} onBusyChange={onBusyChange} />
  probe?.(element(snapshot(over)))
  const view = render(element(snapshot(over)))
  return { onAction, onClose, onBusyChange, rerender: next => view.rerender(element(snapshot(next))), unmount: view.unmount }
}

/** An `onAction` whose reply the test settles, so the dialog can be observed mid-flight. */
function deferred(): { action: (action: GitAction) => Promise<ActionReply>; settle: (reply: ActionReply) => Promise<void> } {
  let release: (reply: ActionReply) => void = () => {}
  const pending = new Promise<ActionReply>((resolve) => { release = resolve })
  return { action: () => pending, settle: async (reply) => { await act(async () => { release(reply); await pending }) } }
}

it('offers every remote carrying the branch, with origin preselected and focused', () => {
  open()
  expect(screen.getByRole('dialog', { name: en['status.setUpstream'] })).not.toBeNull()
  expect(screen.getByText(en['status.setUpstreamBody'].replace('{branch}', 'topic'))).not.toBeNull()
  const [origin, fork] = radios()
  expect(origin?.checked, 'origin is the preselected remote').toBe(true)
  expect(fork?.checked).toBe(false)
  expect(origin?.parentElement?.textContent).toBe('origin/topicgithub.com')
  expect(fork?.parentElement?.textContent, 'a hostless remote falls back to its URL').toBe('fork/topichttps://gitlab.com/me/repo.git')
  expect(document.activeElement, 'focus opens on the checked row, not on the first input').toBe(origin)
})

it('preselects the first remote when origin is not among the candidates', () => {
  open({ remoteCandidates: [FORK, remote('upstream')] })
  expect(radios()[0]?.checked).toBe(true)
  expect(radios()[0]?.parentElement?.textContent).toContain('fork/topic')
  expect(radios()[1]?.checked).toBe(false)
})

it('renders HEAD when the snapshot names no branch', () => {
  open({ branch: null })
  expect(radios()[0]?.parentElement?.textContent).toBe('origin/HEADgithub.com')
})

it('disables the write when no remote carries the branch', () => {
  open({ remoteCandidates: [] })
  expect(screen.queryAllByRole('radio')).toHaveLength(0)
  expect(confirmButton().disabled).toBe(true)
})

it('writes the tracking config for the chosen remote and closes', async () => {
  const { onAction, onClose, onBusyChange } = open()
  fireEvent.click(radios()[1]!)
  expect(radios()[1]?.checked).toBe(true)
  fireEvent.click(confirmButton())
  await waitFor(() => { expect(onClose).toHaveBeenCalledTimes(1) })
  expect(onAction).toHaveBeenCalledWith({ kind: 'set-upstream', remote: 'fork' })
  expect(onBusyChange.mock.calls).toEqual([[true], [false]])
})

it('does not send the choice when the candidate list is empty', () => {
  const { onAction } = open({ remoteCandidates: [] })
  fireEvent.click(confirmButton())
  expect(onAction).not.toHaveBeenCalled()
})

it('keeps a refusal on screen with its reason', async () => {
  const { onClose } = open({}, { ok: false, error: 'the remote branch moved' })
  fireEvent.click(confirmButton())
  await waitFor(() => { expect(screen.getByText('the remote branch moved')).not.toBeNull() })
  expect(onClose).not.toHaveBeenCalled()
  expect(confirmButton().disabled).toBe(false)
})

it('falls back to the generic text when a refusal carries no reason', async () => {
  open({}, { ok: false })
  fireEvent.click(confirmButton())
  await waitFor(() => { expect(screen.getByText(en['error.generic'])).not.toBeNull() })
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

it('shows the busy overlay and locks the dialog while the config write runs', async () => {
  const d = deferred()
  open({}, d.action)
  fireEvent.click(confirmButton())
  await waitFor(() => { expect(screen.getByText(en['status.settingUpstream'])).not.toBeNull() })
  expect(confirmButton().disabled).toBe(true)
  expect(screen.getByRole('button', { name: en['common.close'] }).hasAttribute('disabled')).toBe(true)
  await d.settle({ ok: true })
})

it('swallows a second press that lands before React repaints the busy state', async () => {
  const d = deferred()
  const onAction = vi.fn(d.action)
  render(<SetUpstreamModal snapshot={snapshot()} onAction={onAction} onClose={vi.fn()} t={t} />)
  act(() => {
    fireEvent.click(confirmButton())
    fireEvent.click(confirmButton())
  })
  expect(onAction).toHaveBeenCalledTimes(1)
  await d.settle({ ok: true })
})

it('refuses to dismiss the dialog while the config write is in flight', async () => {
  const d = deferred()
  const onClose = vi.fn()
  render(<SetUpstreamModal snapshot={snapshot()} onAction={vi.fn(d.action)} onClose={onClose} t={t} />)
  fireEvent.click(confirmButton())
  fireEvent.click(screen.getByRole('button', { name: en['common.cancel'] }))
  expect(onClose, 'the in-flight write owns the dialog').not.toHaveBeenCalled()
  await d.settle({ ok: true })
  expect(onClose).toHaveBeenCalledTimes(1)
})

it('drops the confirmation once the checkout moves', async () => {
  const { onClose, rerender } = open()
  rerender({ head: 'def5678' })
  expect(screen.queryByRole('dialog'), 'a moved HEAD is a different target').toBeNull()
  expect(onClose).toHaveBeenCalledTimes(1)
})

it('keeps a moved checkout open while its write is still running', async () => {
  const d = deferred()
  const onClose = vi.fn()
  const element = (head: string): JSX.Element =>
    <SetUpstreamModal snapshot={snapshot({ head })} onAction={vi.fn(d.action)} onClose={onClose} t={t} />
  const view = render(element('abc1234'))
  fireEvent.click(confirmButton())
  view.rerender(element('def5678'))
  expect(onClose, 'the running write reports its own outcome').not.toHaveBeenCalled()
  await d.settle({ ok: false, error: 'refused' })
  expect(screen.queryByText('refused'), 'no stale refusal outlives its checkout').toBeNull()
})

it('closes an untouched dialog when the candidate set changes', () => {
  const { onClose, rerender } = open()
  rerender({ remoteCandidates: [ORIGIN] })
  expect(screen.getByRole('dialog'), 'the rows still describe the choice the user saw').not.toBeNull()
  expect(onClose).toHaveBeenCalledTimes(1)
})

it('closes an untouched dialog when the branch stops qualifying', () => {
  const { onClose, rerender } = open()
  rerender({ unborn: true })
  expect(onClose).toHaveBeenCalledTimes(1)
})

it('keeps a failed dialog open when the candidate set changes under it', async () => {
  const { onClose, rerender } = open({}, { ok: false, error: 'refused' })
  fireEvent.click(confirmButton())
  await waitFor(() => { expect(screen.getByText('refused')).not.toBeNull() })
  rerender({ remoteCandidates: [ORIGIN] })
  expect(onClose, 'the error stays visible until the user cancels').not.toHaveBeenCalled()
  expect(screen.getByText('refused')).not.toBeNull()
})

it('keeps a changed candidate set open while a write is running', async () => {
  const d = deferred()
  const onClose = vi.fn()
  const element = (over: Partial<GitSnapshot>): JSX.Element =>
    <SetUpstreamModal snapshot={snapshot(over)} onAction={vi.fn(d.action)} onClose={onClose} t={t} />
  const view = render(element({}))
  fireEvent.click(confirmButton())
  view.rerender(element({ remoteCandidates: [ORIGIN] }))
  expect(onClose, 'the running write reports its own outcome').not.toHaveBeenCalled()
  await d.settle({ ok: true })
  expect(onClose).toHaveBeenCalledTimes(1)
})

it('drops a thrown failure that lands after unmounting', async () => {
  let fail: (error: unknown) => void = () => {}
  const view = render(
    <SetUpstreamModal
      snapshot={snapshot()}
      onAction={vi.fn((): Promise<ActionReply> => new Promise((_resolve, reject) => { fail = reject }))}
      onClose={vi.fn()}
      t={t}
    />,
  )
  fireEvent.click(confirmButton())
  view.unmount()
  await act(async () => { fail(new Error('socket closed')) })
  expect(document.querySelector('.gp-modal-backdrop')).toBeNull()
})

it('releases the opener lock even when the refusal arrives after unmounting', async () => {
  const d = deferred()
  const onBusyChange = vi.fn()
  const view = render(
    <SetUpstreamModal snapshot={snapshot()} onAction={vi.fn(d.action)} onClose={vi.fn()} t={t} onBusyChange={onBusyChange} />,
  )
  fireEvent.click(confirmButton())
  view.unmount()
  await d.settle({ ok: false, error: 'refused' })
  expect(onBusyChange.mock.calls).toEqual([[true], [false]])
})

it('drops a refusal that lands after the checkout moved', async () => {
  const d = deferred()
  const element = (head: string): JSX.Element =>
    <SetUpstreamModal snapshot={snapshot({ head })} onAction={vi.fn(d.action)} onClose={vi.fn()} t={t} />
  const view = render(element('abc1234'))
  fireEvent.click(confirmButton())
  view.rerender(element('def5678'))
  await d.settle({ ok: false, error: 'refused' })
  expect(screen.queryByText('refused')).toBeNull()
})

it('cancels without writing', () => {
  const { onClose, onAction } = open()
  fireEvent.click(screen.getByRole('button', { name: en['common.cancel'] }))
  expect(onClose).toHaveBeenCalledTimes(1)
  expect(onAction).not.toHaveBeenCalled()
})

it('renders no dialog when the checkout moved before the write was resolved', async () => {
  const { onAction, rerender } = open()
  rerender({ branch: 'other' })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(onAction).not.toHaveBeenCalled()
})

it('writes the remote the confirm was rendered with when the disqualifying update has not repainted yet', async () => {
  // A press delivered in the same batch as the update that disqualifies the target is dispatched against
  // the control the user actually saw, so the write resolves against that render's snapshot: the observed
  // remote is the one on screen, never a different one swapped in behind the user. The window is the
  // render/commit boundary — a click can only reach the handler with that snapshot or with the control
  // already disabled, which is why the guard below it stays cold for every dispatched gesture.
  const onAction = vi.fn(async () => ({ ok: true }))
  const element = (over: Record<string, unknown>): JSX.Element =>
    <SetUpstreamModal snapshot={snapshot(over)} onAction={onAction} onClose={vi.fn()} t={t} />
  const view = render(element({}))
  const button = confirmButton()
  expect(button.disabled).toBe(false)
  act(() => {
    view.rerender(element({ hasUpstream: true }))
    fireEvent.click(button)
  })
  expect(onAction).toHaveBeenCalledWith({ kind: 'set-upstream', remote: 'origin' })
})
