// @vitest-environment jsdom
/**
 * The status dot on the conversation shell's Git view-tab button.
 *
 * The shell renders that label as plain text resolved globally, so the dot is
 * injected imperatively from the session-aware pill. The contract is narrow
 * and load-bearing: the dot carries no text (the pill's `activateGitTab`
 * matcher must keep seeing the plain label), it lives inside the element that
 * holds the label's text node so it stays on the tab's line, it follows the
 * label if the shell re-renders the button, and ownership is last-writer-wins
 * — an unmount from an earlier pill must not erase the dot a later one set.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setGitTabDot, clearGitTabDot } from '../src/client/tab-dot.ts'

const LABEL = 'Git'

/** A shell tab list with one Git tab whose label is a `nowrap` span. */
function shell(label = LABEL): { list: HTMLElement; button: HTMLButtonElement; labelSpan: HTMLSpanElement } {
  document.body.innerHTML = ''
  const list = document.createElement('div')
  list.setAttribute('data-conversation-tabs', '')
  const button = document.createElement('button')
  button.setAttribute('role', 'tab')
  const labelSpan = document.createElement('span')
  labelSpan.style.whiteSpace = 'nowrap'
  labelSpan.textContent = label
  button.appendChild(labelSpan)
  list.appendChild(button)
  document.body.appendChild(list)
  return { list, button, labelSpan }
}

const dotOf = (): HTMLElement | null => document.querySelector('[data-gp-tab-dot]')

/** A fresh owner token, so ownership is explicit per case. */
const owner = (): symbol => Symbol('pill')

// The dot's state is a module singleton. An empty document plus a set-then-
// clear round trip releases ownership and detaches the observer, so each case
// starts where a page with no Git tab would.
beforeEach(() => {
  document.body.innerHTML = ''
  const releasing = Symbol('release')
  setGitTabDot(releasing, LABEL, 'dirty')
  clearGitTabDot(releasing)
})
afterEach(() => { document.body.innerHTML = '' })

describe('placing the dot', () => {
  it('puts it inside the element that holds the label text', () => {
    const { labelSpan } = shell()
    setGitTabDot(owner(), LABEL, 'dirty')
    const dot = dotOf()
    expect(dot).not.toBe(null)
    expect(dot?.parentElement, 'a sibling of the nowrap span would drop to the next line').toBe(labelSpan)
    expect(dot?.className).toBe('gp-tab-dot gp-tab-dot--dirty')
    expect(dot?.getAttribute('aria-hidden')).toBe('true')
  })

  it('keeps the tab\'s own text exactly the plain label', () => {
    const { button } = shell()
    setGitTabDot(owner(), LABEL, 'synced')
    expect(button.textContent, 'the pill\'s tab matcher reads this text').toBe(LABEL)
  })

  it('matches the tab by its trimmed label, ignoring its own dot text', () => {
    // A re-render while the dot is up must not make the label unrecognizable.
    const { labelSpan } = shell()
    setGitTabDot(owner(), LABEL, 'synced')
    labelSpan.textContent = '  Git  '
    setGitTabDot(owner(), LABEL, 'dirty')
    expect(document.querySelectorAll('[data-gp-tab-dot]')).toHaveLength(1)
    expect(dotOf()?.className).toBe('gp-tab-dot gp-tab-dot--dirty')
  })

  it('draws nothing when the shell has no such tab', () => {
    shell('Files')
    setGitTabDot(owner(), LABEL, 'dirty')
    expect(dotOf()).toBe(null)
  })

  it('walks past tabs that are not the one it was asked for', () => {
    document.body.innerHTML = ''
    const list = document.createElement('div')
    list.setAttribute('data-conversation-tabs', '')
    for (const text of ['Chat', LABEL]) {
      const button = document.createElement('button')
      button.setAttribute('role', 'tab')
      button.textContent = text
      list.appendChild(button)
    }
    document.body.appendChild(list)
    setGitTabDot(owner(), LABEL, 'synced')
    expect(dotOf()?.closest('button')?.textContent).toBe(LABEL)
  })

  it('falls back to the whole button when the label is split across text nodes', () => {
    // `textContent` concatenates, so a tab can carry the label without any one
    // text node being equal to it.
    document.body.innerHTML = ''
    const list = document.createElement('div')
    list.setAttribute('data-conversation-tabs', '')
    const button = document.createElement('button')
    button.setAttribute('role', 'tab')
    button.append(document.createTextNode('Gi'), document.createTextNode('t'))
    list.appendChild(button)
    document.body.appendChild(list)
    setGitTabDot(owner(), LABEL, 'dirty')
    expect(dotOf()?.parentElement, 'the button is the only node carrying the label').toBe(button)
  })
})

