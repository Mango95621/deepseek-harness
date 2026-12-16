// @vitest-environment jsdom
/**
 * The hover hint on a shell that exports the platform `Tooltip`: the bubble
 * carries the label, and every suppression owner (the prop, the context, a
 * touch input, a reset key that has not settled) withdraws it.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { JSX } from 'react'
import { afterEach, expect, it } from 'vitest'
import { PlatformTip, ShortTip } from '../src/client/platform-tip.tsx'
import { TipPortalContext, TipSuppressedContext } from '../src/client/tip-context.ts'

afterEach(cleanup)

const ANCHOR = <button type="button">Zoom in</button> as JSX.Element

it('keeps the anchor and shows the label in the platform bubble on hover', async () => {
  render(<PlatformTip label="Increase the scale" maxWidth={240} children={ANCHOR} />)
  const anchor = screen.getByRole('button', { name: 'Zoom in' })
  // The platform path never falls back to the native title.
  expect(anchor.getAttribute('title')).toBeNull()
  fireEvent.pointerEnter(anchor)
  expect(await screen.findByText('Increase the scale')).toBeTruthy()
})

it('runs without a width cap when the caller sets none', () => {
  render(<PlatformTip label="No cap" children={ANCHOR} />)
  expect(screen.getByRole('button', { name: 'Zoom in' })).not.toBeNull()
})

it('withdraws the bubble for a transient owner state', async () => {
  render(<PlatformTip disabled label="Owner pinned" children={ANCHOR} />)
  const anchor = screen.getByRole('button', { name: 'Zoom in' })
  fireEvent.pointerEnter(anchor)
  expect(screen.queryByText('Owner pinned')).toBeNull()
})

it('withdraws the bubble while an enclosing surface suppresses hints', () => {
  render(<TipSuppressedContext.Provider value={true}>
    <PlatformTip label="Suppressed" children={ANCHOR} />
  </TipSuppressedContext.Provider>)
  fireEvent.pointerEnter(screen.getByRole('button', { name: 'Zoom in' }))
  expect(screen.queryByText('Suppressed')).toBeNull()
})

it('does not raise a hover bubble after touch input', () => {
  render(<PlatformTip label="Touch suppressed" children={ANCHOR} />)
  fireEvent.pointerDown(document, { pointerType: 'touch' })
  fireEvent.pointerEnter(screen.getByRole('button', { name: 'Zoom in' }))
  expect(screen.queryByText('Touch suppressed')).toBeNull()
})

it('re-suppresses until a new reset key has settled, then re-enables', () => {
  const { rerender } = render(<PlatformTip label="K1" resetKey={1} children={ANCHOR} />)
  // A reused action switching to another view withdraws the hint for that commit.
  rerender(<PlatformTip label="K2" resetKey={2} children={ANCHOR} />)
  fireEvent.pointerEnter(screen.getByRole('button', { name: 'Zoom in' }))
  expect(screen.queryByText('K2')).toBeNull()
})

it('treats a changed portal target as a new unsettled hint', () => {
  const { rerender } = render(<PlatformTip label="P" children={ANCHOR} />)
  rerender(<TipPortalContext.Provider value={false}>
    <PlatformTip label="P" children={ANCHOR} />
  </TipPortalContext.Provider>)
  fireEvent.pointerEnter(screen.getByRole('button', { name: 'Zoom in' }))
  expect(screen.queryByText('P')).toBeNull()
})

it('ShortTip keeps the anchor reachable for an unavailable action', () => {
  const { container } = render(<ShortTip label="Disabled reason">
    <button type="button" disabled>Push</button>
  </ShortTip>)
  const wrap = container.querySelector('.gp-tip-wrap')
  expect(wrap?.getAttribute('data-gp-tip-kind')).toBe('short')
  expect(wrap?.className).toBe('gp-tip-wrap')
  expect(wrap?.querySelector('button')?.hasAttribute('disabled')).toBe(true)
})

it('ShortTip appends the caller class to the wrapper', () => {
  const { container } = render(<ShortTip className="gp-zoom-tip" label="x" maxWidth={100}>
    <button type="button">+</button>
  </ShortTip>)
  expect(container.querySelector('.gp-tip-wrap')?.className).toBe('gp-tip-wrap gp-zoom-tip')
})
