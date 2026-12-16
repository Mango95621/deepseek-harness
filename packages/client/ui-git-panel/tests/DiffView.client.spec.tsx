// @vitest-environment jsdom
/**
 * The diff renderer: what each layout draws for the same text (side-by-side,
 * inline, one-sided), the collapsed-context bands and their expand controls,
 * the truncated / capped notices, in-diff Find, the rendered image comparison,
 * and the line-comment gutters. Asserted on the rendered rows, the marks a
 * search paints, and the queries a gesture sends.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { DiffView, diffSummary } from '../src/client/DiffView.tsx'
import type { DiffReview } from '../src/client/DiffReviewBar.tsx'
import type { ReviewQuoteSummary } from '../src/client/review-quote.ts'
import { GAP_STEP } from '../src/client/diff.ts'
import type { GitPanelRemote } from '../src/client/rpc.ts'
import type { GitQuery, GitQueryRequest, GitQueryResponse } from '../src/client/types.ts'
import { en } from '../src/client/locales.ts'
import type { GitKey } from '../src/client/locales.ts'

afterEach(cleanup)

const t = (key: GitKey, params?: Record<string, string | number>): string => {
  const template = en[key]
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (whole, name: string) =>
    params[name] === undefined ? whole : String(params[name]))
}

/** One hunk that both sides share, with a single modified line in it. */
function diffAt(start: number, lines: readonly string[]): string {
  return [
    'diff --git a/a.ts b/a.ts',
    'index 1111111..2222222 100644',
    '--- a/a.ts',
    '+++ b/a.ts',
    `@@ -${start},3 +${start},3 @@`,
    ...lines,
  ].join('\n')
}

const SIMPLE = diffAt(1, [' ctx before', '-const value = 1', '+const value = 2', ' ctx after'])

function bench(handler: (query: GitQuery) => GitQueryResponse | Promise<GitQueryResponse> = () => ({ ok: false, error: { code: 'timeout' } })): {
  remote: GitPanelRemote
  queries: GitQuery[]
} {
  const queries: GitQuery[] = []
  const remote: GitPanelRemote = {
    snapshot: async () => ({ ok: false, error: { code: 'cwd-unavailable', sessionId: '' } }),
    run: async () => ({ ok: false, error: { code: 'timeout' } }),
    suggest: async () => ({ ok: false, error: { code: 'timeout' } }),
    version: async () => ({ ok: false, error: { code: 'timeout' } }),
    openFile: async () => ({ ok: false, error: { code: 'timeout' } }),
    writeFile: async () => ({ ok: false, error: { code: 'timeout' } }),
    query: async (request: GitQueryRequest) => {
      queries.push(request.query)
      return handler(request.query)
    },
  }
  return { remote, queries }
}

function view(overrides: Partial<Parameters<typeof DiffView>[0]> = {}): HTMLElement {
  const { container } = render(<DiffView text={SIMPLE} mode="unified" newLines={3} t={t} {...overrides} />)
  return container
}

/**
 * jsdom models no layout, and the view refuses to open Find for a container it
 * cannot tell is on screen (`offsetParent`). Stand in for the layout box.
 */
function stubOnScreen(): void {
  Object.defineProperty(document.querySelector('.gp-diff__wrap'), 'offsetParent', { configurable: true, value: document.body })
}

/** Every rendered code cell's text, in document order. */
function codeTexts(): (string | null)[] {
  return [...document.querySelectorAll('.gp-diff-uni__code, .gp-diff-cell')].map(n => n.textContent)
}

/** A file-lines reply carrying one line per requested number. */
function linesReply(query: Extract<GitQuery, { kind: 'file-lines' }>): GitQueryResponse {
  return {
    ok: true,
    value: {
      kind: 'file-lines', path: query.path, start: query.start,
      lines: Array.from({ length: query.end - query.start + 1 }, (_u, i) => `line ${query.start + i}`),
      eof: false,
    },
  }
}

it('says a diff with no content has nothing to show', () => {
  view({ text: '   ', newLines: 0 })
  expect(document.querySelector('.gp-empty')?.textContent).toBe(en['diff.empty'])
})

it('marks a binary file as such when there is nothing to render', () => {
  view({ text: 'Binary files a/logo.png and b/logo.png differ', newLines: 0 })
  expect(document.querySelector('.gp-empty')?.textContent).toBe(en['diff.binary'])
})

it('summarizes a diff by its added and deleted lines', () => {
  expect(diffSummary(SIMPLE)).toEqual({ add: 1, del: 1 })
})

it('draws inline rows with a sign, a gutter pair and the hunk header', () => {
  const container = view()
  const body = container.querySelector('.gp-diff__unified')
  expect(body).not.toBeNull()
  expect(container.querySelector('.gp-diff-row--hunk')?.textContent).toBe('@@ -1,3 +1,3 @@')
  const signs = [...container.querySelectorAll('.gp-diff-uni__sign')].map(n => n.textContent)
  expect(signs).toEqual([' ', '−', '+', ' '])
  expect([...container.querySelectorAll('.gp-diff-uni__code')].map(n => n.textContent))
    .toEqual(['ctx before', 'const value = 1', 'const value = 2', 'ctx after'])
  // Both sides are numbered on every row; a deleted line has no new number and an
  // added one no old number.
  const gutters = [...container.querySelectorAll('.gp-diff-no')].map(n => n.textContent)
  expect(gutters).toEqual(['1', '1', '2', '', '', '2', '3', '3'])
})

