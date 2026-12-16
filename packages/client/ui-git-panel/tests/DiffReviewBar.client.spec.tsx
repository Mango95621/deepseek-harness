// @vitest-environment jsdom
/**
 * Diff line comments: the picking state behind the gutters and the form under
 * the diff. The hook half is driven through a probe component (it is a hook, not
 * a control); the form half is the real `ReviewBar`.
 *
 * Pinned here: what a pick freezes into the comment, how a shifted or stale
 * pick behaves, and the form's contract with the composer — a comment that the
 * composer refuses is kept, never dropped.
 */
import { createElement as h, useState } from 'react'
import type { JSX } from 'react'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ReviewBar, diffReviewOf, useDiffReview, type DiffReview } from '../src/client/DiffReviewBar.tsx'
import { reviewRangeLabel, type ReviewLineRange, type ReviewSide, type ReviewSnippetState } from '../src/client/review-quote.ts'
import type { SideRow } from '../src/client/diff.ts'
import { KEYS_OWNER_ATTR } from '../src/client/dialog-focus.ts'
import { en } from '../src/client/locales.ts'
import type { GitKey } from '../src/client/locales.ts'

afterEach(cleanup)

const t = (key: GitKey, params?: Record<string, string | number>): string => {
  let s = en[key]
  for (const [name, value] of Object.entries(params ?? {})) s = s.replace(`{${name}}`, String(value))
  return s
}

/** One hunk, old and new both 4 lines: context, a replaced line, two context. */
const DIFF = [
  'diff --git a/a.ts b/a.ts',
  '--- a/a.ts',
  '+++ b/a.ts',
  '@@ -1,4 +1,4 @@',
  ' const a = 1',
  '-const b = 2',
  '+const b = 3',
  ' const c = 3',
  ' const d = 4',
].join('\n')

const REWRITTEN = DIFF.replace('+const b = 3', '+const b = 9')

function rows(): SideRow[] {
  const row = (leftNo: number | null, rightNo: number | null, leftText: string | null, rightText: string | null): SideRow => ({ kind: 'mod', leftNo, rightNo, leftText, rightText })
  return [
    row(1, 1, 'const a = 1', 'const a = 1'),
    row(2, null, 'const b = 2', null),
    row(null, 2, null, 'const b = 3'),
    row(3, 3, 'const c = 3', 'const c = 3'),
    row(4, 4, 'const d = 4', 'const d = 4'),
  ]
}

interface ProbeProps {
  readonly review: DiffReview | undefined
  readonly text: string
  readonly rows: readonly SideRow[]
  readonly path: string | undefined
}

/** Drives the picking hook: the test parks the next pick in the shared target. */
function Probe({ review, text, rows: sideRows, path }: ProbeProps): JSX.Element {
  const { picking, draft, stale, clear } = useDiffReview(review, text, sideRows, path)
  const [target, setTarget] = useState<{ side: ReviewSide; line: number; extend: boolean }>({ side: 'R', line: 1, extend: false })
  return h('div', null, [
    h('output', { key: 'out-pick', 'data-testid': 'pick' }, picking === null ? 'disabled' : picking.range === null ? 'none' : reviewRangeLabel(picking.range)),
    h('output', { key: 'out-snippet', 'data-testid': 'snippet' }, draft === null ? 'none' : `${draft.snippet.kind}:${draft.snippet.text}`),
    h('output', { key: 'out-stale', 'data-testid': 'stale' }, stale ?? 'current'),
    h('button', { key: 'set-R2', type: 'button', onClick: () => setTarget({ side: 'R', line: 2, extend: false }) }, 'R2'),
    h('button', { key: 'set-R4', type: 'button', onClick: () => setTarget({ side: 'R', line: 4, extend: false }) }, 'R4'),
    h('button', { key: 'set-L2', type: 'button', onClick: () => setTarget({ side: 'L', line: 2, extend: false }) }, 'L2'),
    h('button', { key: 'set-L30', type: 'button', onClick: () => setTarget({ side: 'L', line: 30, extend: false }) }, 'L30'),
    h('button', { key: 'set-R20', type: 'button', onClick: () => setTarget({ side: 'R', line: 20, extend: false }) }, 'R20'),
    h('button', { key: 'extend', type: 'button', onClick: () => setTarget(prev => ({ ...prev, extend: true })) }, 'extend'),
    h('button', { key: 'act-pick', type: 'button', onClick: () => picking?.pick(target.side, target.line, target.extend) }, 'pick'),
    h('button', { key: 'act-clear', type: 'button', onClick: () => clear() }, 'clear'),
  ])
}

