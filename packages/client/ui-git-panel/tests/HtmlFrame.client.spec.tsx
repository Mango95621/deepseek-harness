// @vitest-environment jsdom
/**
 * The sandboxed HTML preview frame: the two modes (a static srcdoc document
 * with no mask, an interactive URL document behind a mask), what lifts that
 * mask — the page's own paint report, the frame's load fallback, the hard cap —
 * and the slow state that stops promising fast and offers a way out.
 */
import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HtmlFrame } from '../src/client/HtmlFrame.tsx'
import { HTML_READY_MESSAGE } from '../src/client/html-pack.ts'
import { en } from '../src/client/locales.ts'
import type { GitKey } from '../src/client/locales.ts'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

function t(key: GitKey, params?: Record<string, string | number>): string {
  let s: string = en[key] ?? key
  for (const [name, value] of Object.entries(params ?? {})) s = s.split(`{${name}}`).join(String(value))
  return s
}

function advance(ms: number): void {
  act(() => { vi.advanceTimersByTime(ms) })
}

function frameOf(container: HTMLElement): HTMLIFrameElement {
  const frame = container.querySelector('iframe')
  if (frame === null) throw new Error('no frame rendered')
  return frame
}

function maskOf(container: HTMLElement): HTMLElement | null {
  return container.querySelector('.gp-files__html-mask')
}

/** Deliver a message as the frame's own window would. */
function postFromFrame(frame: HTMLIFrameElement, data: unknown): void {
  const event = new MessageEvent('message', { data })
  Object.defineProperty(event, 'source', { configurable: true, value: frame.contentWindow })
  act(() => { window.dispatchEvent(event) })
}

it('commits a static document straight to the frame, with no mask', () => {
  const { container } = render(<HtmlFrame frame={{ kind: 'static', srcdoc: '<p>hello</p>' }} title="report.html" t={t} />)
  const frame = frameOf(container)
  expect(frame.getAttribute('srcdoc')).toBe('<p>hello</p>')
  expect(frame.getAttribute('src')).toBeNull()
  expect(frame.getAttribute('sandbox')).toBe('')
  expect(frame.getAttribute('title')).toBe('report.html')
  expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer')
  // Nothing covers it and nothing takes it out of the tab order.
  expect(maskOf(container)).toBeNull()
  expect(frame.hasAttribute('inert')).toBe(false)
})

it('masks an interactive document until it reports a paint', () => {
  const { container } = render(<HtmlFrame frame={{ kind: 'interactive', src: 'blob:http://local/abc' }} title="report.html" t={t} />)
  const frame = frameOf(container)
  expect(frame.getAttribute('src')).toBe('blob:http://local/abc')
  expect(frame.getAttribute('srcdoc')).toBeNull()
  expect(frame.getAttribute('sandbox')).toBe('allow-scripts')
  expect(frame.hasAttribute('inert')).toBe(true)
  const mask = maskOf(container)
  expect(mask?.getAttribute('data-state')).toBe('loading')
  expect(mask?.querySelector('.gp-files__html-mask-spin')).not.toBeNull()
  // The live region is mounted before its text, so the announcement is not lost.
  const label = mask?.querySelector('.gp-files__html-mask-label')
  expect(label?.getAttribute('role')).toBe('status')
  expect(label?.textContent).toBe('')
  expect(mask?.querySelector('.gp-files__html-mask-elapsed')).toBeNull()
  expect(mask?.querySelector('.gp-files__html-mask-stop')).toBeNull()
})

it('reveals the frame when the page reports its own paint', () => {
  const { container } = render(<HtmlFrame frame={{ kind: 'interactive', src: 'blob:x' }} title="r" t={t} />)
  postFromFrame(frameOf(container), HTML_READY_MESSAGE)
  const mask = maskOf(container)
  expect(mask?.getAttribute('data-state')).toBe('ready')
  expect(mask?.getAttribute('aria-hidden')).toBe('true')
  expect(frameOf(container).hasAttribute('inert')).toBe(false)
})

it('ignores a message that is not the frame reporting a paint', () => {
  const { container } = render(<HtmlFrame frame={{ kind: 'interactive', src: 'blob:x' }} title="r" t={t} />)
  const frame = frameOf(container)
  // Another window's message, the right words from the wrong sender.
  const foreign = new MessageEvent('message', { data: HTML_READY_MESSAGE })
  act(() => { window.dispatchEvent(foreign) })
  // The frame's own message carrying something else.
  postFromFrame(frame, 'some app message')
  expect(maskOf(container)?.getAttribute('data-state')).toBe('loading')
  expect(frame.hasAttribute('inert')).toBe(true)
})

it('lifts the mask on the frame load plus the wait for a late report', () => {
  const { container } = render(<HtmlFrame frame={{ kind: 'interactive', src: 'blob:x' }} title="r" t={t} />)
  fireEvent.load(frameOf(container))
  advance(1499)
  expect(maskOf(container)?.getAttribute('data-state')).toBe('loading')
  advance(1)
  expect(maskOf(container)?.getAttribute('data-state')).toBe('ready')
  expect(frameOf(container).hasAttribute('inert')).toBe(false)
})

