// @vitest-environment jsdom
/**
 * The overview's rows: one history commit row (wide, compact and stacked), the
 * changed-file tree of the detail pane, and the read-only hover preview of a
 * commit message.
 *
 * The preview is the delicate one. It carries no pointer interaction of its own,
 * so the tests pin exactly which gestures it swallows (a press on the row it
 * covers) and which it lets through (the anchor row, the list background), plus
 * the two ways it declines to appear at all: no room beside the row, and an
 * anchor that left the document.
 */
import { createElement as h, useLayoutEffect } from 'react'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, afterAll, expect, it, vi } from 'vitest'
import { CommitRow, renderCommitPreview, renderFileTree } from '../src/client/overview-rows.tsx'
import type { RowProps } from '../src/client/overview-rows.tsx'
import { buildFileTree } from '../src/client/file-tree.ts'
import { en } from '../src/client/locales.ts'
import type { GitKey } from '../src/client/locales.ts'
import type { GraphCommit } from '../src/client/types.ts'
import type { GraphRow } from '../src/client/git-graph.ts'

const offsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')
const scrollHeight = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight')
const clientHeight = Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight')
const realMatches = Element.prototype.matches

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  if (offsetHeight === undefined) Reflect.deleteProperty(HTMLElement.prototype, 'offsetHeight')
  else Object.defineProperty(HTMLElement.prototype, 'offsetHeight', offsetHeight)
  if (scrollHeight === undefined) Reflect.deleteProperty(Element.prototype, 'scrollHeight')
  else Object.defineProperty(Element.prototype, 'scrollHeight', scrollHeight)
  if (clientHeight === undefined) Reflect.deleteProperty(Element.prototype, 'clientHeight')
  else Object.defineProperty(Element.prototype, 'clientHeight', clientHeight)
  Element.prototype.matches = realMatches
})
afterAll(() => { document.body.innerHTML = '' })

function measure(name: 'offsetHeight' | 'scrollHeight' | 'clientHeight', value: number): void {
  const proto = name === 'offsetHeight' ? HTMLElement.prototype : Element.prototype
  Object.defineProperty(proto, name, { configurable: true, get: () => value })
}

const t = (key: GitKey, params?: Record<string, string | number>): string => {
  let s = en[key]
  for (const [name, value] of Object.entries(params ?? {})) s = s.replace(`{${name}}`, String(value))
  return s
}

// Built from local components: the row renders absolute *local* time, so a
// fixed UTC instant would pin the host's timezone instead of the row.
const ISO = new Date(2024, 2, 1, 9, 30, 0).toISOString()
const NOW = Date.parse(ISO) + 3 * 24 * 60 * 60 * 1000

function commit(overrides: Partial<GraphCommit> = {}): GraphCommit {
  return {
    hash: 'a'.repeat(40), shortHash: 'aaaaaaa', subject: 'fix the thing', author: 'Ada',
    dateIso: ISO, parents: [], refs: [], ...overrides,
  }
}

function row(overrides: Partial<GraphRow> = {}): GraphRow {
  return { commit: commit(), lane: 0, color: 0, edges: [], merge: false, ...overrides }
}

function rowProps(overrides: Partial<RowProps> = {}): RowProps {
  return {
    row: row(), selected: false, current: false, gridTpl: '1fr', showHash: true, showAuthor: true,
    laneCount: 1, now: NOW, compact: false, stacked: false, rowH: 30,
    onSelect: vi.fn(), onHoverEnter: vi.fn(), onHoverLeave: vi.fn(), t,
    ...overrides,
  }
}

