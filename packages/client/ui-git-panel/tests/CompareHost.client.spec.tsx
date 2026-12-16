// @vitest-environment jsdom
/**
 * The host behind 「比较」 and 「文件历史」: which query the request turns into,
 * the paging of the revision list, and the comparison overlay the pick raises.
 * Asserted on the queries the host sends, the rows the operator picks from, and
 * the diff that replaces them.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, type RenderResult } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { CompareHost, REVISION_PAGE, type CompareRequest } from '../src/client/compare-host.tsx'
import type { GitPanelRemote } from '../src/client/rpc.ts'
import { DIFF_EXPAND_CONTEXT } from '../src/client/types.ts'
import type { GitBranch, GitQuery, GitQueryRequest, GitQueryResponse } from '../src/client/types.ts'
import { en } from '../src/client/locales.ts'
import type { GitKey } from '../src/client/locales.ts'

afterEach(cleanup)

const t = (key: GitKey, params?: Record<string, string | number>): string => {
  const template = en[key]
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (whole, name: string) =>
    params[name] === undefined ? whole : String(params[name]))
}

function ref(name: string, hash = 'aaaaaaa'): GitBranch {
  return { name, shortHash: hash, ref: `refs/heads/${name}` }
}

function commit(subject: string, index: number) {
  return {
    hash: String(index).repeat(40).slice(0, 40),
    shortHash: `h${index}`,
    subject,
    author: 'Ada',
    dateIso: new Date().toISOString(),
    refs: [],
    parents: [],
  }
}

const DIFF_TEXT = [
  'diff --git a/a.ts b/a.ts',
  '--- a/a.ts',
  '+++ b/a.ts',
  '@@ -1,2 +1,2 @@',
  ' context',
  '-old',
  '+new',
].join('\n')

interface Bench {
  readonly remote: GitPanelRemote
  readonly queries: GitQuery[]
  readonly onClose: () => void
}

function bench(handler: (query: GitQuery) => GitQueryResponse): Bench {
  const queries: GitQuery[] = []
  const onClose = vi.fn<() => void>()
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
  return { remote, queries, onClose }
}

function request(overrides: Partial<CompareRequest> = {}): CompareRequest {
  return { mode: 'ref', path: 'a.ts', repo: '/work/repo', sessionId: 's1', ...overrides }
}

function mount(b: Bench, overrides: Partial<Parameters<typeof CompareHost>[0]> = {}): RenderResult {
  return render(<CompareHost
    remote={b.remote} sessionId="s1" request={request()} compact={false} defaultDiffView="unified"
    onClose={b.onClose} t={t} {...overrides}
  />)
}

const BRANCHES_REPLY: GitQueryResponse = {
  ok: true,
  value: { kind: 'branches', current: null, defaultBranch: null, local: [ref('trunk')], remote: [] },
}
const TAGS_REPLY: GitQueryResponse = { ok: true, value: { kind: 'tags', tags: [] } }

function page(count: number, total: number, from = 0): GitQueryResponse {
  return { ok: true, value: { kind: 'history', commits: Array.from({ length: count }, (_u, i) => commit(`c${from + i}`, from + i)), total } }
}

/**
 * A remote whose replies land only when the test hands them over, so a request
 * can be superseded while its answer is still in flight. `undefined` leaves a
 * query hanging.
 */
function staged(): Bench & { answer: (index: number, reply: GitQueryResponse) => void; asked: () => number } {
  const queries: GitQuery[] = []
  const waiters: ((reply: GitQueryResponse) => void)[] = []
  const onClose = vi.fn()
  const remote: GitPanelRemote = {
    snapshot: async () => ({ ok: false, error: { code: 'cwd-unavailable', sessionId: '' } }),
    run: async () => ({ ok: false, error: { code: 'timeout' } }),
    suggest: async () => ({ ok: false, error: { code: 'timeout' } }),
    version: async () => ({ ok: false, error: { code: 'timeout' } }),
    openFile: async () => ({ ok: false, error: { code: 'timeout' } }),
    writeFile: async () => ({ ok: false, error: { code: 'timeout' } }),
    query: (request: GitQueryRequest) => new Promise<GitQueryResponse>((resolve) => {
      queries.push(request.query)
      waiters.push(resolve)
    }),
  }
  return { remote, queries, onClose, asked: () => waiters.length, answer: (index, reply) => { waiters[index]?.(reply) } }
}

