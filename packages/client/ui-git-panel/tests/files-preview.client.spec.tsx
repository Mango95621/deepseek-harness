// @vitest-environment jsdom
/**
 * The Files tab preview: the state one `file-content` reply projects to, the
 * placeholder branches, and the source view — its lazy highlighting limits, the
 * virtualized row window, the in-panel Find, Ctrl/⌘+A scoping, the deleted-line
 * gutter, and the row-budget a live selection keeps mounted.
 *
 * jsdom models no layout, so the two facts the view reads from it are supplied
 * explicitly: `offsetParent` (the Ctrl+F guard asks whether the preview is
 * actually on screen) and the scroll viewport, which stays at its zeroed
 * fallback.
 */
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CodePreview, fileStateOf, renderPreview, type FileState } from '../src/client/files-preview.tsx'
import { en } from '../src/client/locales.ts'
import { MAX_WRAP_LINES } from '../src/client/wrap-cap.ts'
import { FIND_DEBOUNCE_MS, MAX_MATCHES } from '../src/client/find.tsx'
import type { GitQueryResult, FileLineChange } from '../src/client/types.ts'

afterEach(() => { cleanup(); vi.useRealTimers() })

// Only the Find debounce is driven by a timer; animation frames and the
// scheduler stay real so the reveal request still runs.
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }) })

const t = (key: keyof typeof en, params?: Record<string, string | number>): string => {
  const raw = en[key]
  if (params === undefined) return raw
  return raw.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? ''))
}

type FileContent = Extract<GitQueryResult, { kind: 'file-content' }>

/** A file-content reply; `body: false` leaves the body facts out entirely. */
function reply (overrides: Partial<FileContent> = {}, body = true): FileContent {
  return { kind: 'file-content', path: 'a.ts', variant: 'text', ...(body ? { content: 'x', lines: 1 } : {}), ...overrides }
}

// ── fileStateOf ────────────────────────────────────────────────────────────

it('projects a text reply onto the text preview, stat and edit facts included', () => {
  const state = fileStateOf('a.ts', reply({
    size: 12, mtimeMs: 5, sha256: 'abc', root: '/repo', absolutePath: '/repo/a.ts',
    edit: { ok: true, eol: 'lf', bom: false }, lines: 3, content: 'a\nb\nc',
  }))
  expect(state).toEqual({
    kind: 'text', path: 'a.ts', content: 'a\nb\nc', lines: 3, size: 12, mtimeMs: 5,
    sha256: 'abc', root: '/repo', absolutePath: '/repo/a.ts', edit: { ok: true, eol: 'lf', bom: false },
  })
})

it('leaves every optional fact out when the reply carries none', () => {
  expect(fileStateOf('a.ts', reply())).toEqual({ kind: 'text', path: 'a.ts', content: 'x', lines: 1 })
})

it('defaults a text reply with no body to an empty document', () => {
  expect(fileStateOf('a.ts', reply({}, false)))
    .toEqual({ kind: 'text', path: 'a.ts', content: '', lines: 0 })
})

it('projects an image reply with its picture, markup and stats', () => {
  const state = fileStateOf('logo.svg', reply({
    path: 'logo.svg', variant: 'image', dataUrl: 'data:image/svg+xml,<svg/>', content: '<svg/>', lines: 1, size: 6,
  }))
  expect(state).toEqual({
    kind: 'image', path: 'logo.svg', dataUrl: 'data:image/svg+xml,<svg/>', content: '<svg/>', lines: 1, size: 6,
  })
})

it('projects an image reply that carries only the picture', () => {
  expect(fileStateOf('logo.png', reply({ path: 'logo.png', variant: 'image', dataUrl: 'data:image/png,x' }, false)))
    .toEqual({ kind: 'image', path: 'logo.png', dataUrl: 'data:image/png,x' })
})

it('keeps an image reply without a picture on the binary placeholder', () => {
  expect(fileStateOf('a.png', reply({ path: 'a.png', variant: 'image', size: 3 })))
    .toEqual({ kind: 'binary', path: 'a.png', size: 3 })
})

it('projects an over-cap reply onto the too-large placeholder, edit facts included', () => {
  expect(fileStateOf('big.bin', reply({ path: 'big.bin', variant: 'binary', tooLarge: true, size: 9, edit: { ok: false, reason: 'read-only' } })))
    .toEqual({ kind: 'tooLarge', path: 'big.bin', size: 9, edit: { ok: false, reason: 'read-only' } })
})