it('shows the ref decorations, the subject and the column set as chips and cells', () => {
  const props = rowProps({
    row: row({
      commit: commit({
        refs: [
          { kind: 'branch', name: 'main', head: true },
          { kind: 'remote', name: 'origin/main', head: false },
          { kind: 'tag', name: 'v1', head: false },
        ],
      }),
    }),
  })
  const { container } = render(h(CommitRow, props))
  const anchor = container.querySelector('.gp-commit-row')!
  expect(anchor.getAttribute('role')).toBe('button')
  expect(anchor.getAttribute('tabindex')).toBe('0')
  expect(anchor.getAttribute('aria-label')).toBe('fix the thing · aaaaaaa')
  expect(anchor.getAttribute('style')).toContain('grid-template-columns: 1fr')
  expect([...container.querySelectorAll('.gp-ref-chip')].map(c => [c.textContent, c.className])).toEqual([
    ['main', 'gp-ref-chip gp-ref-chip--head'],
    ['origin/main', 'gp-ref-chip gp-ref-chip--remote'],
    ['v1', 'gp-ref-chip gp-ref-chip--tag'],
  ])
  expect(container.querySelector('.gp-commit-subject')?.textContent).toBe('mainorigin/mainv1fix the thing')
  expect(container.querySelector('.gp-commit-hash')?.textContent).toBe('aaaaaaa')
  expect(container.querySelector('.gp-commit-author')?.textContent).toBe('Ada')
  const date = container.querySelector('.gp-commit-date')!
  expect(date.textContent).toBe(en['time.daysAgo'].replace('{n}', '3'))
  expect(date.getAttribute('title')).toBe('2024-03-01 09:30')
  // The card is portalled; the row keeps the wrapper that holds its grid height.
  expect(container.querySelector('.gp-commit-preview .gp-commit-row')).not.toBeNull()
})

it('drops the hash and author tracks when the list is too narrow for them', () => {
  const { container } = render(h(CommitRow, rowProps({ showHash: false, showAuthor: false })))
  expect(container.querySelector('.gp-commit-hash')).toBeNull()
  expect(container.querySelector('.gp-commit-author')).toBeNull()
  expect(container.querySelector('.gp-commit-subject')).not.toBeNull()
})

it('selects the commit on click and drops the preview with it', () => {
  const props = rowProps()
  const { container } = render(h(CommitRow, props))
  fireEvent.click(container.querySelector('.gp-commit-row')!)
  expect(props.onHoverLeave).toHaveBeenCalledTimes(1)
  expect(props.onSelect).toHaveBeenCalledWith(props.row.commit)
})

it('marks the selected commit in the wide row too', () => {
  const props = rowProps({ selected: true })
  const { container } = render(h(CommitRow, props))
  expect(container.querySelector('.gp-commit-row')?.className).toBe('gp-commit-row gp-commit-row--active')
})

it('selects from the keyboard only for Enter and Space on the row itself', () => {
  const props = rowProps()
  const { container } = render(h(CommitRow, props))
  const anchor = container.querySelector('.gp-commit-row')!
  fireEvent.keyDown(anchor, { key: 'Tab' })
  expect(props.onSelect).not.toHaveBeenCalled()
  fireEvent.keyDown(anchor, { key: ' ' })
  expect(props.onSelect).toHaveBeenCalledWith(props.row.commit)
  fireEvent.keyDown(anchor, { key: 'Enter' })
  expect(props.onSelect).toHaveBeenCalledTimes(2)
  // A key from inside the row belongs to whatever the child does with it.
  fireEvent.keyDown(container.querySelector('.gp-commit-subject')!, { key: 'Enter' })
  expect(props.onSelect).toHaveBeenCalledTimes(2)
})

it('lets the row menu handle the key first and honours its refusal', () => {
  const menuKey = vi.fn((event: { preventDefault: () => void }) => { event.preventDefault() })
  const menu = vi.fn(() => ({ 'data-gp-menu': 'commit', onKeyDown: menuKey }))
  const props = rowProps({ menu })
  const { container } = render(h(CommitRow, props))
  const anchor = container.querySelector('.gp-commit-row')!
  expect(menu).toHaveBeenCalledWith({ hash: props.row.commit.hash, shortHash: 'aaaaaaa', subject: 'fix the thing' })
  expect(anchor.getAttribute('data-gp-menu')).toBe('commit')
  fireEvent.keyDown(anchor, { key: 'Enter' })
  expect(menuKey).toHaveBeenCalledTimes(1)
  expect(props.onSelect, 'the menu claimed the key').not.toHaveBeenCalled()
})

it('previews for every real pointer but never for a touch tap', () => {
  const props = rowProps()
  const { container } = render(h(CommitRow, props))
  const anchor = container.querySelector('.gp-commit-row')!
  fireEvent.pointerEnter(anchor, { pointerType: 'touch' })
  expect(props.onHoverEnter).not.toHaveBeenCalled()
  fireEvent.pointerEnter(anchor, { pointerType: 'mouse' })
  expect(props.onHoverEnter).toHaveBeenCalledWith(props.row.commit, anchor)
  fireEvent.pointerLeave(anchor, { pointerType: 'touch' })
  expect(props.onHoverLeave).not.toHaveBeenCalled()
  fireEvent.pointerLeave(anchor, { pointerType: 'pen' })
  expect(props.onHoverLeave).toHaveBeenCalledTimes(1)
})

