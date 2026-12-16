/**
 * The rendered HTML preview's state machine, driven through a minimal React
 * runtime (_hook-harness).
 *
 * Node has no DOMParser, so `packHtmlDocument` always falls back to the plain
 * bytes: these tests cover the plain path, the state transitions and the object
 * URL lifecycle. Real asset parsing, real packing and delayed RPC races are
 * browser behaviour and are locked in test/e2e/html-preview-lifecycle.mjs.
 */
import { expect, it, onTestFinished, type TestContext } from 'vitest'

import { createRequire } from 'node:module'
import { mount, type HookDriver } from './hook-harness.ts'
import { useHtmlPreview } from '../src/client/hookkit.ts'
import type { HtmlFile, HtmlPreviewResult } from '../src/client/use-html-preview.ts'
import type { HtmlFrameSpec } from '../src/client/HtmlFrame.tsx'
import type { GitPanelRemote } from '../src/client/rpc.ts'
import type { GitKey } from '../src/client/locales.ts'
import type { GitOpenFileRequest, GitOpenFileResult, GitQuery, GitQueryResponse } from '../src/types.ts'

const require = createRequire(import.meta.url)
const React = require('react')

/** A text file as the preview sees it; a fresh object models a re-read. */
const file = (content: string, path = 'page.html'): HtmlFile => ({ kind: 'text', path, content, lines: 1 })

/** Heavy enough to require the confirmation: one inline script past 512 KiB. */
const heavy = (path = 'heavy.html'): HtmlFile => file(`<p>hi</p><script>${'x'.repeat(600 * 1024)}</script>`, path)

/** The props the mounting parent re-renders with. */
interface PreviewInput {
  readonly file?: HtmlFile | null
  readonly renderMarkdown?: boolean
  readonly remote?: GitPanelRemote
}

/** The mount's state and what it recorded. `html` is the last rendered result. */
interface PreviewHarness {
  file: HtmlFile | null
  renderMarkdown: boolean
  remote: Pick<GitPanelRemote, 'query'>
  sessionId: string
  t: (key: GitKey) => string
  readonly calls: boolean[]
  readonly queryCalls: GitQuery[]
  openCalls: GitOpenFileRequest[]
  openResult: GitOpenFileResult
  html: HtmlPreviewResult | null
  setRender: ((value: boolean) => void) | null
  onRenderChange: (value: boolean) => void
}

/** The harness's default asset read: the one query the packer makes, answered
 * as a text body. Node's packer falls back to the plain bytes, so nothing asks. */
const assetReply = (query: GitQuery): GitQueryResponse => {
  if (query.kind !== 'file-content') throw new Error('the packer reads assets, not other queries')
  return { ok: true, value: { kind: 'file-content', path: query.path, variant: 'text', content: 'asset' } }
}

/** The interactive frame the hook just mounted. */
function frameSrc (frame: HtmlFrameSpec | null | undefined): string {
  if (frame?.kind !== 'interactive') throw new Error('expected an interactive frame')
  return frame.src
}

/** The static frame the hook just mounted, as its srcdoc. */
function frameSrcdoc (frame: HtmlFrameSpec | null | undefined): string {
  if (frame?.kind !== 'static') throw new Error('expected a static frame')
  return frame.srcdoc
}

/**
 * Mount the hook under a controlled parent. `onRenderChange` is a real state
 * setter — a spy that left `renderMarkdown` stale would not model the page.
 */
function mountPreview (initial: PreviewInput): { h: HookDriver<HtmlPreviewResult>; ctx: PreviewHarness } {
  const ctx: PreviewHarness = {
    file: initial.file ?? null,
    renderMarkdown: initial.renderMarkdown ?? false,
    remote: initial.remote ?? { query: async req => assetReply(req.query) },
    sessionId: 'sess',
    t: key => key,
    calls: [],
    queryCalls: [],
    openCalls: [],
    openResult: { ok: true, absolutePath: '' },
    html: null,
    setRender: null,
    onRenderChange: () => {},
  }
  // The packer reads assets through `query` and opens through `openFile`; a call
  // to anything else means the fixture is wrong, not the hook.
  const unused = async (): Promise<never> => { throw new Error('the preview reaches only query and openFile') }
  const remote: GitPanelRemote = {
    openFile: async (req) => { ctx.openCalls = [...ctx.openCalls, req]; return ctx.openResult },
    query: async (req) => { ctx.queryCalls.push(req.query); return ctx.remote.query(req) },
    snapshot: unused, run: unused, suggest: unused, version: unused, writeFile: unused,
  }
  const h = mount(() => {
    const [renderMarkdown, setRenderMarkdown] = React.useState(ctx.renderMarkdown)
    ctx.renderMarkdown = renderMarkdown
    // The dispatcher's setter is stable across renders, so the callback the
    // hook receives keeps one identity, like the page's own setState.
    if (ctx.setRender === null) {
      ctx.setRender = setRenderMarkdown
      ctx.onRenderChange = (value: boolean) => { ctx.calls.push(value); setRenderMarkdown(value) }
    }
    const html = useHtmlPreview({
      file: ctx.file,
      renderMarkdown,
      onRenderChange: ctx.onRenderChange,
      remote,
      sessionId: ctx.sessionId,
      t: ctx.t,
    })
    ctx.html = html
    return html
  })
  return { h, ctx }
}

