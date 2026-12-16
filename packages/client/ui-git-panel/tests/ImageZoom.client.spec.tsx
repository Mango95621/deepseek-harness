// @vitest-environment jsdom
/**
 * The zoomable image and its fullscreen lightbox.
 *
 * jsdom has no layout, so the numbers the component reads are supplied here:
 * the image's decoded size, the size it currently occupies, and the scroll
 * box's own box. That makes every zoom step observable — the label, the width
 * written on the picture, and the scroll correction that keeps the point under
 * the cursor fixed — and lets the pan, pinch and drag guards be driven exactly
 * as a browser would.
 */
import { createElement as h } from 'react'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ZoomableImage } from '../src/client/ImageZoom.tsx'
import { en } from '../src/client/locales.ts'
import type { GitKey } from '../src/client/locales.ts'

const descriptors = {
  naturalWidth: Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'naturalWidth'),
  naturalHeight: Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'naturalHeight'),
  complete: Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'complete'),
  clientWidth: Object.getOwnPropertyDescriptor(Element.prototype, 'clientWidth'),
  clientHeight: Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight'),
  scrollWidth: Object.getOwnPropertyDescriptor(Element.prototype, 'scrollWidth'),
  scrollHeight: Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight'),
  scrollLeft: Object.getOwnPropertyDescriptor(Element.prototype, 'scrollLeft'),
  scrollTop: Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop'),
  getBoundingClientRect: Object.getOwnPropertyDescriptor(Element.prototype, 'getBoundingClientRect'),
}

/** What the picture decoded to, and how big the browser currently draws it. */
const decoded = { w: 0, h: 0, complete: false }
const shown = { w: 0 }
/** The scroll viewport's own box, in the layout jsdom does not perform. */
const box = { left: 0, top: 0, width: 400, height: 300 }
const offsets = new WeakMap<Element, { left: number; top: number }>()

/** The pane's own observer, so a resize is delivered on demand. */
class ObserverSpy {
  static readonly all: ObserverSpy[] = []
  readonly targets: Element[] = []
  constructor(readonly callback: ResizeObserverCallback) { ObserverSpy.all.push(this) }
  observe(target: Element): void { this.targets.push(target) }
  unobserve(): void {}
  disconnect(): void {}
  deliver(): void { this.callback([], this) }
}

function attr(this: Element, name: string): number {
  const raw = this.getAttribute(name)
  return raw === null ? 0 : Number(raw)
}

beforeEach(() => {
  ObserverSpy.all.length = 0
  decoded.w = 0
  decoded.h = 0
  decoded.complete = false
  shown.w = 0
  Object.defineProperty(HTMLImageElement.prototype, 'naturalWidth', { configurable: true, get: () => decoded.w })
  Object.defineProperty(HTMLImageElement.prototype, 'naturalHeight', { configurable: true, get: () => decoded.h })
  Object.defineProperty(HTMLImageElement.prototype, 'complete', { configurable: true, get: () => decoded.complete })
  Object.defineProperty(Element.prototype, 'clientWidth', {
    configurable: true,
    get(this: Element) { return this.classList.contains('gp-zoom__img') ? shown.w : attr.call(this, 'data-cw') },
  })
  Object.defineProperty(Element.prototype, 'clientHeight', { configurable: true, get(this: Element) { return attr.call(this, 'data-ch') } })
  Object.defineProperty(Element.prototype, 'scrollWidth', { configurable: true, get(this: Element) { return attr.call(this, 'data-sw') } })
  Object.defineProperty(Element.prototype, 'scrollHeight', { configurable: true, get(this: Element) { return attr.call(this, 'data-sh') } })
  Object.defineProperty(Element.prototype, 'scrollLeft', {
    configurable: true,
    get(this: Element) { return (offsets.get(this) ?? { left: 0, top: 0 }).left },
    set(this: Element, value: number) { offsets.set(this, { ...(offsets.get(this) ?? { left: 0, top: 0 }), left: value }) },
  })
  Object.defineProperty(Element.prototype, 'scrollTop', {
    configurable: true,
    get(this: Element) { return (offsets.get(this) ?? { left: 0, top: 0 }).top },
    set(this: Element, value: number) { offsets.set(this, { ...(offsets.get(this) ?? { left: 0, top: 0 }), top: value }) },
  })
  Object.defineProperty(Element.prototype, 'getBoundingClientRect', {
    configurable: true,
    get: () => () => ({
      ...box,
      right: box.left + box.width,
      bottom: box.top + box.height,
      x: box.left,
      y: box.top,
      toJSON: () => ({}),
    }) as DOMRect,
  })
  vi.stubGlobal('ResizeObserver', ObserverSpy)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  for (const [name, descriptor] of Object.entries(descriptors)) {
    const target = name === 'naturalWidth' || name === 'naturalHeight' || name === 'complete' ? HTMLImageElement.prototype : Element.prototype
    if (descriptor === undefined) Reflect.deleteProperty(target, name)
    else Object.defineProperty(target, name, descriptor)
  }
})