it('previews on a keyboard focus ring and drops it on blur', () => {
  // A plain stub cannot satisfy the predicate overloads of `matches`.
  Object.assign(Element.prototype, { matches: () => true })
  const props = rowProps()
  const { container } = render(h(CommitRow, props))
  const anchor = container.querySelector('.gp-commit-row')!
  fireEvent.focus(anchor)
  expect(props.onHoverEnter).toHaveBeenCalledWith(props.row.commit, anchor)
  fireEvent.blur(anchor)
  expect(props.onHoverLeave).toHaveBeenCalledTimes(1)
})

it('does not preview for a focus the browser reports as pointer-driven', () => {
  // A click focuses the row without asking for a card.
  // A plain stub cannot satisfy the predicate overloads of `matches`.
  Object.assign(Element.prototype, { matches: () => false })
  const props = rowProps()
  const { container } = render(h(CommitRow, props))
  fireEvent.focus(container.querySelector('.gp-commit-row')!)
  expect(props.onHoverEnter).not.toHaveBeenCalled()
})

it('marks the selected row and folds the two-line shape for compact and stacked', () => {
  const props = rowProps({ compact: true, stacked: true, selected: true, rowH: 46 })
  const { container } = render(h(CommitRow, props))
  const anchor = container.querySelector('.gp-commit-row')!
  expect(anchor.className).toBe('gp-commit-row gp-commit-row--compact gp-commit-row--active')
  expect(anchor.getAttribute('style')).toContain('height: 46px')
  // The message lives in the detail pane right below, so there is no hover card here.
  expect(container.querySelector('.gp-commit-preview')).toBeNull()
  expect(container.querySelector('.gp-commit-sub')?.textContent).toBe(`aaaaaaaAda${en['time.daysAgo'].replace('{n}', '3')}`)
  fireEvent.pointerEnter(anchor, { pointerType: 'mouse' })
  expect(props.onHoverEnter).not.toHaveBeenCalled()
  fireEvent.click(anchor)
  expect(props.onSelect).toHaveBeenCalledWith(props.row.commit)
})

it('renders the same two-line row for the stacked sidebar at pointer density', () => {
  const props = rowProps({ stacked: true })
  const { container } = render(h(CommitRow, props))
  expect(container.querySelector('.gp-commit-row--compact')).not.toBeNull()
  expect(container.querySelector('.gp-commit-row--active')).toBeNull()
  expect(container.querySelector('.gp-commit-lines')).not.toBeNull()
})

it('keeps a row menu-less when the host has no menus', () => {
  const { container } = render(h(CommitRow, rowProps()))
  expect(container.querySelector('.gp-commit-row')?.className).toBe('gp-commit-row')
})

// ── the changed-file tree ────────────────────────────────────────────────────

function treeCbs(overrides: Partial<Parameters<typeof renderFileTree>[1]> = {}) {
  return {
    activePath: null, openTitle: 'open', onOpen: vi.fn(), collapsed: new Set<string>(),
    onToggleDir: vi.fn(), expandLabel: 'expand', collapseLabel: 'collapse',
    ...overrides,
  }
}

const TREE = buildFileTree([
  { path: 'src/client/a.ts', meta: 'modified' },
  { path: 'src/client/b.ts', meta: 'added' },
  { path: 'README.md', meta: 'deleted' },
  { path: 'odd.bin', meta: '' },
])

it('indents the tree by depth and folds a directory the caller collapsed', () => {
  const cb = treeCbs({ collapsed: new Set(['src/client']) })
  const { container } = render(renderFileTree(TREE, cb))
  const dir = container.querySelector('.gp-tree-row--dir') as HTMLElement
  expect(dir.textContent).toBe('src/client')
  expect(dir.style.paddingLeft).toBe('10px')
  expect(dir.getAttribute('aria-expanded')).toBe('false')
  expect(dir.getAttribute('title')).toBe('expand')
  expect(container.querySelectorAll('.gp-tree-row')).toHaveLength(3)
  fireEvent.click(dir)
  expect(cb.onToggleDir).toHaveBeenCalledWith('src/client')
  fireEvent.keyDown(dir, { key: 'x' })
  expect(cb.onToggleDir).toHaveBeenCalledTimes(1)
  fireEvent.keyDown(dir, { key: ' ' })
  expect(cb.onToggleDir).toHaveBeenCalledTimes(2)
})