/** One local branch, no tags, a readable file and a two-line diff. */
function overlayBench(): Bench {
  return bench((query) => {
    if (query.kind === 'branches') return BRANCHES_REPLY
    if (query.kind === 'tags') return TAGS_REPLY
    if (query.kind === 'file-version') return { ok: true, value: { kind: 'file-version', path: 'a.ts', variant: 'text', content: 'file body' } }
    return { ok: true, value: { kind: 'diff', path: 'a.ts', text: DIFF_TEXT, newLines: 2 } }
  })
}

it('reads the branches and tags for a ref comparison, in one round trip each', async () => {
  const b = bench(query => query.kind === 'branches'
    ? { ok: true, value: { kind: 'branches', current: 'trunk', defaultBranch: null, local: [ref('trunk'), ref('feature')], remote: [ref('origin/trunk')] } }
    : { ok: true, value: { kind: 'tags', tags: [ref('v1')] } })
  mount(b)
  await screen.findByRole('option', { name: /^trunk/ })
  expect(b.queries).toEqual([{ kind: 'branches' }, { kind: 'tags' }])
  expect(screen.getByRole('dialog', { name: en['menu.compareTitle'] })).toBeTruthy()
  expect(screen.getAllByRole('option')).toHaveLength(4)
})

it('reports a failure when either half of the ref read fails', async () => {
  const b = bench(query => query.kind === 'branches'
    ? { ok: true, value: { kind: 'branches', current: null, defaultBranch: null, local: [ref('trunk')], remote: [] } }
    : { ok: false, error: { code: 'timeout' } })
  mount(b)
  await screen.findByText(en['menu.compareFailed'])
  expect(screen.queryByRole('option')).toBeNull()
})

it('reads this file\'s commits on HEAD for a revision comparison', async () => {
  const b = bench(() => ({ ok: true, value: { kind: 'history', commits: [commit('Fix the bug', 1)], total: 1 } }))
  mount(b, { request: request({ mode: 'revision' }) })
  await screen.findByRole('option', { name: /Fix the bug/ })
  expect(b.queries).toEqual([{ kind: 'history', limit: REVISION_PAGE, skip: 0, ref: 'HEAD', exactPath: 'a.ts' }])
  expect(screen.getByRole('dialog', { name: en['menu.revisionsTitle'] })).toBeTruthy()
  // The whole history fits in the first page: no "load more".
  expect(document.querySelector('.gp-compare__more')).toBeNull()
})

it('reports a failure when the history read fails', async () => {
  const b = bench(() => ({ ok: false, error: { code: 'timeout' } }))
  mount(b, { request: request({ mode: 'revision' }) })
  await screen.findByText(en['menu.revisionsFailed'])
})

it('offers a full page of commits to load more of a bounded history', async () => {
  const b = bench(query => query.kind === 'history' && query.skip === 0
    ? { ok: true, value: { kind: 'history', commits: Array.from({ length: REVISION_PAGE }, (_u, i) => commit(`c${i}`, i)), total: 120 } }
    : { ok: true, value: { kind: 'history', commits: [commit('older', 99)], total: 120 } })
  mount(b, { request: request({ mode: 'revision' }) })
  fireEvent.click(await screen.findByRole('button', { name: en['common.loadMore'] }))
  await waitFor(() => { expect(b.queries).toHaveLength(2) })
  // The appended page is only reachable through the filter: the list mounts the
  // rows the viewport reaches, and row 50 is far outside it.
  fireEvent.input(screen.getByRole('combobox'), { target: { value: 'older' } })
  await screen.findByRole('option', { name: /older/ })
  expect(b.queries[1]).toEqual({ kind: 'history', limit: REVISION_PAGE, skip: REVISION_PAGE, ref: 'HEAD', exactPath: 'a.ts' })
  // A short page ended the walk, so the control is gone again.
  await waitFor(() => { expect(document.querySelector('.gp-compare__more')).toBeNull() })
})

it('stops offering more once the count is met', async () => {
  const b = bench(query => query.kind === 'history' && query.skip === 0
    ? { ok: true, value: { kind: 'history', commits: Array.from({ length: REVISION_PAGE }, (_u, i) => commit(`c${i}`, i)), total: 120 } }
    // A short page means the history ended here, whatever the total said.
    : { ok: true, value: { kind: 'history', commits: [commit('last', 99)], total: 120 } })
  mount(b, { request: request({ mode: 'revision' }) })
  fireEvent.click(await screen.findByRole('button', { name: en['common.loadMore'] }))
  await waitFor(() => { expect(document.querySelector('.gp-compare__more')).toBeNull() })
})