function t(key: GitKey, params?: Record<string, string | number>): string {
  let s: string = en[key] ?? key
  for (const [name, value] of Object.entries(params ?? {})) s = s.split(`{${name}}`).join(String(value))
  return s
}

/** Decode the picture at `w` × `h`, currently drawn `rendered` px wide. */
function picture(w: number, h: number, rendered: number): void {
  decoded.w = w
  decoded.h = h
  decoded.complete = true
  shown.w = rendered
}

interface ZoomProps {
  readonly src?: string
  readonly alt?: string
  readonly fullscreen?: boolean
  readonly onEmptyAreaMouseDown?: () => void
  readonly menuProps?: Record<string, unknown>
}

function image(props: ZoomProps = {}): ReturnType<typeof render> {
  return render(h(ZoomableImage, {
    src: props.src ?? 'shot.png',
    alt: props.alt ?? 'A shot',
    t,
    viewportClass: 'gp-zoom__vp-test',
    ...(props.fullscreen === undefined ? {} : { fullscreen: props.fullscreen }),
    ...(props.onEmptyAreaMouseDown === undefined ? {} : { onEmptyAreaMouseDown: props.onEmptyAreaMouseDown }),
    ...(props.menuProps === undefined ? {} : { menuProps: props.menuProps }),
  }))
}

function viewport(container: HTMLElement): HTMLElement {
  const vp = container.querySelector<HTMLElement>('.gp-zoom__scroll')
  if (vp === null) throw new Error('no viewport')
  vp.setAttribute('data-cw', '400')
  vp.setAttribute('data-ch', '300')
  return vp
}

/** Give the viewport content to scroll, so a drag is a pan rather than a press. */
function scrollable(container: HTMLElement): HTMLElement {
  const vp = viewport(container)
  vp.setAttribute('data-sw', '800')
  vp.setAttribute('data-sh', '600')
  return vp
}

function blocked(container: HTMLElement): HTMLElement {
  const vp = viewport(container)
  vp.setAttribute('data-sw', '400')
  vp.setAttribute('data-sh', '300')
  return vp
}

function pictureOf(container: HTMLElement): HTMLImageElement {
  const img = container.querySelector<HTMLImageElement>('.gp-zoom__img')
  if (img === null) throw new Error('no picture')
  return img
}

function control(container: HTMLElement, label: string): HTMLElement {
  const button = container.querySelector<HTMLElement>(`[aria-label="${label}"]`)
  if (button === null) throw new Error(`no control labelled ${label}`)
  return button
}

function bar(container: HTMLElement): HTMLElement {
  const group = container.querySelector<HTMLElement>('.gp-zoom__bar')
  if (group === null) throw new Error('no zoom bar')
  return group
}