it('indents an expanded directory depth-first and titles the fold control', () => {
  const { container } = render(renderFileTree(TREE, treeCbs()))
  const dir = container.querySelector('.gp-tree-row--dir') as HTMLElement
  expect(dir.getAttribute('aria-expanded')).toBe('true')
  expect(dir.getAttribute('title')).toBe('collapse')
  const leaf = container.querySelectorAll('.gp-tree-row')[1] as HTMLElement
  expect(leaf.textContent).toBe('Ma.ts')
  expect(leaf.style.paddingLeft).toBe('24px')
})

it('marks the open file and badges every status, including an unmapped one', () => {
  const cb = treeCbs({ activePath: 'src/client/a.ts' })
  const { container } = render(renderFileTree(TREE, cb))
  const leaves = [...container.querySelectorAll('.gp-tree-row:not(.gp-tree-row--dir)')]
  expect(leaves.map(el => [el.textContent, el.className, el.getAttribute('title')])).toEqual([
    ['Ma.ts', 'gp-tree-row gp-tree-row--active', 'open'],
    ['Ab.ts', 'gp-tree-row', 'open'],
    // An empty status falls back to the modified badge rather than rendering nothing.
    ['Modd.bin', 'gp-tree-row', 'open'],
    ['DREADME.md', 'gp-tree-row', 'open'],
  ])
  expect(leaves.map(el => el.querySelector('.gp-status-badge')?.className)).toEqual([
    'gp-status-badge gp-status--modified',
    'gp-status-badge gp-status--added',
    'gp-status-badge gp-status--modified',
    'gp-status-badge gp-status--deleted',
  ])
  fireEvent.click(leaves[0]!)
  expect(cb.onOpen).toHaveBeenCalledWith('src/client/a.ts')
})

it('badges a leaf that carries no recorded status as modified', () => {
  const { container } = render(renderFileTree(buildFileTree([{ path: 'plain.txt' }]), treeCbs()))
  expect(container.querySelector('.gp-status-badge')?.textContent).toBe('M')
  expect(container.querySelector('.gp-status-badge')?.className).toBe('gp-status-badge gp-status--modified')
})

// ── the read-only commit preview ─────────────────────────────────────────────

function anchorRow(): HTMLDivElement {
  const el = document.createElement('div')
  el.className = 'gp-commit-row'
  document.body.append(el)
  return el
}

async function settle(): Promise<void> {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 32)) })
}

it('draws nothing without a hover or a document', () => {
  expect(renderCommitPreview(null, null, false, t, vi.fn())).toBeNull()
  const hover = { commit: commit(), anchorEl: anchorRow() }
  vi.stubGlobal('document', undefined)
  expect(renderCommitPreview(hover, null, false, t, vi.fn())).toBeNull()
})

it('shows the commit body beside its row once the placement is measured', async () => {
  const anchor = anchorRow()
  render(renderCommitPreview({ commit: commit(), anchorEl: anchor }, 'subject\n\nbody line', false, t, vi.fn())!)
  const card = document.querySelector('.gp-hovercard') as HTMLElement
  expect(card.getAttribute('data-gp-tip-kind')).toBe('detail')
  expect(card.getAttribute('aria-hidden')).toBe('true')
  expect(card.querySelector('.gp-hovercard__subject')?.textContent).toBe('fix the thing')
  const meta = card.querySelector('.gp-hovercard__meta')!
  expect([...meta.children].map(el => el.textContent)).toEqual(['aaaaaaa', 'Ada', '2024-03-01 09:30:00'])
  await settle()
  expect(card.querySelector('.gp-hovercard__body')?.textContent).toBe('subject\n\nbody line')
  expect(card.style.visibility).toBe('visible')
  expect(card.style.left).toBe('24px')
  anchor.remove()
})

it('reports a failed read instead of claiming the commit has no message', async () => {
  const anchor = anchorRow()
  render(renderCommitPreview({ commit: commit(), anchorEl: anchor }, null, true, t, vi.fn())!)
  await settle()
  expect(document.querySelector('.gp-hovercard__status')?.textContent).toBe(en['overview.detailFailed'])
  anchor.remove()
})