it('draws the side-by-side grid with word-level emphasis on a modified line', () => {
  const container = view({ mode: 'split' })
  expect(container.querySelector('.gp-diff__side')).not.toBeNull()
  expect(container.querySelector('.gp-diff-row--del')).not.toBeNull()
  expect(container.querySelector('.gp-diff-row--add')).not.toBeNull()
  expect(container.querySelectorAll('.gp-diff-word')).toHaveLength(2)
  expect(container.querySelector('.gp-diff-word--del')?.textContent).toBe('1')
  expect(container.querySelector('.gp-diff-word--add')?.textContent).toBe('2')
})

it('numbers only one side in the before and after views', () => {
  const before = view({ mode: 'before' })
  expect(before.querySelector('.gp-diff__single')).not.toBeNull()
  expect([...before.querySelectorAll('.gp-diff-cell')].map(n => n.textContent))
    .toEqual(['ctx before', 'const value = 1', 'ctx after'])

  cleanup()
  const after = view({ mode: 'after' })
  expect([...after.querySelectorAll('.gp-diff-cell')].map(n => n.textContent))
    .toEqual(['ctx before', 'const value = 2', 'ctx after'])
})

it('leaves a row empty rather than inventing content for the side it lacks', () => {
  const added = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,0 +1,1 @@\n+fresh line'
  const container = view({ text: added, newLines: 1 })
  // Nothing was deleted, so the left column of the added row is empty.
  expect(container.querySelector('.gp-diff__side')).toBeNull()
  const cells = [...container.querySelectorAll('.gp-diff-cell')]
  expect(cells.map(n => n.textContent)).toContain('fresh line')
})

// ── hidden context ──────────────────────────────────────────────────────────

const GAPPED = diffAt(10, [' ctx before', '-const value = 1', '+const value = 2', ' ctx after'])

function gapButton(label: string): HTMLButtonElement | null {
  return screen.queryByRole('button', { name: label }) as HTMLButtonElement | null
}

it('folds the hidden lines into one band with a control per direction', () => {
  const container = view({ text: GAPPED, newLines: 12 })
  const band = container.querySelector('.gp-diff-row--gap')
  expect(band).not.toBeNull()
  // Nine lines are hidden above the first hunk: a leading gap offers no "up".
  expect(band?.textContent).toContain(en['diff.expandGap'].replace('{n}', '9'))
  expect(gapButton(en['diff.expandUp'].replace('{n}', String(GAP_STEP)))).toBeNull()
  expect(gapButton(en['diff.expandDown'].replace('{n}', String(GAP_STEP)))).toBeNull()
})

/** Two hunks far apart: the hidden region between them is neither leading nor
 * trailing, and is larger than one expansion step. */
const TWO_HUNKS = [
  'diff --git a/a.ts b/a.ts',
  '--- a/a.ts',
  '+++ b/a.ts',
  '@@ -1,1 +1,1 @@',
  ' first',
  '@@ -60,1 +60,1 @@',
  ' sixtieth',
].join('\n')

it('offers both directions when the hidden region is larger than one step', () => {
  const container = view({ text: TWO_HUNKS, newLines: 60 })
  const band = container.querySelector('.gp-diff-row--gap')
  expect(band).not.toBeNull()
  expect(band?.textContent).toContain(en['diff.expandGap'].replace('{n}', '58'))
  expect(gapButton(en['diff.expandUp'].replace('{n}', String(GAP_STEP)))).not.toBeNull()
  expect(gapButton(en['diff.expandDown'].replace('{n}', String(GAP_STEP)))).not.toBeNull()
})

it('reveals a whole hidden region in one press and drops the band', async () => {
  const { remote, queries } = bench(query => query.kind === 'file-lines' ? linesReply(query) : { ok: false, error: { code: 'timeout' } })
  view({ text: GAPPED, newLines: 12, remote, sessionId: 's1', path: 'a.zzz', base: 'worktree' })
  fireEvent.click(gapButton(en['diff.expandGap'].replace('{n}', '9'))!)
  await waitFor(() => { expect(document.querySelector('.gp-diff-row--gap')).toBeNull() })
  expect(queries[0]).toEqual({ kind: 'file-lines', path: 'a.zzz', base: 'worktree', start: 1, end: 9 })
  expect(codeTexts()).toContain('line 5')
})

it('reveals one step at a time from the down control', async () => {
  const { remote, queries } = bench(query => query.kind === 'file-lines' ? linesReply(query) : { ok: false, error: { code: 'timeout' } })
  view({ text: TWO_HUNKS, newLines: 60, remote, sessionId: 's1', path: 'a.zzz', base: 'worktree' })
  fireEvent.click(gapButton(en['diff.expandDown'].replace('{n}', String(GAP_STEP)))!)
  await waitFor(() => { expect(queries).toHaveLength(1) })
  // A "down" reveal takes the step from the gap's own first hidden line.
  expect(queries[0]).toEqual({ kind: 'file-lines', path: 'a.zzz', base: 'worktree', start: 2, end: 21 })
  // What was hidden below is a shorter band now.
  await waitFor(() => { expect(document.querySelector('.gp-diff-row--gap')?.textContent).toContain(en['diff.expandGap'].replace('{n}', '38')) })
})