/** The label the zoom bar shows: the fit percentage or the numeric scale. */
function percentLabel(container: HTMLElement): string {
  const button = container.querySelector<HTMLElement>('.gp-zoom__pct')
  return button?.textContent ?? ''
}

function decode(container: HTMLElement): void {
  fireEvent.load(pictureOf(container))
}

/** Give the picture a decoded size and load it in one step. */
function show(container: HTMLElement, w: number, h: number, rendered: number): void {
  picture(w, h, rendered)
  decode(container)
}

function gesture(type: string, scale: number, clientX = 100, clientY = 50, cancelable = true): Event {
  const event = new Event(type, { bubbles: true, cancelable })
  Object.defineProperty(event, 'scale', { value: scale })
  Object.defineProperty(event, 'clientX', { value: clientX })
  Object.defineProperty(event, 'clientY', { value: clientY })
  return event
}

function press(vp: HTMLElement, init: Record<string, unknown> = {}): void {
  fireEvent.pointerDown(vp, { button: 0, pointerType: 'mouse', clientX: 100, clientY: 100, pointerId: 1, ...init })
}

function drag(to: Record<string, unknown>): void {
  fireEvent(window, new PointerEvent('pointermove', { pointerId: 1, buttons: 1, clientX: 130, clientY: 120, bubbles: true, ...to }))
}

it('shows the picture with no zoom bar until it has a decoded size', () => {
  const { container } = image()
  const img = pictureOf(container)
  expect(img.getAttribute('src')).toBe('shot.png')
  expect(img.getAttribute('alt')).toBe('A shot')
  expect(img.getAttribute('draggable')).toBe('false')
  expect(container.querySelector('.gp-zoom__scroll')?.getAttribute('class')).toContain('gp-zoom__vp-test')
  expect(container.querySelector('.gp-zoom__bar')).toBeNull()
  expect(container.querySelector('.gp-zoom')?.hasAttribute('data-zoomed')).toBe(false)
})

it('offers the zoom controls and the fit percentage once the picture loads', () => {
  const { container } = image()
  show(container, 1000, 500, 400)
  expect(bar(container).getAttribute('role')).toBe('group')
  expect(bar(container).getAttribute('aria-label')).toBe(t('files.zoomBar'))
  expect(percentLabel(container)).toBe('40%')
  expect(percentLabel(container)).toBe('40%')
  expect(container.querySelector('.gp-zoom__btn--text')?.getAttribute('aria-pressed')).toBe('true')
  expect(control(container, t('files.zoomOut')).textContent).toBe('−')
  expect(control(container, t('files.zoomIn')).textContent).toBe('+')
  expect(control(container, t('files.zoomFullscreen')).textContent).toBe('⤡')
  expect(control(container, `${percentLabel(container)}，${t('files.zoomActual')}`)).not.toBeNull()
})

it('waits for the decode before reporting a fit percentage', () => {
  const { container } = image()
  // Decoded, but laid out at zero width: there is nothing truthful to report.
  picture(1000, 500, 0)
  decode(container)
  expect(percentLabel(container)).toBe('—')
  expect(container.querySelector('.gp-zoom')?.hasAttribute('data-zoomed')).toBe(false)
})

it('ignores a zoom command it cannot measure the picture for', () => {
  const { container } = image()
  picture(1000, 500, 0)
  decode(container)
  const vp = viewport(container)
  fireEvent.click(control(container, t('files.zoomIn')))
  fireEvent.click(percentLabelButton(container))
  fireEvent.doubleClick(pictureOf(container))
  expect(percentLabel(container)).toBe('—')
  expect(container.querySelector('.gp-zoom')?.hasAttribute('data-zoomed')).toBe(false)
  expect(vp.scrollLeft).toBe(0)
})

it('ignores a load report from a picture that has nothing decoded', () => {
  const { container } = image()
  decoded.complete = false
  decoded.w = 1000
  fireEvent.load(pictureOf(container))
  expect(container.querySelector('.gp-zoom__bar')).toBeNull()
})