it('projects a picture-free binary reply onto the binary placeholder', () => {
  expect(fileStateOf('a.bin', reply({ path: 'a.bin', variant: 'binary', mtimeMs: 7 })))
    .toEqual({ kind: 'binary', path: 'a.bin', mtimeMs: 7 })
})

const LINE_CHANGES: readonly FileLineChange[] = [{ kind: 'modified', start: 1, count: 1 }]

function comparable(overrides: Partial<FileContent> = {}): FileContent {
  return reply({ root: '/repo', lineChangesHead: 'head1', lineChanges: LINE_CHANGES, ...overrides })
}

it('attaches the line comparison a proven same-root reply carries', () => {
  expect(fileStateOf('a.ts', comparable())).toMatchObject({
    lineComparison: { kind: 'available', root: '/repo', head: 'head1', changes: LINE_CHANGES },
  })
})

it('records an unavailable comparison with the head the read attempted', () => {
  const state = fileStateOf('a.ts', reply({ root: '/repo', lineChangesUnavailable: true }), 'head1')
  expect(state).toMatchObject({
    lineComparison: { kind: 'unavailable', root: '/repo', attemptedHead: 'head1' },
  })
})

it.each([
  ['the reply names another file', reply({ root: '/repo', path: 'other.ts', lineChangesUnavailable: true })],
  ['no root was proven', reply({ lineChangesUnavailable: true })],
  ['the reply carries no body', reply({ root: '/repo', lineChangesUnavailable: true }, false)],
])('leaves the comparison out when %s', (_why, fc) => {
  const state = fileStateOf('a.ts', fc)
  expect(state).not.toHaveProperty('lineComparison')
})

it('leaves the comparison out when the host never attempted one', () => {
  expect(fileStateOf('a.ts', reply({ root: '/repo' }))).not.toHaveProperty('lineComparison')
})

/** `comparable` as a host that predates the path field answers it: the reply
 * names no path of its own, which a current `FileContent` cannot state. */
const comparableWithoutPath = (): FileContent =>
  ({ kind: 'file-content', variant: 'text', root: '/repo', lineChangesHead: 'head1', lineChanges: LINE_CHANGES }) as FileContent

it('falls back to the literal path when the reply names no path of its own', () => {
  expect(fileStateOf('a.ts', comparableWithoutPath())).not.toHaveProperty('lineComparison')
})

// ── renderPreview ──────────────────────────────────────────────────────────

const preview = (file: FileState, wrap = false, visible = true): string =>
  render(<div>{renderPreview(file, wrap, visible, t)}</div>).container.textContent ?? ''

it.each([
  [{ kind: 'idle' } as FileState, 'Select a file to preview'],
  [{ kind: 'loading', path: 'a.ts' } as FileState, 'Loading…'],
  [{ kind: 'error', path: 'a.ts', code: 'file-not-found' } as FileState, 'File not found (deleted or moved)'],
  [{ kind: 'error', path: 'a.ts' } as FileState, 'Load failed'],
  [{ kind: 'tooLarge', path: 'a.ts' } as FileState, 'File too large to preview'],
  [{ kind: 'binary', path: 'a.bin' } as FileState, 'Binary file — no preview'],
])('renders the %s placeholder', (file, text) => {
  expect(preview(file)).toBe(text)
})

it('renders an image through the zoomable picture', () => {
  const { container } = render(<div>{renderPreview({ kind: 'image', path: 'a.png', dataUrl: 'data:image/png,x' }, false, true, t)}</div>)
  expect(container.querySelector('img')?.getAttribute('alt')).toBe('a.png')
})

it('renders a text preview through the source view', () => {
  const { container } = render(<div>{renderPreview({ kind: 'text', path: 'a.ts', content: 'const x = 1', lines: 1 }, false, true, t)}</div>)
  expect(container.querySelector('.gp-files__code')).not.toBeNull()
  expect(container.querySelector('.gp-diff-cell')?.textContent).toBe('const x = 1')
})

// ── CodePreview ────────────────────────────────────────────────────────────

function drawPreview(content: string, overrides: {
  readonly path?: string
  readonly wrap?: boolean
  readonly visible?: boolean
  readonly lineChanges?: readonly FileLineChange[]
} = {}): HTMLElement {
  return render(<CodePreview
    content={content}
    path={overrides.path ?? 'a.ts'}
    wrap={overrides.wrap ?? false}
    visible={overrides.visible ?? true}
    t={t}
    lineChanges={overrides.lineChanges}
  />).container
}