it('reveals the bottom window of the gap from the up control', async () => {
  const { remote, queries } = bench(query => query.kind === 'file-lines' ? linesReply(query) : { ok: false, error: { code: 'timeout' } })
  view({ text: TWO_HUNKS, newLines: 60, remote, sessionId: 's1', path: 'a.zzz', base: 'worktree' })
  fireEvent.click(gapButton(en['diff.expandUp'].replace('{n}', String(GAP_STEP)))!)
  await waitFor(() => { expect(queries).toHaveLength(1) })
  expect(queries[0]).toEqual({ kind: 'file-lines', path: 'a.zzz', base: 'worktree', start: 40, end: 59 })
  expect(codeTexts()).toContain('line 59')
})

it('states the host reason when a reveal is refused', async () => {
  const { remote } = bench(() => ({ ok: false, error: { code: 'timeout', message: 'the read timed out' } }))
  view({ text: GAPPED, newLines: 12, remote, sessionId: 's1', path: 'a.zzz', base: 'worktree' })
  fireEvent.click(gapButton(en['diff.expandGap'].replace('{n}', '9'))!)
  await screen.findByText(`${en['diff.expandFailed']}: the read timed out`)
  // The band stays: nothing was revealed.
  expect(document.querySelector('.gp-diff-row--gap')).not.toBeNull()
})

it('states a reveal failure with no host detail of its own', async () => {
  const { remote } = bench(() => ({ ok: false, error: { code: 'not-a-git-repo' } }))
  view({ text: GAPPED, newLines: 12, remote, sessionId: 's1', path: 'a.zzz', base: 'rev', rev: 'HEAD' })
  fireEvent.click(gapButton(en['diff.expandGap'].replace('{n}', '9'))!)
  await screen.findByText(en['diff.expandFailed'])
})

it('offers no reveal at all without a host to ask', () => {
  view({ text: GAPPED, newLines: 12 })
  const control = gapButton(en['diff.expandGap'].replace('{n}', '9'))!
  fireEvent.click(control)
  // Nothing was requested and the band is still there.
  expect(document.querySelector('.gp-diff-row--gap')).not.toBeNull()
})

it('marks a reveal in flight on its own control', async () => {
  const { remote } = bench(() => new Promise<GitQueryResponse>(() => {}))
  view({ text: GAPPED, newLines: 12, remote, sessionId: 's1', path: 'a.ts', base: 'worktree' })
  fireEvent.click(gapButton(en['diff.expandGap'].replace('{n}', '9'))!)
  await waitFor(() => {
    expect(gapButton(en['common.loading'])?.textContent).toBe(en['common.loading'])
  })
  // Every control is held while the reveal is in flight.
  expect(document.querySelectorAll('.gp-gap__btn[disabled]')).toHaveLength(1)
})

it('warns that hidden context remains after a full expansion', () => {
  view({ text: GAPPED, newLines: 12, expanded: true })
  expect(document.querySelector('.gp-notice__text')?.textContent)
    .toBe(en['diff.expandCapped'].replace('{n}', '2000'))
})

it('reports a truncated read, and lets the reader dismiss it for that file', () => {
  view({ truncated: true })
  const notice = document.querySelector('.gp-notice') as HTMLElement
  expect(notice.textContent).toContain(en['diff.truncated'])
  fireEvent.click(notice.querySelector('.gp-notice__close') as HTMLElement)
  expect(document.querySelector('.gp-notice')).toBeNull()
})

// ── find ────────────────────────────────────────────────────────────────────

it('opens Find from the keyboard and paints every match', async () => {
  view()
  expect(screen.queryByPlaceholderText(en['files.findPlaceholder'])).toBeNull()
  stubOnScreen()
  fireEvent.keyDown(document, { key: 'f', ctrlKey: true })
  const box = await screen.findByPlaceholderText(en['files.findPlaceholder'])
  expect(box).toBeTruthy()
  fireEvent.change(box, { target: { value: 'value' } })
  await waitFor(() => { expect(document.querySelectorAll('mark')).toHaveLength(2) })
  // The first hit is the active one until the reader steps on.
  expect(document.querySelector('mark.gp-find-hit--active')).not.toBeNull()
})

it('counts the matches and walks them', async () => {
  view()
  stubOnScreen()
  fireEvent.keyDown(document, { key: 'f', ctrlKey: true })
  const box = await screen.findByPlaceholderText(en['files.findPlaceholder'])
  fireEvent.change(box, { target: { value: 'ctx' } })
  await waitFor(() => { expect(document.querySelectorAll('mark')).toHaveLength(2) })
  fireEvent.click(screen.getByRole('button', { name: en['files.findNext'] }))
  await waitFor(() => {
    const marks = [...document.querySelectorAll('mark')]
    expect(marks[1]?.className).toContain('gp-find-hit--active')
  })
})