it('re-arms the reveal when the frame loads again', () => {
  const { container } = render(<HtmlFrame frame={{ kind: 'interactive', src: 'blob:x' }} title="r" t={t} />)
  fireEvent.load(frameOf(container))
  advance(1000)
  // A second load restarts the wait for the page's own report.
  fireEvent.load(frameOf(container))
  advance(1000)
  expect(maskOf(container)?.getAttribute('data-state')).toBe('loading')
  advance(500)
  expect(maskOf(container)?.getAttribute('data-state')).toBe('ready')
})

it('never walks a revealed frame back into the slow state', () => {
  const { container } = render(<HtmlFrame frame={{ kind: 'interactive', src: 'blob:x' }} title="r" t={t} />)
  postFromFrame(frameOf(container), HTML_READY_MESSAGE)
  advance(4000)
  const mask = maskOf(container)
  expect(mask?.getAttribute('data-state')).toBe('ready')
  expect(mask?.querySelector('.gp-files__html-mask-elapsed')).toBeNull()
})

it('says how long a slow render has been running and offers to stop it', () => {
  const onStop = vi.fn()
  const { container } = render(<HtmlFrame frame={{ kind: 'interactive', src: 'blob:x' }} title="r" t={t} onStop={onStop} />)
  advance(1000)
  expect(maskOf(container)?.getAttribute('data-state')).toBe('loading')
  expect(maskOf(container)?.querySelector('.gp-files__html-mask-label')?.textContent).toBe(t('files.htmlRendering'))
  advance(3000)
  expect(maskOf(container)?.getAttribute('data-state')).toBe('slow')
  // The counter counts from the start of the wait, not from the slow state.
  expect(maskOf(container)?.querySelector('.gp-files__html-mask-elapsed')?.textContent).toBe(t('files.htmlRenderingSeconds', { seconds: 4 }))
  // The label is spoken only once the region can be announced.
  advance(20)
  expect(maskOf(container)?.querySelector('.gp-files__html-mask-label')?.textContent).toBe(t('files.htmlRenderingSlow'))
  advance(2000)
  expect(maskOf(container)?.querySelector('.gp-files__html-mask-elapsed')?.textContent).toBe(t('files.htmlRenderingSeconds', { seconds: 6 }))
  const stop = maskOf(container)?.querySelector('.gp-files__html-mask-stop')
  expect(stop?.textContent).toBe(t('files.htmlStopRendering'))
  fireEvent.click(stop as HTMLElement)
  expect(onStop).toHaveBeenCalledTimes(1)
})

it('announces the plain rendering wait while the page is still parsing', () => {
  const { container } = render(<HtmlFrame frame={{ kind: 'interactive', src: 'blob:x' }} title="r" t={t} />)
  advance(20)
  expect(maskOf(container)?.querySelector('.gp-files__html-mask-label')?.textContent).toBe(t('files.htmlRendering'))
})

it('offers no stop control when the caller has nothing to stop', () => {
  const { container } = render(<HtmlFrame frame={{ kind: 'interactive', src: 'blob:x' }} title="r" t={t} />)
  advance(4000)
  expect(maskOf(container)?.getAttribute('data-state')).toBe('slow')
  expect(maskOf(container)?.querySelector('.gp-files__html-mask-stop')).toBeNull()
})

it('reveals a frame that never reports, at the hard cap', () => {
  const { container } = render(<HtmlFrame frame={{ kind: 'interactive', src: 'blob:x' }} title="r" t={t} />)
  advance(19999)
  expect(maskOf(container)?.getAttribute('data-state')).toBe('slow')
  advance(1)
  expect(maskOf(container)?.getAttribute('data-state')).toBe('ready')
  expect(frameOf(container).hasAttribute('inert')).toBe(false)
})

it('clears the pending reveal when the frame is taken off the page', () => {
  const { container, unmount } = render(<HtmlFrame frame={{ kind: 'interactive', src: 'blob:x' }} title="r" t={t} />)
  // A load is pending its fallback reveal when the pane goes away.
  fireEvent.load(frameOf(container))
  unmount()
  advance(30000)
  expect(container.innerHTML).toBe('')
})

it('keeps counting one wait when the mount runs twice', () => {
  const { container } = render(<StrictMode><HtmlFrame frame={{ kind: 'interactive', src: 'blob:x' }} title="r" t={t} /></StrictMode>)
  advance(4000)
  const mask = maskOf(container)
  expect(mask?.getAttribute('data-state')).toBe('slow')
  expect(mask?.querySelector('.gp-files__html-mask-elapsed')?.textContent).toBe(t('files.htmlRenderingSeconds', { seconds: 4 }))
})

it('leaves a static document alone whatever the clock does', () => {
  const { container } = render(<HtmlFrame frame={{ kind: 'static', srcdoc: '<p>hi</p>' }} title="r" t={t} />)
  fireEvent.load(frameOf(container))
  advance(30000)
  expect(container.querySelector('.gp-files__html-mask')).toBeNull()
  expect(frameOf(container).hasAttribute('inert')).toBe(false)
})
