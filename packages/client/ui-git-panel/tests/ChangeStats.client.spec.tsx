// @vitest-environment jsdom
/**
 * The changes-page statistics bar: which chips appear for which counts, the
 * partial-run hint, and the wide vs compact arrangement of the timestamps.
 */
import { cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ChangeStats } from '../src/client/ChangeStats.tsx'
import { en } from '../src/client/locales.ts'
import type { GitKey } from '../src/client/locales.ts'
import type { WorktreeStats } from '../src/client/types.ts'

afterEach(cleanup)

const NOW = Date.UTC(2024, 4, 1, 12, 0, 0)

function t(key: GitKey, params?: Record<string, string | number>): string {
  let s: string = en[key] ?? key
  for (const [name, value] of Object.entries(params ?? {})) s = s.split(`{${name}}`).join(String(value))
  return s
}

function stats(overrides: Partial<WorktreeStats> = {}): WorktreeStats {
  return {
    fileCount: 3, staged: 0, modified: 0, untracked: 0,
    insertions: 12, deletions: 4, lastChangeAt: null, headCommittedAt: null, partial: false,
    ...overrides,
  }
}

beforeEach(() => { vi.useFakeTimers({ now: NOW }) })
afterEach(() => { vi.useRealTimers() })

it('always shows the file count and the +/- pair', () => {
  const { container } = render(<ChangeStats stats={stats()} t={t} />)
  expect(container.textContent).toContain('3 Files')
  expect(container.querySelector('.gp-stats__add')?.textContent).toBe('+12')
  expect(container.querySelector('.gp-stats__del')?.textContent).toBe('−4')
})

it('adds one tinted chip per non-zero state count and drops the empty ones', () => {
  const { container } = render(<ChangeStats stats={stats({ staged: 2, modified: 0, untracked: 5 })} t={t} />)
  expect(container.querySelector('.gp-stats__item--staged')?.textContent).toContain('2')
  expect(container.querySelector('.gp-stats__item--modified')).toBeNull()
  expect(container.querySelector('.gp-stats__item--untracked')?.textContent).toContain('5')
})

it('shows the modified chip when tracked files carry worktree edits', () => {
  const { container } = render(<ChangeStats stats={stats({ modified: 4 })} t={t} />)
  expect(container.querySelector('.gp-stats__item--modified')?.textContent).toContain('4')
  expect(container.querySelector('.gp-stats__item--staged')).toBeNull()
  expect(container.querySelector('.gp-stats__item--untracked')).toBeNull()
})

it('flags a partial run with a hint chip carrying its accessible name', () => {
  const { container } = render(<ChangeStats stats={stats({ partial: true })} t={t} />)
  const chip = container.querySelector('.gp-stats__partial')
  expect(chip?.textContent).toBe(en['stats.partial'])
  expect(chip?.getAttribute('aria-label')).toBe(en['stats.partial'])
})

it('renders each timestamp in the shared wrap group with an absolute title', () => {
  const { container } = render(<ChangeStats
    stats={stats({ lastChangeAt: NOW - 60_000, headCommittedAt: '2024-04-30T12:00:00.000Z' })}
    t={t}
  />)
  const times = container.querySelector('.gp-stats__times')
  expect(times?.children.length).toBe(2)
  expect(times?.children[0]?.getAttribute('title')).toBeTruthy()
  expect(times?.children[1]?.getAttribute('title')).toBeTruthy()
})

it('omits the whole time group when neither timestamp is known', () => {
  const { container } = render(<ChangeStats stats={stats()} t={t} />)
  expect(container.querySelector('.gp-stats__times')).toBeNull()
})

it('compact layout leads with the counts and keeps the times on a second line', () => {
  const { container } = render(<ChangeStats compact stats={stats({ lastChangeAt: NOW })} t={t} />)
  const root = container.querySelector('.gp-stats')
  expect(root?.className).toContain('gp-stats--compact')
  expect(root?.className).toContain('gp-stats--timed')
  expect(container.querySelector('.gp-stats__main')).not.toBeNull()
})

it('compact layout drops the time line when the caller cannot spare the row', () => {
  const { container } = render(<ChangeStats compact showTimes={false} stats={stats({ lastChangeAt: NOW })} t={t} />)
  expect(container.querySelector('.gp-stats')?.className).not.toContain('gp-stats--timed')
  expect(container.querySelector('.gp-stats__times')).toBeNull()
})
