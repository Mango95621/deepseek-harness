// @vitest-environment jsdom
/**
 * The comparison picker: the file line under the bar, the filter box that owns
 * the keyboard, the virtualized list the cursor walks, and the loading / failed
 * / empty states. Asserted on the rows the operator sees, the `aria` wiring the
 * keyboard reads, the cursor a key press moves, and the revision a pick emits.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ComparePicker } from '../src/client/compare-flow.tsx'
import type { CompareRef } from '../src/client/compare-refs.ts'
import { en } from '../src/client/locales.ts'
import type { GitKey } from '../src/client/locales.ts'

afterEach(cleanup)

const t = (key: GitKey, params?: Record<string, string | number>): string => {
  const template = en[key]
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (whole, name: string) =>
    params[name] === undefined ? whole : String(params[name]))
}

function ref(overrides: Partial<CompareRef> & Pick<CompareRef, 'rev' | 'label'>): CompareRef {
  return { group: 'local', shortHash: null, ...overrides }
}

/** Local branches only, so the list carries no group heading. */
function branches(count: number): CompareRef[] {
  return Array.from({ length: count }, (_unused, index) =>
    ref({ rev: `refs/heads/b${index}`, label: `b${index}`, shortHash: `h${index}` }))
}

type Props = Parameters<typeof ComparePicker>[0]

interface Bench { onPick: ReturnType<typeof vi.fn>; onClose: ReturnType<typeof vi.fn>; container: HTMLElement }

function picker(overrides: Partial<Props> = {}): Bench {
  const onPick = vi.fn()
  const onClose = vi.fn()
  const { container } = render(<ComparePicker
    mode="ref" title={en['menu.compareTitle']} path="src/a.ts" candidates={branches(3)}
    loading={false} failed={false} onPick={onPick} onClose={onClose} t={t} {...overrides}
  />)
  return { onPick, onClose, container }
}

function filter(): HTMLInputElement {
  return screen.getByRole('combobox') as HTMLInputElement
}

function list(): HTMLElement {
  return screen.getByRole('listbox')
}

function rows(): HTMLElement[] {
  return screen.getAllByRole('option')
}

it('names the file the comparison is about and separates its directory', () => {
  picker()
  const file = document.querySelector('.gp-compare__file')
  expect(file?.getAttribute('title')).toBe('src/a.ts')
  expect(file?.querySelector('.gp-compare__dir')?.textContent).toBe('src/')
  expect(file?.querySelector('.gp-compare__name')?.textContent).toBe('a.ts')
})

it('shows a bare filename without an empty directory part', () => {
  picker({ path: 'a.ts' })
  expect(document.querySelector('.gp-compare__dir')).toBeNull()
  expect(document.querySelector('.gp-compare__name')?.textContent).toBe('a.ts')
})

it('offers the list as a combobox that controls it, with the title as its label', () => {
  picker()
  const box = filter()
  expect(box.getAttribute('role')).toBe('combobox')
  expect(box.getAttribute('aria-autocomplete')).toBe('list')
  expect(box.getAttribute('aria-controls')).toBe(list().getAttribute('id'))
  expect(box.getAttribute('aria-label')).toBe(en['menu.compareFilter'])
  expect(list().getAttribute('aria-label')).toBe(en['menu.compareTitle'])
  expect(box.getAttribute('autocomplete')).toBe('off')
  expect(box.getAttribute('spellcheck')).toBe('false')
})

it('reports loading, failure and emptiness in place of the rows', () => {
  picker({ candidates: null, loading: true })
  expect(document.querySelector('.gp-compare__state')?.textContent).toBe(en['common.loading'])
  cleanup()

  picker({ candidates: null, loading: false, failed: true })
  expect(document.querySelector('.gp-compare__state')?.textContent).toBe(en['menu.compareFailed'])
  cleanup()

  picker({ mode: 'revision', candidates: null, loading: false, failed: true })
  expect(document.querySelector('.gp-compare__state')?.textContent).toBe(en['menu.revisionsFailed'])
  cleanup()

  picker({ mode: 'revision', candidates: [] })
  expect(document.querySelector('.gp-compare__state')?.textContent).toBe(en['menu.revisionsEmpty'])
})

