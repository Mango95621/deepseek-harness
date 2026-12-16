// @vitest-environment jsdom
/**
 * The rendered-Markdown pane and its floating outline.
 *
 * The outline is read off the live document, so the fixtures here are real
 * headings: an SVG's own heading is picture content and stays out of the list,
 * an empty heading makes no row, and a document with fewer than two sections
 * gets no outline at all. What the reader sees is the corner button, the card
 * it expands into, which row is marked current as the document scrolls, and
 * the focus handoff each swap performs.
 */
import { StrictMode, createElement as h } from 'react'
import type { ReactElement, ReactNode } from 'react'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MarkdownPane } from '../src/client/MarkdownPane.tsx'
import { en } from '../src/client/locales.ts'
import type { GitKey } from '../src/client/locales.ts'

const descriptors = {
  offsetTop: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetTop'),
  offsetHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight'),
  scrollTop: Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop'),
  scrollHeight: Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight'),
  clientHeight: Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight'),
  clientWidth: Object.getOwnPropertyDescriptor(Element.prototype, 'clientWidth'),
  scrollTo: Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTo'),
}

/** Scrolled offsets, which jsdom models as a layout-free zero. */
const scrollTops = new WeakMap<Element, number>()
const scrollTo = vi.fn()

/** The points of the document the outline is measured against. */
const ROW_TOP = 30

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

function dimension(name: string): (this: Element) => number {
  return function value(this: Element): number {
    const raw = this.getAttribute(name)
    return raw === null ? 0 : Number(raw)
  }
}

beforeEach(() => {
  ObserverSpy.all.length = 0
  scrollTo.mockClear()
  Object.defineProperty(HTMLElement.prototype, 'offsetTop', {
    configurable: true,
    get(this: HTMLElement) {
      if (this.classList.contains('gp-files__toc-item')) {
        const siblings = this.parentElement === null ? [] : [...this.parentElement.children]
        return ROW_TOP * siblings.indexOf(this)
      }
      return dimension('data-top').call(this)
    },
  })
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: dimension('data-h') })
  Object.defineProperty(Element.prototype, 'scrollTop', {
    configurable: true,
    get(this: Element) { return scrollTops.get(this) ?? 0 },
    set(this: Element, value: number) { scrollTops.set(this, value) },
  })
  Object.defineProperty(Element.prototype, 'scrollHeight', { configurable: true, get: dimension('data-sh') })
  Object.defineProperty(Element.prototype, 'clientHeight', { configurable: true, get: dimension('data-ch') })
  Object.defineProperty(Element.prototype, 'clientWidth', { configurable: true, get: dimension('data-cw') })
  Object.defineProperty(Element.prototype, 'scrollTo', { configurable: true, writable: true, value: scrollTo })
  vi.stubGlobal('ResizeObserver', ObserverSpy)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  for (const [name, descriptor] of Object.entries(descriptors)) {
    const target = name === 'offsetTop' || name === 'offsetHeight' ? HTMLElement.prototype : Element.prototype
    if (descriptor === undefined) Reflect.deleteProperty(target, name)
    else Object.defineProperty(target, name, descriptor)
  }
})

function t(key: GitKey, params?: Record<string, string | number>): string {
  let s: string = en[key] ?? key
  for (const [name, value] of Object.entries(params ?? {})) s = s.split(`{${name}}`).join(String(value))
  return s
}

/** Five sections, so an outline row exists for every depth the panel indents. */
const FIVE = [
  h('h1', { key: 'a', 'data-top': 0 }, 'One'),
  h('h2', { key: 'b', 'data-top': 100 }, 'Two'),
  h('h3', { key: 'c', 'data-top': 200 }, 'Three'),
  h('h4', { key: 'd', 'data-top': 300 }, 'Four'),
  h('h5', { key: 'e', 'data-top': 400 }, 'Five'),
]

interface PaneProps {
  readonly body?: ReactNode
  readonly source?: string
  readonly openToken?: number
  readonly hidden?: boolean
  readonly onDismiss?: () => void
}

function pane(props: PaneProps = {}): ReactElement {
  return h(MarkdownPane, {
    body: props.body ?? FIVE,
    source: props.source ?? 'doc',
    openToken: props.openToken ?? 1,
    hidden: props.hidden ?? false,
    onDismiss: props.onDismiss ?? (() => {}),
    t,
  })
}

/** The scroll box: 200px tall over 1000px of content. */
function documentBox(container: HTMLElement): HTMLElement {
  const box = container.querySelector<HTMLElement>('.gp-files__markdown')
  if (box === null) throw new Error('no document region')
  box.setAttribute('data-sh', '1000')
  box.setAttribute('data-ch', '200')
  return box
}