it('treats an unknown total as "keep loading while a full page comes back"', async () => {
  const b = bench(query => query.kind === 'history' && query.skip === 0
    ? { ok: true, value: { kind: 'history', commits: Array.from({ length: REVISION_PAGE }, (_u, i) => commit(`c${i}`, i)), total: -1 } }
    : { ok: true, value: { kind: 'history', commits: [commit('older', 99)], total: -1 } })
  mount(b, { request: request({ mode: 'revision' }) })
  fireEvent.click(await screen.findByRole('button', { name: en['common.loadMore'] }))
  // The second page was short, so the walk stopped.
  await waitFor(() => { expect(document.querySelector('.gp-compare__more')).toBeNull() })
})

it('reports a failed page instead of appending nothing', async () => {
  const b = bench(query => query.kind === 'history' && query.skip === 0
    ? { ok: true, value: { kind: 'history', commits: Array.from({ length: REVISION_PAGE }, (_u, i) => commit(`c${i}`, i)), total: 120 } }
    : { ok: false, error: { code: 'timeout' } })
  mount(b, { request: request({ mode: 'revision' }) })
  fireEvent.click(await screen.findByRole('button', { name: en['common.loadMore'] }))
  await waitFor(() => { expect(b.queries).toHaveLength(2) })
  // A failed page appends nothing: the rows already read stay on screen.
  expect(screen.queryByRole('option', { name: /older/ })).toBeNull()
  expect(screen.getAllByRole('option').length).toBeGreaterThan(0)
})

it('compares the picked ref against the work tree', async () => {
  const b = bench((query) => {
    if (query.kind === 'branches') return { ok: true, value: { kind: 'branches', current: 'trunk', defaultBranch: null, local: [ref('trunk'), ref('feature')], remote: [] } }
    if (query.kind === 'tags') return { ok: true, value: { kind: 'tags', tags: [] } }
    return { ok: true, value: { kind: 'diff', path: 'a.ts', text: DIFF_TEXT, newLines: 2 } }
  })
  mount(b)
  fireEvent.click(await screen.findByRole('option', { name: /^feature/ }))
  expect(b.queries[2]).toEqual({ kind: 'diff', path: 'a.ts', base: 'rev', rev: 'refs/heads/feature' })
  // The picked ref names the old side in the overlay bar.
  await waitFor(() => { expect(document.querySelector('.gp-modal__hash')?.textContent).toBe('feature') })
  expect(document.querySelector('.gp-diff__unified')).not.toBeNull()
})

it('opens the overlay in the panel\'s layout, folding split away on a compact panel', async () => {
  const b = bench((query) => {
    if (query.kind === 'branches') return { ok: true, value: { kind: 'branches', current: null, defaultBranch: null, local: [ref('trunk')], remote: [] } }
    if (query.kind === 'tags') return { ok: true, value: { kind: 'tags', tags: [] } }
    return { ok: true, value: { kind: 'diff', path: 'a.ts', text: DIFF_TEXT, newLines: 2 } }
  })
  mount(b, { compact: true, defaultDiffView: 'split' })
  fireEvent.click((await screen.findAllByRole('option'))[0]!)
  await waitFor(() => { expect(document.querySelector('.gp-diff__unified')).not.toBeNull() })
  expect(document.querySelector('.gp-diff__side')).toBeNull()
})

it('keeps the split layout the panel asked for when there is room', async () => {
  const b = bench((query) => {
    if (query.kind === 'branches') return { ok: true, value: { kind: 'branches', current: null, defaultBranch: null, local: [ref('trunk')], remote: [] } }
    if (query.kind === 'tags') return { ok: true, value: { kind: 'tags', tags: [] } }
    return { ok: true, value: { kind: 'diff', path: 'a.ts', text: DIFF_TEXT, newLines: 2 } }
  })
  mount(b, { defaultDiffView: 'split' })
  fireEvent.click((await screen.findAllByRole('option'))[0]!)
  await waitFor(() => { expect(document.querySelector('.gp-diff__side')).not.toBeNull() })
})