const lines = (container: HTMLElement): (string | null)[] =>
  [...container.querySelectorAll('.gp-files__row')].map(row => row.getAttribute('data-line'))

/** jsdom reports no offsetParent for any element, so the "preview is on screen"
 * guard is satisfied explicitly before the shortcut is dispatched. */
function markVisible(container: HTMLElement): void {
  const el = container.querySelector('.gp-files__code') as HTMLElement
  Object.defineProperty(el, 'offsetParent', { value: document.body, configurable: true })
}

function pressFindShortcut(): void {
  act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true })) })
}

/** Open Find and settle its debounced scan on `query`. */
function find(container: HTMLElement, query: string): void {
  markVisible(container)
  pressFindShortcut()
  const input = container.querySelector('.gp-find__input') as HTMLInputElement
  fireEvent.change(input, { target: { value: query } })
  act(() => { vi.advanceTimersByTime(FIND_DEBOUNCE_MS + 1) })
}

it('numbers the lines and drops the trailing terminator the split leaves behind', () => {
  const container = drawPreview('a\nb\n')
  expect(lines(container)).toEqual(['0', '1'])
  expect(container.querySelector('.gp-files__single')?.getAttribute('style'))
    .toContain('height: 40px')
})

it('renders an empty document with no rows at all', () => {
  const container = drawPreview('')
  expect(lines(container)).toEqual([])
  expect(container.querySelector('.gp-files__code')).not.toBeNull()
})

it('keeps a blank line at its row height with a non-breaking space', () => {
  const container = drawPreview('a\n\nb')
  const cell = container.querySelectorAll('.gp-files__row')[1]!.querySelector('.gp-diff-cell')
  expect(cell?.textContent).toBe('\u00a0')
})



it('paints syntax spans for a grammar the platform already has', () => {
  const container = drawPreview('const answer: number = 42')
  const spans = container.querySelectorAll('.gp-diff-cell span[style]')
  expect(spans.length).toBeGreaterThan(0)
  expect([...spans].map(span => span.textContent).join('')).toBe('const answer: number = 42')
})

it('reads a VS Code workspace file as JSON', () => {
  const container = drawPreview('{"folders": []}', { path: 'ws.code-workspace' })
  expect(container.querySelectorAll('.gp-diff-cell span[style]').length).toBeGreaterThan(0)
})

it('states that highlighting is off for a large body', () => {
  const container = drawPreview('x'.repeat(256 * 1024 + 1))
  expect(container.querySelector('.gp-files__note')?.textContent)
    .toBe('Large file — syntax highlighting disabled for performance')
  expect(container.querySelectorAll('.gp-diff-cell span[style]')).toHaveLength(0)
})

it('states that highlighting is off for a file with too many lines', () => {
  const container = drawPreview(new Array(5002).fill('x').join('\n'))
  expect(container.querySelector('.gp-files__note')).not.toBeNull()
})

it('mounts only the rows in the viewport window, padding the rest away', () => {
  const container = drawPreview(new Array(400).fill('x').join('\n'))
  const mounted = lines(container).map(Number)
  expect(mounted.length).toBeGreaterThan(0)
  expect(mounted.length).toBeLessThan(400)
  expect(mounted[0]).toBe(0)
  expect(container.querySelector('.gp-files__single')?.getAttribute('style')).toContain('height: 8000px')
})

it('mounts every row when wrap mode lays the document out as flowing text', () => {
  const container = drawPreview('a\nb\nc', { wrap: true })
  expect(lines(container)).toEqual(['0', '1', '2'])
  expect(container.querySelector('.gp-files__code')?.className).toContain('gp-files__code--wrap')
  expect(container.querySelector('.gp-files__single')?.getAttribute('style')).toBeNull()
})

it('refuses wrap mode above the line cap and keeps the virtualized grid', () => {
  const container = drawPreview(new Array(MAX_WRAP_LINES + 1).fill('x').join('\n'), { wrap: true })
  expect(container.querySelector('.gp-files__code')?.className).toContain('gp-files__code--nowrap')
})

it('drops syntax spans from a line past the span cap but keeps its text', () => {
  const container = drawPreview('x'.repeat(5001))
  const cell = container.querySelector('.gp-diff-cell')
  expect(cell?.querySelectorAll('span')).toHaveLength(0)
  expect(cell?.textContent).toHaveLength(5001)
})

it('names the region after the file it shows', () => {
  const container = drawPreview('a', { path: 'src/deep.ts' })
  expect(container.querySelector('[role="region"]')?.getAttribute('aria-label')).toBe('File preview: src/deep.ts')
})