function host(overrides: Partial<Omit<DiffReview, 'source'>> = {}): Omit<DiffReview, 'source'> {
  return { add: () => true, nextIndex: () => 1, ...overrides }
}

/** One comment target. `repository: null` states that the panel does not know
 * the root, which the quote writes as no repository line at all. */
function target (overrides: Partial<Omit<DiffReview, 'repository'>> & { readonly repository?: string | null } = {}): DiffReview {
  const { repository = '/repo', ...rest } = overrides
  return { source: { kind: 'local', scope: 'unstaged' }, ...(repository === null ? {} : { repository }), ...host(), ...rest }
}

function probe(props: Partial<ProbeProps> = {}) {
  // One comment target for the whole test: another identity means another
  // source, which drops the pick by design.
  const review = 'review' in props ? props.review : target()
  const base: ProbeProps = { review, text: DIFF, rows: rows(), path: 'src/a.ts', ...props }
  const view = render(<Probe {...base} />)
  const out = (id: string): string => view.getByTestId(id).textContent ?? ''
  const press = (label: string): void => { act(() => { fireEvent.click(view.getByRole('button', { name: label })) }) }
  /** Pick a line: the probe's pick target is parked by the preceding button. */
  const pick = (label: string, extend = false): void => {
    press(label)
    if (extend) press('extend')
    press('pick')
  }
  /** Re-render with the same comment target, varying only what the test names. */
  const rerenderWith = (next: Partial<ProbeProps>): void => { view.rerender(<Probe {...base} {...next} />) }
  return { ...view, out, press, pick, rerenderWith }
}

it('offers no picking at all when the panel has no comment target', () => {
  const view = probe({ review: undefined })
  expect(view.out('pick')).toBe('disabled')
  expect(view.out('snippet')).toBe('none')
  view.pick('R2')
  expect(view.out('snippet')).toBe('none')
})

it('freezes the picked line with its hunk, and tints that line', () => {
  const view = probe()
  view.pick('R2')
  expect(view.out('pick')).toBe('R2')
  expect(view.out('snippet')).toBe(`hunk:${[
    '@@ -1,4 +1,4 @@',
    ' const a = 1',
    '-const b = 2',
    '+const b = 3',
    ' const c = 3',
    ' const d = 4',
  ].join('\n')}`)
})

it('Shift grows the range inside one hunk and starts over outside it', () => {
  const view = probe()
  view.pick('R2')
  view.pick('R4', true)
  expect(view.out('pick')).toBe('R2–4')
  // A pick on the other side is another range, never a cross-side stretch.
  view.pick('L2', true)
  expect(view.out('pick')).toBe('L2')
})

it('picks a line outside every hunk as plain code from what is rendered', () => {
  const view = probe({ text: 'diff --git a/a.ts b/a.ts\n' })
  view.pick('R2')
  expect(view.out('pick')).toBe('R2')
  expect(view.out('snippet')).toBe('code:const b = 3')
  // Nothing rendered for that number: there is no code to quote, so no pick.
  cleanup()
  const missing = probe({ text: 'diff --git a/a.ts b/a.ts\n', rows: [] })
  missing.pick('R20')
  expect(missing.out('snippet')).toBe('none')
})

it('quotes the old side from the rendered rows', () => {
  const view = probe({ text: 'diff --git a/a.ts b/a.ts\n' })
  view.pick('L2')
  expect(view.out('pick')).toBe('L2')
  expect(view.out('snippet')).toBe('code:const b = 2')
})

it('refuses a pick whose row carries no text to quote', () => {
  const blank: SideRow = { kind: 'mod', leftNo: 30, rightNo: null, leftText: null, rightText: null }
  const view = probe({ text: 'diff --git a/a.ts b/a.ts\n', rows: [...rows(), blank] })
  view.pick('L30')
  expect(view.out('pick')).toBe('none')
  expect(view.out('snippet')).toBe('none')
})

it('drops the pick without losing the frozen snippet once the lines move under it', () => {
  const view = probe()
  view.pick('R2')
  view.rerenderWith({ text: REWRITTEN })
  expect(view.out('stale')).toBe('changed')
  // The tint is withdrawn (the numbers no longer mean what they meant) while
  // the quote keeps the code the reader picked.
  expect(view.out('pick')).toBe('none')
  expect(view.out('snippet')).toContain('+const b = 3')
})

