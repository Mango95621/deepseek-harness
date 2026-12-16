// @vitest-environment jsdom
/**
 * The tight stacked layout's checkout bar: the absolute root path (elided from
 * the left, click-to-copy) beside the branch chip. The bar carries the same
 * identity the hidden left column would, so its two facts — where this checkout
 * is, and what is checked out — are pinned here, along with the copy feedback
 * the operator reads off the button's accessible name.
 */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { RepoBar } from '../src/client/overview-repobar.tsx'
import { en } from '../src/client/locales.ts'
import type { GitKey } from '../src/client/locales.ts'
import type { GitSnapshot } from '../src/client/types.ts'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const t = (key: GitKey, params?: Record<string, string | number>): string => {
  let s = en[key]
  for (const [name, value] of Object.entries(params ?? {})) s = s.replace(`{${name}}`, String(value))
  return s
}

function snap(overrides: Partial<GitSnapshot> = {}): GitSnapshot {
  return {
    root: '/home/dev/repo', branch: 'main', head: 'abc1234', unborn: false, dirty: false,
    staged: 0, modified: 0, untracked: 0, ahead: 0, behind: 0, hasUpstream: false,
    remote: null, lastCommit: null, changes: [],
    stats: {
      fileCount: 0, staged: 0, modified: 0, untracked: 0, insertions: 0, deletions: 0,
      lastChangeAt: null, headCommittedAt: null, partial: false,
    },
    truncated: false, refreshIntervalMs: 0, showInputPill: false,
    defaultDiffView: 'unified', graphStyle: 'parallel', fontDelta: 0, suggestEnabled: false,
    checkedAt: 1, stateFingerprint: 'same',
    ...overrides,
  }
}

function acceptClipboard(): void {
  vi.stubGlobal('navigator', { clipboard: { writeText: async () => {} } })
}

it('renders nothing when the snapshot carries no root', () => {
  const { container } = render(<RepoBar snapshot={snap({ root: '' })} t={t} />)
  expect(container.innerHTML).toBe('')
})

it('shows the root path elided from the left and the branch chip', () => {
  const { container, getByText } = render(<RepoBar snapshot={snap()} t={t} />)
  // The invisible LRM keeps a leading slash from reordering to the run's end.
  expect(container.querySelector('.gp-repobar__text')?.textContent).toBe('‎/home/dev/repo')
  expect(container.querySelector('.gp-repobar__path')?.getAttribute('aria-label')).toBe(en['overview.copyRoot'])
  expect(getByText('main')).toBeDefined()
  expect(container.querySelector('.gp-repobar__branch--detached')).toBeNull()
})

it('names a detached HEAD and marks the chip', () => {
  const { container, getByText } = render(<RepoBar snapshot={snap({ branch: null })} t={t} />)
  expect(getByText(en['pill.detached'])).toBeDefined()
  expect(container.querySelector('.gp-repobar__branch--detached')).not.toBeNull()
})

it('copies the absolute root on click and reports it on the button and live region', async () => {
  acceptClipboard()
  const writeText = vi.fn(async () => {})
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const { container } = render(<RepoBar snapshot={snap()} t={t} />)
  fireEvent.click(container.querySelector('.gp-repobar__path')!)
  await waitFor(() => { expect(container.querySelector('.gp-repobar__path')?.getAttribute('aria-label')).toBe(en['overview.rootCopied']) })
  expect(writeText).toHaveBeenCalledWith('/home/dev/repo')
  expect(container.querySelector('.gp-repobar__path--copied')).not.toBeNull()
  expect(container.querySelector('.gp-copy-live')?.textContent).toBe(en['overview.rootCopied'])
})

it('leaves the bar idle when the clipboard write is refused', async () => {
  vi.stubGlobal('navigator', {})
  const { container } = render(<RepoBar snapshot={snap()} t={t} />)
  fireEvent.click(container.querySelector('.gp-repobar__path')!)
  await waitFor(() => { expect(container.querySelector('.gp-copy-live')?.textContent).toBe('') })
  expect(container.querySelector('.gp-repobar__path--copied')).toBeNull()
  expect(container.querySelector('.gp-copy-live')?.getAttribute('aria-live')).toBe('polite')
})
