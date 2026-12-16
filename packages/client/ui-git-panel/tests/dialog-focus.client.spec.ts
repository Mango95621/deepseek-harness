// @vitest-environment jsdom
/**
 * The portaled dialog's focus lifecycle: where focus starts, where it is kept,
 * how Escape closes, and what happens to all of it when the dialog unmounts.
 *
 * A dialog that traps focus has to give it back to the control the user came
 * from, and it has to lose the keystroke to a subtree that owns keys (the file
 * editor's Tab indentation and its find panel's Escape) and to any overlay
 * stacked above it — otherwise one keystroke closes two layers or moves the
 * caret out of the editor the user is typing in.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { createElement, useRef } from 'react'
import type { RefObject } from 'react'
import {
  KEYS_OWNER_ATTR, KEYS_OWNER_CLASS, OVERLAY_ATTR, hasOverlay, isTopOverlay, overlayDepth, useDialogFocus,
} from '../src/client/dialog-focus.ts'

const domRect = new DOMRect(0, 0, 10, 10)

/** jsdom lays nothing out, so the dialog's "is it rendered" filter needs a nudge. */
function asRendered (el: Element): void {
  Object.defineProperty(el, 'getClientRects', { value: () => [domRect], configurable: true })
}

interface HarnessProps {
  readonly onClose: () => void
  readonly containerRef?: RefObject<HTMLDivElement | null>
  readonly initialFocus?: RefObject<HTMLElement | null>
  readonly restore?: RefObject<HTMLElement | null>
  readonly escape?: boolean
  readonly restoreFocus?: () => void
  readonly rendered?: boolean
}

/** A dialog body with two controls, wired to the hook exactly as a call site does. */
function Dialog (props: HarnessProps): ReturnType<typeof createElement> {
  const own = useRef<HTMLDivElement | null>(null)
  const root = props.containerRef ?? own
  useDialogFocus(root, props.onClose, props.initialFocus, props.restore, props.escape ?? true, props.restoreFocus)
  return createElement('div', { ref: root, id: 'dialog' },
    createElement('button', { id: 'first' }, 'first'),
    createElement('button', { id: 'second' }, 'second'))
}

/** A dialog whose focus root has not been attached yet. */
interface DetachedProps {
  readonly onClose: () => void
  readonly containerRef: RefObject<HTMLDivElement | null>
}

function DetachedDialog (props: DetachedProps): ReturnType<typeof createElement> {
  useDialogFocus(props.containerRef, props.onClose)
  return createElement('div', null, createElement('button', { id: 'first' }, 'first'))
}

const keyDownOn = (target: Parameters<typeof fireEvent>[0], key: string, shiftKey = false): KeyboardEvent => {
  const event = new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true })
  fireEvent(target, event)
  return event
}

/** Run `body` while the page reports no focused element at all, and hand back what it recorded. */
function withNoActiveElement<T> (body: () => T): T {
  Object.defineProperty(document, 'activeElement', { value: null, configurable: true })
  try {
    return body()
  } finally {
    Reflect.deleteProperty(document, 'activeElement')
  }
}

afterEach(() => { cleanup() })

