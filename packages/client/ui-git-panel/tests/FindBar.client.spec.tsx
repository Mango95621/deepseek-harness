// @vitest-environment jsdom
/**
 * The shared Find bar and the match-marking helpers it feeds: which count the
 * bar reports, how Enter/Shift+Enter and Escape are claimed, and how match
 * ranges are wrapped in <mark> while the syntax spans stay intact.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useRef } from 'react'
import type { JSX } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import type { HighlightSpan } from '@deepseek-ai/dsh-client-ui-primitives'
import { FIND_DEBOUNCE_MS, FindBar, MAX_MATCHES, markContent, matchRangesRaw, styledSlice, useDebounced } from '../src/client/find.tsx'
import { en } from '../src/client/locales.ts'
import type { GitKey } from '../src/client/locales.ts'

afterEach(cleanup)

function t(key: GitKey, params?: Record<string, string | number>): string {
  let s: string = en[key] ?? key
  for (const [name, value] of Object.entries(params ?? {})) s = s.split(`{${name}}`).join(String(value))
  return s
}

const SPANS: readonly HighlightSpan[] = [
  { text: 'const ', style: { color: 'red' } },
  { text: 'value', style: { color: 'blue' } },
  { text: ' = 1', style: {} },
]

it('finds every non-overlapping occurrence of the needle', () => {
  expect(matchRangesRaw('aaaa', 'aa')).toEqual([[0, 2], [2, 4]])
  expect(matchRangesRaw('abc', 'z')).toEqual([])
  expect(matchRangesRaw('abc', '')).toEqual([])
  expect(MAX_MATCHES).toBe(5000)
})

it('slices the syntax spans to the requested window and keeps their styles', () => {
  expect(styledSlice(SPANS, 'const value = 1', 2, 2, 'k')).toEqual([])
  // No grammar loaded yet: the slice is plain text.
  expect(styledSlice(undefined, 'abc', 1, 3, 'k')).toEqual(['bc'])
  const nodes = styledSlice(SPANS, 'const value = 1', 0, 11, 'k')
  expect(nodes.map(n => (typeof n === 'string' ? n : n.props.children)).join('')).toBe('const value')
  expect((nodes[0] as JSX.Element).props.style).toEqual({ color: 'red' })
})

it('wraps matches in marks, marks the active one, and keeps the untouched text', () => {
  const activeRef = { current: null as HTMLElement | null }
  const nodes = markContent('const value = 1', [[6, 11]], SPANS, 'f', [6, 11], activeRef)
  const marks = nodes.filter(n => typeof n !== 'string' && n.type === 'mark')
  expect(marks.length).toBe(1)
  // The leading and trailing slices survive around the mark.
  expect((nodes[0] as JSX.Element).props.children).toBe('const ')
  expect(String((nodes[nodes.length - 1] as JSX.Element).props.children)).toBe(' = 1')
  // Rendering attaches the active range's ref so navigation can scroll to it.
  function Marked(): JSX.Element {
    return <>{markContent('const value = 1', [[6, 11]], SPANS, 'f', [6, 11], activeRef)}</>
  }
  render(<Marked />)
  expect(activeRef.current?.textContent).toBe('value')
  expect(activeRef.current?.className).toBe('gp-find-hit gp-find-hit--active')
})

it('drops an overlapping range and leaves an inactive match unclassed', () => {
  const nodes = markContent('aaaa', [[0, 2], [1, 3]], undefined, 'f', null, { current: null })
  const marks = nodes.filter(n => typeof n !== 'string' && n.type === 'mark')
  expect(marks.length).toBe(1)
  expect((marks[0] as JSX.Element).props.className).toBe('gp-find-hit')
  expect((marks[0] as JSX.Element).props.ref).toBeUndefined()
})

it('emits no trailing slice when a match ends the content', () => {
  const nodes = markContent('ab', [[0, 2]], undefined, 'f', null, { current: null })
  expect(nodes.length).toBe(1)
  expect((nodes[0] as JSX.Element).type).toBe('mark')
})

interface BarProps {
  readonly query?: string
  readonly matches?: number
  readonly active?: number
  readonly caseSensitive?: boolean
}

interface BarHandlers {
  readonly onChange: ReturnType<typeof vi.fn>
  readonly onToggleCase: ReturnType<typeof vi.fn>
  readonly onStep: ReturnType<typeof vi.fn>
  readonly onClose: ReturnType<typeof vi.fn>
}

function renderBar({ query = '', matches = 0, active = 0, caseSensitive = false }: BarProps = {}): {
  readonly props: BarHandlers
  readonly container: HTMLElement
} {
  const props = { onChange: vi.fn(), onToggleCase: vi.fn(), onStep: vi.fn(), onClose: vi.fn() }
  function Bar(): JSX.Element {
    const inputRef = useRef<HTMLInputElement | null>(null)
    return <FindBar {...props} inputRef={inputRef} query={query} matches={matches} active={active} caseSensitive={caseSensitive} t={t} />
  }
  const { container } = render(<Bar />)
  return { props, container }
}

it('reports the active position and walks matches with the arrow keys', () => {
  const { props } = renderBar({ query: 'value', matches: 3, active: 1 })
  expect(screen.getByText('2/3')).toBeTruthy()
  const input = screen.getByRole('textbox')
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(props.onStep).toHaveBeenLastCalledWith(1)
  fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
  expect(props.onStep).toHaveBeenLastCalledWith(-1)
  fireEvent.change(input, { target: { value: 'val' } })
  expect(props.onChange).toHaveBeenCalledWith('val')
  // An ordinary keystroke inside the box is not a navigation step.
  fireEvent.keyDown(input, { key: 'a' })
  expect(props.onStep).toHaveBeenCalledTimes(2)
  const next = screen.getByRole('button', { name: en['files.findNext'] })
  fireEvent.click(next)
  expect(props.onStep).toHaveBeenLastCalledWith(1)
  fireEvent.click(screen.getByRole('button', { name: en['files.findPrev'] }))
  expect(props.onStep).toHaveBeenLastCalledWith(-1)
})

it('says so when nothing matches and disables the walk buttons', () => {
  renderBar({ query: 'zz', matches: 0 })
  expect(screen.getByText(en['files.findNoMatch'])).toBeTruthy()
  expect(screen.getByRole('button', { name: en['files.findPrev'] }).hasAttribute('disabled')).toBe(true)
  expect(screen.getByRole('button', { name: en['files.findNext'] }).hasAttribute('disabled')).toBe(true)
})

it('shows an empty count before a query is typed', () => {
  const { container } = renderBar()
  expect(container.querySelector('.gp-find__count')?.textContent).toBe('')
  expect(container.querySelector('.gp-find__case')?.getAttribute('aria-pressed')).toBe('false')
})

it('toggles case sensitivity and closes from the bar button', () => {
  const { props } = renderBar({ caseSensitive: true })
  fireEvent.click(screen.getByRole('button', { name: en['files.findCase'] }))
  expect(props.onToggleCase).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: en['files.findClose'] }))
  expect(props.onClose).toHaveBeenCalledTimes(1)
})

it('claims Escape on the bar so a host modal does not also close', () => {
  const { props } = renderBar({ query: 'x', matches: 1 })
  const onHostEscape = vi.fn()
  document.addEventListener('keydown', onHostEscape)
  // Escape from a button inside the bar still reaches the bar's own handler.
  fireEvent.keyDown(screen.getByRole('button', { name: en['files.findCase'] }), { key: 'Escape' })
  document.removeEventListener('keydown', onHostEscape)
  expect(props.onClose).toHaveBeenCalledTimes(1)
  expect(onHostEscape).not.toHaveBeenCalled()
})

it('debounces the scanned query but leaves other keys alone', () => {
  vi.useFakeTimers()
  const seen: string[] = []
  function Probe({ value }: { readonly value: string }): JSX.Element {
    seen.push(useDebounced(value, FIND_DEBOUNCE_MS))
    return <span>{value}</span>
  }
  const { rerender } = render(<Probe value="a" />)
  rerender(<Probe value="ab" />)
  expect(seen[seen.length - 1]).toBe('a')
  act(() => { vi.advanceTimersByTime(FIND_DEBOUNCE_MS) })
  expect(seen[seen.length - 1]).toBe('ab')
  vi.useRealTimers()
})

it('cancels a pending debounce when the value changes again', () => {
  vi.useFakeTimers()
  const seen: string[] = []
  function Probe({ value }: { readonly value: string }): JSX.Element {
    seen.push(useDebounced(value, FIND_DEBOUNCE_MS))
    return <span>{value}</span>
  }
  const { rerender } = render(<Probe value="a" />)
  rerender(<Probe value="ab" />)
  act(() => { vi.advanceTimersByTime(FIND_DEBOUNCE_MS - 1) })
  rerender(<Probe value="abc" />)
  act(() => { vi.advanceTimersByTime(1) })
  // The first timer was superseded, so the intermediate value never lands.
  expect(seen.includes('ab')).toBe(false)
  act(() => { vi.advanceTimersByTime(FIND_DEBOUNCE_MS) })
  expect(seen[seen.length - 1]).toBe('abc')
  vi.useRealTimers()
})