it('steps the zoom around the viewport center', () => {
  const { container } = image()
  const vp = viewport(container)
  show(container, 1000, 500, 400)
  fireEvent.click(control(container, t('files.zoomIn')))
  // 40% on screen * 1.25, drawn against the natural width.
  expect(percentLabel(container)).toBe('50%')
  expect(pictureOf(container).style.width).toBe('500px')
  expect(pictureOf(container).style.maxWidth).toBe('none')
  expect(pictureOf(container).style.maxHeight).toBe('none')
  expect(container.querySelector('.gp-zoom')?.getAttribute('data-zoomed')).toBe('true')
  // The point under the cursor (the center, 200,150) stays where it was.
  expect(vp.scrollLeft).toBe(50)
  expect(vp.scrollTop).toBe(37.5)
  shown.w = 500
  fireEvent.click(control(container, t('files.zoomOut')))
  expect(percentLabel(container)).toBe('40%')
  expect(pictureOf(container).style.width).toBe('400px')
})

it('shows the picture at its natural size and back to fit', () => {
  const { container } = image()
  const vp = viewport(container)
  show(container, 1000, 500, 400)
  fireEvent.click(percentLabelButton(container))
  expect(percentLabel(container)).toBe('100%')
  expect(pictureOf(container).style.width).toBe('1000px')
  expect(vp.scrollLeft).toBe(300)
  expect(vp.scrollTop).toBe(225)
  fireEvent.click(container.querySelector<HTMLElement>('.gp-zoom__btn--text') as HTMLElement)
  expect(percentLabel(container)).toBe('40%')
  // Back in fit mode the picture is sized by the viewport, not by a scale.
  expect(pictureOf(container).style.width).toBe('')
  expect(container.querySelector('.gp-zoom__btn--text')?.getAttribute('aria-pressed')).toBe('true')
})

it('leaves the picture alone when the asked-for scale is the one on screen', () => {
  const { container } = image()
  const vp = viewport(container)
  show(container, 1000, 500, 1000)
  fireEvent.click(percentLabelButton(container))
  vp.scrollLeft = 25
  fireEvent.click(percentLabelButton(container))
  expect(percentLabel(container)).toBe('100%')
  expect(vp.scrollLeft).toBe(25)
})

it('stops at the ends of the zoom range', () => {
  const { container } = image()
  picture(1000, 500, 8000)
  decode(container)
  fireEvent.click(control(container, t('files.zoomIn')))
  expect(percentLabel(container)).toBe('800%')
})

it('toggles between fit and natural size on a double click', () => {
  const { container } = image()
  viewport(container)
  show(container, 1000, 500, 400)
  fireEvent.doubleClick(pictureOf(container))
  expect(percentLabel(container)).toBe('100%')
  fireEvent.doubleClick(pictureOf(container))
  expect(percentLabel(container)).toBe('40%')
})

it('does not pair a pan with the double click it produces', () => {
  const now = vi.spyOn(performance, 'now').mockReturnValue(1000)
  const { container } = image()
  const vp = scrollable(container)
  show(container, 1000, 500, 400)
  press(vp)
  drag({})
  fireEvent(window, new PointerEvent('pointerup', { pointerId: 1, bubbles: true }))
  now.mockReturnValue(1100)
  fireEvent.doubleClick(pictureOf(container))
  expect(percentLabel(container)).toBe('40%')
  now.mockReturnValue(1400)
  fireEvent.doubleClick(pictureOf(container))
  expect(percentLabel(container)).toBe('100%')
})

it('zooms around the cursor on a trackpad pinch', () => {
  const { container } = image()
  const vp = viewport(container)
  show(container, 1000, 500, 400)
  const event = createWheel({ ctrlKey: true, deltaY: -10, clientX: 100, clientY: 50 })
  fireEvent(pictureOf(container), event)
  expect(event.defaultPrevented).toBe(true)
  expect(percentLabel(container)).toBe('48%')
  expect(vp.scrollLeft).toBe(20)
  expect(vp.scrollTop).toBe(10)
})