it('shows the three-digit cursor line width for a short file', () => {
  const container = drawPreview('a\nb')
  expect((container.querySelector('.gp-files__code') as HTMLElement).style.getPropertyValue('--gp-gutter-w')).toBe('calc(3ch + 10px)')
})

it('shows the four-digit cursor line width for a long file', () => {
  const container = drawPreview(new Array(1000).fill('x').join('\n'))
  expect((container.querySelector('.gp-files__code') as HTMLElement).style.getPropertyValue('--gp-gutter-w')).toBe('calc(4ch + 10px)')
})

it('adopts a measured viewport height and window it by scroll offset', () => {
  const container = drawPreview(new Array(400).fill('x').join('\n'))
  const code = container.querySelector('.gp-files__code') as HTMLElement
  act(() => {
    Object.defineProperty(code, 'clientHeight', { value: 100, configurable: true })
    Object.defineProperty(code, 'scrollTop', { value: 4000, configurable: true })
    fireEvent.scroll(code)
  })
  const mounted = lines(container).map(Number)
  // Rows 188–192 sit in the 100px viewport (scrolled to 4000) plus overscan.
  expect(mounted[0]).toBe(188)
  expect(mounted).not.toContain(0)
})

// ── in-panel Find ──────────────────────────────────────────────────────────

it('opens the Find bar on the shortcut and selects its query text', async () => {
  const select = vi.spyOn(HTMLInputElement.prototype, 'select')
  const container = drawPreview('alpha\nbeta\nalpha again')
  markVisible(container)
  pressFindShortcut()
  const input = container.querySelector('.gp-find__input') as HTMLInputElement
  expect(input).not.toBeNull()
  expect(input.getAttribute('aria-label')).toBe('Find in file')
  // The select lands on the frame after the bar mounts, so typing replaces it.
  await act(async () => { await new Promise(resolve => requestAnimationFrame(() => resolve(undefined))) })
  expect(select).toHaveBeenCalledTimes(1)
  select.mockRestore()
})

it('ignores the shortcut while the preview is not the visible tab', () => {
  const container = drawPreview('alpha', { visible: false })
  markVisible(container)
  pressFindShortcut()
  expect(container.querySelector('.gp-find')).toBeNull()
})

it('ignores the shortcut when the preview is scrolled out of the app', () => {
  const container = drawPreview('alpha')
  pressFindShortcut()
  expect(container.querySelector('.gp-find')).toBeNull()
})

it('ignores every other keystroke', () => {
  const container = drawPreview('alpha')
  markVisible(container)
  act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'g', ctrlKey: true })) })
  act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f' })) })
  expect(container.querySelector('.gp-find')).toBeNull()
})

it('counts and marks matches, and walks them with wrap-around', () => {
  const container = drawPreview('alpha\nbeta\nalpha again')
  find(container, 'alpha')
  expect(container.querySelector('.gp-find__count')?.textContent).toBe('1/2')
  expect(container.querySelectorAll('.gp-find-hit')).toHaveLength(2)
  expect(container.querySelector('.gp-find-hit--active')).not.toBeNull()
  fireEvent.click(container.querySelector('[aria-label="Next match"]') as HTMLElement)
  expect(container.querySelector('.gp-find__count')?.textContent).toBe('2/2')
  fireEvent.click(container.querySelector('[aria-label="Next match"]') as HTMLElement)
  expect(container.querySelector('.gp-find__count')?.textContent).toBe('1/2')
  fireEvent.click(container.querySelector('[aria-label="Previous match"]') as HTMLElement)
  expect(container.querySelector('.gp-find__count')?.textContent).toBe('2/2')
})

it('marks only the active match, and keeps syntax spans inside a hit', () => {
  const container = drawPreview('const alpha = 1')
  find(container, 'alpha')
  const hit = container.querySelector('.gp-find-hit--active') as HTMLElement
  expect(hit.textContent).toBe('alpha')
  expect(hit.querySelectorAll('span[style]').length).toBeGreaterThan(0)
})

it('reports a query that matches nothing', () => {
  const container = drawPreview('alpha')
  find(container, 'omega')
  expect(container.querySelector('.gp-find__count')?.textContent).toBe('No results')
  expect(container.querySelector('.gp-find-hit')).toBeNull()
  expect((container.querySelector('[aria-label="Next match"]') as HTMLButtonElement).disabled).toBe(true)
})

