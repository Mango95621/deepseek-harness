// @vitest-environment jsdom
/**
 * The dismissible notice strip and its per-host dismissal ledger: a closed
 * notice stays hidden until its text changes, so a persistent poll result is
 * not re-announced right after the operator dismissed it.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { JSX } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { NoticeBar, useDismissedNotices } from '../src/client/notice.tsx'

afterEach(cleanup)

it('renders the text with a labelled close control and no live region by default', () => {
  const onClose = vi.fn()
  const { container } = render(<NoticeBar text="Index is locked" closeLabel="Dismiss" onClose={onClose} />)
  expect(screen.getByText('Index is locked')).toBeTruthy()
  expect(container.querySelector('.gp-notice')?.getAttribute('role')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
  expect(onClose).toHaveBeenCalledTimes(1)
})

it('announces a polled banner as a status region', () => {
  const { container } = render(<NoticeBar status text="Fetched" closeLabel="Dismiss" onClose={() => {}} />)
  expect(container.querySelector('.gp-notice')?.getAttribute('role')).toBe('status')
})

it('dismisses per text, ignores a repeat dismissal, and never hides a different text', () => {
  const ledger: { current: ReturnType<typeof useDismissedNotices> | null } = { current: null }
  function Probe(): JSX.Element {
    const notices = useDismissedNotices()
    ledger.current = notices
    return <button type="button" onClick={() => { notices.dismiss('a'); notices.dismiss('a') }}>dismiss</button>
  }
  render(<Probe />)
  const before: readonly [boolean, boolean] = [ledger.current!.isDismissed('a'), ledger.current!.isDismissed('b')]
  expect(before).toEqual([false, false])
  fireEvent.click(screen.getByRole('button'))
  expect(ledger.current!.isDismissed('a')).toBe(true)
  expect(ledger.current!.isDismissed('b')).toBe(false)
})