it('reports a failed comparison without losing the picker beneath it', async () => {
  const b = bench((query) => {
    if (query.kind === 'branches') return { ok: true, value: { kind: 'branches', current: null, defaultBranch: null, local: [ref('trunk')], remote: [] } }
    if (query.kind === 'tags') return { ok: true, value: { kind: 'tags', tags: [] } }
    return { ok: false, error: { code: 'timeout' } }
  })
  mount(b)
  fireEvent.click((await screen.findAllByRole('option'))[0]!)
  await screen.findByText(en['overview.diffFailed'])
})

it('returns to the picker when the comparison is dismissed', async () => {
  const b = bench((query) => {
    if (query.kind === 'branches') return { ok: true, value: { kind: 'branches', current: null, defaultBranch: null, local: [ref('trunk')], remote: [] } }
    if (query.kind === 'tags') return { ok: true, value: { kind: 'tags', tags: [] } }
    return { ok: true, value: { kind: 'diff', path: 'a.ts', text: DIFF_TEXT, newLines: 2 } }
  })
  mount(b)
  fireEvent.click((await screen.findAllByRole('option'))[0]!)
  await waitFor(() => { expect(document.querySelector('.gp-diff__unified')).not.toBeNull() })
  await act(async () => { fireEvent.keyDown(document, { key: 'Escape' }) })
  await waitFor(() => { expect(document.querySelector('.gp-diff__unified')).toBeNull() })
  expect(screen.getAllByRole('option').length).toBeGreaterThan(0)
  expect(b.onClose).not.toHaveBeenCalled()
})

it('dismisses the picker itself through the panel', async () => {
  const b = bench(query => query.kind === 'branches'
    ? { ok: true, value: { kind: 'branches', current: null, defaultBranch: null, local: [ref('trunk')], remote: [] } }
    : { ok: true, value: { kind: 'tags', tags: [] } })
  mount(b)
  await screen.findByRole('option', { name: /^trunk/ })
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(b.onClose).toHaveBeenCalledTimes(1)
})

it('hands the composer through to the comparison so its gutters can be commented on', async () => {
  const b = bench((query) => {
    if (query.kind === 'branches') return { ok: true, value: { kind: 'branches', current: null, defaultBranch: null, local: [ref('trunk')], remote: [] } }
    if (query.kind === 'tags') return { ok: true, value: { kind: 'tags', tags: [] } }
    return { ok: true, value: { kind: 'diff', path: 'a.ts', text: DIFF_TEXT, newLines: 2 } }
  })
  const nextIndex = vi.fn(() => 1)
  mount(b, { review: { nextIndex, add: () => true } })
  fireEvent.click((await screen.findAllByRole('option'))[0]!)
  await waitFor(() => { expect(document.querySelector('.gp-diff__unified')).not.toBeNull() })
  expect(document.querySelectorAll('.gp-diff-no--pick').length).toBeGreaterThan(0)
})

it('keeps loading while whole pages keep arriving, even with no total', async () => {
  const b = bench(query => query.kind === 'history' && query.skip === 0 ? page(REVISION_PAGE, 120) : page(REVISION_PAGE, -1, REVISION_PAGE))
  mount(b, { request: request({ mode: 'revision' }) })
  fireEvent.click(await screen.findByRole('button', { name: en['common.loadMore'] }))
  // A second full page from an unknown-length history: there is more to read.
  await waitFor(() => { expect(b.queries).toHaveLength(2) })
  fireEvent.input(screen.getByRole('combobox'), { target: { value: 'c99' } })
  await screen.findByRole('option', { name: /c99/ })
  expect(document.querySelector('.gp-compare__more')).not.toBeNull()
})

it('offers more while a known total still exceeds what has been read', async () => {
  const b = bench(query => query.kind === 'history' && query.skip === 0 ? page(REVISION_PAGE, 120) : page(REVISION_PAGE, 120, REVISION_PAGE))
  mount(b, { request: request({ mode: 'revision' }) })
  fireEvent.click(await screen.findByRole('button', { name: en['common.loadMore'] }))
  await waitFor(() => { expect(b.queries).toHaveLength(2) })
  fireEvent.input(screen.getByRole('combobox'), { target: { value: 'c99' } })
  await screen.findByRole('option', { name: /c99/ })
  expect(document.querySelector('.gp-compare__more')).not.toBeNull()
})