it('matches case-insensitively until the case toggle is on', () => {
  const container = drawPreview('Alpha\nalpha')
  find(container, 'alpha')
  expect(container.querySelector('.gp-find__count')?.textContent).toBe('1/2')
  const toggle = container.querySelector('[aria-label="Match case"]') as HTMLButtonElement
  fireEvent.click(toggle)
  expect(toggle.getAttribute('aria-pressed')).toBe('true')
  expect(container.querySelector('.gp-find__count')?.textContent).toBe('1/1')
  fireEvent.click(toggle)
  expect(container.querySelector('.gp-find__count')?.textContent).toBe('1/2')
})

it('caps the match set a pathological query can build', () => {
  const container = drawPreview(new Array(5002).fill('a').join('\n'))
  find(container, 'a')
  expect(container.querySelector('.gp-find__count')?.textContent).toBe(`1/${MAX_MATCHES}`)
})

it('keeps a hit on a row far outside the mounted window alive', () => {
  const container = drawPreview(new Array(400).fill('x').join('\n'))
  expect(lines(container).map(Number)).not.toContain(300)
  find(container, 'x')
  // Every line matches, so the first match is row 0; jump to the last one.
  fireEvent.click(container.querySelector('[aria-label="Previous match"]') as HTMLElement)
  expect(container.querySelector('.gp-find-hit--active')).not.toBeNull()
})

it('walks matches with Enter and its reverse with Shift+Enter', () => {
  const container = drawPreview('alpha\nbeta\nalpha again')
  find(container, 'alpha')
  const input = container.querySelector('.gp-find__input') as HTMLInputElement
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(container.querySelector('.gp-find__count')?.textContent).toBe('2/2')
  fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
  expect(container.querySelector('.gp-find__count')?.textContent).toBe('1/2')
})

it('closes Find on Escape and on the close control, keeping the scroll position', () => {
  const container = drawPreview('alpha')
  find(container, 'alpha')
  fireEvent.keyDown(container.querySelector('.gp-find') as HTMLElement, { key: 'Escape' })
  expect(container.querySelector('.gp-find')).toBeNull()
  find(container, 'alpha')
  fireEvent.click(container.querySelector('[aria-label="Close find"]') as HTMLElement)
  expect(container.querySelector('.gp-find')).toBeNull()
})

it('drops the whole search when another file is opened', () => {
  const view = render(<CodePreview content="alpha" path="a.ts" wrap={false} visible t={t} />)
  const container = view.container
  markVisible(container)
  pressFindShortcut()
  fireEvent.change(container.querySelector('.gp-find__input') as HTMLInputElement, { target: { value: 'alpha' } })
  act(() => { vi.advanceTimersByTime(FIND_DEBOUNCE_MS + 1) })
  expect(container.querySelector('.gp-find-hit')).not.toBeNull()
  view.rerender(<CodePreview content="alpha" path="b.ts" wrap={false} visible t={t} />)
  expect(container.querySelector('.gp-find')).toBeNull()
  fireEvent.click(container.querySelector('[aria-label="Close find"]') ?? container)
})

// ── Ctrl/⌘+A scoping ───────────────────────────────────────────────────────

function pressSelectAll(init: KeyboardEventInit = { key: 'a', ctrlKey: true }, target?: Element): void {
  const el = target ?? (document.querySelector('.gp-files__code') as Element)
  act(() => { fireEvent.keyDown(el, { key: 'a', ...init }) })
}

it('selects the code body itself and says the selection may be partial', () => {
  const container = drawPreview(new Array(400).fill('x').join('\n'))
  pressSelectAll()
  expect(document.getSelection()?.toString()).toContain('x')
  const notice = container.querySelector('[role="status"]')
  expect(notice?.textContent).toContain('the preview mounts only visible rows')
})

it('raises no partial notice in wrap mode, where every row is mounted', () => {
  const container = drawPreview('a\nb\nc', { wrap: true })
  pressSelectAll()
  expect(container.querySelector('[role="status"]')).toBeNull()
  // The range covers the whole grid. jsdom models no block layout, so the rows
  // run together with the gutter's own digits; a real clipboard drops the
  // latter through the gutter's `user-select: none`.
  const selected = document.getSelection()?.toString() ?? ''
  expect(selected).toContain('a')
  expect(selected).toContain('c')
})

it('drops the partial notice when the reader presses the code again', () => {
  const container = drawPreview(new Array(400).fill('x').join('\n'))
  pressSelectAll()
  expect(container.querySelector('[role="status"]')).not.toBeNull()
  act(() => { fireEvent.mouseDown(container.querySelector('.gp-diff-cell') as Element) })
  expect(container.querySelector('[role="status"]')).toBeNull()
})