/** Object-URL ledger: the hook's blobs are recorded instead of created. */
function trackUrls (_t: TestContext): { created: { url: string; blob: Blob }[]; revoked: string[] } {
  const created: { url: string; blob: Blob }[] = []
  const revoked: string[] = []
  const realCreate = URL.createObjectURL
  const realRevoke = URL.revokeObjectURL
  URL.createObjectURL = (blob: Blob): string => {
    const url = `blob:test/${created.length}`
    created.push({ url, blob })
    return url
  }
  URL.revokeObjectURL = (url: string): void => { revoked.push(url) }
  onTestFinished(() => { URL.createObjectURL = realCreate; URL.revokeObjectURL = realRevoke })
  return { created, revoked }
}

it('a rendered HTML page holds the source preview until its pack settles', async (t) => {
  const { created } = trackUrls(t)
  const { h, ctx } = mountPreview({ file: file('<p>hi</p>'), renderMarkdown: true })
  // First render: the pack has not settled, so no frame may exist yet.
  expect(h.value.frame, 'a pending pack reports null (hold the source preview)').toBe(null)
  await h.settle()
  expect(h.value.mode, 'scripts are on by default').toBe('interactive')
  expect(h.value.frame?.kind, 'the settled document is an interactive frame').toBe('interactive')
  expect(frameSrc(h.value.frame).startsWith('blob:'), 'the interactive frame travels through a blob: URL').toBeTruthy()
  expect(created.length, 'exactly one document is handed to the frame').toBe(1)
  const body = await created[0]!.blob.text()
  expect(body.includes('<p>hi</p>'), 'the frame carries the document bytes').toBeTruthy()
  expect(body.includes('dsh-html-ready'), 'the document carries the ready report').toBeTruthy()
  // No DOMParser in Node: the packer falls back to the plain bytes without a
  // single asset read.
  expect(ctx.queryCalls, 'the plain fallback reads no assets').toEqual([])
})

it('the source and static views create no document at all', async (t) => {
  const { created, revoked } = trackUrls(t)
  const { h, ctx } = mountPreview({ file: file('<p>hi</p>'), renderMarkdown: false })
  await h.settle()
  expect(h.value.frame, 'the source view has no frame').toBe(undefined)
  expect(created.length, 'the source view creates no object URL').toBe(0)
  expect(ctx.queryCalls, 'selecting an HTML page reads no assets').toEqual([])

  // Rendering, then turning scripts off: the interactive document is released
  // and the static preview takes over.
  ctx.setRender!(true)
  await h.settle()
  const interactive = h.value.frame
  expect(interactive?.kind, 'the rendered view is interactive').toBe('interactive')
  h.value.toggleScripts()
  await h.settle()
  expect(h.value.mode, 'the JS toggle switches the mode').toBe('static')
  expect(h.value.frame?.kind, 'the static view is a srcdoc document').toBe('static')
  expect(frameSrcdoc(h.value.frame).includes('Content-Security-Policy'), 'the static document blocks the network').toBeTruthy()
  expect(h.value.stop, 'a static preview has no wait to stop').toBe(undefined)
  expect(revoked, 'turning scripts off releases the interactive document').toEqual([frameSrc(interactive)])
})

it('a heavy document asks first, and approval belongs to the loaded object', async (t) => {
  trackUrls(t)
  const { h, ctx } = mountPreview({ file: heavy(), renderMarkdown: true })
  await h.settle()
  expect(h.value.heavy, 'a heavy document asks before it renders').not.toBe(null)
  expect(h.value.heavy!.bytes >= 512 * 1024, 'the question carries the script weight').toBe(true)
  expect(h.value.frame, 'no frame is mounted while the question is open').toBe(undefined)

  h.value.heavy!.approve()
  await h.settle()
  expect(h.value.heavy, 'approving closes the question').toBe(null)
  expect(h.value.frame?.kind, 'the approved document is rendered').toBe('interactive')

  // A manual refresh re-reads the same path into a NEW object without resetting:
  // the approval and the script preference survive.
  ctx.file = heavy()
  h.rerender()
  await h.settle()
  expect(h.value.heavy, 'a re-read of the same path does not ask again').toBe(null)
  expect(h.value.frame?.kind, 'the re-read is rendered').toBe('interactive')
})