function rows(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>('.gp-files__toc-item')]
}

function currentRow(container: HTMLElement): HTMLElement | null {
  return container.querySelector<HTMLElement>('.gp-files__toc-item[aria-current="true"]')
}

function click(el: Element | null | undefined): void {
  if (el === null || el === undefined) throw new Error('nothing to click')
  fireEvent.click(el)
}

/** Let the pane's scroll measurement run: it is throttled to one per frame. */
async function nextFrame(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => { requestAnimationFrame(() => { resolve() }) })
  })
}

async function scrollTo_(box: HTMLElement, top: number): Promise<void> {
  box.scrollTop = top
  fireEvent.scroll(box)
  await nextFrame()
}

it('renders the document with no outline for a single section', () => {
  const { container } = render(pane({ body: h('h1', null, 'Only') }))
  expect(container.querySelector('.gp-files__markdown-body')?.textContent).toBe('Only')
  expect(container.querySelector('.gp-files__toc-open')).toBeNull()
})

it('reads the outline off the document, skipping picture headings and blanks', () => {
  const body = [
    h('h1', { key: 'a', 'data-top': 0 }, 'One'),
    h('svg', { key: 's' }, h('h2', { key: 'in' }, 'Diagram label')),
    h('h2', { key: 'e', 'data-top': 50 }, '   '),
  ]
  const { container } = render(pane({ body }))
  // One usable heading is not an outline.
  expect(container.querySelector('.gp-files__toc-open')).toBeNull()
  const second = h('h3', { key: 'b', 'data-top': 120 }, 'Two')
  const { container: both } = render(pane({ body: [...body, second] }))
  const button = both.querySelector('.gp-files__toc-open')
  expect(button?.getAttribute('aria-label')).toBe(t('files.tocExpand'))
  expect(button?.textContent).toBe(t('files.toc'))
  expect(both.querySelector('.gp-files__toc')).toBeNull()
})

it('expands the corner button into the outline card', () => {
  const { container } = render(pane())
  click(container.querySelector('.gp-files__toc-open'))
  const list = container.querySelector('.gp-files__toc-list')
  expect(list?.getAttribute('aria-label')).toBe(t('files.toc'))
  expect(container.querySelector('.gp-files__toc-title')?.textContent).toBe(t('files.toc'))
  expect(container.querySelector('.gp-files__toc-open')).toBeNull()
  const items = rows(container)
  expect(items.map(item => item.textContent)).toEqual(['One', 'Two', 'Three', 'Four', 'Five'])
  expect(items.map(item => item.getAttribute('title'))).toEqual(['One', 'Two', 'Three', 'Four', 'Five'])
  // Depth indents to h4 and stops there, so a narrow panel is not walked off.
  expect(items.map(item => item.style.paddingLeft)).toEqual(['8px', '18px', '28px', '38px', '38px'])
  // The pane watches its own content, not the box that scrolls it.
  expect(ObserverSpy.all[0]?.targets[0]?.className).toBe('gp-files__markdown-body')
})

it('marks the section the reader is in and follows the scroll', async () => {
  const { container } = render(pane())
  const box = documentBox(container)
  click(container.querySelector('.gp-files__toc-open'))
  expect(currentRow(container)?.textContent).toBe('One')
  await scrollTo_(box, 300)
  expect(currentRow(container)?.textContent).toBe('Four')
  // Parked at the end, the last section is the current one.
  await scrollTo_(box, 800)
  expect(currentRow(container)?.textContent).toBe('Five')
  // Scrolled back into the preamble before the first heading.
  await scrollTo_(box, 20)
  expect(currentRow(container)?.textContent).toBe('One')
})

it('marks no section while the reader is in a preamble above the first heading', async () => {
  const body = [h('h2', { key: 'a', 'data-top': 300 }, 'Later'), h('h2', { key: 'b', 'data-top': 600 }, 'Last')]
  const { container } = render(pane({ body }))
  const box = documentBox(container)
  click(container.querySelector('.gp-files__toc-open'))
  await scrollTo_(box, 100)
  expect(currentRow(container)).toBeNull()
})

it('claims the first section for a document that cannot scroll at all', async () => {
  const { container } = render(pane({ body: [h('h2', { key: 'a', 'data-top': 40 }, 'One'), h('h2', { key: 'b', 'data-top': 90 }, 'Two')] }))
  const box = container.querySelector<HTMLElement>('.gp-files__markdown')
  box?.setAttribute('data-sh', '100')
  box?.setAttribute('data-ch', '200')
  click(container.querySelector('.gp-files__toc-open'))
  expect(currentRow(container)?.textContent).toBe('One')
})