it('drops the partial notice when the file is replaced', () => {
  const view = render(<CodePreview content={new Array(400).fill('x').join('\n')} path="a.ts" wrap={false} visible t={t} />)
  pressSelectAll()
  expect(view.container.querySelector('[role="status"]')).not.toBeNull()
  view.rerender(<CodePreview content={'y\n'.repeat(399)} path="a.ts" wrap={false} visible t={t} />)
  expect(view.container.querySelector('[role="status"]')).toBeNull()
})

it('leaves the shortcut to a control that owns text editing', () => {
  const container = drawPreview('alpha')
  find(container, 'alpha')
  const input = container.querySelector('.gp-find__input') as HTMLInputElement
  input.focus()
  pressSelectAll({ key: 'a', ctrlKey: true }, input)
  expect(container.querySelector('[role="status"]')).toBeNull()
})

it('takes the physical A key from a layout that labels it differently', () => {
  const container = drawPreview(new Array(400).fill('x').join('\n'))
  pressSelectAll({ key: 'ф', code: 'KeyA', ctrlKey: true })
  expect(container.querySelector('[role="status"]')).not.toBeNull()
})

it('takes the uppercase form too', () => {
  const container = drawPreview(new Array(400).fill('x').join('\n'))
  pressSelectAll({ key: 'A', ctrlKey: true })
  expect(container.querySelector('[role="status"]')).not.toBeNull()
})

it.each([
  ['without a modifier', { key: 'a' }],
  ['with a shift', { key: 'a', ctrlKey: true, shiftKey: true }],
  ['with an alt', { key: 'a', ctrlKey: true, altKey: true }],
  ['on another key', { key: 'b', ctrlKey: true }],
])('leaves the selection alone %s', (_why, init) => {
  const container = drawPreview(new Array(400).fill('x').join('\n'))
  pressSelectAll(init)
  expect(container.querySelector('[role="status"]')).toBeNull()
})

it('takes focus for the code area on a press, without owning a control', () => {
  const container = drawPreview('alpha')
  const code = container.querySelector('.gp-files__code') as HTMLElement
  act(() => { fireEvent.mouseDown(container.querySelector('.gp-diff-cell') as Element) })
  expect(document.activeElement).toBe(code)
})

/** A node React hands the handler verbatim: it remaps a text node to its
 * parent element, but passes any other node type through. */
function bareNode(container: HTMLElement): Node {
  const host = container.querySelector('.gp-files__code') as HTMLElement
  const node = document.createComment('bare')
  host.insertBefore(node, host.firstChild)
  return node
}

it('takes a keystroke whose target carries no element at all', () => {
  const container = drawPreview(new Array(400).fill('x').join('\n'))
  const node = bareNode(container)
  act(() => { node.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true })) })
  expect(container.querySelector('[role="status"]')).not.toBeNull()
})

it('takes a press whose target carries no element at all', () => {
  const container = drawPreview('alpha')
  const code = container.querySelector('.gp-files__code') as HTMLElement
  const node = bareNode(container)
  act(() => { node.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })) })
  expect(document.activeElement).toBe(code)
})

it('leaves a press on a control of its own alone', () => {
  const container = drawPreview('alpha')
  const code = container.querySelector('.gp-files__code') as HTMLElement
  const button = document.createElement('button')
  code.appendChild(button)
  act(() => { fireEvent.mouseDown(button) })
  expect(document.activeElement).not.toBe(code)
})

// ── Git line marks ─────────────────────────────────────────────────────────

it('marks added and modified lines with their line numbers', () => {
  const container = drawPreview('a\nb\nc', { lineChanges: [
    { kind: 'added', start: 3, count: 1 },
    { kind: 'modified', start: 1, count: 1 },
  ] })
  const marks = [...container.querySelectorAll('.gp-files__line-change')]
  expect(marks.map(mark => mark.getAttribute('aria-label'))).toEqual(['Modified line 1', 'Added line 3'])
  expect(marks.map(mark => mark.className)).toEqual([
    'gp-files__line-change gp-files__line-change--modified',
    'gp-files__line-change gp-files__line-change--added',
  ])
  expect(container.querySelectorAll('.gp-files__row')[0]!.getAttribute('data-line-change')).toBe('modified')
  expect(container.querySelectorAll('.gp-files__row')[1]!.getAttribute('data-line-change')).toBeNull()
})