it('leaves a plain wheel to the browser', () => {
  const { container } = image()
  const vp = viewport(container)
  show(container, 1000, 500, 400)
  const event = createWheel({ deltaY: -10, clientX: 100, clientY: 50 })
  fireEvent(pictureOf(container), event)
  expect(event.defaultPrevented).toBe(false)
  expect(percentLabel(container)).toBe('40%')
  expect(vp.scrollLeft).toBe(0)
})

it('cancels the browser zoom even where it cannot take the pinch itself', () => {
  const { container } = image()
  viewport(container)
  decoded.complete = false
  decoded.w = 1000
  const event = createWheel({ ctrlKey: true, deltaY: -10, clientX: 10, clientY: 10 })
  fireEvent(pictureOf(container), event)
  // Ctrl+wheel over the viewport must not zoom the whole page.
  expect(event.defaultPrevented).toBe(true)
  expect(container.querySelector('.gp-zoom__bar')).toBeNull()
})

it('takes no pinch it cannot place against the picture on screen', () => {
  const { container } = image()
  viewport(container)
  show(container, 1000, 500, 400)
  shown.w = 0
  const event = createWheel({ ctrlKey: true, deltaY: -10, clientX: 10, clientY: 10 })
  fireEvent(pictureOf(container), event)
  expect(event.defaultPrevented).toBe(true)
  expect(percentLabel(container)).toBe('40%')
})

it('honors an uncancellable wheel event', () => {
  const { container } = image()
  viewport(container)
  show(container, 1000, 500, 400)
  const event = createWheel({ ctrlKey: true, deltaY: -10, cancelable: false })
  fireEvent(pictureOf(container), event)
  expect(event.defaultPrevented).toBe(false)
  // The pinch still took effect.
  expect(percentLabel(container)).toBe('48%')
})

it('zooms an older Safari pinch from the scale the gesture started at', () => {
  const { container } = image()
  const vp = viewport(container)
  show(container, 1000, 500, 400)
  const start = gesture('gesturestart', 1)
  act(() => { pictureOf(container).dispatchEvent(start) })
  expect(start.defaultPrevented).toBe(true)
  act(() => { pictureOf(container).dispatchEvent(gesture('gesturechange', 1.5)) })
  expect(percentLabel(container)).toBe('60%')
  expect(vp.scrollLeft).toBeCloseTo(50, 6)
  expect(vp.scrollTop).toBeCloseTo(25, 6)
  // The scale is cumulative: a later change still measures from the start.
  act(() => { pictureOf(container).dispatchEvent(gesture('gesturechange', 3)) })
  expect(percentLabel(container)).toBe('120%')
})

it('pinches without cancelling a gesture the browser already claimed', () => {
  const { container } = image()
  viewport(container)
  show(container, 1000, 500, 400)
  const start = gesture('gesturestart', 1, 100, 50, false)
  act(() => { pictureOf(container).dispatchEvent(start) })
  const change = gesture('gesturechange', 2, 100, 50, false)
  act(() => { pictureOf(container).dispatchEvent(change) })
  expect(start.defaultPrevented).toBe(false)
  expect(change.defaultPrevented).toBe(false)
  expect(percentLabel(container)).toBe('80%')
})

it('ignores a gesture change that never started and one after it ended', () => {
  const { container } = image()
  viewport(container)
  show(container, 1000, 500, 400)
  act(() => { pictureOf(container).dispatchEvent(gesture('gesturechange', 3)) })
  expect(percentLabel(container)).toBe('40%')
  act(() => { pictureOf(container).dispatchEvent(gesture('gesturestart', 1)) })
  act(() => { pictureOf(container).dispatchEvent(gesture('gestureend', 1)) })
  act(() => { pictureOf(container).dispatchEvent(gesture('gesturechange', 3)) })
  expect(percentLabel(container)).toBe('40%')
})