it('reads a pick whose lines left the screen as hidden, not as changed', () => {
  const view = probe({ text: 'diff --git a/a.ts b/a.ts\n' })
  view.pick('R2')
  view.rerenderWith({ rows: [] })
  expect(view.out('stale')).toBe('hidden')
})

it('keeps a pick current while its window still reads the same', () => {
  const view = probe()
  view.pick('R2')
  expect(view.out('stale')).toBe('current')
  // A refreshed diff that still holds the quoted window is not a change.
  view.rerenderWith({ text: DIFF })
  expect(view.out('stale')).toBe('current')
  expect(view.out('pick')).toBe('R2')
})

it('clears the pick on demand, on another file, and on another comment target', () => {
  const view = probe()
  view.pick('R2')
  view.press('clear')
  expect(view.out('pick')).toBe('none')
  expect(view.out('snippet')).toBe('none')
  view.pick('R2')
  view.rerenderWith({ path: 'src/other.ts' })
  expect(view.out('snippet')).toBe('none')
  view.pick('R2')
  // Another source for the same file (here: another commit) is another target.
  view.rerenderWith({ review: target({ source: { kind: 'commit', hash: 'abc1234' } }) })
  expect(view.out('snippet')).toBe('none')
})

it('joins the panel half and a surface source, and refuses when either is missing', () => {
  const panel = host()
  expect(diffReviewOf(panel, { kind: 'local', scope: 'staged' })).toEqual({ ...panel, source: { kind: 'local', scope: 'staged' } })
  expect(diffReviewOf(undefined, { kind: 'local', scope: 'staged' })).toBe(undefined)
  expect(diffReviewOf(panel, null)).toBe(undefined)
})

const RANGE: ReviewLineRange = { side: 'R', anchor: 2, start: 2, end: 4 }

function bar(overrides: Partial<Parameters<typeof ReviewBar>[0]> = {}) {
  const review = overrides.review ?? target({ nextIndex: () => 7, add: vi.fn(() => true) })
  const onDone = vi.fn()
  const view = render(<ReviewBar
    review={review} path="src/a.ts" draft={{ range: RANGE, snippet: { kind: 'hunk', text: '@@ -1,4 +1,4 @@' } }}
    stale={null} onDone={onDone} t={t} {...overrides}
  />)
  const field = view.getByRole('textbox') as HTMLTextAreaElement
  return { ...view, field, review, onDone }
}

it('titles the form with the picked range and owns the Escape key', () => {
  const view = bar()
  const section = view.container.querySelector('section') as HTMLElement
  expect(section.getAttribute('aria-label')).toBe(en['diff.reviewTitle'].replace('{range}', 'R2–4'))
  expect(section.hasAttribute(KEYS_OWNER_ATTR)).toBe(true)
  expect(view.getByText(en['diff.reviewHint'])).toBeTruthy()
  expect(view.field.getAttribute('placeholder')).toBe(en['diff.reviewPlaceholder'])
})

it('leaves the add button unavailable until there is something to say', () => {
  const view = bar()
  const add = view.getByRole('button', { name: en['diff.reviewAdd'] }) as HTMLButtonElement
  expect(add.disabled).toBe(true)
  fireEvent.change(view.field, { target: { value: '   ' } })
  expect(add.disabled).toBe(true)
  fireEvent.change(view.field, { target: { value: 'why?' } })
  expect(add.disabled).toBe(false)
})

it('hands the comment to the composer numbered on from the draft', () => {
  const view = bar()
  fireEvent.change(view.field, { target: { value: '  this needs a null check  ' } })
  fireEvent.click(view.getByRole('button', { name: en['diff.reviewAdd'] }))
  expect(view.review.add).toHaveBeenCalledTimes(1)
  type Quote = { label: string; detail: string; body: string }
  const [text, summary] = (view.review.add as ReturnType<typeof vi.fn>).mock.calls[0] as [string, Quote]
  expect(text).toContain('## User Comment 7')
  expect(text).toContain('Repository: /repo')
  expect(text).toContain('File: src/a.ts')
  expect(text).toContain('Lines: 2-4')
  expect(text).toContain('Comment:\nthis needs a null check')
  expect(summary).toEqual({ label: 'a.ts R2–4', title: 'src/a.ts', detail: 'R2–4', body: 'this needs a null check' })
  // Accepted: the form resets and closes.
  expect(view.field.value).toBe('')
  expect(view.onDone).toHaveBeenCalledTimes(1)
})