it('reports no match when the filter excludes every candidate', () => {
  picker({ candidates: branches(2) })
  fireEvent.input(filter(), { target: { value: 'zzz' } })
  expect(document.querySelector('.gp-compare__state')?.textContent).toBe(en['menu.compareNoMatch'])
  expect(screen.queryByRole('option')).toBeNull()
  cleanup()

  picker({ mode: 'revision', candidates: [ref({ rev: 'abc1234', label: 'Fix the bug', group: 'commit' })] })
  fireEvent.input(filter(), { target: { value: 'zzz' } })
  expect(document.querySelector('.gp-compare__state')?.textContent).toBe(en['menu.revisionsNoMatch'])
})

it('groups a mixed list under a heading per group and counts each', () => {
  picker({
    candidates: [
      ref({ rev: 'refs/heads/main', label: 'main', current: true, shortHash: 'aaaaaaa' }),
      ref({ rev: 'refs/remotes/origin/main', label: 'origin/main', group: 'remote', shortHash: 'aaaaaaa' }),
      // A tag the host reported no object for: no trailing hash to draw.
      ref({ rev: 'refs/tags/v1', label: 'v1', group: 'tag', shortHash: null }),
    ],
  })
  const headings = [...document.querySelectorAll('.gp-compare__heading')].map(h => h.textContent)
  expect(headings).toEqual([
    `${en['overview.local']}1`,
    `${en['overview.remote']}1`,
    `${en['overview.tags']}1`,
  ])
  const current = rows()[0]!
  expect(current.querySelector('.gp-compare__badge')?.textContent).toBe('HEAD')
  expect(current.querySelector('.gp-compare__icon')?.className).toContain('gp-compare__icon--current')
  expect(current.querySelector('.gp-compare__hash--end')?.textContent).toBe('aaaaaaa')
  expect(rows()[2]!.querySelector('.gp-compare__hash--end')).toBeNull()
})

it('drops the heading when the list holds one group only', () => {
  picker()
  expect(document.querySelectorAll('.gp-compare__heading')).toHaveLength(0)
  expect(rows()).toHaveLength(3)
})

it('draws a commit row with its hash, author and age', () => {
  const dateIso = new Date().toISOString()
  picker({
    mode: 'revision',
    candidates: [ref({ rev: 'a'.repeat(40), label: 'Fix the bug', group: 'commit', shortHash: 'aaaaaaa', author: 'Ada', dateIso })],
  })
  const row = rows()[0]!
  expect(row.className).toContain('gp-compare__row--commit')
  expect(row.querySelector('.gp-compare__label')?.textContent).toBe('Fix the bug')
  expect(row.querySelector('.gp-compare__hash')?.textContent).toBe('aaaaaaa')
  expect(row.querySelector('.gp-compare__author')?.textContent).toBe('Ada')
  expect(row.querySelector('.gp-compare__when')?.textContent).toBe(en['time.justNow'])
  expect(row.getAttribute('title')).toBeTruthy()
})

it('leaves out the author and the age a commit row has none of', () => {
  picker({
    mode: 'revision',
    candidates: [ref({ rev: 'a'.repeat(40), label: 'Fix the bug', group: 'commit', shortHash: null, author: '' })],
  })
  const row = rows()[0]!
  expect(row.querySelector('.gp-compare__author')).toBeNull()
  expect(row.querySelector('.gp-compare__when')).toBeNull()
  expect(row.querySelector('.gp-compare__hash')?.textContent).toBe('')
  expect(row.getAttribute('title')).toBeNull()
  expect(row.className).not.toContain('gp-compare__row--commit gp-compare__row--commit')
})

it('filters on the name, and on a commit\'s hash and author too', () => {
  picker({
    candidates: [
      ref({ rev: 'refs/heads/main', label: 'main' }),
      ref({ rev: 'refs/heads/feature', label: 'feature' }),
    ],
  })
  fireEvent.input(filter(), { target: { value: 'FEAT' } })
  expect(rows().map(r => r.textContent)).toEqual(['feature'])
  cleanup()

  picker({
    mode: 'revision',
    candidates: [
      ref({ rev: 'a'.repeat(40), label: 'Fix the bug', group: 'commit', shortHash: 'beef123', author: 'Ada' }),
      ref({ rev: 'b'.repeat(40), label: 'Ship it', group: 'commit', shortHash: 'cafe456', author: 'Grace' }),
    ],
  })
  fireEvent.input(filter(), { target: { value: 'cafe' } })
  expect(rows().map(r => r.textContent)).toEqual(['Ship itcafe456Grace'])
  fireEvent.input(filter(), { target: { value: 'grace' } })
  expect(rows().map(r => r.textContent)).toEqual(['Ship itcafe456Grace'])
})