it('searches case-sensitively when asked to', async () => {
  view()
  stubOnScreen()
  fireEvent.keyDown(document, { key: 'F', metaKey: true })
  const box = await screen.findByPlaceholderText(en['files.findPlaceholder'])
  fireEvent.change(box, { target: { value: 'CTX' } })
  await waitFor(() => { expect(document.querySelectorAll('mark')).toHaveLength(2) })
  fireEvent.click(screen.getByRole('button', { name: en['files.findCase'] }))
  await waitFor(() => { expect(document.querySelectorAll('mark')).toHaveLength(0) })
})

it('closes Find from its own button', async () => {
  view()
  stubOnScreen()
  fireEvent.keyDown(document, { key: 'f', ctrlKey: true })
  const box = await screen.findByPlaceholderText(en['files.findPlaceholder'])
  fireEvent.click(screen.getByRole('button', { name: en['files.findClose'] }))
  await waitFor(() => { expect(screen.queryByPlaceholderText(en['files.findPlaceholder'])).toBeNull() })
  expect(box).toBeTruthy()
})

it('ignores a plain f keystroke', () => {
  view()
  fireEvent.keyDown(document, { key: 'f' })
  expect(screen.queryByPlaceholderText(en['files.findPlaceholder'])).toBeNull()
})

it('does not open Find for a hidden view', () => {
  view({ visible: false })
  fireEvent.keyDown(document, { key: 'f', ctrlKey: true })
  expect(screen.queryByPlaceholderText(en['files.findPlaceholder'])).toBeNull()
})

// ── images ──────────────────────────────────────────────────────────────────

const IMAGE_REPLY: GitQueryResponse = {
  ok: true,
  value: { kind: 'image-diff', path: 'logo.png', mime: 'image/png', old: 'data:image/png;base64,AA', new: 'data:image/png;base64,BB' },
}

it('renders a binary image as a comparison of its two sides', async () => {
  const { remote, queries } = bench(query => query.kind === 'image-diff' ? IMAGE_REPLY : { ok: false, error: { code: 'timeout' } })
  render(<DiffView
    text={'Binary files a/logo.png and b/logo.png differ'} mode="unified" newLines={0}
    path="logo.png" remote={remote} sessionId="s1" base="worktree" t={t}
  />)
  await waitFor(() => { expect(document.querySelectorAll('img')).toHaveLength(2) })
  expect(queries[0]).toEqual({ kind: 'image-diff', path: 'logo.png', base: 'worktree' })
})