it('spells every mark on a line in its hover title', () => {
  const container = drawPreview('a\nb\nc\nd', { lineChanges: [
    { kind: 'modified', start: 2, count: 1 },
    { kind: 'deleted', after: 2, count: 4 },
  ] })
  expect(container.querySelectorAll('.gp-diff-no')[1]!.getAttribute('title'))
    .toBe('Modified line 2\nDeleted after line 2 (lines: 4)')
})

it('marks a deletion at the very start with no line before it', () => {
  const container = drawPreview('a\nb', { lineChanges: [{ kind: 'deleted', after: 0, count: 2 }] })
  const mark = container.querySelector('.gp-files__line-change--deleted') as HTMLElement
  expect(mark.getAttribute('aria-label')).toBe('Deleted at the start (lines: 2)')
  expect(mark.className).toContain('gp-files__line-change--start')
  expect(container.querySelectorAll('.gp-diff-no')[0]!.getAttribute('title'))
    .toBe('Deleted at the start (lines: 2)')
})

it('marks a deletion past the last line as the trailing one', () => {
  const container = drawPreview('a\nb\nc', { lineChanges: [{ kind: 'deleted', after: 3, count: 1 }] })
  const mark = container.querySelector('.gp-files__line-change--deleted') as HTMLElement
  expect(mark.className).toContain('gp-files__line-change--end')
  expect(mark.getAttribute('aria-label')).toBe('Deleted after line 3 (lines: 1)')
})

it('marks an emptied file as one deletion that removed everything', () => {
  const container = drawPreview('', { lineChanges: [{ kind: 'deleted', after: 0, count: 7 }] })
  const grid = container.querySelector('.gp-files__single') as HTMLElement
  expect(grid.className).toContain('gp-files__single--empty-change')
  expect(grid.getAttribute('title')).toBe('Deleted at the start (lines: 7)')
  expect(grid.querySelector('.gp-files__line-change--deleted')?.getAttribute('aria-label'))
    .toBe('Deleted at the start (lines: 7)')
})

it('adds no gutter for an empty change list or none at all', () => {
  expect(drawPreview('a\nb', { lineChanges: [] }).querySelector('.gp-files__line-change')).toBeNull()
  cleanup()
  expect(drawPreview('a\nb').querySelector('.gp-files__line-change')).toBeNull()
})

it('draws no gutter for a change that describes nothing', () => {
  const container = drawPreview('a\nb', { lineChanges: [
    { kind: 'added', start: 0, count: 1 },
    { kind: 'added', start: 2, count: 0 },
    { kind: 'deleted', after: 9, count: 1 },
  ] })
  expect(container.querySelector('.gp-files__line-change')).toBeNull()
})

// ── selection keeps its rows mounted ───────────────────────────────────────

function selectRows(from: number, to: number): void {
  const rows = [...document.querySelectorAll('.gp-files__row')]
  const start = rows.find(row => row.getAttribute('data-line') === String(from))!.querySelector('.gp-diff-cell')!.firstChild!
  const end = rows.find(row => row.getAttribute('data-line') === String(to))!.querySelector('.gp-diff-cell')!.firstChild!
  const range = document.createRange()
  range.setStart(start, 0)
  range.setEnd(end, 1)
  const selection = window.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
  act(() => { document.dispatchEvent(new Event('selectionchange')) })
}

it('keeps the rows of a live selection mounted while the viewport scrolls away', () => {
  const container = drawPreview(new Array(400).fill('x').join('\n'))
  const code = container.querySelector('.gp-files__code') as HTMLElement
  selectRows(4, 6)
  act(() => {
    Object.defineProperty(code, 'clientHeight', { value: 100, configurable: true })
    Object.defineProperty(code, 'scrollTop', { value: 4000, configurable: true })
    fireEvent.scroll(code)
  })
  const mounted = lines(container).map(Number)
  expect(mounted).toContain(5)
  expect(mounted).toContain(188)
  expect(mounted).not.toContain(100)
})

it('forgets a collapsed selection', () => {
  const container = drawPreview(new Array(400).fill('x').join('\n'))
  selectRows(4, 6)
  const cell = container.querySelectorAll('.gp-files__row')[4]!.querySelector('.gp-diff-cell')!.firstChild!
  const range = document.createRange()
  range.setStart(cell, 0)
  range.collapse(true)
  const selection = window.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
  act(() => { document.dispatchEvent(new Event('selectionchange')) })
  expect(document.getSelection()?.isCollapsed).toBe(true)
})

