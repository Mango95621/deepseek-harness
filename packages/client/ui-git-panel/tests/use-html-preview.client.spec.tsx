// @vitest-environment jsdom
/**
 * The rendered HTML preview in a browser realm: jsdom supplies DOMParser and
 * Blob, so the interactive pack runs for real (the Node suite only ever reaches
 * the plain fallback).
 *
 * The promises pinned here: referenced stylesheets and scripts are read beside
 * the document and inlined, an unreadable or absent asset (and a pack whose read
 * rejects) falls back to the document's own bytes, a document change holds the
 * source preview until the new document is packed rather than handing the frame
 * the previous document's URL, a pack that settles after the selection moved is
 * dropped, and a stopped render stays stopped even when the rendered view is
 * switched back on outside the switcher.
 */
import React from 'react'
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, it, onTestFinished } from 'vitest'
import type { GitPanelRemote } from '../src/client/rpc.ts'
import type {
  GitOpenFileRequest, GitOpenFileResult, GitQuery, GitQueryRequest, GitQueryResponse,
} from '../src/client/types.ts'
import { useHtmlPreview, type HtmlFile, type HtmlPreviewResult } from '../src/client/use-html-preview.ts'
import type { HtmlFrameSpec } from '../src/client/HtmlFrame.tsx'

afterEach(cleanup)

const unused = async (): Promise<never> => { throw new Error('the preview only queries and opens') }

/** A loaded text file as the preview sees it; a fresh object models a re-read. */
const page = (content: string, path = 'report.html'): HtmlFile =>
  ({ kind: 'text', path, content, lines: content.split('\n').length })

/** Heavy enough to ask before rendering: one inline script past 512 KiB. */
const heavyPage = (path = 'heavy.html'): HtmlFile =>
  page(`<p>hi</p><script>${'x'.repeat(600 * 1024)}</script>`, path)

const PAGE_WITH_ASSETS = '<html><head><link rel="stylesheet" href="style.css"></head><body><p>hi</p><script src="app.js"></script></body></html>'

/** A text reply for one asset read. */
const assetText = (request: GitQueryRequest): GitQueryResponse => {
  const path = request.query.kind === 'file-content' ? request.query.path : ''
  return { ok: true, value: { kind: 'file-content', path, variant: 'text', content: `/* ${path} */` } }
}

/** The transport failure the RPC layer produces for a broken wire; its code
 * sits outside `GitQueryResponse`, which is why the harness asserts it below. */
interface TransportFailure {
  readonly ok: false
  readonly error: { readonly code: 'transport'; readonly message?: string }
}

/** The document URL of an interactive frame; a case only asks about one it settled. */
function frameSrc (frame: HtmlFrameSpec | null | undefined): string {
  if (frame === null || frame === undefined || frame.kind !== 'interactive') throw new Error('the settled frame must be interactive')
  return frame.src
}

/** Object-URL ledger: the hook's documents are recorded instead of created. */
function trackUrls (): { readonly created: Array<{ readonly url: string; readonly blob: Blob }>; readonly revoked: string[] } {
  const created: Array<{ readonly url: string; readonly blob: Blob }> = []
  const revoked: string[] = []
  const create = URL.createObjectURL
  const revoke = URL.revokeObjectURL
  URL.createObjectURL = (blob: Blob): string => {
    const url = `blob:test/${created.length}`
    created.push({ url, blob })
    return url
  }
  URL.revokeObjectURL = (url: string): void => { revoked.push(url) }
  onTestFinished(() => {
    if (create === undefined) Reflect.deleteProperty(URL, 'createObjectURL')
    else URL.createObjectURL = create
    if (revoke === undefined) Reflect.deleteProperty(URL, 'revokeObjectURL')
    else URL.revokeObjectURL = revoke
  })
  return { created, revoked }
}

/** Let every queued microtask — and the render it triggers — run. */
async function settle (): Promise<void> {
  await act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve() })
}

interface Control {
  file: HtmlFile | null
  renderMarkdown: boolean
  /** Every value the hook returned, one per render: a transient state (a pack
   * in flight) is observed here rather than through the last render alone. */
  readonly renders: HtmlPreviewResult[]
  readonly calls: boolean[]
  readonly reads: GitQuery[]
  readonly opens: GitOpenFileRequest[]
  open: GitOpenFileResult
  reply: (request: GitQueryRequest) => Promise<GitQueryResponse | TransportFailure>
  setRender: (value: boolean) => void
}