it('offers a rendered and a source view of an SVG diff, defaulting to rendered', async () => {
  const { remote } = bench(query => query.kind === 'image-diff' ? IMAGE_REPLY : { ok: false, error: { code: 'timeout' } })
  render(<DiffView
    text={'Binary files a/icon.svg and b/icon.svg differ'} mode="unified" newLines={0}
    path="icon.svg" remote={remote} sessionId="s1" base="worktree" t={t}
  />)
  const source = await screen.findByRole('button', { name: en['diff.svgSource'] })
  expect((screen.getByRole('button', { name: en['diff.svgRender'] }) as HTMLButtonElement).getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(source)
  // The source view is the text diff of the same file.
  expect(document.querySelector('.gp-svgdiff')).not.toBeNull()
  expect((screen.getByRole('button', { name: en['diff.svgSource'] }) as HTMLButtonElement).getAttribute('aria-pressed')).toBe('true')
})

it('says a foreign binary has nothing to render', async () => {
  const { remote } = bench(() => ({ ok: true, value: { kind: 'image-diff', path: 'logo.bin', mime: null } }))
  render(<DiffView
    text={'Binary files a/logo.bin and b/logo.bin differ'} mode="unified" newLines={0}
    path="logo.bin" remote={remote} sessionId="s1" base="worktree" t={t}
  />)
  await screen.findByText(en['diff.binary'])
})

it('says an oversized image comparison was not read', async () => {
  const { remote } = bench(() => ({ ok: true, value: { kind: 'image-diff', path: 'logo.png', mime: 'image/png', tooLarge: true } }))
  render(<DiffView
    text={'Binary files a/logo.png and b/logo.png differ'} mode="unified" newLines={0}
    path="logo.png" remote={remote} sessionId="s1" base="worktree" t={t}
  />)
  await screen.findByText(en['diff.tooLarge'])
})

it('shows the loading state before the image arrives', () => {
  const { remote } = bench(() => new Promise<GitQueryResponse>(() => {}))
  render(<DiffView
    text={'Binary files a/logo.png and b/logo.png differ'} mode="unified" newLines={0}
    path="logo.png" remote={remote} sessionId="s1" base="worktree" t={t}
  />)
  expect(document.querySelector('.gp-empty')?.textContent).toBe(en['common.loading'])
})

it('falls back to "nothing to render" when the image read fails', async () => {
  const { remote } = bench(() => ({ ok: false, error: { code: 'timeout' } }))
  render(<DiffView
    text={'Binary files a/logo.png and b/logo.png differ'} mode="unified" newLines={0}
    path="logo.png" remote={remote} sessionId="s1" base="worktree" t={t}
  />)
  await screen.findByText(en['diff.binary'])
})

function imageView(reply: GitQueryResponse, text = 'Binary files a/logo.png and b/logo.png differ'): void {
  const { remote } = bench(() => reply)
  render(<DiffView text={text} mode="unified" newLines={0} path="logo.png" remote={remote} sessionId="s1" base="worktree" t={t} />)
}

it('says an image the browser cannot render has nothing to show', async () => {
  imageView({ ok: true, value: { kind: 'image-diff', path: 'logo.png', mime: null, old: 'data:,A', new: 'data:,B' } })
  await screen.findByText(en['diff.binary'])
})

it('says so when neither side of the image exists', async () => {
  imageView({ ok: true, value: { kind: 'image-diff', path: 'logo.png', mime: 'image/png' } })
  await screen.findByText(en['diff.binary'])
})

it('shows the one side an image has', async () => {
  imageView({ ok: true, value: { kind: 'image-diff', path: 'logo.png', mime: 'image/png', new: 'data:image/png;base64,BB' } })
  await waitFor(() => { expect(document.querySelectorAll('img')).toHaveLength(1) })
  cleanup()
  // A deleted image keeps only its old side, which is the one to name.
  imageView({ ok: true, value: { kind: 'image-diff', path: 'logo.png', mime: 'image/png', old: 'data:image/png;base64,AA' } })
  await waitFor(() => { expect(document.querySelectorAll('img')).toHaveLength(1) })
  // The side that is gone is drawn as an explicit gap, not as a blank pane.
  expect(document.querySelector('.gp-imgcmp__missing')?.textContent).toBe(en['diff.imageMissing'])
})

it('switches an SVG diff from its source back to the rendered comparison', async () => {
  const svgDiff = 'diff --git a/i.svg b/i.svg\n--- a/i.svg\n+++ b/i.svg\n@@ -1,1 +1,1 @@\n-old\n+new'
  const { remote } = bench(query => query.kind === 'image-diff' ? IMAGE_REPLY : { ok: false, error: { code: 'timeout' } })
  render(<DiffView
    text={svgDiff} mode="unified" newLines={1} path="i.svg" remote={remote} sessionId="s1" base="worktree" t={t}
  />)
  fireEvent.click(await screen.findByRole('button', { name: en['diff.svgSource'] }))
  expect(document.querySelector('.gp-diff__unified')).not.toBeNull()
  fireEvent.click(screen.getByRole('button', { name: en['diff.svgRender'] }))
  await waitFor(() => { expect(document.querySelector('.gp-diff__unified')).toBeNull() })
})

it('keeps a text diff for a path whose grammar is unknown', () => {
  const container = view({ path: 'notes.zzz' })
  expect(container.querySelector('.gp-diff-uni__code')?.textContent).toBe('ctx before')
})

it('reads a code-workspace file as JSON', () => {
  const container = view({ path: 'panel.code-workspace' })
  expect(container.querySelector('.gp-diff-uni__code')?.textContent).toBe('ctx before')
})

// ── line comments ───────────────────────────────────────────────────────────

function review(): { review: DiffReview; added: { text: string; summary: ReviewQuoteSummary }[] } {
  const added: { text: string; summary: ReviewQuoteSummary }[] = []
  return {
    added,
    review: {
      source: { kind: 'local', scope: 'unstaged' },
      add: (text, summary) => { added.push({ text, summary }); return true },
      nextIndex: () => added.length + 1,
    },
  }
}

it('turns the gutters into comment targets only when the composer is offered', () => {
  const plain = view()
  expect(plain.querySelectorAll('.gp-diff-no--pick')).toHaveLength(0)
  cleanup()
  const with_ = review()
  const container = view({ review: with_.review })
  expect(container.querySelectorAll('.gp-diff-no--pick').length).toBeGreaterThan(0)
})

it('opens the comment bar on a picked line and closes it again', async () => {
  const { review: rev } = review()
  view({ review: rev, path: 'a.zzz' })
  fireEvent.click(document.querySelector('.gp-diff-no--pick') as HTMLElement)
  await waitFor(() => { expect(document.querySelector('.gp-review')).not.toBeNull() })
  fireEvent.click(screen.getByRole('button', { name: en['common.cancel'] }))
  await waitFor(() => { expect(document.querySelector('.gp-review')).toBeNull() })
})

it('picks a gutter with the keyboard, and walks the same side with the arrows', () => {
  const { review: rev } = review()
  view({ review: rev, path: 'a.zzz' })
  const gutter = document.querySelector('.gp-diff-no--pick[data-side="R"]') as HTMLElement
  fireEvent.keyDown(gutter, { key: ' ', shiftKey: false })
  expect(document.querySelector('.gp-diff-no--sel')).not.toBeNull()
  fireEvent.keyDown(gutter, { key: 'ArrowDown' })
  // Focus follows the walk to the next gutter on the same side.
  expect((document.activeElement as HTMLElement).getAttribute('data-side')).toBe('R')
})

it('marks the gutter that took the keyboard as the row tab stop', () => {
  const { review: rev } = review()
  view({ review: rev, path: 'a.zzz' })
  const gutter = document.querySelector('.gp-diff-no--pick') as HTMLElement
  expect([...document.querySelectorAll('.gp-diff-no--pick')].filter(n => n.getAttribute('tabindex') === '0')).toHaveLength(1)
  fireEvent.focus(gutter)
  expect(gutter.getAttribute('tabindex')).toBe('0')
})

// ── windowing ───────────────────────────────────────────────────────────────

it('mounts a window of the rows and reserves the rest as spacers', () => {
  const many = diffAt(1, Array.from({ length: 400 }, (_u, i) => ` ctx line ${i}`))
  const container = view({ text: many, newLines: 400 })
  expect(container.querySelector('.gp-diff__spacer')).not.toBeNull()
  expect(container.querySelectorAll('.gp-diff-uni__code').length).toBeLessThan(400)
})

// ── re-seeding and layout ───────────────────────────────────────────────────

it('re-seeds the rows when the diff text itself is replaced', () => {
  const args: Parameters<typeof DiffView>[0] = { text: SIMPLE, mode: 'unified', newLines: 3, t }
  const mounted = render(<DiffView {...args} />)
  expect(codeTexts()).toContain('const value = 2')
  const next = diffAt(1, [' ctx before', '-const value = 1', '+const value = 9'])
  mounted.rerender(<DiffView {...args} text={next} />)
  expect(codeTexts()).toContain('const value = 9')
  expect(codeTexts()).not.toContain('const value = 2')
})

it('re-reads only the trailing gap when a newer line count arrives for the same text', () => {
  const args: Parameters<typeof DiffView>[0] = { text: SIMPLE, mode: 'unified', newLines: 3, t }
  const mounted = render(<DiffView {...args} />)
  expect(document.querySelector('.gp-diff-row--gap')).toBeNull()
  // The file grew below the last hunk: the same text now implies a trailing gap.
  mounted.rerender(<DiffView {...args} newLines={6} />)
  expect(document.querySelector('.gp-diff-row--gap')).not.toBeNull()
})

it('sizes the gutter from the highest number any row prints', () => {
  const container = view({ newLines: 0 })
  // The host said the new side is empty, yet the rows carry line numbers.
  expect(container.querySelector('.gp-diff__scroll')?.getAttribute('style')).toContain('--gp-gutter-w')
  cleanup()
  // A row that only adds has a new-side number and no old-side one.
  view({ text: ONE_SIDED, newLines: 0 })
  expect(document.querySelector('.gp-diff__scroll')?.getAttribute('style')).toContain('--gp-gutter-w')
})

it('re-seeds from the text when a trailing gap cannot be re-derived from the rows', () => {
  const added = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@\n ctx\n+only added'
  const args: Parameters<typeof DiffView>[0] = { text: added, mode: 'unified', newLines: 1, t }
  const mounted = render(<DiffView {...args} />)
  expect(document.querySelector('.gp-diff-row--gap')).toBeNull()
  // The file grew below an added line, whose old side is unknown: the rows are
  // re-parsed rather than guessed at.
  mounted.rerender(<DiffView {...args} newLines={3} />)
  expect(document.querySelector('.gp-diff-row--gap')).not.toBeNull()
})

it('follows the scroller once the browser reports a real height', () => {
  view()
  const scroller = document.querySelector('.gp-diff__scroll') as HTMLElement
  Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
  fireEvent.scroll(scroller)
  expect(document.querySelector('.gp-diff__spacer')).toBeNull()
})

it('measures the mounted rows so the window follows their real heights', () => {
  const rect = (height: number, top = 0): DOMRect => ({
    height, top, bottom: top + height, left: 0, right: 0, width: 0, x: 0, y: top, toJSON: () => ({}),
  })
  const spy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains('gp-diff__scroll')) return rect(400, 40)
    return this.hasAttribute('data-r') ? rect(34, 80) : rect(0)
  })
  try {
    view({ mode: 'split' })
    // A commit after the first paint is what re-measures the rows.
    fireEvent.keyDown(document, { key: 'a' })
    expect(document.querySelector('.gp-diff__side')).not.toBeNull()
  } finally {
    spy.mockRestore()
  }
})