describe('reconciling a dot that is already up', () => {
  it('restyles it in place rather than adding a second one', () => {
    shell()
    setGitTabDot(owner(), LABEL, 'dirty')
    const first = dotOf()
    setGitTabDot(owner(), LABEL, 'synced')
    expect(document.querySelectorAll('[data-gp-tab-dot]')).toHaveLength(1)
    expect(dotOf()).toBe(first)
    expect(dotOf()?.className).toBe('gp-tab-dot gp-tab-dot--synced')
  })

  it('leaves the class alone when the status did not change', () => {
    shell()
    setGitTabDot(owner(), LABEL, 'dirty')
    const dot = dotOf()
    Object.defineProperty(dot, 'className', { value: 'gp-tab-dot gp-tab-dot--dirty', writable: false })
    setGitTabDot(owner(), LABEL, 'dirty')
    expect(dotOf()).toBe(dot)
  })

  it('follows the label element when the shell reparents the dot', () => {
    const { button, labelSpan } = shell()
    setGitTabDot(owner(), LABEL, 'dirty')
    // The shell moves the node it had painted into elsewhere in the button;
    // the dot has to come back to the label's own element.
    const elsewhere = document.createElement('span')
    button.appendChild(elsewhere)
    const dot = dotOf()
    if (dot === null) throw new Error('the dot was never placed')
    elsewhere.appendChild(dot)
    setGitTabDot(owner(), LABEL, 'dirty')
    expect(dotOf()?.parentElement).toBe(labelSpan)
  })

  it('replaces a dot the shell dropped along with the label element', () => {
    const { button } = shell()
    setGitTabDot(owner(), LABEL, 'dirty')
    const replacement = document.createElement('span')
    replacement.textContent = LABEL
    button.replaceChildren(replacement)
    setGitTabDot(owner(), LABEL, 'dirty')
    expect(dotOf()?.parentElement).toBe(replacement)
  })

  it('removes the dot when its own owner reports a null status', () => {
    shell()
    const who = owner()
    setGitTabDot(who, LABEL, 'dirty')
    setGitTabDot(who, LABEL, null)
    expect(dotOf()).toBe(null)
  })

  it('ignores a null status from an owner that does not hold the dot', () => {
    shell()
    setGitTabDot(owner(), LABEL, 'dirty')
    setGitTabDot(owner(), LABEL, null)
    expect(dotOf(), 'a stale pill\'s release must not erase the current dot').not.toBe(null)
  })
})

describe('ownership', () => {
  it('lets a later owner take the dot over from an earlier one', () => {
    shell()
    const first = owner()
    const second = owner()
    setGitTabDot(first, LABEL, 'dirty')
    setGitTabDot(second, LABEL, 'synced')
    expect(dotOf()?.className).toBe('gp-tab-dot gp-tab-dot--synced')
  })

  it('ignores a clear from a stale owner', () => {
    shell()
    const first = owner()
    const second = owner()
    setGitTabDot(first, LABEL, 'dirty')
    setGitTabDot(second, LABEL, 'synced')
    clearGitTabDot(first)
    expect(dotOf(), 'the current owner\'s dot survives an earlier pill\'s unmount').not.toBe(null)
    clearGitTabDot(second)
    expect(dotOf()).toBe(null)
  })

  it('clears on behalf of any owner when nobody owns the dot', () => {
    shell()
    clearGitTabDot(owner())
    expect(dotOf()).toBe(null)
  })
})

describe('the tab-list observer', () => {
  it('re-applies the dot when the shell re-renders the tab list', async () => {
    const { list, button } = shell()
    setGitTabDot(owner(), LABEL, 'dirty')
    // A shell re-render replaces the button; only the observer brings the dot
    // back, because nothing else runs at that moment.
    const replacement = document.createElement('button')
    replacement.setAttribute('role', 'tab')
    replacement.textContent = LABEL
    list.replaceChildren(replacement)
    await Promise.resolve()
    expect(button.textContent, 'the original button is gone').toBe(LABEL)
    expect(dotOf()?.parentElement, 'the dot is re-applied to the new button').toBe(replacement)
  })

  it('re-attaches when the shell swaps in a new tab-list container', async () => {
    shell()
    setGitTabDot(owner(), LABEL, 'dirty')
    const second = shell()
    setGitTabDot(owner(), LABEL, 'synced')
    const replacement = document.createElement('button')
    replacement.setAttribute('role', 'tab')
    replacement.textContent = LABEL
    second.list.replaceChildren(replacement)
    await Promise.resolve()
    expect(dotOf()?.parentElement).toBe(replacement)
  })

  it('detaches when the dot is cleared', async () => {
    const { list } = shell()
    const who = owner()
    setGitTabDot(who, LABEL, 'dirty')
    clearGitTabDot(who)
    const replacement = document.createElement('button')
    replacement.setAttribute('role', 'tab')
    replacement.textContent = LABEL
    list.replaceChildren(replacement)
    await Promise.resolve()
    expect(dotOf(), 'a released observer must not keep painting').toBe(null)
  })

  it('does nothing when the shell has no tab list to watch', () => {
    setGitTabDot(owner(), LABEL, 'dirty')
    expect(dotOf()).toBe(null)
  })
})

describe('hosts without a DOM', () => {
  it('is a no-op where there is no document', () => {
    vi.stubGlobal('document', undefined)
    try {
      expect(() => setGitTabDot(owner(), LABEL, 'dirty')).not.toThrow()
      expect(() => clearGitTabDot(owner())).not.toThrow()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('skips the observer where MutationObserver is unavailable', () => {
    shell()
    vi.stubGlobal('MutationObserver', undefined)
    try {
      setGitTabDot(owner(), LABEL, 'dirty')
      expect(dotOf(), 'the dot is still placed once').not.toBe(null)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