it('jumps to the section a row names', async () => {
  const { container } = render(pane())
  documentBox(container)
  click(container.querySelector('.gp-files__toc-open'))
  click(rows(container)[3])
  expect(scrollTo).toHaveBeenCalledWith({ top: 292, behavior: 'smooth' })
  scrollTo.mockClear()
  click(rows(container)[0])
  expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'smooth' })
})

it('jumps without animation where the reader asked for less motion', () => {
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })))
  const { container } = render(pane())
  documentBox(container)
  click(container.querySelector('.gp-files__toc-open'))
  click(rows(container)[1])
  expect(scrollTo).toHaveBeenCalledWith({ top: 92, behavior: 'auto' })
})

it('folds the card back into the button and hands the keyboard to it', () => {
  const { container } = render(pane())
  click(container.querySelector('.gp-files__toc-open'))
  click(container.querySelector('.gp-files__toc-fold'))
  const button = container.querySelector<HTMLElement>('.gp-files__toc-open')
  expect(container.querySelector('.gp-files__toc')).toBeNull()
  expect(document.activeElement).toBe(button)
})

it('hands the keyboard to the fold control when the card opens', () => {
  const { container } = render(pane())
  click(container.querySelector('.gp-files__toc-open'))
  expect(document.activeElement).toBe(container.querySelector('.gp-files__toc-fold'))
})

it('keeps the current row inside the card as the document scrolls', async () => {
  const { container } = render(pane())
  const box = documentBox(container)
  click(container.querySelector('.gp-files__toc-open'))
  const list = container.querySelector<HTMLElement>('.gp-files__toc-list')
  if (list === null) throw new Error('no outline list')
  list.setAttribute('data-ch', '50')
  // The row below the card's window pulls it down to the row's top.
  await scrollTo_(box, 400)
  expect(currentRow(container)?.textContent).toBe('Five')
  expect(list.scrollTop).toBe(ROW_TOP * 4 - 50)
  // A row above the window scrolls the card back up to it.
  await scrollTo_(box, 0)
  expect(currentRow(container)?.textContent).toBe('One')
  expect(list.scrollTop).toBe(0)
})

it('leaves the card scroll alone when the current row is already inside it', async () => {
  const { container } = render(pane())
  const box = documentBox(container)
  click(container.querySelector('.gp-files__toc-open'))
  const list = container.querySelector<HTMLElement>('.gp-files__toc-list')
  if (list === null) throw new Error('no outline list')
  list.setAttribute('data-ch', '200')
  await scrollTo_(box, 100)
  expect(currentRow(container)?.textContent).toBe('Two')
  expect(list.scrollTop).toBe(0)
})

it('keeps the row the reader put focus on when the content is re-measured', () => {
  const view = render(pane())
  click(view.container.querySelector('.gp-files__toc-open'))
  const target = rows(view.container)[1]
  if (target === undefined) throw new Error('no second row')
  target.focus()
  // A resize that moved nothing must not rebuild the list under the keyboard.
  act(() => { ObserverSpy.all[0]?.deliver() })
  expect(document.activeElement).toBe(target)
  view.rerender(pane({ source: 'doc-edited' }))
  expect(document.activeElement).toBe(target)
  expect(rows(view.container).map(row => row.textContent)).toEqual(['One', 'Two', 'Three', 'Four', 'Five'])
})

it('picks up a document whose sections moved', async () => {
  const moved = [
    h('h1', { key: 'a', 'data-top': 0 }, 'One'),
    h('h2', { key: 'b', 'data-top': 700 }, 'Two'),
  ]
  const view = render(pane())
  const box = documentBox(view.container)
  click(view.container.querySelector('.gp-files__toc-open'))
  view.rerender(pane({ body: moved, source: 'doc2' }))
  expect(rows(view.container).map(row => row.textContent)).toEqual(['One', 'Two'])
  await scrollTo_(box, 700)
  expect(currentRow(view.container)?.textContent).toBe('Two')
})

it('starts each open over: collapsed, with no section carried across', async () => {
  const view = render(pane())
  const box = documentBox(view.container)
  click(view.container.querySelector('.gp-files__toc-open'))
  await scrollTo_(box, 300)
  expect(currentRow(view.container)?.textContent).toBe('Four')
  view.rerender(pane({ openToken: 2 }))
  expect(view.container.querySelector('.gp-files__toc')).toBeNull()
  click(view.container.querySelector('.gp-files__toc-open'))
  expect(currentRow(view.container)).toBeNull()
  await scrollTo_(box, 300)
  expect(currentRow(view.container)?.textContent).toBe('Four')
})