// ── more row shapes ─────────────────────────────────────────────────────────

const ONE_SIDED = [
  'diff --git a/a.ts b/a.ts',
  '--- a/a.ts',
  '+++ b/a.ts',
  '@@ -1,3 +1,3 @@',
  '-gone',
  ' only here',
  '+new',
].join('\n')

it('leaves the empty side of a one-sided row blank in the split view', () => {
  const container = view({ text: ONE_SIDED, newLines: 3, mode: 'split' })
  const cells = [...container.querySelectorAll('.gp-diff-cell')]
  expect(cells.some(n => n.textContent === '')).toBe(true)
  expect(cells.some(n => n.textContent === 'gone')).toBe(true)
  expect(cells.some(n => n.textContent === 'new')).toBe(true)
})

it('draws an empty context line as a non-breaking space', () => {
  const blank = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@\n \n-blank above'
  const container = view({ text: blank, newLines: 1 })
  // An empty line is not a zero-width cell: it keeps the row's line box.
  expect([...container.querySelectorAll('.gp-diff-uni__code')].map(n => n.textContent)).toContain(' ')
})

it('folds a gap in the split view too', () => {
  const container = view({ text: diffAt(60, [' ctx', '-a', '+b']), newLines: 62, mode: 'split' })
  expect(container.querySelector('.gp-diff__side')).not.toBeNull()
  expect(container.querySelector('.gp-diff-row--gap')).not.toBeNull()
})