it('drops a comparison a newer request superseded', async () => {
  const b = staged()
  mount(b)
  await waitFor(() => { expect(b.asked()).toBe(2) })
  b.answer(0, BRANCHES_REPLY)
  b.answer(1, TAGS_REPLY)
  fireEvent.click(await screen.findByRole('option', { name: /^trunk/ }))
  await waitFor(() => { expect(b.asked()).toBe(3) })
  // The reader widens the context before the first read lands.
  fireEvent.click(screen.getByRole('button', { name: en['diff.expandAll'] }))
  await waitFor(() => { expect(b.asked()).toBe(4) })
  b.answer(2, { ok: true, value: { kind: 'diff', path: 'a.ts', text: DIFF_TEXT, newLines: 2 } })
  await act(async () => {})
  expect(document.querySelector('.gp-diff__unified')).toBeNull()
  b.answer(3, { ok: true, value: { kind: 'diff', path: 'a.ts', text: DIFF_TEXT.replace('+new', '+newer'), newLines: 2 } })
  await screen.findByText('newer')
})

it('keeps the filter box focused when the pointer presses "load more"', async () => {
  const b = bench(query => query.kind === 'history' && query.skip === 0 ? page(REVISION_PAGE, 120) : page(1, 120, REVISION_PAGE))
  mount(b, { request: request({ mode: 'revision' }) })
  const more = await screen.findByRole('button', { name: en['common.loadMore'] })
  screen.getByRole('combobox').focus()
  // The press must not pull focus out of the box, which is what the keys talk to.
  expect(fireEvent.mouseDown(more)).toBe(false)
  fireEvent.click(more)
  await waitFor(() => { expect(b.queries).toHaveLength(2) })
})

it('drops a ref reply a newer request superseded', async () => {
  const b = staged()
  const view = mount(b)
  await waitFor(() => { expect(b.asked()).toBe(2) })
  view.rerender(<CompareHost remote={b.remote} sessionId="s1" request={request({ path: 'b.ts' })} compact={false} defaultDiffView="unified" onClose={b.onClose} t={t} />)
  await waitFor(() => { expect(b.asked()).toBe(4) })
  // The first request's answers arrive after the panel moved on.
  b.answer(0, { ok: true, value: { kind: 'branches', current: null, defaultBranch: null, local: [ref('stale-ref')], remote: [] } })
  b.answer(1, TAGS_REPLY)
  await act(async () => {})
  expect(screen.queryByRole('option', { name: /stale-ref/ })).toBeNull()
  // The newer request's answers are the ones that paint.
  b.answer(2, { ok: true, value: { kind: 'branches', current: null, defaultBranch: null, local: [ref('fresh-ref')], remote: [] } })
  b.answer(3, TAGS_REPLY)
  await screen.findByRole('option', { name: /fresh-ref/ })
})

it('drops a revision page a newer request superseded', async () => {
  const b = staged()
  const view = mount(b, { request: request({ mode: 'revision' }) })
  await waitFor(() => { expect(b.asked()).toBe(1) })
  view.rerender(<CompareHost remote={b.remote} sessionId="s1" request={request({ mode: 'revision', path: 'b.ts' })} compact={false} defaultDiffView="unified" onClose={b.onClose} t={t} />)
  await waitFor(() => { expect(b.asked()).toBe(2) })
  b.answer(0, page(1, 1))
  await act(async () => {})
  expect(screen.queryByRole('option', { name: /c0/ })).toBeNull()
  b.answer(1, { ok: true, value: { kind: 'history', commits: [commit('Fresh', 7)], total: 1 } })
  await screen.findByRole('option', { name: /Fresh/ })
})

it('drops a loaded page a newer request superseded', async () => {
  const b = staged()
  const view = mount(b, { request: request({ mode: 'revision' }) })
  await waitFor(() => { expect(b.asked()).toBe(1) })
  b.answer(0, page(REVISION_PAGE, 120))
  fireEvent.click(await screen.findByRole('button', { name: en['common.loadMore'] }))
  await waitFor(() => { expect(b.asked()).toBe(2) })
  // The pane moves to another file before the page lands.
  view.rerender(<CompareHost remote={b.remote} sessionId="s1" request={request({ mode: 'revision', path: 'b.ts' })} compact={false} defaultDiffView="unified" onClose={b.onClose} t={t} />)
  await waitFor(() => { expect(b.asked()).toBe(3) })
  b.answer(1, page(REVISION_PAGE, 120, REVISION_PAGE))
  await act(async () => {})
  b.answer(2, { ok: true, value: { kind: 'history', commits: [commit('Second file', 8)], total: 1 } })
  await screen.findByRole('option', { name: /Second file/ })
})