it('ignores a pinch on a picture it cannot measure', () => {
  const { container } = image()
  viewport(container)
  picture(1000, 500, 0)
  decode(container)
  const start = gesture('gesturestart', 1)
  act(() => { pictureOf(container).dispatchEvent(start) })
  expect(start.defaultPrevented).toBe(false)
})

it('pans the viewport with a mouse drag', () => {
  const { container } = image()
  const vp = scrollable(container)
  show(container, 1000, 500, 400)
  press(vp)
  drag({})
  expect(container.querySelector('.gp-zoom')?.getAttribute('data-dragging')).toBe('true')
  expect(vp.scrollLeft).toBe(-30)
  expect(vp.scrollTop).toBe(-20)
  // The pan follows the pointer for as long as the button is down.
  drag({ clientX: 160, clientY: 140 })
  expect(vp.scrollLeft).toBe(-60)
  expect(vp.scrollTop).toBe(-40)
  fireEvent(window, new PointerEvent('pointerup', { pointerId: 1, bubbles: true }))
  expect(container.querySelector('.gp-zoom')?.hasAttribute('data-dragging')).toBe(false)
  // The drag is over: a later move must not keep panning.
  drag({ clientX: 200, clientY: 200 })
  expect(vp.scrollLeft).toBe(-60)
})

it('does not start a pan on a press that barely moves', () => {
  const { container } = image()
  const vp = scrollable(container)
  show(container, 1000, 500, 400)
  press(vp)
  drag({ clientX: 101, clientY: 101 })
  expect(container.querySelector('.gp-zoom')?.hasAttribute('data-dragging')).toBe(false)
  expect(vp.scrollLeft).toBe(0)
})

it('tracks the drag for a press on a picture that has nowhere to scroll', () => {
  const { container } = image()
  const vp = blocked(container)
  show(container, 1000, 500, 400)
  press(vp)
  drag({})
  // It is still a drag (a click is not a pan), but there is nothing to move.
  expect(container.querySelector('.gp-zoom')?.getAttribute('data-dragging')).toBe('true')
  expect(vp.scrollLeft).toBe(0)
})

it('stops panning when the button is released outside the window', () => {
  const { container } = image()
  const vp = scrollable(container)
  show(container, 1000, 500, 400)
  press(vp)
  drag({ buttons: 0 })
  expect(container.querySelector('.gp-zoom')?.hasAttribute('data-dragging')).toBe(false)
  drag({ clientX: 300, clientY: 300 })
  expect(vp.scrollLeft).toBe(0)
})

it('ignores pointer traffic from another pointer', () => {
  const { container } = image()
  const vp = scrollable(container)
  show(container, 1000, 500, 400)
  press(vp)
  drag({ pointerId: 7 })
  expect(container.querySelector('.gp-zoom')?.hasAttribute('data-dragging')).toBe(false)
  expect(vp.scrollLeft).toBe(0)
  fireEvent(window, new PointerEvent('pointerup', { pointerId: 7, bubbles: true }))
  drag({})
  expect(container.querySelector('.gp-zoom')?.getAttribute('data-dragging')).toBe('true')
})

it('takes the pan over only for a plain mouse press', () => {
  const { container } = image()
  const vp = scrollable(container)
  show(container, 1000, 500, 400)
  // A touch press keeps the browser's own inertial scrolling.
  press(vp, { pointerType: 'touch' })
  drag({})
  expect(vp.scrollLeft).toBe(0)
  // A right-button press is a menu, not a pan.
  press(vp, { button: 2 })
  drag({ clientX: 140, clientY: 140 })
  expect(vp.scrollLeft).toBe(0)
})