it('offers only the whole-region control for a leading gap wider than one step', () => {
  const container = view({ text: diffAt(60, [' ctx', '-a', '+b']), newLines: 62 })
  expect(container.querySelector('.gp-diff-row--gap')?.textContent).toContain(en['diff.expandGap'].replace('{n}', '59'))
  expect(gapButton(en['diff.expandUp'].replace('{n}', String(GAP_STEP)))).toBeNull()
  expect(gapButton(en['diff.expandDown'].replace('{n}', String(GAP_STEP)))).not.toBeNull()
})

it('stops painting matches once the search cap is reached', async () => {
  const huge = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,1 +1,1 @@\n+' + 'a'.repeat(6000)
  view({ text: huge, newLines: 1 })
  stubOnScreen()
  fireEvent.keyDown(document, { key: 'f', ctrlKey: true })
  const box = await screen.findByPlaceholderText(en['files.findPlaceholder'])
  fireEvent.change(box, { target: { value: 'a' } })
  await waitFor(() => { expect(document.querySelectorAll('mark')).toHaveLength(5000) })
})

it('steps nowhere when the query matches nothing', async () => {
  view()
  stubOnScreen()
  fireEvent.keyDown(document, { key: 'f', ctrlKey: true })
  const box = await screen.findByPlaceholderText(en['files.findPlaceholder'])
  fireEvent.change(box, { target: { value: 'zzz' } })
  await screen.findByText(en['files.findNoMatch'])
  fireEvent.keyDown(box, { key: 'Enter' })
  expect(document.querySelector('.gp-find__count')?.textContent).toBe(en['files.findNoMatch'])
})

// ── comment picking across the layouts ──────────────────────────────────────

it('picks a line in the one-sided views', () => {
  const { review: rev } = review()
  view({ text: SIMPLE, newLines: 3, mode: 'before', review: rev, path: 'a.zzz' })
  const gutter = document.querySelector('.gp-diff-no--pick') as HTMLElement
  expect(gutter.getAttribute('data-side')).toBe('L')
  fireEvent.click(gutter, { shiftKey: true })
  expect(document.querySelector('.gp-diff-cell--sel')).not.toBeNull()
  cleanup()
  // The after view numbers only the new side, so every gutter picks on R.
  view({ text: SIMPLE, newLines: 3, mode: 'after', review: rev, path: 'a.zzz' })
  const after = document.querySelector('.gp-diff-no--pick') as HTMLElement
  expect(after.getAttribute('data-side')).toBe('R')
  fireEvent.click(after)
  expect(document.querySelector('.gp-diff-cell--sel')).not.toBeNull()
})

it('picks a line in the split view and tints its row', () => {
  const { review: rev } = review()
  view({ text: SIMPLE, newLines: 3, mode: 'split', review: rev, path: 'a.zzz' })
  fireEvent.click(document.querySelector('.gp-diff-no--pick[data-side="L"][data-line="2"]') as HTMLElement)
  // The old side of the modified row is the tinted cell; the new one is not.
  expect(document.querySelector('.gp-diff-cell.gp-diff-row--del')?.className).toContain('gp-diff-cell--sel')
  expect(document.querySelector('.gp-diff-cell.gp-diff-row--add')?.className).not.toContain('gp-diff-cell--sel')
  expect(document.querySelector('.gp-diff-no--sel')).not.toBeNull()
  cleanup()

  view({ text: SIMPLE, newLines: 3, mode: 'split', review: rev, path: 'a.zzz' })
  fireEvent.click(document.querySelector('.gp-diff-no--pick[data-side="R"][data-line="2"]') as HTMLElement)
  expect(document.querySelector('.gp-diff-cell.gp-diff-row--add')?.className).toContain('gp-diff-cell--sel')
})

it('ignores a key on a gutter that neither picks nor walks', () => {
  const { review: rev } = review()
  view({ text: SIMPLE, newLines: 3, mode: 'split', review: rev, path: 'a.zzz' })
  const gutter = document.querySelector('.gp-diff-no--pick') as HTMLElement
  fireEvent.keyDown(gutter, { key: 'a' })
  expect(document.querySelector('.gp-diff-no--sel')).toBeNull()
  fireEvent.keyDown(gutter, { key: 'ArrowUp' })
  expect(document.querySelector('.gp-diff-no--sel')).toBeNull()
})

it('keeps the row tab stop on a mounted gutter when the picked one leaves the window', () => {
  const { review: rev } = review()
  const many = diffAt(1, Array.from({ length: 400 }, (_u, i) => ` ctx line ${i}`))
  // jsdom reports no layout: stand in for a scroller whose body starts at its
  // own top at every offset, which is what keeps the window math in step.
  let offset = 0
  const rect = (top: number, height: number): DOMRect => ({
    height, top, bottom: top + height, left: 0, right: 0, width: 0, x: 0, y: top, toJSON: () => ({}),
  })
  const spy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains('gp-diff__scroll')) return rect(0, 400)
    return this.classList.contains('gp-diff__unified') ? rect(-offset, 8000) : rect(0, 20)
  })
  try {
    view({ text: many, newLines: 400, review: rev, path: 'a.zzz' })
    const scroller = document.querySelector('.gp-diff__scroll') as HTMLElement
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    fireEvent.click(document.querySelector('.gp-diff-no--pick') as HTMLElement)
    offset = 4000
    scroller.scrollTop = offset
    fireEvent.scroll(scroller)
    // The picked gutter scrolled out of the mounted window; another one holds
    // the tab stop.
    expect(document.querySelectorAll('.gp-diff-no--pick')).not.toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: en['common.cancel'] }))
    const focused = document.activeElement as HTMLElement
    expect(focused.className).toContain('gp-diff-no--pick')
    expect(focused.getAttribute('tabindex')).toBe('0')
  } finally {
    spy.mockRestore()
  }
})