it('shows a loader until the body arrives and says so when there is none', async () => {
  const anchor = anchorRow()
  const { rerender } = render(renderCommitPreview({ commit: commit(), anchorEl: anchor }, null, false, t, vi.fn())!)
  expect(document.querySelector('.gp-hovercard__status')?.textContent).toBe(en['common.loading'])
  rerender(renderCommitPreview({ commit: commit(), anchorEl: anchor }, '', false, t, vi.fn())!)
  await settle()
  expect(document.querySelector('.gp-hovercard__status')?.textContent).toBe(en['overview.noMessage'])
  anchor.remove()
})

it('sends the reader to the detail pane when the message continues past the card', async () => {
  const anchor = anchorRow()
  const long = Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n')
  render(renderCommitPreview({ commit: commit(), anchorEl: anchor }, long, false, t, vi.fn())!)
  await settle()
  const body = document.querySelector('.gp-hovercard__body')!
  expect(body.textContent?.split('\n')).toHaveLength(16)
  expect(document.querySelector('.gp-hovercard__more')?.textContent).toBe(en['overview.previewMore'])
  anchor.remove()
})

it('says the same thing when the card is too short for the body it holds', async () => {
  const anchor = anchorRow()
  measure('scrollHeight', 200)
  measure('clientHeight', 100)
  render(renderCommitPreview({ commit: commit(), anchorEl: anchor }, 'one line', false, t, vi.fn())!)
  await settle()
  expect(document.querySelector('.gp-hovercard__more')).not.toBeNull()
  anchor.remove()
})

it('declines to appear when the panel leaves no room beside the row', async () => {
  const onDismiss = vi.fn()
  const panel = document.createElement('div')
  panel.className = 'gp-panel'
  const anchor = anchorRow()
  panel.append(anchor)
  document.body.append(panel)
  measure('offsetHeight', 500)
  render(renderCommitPreview({ commit: commit(), anchorEl: anchor }, 'body', false, t, onDismiss)!)
  await settle()
  expect(onDismiss).toHaveBeenCalled()
  expect(document.querySelector<HTMLElement>('.gp-hovercard')?.style.visibility).toBe('hidden')
  panel.remove()
})

it('drops the card when its anchor row left the document', async () => {
  const onDismiss = vi.fn()
  const anchor = anchorRow()
  const view = render(renderCommitPreview({ commit: commit(), anchorEl: anchor }, 'body', false, t, onDismiss)!)
  expect(view).toBeDefined()
  anchor.remove()
  await settle()
  expect(onDismiss).toHaveBeenCalledTimes(1)
})

it('closes on Escape exactly once, without claiming the key', async () => {
  const onDismiss = vi.fn()
  const anchor = anchorRow()
  render(renderCommitPreview({ commit: commit(), anchorEl: anchor }, 'body', false, t, onDismiss)!)
  await settle()
  fireEvent.keyDown(document, { key: 'a' })
  expect(onDismiss).not.toHaveBeenCalled()
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(onDismiss).toHaveBeenCalledTimes(1)
  anchor.remove()
})

it('ignores a press whose target is not an element', async () => {
  const onDismiss = vi.fn()
  const anchor = anchorRow()
  render(renderCommitPreview({ commit: commit(), anchorEl: anchor }, 'body', false, t, onDismiss)!)
  await settle()
  // Dispatched on the document itself: no `.closest` to ask about a covered row.
  document.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 0, clientY: 0 }))
  document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 0, clientY: 0 }))
  expect(onDismiss).not.toHaveBeenCalled()
  anchor.remove()
})

it('acts on nothing for a gesture or a re-measure that lands as the card is torn down', () => {
  // The browser can deliver a pointer event or a resize in the window between
  // React detaching the card's node and its effects coming down. The card must
  // already be inert there: no dismissal, no exception.
  const anchor = anchorRow()
  const covered = anchorRow()
  const onDismiss = vi.fn()
  const teardown = (): void => {
    window.dispatchEvent(new Event('resize'))
    covered.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 0, clientY: 0 }))
    covered.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 0, clientY: 0 }))
  }
  function Probe(): null {
    useLayoutEffect(() => () => { teardown() }, [])
    return null
  }
  const view = render(h('div', null, [
    renderCommitPreview({ commit: commit(), anchorEl: anchor }, 'body', false, t, onDismiss),
    h(Probe, { key: 'probe' }),
  ]))
  expect(() => { view.unmount() }).not.toThrow()
  expect(onDismiss).not.toHaveBeenCalled()
  anchor.remove()
  covered.remove()
})