it('counts the matches against the candidate total only while filtering', () => {
  picker({ candidates: branches(3) })
  expect(document.querySelector('.gp-compare__total')).toBeNull()
  fireEvent.input(filter(), { target: { value: 'b1' } })
  expect(document.querySelector('.gp-compare__total')?.textContent).toBe('1 / 3')
})

it('starts the cursor on the first match and moves it with the arrow keys', () => {
  picker({ candidates: branches(3) })
  const box = filter()
  expect(rows()[0]!.getAttribute('aria-selected')).toBe('true')
  expect(box.getAttribute('aria-activedescendant')).toBe(rows()[0]!.getAttribute('id'))
  fireEvent.keyDown(box, { key: 'ArrowDown' })
  expect(rows()[1]!.getAttribute('aria-selected')).toBe('true')
  expect(box.getAttribute('aria-activedescendant')).toBe(rows()[1]!.getAttribute('id'))
  fireEvent.keyDown(box, { key: 'ArrowUp' })
  expect(rows()[0]!.getAttribute('aria-selected')).toBe('true')
  // The list is clamped at both ends.
  fireEvent.keyDown(box, { key: 'ArrowUp' })
  expect(rows()[0]!.getAttribute('aria-selected')).toBe('true')
  fireEvent.keyDown(box, { key: 'ArrowDown' })
  fireEvent.keyDown(box, { key: 'ArrowDown' })
  fireEvent.keyDown(box, { key: 'ArrowDown' })
  expect(rows()[2]!.getAttribute('aria-selected')).toBe('true')
})

it('scrolls the cursor into view, and only for a keyboard move', () => {
  picker({ candidates: branches(40) })
  const box = filter()
  const scroller = list()
  Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
  for (let press = 0; press < 20; press++) fireEvent.keyDown(box, { key: 'ArrowDown' })
  // Row 20 spans [640, 672); the viewport shows [0, 400) with the list's inset.
  expect(scroller.scrollTop).toBe(672 - 392 + 4)
  // A hover is not a keyboard move: it must not scroll the list under the pointer.
  const before = scroller.scrollTop
  fireEvent.mouseMove(rows()[0]!)
  expect(scroller.scrollTop).toBe(before)
})

it('leaves the scroll alone when a keyboard move lands on a visible row', () => {
  picker({ candidates: branches(40) })
  const scroller = list()
  Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
  scroller.scrollTop = 0
  fireEvent.keyDown(filter(), { key: 'ArrowDown' })
  expect(scroller.scrollTop).toBe(0)
})

it('returns the list to the top when the filter changes', () => {
  picker({ candidates: branches(40) })
  const scroller = list()
  scroller.scrollTop = 200
  fireEvent.input(filter(), { target: { value: 'b1' } })
  expect(scroller.scrollTop).toBe(0)
})

it('ignores an arrow key the input method is still composing', () => {
  picker({ candidates: branches(3) })
  fireEvent.keyDown(filter(), { key: 'ArrowDown', isComposing: true })
  expect(rows()[0]!.getAttribute('aria-selected')).toBe('true')
})

it('compares against the cursor row on Enter, naming a commit by its short hash', () => {
  const { onPick } = picker({ candidates: branches(3) })
  fireEvent.keyDown(filter(), { key: 'ArrowDown' })
  fireEvent.keyDown(filter(), { key: 'Enter' })
  expect(onPick).toHaveBeenCalledWith('refs/heads/b1', 'b1')
  cleanup()

  const commit = picker({
    mode: 'revision',
    candidates: [ref({ rev: 'a'.repeat(40), label: 'Fix the bug', group: 'commit', shortHash: null })],
  })
  fireEvent.keyDown(filter(), { key: 'Enter' })
  // No short hash from the host: the rev's own prefix names the old side.
  expect(commit.onPick).toHaveBeenCalledWith('a'.repeat(40), 'aaaaaaa')
})

