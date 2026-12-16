// @vitest-environment jsdom
/**
 * SyncConfirmModal's reading of a chain result, with the two-step chain itself
 * stubbed. `runSyncChain` normally fills a fallback message into both halves of
 * its reply, so the dialog's own text fallbacks — and its push-phase claim on a
 * result that carries neither text nor a snapshot — surface only when a result
 * arrives without them. Those branches decide whether a failure is shown at all.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { SyncChainResult } from '../src/client/sync-flow.ts'
import type { OpT } from '../src/client/ops-modals.tsx'
import { en } from '../src/client/locales.ts'
import type { GitAction, GitRemote, GitSnapshot } from '../src/client/types.ts'

const runSyncChain = vi.hoisted(() =>
  vi.fn<(onAction: (action: GitAction) => Promise<unknown>, fallback: string) => Promise<SyncChainResult>>())
vi.mock('../src/client/sync-flow.ts', () => ({ runSyncChain }))

const { SyncConfirmModal } = await import('../src/client/SyncConfirmModal.tsx')

afterEach(() => { cleanup(); runSyncChain.mockReset() })

const t: OpT = (key, params) => {
  let text = en[key]
  for (const [name, value] of Object.entries(params ?? {})) text = text.replaceAll(`{${name}}`, String(value))
  return text
}

const REMOTE: GitRemote = { name: 'origin', url: 'git@github.com:acme/repo.git', webUrl: null, host: 'github.com', hostKind: 'github' }

const EMPTY_STATS = {
  fileCount: 0, staged: 0, modified: 0, untracked: 0, insertions: 0, deletions: 0,
  lastChangeAt: null, headCommittedAt: null, partial: false,
}

const SNAPSHOT: GitSnapshot = {
  root: '/repo', branch: 'main', head: 'aaa1111', unborn: false, dirty: false,
  staged: 0, modified: 0, untracked: 0, ahead: 3, behind: 2, hasUpstream: true,
  remoteCandidates: [], remote: REMOTE, lastCommit: null, changes: [],
  stats: EMPTY_STATS,
  truncated: false, refreshIntervalMs: 0, showInputPill: false, defaultDiffView: 'split',
  graphStyle: 'compact', fontDelta: 0, suggestEnabled: false, checkedAt: 1,
  capabilities: { syncMerge: true },
}

function open(): { onClose: ReturnType<typeof vi.fn>; onError: ReturnType<typeof vi.fn> } {
  const onClose = vi.fn()
  const onError = vi.fn()
  render(<SyncConfirmModal snapshot={SNAPSHOT} onAction={vi.fn()} onClose={onClose} onError={onError} t={t} />)
  return { onClose, onError }
}

const confirmButton = (): HTMLButtonElement => screen.getByRole('button', { name: en['sync.confirm'] })

it('passes the generic text to the chain as its fallback', async () => {
  runSyncChain.mockResolvedValue({ ok: true })
  open()
  fireEvent.click(confirmButton())
  await waitFor(() => { expect(runSyncChain).toHaveBeenCalledTimes(1) })
  expect(runSyncChain.mock.calls[0]?.[1]).toBe(en['error.generic'])
})

it('reads a push failure with no reason as the generic text', async () => {
  runSyncChain.mockResolvedValue({ ok: false, phase: 'push' })
  const { onError, onClose } = open()
  fireEvent.click(confirmButton())
  await waitFor(() => { expect(onError).toHaveBeenCalledWith(t('sync.pushFailed', { reason: en['error.generic'] })) })
  expect(onClose).toHaveBeenCalledTimes(1)
})

it('accepts a push failure that carries a snapshot but no reason', async () => {
  runSyncChain.mockResolvedValue({ ok: false, phase: 'push', snapshot: SNAPSHOT })
  const { onError } = open()
  fireEvent.click(confirmButton())
  await waitFor(() => { expect(onError).toHaveBeenCalledWith(t('sync.pushFailed', { reason: en['error.generic'] })) })
})

it('shows a merge failure with no reason as the generic text', async () => {
  runSyncChain.mockResolvedValue({ ok: false, phase: 'merge' })
  const { onError, onClose } = open()
  fireEvent.click(confirmButton())
  await waitFor(() => { expect(screen.getByText(en['error.generic'])).not.toBeNull() })
  expect(onError, 'a merge failure belongs to the dialog').not.toHaveBeenCalled()
  expect(onClose).not.toHaveBeenCalled()
})

it('shows a failure that names no phase at all', async () => {
  runSyncChain.mockResolvedValue({ ok: false })
  open()
  fireEvent.click(confirmButton())
  await waitFor(() => { expect(screen.getByText(en['error.generic'])).not.toBeNull() })
})
