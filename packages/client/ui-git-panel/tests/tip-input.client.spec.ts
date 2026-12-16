// @vitest-environment jsdom
/**
 * The panel's tooltip input gate: whether the next hover may open a tooltip.
 *
 * A tap on a touch device leaves a compatibility mouse event behind, and a
 * tooltip opened by it would sit over the row the user just selected. The gate
 * is therefore one boolean fed by pointer and key events, and the promise that
 * matters is when it is published: the changed value has to be readable before
 * the same gesture reaches the primitive's own enter handler, or the anchor
 * opens with the previous (wrong) answer.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, renderHook } from '@testing-library/react'
import { mount as mountServer } from './hook-harness.ts'
import { useTooltipInputAllowed } from '../src/client/tip-input.ts'

/** A pointer event carrying the type the gate branches on (jsdom has no PointerEvent). */
function pointer (type: string, pointerType: string): Event {
  const event = new Event(type, { bubbles: true })
  Object.defineProperty(event, 'pointerType', { value: pointerType })
  return event
}

const mount = (): ReturnType<typeof renderHook<boolean, unknown>> => renderHook(() => useTooltipInputAllowed())

afterEach(() => { cleanup() })

describe('useTooltipInputAllowed', () => {
  it('allows a hover after fine input and refuses one after a touch', () => {
    const { result } = mount()
    document.dispatchEvent(pointer('pointermove', 'mouse'))
    expect(result.current).toBe(true)

    document.dispatchEvent(pointer('pointerover', 'touch'))
    expect(result.current).toBe(false)
  })

  it('treats a pen like a mouse: pointing is not tapping', () => {
    const { result } = mount()
    document.dispatchEvent(pointer('pointerdown', 'touch'))
    expect(result.current).toBe(false)
    document.dispatchEvent(pointer('pointerdown', 'pen'))
    expect(result.current).toBe(true)
  })

  it('re-enables tooltips as soon as the user types', () => {
    const { result } = mount()
    document.dispatchEvent(pointer('pointermove', 'touch'))
    expect(result.current).toBe(false)
    document.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true }))
    expect(result.current).toBe(true)
  })

  it('leaves the answer alone for pointer input that is neither touch nor fine', () => {
    const { result } = mount()
    document.dispatchEvent(pointer('pointermove', 'touch'))
    document.dispatchEvent(pointer('pointermove', 'unknown'))
    expect(result.current).toBe(false)
  })

  it('publishes the change before the same gesture reaches the anchor', () => {
    const { result } = mount()
    document.dispatchEvent(pointer('pointermove', 'mouse'))
    let seenByAnchor: boolean | undefined
    const anchor = (): void => { seenByAnchor = result.current }
    document.addEventListener('pointerover', anchor)
    try {
      document.dispatchEvent(pointer('pointerover', 'touch'))
    } finally {
      document.removeEventListener('pointerover', anchor)
    }
    expect(seenByAnchor).toBe(false)
  })

  it('allows tooltips where there is no document to watch', () => {
    // Server rendering has no pointer input to observe, and nothing to install
    // a listener on.
    vi.stubGlobal('document', undefined)
    try {
      const driver = mountServer(() => useTooltipInputAllowed())
      expect(driver.value).toBe(true)
      driver.unmount()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('listens only while something is subscribed, and only once', () => {
    const added = vi.spyOn(document, 'addEventListener')
    const removed = vi.spyOn(document, 'removeEventListener')
    try {
      const first = mount()
      const second = mount()
      const kinds = (calls: unknown[][]): string[] => calls.filter(([, , capture]) => capture === true).map(([type]) => String(type))
      expect(kinds(added.mock.calls)).toEqual(['pointerdown', 'pointerover', 'pointermove', 'keydown'])

      second.unmount()
      expect(kinds(removed.mock.calls)).toEqual([])

      first.unmount()
      expect(kinds(removed.mock.calls)).toEqual(['pointerdown', 'pointerover', 'pointermove', 'keydown'])
    } finally {
      added.mockRestore()
      removed.mockRestore()
    }
  })
})