/**
 * Mount the hook under a controlled parent. `onRenderChange` drives a real state
 * cell — a spy that left `renderMarkdown` stale would not model the page — and
 * `setRender` is the same cell, so a test can switch the view the way the
 * Markdown pane does, without going through `changeView`.
 */
function mountPreview (start: {
  readonly file?: HtmlFile | null
  readonly renderMarkdown?: boolean
  /** The host's answer for an asset read; the pack starts at mount, so a
   * scripted answer has to be in place before the hook renders. */
  readonly reply?: (request: GitQueryRequest) => Promise<GitQueryResponse | TransportFailure>
} = {}) {
  const control: Control = {
    file: start.file ?? null,
    renderMarkdown: start.renderMarkdown ?? false,
    renders: [],
    calls: [],
    reads: [],
    opens: [],
    open: { ok: true, absolutePath: '/srv/report.html' },
    reply: start.reply ?? (request => Promise.resolve(assetText(request))),
    setRender: () => {},
  }
  const remote: GitPanelRemote = {
    // A transport failure is a reply the wire produces and `GitQueryResponse`
    // cannot name; rpc.ts asserts its own transport replies through this face too.
    query: (request) => { control.reads.push(request.query); return control.reply(request) as Promise<GitQueryResponse> },

    openFile: (request) => { control.opens.push(request); return Promise.resolve(control.open) },
    snapshot: unused, run: unused, suggest: unused, version: unused, writeFile: unused,
  }
  const mounted = renderHook(() => {
    const [renderMarkdown, setRenderMarkdown] = React.useState(control.renderMarkdown)
    control.renderMarkdown = renderMarkdown
    control.setRender = (value) => { setRenderMarkdown(value) }
    const value = useHtmlPreview({
      file: control.file,
      renderMarkdown,
      onRenderChange: (next) => { control.calls.push(next); setRenderMarkdown(next) },
      remote,
      sessionId: 'sess',
      t: key => key,
    })
    control.renders.push(value)
    return value
  })
  return { control, ...mounted }
}

/** The paths of the asset reads, in the order the host answered them. */
const readPaths = (control: Control): string[] =>
  control.reads.map(query => (query.kind === 'file-content' ? query.path : query.kind))

/**
 * A reply that holds the pack's first asset read until the test settles it and
 * answers every later read at once. A pack reads its assets one at a time, so
 * holding the first read is what keeps a pack in flight across a selection
 * change without stranding the reads it has not asked for yet.
 */
function heldFirstRead () {
  let settle!: (response: GitQueryResponse) => void
  let fail!: (error: Error) => void
  let reads = 0
  const reply = (request: GitQueryRequest): Promise<GitQueryResponse> => {
    reads += 1
    if (reads > 1) return Promise.resolve(assetText(request))
    return new Promise<GitQueryResponse>((resolve, reject) => { settle = resolve; fail = reject })
  }
  return {
    reply,
    settle: (response: GitQueryResponse): void => { settle(response) },
    fail: (error: Error): void => { fail(error) },
  }
}

it('an interactive preview inlines every asset the document references', async () => {
  const urls = trackUrls()
  const { control, result } = mountPreview({ file: page(PAGE_WITH_ASSETS), renderMarkdown: true })
  await settle()
  expect(readPaths(control), 'each reference is read beside the document, in document order').toEqual(['style.css', 'app.js'])
  expect(result.current.frame?.kind).toBe('interactive')
  const body = await urls.created[0]!.blob.text()
  expect(body, 'a stylesheet travels as a data: URL').toContain('data:text/css;base64,')
  expect(body, 'a script travels as a data: URL').toContain('data:text/javascript;base64,')
  expect(body, 'the page copy is still there').toContain('<p>hi</p>')
})

it('a document with no asset references is never scanned for them', async () => {
  const urls = trackUrls()
  const { control, result } = mountPreview({ file: page('<p>plain</p>'), renderMarkdown: true })
  await settle()
  expect(control.reads, 'nothing to inline means nothing to read').toEqual([])
  expect(await urls.created[0]!.blob.text(), 'the authored bytes are handed over unchanged').toContain('<p>plain</p>')
  expect(result.current.frame?.kind).toBe('interactive')
})