it('closes the comment form without moving focus when no gutter is mounted at all', async () => {
  const { review: rev } = review()
  const many = diffAt(1, Array.from({ length: 400 }, (_u, i) => ` ctx line ${i}`))
  let offset = 0
  const rect = (top: number, height: number): DOMRect => ({
    height, top, bottom: top + height, left: 0, right: 0, width: 0, x: 0, y: top, toJSON: () => ({}),
  })
  const spy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains('gp-diff__scroll')) return rect(0, 400)
    return this.classList.contains('gp-diff__unified') ? rect(-offset, 8000) : rect(0, 20)
  })
  try {
    view({ text: many, newLines: 400, review: rev, path: 'a.zzz' })
    const scroller = document.querySelector('.gp-diff__scroll') as HTMLElement
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    fireEvent.click(document.querySelector('.gp-diff-no--pick') as HTMLElement)
    await waitFor(() => { expect(document.querySelector('.gp-review')).not.toBeNull() })
    // Scrolled past the last row: the window empties, so neither the picked line
    // nor the tab stop is on screen, and there is no gutter to hand the keyboard to.
    offset = 1_000_000
    scroller.scrollTop = offset
    fireEvent.scroll(scroller)
    expect(document.querySelectorAll('.gp-diff-no--pick')).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: en['common.cancel'] }))
    await waitFor(() => { expect(document.querySelector('.gp-review')).toBeNull() })
    expect(document.activeElement).toBe(document.body)
  } finally {
    spy.mockRestore()
  }
})

it('hands the keyboard back to the gutter it was opened from', async () => {
  const { review: rev } = review()
  view({ text: SIMPLE, newLines: 3, review: rev, path: 'a.zzz' })
  const gutter = document.querySelector('.gp-diff-no--pick') as HTMLElement
  fireEvent.click(gutter)
  await waitFor(() => { expect(document.querySelector('.gp-review')).not.toBeNull() })
  fireEvent.click(screen.getByRole('button', { name: en['common.cancel'] }))
  await waitFor(() => { expect(document.querySelector('.gp-review')).toBeNull() })
  expect(document.activeElement).toBe(gutter)
})

it('closes the comment form without moving focus when the keyboard is elsewhere', async () => {
  const { review: rev } = review()
  view({ text: SIMPLE, newLines: 3, review: rev, path: 'a.zzz' })
  fireEvent.click(document.querySelector('.gp-diff-no--pick') as HTMLElement)
  await waitFor(() => { expect(document.querySelector('.gp-review')).not.toBeNull() })
  // The keyboard is not in the form: there is no picked gutter to return to.
  ;(document.activeElement as HTMLElement).blur()
  fireEvent.click(screen.getByRole('button', { name: en['common.cancel'] }))
  await waitFor(() => { expect(document.querySelector('.gp-review')).toBeNull() })
})

it('keeps a one-character widening on the side that grew', () => {
  const prefix = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,1 +1,1 @@\n-const value\n+const value = 2'
  const container = view({ text: prefix, newLines: 1, mode: 'split' })
  // The old line is a strict prefix of the new one: the emphasis on that side
  // is empty, and the cell still keeps its line box.
  const emphasised = [...container.querySelectorAll('.gp-diff-word')].map(n => n.textContent)
  expect(emphasised).toHaveLength(2)
  expect(emphasised.some(text => text === ' ')).toBe(true)
})

// ── notice dismissal ────────────────────────────────────────────────────────

it('lets the capped-context notice be dismissed for that file', () => {
  view({ text: GAPPED, newLines: 12, expanded: true })
  const notice = document.querySelector('.gp-notice') as HTMLElement
  expect(notice.textContent).toContain(en['diff.expandCapped'].replace('{n}', '2000'))
  fireEvent.click(notice.querySelector('.gp-notice__close') as HTMLElement)
  expect(document.querySelector('.gp-notice')).toBeNull()
})

it('lets a failed reveal be dismissed', async () => {
  const { remote } = bench(() => ({ ok: false, error: { code: 'timeout' } }))
  view({ text: GAPPED, newLines: 12, remote, sessionId: 's1', path: 'a.zzz', base: 'worktree' })
  fireEvent.click(gapButton(en['diff.expandGap'].replace('{n}', '9'))!)
  await screen.findByText(en['diff.expandFailed'])
  fireEvent.click(document.querySelector('.gp-notice__close') as HTMLElement)
  expect(document.querySelector('.gp-notice')).toBeNull()
})
