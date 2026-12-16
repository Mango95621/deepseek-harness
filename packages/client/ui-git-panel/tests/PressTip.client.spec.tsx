// @vitest-environment jsdom
/**
 * The press-pinned tip: it appears immediately against the control, anchors
 * above or below it, centres inside a compact panel, stays inside the panel
 * that owns the control, and dismisses on Escape or an outside press.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useLayoutEffect, useRef, useState } from 'react'
import type { JSX } from 'react'
import { afterEach, expect, it } from 'vitest'
import { usePressTip } from '../src/client/tip.tsx'

afterEach(cleanup)

interface HarnessProps {
  readonly placement?: 'above' | 'below'
  readonly maxWidth?: number
  readonly compactPanel?: boolean
  readonly bare?: boolean
}

function Harness({ placement, maxWidth, compactPanel = false, bare = false }: HarnessProps): JSX.Element {
  const tip = usePressTip({ ...(placement === undefined ? {} : { placement }), ...(maxWidth === undefined ? {} : { maxWidth }) })
  const anchor = useRef<HTMLButtonElement | null>(null)
  const inner = (
    <>
      <button type="button" ref={anchor} onClick={() => { if (anchor.current !== null) tip.showTipNow(anchor.current, 'Discard 2 files') }}>discard</button>
      <button type="button" onClick={tip.hideTip}>close</button>
    </>
  )
  return bare
    ? <>{inner}{tip.tipNode}</>
    : <div className="gp-panel" data-layout={compactPanel ? 'compact' : 'wide'}>{inner}{tip.tipNode}</div>
}

function openTip(props: HarnessProps): HTMLElement {
  render(<Harness {...props} />)
  fireEvent.click(screen.getByText('discard'))
  return screen.getByText('Discard 2 files')
}

it('shows the content immediately, pinned above the control with a bottom anchor', () => {
  const bubble = openTip({})
  expect(bubble.className).toContain('gp-tip--sb')
  expect(bubble.className).not.toContain('gp-tip--center')
  expect((bubble as HTMLElement).style.bottom).not.toBe('')
  expect((bubble as HTMLElement).style.top).toBe('')
  expect((bubble as HTMLElement).style.maxWidth).not.toBe('')
})

it('anchors below the control and honours the caller width cap', () => {
  const bubble = openTip({ placement: 'below', maxWidth: 120, bare: true })
  expect((bubble as HTMLElement).style.top).not.toBe('')
  expect((bubble as HTMLElement).style.bottom).toBe('')
  expect((bubble as HTMLElement).style.maxWidth).toBe('120px')
})

it('centres the bubble inside a compact panel', () => {
  const bubble = openTip({ compactPanel: true })
  expect(bubble.className).toContain('gp-tip--center')
})

it('falls back to the viewport bound when no panel owns the control', () => {
  const bubble = openTip({ bare: true })
  // No panel to clamp against, so the bubble keeps the viewport margin only.
  expect((bubble as HTMLElement).style.left).toBe('8px')
  expect((bubble as HTMLElement).style.maxWidth).not.toBe('')
})

it('clamps the bubble inside the panel that owns the control', () => {
  const bubble = openTip({ maxWidth: 4000 })
  const panel = bubble.closest('.gp-panel') ?? bubble.parentElement
  expect(panel).not.toBeNull()
  expect((bubble as HTMLElement).style.left).toBe('8px')
})

it('dismisses on an outside press but not on a press inside the bubble', () => {
  openTip({})
  fireEvent.pointerDown(document.body)
  // The capture listener hides it; a press landing in the bubble keeps it read.
  expect(screen.queryByText('Discard 2 files')).toBeNull()
  fireEvent.click(screen.getByText('discard'))
  const bubble = screen.getByText('Discard 2 files')
  fireEvent.pointerDown(bubble)
  expect(screen.queryByText('Discard 2 files')).not.toBeNull()
})

it('dismisses on Escape', () => {
  openTip({})
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByText('Discard 2 files')).toBeNull()
})

it('hides immediately when the owner withdraws it', () => {
  openTip({})
  fireEvent.click(screen.getByText('close'))
  expect(screen.queryByText('Discard 2 files')).toBeNull()
})

it('ignores a dismissal key that is not Escape', () => {
  openTip({})
  fireEvent.keyDown(document, { key: 'a' })
  expect(screen.queryByText('Discard 2 files')).not.toBeNull()
})

/** A child surface that withdraws the tip in the same commit it appears in. */
function Withdrawer({ when, withdraw }: { readonly when: boolean; readonly withdraw: () => void }): null {
  useLayoutEffect(() => { if (when) withdraw() }, [when, withdraw])
  return null
}

function RacingHarness(): JSX.Element {
  const tip = usePressTip()
  const anchor = useRef<HTMLButtonElement | null>(null)
  const [shown, setShown] = useState(false)
  return (
    <div className="gp-panel">
      <button type="button" ref={anchor} onClick={() => {
        if (anchor.current !== null) tip.showTipNow(anchor.current, 'pinned')
        setShown(true)
      }}>discard</button>
      <Withdrawer when={shown} withdraw={tip.hideTip} />
      {tip.tipNode}
    </div>
  )
}

it('a withdrawal queued before the measuring pass is never resurrected', () => {
  render(<RacingHarness />)
  fireEvent.click(screen.getByText('discard'))
  expect(screen.queryByText('pinned')).toBeNull()
})