it('leaves a press on the scrollbar gutter to the browser', () => {
  const { container } = image()
  const vp = scrollable(container)
  show(container, 1000, 500, 400)
  // The gutter sits past the viewport's own width.
  press(vp, { clientX: 500, clientY: 500 })
  drag({})
  expect(container.querySelector('.gp-zoom')?.hasAttribute('data-dragging')).toBe(false)
})

it('ends the pan when the pointer is cancelled', () => {
  const { container } = image()
  const vp = scrollable(container)
  show(container, 1000, 500, 400)
  press(vp)
  drag({})
  fireEvent(window, new PointerEvent('pointercancel', { pointerId: 1, bubbles: true }))
  expect(container.querySelector('.gp-zoom')?.hasAttribute('data-dragging')).toBe(false)
})

it('keeps the fit percentage honest while the viewport resizes', () => {
  const { container } = image()
  viewport(container)
  show(container, 1000, 500, 400)
  expect(percentLabel(container)).toBe('40%')
  shown.w = 250
  act(() => { ObserverSpy.all[0]?.deliver() })
  expect(percentLabel(container)).toBe('25%')
  // Observed, but the pane watches the scroll box rather than the picture.
  expect(ObserverSpy.all[0]?.targets[0]?.className).toContain('gp-zoom__scroll')
})

it('never lets a zoomed picture report itself as fitted', () => {
  const { container } = image()
  viewport(container)
  show(container, 1000, 500, 400)
  fireEvent.click(control(container, t('files.zoomIn')))
  shown.w = 100
  act(() => { ObserverSpy.all[0]?.deliver() })
  expect(percentLabel(container)).toBe('50%')
})

it('reads a resize even where the shell cannot report one', () => {
  vi.stubGlobal('ResizeObserver', undefined)
  const { container } = image()
  show(container, 1000, 500, 400)
  expect(percentLabel(container)).toBe('40%')
})

it('starts a new picture at fit, with its own decoded size', () => {
  const view = image()
  show(view.container, 1000, 500, 400)
  fireEvent.click(percentLabelButton(view.container))
  expect(percentLabel(view.container)).toBe('100%')
  // Swapping the source in place is a new picture.
  picture(400, 200, 200)
  view.rerender(h(ZoomableImage, { src: 'other.png', alt: 'Another', t, viewportClass: 'gp-zoom__vp-test' }))
  expect(pictureOf(view.container).getAttribute('src')).toBe('other.png')
  expect(percentLabel(view.container)).toBe('50%')
  expect(view.container.querySelector('.gp-zoom')?.hasAttribute('data-zoomed')).toBe(false)
})

it('holds the bar back when a swapped-in source has not decoded yet', () => {
  const view = image()
  show(view.container, 1000, 500, 400)
  decoded.complete = false
  view.rerender(h(ZoomableImage, { src: 'other.png', alt: 'Another', t, viewportClass: 'gp-zoom__vp-test' }))
  expect(view.container.querySelector('.gp-zoom__bar')).toBeNull()
})

it('keeps the zoom level when a picture finishes loading while zoomed', () => {
  const { container } = image()
  viewport(container)
  show(container, 1000, 500, 400)
  fireEvent.click(control(container, t('files.zoomIn')))
  expect(percentLabel(container)).toBe('50%')
  // A second load report — a re-decoded source — must not fall back to fit.
  picture(2000, 1000, 1000)
  decode(container)
  expect(percentLabel(container)).toBe('50%')
  expect(pictureOf(container).style.width).toBe('1000px')
  expect(container.querySelector('.gp-zoom')?.getAttribute('data-zoomed')).toBe('true')
})

it('binds the picture menu the caller supplies', () => {
  const { container } = image({ menuProps: { 'data-menu': 'bound', tabIndex: -1 } })
  const img = pictureOf(container)
  expect(img.getAttribute('data-menu')).toBe('bound')
  expect(img.getAttribute('tabindex')).toBe('-1')
})