it('omits the repository line when the panel does not know the root', () => {
  const view = bar({ review: target({ repository: null, nextIndex: () => 1, add: vi.fn(() => true) }) })
  fireEvent.change(view.field, { target: { value: 'note' } })
  fireEvent.click(view.getByRole('button', { name: en['diff.reviewAdd'] }))
  const [text] = (view.review.add as ReturnType<typeof vi.fn>).mock.calls[0] as [string]
  expect(text).not.toContain('Repository:')
})

it('keeps the comment and says so when the composer did not take it', () => {
  const add = vi.fn(() => false)
  const view = bar({ review: target({ add, nextIndex: () => 1 }) })
  fireEvent.change(view.field, { target: { value: 'note' } })
  fireEvent.click(view.getByRole('button', { name: en['diff.reviewAdd'] }))
  expect(view.getByRole('alert').textContent).toBe(en['diff.reviewFailed'])
  expect(view.field.value).toBe('note')
  expect(view.onDone).not.toHaveBeenCalled()
  // Typing again withdraws the refusal: it described the previous attempt.
  fireEvent.change(view.field, { target: { value: 'note again' } })
  expect(view.queryByRole('alert')).toBeNull()
})

it('adds on the platform shortcut, which the field takes before the composer does', () => {
  const view = bar()
  // The shortcut on an empty form still asks to add: the form itself, not the
  // button's disabled state, is what refuses an empty comment.
  fireEvent.keyDown(view.field, { key: 'Enter', metaKey: true })
  expect(view.review.add).not.toHaveBeenCalled()
  expect(view.onDone).not.toHaveBeenCalled()
  fireEvent.change(view.field, { target: { value: 'note' } })
  fireEvent.keyDown(view.field, { key: 'Enter' })
  expect(view.review.add).not.toHaveBeenCalled()
  fireEvent.keyDown(view.field, { key: 'Enter', metaKey: true })
  expect(view.review.add).toHaveBeenCalledTimes(1)
  cleanup()
  const ctrl = bar()
  fireEvent.change(ctrl.field, { target: { value: 'note' } })
  fireEvent.keyDown(ctrl.field, { key: 'Enter', ctrlKey: true })
  expect(ctrl.review.add).toHaveBeenCalledTimes(1)
})

it('closes on Escape and stops it from reaching the enlarged diff behind the form', () => {
  const view = bar()
  const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  fireEvent(view.container.querySelector('section') as HTMLElement, escape)
  expect(escape.defaultPrevented).toBe(true)
  expect(view.onDone).toHaveBeenCalledTimes(1)
})

it('yields an Escape another owner already handled', () => {
  const view = bar()
  const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  ;(view.container.querySelector('section') as HTMLElement).addEventListener('keydown', e => e.preventDefault())
  fireEvent(view.container.querySelector('section') as HTMLElement, escape)
  expect(view.onDone).not.toHaveBeenCalled()
})

it('holds an Escape that ends an input-method composition without closing the form', () => {
  const view = bar()
  const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  Object.defineProperty(escape, 'isComposing', { value: true })
  fireEvent(view.container.querySelector('section') as HTMLElement, escape)
  expect(view.onDone).not.toHaveBeenCalled()
  expect(escape.defaultPrevented).toBe(false)
})

it('closes from the cancel button without sending anything', () => {
  const view = bar()
  fireEvent.click(view.getByRole('button', { name: en['common.cancel'] }))
  expect(view.onDone).toHaveBeenCalledTimes(1)
  expect(view.review.add).not.toHaveBeenCalled()
})

it('focuses the field again when the range moves', () => {
  const view = bar()
  expect(document.activeElement).toBe(view.field)
  view.rerender(<ReviewBar
    review={view.review} path="src/a.ts" draft={{ range: { side: 'L', anchor: 2, start: 2, end: 2 }, snippet: { kind: 'code', text: 'const b = 2' } }}
    stale={null} onDone={view.onDone} t={t}
  />)
  expect(document.activeElement).toBe(view.field)
  expect(document.activeElement).toBe(view.getByRole('textbox'))
})

it('says when the frozen quote no longer matches the diff, and when it is off screen', () => {
  const changed: Exclude<ReviewSnippetState, 'current'> = 'changed'
  const view = bar({ stale: changed })
  expect(view.getByRole('status').textContent).toBe(en['diff.reviewStale'])
  cleanup()
  const hidden: Exclude<ReviewSnippetState, 'current'> = 'hidden'
  const offScreen = bar({ stale: hidden })
  expect(offScreen.getByRole('status').textContent).toBe(en['diff.reviewHidden'])
  // While it does match, there is nothing to warn about.
  cleanup()
  expect(bar().queryByRole('status')).toBeNull()
})