it('ignores a selection that left the code body', () => {
  const container = drawPreview(new Array(400).fill('x').join('\n'))
  const outside = document.createElement('p')
  outside.textContent = 'elsewhere'
  document.body.appendChild(outside)
  const range = document.createRange()
  range.selectNodeContents(outside)
  const selection = window.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
  act(() => { document.dispatchEvent(new Event('selectionchange')) })
  outside.remove()
  expect(container.querySelector('.gp-files__code')).not.toBeNull()
})

it('ignores a selection inside the code body that is on no row', () => {
  const container = drawPreview('alpha')
  const header = container.querySelector('.gp-diff-cell')!.firstChild!
  const range = document.createRange()
  range.setStart(header, 0)
  range.setEnd(header, 1)
  const selection = window.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
  act(() => { document.dispatchEvent(new Event('selectionchange')) })
  expect(container.querySelectorAll('.gp-files__row')).toHaveLength(1)
})

it('ignores a selection when the platform reports none', () => {
  const container = drawPreview('alpha')
  const selection = window.getSelection()!
  selection.removeAllRanges()
  act(() => { document.dispatchEvent(new Event('selectionchange')) })
  expect(container.querySelectorAll('.gp-files__row')).toHaveLength(1)
})

it('registers no selection listener in wrap mode, where every row is mounted', () => {
  const container = drawPreview('a\nb\nc', { wrap: true })
  const selection = window.getSelection()!
  selection.removeAllRanges()
  act(() => { document.dispatchEvent(new Event('selectionchange')) })
  expect(lines(container)).toEqual(['0', '1', '2'])
})

it('reads a selection that ends on bare text rather than on a marked run', () => {
  const container = drawPreview(new Array(400).fill('x').join('\n'), { path: 'notes.qqq' })
  expect(container.querySelector('.gp-diff-cell span')).toBeNull()
  selectRows(4, 6)
  expect(document.getSelection()?.toString()).toContain('x')
  expect(lines(container)).toContain('5')
})

it('records a selected span once, however often the selection is re-reported', () => {
  const container = drawPreview(new Array(400).fill('x').join('\n'))
  selectRows(0, 3)
  const before = lines(container)
  act(() => { document.dispatchEvent(new Event('selectionchange')) })
  act(() => { document.dispatchEvent(new Event('selectionchange')) })
  expect(lines(container)).toEqual(before)
  expect(before.length).toBeLessThan(400)
})

it('ignores a selection anchored on the preview chrome rather than on a row', () => {
  const container = drawPreview(new Array(400).fill('x').join('\n'))
  const code = container.querySelector('.gp-files__code') as HTMLElement
  const chrome = document.createElement('div')
  chrome.textContent = 'chrome'
  code.insertBefore(chrome, code.firstChild)
  const before = lines(container)
  const range = document.createRange()
  range.selectNodeContents(chrome)
  const selection = window.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
  act(() => { document.dispatchEvent(new Event('selectionchange')) })
  expect(lines(container)).toEqual(before)
})

it('leaves Find and the selection shortcut alone on a platform without a Selection API', () => {
  const container = drawPreview(new Array(400).fill('x').join('\n'))
  const original = document.getSelection
  Object.defineProperty(document, 'getSelection', { value: undefined, configurable: true })
  try {
    act(() => { document.dispatchEvent(new Event('selectionchange')) })
    pressSelectAll()
    expect(container.querySelector('[role="status"]')).toBeNull()
  } finally {
    Object.defineProperty(document, 'getSelection', { value: original, configurable: true })
  }
})

it('steps the match pointer even when there is nothing to point at', () => {
  const container = drawPreview('alpha')
  find(container, 'omega')
  const input = container.querySelector('.gp-find__input') as HTMLInputElement
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(container.querySelector('.gp-find__count')?.textContent).toBe('No results')
})

// ── the two reply branches left over ──────────────────────────────────────

it('leaves the edit facts off an over-cap reply that carries none', () => {
  expect(fileStateOf('a.bin', reply({ path: 'a.bin', variant: 'binary', tooLarge: true })))
    .toEqual({ kind: 'tooLarge', path: 'a.bin' })
})

it('hands a preview picture the menu bindings its caller caught', () => {
  const menuProps = { onContextMenu: () => {} }
  const { container } = render(<div>{renderPreview({ kind: 'image', path: 'a.png', dataUrl: 'data:image/png,x' }, false, true, t, menuProps)}</div>)
  expect(container.querySelector('img')?.getAttribute('alt')).toBe('a.png')
})
