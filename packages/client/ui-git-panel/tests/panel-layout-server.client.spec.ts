/**
 * usePanelLayout where there is no browser to measure: a render without a
 * `window` (server rendering, a test host) must publish the unsqueezed layout
 * instead of throwing, must not register window listeners, and must still give a
 * definite answer when something does hand it a box to measure.
 *
 * Runs in the default Node environment, so `window` is genuinely absent — the
 * jsdom suite beside this one always has one and can never take these paths.
 */
import { afterEach, expect, it, vi } from 'vitest'
import { mount } from './hook-harness.ts'
import { usePanelLayout } from '../src/client/layout.ts'

/** Minimal observer stand-in: the harness never needs it to fire by itself. */
class SilentObserver {
  observe (): void {}
  unobserve (): void {}
  disconnect (): void {}
}

afterEach(() => { vi.unstubAllGlobals() })

it('publishes the unsqueezed layout when no window exists to measure', () => {
  const driver = mount(() => usePanelLayout(null))
  expect(driver.value).toEqual({ compact: false, short: false, width: 0 })
  driver.unmount()
})

it('keeps publishing that layout across re-renders', () => {
  const driver = mount(() => usePanelLayout(null))
  driver.rerender()
  expect(driver.value).toEqual({ compact: false, short: false, width: 0 })
  driver.unmount()
})

it('measures a box it is handed even where the screen fact cannot be read', () => {
  // Without this answer the layout would stay unmeasured forever: nothing else
  // fills the phone fact in, and the position is part of the returned object.
  vi.stubGlobal('ResizeObserver', SilentObserver)
  const el = { clientWidth: 400, clientHeight: 900 } as HTMLElement
  const driver = mount(() => usePanelLayout(el))
  driver.rerender()
  expect(driver.value).toEqual({ compact: true, short: false, width: 400, phone: false })
  driver.unmount()
})
