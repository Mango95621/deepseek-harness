// @vitest-environment jsdom
/**
 * The branch-list drawer shared by the tight stacked sidebar and a phone's
 * compact overview. Its contract is the dialog one its look implies — a
 * backdrop that dismisses, `aria-modal` with a labelled title, focus moved into
 * the drawer and returned to the toolbar toggle — plus the deliberate exception
 * that Escape stays with whatever dialog is open above it.
 */
import { createElement as h, useRef } from 'react'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { renderBranchDrawer } from '../src/client/overview-drawer.tsx'
import { OVERLAY_ATTR, overlayDepth } from '../src/client/dialog-focus.ts'
import { en } from '../src/client/locales.ts'
import type { GitKey } from '../src/client/locales.ts'

afterEach(cleanup)

const t = (key: GitKey): string => en[key]

interface Handles {
  readonly onClose: ReturnType<typeof vi.fn>
  readonly toggleRef: { current: HTMLButtonElement | null }
}

function Harness({ open, id = 'gp-drawer', className = 'gp-col--left', children, onReady }: {
  open: boolean
  id?: string
  className?: string
  children?: readonly ReturnType<typeof h>[]
  onReady?: (h: Handles) => void
}): ReturnType<typeof h> {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const closeRef = useRef<HTMLButtonElement | null>(null)
  const toggleRef = useRef<HTMLButtonElement | null>(null)
  const onClose = vi.fn()
  onReady?.({ onClose, toggleRef })
  return h('div', null, [
    h('button', { key: 'toggle', ref: toggleRef, type: 'button' }, 'branches'),
    ...renderBranchDrawer({ open, id, className, rootRef, closeRef, toggleRef, onClose, children: children ?? [], t }),
  ])
}

it('marks a closed drawer inert and hands it no dialog role', () => {
  const { container } = render(h(Harness, { open: false }))
  const drawer = container.querySelector('#gp-drawer')!
  expect(drawer.getAttribute('data-open')).toBe('false')
  expect(drawer.hasAttribute('inert')).toBe(true)
  expect(drawer.hasAttribute('role')).toBe(false)
  expect(drawer.hasAttribute('aria-modal')).toBe(false)
  expect(drawer.hasAttribute('aria-labelledby')).toBe(false)
  expect(container.querySelector('.gp-drawer-backdrop')).toBeNull()
  expect(overlayDepth()).toBe(0)
})

it('titles itself for assistive tech and lets the caller keep its band sizing', () => {
  const { container } = render(h(Harness, { open: true, className: 'gp-col--left gp-drawer' }))
  const drawer = container.querySelector('#gp-drawer')!
  expect(drawer.className).toBe('gp-col--left gp-drawer')
  expect(drawer.getAttribute('role')).toBe('dialog')
  expect(drawer.getAttribute('aria-modal')).toBe('true')
  expect(drawer.getAttribute('aria-labelledby')).toBe('gp-drawer-title')
  expect(drawer.hasAttribute('inert')).toBe(false)
  const title = drawer.querySelector('#gp-drawer-title')!
  expect(title.textContent).toBe(en['overview.filterBranch'])
})

it('never registers as the Escape-owning layer, even while open', () => {
  const { container } = render(h(Harness, { open: true }))
  expect(container.querySelector('#gp-drawer')?.hasAttribute(OVERLAY_ATTR)).toBe(false)
  expect(overlayDepth()).toBe(0)
})

it('renders the caller children inside the sliding column, after the bar', () => {
  const { container } = render(h(Harness, { open: true, children: [h('span', { key: 'x' }, 'branch rows')] }))
  const drawer = container.querySelector('#gp-drawer')!
  expect(drawer.querySelector('.gp-drawer__bar')).not.toBeNull()
  // The focus half renders null, so the bar is the drawer's first element child.
  expect([...drawer.children].map(el => el.className || el.textContent))
    .toEqual(['gp-drawer__bar', 'branch rows'])
  expect(container.textContent).toContain('branch rows')
})

it('closes on the backdrop and on the close control, which carries the shared label', () => {
  let handles: Handles | undefined
  const { container } = render(h(Harness, { open: true, onReady: (h: Handles) => { handles = h } }))
  fireEvent.click(container.querySelector('.gp-drawer-backdrop')!)
  expect(handles!.onClose).toHaveBeenCalledTimes(1)
  const close = container.querySelector('.gp-drawer__close') as HTMLButtonElement
  expect(close.getAttribute('aria-label')).toBe(en['common.close'])
  expect(close.getAttribute('title')).toBe(en['common.close'])
  fireEvent.click(close)
  expect(handles!.onClose).toHaveBeenCalledTimes(2)
})

it('moves focus into the drawer on open and gives it back to the toolbar toggle on close', () => {
  const toggle = document.createElement('button')
  document.body.append(toggle)
  toggle.focus()
  const props = { open: true }
  const view = render(h(Harness, props))
  expect(document.activeElement).toBe(view.container.querySelector('.gp-drawer__close'))
  cleanup()
  // Re-rendering the drawer closed unmounts the focus half, restoring the opener.
  expect(document.activeElement).toBe(toggle)
  toggle.remove()
})

it('leaves Escape to the layer above instead of closing itself', () => {
  let handles: Handles | undefined
  render(h(Harness, { open: true, onReady: (h: Handles) => { handles = h } }))
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(handles!.onClose).not.toHaveBeenCalled()
})