it('reports a press on the empty area, never one on the picture', () => {
  const onEmptyAreaMouseDown = vi.fn()
  const { container } = image({ onEmptyAreaMouseDown })
  const vp = viewport(container)
  fireEvent.mouseDown(pictureOf(container))
  expect(onEmptyAreaMouseDown).not.toHaveBeenCalled()
  fireEvent.mouseDown(vp)
  expect(onEmptyAreaMouseDown).toHaveBeenCalledTimes(1)
})

it('opens the picture fullscreen and closes it from its own controls', () => {
  const { container } = image()
  const vp = viewport(container)
  show(container, 1000, 500, 400)
  const opener = control(container, t('files.zoomFullscreen'))
  opener.focus()
  fireEvent.click(opener)
  const dialog = document.body.querySelector<HTMLElement>('.gp-zl-backdrop')
  expect(dialog).not.toBeNull()
  expect(dialog?.getAttribute('role')).toBe('dialog')
  expect(dialog?.getAttribute('aria-modal')).toBe('true')
  expect(dialog?.getAttribute('aria-label')).toBe(t('files.zoomFullscreen'))
  // The lightbox shows the same picture, with the viewport's own class and no
  // second fullscreen control.
  expect(dialog?.querySelector('.gp-zoom__img')?.getAttribute('src')).toBe('shot.png')
  expect(dialog?.querySelector('.gp-zl-viewport')).not.toBeNull()
  expect(dialog?.querySelector(`[aria-label="${t('files.zoomFullscreen')}"]`)).toBeNull()
  expect(document.activeElement).toBe(dialog?.querySelector('.gp-zl-close'))
  fireEvent.click(dialog?.querySelector('.gp-zl-close') as HTMLElement)
  expect(document.body.querySelector('.gp-zl-backdrop')).toBeNull()
  expect(document.activeElement).toBe(opener)
  // The page behind never moved.
  expect(vp.scrollLeft).toBe(0)
})

it('closes the lightbox from the backdrop and from Escape', () => {
  const { container } = image()
  viewport(container)
  show(container, 1000, 500, 400)
  const open = (): void => { fireEvent.click(control(container, t('files.zoomFullscreen'))) }
  open()
  fireEvent.mouseDown(document.body.querySelector('.gp-zl-mask') as HTMLElement)
  expect(document.body.querySelector('.gp-zl-backdrop')).toBeNull()
  open()
  fireEvent.mouseDown(document.body.querySelector('.gp-zl-viewport') as HTMLElement)
  expect(document.body.querySelector('.gp-zl-backdrop')).toBeNull()
  open()
  fireEvent.keyDown(window, { key: 'Escape' })
  expect(document.body.querySelector('.gp-zl-backdrop')).toBeNull()
})

it('leaves the lightbox open for a press on the picture inside it', () => {
  const { container } = image()
  viewport(container)
  show(container, 1000, 500, 400)
  fireEvent.click(control(container, t('files.zoomFullscreen')))
  const inside = document.body.querySelector('.gp-zl-frame .gp-zoom__scroll') as HTMLElement
  fireEvent.mouseDown(inside.querySelector('.gp-zoom__img') as HTMLElement)
  expect(document.body.querySelector('.gp-zl-backdrop')).not.toBeNull()
})

it('hides the fullscreen control where the caller does not want one', () => {
  const { container } = image({ fullscreen: false })
  viewport(container)
  show(container, 1000, 500, 400)
  expect(container.querySelector(`[aria-label="${t('files.zoomFullscreen')}"]`)).toBeNull()
})

/** The percentage control: its label names both the value and the action. */
function percentLabelButton(container: HTMLElement): HTMLElement {
  const button = container.querySelector<HTMLElement>('.gp-zoom__pct')
  if (button === null) throw new Error('no percentage control')
  return button
}

function createWheel(init: Record<string, unknown>): WheelEvent {
  return new WheelEvent('wheel', { bubbles: true, cancelable: true, ...init })
}