it('a fresh selection resets the approval, the stopped render and scripts', async (t) => {
  trackUrls(t)
  const { h } = mountPreview({ file: heavy(), renderMarkdown: true })
  await h.settle()
  h.value.heavy!.approve()
  await h.settle()
  expect(h.value.frame?.kind, 'the approved document is rendered').toBe('interactive')

  h.value.toggleScripts()
  await h.settle()
  expect(h.value.mode, 'scripts are off').toBe('static')

  // Selecting the same path again is a fresh selection, not a refresh.
  h.value.resetForSelection()
  await h.settle()
  expect(h.value.mode, 'a fresh selection restores the default script permission').toBe('interactive')
  expect(h.value.heavy, 'a fresh selection asks about the heavy document again').not.toBe(null)
  expect(h.value.frame, 'nothing is mounted while the question is open').toBe(undefined)
})

it('stopping returns to the source view and the next render retries', async (t) => {
  trackUrls(t)
  const { h, ctx } = mountPreview({ file: heavy(), renderMarkdown: true })
  await h.settle()
  h.value.heavy!.approve()
  await h.settle()
  const approved = h.value.frame
  expect(approved?.kind, 'the approved document is rendered').toBe('interactive')
  expect(typeof h.value.stop, 'the interactive frame can be stopped').toBe('function')

  h.value.stop!()
  await h.settle()
  expect(ctx.calls, 'stopping leaves the rendered view').toEqual([false])
  expect(ctx.renderMarkdown, 'the parent switched to the source view').toBe(false)
  expect(h.value.frame, 'the frame is unmounted').toBe(undefined)

  // Coming back to the rendered view retries without asking again: the stop did
  // not revoke the approval, and that is the existing behaviour.
  h.value.changeView(true)
  await h.settle()
  expect(ctx.calls, 'the switcher drives the parent view').toEqual([false, true])
  expect(h.value.heavy, 'a stopped-then-retried render keeps its approval').toBe(null)
  expect(h.value.frame?.kind, 'the retried render mounts a frame again').toBe('interactive')
})

it('the static hint only appears for a page that renders through its scripts', async (t) => {
  trackUrls(t)
  // Little authored text plus a script: the static preview would look broken.
  const { h } = mountPreview({ file: file('<div id="app"></div><script>start()</script>'), renderMarkdown: true })
  await h.settle()
  h.value.toggleScripts()
  await h.settle()
  expect(h.value.frame?.kind, 'the static preview is shown').toBe('static')
  expect(typeof h.value.hint?.run, 'the hint offers the way back to a running page').toBe('function')
  h.value.hint!.run()
  await h.settle()
  expect(h.value.mode, 'running the page restores scripts').toBe('interactive')
  expect(h.value.hint, 'the hint disappears once the page can run').toBe(undefined)

  // A page with real copy needs no warning.
  const plain = mountPreview({ file: file(`<p>${'word '.repeat(60)}</p><script>x()</script>`), renderMarkdown: true })
  await plain.h.settle()
  plain.h.value.toggleScripts()
  await plain.h.settle()
  expect(plain.h.value.hint, 'a page with visible copy needs no hint').toBe(undefined)
})

it('opening in the system browser leaves the source view, or reports why not', async (t) => {
  trackUrls(t)
  const { h, ctx } = mountPreview({ file: heavy(), renderMarkdown: true })
  await h.settle()
  expect(h.value.heavy!.canOpen, 'a non-loopback GUI offers no local open').toBe(false)
  ctx.openResult = { ok: false, error: { code: 'git-error', message: 'no opener' } }
  await h.value.heavy!.openExternally()
  await h.settle()
  expect(h.value.heavy!.error, 'a refused open keeps the question and names the failure').toBe('files.htmlOpenFailed')
  expect(ctx.calls, 'a refused open does not change the view').toEqual([])

  ctx.openResult = { ok: true, absolutePath: '/tmp/page.html' }
  await h.value.heavy!.openExternally()
  await h.settle()
  expect(ctx.calls, 'a successful open leaves the rendered view').toEqual([false])
  expect(h.value.heavy, 'the page now lives outside the panel').toBe(null)
})

it('a loopback GUI offers the local escape', async (t) => {
  trackUrls(t)
  const realLocation = globalThis.location
  globalThis.location = { hostname: '127.0.0.1' } as Location
  onTestFinished(() => { if (realLocation === undefined) Reflect.deleteProperty(globalThis, 'location'); else globalThis.location = realLocation })
  const { h } = mountPreview({ file: heavy(), renderMarkdown: true })
  await h.settle()
  expect(h.value.heavy!.canOpen, 'a loopback GUI shares the disk with the file').toBe(true)
})

it('unmounting releases the document the frame was built from', async (t) => {
  const { created, revoked } = trackUrls(t)
  const { h } = mountPreview({ file: file('<p>hi</p>'), renderMarkdown: true })
  await h.settle()
  expect(created.length, 'one document was handed to the frame').toBe(1)
  h.unmount()
  expect(revoked, 'unmounting revokes the object URL').toEqual([created[0]!.url])
})