it('does nothing on Enter with no row to compare against', () => {
  const { onPick } = picker({ candidates: branches(2) })
  fireEvent.input(filter(), { target: { value: 'zzz' } })
  fireEvent.keyDown(filter(), { key: 'Enter' })
  expect(onPick).not.toHaveBeenCalled()
  expect(filter().getAttribute('aria-activedescendant')).toBeNull()
})

it('picks with the pointer, and keeps focus in the filter box while doing it', () => {
  const { onPick } = picker({ candidates: branches(3) })
  filter().focus()
  const row = rows()[1]!
  fireEvent.mouseMove(row)
  expect(row.getAttribute('aria-selected')).toBe('true')
  // The press must not pull focus out of the box: that is what the keys talk to.
  expect(fireEvent.mouseDown(row)).toBe(false)
  fireEvent.click(row)
  expect(onPick).toHaveBeenCalledWith('refs/heads/b1', 'b1')
  expect(document.activeElement).toBe(filter())
})

it('appends the caller footer after the rows and falls back to an empty slot', () => {
  picker({ footer: <button type="button">Load more</button> })
  expect(screen.getByRole('button', { name: 'Load more' })).toBeTruthy()
  cleanup()
  picker({ footer: null })
  expect(document.querySelector('.gp-compare__more')).toBeNull()
  expect(list().textContent).toContain('b0')
})

it('dismisses through the shared shell', () => {
  const { onClose } = picker()
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(onClose).toHaveBeenCalledTimes(1)
})

it('shows no match when the host has answered with nothing at all', () => {
  // Not loading and not failed, yet without candidates: the list is simply empty.
  picker({ candidates: null, loading: false, failed: false })
  expect(document.querySelector('.gp-compare__state')?.textContent).toBe(en['menu.compareNoMatch'])
  expect(screen.queryByRole('option')).toBeNull()
})

it('leaves the cursor where it is when the pointer comes back to its row', () => {
  picker({ candidates: branches(3) })
  const row = rows()[1]!
  fireEvent.mouseMove(row)
  expect(row.getAttribute('aria-selected')).toBe('true')
  fireEvent.mouseMove(row)
  expect(row.getAttribute('aria-selected')).toBe('true')
  expect(rows()[0]!.getAttribute('aria-selected')).toBe('false')
})

it('ignores a key that neither walks the list nor compares', () => {
  const { onPick } = picker({ candidates: branches(3) })
  fireEvent.keyDown(filter(), { key: 'a' })
  expect(onPick).not.toHaveBeenCalled()
  expect(rows()[0]!.getAttribute('aria-selected')).toBe('true')
})

it('leaves the scroll alone when a pending keyboard reveal finds no row', () => {
  picker({ candidates: branches(2) })
  const scroller = list()
  Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
  const box = filter()
  fireEvent.keyDown(box, { key: 'ArrowDown' })
  fireEvent.keyDown(box, { key: 'ArrowDown' })
  scroller.scrollTop = 0
  // The clamped press is still waiting on the effect the filter is about to run.
  fireEvent.input(box, { target: { value: 'zzz' } })
  expect(document.querySelector('.gp-compare__state')?.textContent).toBe(en['menu.compareNoMatch'])
  expect(scroller.scrollTop).toBe(0)
})

it('hands the list only the rows the viewport reaches', () => {
  picker()
  expect(rows()[0]!.getAttribute('id')).toMatch(/-0$/)
  cleanup()
  // The window is bounded: a long list does not mount every row at once.
  picker({ candidates: branches(400) })
  const mounted = rows().length
  expect(mounted).toBeGreaterThan(0)
  expect(mounted).toBeLessThan(400)
})

describe('the revisions picker', () => {
  it('labels its own filter box and draws the history icon', () => {
    picker({ mode: 'revision', candidates: [] })
    expect(filter().getAttribute('aria-label')).toBe(en['menu.revisionsFilter'])
    expect(filter().getAttribute('placeholder')).toBe(en['menu.revisionsFilter'])
    expect(document.querySelector('.gp-modal__fileicon')).not.toBeNull()
  })
})