describe('overlay inventory', () => {
  it('counts the mounted overlays and names the topmost', () => {
    const lower = document.createElement('div')
    lower.setAttribute(OVERLAY_ATTR, '')
    const upper = document.createElement('div')
    upper.setAttribute(OVERLAY_ATTR, '')
    document.body.append(lower, upper)

    expect(overlayDepth()).toBe(2)
    expect(hasOverlay()).toBe(true)
    expect(isTopOverlay(lower)).toBe(false)
    expect(isTopOverlay(upper)).toBe(true)
    lower.remove()
    upper.remove()
  })

  it('reports an empty page as no overlay at all', () => {
    expect(overlayDepth()).toBe(0)
    expect(hasOverlay()).toBe(false)
    expect(isTopOverlay(null)).toBe(true)
    expect(isTopOverlay(document.createElement('div'))).toBe(true)
  })

  it('answers without a document', () => {
    vi.stubGlobal('document', undefined)
    try {
      expect(overlayDepth()).toBe(0)
      expect(hasOverlay()).toBe(false)
      expect(isTopOverlay(null)).toBe(true)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('useDialogFocus opening', () => {
  it('marks its container as an overlay', () => {
    const container = { current: null } as RefObject<HTMLDivElement | null>
    render(createElement(Dialog, { onClose: () => {}, containerRef: container }))
    expect(container.current?.getAttribute(OVERLAY_ATTR)).toBe('')
    expect(overlayDepth()).toBe(1)
  })

  it('focuses the control it was handed', () => {
    const initialFocus = { current: document.createElement('button') }
    document.body.append(initialFocus.current as HTMLElement)
    render(createElement(Dialog, { onClose: () => {}, initialFocus }))
    expect(document.activeElement).toBe(initialFocus.current)
  })

  it('leaves focus alone when the caller names no initial control', () => {
    const opener = document.createElement('button')
    document.body.append(opener)
    opener.focus()
    render(createElement(Dialog, { onClose: () => {} }))
    expect(document.activeElement).toBe(opener)
    opener.remove()
  })

  it('does not mark an overlay that yields Escape', () => {
    const container = { current: null } as RefObject<HTMLDivElement | null>
    render(createElement(Dialog, { onClose: () => {}, containerRef: container, escape: false }))
    expect(container.current?.hasAttribute(OVERLAY_ATTR)).toBe(false)
    expect(overlayDepth()).toBe(0)
  })
})

describe('useDialogFocus Escape', () => {
  it('closes on Escape and stops the key from reaching the page behind', () => {
    const onClose = vi.fn()
    render(createElement(Dialog, { onClose }))
    const behind = vi.fn()
    window.addEventListener('keydown', behind)
    const event = keyDownOn(window, 'Escape')
    window.removeEventListener('keydown', behind)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(event.defaultPrevented).toBe(false)
    expect(behind).not.toHaveBeenCalled()
  })

  it('yields Escape to a find bar inside the dialog', () => {
    const onClose = vi.fn()
    render(createElement(Dialog, { onClose }))
    const find = document.createElement('div')
    find.className = 'gp-find'
    const field = document.createElement('input')
    find.append(field)
    document.body.append(find)
    keyDownOn(field, 'Escape')
    expect(onClose).not.toHaveBeenCalled()
    find.remove()
  })

  it('yields every key to an overlay stacked above it', () => {
    const onClose = vi.fn()
    const container = { current: null } as RefObject<HTMLDivElement | null>
    render(createElement(Dialog, { onClose, containerRef: container }))
    const above = document.createElement('div')
    above.setAttribute(OVERLAY_ATTR, '')
    const button = document.createElement('button')
    above.append(button)
    document.body.append(above)
    keyDownOn(button, 'Escape')
    expect(onClose).not.toHaveBeenCalled()
    above.remove()
  })

  it('still claims the key when nothing but its own container is marked', () => {
    const onClose = vi.fn()
    const container = { current: null } as RefObject<HTMLDivElement | null>
    render(createElement(Dialog, { onClose, containerRef: container }))
    keyDownOn(document.getElementById('first') as HTMLElement, 'Escape')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('treats a marked element that wraps it as its own layer', () => {
    // Some dialogs mark their backdrop while the focus root sits inside it: the
    // nearest marked ancestor is then the same layer, not one above.
    const wrapper = document.createElement('div')
    wrapper.setAttribute(OVERLAY_ATTR, '')
    document.body.append(wrapper)
    render(createElement(Dialog, { onClose: () => {}, escape: false }), { container: wrapper })
    const items = ['first', 'second'].map(id => document.getElementById(id) as HTMLElement)
    items.forEach(asRendered)
    items[1]?.focus()
    const event = keyDownOn(window, 'Tab')
    expect(event.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(items[0])
  })

  it('ignores every key while another overlay is stacked above it', () => {
    const onClose = vi.fn()
    render(createElement(Dialog, { onClose }))
    const above = document.createElement('div')
    above.setAttribute(OVERLAY_ATTR, '')
    const button = document.createElement('button')
    above.append(button)
    document.body.append(above)
    const event = keyDownOn(button, 'Tab')
    expect(event.defaultPrevented).toBe(false)
    above.remove()
  })

  it('never closes an overlay that declined to own Escape', () => {
    const onClose = vi.fn()
    render(createElement(Dialog, { onClose, escape: false }))
    keyDownOn(window, 'Escape')
    expect(onClose).not.toHaveBeenCalled()
  })

  it('reads the live close callback rather than the one from the first render', () => {
    const first = vi.fn()
    const second = vi.fn()
    const view = render(createElement(Dialog, { onClose: first }))
    view.rerender(createElement(Dialog, { onClose: second }))
    keyDownOn(window, 'Escape')
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledTimes(1)
  })
})

describe('useDialogFocus Tab cycling', () => {
  function renderCycling (): HTMLElement[] {
    render(createElement(Dialog, { onClose: () => {} }))
    const items = ['first', 'second'].map(id => document.getElementById(id) as HTMLElement)
    items.forEach(asRendered)
    return items
  }

  it('moves to the first control when nothing inside is focused', () => {
    const items = renderCycling()
    const event = keyDownOn(window, 'Tab')
    expect(event.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(items[0])
  })

  it('wraps forward from the last control', () => {
    const items = renderCycling()
    items[1]?.focus()
    keyDownOn(window, 'Tab')
    expect(document.activeElement).toBe(items[0])
  })

  it('wraps backward from the first control', () => {
    const items = renderCycling()
    items[0]?.focus()
    keyDownOn(window, 'Tab', true)
    expect(document.activeElement).toBe(items[1])
  })

  it('goes to the last control backward when nothing inside is focused', () => {
    const items = renderCycling()
    const event = keyDownOn(window, 'Tab', true)
    expect(event.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(items[1])
  })

  it('leaves a dialog with nothing focusable alone', () => {
    render(createElement('div', null, 'text only'))
    const container = { current: null } as RefObject<HTMLDivElement | null>
    render(createElement(Dialog, { onClose: () => {}, containerRef: container }))
    const event = keyDownOn(window, 'Tab')
    expect(event.defaultPrevented).toBe(false)
  })

  it('treats an unattached container as nothing to cycle', () => {
    const container = { current: null } as RefObject<HTMLDivElement | null>
    render(createElement(DetachedDialog, { onClose: () => {}, containerRef: container }))
    const event = keyDownOn(window, 'Tab')
    expect(event.defaultPrevented).toBe(false)
    expect(container.current).toBeNull()
  })

  it('starts from the top when the page reports no focused element', () => {
    const { items, defaultPrevented } = withNoActiveElement(() => {
      render(createElement(Dialog, { onClose: () => {} }))
      const rendered = ['first', 'second'].map(id => document.getElementById(id) as HTMLElement)
      rendered.forEach(asRendered)
      return { items: rendered, defaultPrevented: keyDownOn(window, 'Tab').defaultPrevented }
    })
    expect(defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(items[0])
  })

  it('ignores keys that are neither Escape nor Tab', () => {
    const onClose = vi.fn()
    render(createElement(Dialog, { onClose }))
    const event = keyDownOn(window, 'a')
    expect(event.defaultPrevented).toBe(false)
    expect(onClose).not.toHaveBeenCalled()
  })
})

describe('useDialogFocus keys-owner subtree', () => {
  const mountOwner = (attr: 'attribute' | 'class'): { owner: HTMLElement; field: HTMLElement } => {
    const owner = document.createElement('div')
    if (attr === 'attribute') owner.setAttribute(KEYS_OWNER_ATTR, '')
    else owner.className = KEYS_OWNER_CLASS
    const field = document.createElement('input')
    owner.append(field)
    document.body.append(owner)
    return { owner, field }
  }

  it('offers Escape to the subtree first', () => {
    const onClose = vi.fn()
    render(createElement(Dialog, { onClose }))
    const { owner, field } = mountOwner('attribute')
    const handled = vi.fn((event: Event) => event.preventDefault())
    owner.addEventListener('keydown', handled)
    const event = keyDownOn(field, 'Escape')
    expect(event.defaultPrevented).toBe(true)
    expect(onClose).not.toHaveBeenCalled()
    owner.remove()
  })

  it('recognizes the class-marked subtree too, and takes the key when it is left unhandled', () => {
    const onClose = vi.fn()
    render(createElement(Dialog, { onClose }))
    const { owner, field } = mountOwner('class')
    keyDownOn(field, 'Escape')
    expect(onClose).toHaveBeenCalledTimes(1)
    owner.remove()
  })

  it('offers Tab to the subtree first and cycles when it is left unhandled', () => {
    const onClose = vi.fn()
    render(createElement(Dialog, { onClose }))
    const items = ['first', 'second'].map(id => document.getElementById(id) as HTMLElement)
    items.forEach(asRendered)
    const { owner, field } = mountOwner('attribute')
    const event = keyDownOn(field, 'Tab')
    expect(event.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(items[0])
    owner.remove()
  })

  it('leaves an already-handled bubble event to its owner', () => {
    const onClose = vi.fn()
    render(createElement(Dialog, { onClose }))
    const { owner, field } = mountOwner('attribute')
    owner.addEventListener('keydown', event => event.preventDefault())
    keyDownOn(field, 'Tab')
    expect(onClose).not.toHaveBeenCalled()
    owner.remove()
  })

  it('ignores a key event that passes through a marked element on the bubble path', () => {
    const onClose = vi.fn()
    render(createElement(Dialog, { onClose }))
    // No keys owner and no overlay: the capture listener sees a plain keydown.
    const button = document.createElement('button')
    document.body.append(button)
    const event = keyDownOn(button, 'Enter')
    expect(event.defaultPrevented).toBe(false)
    expect(onClose).not.toHaveBeenCalled()
    button.remove()
  })
})

describe('useDialogFocus closing', () => {
  /** An opener plus a control the dialog focuses on open, both outside the dialog. */
  function openerAndFocus (): { opener: HTMLButtonElement; initial: HTMLButtonElement } {
    const opener = document.createElement('button')
    const initial = document.createElement('button')
    document.body.append(opener, initial)
    opener.focus()
    return { opener, initial }
  }

  it('hands focus back to the control that opened it', () => {
    const { opener, initial } = openerAndFocus()
    const view = render(createElement(Dialog, { onClose: () => {}, initialFocus: { current: initial } }))
    expect(document.activeElement).toBe(initial)
    view.unmount()
    expect(document.activeElement).toBe(opener)
    opener.remove()
    initial.remove()
  })

  it('prefers the control the caller names over the focused opener', () => {
    const { opener, initial } = openerAndFocus()
    const named = document.createElement('button')
    document.body.append(named)
    const view = render(createElement(Dialog, { onClose: () => {}, initialFocus: { current: initial }, restore: { current: named } }))
    view.unmount()
    expect(document.activeElement).toBe(named)
    opener.remove()
    initial.remove()
    named.remove()
  })

  it('lets the caller take over the restoration entirely', () => {
    const { opener, initial } = openerAndFocus()
    const named = document.createElement('button')
    document.body.append(named)
    const restoreFocus = vi.fn()
    const view = render(createElement(Dialog, {
      onClose: () => {}, initialFocus: { current: initial }, restore: { current: named }, restoreFocus,
    }))
    view.unmount()
    expect(restoreFocus).toHaveBeenCalledTimes(1)
    // Neither default ran: the dialog stayed where it was.
    expect(document.activeElement).toBe(initial)
    opener.remove()
    initial.remove()
    named.remove()
  })

  it('removes its listeners and its overlay mark on unmount', () => {
    const onClose = vi.fn()
    const container = { current: null } as RefObject<HTMLDivElement | null>
    const view = render(createElement(Dialog, { onClose, containerRef: container }))
    const node = container.current
    expect(node?.getAttribute(OVERLAY_ATTR)).toBe('')
    view.unmount()
    keyDownOn(window, 'Escape')
    expect(onClose).not.toHaveBeenCalled()
    expect(node?.hasAttribute(OVERLAY_ATTR)).toBe(false)
  })
})
