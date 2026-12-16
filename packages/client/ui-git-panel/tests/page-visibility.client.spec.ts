// @vitest-environment jsdom
/**
 * usePageVisibility: the React face of the shared Page Visibility source.
 *
 * Polling and query hooks gate on this fact, so the promises are: the first
 * render already answers with the document's state (no visible flash before the
 * effect runs), the answer follows every real change of the platform's
 * `visibilitychange`, an event that reports no change causes no re-render, and
 * unmounting withdraws the subscription it took.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import { usePageVisibility } from '../src/client/use-page-visibility.ts'

/** jsdom models `document.hidden` as a constant, so the test drives it. */
let hidden = false

/** Change the platform's answer and let it notify, as the browser does. */
const setHidden = (value: boolean): void => {
  hidden = value
  act(() => { document.dispatchEvent(new Event('visibilitychange')) })
}

beforeEach(() => {
  hidden = false
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
})

afterEach(() => { cleanup() })

describe('usePageVisibility', () => {
  it('reports a visible page on the first render', () => {
    const { result } = renderHook(() => usePageVisibility())
    expect(result.current).toBe(true)
  })

  it('answers hidden on the first render when the document starts hidden', () => {
    // A hidden page must never render as visible first: the initial state is
    // read during render, not corrected by the effect.
    hidden = true
    const { result } = renderHook(() => usePageVisibility())
    expect(result.current).toBe(false)
  })

  it('follows the page being hidden and shown again', () => {
    const { result } = renderHook(() => usePageVisibility())
    setHidden(true)
    expect(result.current).toBe(false)
    setHidden(false)
    expect(result.current).toBe(true)
  })

  it('does not re-render on an event that reports no change', () => {
    let renders = 0
    renderHook(() => { renders++; return usePageVisibility() })
    const settled = renders
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(renders, 'an unchanged visibility must not re-render its readers').toBe(settled)
  })

  it('withdraws its subscription on unmount', () => {
    const removed = vi.spyOn(document, 'removeEventListener')
    const { unmount } = renderHook(() => usePageVisibility())
    unmount()
    expect(removed.mock.calls.filter(([type]) => type === 'visibilitychange')).toHaveLength(1)
    // A late event after unmount must not reach a disposed component.
    expect(() => { setHidden(true) }).not.toThrow()
    removed.mockRestore()
  })
})