it('switches the comparison to the read-only file view, and back when the case is dismissed', async () => {
  const b = overlayBench()
  mount(b)
  fireEvent.click(await screen.findByRole('option', { name: /^trunk/ }))
  await waitFor(() => { expect(document.querySelector('.gp-diff__unified')).not.toBeNull() })

  fireEvent.click(screen.getByRole('button', { name: en['diff.fileView'] }))
  await screen.findByText('file body')
  expect(b.queries.at(-1)).toEqual({ kind: 'file-version', path: 'a.ts', base: 'worktree' })

  fireEvent.click(screen.getByRole('button', { name: en['diff.backToDiff'] }))
  await waitFor(() => { expect(document.querySelector('.gp-diff__unified')).not.toBeNull() })
})

it('falls back to the diff when the pane moves to another file while the file view is open', async () => {
  const b = overlayBench()
  const view = mount(b)
  fireEvent.click(await screen.findByRole('option', { name: /^trunk/ }))
  fireEvent.click(await screen.findByRole('button', { name: en['diff.fileView'] }))
  await screen.findByText('file body')
  // The request is for another file now; the file view it opened belongs to the
  // old one and must not paint for the new.
  view.rerender(<CompareHost remote={b.remote} sessionId="s1" request={request({ path: 'b.ts' })} compact={false} defaultDiffView="unified" onClose={b.onClose} t={t} />)
  await waitFor(() => { expect(document.querySelector('.gp-diff__unified')).not.toBeNull() })
})

it('re-reads the comparison with wider context when the reader expands it', async () => {
  const b = overlayBench()
  mount(b)
  fireEvent.click(await screen.findByRole('option', { name: /^trunk/ }))
  fireEvent.click(await screen.findByRole('button', { name: en['diff.expandAll'] }))
  await waitFor(() => { expect(b.queries.at(-1)).toEqual({ kind: 'diff', path: 'a.ts', base: 'rev', rev: 'refs/heads/trunk', context: DIFF_EXPAND_CONTEXT }) })
  await screen.findByRole('button', { name: en['diff.collapse'] })
})

it('says so when the host truncated the comparison', async () => {
  const b = bench((query) => {
    if (query.kind === 'branches') return BRANCHES_REPLY
    if (query.kind === 'tags') return TAGS_REPLY
    return { ok: true, value: { kind: 'diff', path: 'a.ts', text: DIFF_TEXT, newLines: 2, truncated: true } }
  })
  mount(b)
  fireEvent.click(await screen.findByRole('option', { name: /^trunk/ }))
  await screen.findByText(en['diff.truncated'])
})

it('ignores a key that is not Escape while the comparison is open', async () => {
  const b = overlayBench()
  mount(b)
  fireEvent.click(await screen.findByRole('option', { name: /^trunk/ }))
  await waitFor(() => { expect(document.querySelector('.gp-diff__unified')).not.toBeNull() })
  fireEvent.keyDown(document, { key: 'a' })
  expect(document.querySelector('.gp-diff__unified')).not.toBeNull()
})

it('reads the candidates again when the request moves to another file', async () => {
  const b = bench(query => query.kind === 'branches'
    ? { ok: true, value: { kind: 'branches', current: null, defaultBranch: null, local: [ref('trunk')], remote: [] } }
    : { ok: true, value: { kind: 'tags', tags: [] } })
  mount(b)
  await screen.findByRole('option', { name: /^trunk/ })
  cleanup()
  const second = bench(query => query.kind === 'history'
    ? { ok: true, value: { kind: 'history', commits: [commit('Fix the bug', 1)], total: 1 } }
    : { ok: true, value: { kind: 'branches', current: null, defaultBranch: null, local: [ref('trunk')], remote: [] } })
  mount(second, { request: request({ mode: 'revision', path: 'b.ts' }) })
  await screen.findByRole('option', { name: /Fix the bug/ })
  expect(second.queries).toEqual([{ kind: 'history', limit: REVISION_PAGE, skip: 0, ref: 'HEAD', exactPath: 'b.ts' }])
})