it('an asset the host will not hand over falls back to the plain bytes', async () => {
  const replies: ReadonlyArray<readonly [string, GitQueryResponse | TransportFailure]> = [
    ['no answer at all', { ok: false, error: { code: 'transport' } }],
    ['a binary file', { ok: true, value: { kind: 'file-content', path: 'style.css', variant: 'binary' } }],
    ['a text answer with no body', { ok: true, value: { kind: 'file-content', path: 'style.css', variant: 'text' } }],
    ['a body past the read cap', { ok: true, value: { kind: 'file-content', path: 'style.css', variant: 'text', content: 'x', tooLarge: true } }],
  ]
  for (const [label, reply] of replies) {
    const urls = trackUrls()
    const { result, unmount } = mountPreview({
      file: page(PAGE_WITH_ASSETS), renderMarkdown: true, reply: () => Promise.resolve(reply),
    })
    await settle()
    expect(result.current.frame?.kind, `${label}: the page still renders`).toBe('interactive')
    const body = await urls.created[0]!.blob.text()
    expect(body.includes('data:text/css'), `${label}: nothing is inlined`).toBe(false)
    expect(body, `${label}: the authored reference is left alone`).toContain('href="style.css"')
    unmount()
  }
})

it('a pack whose asset read rejects falls back to the plain bytes', async () => {
  const urls = trackUrls()
  const { control, result } = mountPreview({
    file: page(PAGE_WITH_ASSETS),
    renderMarkdown: true,
    reply: () => Promise.reject(new Error('the connection dropped')),
  })
  await settle()
  expect(readPaths(control), 'the pack stops at the read that failed').toEqual(['style.css'])
  expect(result.current.frame?.kind, 'a failed pack is not a failed preview').toBe('interactive')
  expect(await urls.created[0]!.blob.text()).toContain('href="style.css"')
})

it('a pack that settles after the selection moved is dropped', async () => {
  const urls = trackUrls()
  const held = heldFirstRead()
  const { control, result, rerender } = mountPreview({
    file: page(PAGE_WITH_ASSETS),
    renderMarkdown: true,
    reply: held.reply,
  })
  // The pack starts for the first document and waits on its stylesheet.
  expect(readPaths(control)).toEqual(['style.css'])

  control.file = page('<p>the second document</p>', 'second.html')
  act(() => { rerender() })
  held.settle(assetText({ sessionId: 'sess', query: { kind: 'file-content', path: 'style.css' } }))
  await settle()

  const bodies = await Promise.all(urls.created.map(async entry => await entry.blob.text()))
  expect(bodies.some(body => body.includes('the second document')), 'the document on screen is the one rendered').toBe(true)
  expect(bodies.some(body => body.includes('data:text/css')), 'the abandoned pack never reaches a frame').toBe(false)
  expect(result.current.frame?.kind).toBe('interactive')
})

it('a pack that fails after the selection moved reports nothing', async () => {
  const urls = trackUrls()
  const held = heldFirstRead()
  const { control, result, rerender } = mountPreview({
    file: page(PAGE_WITH_ASSETS),
    renderMarkdown: true,
    reply: held.reply,
  })
  control.file = page('<p>the second document</p>', 'second.html')
  act(() => { rerender() })
  held.fail(new Error('the connection dropped'))
  await settle()

  const bodies = await Promise.all(urls.created.map(async entry => await entry.blob.text()))
  expect(bodies.some(body => body.includes('the second document'))).toBe(true)
  expect(bodies.some(body => body.includes('href="style.css"')), 'the abandoned failure paints no preview').toBe(false)
  expect(result.current.frame?.kind).toBe('interactive')
})

it('a preview with no file selected has nothing to render', async () => {
  const { control, result } = mountPreview({ renderMarkdown: true })
  await settle()
  expect(control.reads, 'no file means no read').toEqual([])
  expect(result.current.frame, 'no file means no frame').toBe(undefined)
  expect(result.current.heavy).toBe(null)
  expect(result.current.stop).toBe(undefined)
  expect(result.current.mode, 'the script permission keeps its default').toBe('interactive')
})