it('takes the outline off the page and hands the keyboard back to the document', () => {
  const onDismiss = vi.fn()
  const view = render(pane({ onDismiss }))
  click(view.container.querySelector('.gp-files__toc-open'))
  click(view.container.querySelector('.gp-files__toc-close'))
  expect(onDismiss).toHaveBeenCalledTimes(1)
  view.rerender(pane({ onDismiss, hidden: true }))
  expect(view.container.querySelector('.gp-files__toc-open')).toBeNull()
  expect(view.container.querySelector('.gp-files__toc')).toBeNull()
  expect(document.activeElement).toBe(view.container.querySelector('.gp-files__markdown'))
})

it('keeps a dismissed outline off the page for the rest of that open', () => {
  const view = render(pane({ hidden: true }))
  expect(view.container.querySelector('.gp-files__toc-open')).toBeNull()
  view.rerender(pane({ hidden: true, source: 'doc-edited' }))
  expect(view.container.querySelector('.gp-files__toc-open')).toBeNull()
})

it('survives the double-invoked mount of a development shell', async () => {
  const view = render(<StrictMode>{pane()}</StrictMode>)
  const box = documentBox(view.container)
  click(view.container.querySelector('.gp-files__toc-open'))
  click(rows(view.container)[2])
  expect(scrollTo).toHaveBeenCalledWith({ top: 192, behavior: 'smooth' })
  await scrollTo_(box, 400)
  expect(currentRow(view.container)?.textContent).toBe('Five')
})

it('makes no row for a heading the document reports no text for', () => {
  const body = [
    h('h1', { key: 'a', 'data-top': 0 }, 'One'),
    h('h2', { key: 'b', 'data-top': 50 }, 'Two'),
    h('h2', { key: 'c', 'data-top': 90 }, 'Three'),
  ]
  const view = render(pane({ body }))
  click(view.container.querySelector('.gp-files__toc-open'))
  expect(rows(view.container).map(row => row.textContent)).toEqual(['One', 'Two', 'Three'])
  const heading = view.container.querySelector('.gp-files__markdown-body h2')
  if (heading === null) throw new Error('no second heading')
  Object.defineProperty(heading, 'textContent', { configurable: true, get: () => null, set: () => {} })
  view.rerender(pane({ body, source: 'doc-edited' }))
  expect(rows(view.container).map(row => row.textContent)).toEqual(['One', 'Three'])
})

it('measures nothing from a resize reported after the pane went away', () => {
  const view = render(pane())
  click(view.container.querySelector('.gp-files__toc-open'))
  const observer = ObserverSpy.all[0]
  view.unmount()
  expect(() => { act(() => { observer?.deliver() }) }).not.toThrow()
  expect(view.container.innerHTML).toBe('')
})

it('reads the outline once where the shell cannot report a resize', () => {
  vi.stubGlobal('ResizeObserver', undefined)
  const { container } = render(pane())
  // The document was measured on mount even with nothing to observe it with.
  expect(container.querySelector('.gp-files__toc-open')).not.toBeNull()
})

it('measures one scroll position per frame', async () => {
  const { container } = render(pane())
  const box = documentBox(container)
  click(container.querySelector('.gp-files__toc-open'))
  box.scrollTop = 300
  // Two events inside one frame still produce a single measurement.
  fireEvent.scroll(box)
  fireEvent.scroll(box)
  await nextFrame()
  expect(currentRow(container)?.textContent).toBe('Four')
})

it('drops a queued measurement when the pane goes away first', async () => {
  const view = render(pane())
  const box = documentBox(view.container)
  click(view.container.querySelector('.gp-files__toc-open'))
  box.scrollTop = 300
  fireEvent.scroll(box)
  view.unmount()
  await nextFrame()
  expect(view.container.innerHTML).toBe('')
})

it('re-reads an outline whose sections moved without changing in number', async () => {
  const shifted = [
    h('h1', { key: 'a', 'data-top': 0 }, 'One'),
    h('h2', { key: 'b', 'data-top': 100 }, 'Second'),
    h('h3', { key: 'c', 'data-top': 200 }, 'Three'),
    h('h4', { key: 'd', 'data-top': 300 }, 'Four'),
    h('h5', { key: 'e', 'data-top': 400 }, 'Five'),
  ]
  const view = render(pane())
  const box = documentBox(view.container)
  click(view.container.querySelector('.gp-files__toc-open'))
  view.rerender(pane({ body: shifted, source: 'doc-edited' }))
  expect(rows(view.container).map(row => row.textContent)).toEqual(['One', 'Second', 'Three', 'Four', 'Five'])
  await scrollTo_(box, 100)
  expect(currentRow(view.container)?.textContent).toBe('Second')
})