it('stays off the ResizeObserver path where the host has none', async () => {
  const anchor = anchorRow()
  vi.stubGlobal('ResizeObserver', undefined)
  render(renderCommitPreview({ commit: commit(), anchorEl: anchor }, 'body', false, t, vi.fn())!)
  await settle()
  expect(document.querySelector<HTMLElement>('.gp-hovercard')?.style.visibility).toBe('visible')
  anchor.remove()
})

it('measures through the panel it lives in and re-measures on a window resize', async () => {
  const panel = document.createElement('div')
  panel.className = 'gp-panel'
  panel.getBoundingClientRect = () => ({
    top: 0, bottom: 700, left: 0, right: 400, width: 400, height: 700, x: 0, y: 0, toJSON: () => ({}),
  })
  const anchor = anchorRow()
  panel.append(anchor)
  document.body.append(panel)
  const { unmount } = render(renderCommitPreview({ commit: commit(), anchorEl: anchor }, 'body', false, t, vi.fn())!)
  await settle()
  fireEvent(window, new Event('resize'))
  await settle()
  expect(panel.querySelector('.gp-hovercard')).toBeNull()
  expect(document.querySelector<HTMLElement>('.gp-hovercard')?.style.visibility).toBe('visible')
  unmount()
  panel.remove()
})

it('swallows a press aimed at the row the card covers, then drops the card', async () => {
  const onDismiss = vi.fn()
  const anchor = anchorRow()
  const covered = anchorRow()
  render(renderCommitPreview({ commit: commit(), anchorEl: anchor }, 'body', false, t, onDismiss)!)
  await settle()
  fireEvent.mouseDown(covered, { clientX: 0, clientY: 0 })
  expect(onDismiss, 'the press is held, not dismissed, so the drag never starts').not.toHaveBeenCalled()
  fireEvent.click(covered, { clientX: 0, clientY: 0 })
  expect(onDismiss).toHaveBeenCalledTimes(1)
  fireEvent.contextMenu(covered, { clientX: 0, clientY: 0 })
  fireEvent(covered, new MouseEvent('auxclick', { bubbles: true, clientX: 0, clientY: 0 }))
  expect(onDismiss).toHaveBeenCalledTimes(3)
  anchor.remove()
  covered.remove()
})

it('leaves a press on the anchor row and a press outside the card alone', async () => {
  const onDismiss = vi.fn()
  const anchor = anchorRow()
  const outside = document.createElement('div')
  document.body.append(outside)
  render(renderCommitPreview({ commit: commit(), anchorEl: anchor }, 'body', false, t, onDismiss)!)
  await settle()
  fireEvent.click(anchor, { clientX: 0, clientY: 0 })
  fireEvent.mouseDown(anchor, { clientX: 0, clientY: 0 })
  // Outside the card's rectangle, so the gesture belongs to the page.
  fireEvent.click(outside, { clientX: 50, clientY: 50 })
  fireEvent.click(document.body, { clientX: 60, clientY: 60 })
  expect(onDismiss).not.toHaveBeenCalled()
  anchor.remove()
  outside.remove()
})

it('coalesces a burst of re-renders into one measurement', async () => {
  const anchor = anchorRow()
  const element = (): ReturnType<typeof renderCommitPreview> =>
    renderCommitPreview({ commit: commit(), anchorEl: anchor }, 'body', false, t, vi.fn())
  const { rerender } = render(element()!)
  rerender(element()!)
  rerender(element()!)
  await settle()
  expect(document.querySelector<HTMLElement>('.gp-hovercard')?.style.visibility).toBe('visible')
  anchor.remove()
})

it('cancels the pending measurement when the card unmounts before the frame', () => {
  const anchor = anchorRow()
  const { unmount } = render(renderCommitPreview({ commit: commit(), anchorEl: anchor }, 'body', false, t, vi.fn())!)
  // The frame is still queued; tearing the card down must not leave it to fire.
  unmount()
  expect(document.querySelector('.gp-hovercard')).toBeNull()
  anchor.remove()
})