it('the switcher hands its choice on and only a returning render clears a stop', async () => {
  trackUrls()
  const { control, result } = mountPreview({ file: page('<p>hi</p>'), renderMarkdown: true })
  await settle()
  act(() => { result.current.changeView(false) })
  await settle()
  expect(control.calls, 'leaving the rendered view reaches the caller').toEqual([false])
  act(() => { result.current.changeView(true) })
  await settle()
  expect(control.calls).toEqual([false, true])
  expect(result.current.frame?.kind, 'coming back renders the page again').toBe('interactive')
})

it('a document change holds the source preview instead of reusing the old URL', async () => {
  trackUrls()
  const { control, rerender } = mountPreview({ file: page(PAGE_WITH_ASSETS), renderMarkdown: true })
  await settle()
  const first = control.renders.at(-1)?.frame
  expect(first?.kind).toBe('interactive')

  const mark = control.renders.length
  control.file = page(PAGE_WITH_ASSETS, 'other.html')
  act(() => { rerender() })
  const duringSwitch = control.renders.slice(mark)
  expect(
    duringSwitch.some(value => value.frame === null),
    'the caller keeps the source preview while the new document packs',
  ).toBe(true)
  expect(
    duringSwitch.some(value => value.frame?.kind === 'interactive' && value.frame.src === frameSrc(first)),
    'the new document is never handed the previous document URL',
  ).toBe(false)

  await settle()
  const last = control.renders.at(-1)?.frame
  expect(last?.kind).toBe('interactive')
  expect(frameSrc(last) === frameSrc(first), 'the settled frame carries its own URL').toBe(false)
})

it('a stopped render stays stopped when the view is switched back on outside the switcher', async () => {
  const urls = trackUrls()
  const { control, result } = mountPreview({ file: heavyPage(), renderMarkdown: true })
  await settle()
  act(() => { result.current.heavy?.approve() })
  await settle()
  expect(result.current.frame?.kind, 'the approved document renders').toBe('interactive')

  act(() => { result.current.stop?.() })
  await settle()
  expect(result.current.frame, 'stopping unmounts the frame').toBe(undefined)
  expect(control.calls).toEqual([false])

  // The Markdown pane's own switch turns the rendered view back on; the stop
  // belongs to this load, so the frame must not come back.
  act(() => { control.setRender(true) })
  await settle()
  expect(result.current.frame, 'a stopped render stays stopped for this load').toBe(undefined)
  expect(result.current.mode, 'the script permission is untouched').toBe('interactive')
  expect(result.current.heavy, 'the approval is kept, so no second question').toBe(null)
  expect(urls.created.length, 'nothing was packed while the render was stopped').toBe(1)

  act(() => { result.current.changeView(true) })
  await settle()
  expect(control.calls, 'the switcher is the way back to a rendered page').toEqual([false, true])
  expect(result.current.frame?.kind, 'the retried render mounts a frame again').toBe('interactive')
})

it('cancelling the heavy question leaves the source view and opens nothing', async () => {
  trackUrls()
  const { control, result } = mountPreview({ file: heavyPage(), renderMarkdown: true })
  await settle()
  expect(result.current.heavy?.canOpen, 'a loopback GUI shares the disk with the file').toBe(true)
  expect(result.current.frame, 'no frame is mounted while the question is open').toBe(undefined)

  act(() => { result.current.heavy?.cancel() })
  await settle()
  expect(control.calls, 'cancelling leaves the rendered view').toEqual([false])
  expect(result.current.heavy).toBe(null)
  expect(control.opens, 'cancelling opens nothing anywhere').toEqual([])
})

it('a refused local open keeps the question and names the failure', async () => {
  trackUrls()
  const { control, result } = mountPreview({ file: heavyPage(), renderMarkdown: true })
  await settle()
  control.open = { ok: false, error: { code: 'git-error', message: 'no opener' } }
  await act(async () => { await result.current.heavy?.openExternally() })
  await settle()
  expect(control.opens, 'the open names the loaded file').toEqual([{ sessionId: 'sess', path: 'heavy.html' }])
  expect(result.current.heavy?.error, 'the question stays and says why').toBe('files.htmlOpenFailed')
  expect(control.calls, 'a refused open does not change the view').toEqual([])
})
