// @vitest-environment jsdom
/**
 * The changes tab's enlarged diff card.
 *
 * One flag decides everything the card is — the dialog attributes, the
 * backdrop, the focus lifecycle and the sibling pane's `inert` all hang off
 * `visible` — so the promise is that the flag is the conjunction of the user's
 * toggle with the surface's own facts: there is nothing to enlarge without a
 * diff, and in compact the user can drill back to the list while the toggle
 * stays on, which must not leave a dialog over the list.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, renderHook, act } from '@testing-library/react'
import { useRef } from 'react'
import { useDiffCard, DiffCardFocus, DiffCardBackdrop } from '../src/client/diff-card.ts'

const base = { hasDiff: true, compact: false, paneIsDiff: true }

const mount = (initial: typeof base) =>
  renderHook((props: typeof base) => useDiffCard(props), { initialProps: initial })

afterEach(() => { cleanup() })

describe('useDiffCard', () => {
  it('is closed until the toolbar toggle is used', () => {
    const { result } = mount(base)
    expect(result.current.visible).toBe(false)
    act(() => { result.current.toggle() })
    expect(result.current.visible).toBe(true)
    act(() => { result.current.toggle() })
    expect(result.current.visible).toBe(false)
  })

  it('closes on the card\'s own close control', () => {
    const { result } = mount(base)
    act(() => { result.current.toggle() })
    act(() => { result.current.close() })
    expect(result.current.visible).toBe(false)
  })

  it('never opens over an empty diff', () => {
    // The toggle is a toolbar button; the diff can disappear underneath it
    // (the user discarded the change) while the flag is still on.
    const { result, rerender } = mount({ ...base, hasDiff: false })
    act(() => { result.current.toggle() })
    expect(result.current.visible).toBe(false)
    rerender({ ...base, hasDiff: true })
    expect(result.current.visible, 'the toggle was never turned off').toBe(true)
  })

  it('stays closed in compact while the user is on the list', () => {
    const { result, rerender } = mount({ hasDiff: true, compact: true, paneIsDiff: false })
    act(() => { result.current.toggle() })
    expect(result.current.visible).toBe(false)
    rerender({ hasDiff: true, compact: true, paneIsDiff: true })
    expect(result.current.visible, 'drilling into the diff shows the card again').toBe(true)
  })

  it('ignores compact outside the compact layout', () => {
    const { result } = mount({ hasDiff: true, compact: false, paneIsDiff: false })
    act(() => { result.current.toggle() })
    expect(result.current.visible).toBe(true)
  })

  it('keeps one card object while nothing it reports changes', () => {
    const { result, rerender } = mount(base)
    const first = result.current
    rerender(base)
    expect(result.current, 'a new object per render would refire every consumer').toBe(first)
    act(() => { result.current.toggle() })
    expect(result.current).not.toBe(first)
  })
})

describe('the card\'s focus lifecycle', () => {
  it('holds the three refs the dialog contract needs', () => {
    const { result } = mount(base)
    expect(result.current.cardRef.current).toBe(null)
    expect(result.current.triggerRef.current).toBe(null)
    expect(result.current.closeRef.current).toBe(null)
  })

  it('closes on Escape and takes the initial focus while it is mounted', () => {
    const seen: string[] = []
    function Card() {
      const cardRef = useRef<HTMLDivElement | null>(null)
      const closeRef = useRef<HTMLButtonElement | null>(null)
      const triggerRef = useRef<HTMLButtonElement | null>(null)
      return (
        <div>
          <button ref={triggerRef} type="button">toggle</button>
          <div ref={cardRef} data-gp-overlay>
            <button ref={closeRef} type="button">close</button>
          </div>
          <DiffCardFocus cardRef={cardRef} initialRef={closeRef} restoreRef={triggerRef} onClose={() => { seen.push('closed') }} />
        </div>
      )
    }
    const view = render(<Card />)
    expect(document.activeElement?.textContent, 'the close control is focused on open').toBe('close')
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(seen).toEqual(['closed'])
    view.unmount()
    expect(document.activeElement, 'the card does not keep the focus it took').toBe(document.body)
  })

  it('renders nothing of its own', () => {
    const { container } = render(<DiffCardBackdrop onClose={() => {}} />)
    expect(container.querySelector('.gp-diff-backdrop')).not.toBe(null)
    expect(container.querySelector('.gp-diff-backdrop')?.getAttribute('aria-hidden')).toBe('true')
  })
})

describe('DiffCardBackdrop', () => {
  it('closes only on a click that landed on the backdrop itself', () => {
    let closed = 0
    const element = DiffCardBackdrop({ onClose: () => { closed += 1 } })
    const target = {}
    element.props.onClick({ target, currentTarget: target })
    expect(closed, 'a click on the card inside must not close it').toBe(1)
    element.props.onClick({ target: {}, currentTarget: {} })
    expect(closed).toBe(1)
  })
})
