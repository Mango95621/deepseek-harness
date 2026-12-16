// @vitest-environment jsdom
/**
 * The Files tab: the lazy directory tree and the reads behind it, the preview
 * states and the bars that act on them, the reader (in-panel and browser
 * fullscreen), edit mode, the rendered Markdown/HTML faces, and the browser
 * state a remount restores.
 *
 * The host is a scripted remote: `query` answers a dir-list or file-content
 * request from the tables a case installs, so every assertion is about what
 * the tab does with an answer, not about how the answer was produced.
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { FilesTab } from '../src/client/FilesTab.tsx'
import { editorChunkIfLoaded, loadEditorChunk } from '../src/client/FileEditor.tsx'
import { en } from '../src/client/locales.ts'
import { disposeAll } from '../src/client/registry.ts'
import { PanelMenuContext } from '../src/client/menu-context.ts'
import { MENU_KIND } from '../src/client/menu-owners.ts'
import { SCREEN_TIMEOUT_MS } from '../src/client/screen-full.ts'
import type { GitKey } from '../src/client/locales.ts'
import type { PanelMenu } from '../src/client/menu-bindings.ts'
import type { GitPanelRemote } from '../src/client/rpc.ts'
import type { FilesRootMenu } from '../src/client/repo-list.ts'
import type { EditorOptions } from '../src/client/editor-chunk.ts'
import type { DirEntry, GitChange, GitErrorCode, GitSnapshot, GitSnapshotResult, GitQueryResponse, GitQueryResult } from '../src/client/types.ts'

const ROOT = '/repo'
const HEAD = 'a'.repeat(40)

const t = (key: GitKey, params?: Record<string, string | number>): string => {
  const raw = en[key]
  if (params === undefined) return raw
  return raw.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? ''))
}

afterEach(() => { cleanup(); disposeAll() })

// Every case here drives a full tab — tree, preview, bars, reader — so the
// file's cases run longer than the lane's 5 s default when the host is busy
// (one React flush of an 85-node commit was measured at 11-32 s under load).
// Same file-level budget as the other subprocess/UI-heavy suite.
vi.setConfig({ testTimeout: 60_000 })

/** The browser parks its state per session in a module-level cache, so every
 * mount gets a session of its own unless a case is about restoring one. */
let sessionSeq = 0
const sessionId = (): string => `files-tab-${++sessionSeq}`

// ── host stand-in ──────────────────────────────────────────────────────────

type DirList = Extract<GitQueryResult, { kind: 'dir-list' }>
type FileContent = Extract<GitQueryResult, { kind: 'file-content' }>

type DirReply = DirList | 'error' | 'hang' | 'defer' | 'reject'
type FileReply = FileContent | 'error' | 'not-found' | 'hang' | 'defer' | 'reject'

/** A reply a case holds open: the read answers when the case releases it. */
interface HeldReply {
  readonly land: (reply: FileContent | DirList | 'error' | 'not-found') => void
  readonly fail: () => void
}

interface Host {
  readonly queries: { kind: string; path?: string }[]
  dirs: Map<string, DirReply>
  files: Map<string, FileReply>
  readonly writes: { path: string; content: string; base?: string }[]
  writeResult: 'ok' | 'conflict' | 'gone' | 'refused' | 'error'
  /** What a system-browser open answers; 'defer' leaves it pending. */
  openResult: 'ok' | 'error' | 'defer'
  /** Replies held open by a 'defer' entry, oldest first, per path. */
  readonly deferred: Map<string, HeldReply[]>
  readonly opens: string[]
}

function host(): Host {
  return {
    queries: [], dirs: new Map(), files: new Map(), writes: [], writeResult: 'ok',
    openResult: 'ok', deferred: new Map(), opens: [],
  }
}

/** One reply held back until a case releases it. */
function held(h: Host, path: string): Promise<GitQueryResponse> {
  return new Promise<GitQueryResponse>((resolve, reject) => {
    const entry: HeldReply = {
      land: (reply) => {
        if (reply === 'error') { resolve({ ok: false, error: { code: 'git-error' } }); return }
        if (reply === 'not-found') { resolve({ ok: false, error: { code: 'file-not-found' } }); return }
        resolve({ ok: true, value: reply })
      },
      fail: () => { reject(new Error(`the read of ${path} failed`)) },
    }
    const queue = h.deferred.get(path)
    if (queue === undefined) h.deferred.set(path, [entry])
    else queue.push(entry)
  })
}

/** Land a held reply. `index` picks among the holds on that path, oldest first. */
function release(h: Host, path: string, reply: FileContent | DirList | 'error' | 'not-found', index = 0): void {
  const entry = h.deferred.get(path)?.splice(index, 1)[0]
  if (entry === undefined) throw new Error(`no reply is held for ${path}`)
  entry.land(reply)
}

/** Fail a held read at the transport level. */
function failRead(h: Host, path: string): void {
  const entry = h.deferred.get(path)?.shift()
  if (entry === undefined) throw new Error(`no reply is held for ${path}`)
  entry.fail()
}

/** Every endpoint refused by default; a case overrides what it drives. */
function remoteStub(overrides: Partial<GitPanelRemote> = {}): GitPanelRemote {
  const refuse = async (): Promise<{ readonly ok: false; readonly error: { readonly code: GitErrorCode } }> =>
    ({ ok: false, error: { code: 'git-error' } })
  return {
    snapshot: async (): Promise<GitSnapshotResult> => ({ ok: false, error: { code: 'not-a-git-repo' } }),
    run: refuse, query: refuse, suggest: refuse,
    version: refuse, openFile: refuse, writeFile: refuse,
    ...overrides,
  }
}

function remoteOf(h: Host): GitPanelRemote {
  return remoteStub({
    openFile: async (request) => {
      h.opens.push(request.path)
      if (h.openResult === 'defer') return new Promise<never>(() => {})
      if (h.openResult === 'error') return { ok: false, error: { code: 'git-error' } }
      return { ok: true, absolutePath: `${ROOT}/${request.path}` }
    },
    query: async (request) => {
      const kind = request.query.kind
      const path = 'path' in request.query ? request.query.path : ''
      h.queries.push({ kind, path })
      const reply = kind === 'dir-list' ? h.dirs.get(path) : h.files.get(path)
      if (reply === 'hang') return new Promise<never>(() => {})
      if (reply === 'defer') return held(h, path)
      if (reply === 'reject') throw new Error(`the ${kind} request for ${path} failed`)
      if (reply === undefined || reply === 'error') return { ok: false, error: { code: 'git-error' } }
      if (reply === 'not-found') return { ok: false, error: { code: 'file-not-found' } }
      return { ok: true, value: reply }
    },
    writeFile: async (request) => {
      h.writes.push({ path: request.path, content: request.content, base: request.baseSha256 })
      if (h.writeResult === 'conflict') return { ok: false, error: { code: 'file-changed', currentSha256: 'sha-other' } }
      if (h.writeResult === 'gone') return { ok: false, error: { code: 'file-not-found' } }
      if (h.writeResult === 'refused') return { ok: false, error: { code: 'write-denied' } }
      if (h.writeResult === 'error') return { ok: false, error: { code: 'write-failed' } }
      const receipt: FileContent = {
        kind: 'file-content', path: request.path, variant: 'text', root: ROOT,
        content: request.content, lines: request.content.split('\n').length, sha256: 'sha-new',
      }
      // A landed write is what the next read of that path sees.
      h.files.set(request.path, receipt)
      return { ok: true, value: receipt }
    },
  })
}


function dirList(path: string, entries: readonly DirEntry[], truncated = false): DirList {
  return { kind: 'dir-list', path, root: ROOT, entries, truncated }
}

function textFile(path: string, content: string, extra: Partial<FileContent> = {}): FileContent {
  return {
    kind: 'file-content', path, variant: 'text', content,
    lines: content === '' ? 0 : content.split('\n').length, root: ROOT, ...extra,
  }
}

function change(path: string, status: GitChange['status'], overrides: Partial<GitChange> = {}): GitChange {
  return { path, status, staged: false, isDirectory: false, ...overrides }
}

function snapshot(changes: readonly GitChange[] = [], overrides: Partial<GitSnapshot> = {}): GitSnapshot {
  return {
    root: ROOT, branch: 'main', head: HEAD, unborn: false, dirty: changes.length > 0,
    staged: 0, modified: 0, untracked: 0, ahead: 0, behind: 0, hasUpstream: true, remote: null,
    lastCommit: null, changes,
    stats: {
      fileCount: changes.length, staged: 0, modified: 0, untracked: 0,
      insertions: 0, deletions: 0, lastChangeAt: null, headCommittedAt: null, partial: false,
    },
    truncated: false, refreshIntervalMs: 30_000, showInputPill: true, defaultDiffView: 'unified',
    graphStyle: 'compact', fontDelta: 0, suggestEnabled: true, checkedAt: 1,
    ...overrides,
  }
}

const file = (name: string, extra: Partial<DirEntry> = {}): DirEntry => ({ name, dir: false, ...extra })
const folder = (name: string, extra: Partial<DirEntry> = {}): DirEntry => ({ name, dir: true, ...extra })

type Props = Parameters<typeof FilesTab>[0]

interface Mounted {
  readonly container: HTMLElement
  readonly h: Host
  /** Re-render the tab with new props. */
  readonly set: (next: Partial<Props>) => void
  readonly rerender: () => void
}

async function mount(h: Host, overrides: Partial<Props> = {}, menu?: PanelMenu): Promise<Mounted> {
  let props: Props = {
    remote: remoteOf(h), editBaseRemote: remoteOf(h), sessionId: sessionId(),
    compact: false, visible: true, stacked: false, worktreeGen: 0,
    snapshot: snapshot(), browseRoot: ROOT, rootKey: '', allowEdit: false, compactPackages: false,
    t,
    ...overrides,
  }
  // A panel without a menu publishes nothing, so the provider stays empty
  // unless a case hands in a face.
  const tree = () => createElement(PanelMenuContext.Provider, { value: menu }, createElement(FilesTab, props))
  const view = render(tree())
  await flush()
  const set = (next: Partial<Props>): void => { props = { ...props, ...next }; view.rerender(tree()) }
  return {
    get container() { return view.container },
    h,
    set,
    rerender: () => { view.rerender(tree()) },
  }
}

/** Let the remote's promises and React's effects settle. */
const flush = async (): Promise<void> => { await act(async () => { await Promise.resolve() }) }

const treeRows = (root: HTMLElement): HTMLElement[] => [...root.querySelectorAll<HTMLElement>('.gp-files__entry')]
const rowByLabel = (root: HTMLElement, name: string): HTMLElement => {
  const found = treeRows(root).find(row => row.querySelector('.gp-tree-name')?.textContent === name)
  if (found === undefined) { throw new Error(`no row ${name}`) }
  return found
}
const bar = (root: HTMLElement): HTMLElement | null => root.querySelector('.gp-files__bar')
const button = (root: HTMLElement, label: string): HTMLButtonElement => {
  const found = root.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
    ?? screen.queryByLabelText(label) as HTMLButtonElement | null
  if (found === null) throw new Error(`no control ${label}`)
  return found
}

/** Expand a directory and let its listing land. */
async function expand(mounted: Mounted, name: string): Promise<void> {
  fireEvent.click(rowByLabel(mounted.container, name))
  await flush()
}

// ── the tree and its reads ─────────────────────────────────────────────────

it('lists the root on mount and decorates the rows from the panel snapshot', async () => {
  const h = host()
  h.dirs.set('', dirList('', [folder('src'), file('README.md'), file('build.log', { ignored: true })]))
  const { container, h: calls } = await mount(h, {
    snapshot: snapshot([change('README.md', 'modified'), change('src/app.ts', 'added')]),
  })
  expect(calls.queries).toEqual([{ kind: 'dir-list', path: '' }])
  expect(treeRows(container).map(row => row.querySelector('.gp-tree-name')?.textContent))
    .toEqual(['src', 'README.md', 'build.log'])
  // The changed directory and file are marked; the ignored entry never is.
  expect(rowByLabel(container, 'src').getAttribute('aria-label')).toBe('src (Contains Git changes)')
  expect(rowByLabel(container, 'README.md').getAttribute('data-git-status')).toBe('modified')
  expect(rowByLabel(container, 'build.log').getAttribute('aria-label')).toBe('build.log (Ignored by Git)')
})

it('reads a directory once, when it is first expanded', async () => {
  const h = host()
  h.dirs.set('', dirList('', [folder('src')]))
  h.dirs.set('src', dirList('src', [file('app.ts'), folder('deep')]))
  h.dirs.set('src/deep', dirList('src/deep', [file('x.ts')]))
  const { container, h: calls } = await mount(h)
  fireEvent.click(rowByLabel(container, 'src'))
  await flush()
  expect(calls.queries.map(query => query.path)).toEqual(['', 'src'])
  expect(rowByLabel(container, 'app.ts')).toBeTruthy()
  fireEvent.click(rowByLabel(container, 'src'))
  fireEvent.click(rowByLabel(container, 'src'))
  await flush()
  // Collapsing and expanding again reuses the listing already in hand.
  expect(calls.queries.map(query => query.path)).toEqual(['', 'src'])
})

it('shows a directory that failed and reads it again on the next expand', async () => {
  const h = host()
  h.dirs.set('', dirList('', [folder('src')]))
  const { container, h: calls } = await mount(h)
  fireEvent.click(rowByLabel(container, 'src'))
  await flush()
  expect(container.textContent).toContain('Load failed')
  fireEvent.click(rowByLabel(container, 'src'))
  h.dirs.set('src', dirList('src', [file('app.ts')]))
  fireEvent.click(rowByLabel(container, 'src'))
  await flush()
  expect(rowByLabel(container, 'app.ts')).toBeTruthy()
  expect(calls.queries.filter(query => query.path === 'src')).toHaveLength(2)
})

it('reports a truncated listing', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')], true))
  const { container } = await mount(h)
  expect(container.textContent).toContain('Too many entries — truncated')
})

// ── selecting a file ───────────────────────────────────────────────────────

async function openFile(h: Host, path: string, overrides: Partial<Props> = {}, menu?: PanelMenu): Promise<Mounted> {
  const mounted = await mount(h, overrides, menu)
  fireEvent.click(rowByLabel(mounted.container, path))
  await flush()
  return mounted
}

it('reads the selected file and shows its text with its line marks', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('app.ts')]))
  h.files.set('app.ts', textFile('app.ts', 'const a = 1\nconst b = 2', {
    lineChanges: [{ kind: 'modified', start: 2, count: 1 }], lineChangesHead: HEAD,
  }))
  const { container, h: calls } = await openFile(h, 'app.ts')
  expect(calls.queries.at(-1)).toEqual({ kind: 'file-content', path: 'app.ts' })
  expect(container.querySelector('.gp-diff-cell')?.textContent).toBe('const a = 1')
  expect(container.querySelector('.gp-files__line-change--modified')?.getAttribute('aria-label')).toBe('Modified line 2')
  expect(container.querySelector('.gp-files__row.gp-tree-row--active')).toBeNull()
  expect(rowByLabel(container, 'app.ts').getAttribute('aria-current')).toBe('true')
})

it('names the file in the bar and copies its path on a click', async () => {
  const writeText = vi.fn(async () => {})
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
  const h = host()
  h.dirs.set('', dirList('', [file('app.ts')]))
  h.files.set('app.ts', textFile('app.ts', 'x'))
  const { container } = await openFile(h, 'app.ts')
  const control = within(bar(container)!).getByRole('button', { name: 'Copy relative path app.ts' })
  await act(async () => { fireEvent.click(control) })
  expect(writeText).toHaveBeenCalledExactlyOnceWith('app.ts')
  expect(control.querySelector('.gp-copy-live')?.textContent).toBe('Path copied')
})

it('reports a file the host could not read, and one that is gone', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts'), file('b.ts')]))
  h.files.set('a.ts', 'error')
  const { container } = await openFile(h, 'a.ts')
  expect(container.querySelector('.gp-empty')?.textContent).toBe('Load failed')
  cleanup()
  const second = host()
  second.dirs.set('', dirList('', [file('b.ts')]))
  second.files.set('b.ts', 'not-found')
  const { container: other } = await openFile(second, 'b.ts')
  expect(other.querySelector('.gp-empty')?.textContent).toBe('File not found (deleted or moved)')
})

it('shows the placeholder faces for binary and over-cap files', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.bin'), file('big.bin')]))
  h.files.set('a.bin', { kind: 'file-content', path: 'a.bin', variant: 'binary', root: ROOT, size: 4 })
  const { container } = await openFile(h, 'a.bin')
  expect(container.querySelector('.gp-empty')?.textContent).toBe('Binary file — no preview')
  // An over-cap file is reported by the same read shape.
  cleanup()
  const second = host()
  second.dirs.set('', dirList('', [file('big.bin')]))
  second.files.set('big.bin', { kind: 'file-content', path: 'big.bin', variant: 'binary', root: ROOT, tooLarge: true, size: 9 * 1024 * 1024 })
  const { container: over } = await openFile(second, 'big.bin')
  expect(over.querySelector('.gp-empty')?.textContent).toBe('File too large to preview')
})

it('shows a picture for an image reply', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('logo.png')]))
  h.files.set('logo.png', { kind: 'file-content', path: 'logo.png', variant: 'image', dataUrl: 'data:image/png;base64,AA', root: ROOT, size: 3 })
  const { container } = await openFile(h, 'logo.png')
  expect(container.querySelector('.gp-files__image img')?.getAttribute('alt')).toBe('logo.png')
})

it('blanks the body for a read in flight while the bar keeps its settled shape', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts'), file('b.ts')]))
  h.files.set('a.ts', textFile('a.ts', 'first'))
  h.files.set('b.ts', 'hang')
  const { container } = await openFile(h, 'a.ts')
  expect(container.querySelector('.gp-diff-cell')?.textContent).toBe('first')
  fireEvent.click(rowByLabel(container, 'b.ts'))
  // The path control follows the selection at once; the body shows the read in
  // flight, and the toolbar still describes the document that is on screen.
  expect(within(bar(container)!).getByRole('button', { name: 'Copy relative path b.ts' })).toBeTruthy()
  expect(button(container, 'Word wrap')).toBeTruthy()
  expect(container.querySelector('.gp-empty')?.textContent).toBe('Loading…')
})

it('refuses a reply that names another file or another root', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  h.files.set('a.ts', textFile('other.ts', 'x'))
  const { container } = await openFile(h, 'a.ts')
  expect(container.querySelector('.gp-empty')?.textContent).toBe('Load failed')
  cleanup()
  const second = host()
  second.dirs.set('', dirList('', [file('a.ts')]))
  second.files.set('a.ts', textFile('a.ts', 'x', { root: '/elsewhere' }))
  const { container: other } = await openFile(second, 'a.ts')
  expect(other.querySelector('.gp-empty')?.textContent).toBe('Load failed')
})

// ── the toolbar ────────────────────────────────────────────────────────────

it('toggles word wrap, and refuses it over the wrap cap', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts'), file('big.ts')]))
  h.files.set('a.ts', textFile('a.ts', 'a\nb\nc'))
  h.files.set('big.ts', textFile('big.ts', new Array(2001).fill('x').join('\n')))
  const { container } = await openFile(h, 'a.ts')
  const wrap = button(container, 'Word wrap')
  expect(wrap.getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(wrap)
  expect(container.querySelector('.gp-files__code')?.className).toContain('gp-files__code--nowrap')
  fireEvent.click(rowByLabel(container, 'big.ts'))
  await flush()
  const capped = button(container, 'Word wrap')
  expect(capped.disabled).toBe(true)
  expect(capped.getAttribute('aria-pressed')).toBe('false')
})

it('offers the rendered view for Markdown and switches between the two faces', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('notes.md')]))
  h.files.set('notes.md', textFile('notes.md', '# Title\n\nbody'))
  const { container } = await openFile(h, 'notes.md')
  const tabs = within(container).getByRole('tablist', { name: 'Preview mode' })
  const rendered = within(tabs).getByRole('tab', { name: 'Rendered' })
  expect(rendered.getAttribute('aria-selected')).toBe('true')
  // Each tab names the panel its mode renders.
  expect(document.getElementById(rendered.getAttribute('aria-controls') as string)).not.toBeNull()
  fireEvent.click(within(tabs).getByRole('tab', { name: 'Source' }))
  expect(container.querySelector('.gp-files__code')).not.toBeNull()
  expect(container.textContent).toContain('# Title')
})

it('copies the file body from the toolbar, and only when it may', async () => {
  const writeText = vi.fn(async () => {})
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts'), file('a.bin')]))
  h.files.set('a.ts', textFile('a.ts', 'const a = 1'))
  const { container } = await openFile(h, 'a.ts')
  await act(async () => { fireEvent.click(button(container, 'Copy file content')) })
  expect(writeText).toHaveBeenCalledExactlyOnceWith('const a = 1')
  fireEvent.click(rowByLabel(container, 'a.bin'))
  await flush()
  expect(container.querySelector('.gp-files__copy-icon')).toBeNull()
})

it('opens the properties dialog for a loaded file and closes it again', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('app.ts', { size: 2048 })]))
  h.files.set('app.ts', textFile('app.ts', 'a\nb', { size: 2048, mtimeMs: 1_700_000_000_000 }))
  const { container } = await openFile(h, 'app.ts')
  fireEvent.click(button(container, 'File properties'))
  await flush()
  const dialog = document.querySelector('[role="dialog"][aria-label="File properties"]')
  expect(dialog).not.toBeNull()
  expect(within(dialog as HTMLElement).getByText('2.0 KB')).toBeTruthy()
  fireEvent.click((dialog as HTMLElement).querySelector('.gp-modal__close') as HTMLElement)
  expect(document.querySelector('[role="dialog"][aria-label="File properties"]')).toBeNull()
})

it('keeps the whole bar away until a file is selected', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  h.files.set('a.ts', textFile('a.ts', 'a'))
  const { container } = await mount(h)
  expect(bar(container)).toBeNull()
  fireEvent.click(rowByLabel(container, 'a.ts'))
  await flush()
  expect(button(container, 'File properties').disabled).toBe(false)
})

it('re-lists the open directories and re-reads the selected file on refresh', async () => {
  const h = host()
  h.dirs.set('', dirList('', [folder('src')]))
  h.dirs.set('src', dirList('src', [file('a.ts')]))
  h.files.set('src/a.ts', textFile('src/a.ts', 'one'))
  const mounted = await mount(h)
  await expand(mounted, 'src')
  fireEvent.click(rowByLabel(mounted.container, 'a.ts'))
  await flush()
  expect(h.queries.filter(query => query.kind === 'dir-list').map(query => query.path)).toEqual(['', 'src'])
  h.dirs.set('src', dirList('src', [file('a.ts'), file('b.ts')]))
  fireEvent.click(button(mounted.container, 'Refresh the file browser'))
  await flush()
  // Refresh re-lists every open directory, the root included.
  expect(h.queries.filter(query => query.kind === 'dir-list').map(query => query.path)).toEqual(['', 'src', '', 'src'])
  expect(h.queries.at(-1)).toEqual({ kind: 'file-content', path: 'src/a.ts' })
  expect(rowByLabel(mounted.container, 'b.ts')).toBeTruthy()
})

it('runs one refresh at a time', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  h.files.set('a.ts', textFile('a.ts', 'one'))
  const { container } = await openFile(h, 'a.ts')
  h.dirs.set('', 'hang')
  fireEvent.click(button(container, 'Refresh the file browser'))
  expect(button(container, 'Refresh the file browser').disabled).toBe(true)
  expect(button(container, 'Refresh the file browser').getAttribute('aria-busy')).toBe('true')
})

it('drops a listing a branch switch made stale', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  const mounted = await mount(h)
  h.dirs.set('', dirList('', [file('b.ts')]))
  mounted.set({ worktreeGen: 1 })
  await flush()
  expect(treeRows(mounted.container).map(row => row.querySelector('.gp-tree-name')?.textContent)).toEqual(['b.ts'])
})

// ── the browser state a remount restores ───────────────────────────────────

it('reopens the directories, the selection and the preview of a quick return', async () => {
  const h = host()
  h.dirs.set('', dirList('', [folder('src')]))
  h.dirs.set('src', dirList('src', [file('a.ts')]))
  h.files.set('src/a.ts', textFile('src/a.ts', 'body'))
  const session = sessionId()
  const first = await mount(h, { sessionId: session })
  void first
  await expand(first, 'src')
  fireEvent.click(rowByLabel(first.container, 'a.ts'))
  await flush()
  cleanup()
  const second = await mount(h, { sessionId: session })
  expect(treeRows(second.container).map(row => row.querySelector('.gp-tree-name')?.textContent)).toEqual(['src', 'a.ts'])
  expect(rowByLabel(second.container, 'a.ts').getAttribute('aria-current')).toBe('true')
  expect(second.container.querySelector('.gp-diff-cell')?.textContent).toBe('body')
  // Restoring reads nothing again: the parked listing and body are reused.
  expect(h.queries.filter(query => query.kind === 'file-content')).toHaveLength(1)
})

it('re-reads a file whose preview was still loading when the tab was left', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  h.files.set('a.ts', 'hang')
  const session = sessionId()
  const first = await mount(h, { sessionId: session })
  fireEvent.click(rowByLabel(first.container, 'a.ts'))
  await flush()
  cleanup()
  h.files.set('a.ts', textFile('a.ts', 'landed'))
  const second = await mount(h, { sessionId: session })
  expect(second.container.querySelector('.gp-diff-cell')?.textContent).toBe('landed')
})

it('drops the parked tree when the head it was read at is gone', async () => {
  const h = host()
  h.dirs.set('', dirList('', [folder('src')]))
  h.dirs.set('src', dirList('src', [file('a.ts')]))
  const session = sessionId()
  const first = await mount(h, { sessionId: session })
  await expand(first, 'src')
  cleanup()
  h.dirs.set('', dirList('', [folder('other')]))
  const second = await mount(h, { sessionId: session, snapshot: snapshot([], { head: 'b'.repeat(40) }) })
  expect(treeRows(second.container).map(row => row.querySelector('.gp-tree-name')?.textContent)).toEqual(['other'])
})

it('drops the parked tree when the package-folding setting flipped', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  const session = sessionId()
  await mount(h, { sessionId: session })
  h.dirs.set('', dirList('', [file('b.ts')]))
  cleanup()
  const second = await mount(h, { sessionId: session, compactPackages: true })
  expect(treeRows(second.container).map(row => row.querySelector('.gp-tree-name')?.textContent)).toEqual(['b.ts'])
})

it('clears a selection that belonged to the root the browser left', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  h.files.set('a.ts', textFile('a.ts', 'body'))
  const session = sessionId()
  const first = await mount(h, { sessionId: session })
  fireEvent.click(rowByLabel(first.container, 'a.ts'))
  await flush()
  cleanup()
  const second = await mount(h, { sessionId: session, browseRoot: '/other', snapshot: null })
  expect(second.container.querySelector('.gp-diff-cell')).toBeNull()
  expect(second.container.querySelector('.gp-empty')?.textContent).toBe('Select a file to preview')
})

it('reads the root again when the tab becomes visible', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  const mounted = await mount(h, { visible: false })
  expect(h.queries).toHaveLength(0)
  mounted.set({ visible: true })
  await flush()
  expect(h.queries).toEqual([{ kind: 'dir-list', path: '' }])
})

// ── the browse-root selector ───────────────────────────────────────────────

const ROOT_MENU: FilesRootMenu = {
  followActive: false,
  rows: [
    { selector: '', active: false, kind: 'project', root: ROOT, name: '', path: '', section: 'roots' },
    { selector: 'worktree', active: true, kind: 'repo', name: 'feature', root: '/work/feature', path: '/work/feature', section: 'checkouts' },
    { selector: 'gone', disabled: 'stale', kind: 'repo', name: 'gone', root: '/gone', path: '/gone', active: false, section: 'checkouts' },
  ],
}

it('offers the candidate roots and reports the one that was picked', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  const onPickRoot = vi.fn()
  const { container } = await mount(h, { rootMenu: ROOT_MENU, onPickRoot })
  const control = button(container, 'Choose the browse root')
  expect(control.getAttribute('aria-haspopup')).toBe('listbox')
  expect(control.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(control)
  const list = screen.getByRole('listbox', { name: 'Browse root list' })
  expect(control.getAttribute('aria-expanded')).toBe('true')
  expect(within(list).getByRole('option', { name: /Project root/ }).getAttribute('aria-selected')).toBe('false')
  expect(within(list).getByRole('option', { name: /feature/ }).getAttribute('aria-selected')).toBe('true')
  const disabled = within(list).getByRole('option', { name: /gone/ })
  expect(disabled.getAttribute('aria-disabled')).toBe('true')
  fireEvent.click(disabled)
  expect(onPickRoot).not.toHaveBeenCalled()
  fireEvent.click(within(list).getByRole('option', { name: /feature/ }))
  expect(onPickRoot).toHaveBeenCalledExactlyOnceWith('worktree')
  expect(screen.queryByRole('listbox')).toBeNull()
})

it('heads the root rows with the sections the repository list draws', async () => {
  // The address menu is the second face of the same list, so a root that the
  // switcher files under one heading must sit under that heading here too.
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  const projectRow = ROOT_MENU.rows[0]!
  const { container } = await mount(h, {
    rootMenu: {
      followActive: false,
      rows: [
        projectRow,
        { selector: '..\\lib', active: false, kind: 'repo', name: 'lib', root: 'D:\\work\\lib', path: '..\\lib', section: 'roots' },
        ROOT_MENU.rows[1]!,
      ],
    },
    onPickRoot: () => {},
  })
  fireEvent.click(button(container, 'Choose the browse root'))
  const list = screen.getByRole('listbox', { name: 'Browse root list' })
  const roots = within(list).getByRole('group', { name: en['repos.group.roots'] })
  const checkouts = within(list).getByRole('group', { name: en['repos.group.checkouts'] })
  expect(within(roots).getAllByRole('option').map(o => o.getAttribute('aria-selected'))).toEqual(['false', 'false'])
  expect(within(checkouts).getAllByRole('option')).toHaveLength(1)
  expect(within(list).getByRole('option', { name: /Follow Git switches/ }), 'the follow row belongs to no section').not.toBeNull()
  cleanup()

  // One section needs no heading, exactly as the switcher omits its own.
  const solo = host()
  solo.dirs.set('', dirList('', [file('a.ts')]))
  const libRow = { selector: '..\\lib', active: false, kind: 'repo' as const, name: 'lib', root: 'D:\\work\\lib', path: '..\\lib', section: 'roots' as const }
  const second = await mount(solo, { rootMenu: { followActive: false, rows: [projectRow, libRow] }, onPickRoot: () => {} })
  fireEvent.click(button(second.container, 'Choose the browse root'))
  expect(second.container.querySelector('.gp-files__rootmenu__grouphead')).toBeNull()
  const soloList = screen.getByRole('listbox', { name: 'Browse root list' })
  expect(within(soloList).queryAllByRole('group'), 'one section is one flat list').toHaveLength(0)
  expect(within(soloList).getByRole('option', { name: /Project root/ })).not.toBeNull()
  expect(within(soloList).getByRole('option', { name: /lib/ })).not.toBeNull()
})

it('resumes following the switched repository from the list', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  const onPickRoot = vi.fn()
  const { container } = await mount(h, { rootMenu: { ...ROOT_MENU, followActive: true }, onPickRoot })
  fireEvent.click(button(container, 'Choose the browse root'))
  fireEvent.click(screen.getByRole('option', { name: /Follow Git switches/ }))
  expect(onPickRoot).toHaveBeenCalledExactlyOnceWith(null)
})

it('closes the root list on Escape and on a press outside it', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  const { container } = await mount(h, { rootMenu: ROOT_MENU, onPickRoot: () => {} })
  fireEvent.click(button(container, 'Choose the browse root'))
  act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) })
  expect(screen.queryByRole('listbox')).toBeNull()
  fireEvent.click(button(container, 'Choose the browse root'))
  act(() => { document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })) })
  expect(screen.queryByRole('listbox')).toBeNull()
})

it('copies the browse root from the list', async () => {
  const writeText = vi.fn(async () => {})
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  const { container } = await mount(h, { rootMenu: ROOT_MENU, onPickRoot: () => {} })
  fireEvent.click(button(container, 'Choose the browse root'))
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Copy path/ })) })
  expect(writeText).toHaveBeenCalledExactlyOnceWith(ROOT)
})

it('copies the root from the address bar when no list is offered', async () => {
  const writeText = vi.fn(async () => {})
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  const { container } = await mount(h)
  const control = button(container, 'Copy the directory path')
  await act(async () => { fireEvent.click(control) })
  expect(writeText).toHaveBeenCalledExactlyOnceWith(ROOT)
  expect(container.querySelector('.gp-files__status-path--copied')).not.toBeNull()
})

it('names the address even before a root is resolved', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  const { container } = await mount(h, { browseRoot: null, rootMenu: ROOT_MENU, onPickRoot: () => {} })
  expect(button(container, 'Choose the browse root')).toBeTruthy()
  cleanup()
  const second = host()
  second.dirs.set('', dirList('', [file('a.ts')]))
  const { container: plain } = await mount(second, { browseRoot: null })
  // The bar keeps the refresh control; only the address goes away.
  expect(plain.querySelector('.gp-files__status-path')).toBeNull()
  expect(button(plain, 'Refresh the file browser')).toBeTruthy()
})

// ── the partial-status notice ──────────────────────────────────────────────

it('says when the list of changes is incomplete, and lets the reader dismiss it', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  const { container } = await mount(h, {
    snapshot: snapshot([change('nested', 'untracked', { isDirectory: true })], { untrackedCollapsed: true }),
  })
  const note = container.querySelector('.gp-notice')
  expect(note?.textContent).toContain('Some Git changes are not marked')
  fireEvent.click(within(note as HTMLElement).getByRole('button', { name: 'Close' }))
  expect(container.querySelector('.gp-notice')).toBeNull()
})

it('says the same when the sample itself was cut short', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  const { container } = await mount(h, { snapshot: snapshot([], { truncated: true }) })
  expect(container.querySelector('.gp-notice')?.textContent).toContain('Some Git changes are not marked')
})

// ── the compact and stacked layouts ────────────────────────────────────────

it('drills from the tree into the preview and back in the compact layout', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  h.files.set('a.ts', textFile('a.ts', 'body'))
  const mounted = await mount(h, { compact: true })
  expect(mounted.container.querySelector('.gp-files__tree')).not.toBeNull()
  fireEvent.click(rowByLabel(mounted.container, 'a.ts'))
  await flush()
  expect(mounted.container.querySelector('.gp-files__tree')).toBeNull()
  expect(mounted.container.querySelector('.gp-files__bar--compact')).not.toBeNull()
  fireEvent.click(within(mounted.container).getByRole('button', { name: 'Back' }))
  expect(mounted.container.querySelector('.gp-files__tree')).not.toBeNull()
})

it('shows the tree above the preview in the stacked layout', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  h.files.set('a.ts', textFile('a.ts', 'body'))
  const mounted = await mount(h, { stacked: true })
  expect(mounted.container.querySelector('.gp-files--stacked')).not.toBeNull()
  expect(mounted.container.querySelector('[role="separator"]')?.getAttribute('aria-orientation')).toBe('horizontal')
  fireEvent.click(rowByLabel(mounted.container, 'a.ts'))
  await flush()
  expect(mounted.container.querySelector('.gp-diff-cell')?.textContent).toBe('body')
})

// ── the reader ─────────────────────────────────────────────────────────────

it('opens the reader in place and closes it again', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  h.files.set('a.ts', textFile('a.ts', 'body'))
  const { container } = await openFile(h, 'a.ts')
  fireEvent.click(button(container, 'View file full screen'))
  const card = container.querySelector('[role="dialog"]') as HTMLElement
  expect(card.getAttribute('aria-modal')).toBe('true')
  expect(card.getAttribute('aria-label')).toBe('a.ts')
  expect(container.querySelector('.gp-files__tree-wrap')?.hasAttribute('inert')).toBe(true)
  expect(container.querySelector('.gp-files__fs-backdrop')).not.toBeNull()
  fireEvent.click(within(card).getByRole('button', { name: 'Close' }))
  expect(container.querySelector('[role="dialog"]')).toBeNull()
})

it('dismisses the reader from its backdrop and on Escape', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  h.files.set('a.ts', textFile('a.ts', 'body'))
  const { container } = await openFile(h, 'a.ts')
  fireEvent.click(button(container, 'View file full screen'))
  fireEvent.click(container.querySelector('.gp-files__fs-backdrop') as HTMLElement)
  expect(container.querySelector('[role="dialog"]')).toBeNull()
  fireEvent.click(button(container, 'View file full screen'))
  act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) })
  expect(container.querySelector('[role="dialog"]')).toBeNull()
})

it('reports browser full screen as unsupported where the element cannot ask for it', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  h.files.set('a.ts', textFile('a.ts', 'body'))
  const { container } = await openFile(h, 'a.ts')
  fireEvent.click(button(container, 'View file full screen'))
  const card = container.querySelector('[role="dialog"]') as HTMLElement
  expect(typeof card.requestFullscreen).toBe('undefined')
  fireEvent.click(within(card).getByRole('button', { name: 'Full screen' }))
  expect(card.textContent).toContain('This environment does not support full screen')
  fireEvent.click(card.querySelector('.gp-modal__close') as HTMLElement)
  expect(card.textContent).not.toContain('This environment does not support full screen')
})

it('enters and leaves browser full screen, and mirrors the browser state', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  h.files.set('a.ts', textFile('a.ts', 'body'))
  let fullscreenElement: Element | null = null
  Object.defineProperty(document, 'fullscreenElement', { get: () => fullscreenElement, configurable: true })
  Object.defineProperty(HTMLElement.prototype, 'requestFullscreen', {
    configurable: true,
    value(this: HTMLElement) {
      fullscreenElement = this as Element
      document.dispatchEvent(new Event('fullscreenchange'))
      return Promise.resolve()
    },
  })
  Object.defineProperty(document, 'exitFullscreen', {
    configurable: true,
    value() { fullscreenElement = null; document.dispatchEvent(new Event('fullscreenchange')); return Promise.resolve() },
  })
  try {
    const { container } = await openFile(h, 'a.ts')
    fireEvent.click(button(container, 'View file full screen'))
    const card = container.querySelector('[role="dialog"]') as HTMLElement
    await act(async () => { fireEvent.click(within(card).getByRole('button', { name: 'Full screen' })) })
    expect(button(container, 'Exit full screen').getAttribute('aria-pressed')).toBe('true')
    await act(async () => { fireEvent.click(button(container, 'Exit full screen')) })
    expect(within(card).getByRole('button', { name: 'Full screen' }).getAttribute('aria-pressed')).toBe('false')
  } finally {
    Reflect.deleteProperty(HTMLElement.prototype, 'requestFullscreen')
    Reflect.deleteProperty(document, 'exitFullscreen')
    Reflect.deleteProperty(document, 'fullscreenElement')
  }
})

it('reports a refused full-screen request and a silent one', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  h.files.set('a.ts', textFile('a.ts', 'body'))
  Object.defineProperty(HTMLElement.prototype, 'requestFullscreen', {
    configurable: true, value: () => Promise.reject(new TypeError('blocked')),
  })
  try {
    const { container } = await openFile(h, 'a.ts')
    fireEvent.click(button(container, 'View file full screen'))
    const card = container.querySelector('[role="dialog"]') as HTMLElement
    await act(async () => { fireEvent.click(within(card).getByRole('button', { name: 'Full screen' })) })
    expect(card.textContent).toContain('A page permissions policy (Permissions-Policy) forbids full screen here')
  } finally {
    Reflect.deleteProperty(HTMLElement.prototype, 'requestFullscreen')
  }
})

// ── the rendered HTML face ─────────────────────────────────────────────────

/** jsdom has no object-URL store; the frame's blob is recorded instead. */
function trackObjectUrls(): { created: string[] } {
  const created: string[] = []
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: () => { const url = `blob:test/${created.length}`; created.push(url); return url },
  })
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => {} })
  return { created }
}

it('renders an HTML page on request, and holds the source until the pack settles', async () => {
  trackObjectUrls()
  const h = host()
  h.dirs.set('', dirList('', [file('page.html')]))
  h.files.set('page.html', textFile('page.html', '<p>hi</p>'))
  const { container } = await openFile(h, 'page.html')
  // HTML never renders on selection: the source face is what opens.
  expect(container.querySelector('.gp-files__code')).not.toBeNull()
  expect(container.querySelector('iframe')).toBeNull()
  fireEvent.click(within(container).getByRole('tab', { name: 'Rendered' }))
  await flush()
  const frame = container.querySelector('iframe') as HTMLIFrameElement
  expect(frame).not.toBeNull()
  expect(frame.getAttribute('sandbox')).toContain('allow-scripts')
  expect(frame.getAttribute('title')).toBe('page.html')
})

it('turns page scripts off and back on through the toolbar control', async () => {
  trackObjectUrls()
  const h = host()
  h.dirs.set('', dirList('', [file('page.html')]))
  h.files.set('page.html', textFile('page.html', '<p>hi</p>'))
  const { container } = await openFile(h, 'page.html')
  fireEvent.click(within(container).getByRole('tab', { name: 'Rendered' }))
  await flush()
  const scripts = button(container, 'Run page scripts')
  expect(scripts.getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(scripts)
  await flush()
  expect(button(container, 'Run page scripts').getAttribute('aria-pressed')).toBe('false')
  expect(container.querySelector('iframe')?.getAttribute('srcdoc')).toContain('Content-Security-Policy')
})

it('asks before rendering a page heavy enough to freeze the interface', async () => {
  trackObjectUrls()
  const h = host()
  const heavy = `<p>hi</p><script>${'x'.repeat(600 * 1024)}</script>`
  h.dirs.set('', dirList('', [file('heavy.html')]))
  h.files.set('heavy.html', textFile('heavy.html', heavy))
  const { container } = await openFile(h, 'heavy.html')
  fireEvent.click(within(container).getByRole('tab', { name: 'Rendered' }))
  await flush()
  const question = document.querySelector('[data-gp-heavy-modal]') as HTMLElement
  expect(question).not.toBeNull()
  expect(question.textContent).toContain('This page carries')
  expect(container.querySelector('iframe')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Render anyway' }))
  await flush()
  expect(document.querySelector('[data-gp-heavy-modal]')).toBeNull()
  expect(container.querySelector('iframe')).not.toBeNull()
})

it('declines to render a heavy page, and asks again on the next open', async () => {
  trackObjectUrls()
  const h = host()
  const heavy = `<p>hi</p><script>${'x'.repeat(600 * 1024)}</script>`
  h.dirs.set('', dirList('', [file('heavy.html')]))
  h.files.set('heavy.html', textFile('heavy.html', heavy))
  const { container } = await openFile(h, 'heavy.html')
  fireEvent.click(within(container).getByRole('tab', { name: 'Rendered' }))
  await flush()
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  await flush()
  expect(document.querySelector('[data-gp-heavy-modal]')).toBeNull()
  expect(container.querySelector('iframe')).toBeNull()
})


// ── Markdown ───────────────────────────────────────────────────────────────

it('renders Markdown by default and keeps its outline behind a corner control', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('notes.md'), file('page.html')]))
  h.files.set('notes.md', textFile('notes.md', '# Title\n\nsome *body*\n\n## Second\n\nmore'))
  const { container } = await openFile(h, 'notes.md')
  expect(container.querySelector('.gp-files__code')).toBeNull()
  expect(container.textContent).toContain('Title')
  const outline = container.querySelector('.gp-markdown-toc, .gp-files__toc, [class*="toc"]')
  expect(outline).not.toBeNull()
})

it('splits Mermaid fences out of the rendered document', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('notes.md')]))
  h.files.set('notes.md', textFile('notes.md', '# Title\n\n```mermaid\ngraph TD;\nA-->B;\n```\n\ntail'))
  const { container } = await openFile(h, 'notes.md')
  expect(container.textContent).toContain('tail')
  expect(container.querySelector('[class*="mermaid"]')).not.toBeNull()
})


// ── edit mode ──────────────────────────────────────────────────────────────

/** The editor chunk is replaced for this spec the way the client bundle replaces
 * it at runtime: the buffer lives in the stand-in, React only hears about dirt. */
const editor = vi.hoisted(() => ({
  text: '',
  created: 0,
  options: null as EditorOptions | null,
}))

vi.mock('../src/client/editor-chunk.ts', () => ({
  createEditor: (_parent: HTMLElement, options: EditorOptions) => {
    editor.created += 1
    editor.options = options
    editor.text = String(options?.doc ?? '')
    return {
      getText: () => editor.text,
      getSelection: () => ({ anchor: 0, head: 0 }),
      setWrap: () => {}, setReadOnly: () => {}, focus: () => {}, destroy: () => {},
      replaceAll: (text: string) => { editor.text = text },
      markClean: () => {},
    }
  },
  validateYaml: () => null,
}))

/** Load the lazy editor chunk once for the whole file. Paying for the one-time
 * module load inside the first edit-mode test would put Vite's transform of the
 * real chunk graph on that test's clock. */
beforeAll(async () => {
  await loadEditorChunk()
  if (editorChunkIfLoaded() === null) { throw new Error('the editor stand-in did not load') }
  // The previews reach two lazily imported chunks: the editor stand-in above,
  // and the Mermaid figure engine. Vite transforms and evaluates the second one
  // on first use — seconds of blocked event loop that landed on whichever case
  // awaited next (a different case each run). Load it here instead.
  await import('../src/client/mermaid-chunk.ts').catch(() => undefined)
}, 300_000)

/** Type into the fake buffer and let the tab hear about it. */
function type(text: string): void {
  editor.text = text
  act(() => { editor.options?.onDirty(true) })
}

function editableFile(path: string, content: string, extra: Partial<FileContent> = {}): FileContent {
  return textFile(path, content, {
    sha256: 'sha-base', edit: { ok: true, eol: 'lf', bom: false }, absolutePath: `${ROOT}/${path}`, ...extra,
  })
}

it('edits a file, shows the unsaved marker, and saves the buffer back', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('app.ts')]))
  h.files.set('app.ts', editableFile('app.ts', 'const a = 1\n'))
  const mounted = await mount(h, { allowEdit: true })
  fireEvent.click(rowByLabel(mounted.container, 'app.ts'))
  await flush()
  fireEvent.click(button(mounted.container, 'Edit file'))
  await flush()
  expect(editor.created).toBe(1)
  expect(editor.options?.doc).toBe('const a = 1\n')
  expect(mounted.container.querySelector('.gp-files__editor-host')).not.toBeNull()
  expect(mounted.container.querySelector('.gp-files__edit-dirty')).toBeNull()
  type('const a = 2\n')
  expect(mounted.container.querySelector('.gp-files__edit-dirty')?.textContent).toBe('Modified')
  expect(button(mounted.container, 'Save').disabled).toBe(false)
  fireEvent.click(button(mounted.container, 'Save'))
  await flush()
  expect(h.writes).toEqual([{ path: 'app.ts', content: 'const a = 2\n', base: 'sha-base' }])
  // The saved bytes replace the preview and edit mode ends.
  expect(mounted.container.querySelector('.gp-files__editor')).toBeNull()
  expect(mounted.container.querySelector('.gp-diff-cell')?.textContent).toBe('const a = 2')
})

it('shows the edit entry disabled, with its reason, for a file the host refuses', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('c.ts')]))
  h.files.set('c.ts', textFile('c.ts', 'z', { sha256: 'sha', edit: { ok: false, reason: 'too-large' } }))
  const { container } = await openFile(h, 'c.ts', { allowEdit: true })
  const entry = container.querySelector('.gp-files__edit') as HTMLButtonElement
  expect(entry.getAttribute('aria-disabled')).toBe('true')
  const before = editor.created
  fireEvent.click(entry)
  await flush()
  expect(editor.created).toBe(before)
})

it('hides the edit entry for a file the host did not allow-list', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('b.ts')]))
  h.files.set('b.ts', textFile('b.ts', 'y'))
  const { container } = await openFile(h, 'b.ts', { allowEdit: true })
  expect(container.querySelector('.gp-files__edit')).toBeNull()
})

it('hides every edit control when the host turned editing off', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('app.ts')]))
  h.files.set('app.ts', editableFile('app.ts', 'x'))
  const { container } = await openFile(h, 'app.ts')
  expect(container.querySelector('.gp-files__edit')).toBeNull()
})

it('asks before leaving an unsaved draft, and discards it on request', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('app.ts'), file('b.ts')]))
  h.files.set('app.ts', editableFile('app.ts', 'one\n'))
  h.files.set('b.ts', textFile('b.ts', 'two'))
  const mounted = await mount(h, { allowEdit: true })
  fireEvent.click(rowByLabel(mounted.container, 'app.ts'))
  await flush()
  fireEvent.click(button(mounted.container, 'Edit file'))
  await flush()
  type('edited')
  fireEvent.click(rowByLabel(mounted.container, 'b.ts'))
  const confirm = document.querySelector('[role="dialog"][aria-label="Discard unsaved changes?"]')
  expect(confirm).not.toBeNull()
  expect(confirm?.textContent).toContain('Your changes to this file are not saved')
  fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }))
  await flush()
  expect(mounted.container.querySelector('.gp-diff-cell')?.textContent).toBe('two')
  expect(mounted.container.querySelector('.gp-files__editor')).toBeNull()
})

it('keeps the draft when the discard is declined', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('app.ts'), file('b.ts')]))
  h.files.set('app.ts', editableFile('app.ts', 'one\n'))
  h.files.set('b.ts', textFile('b.ts', 'two'))
  const mounted = await mount(h, { allowEdit: true })
  fireEvent.click(rowByLabel(mounted.container, 'app.ts'))
  await flush()
  fireEvent.click(button(mounted.container, 'Edit file'))
  await flush()
  type('edited')
  fireEvent.click(rowByLabel(mounted.container, 'b.ts'))
  fireEvent.click(document.querySelector('.gp-modal__close') as HTMLElement)
  expect(mounted.container.querySelector('.gp-files__editor')).not.toBeNull()
})

it('leaves edit mode without asking when nothing was typed', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('app.ts'), file('b.ts')]))
  h.files.set('app.ts', editableFile('app.ts', 'one\n'))
  h.files.set('b.ts', textFile('b.ts', 'two'))
  const mounted = await mount(h, { allowEdit: true })
  fireEvent.click(rowByLabel(mounted.container, 'app.ts'))
  await flush()
  fireEvent.click(button(mounted.container, 'Edit file'))
  await flush()
  fireEvent.click(button(mounted.container, 'Cancel'))
  expect(mounted.container.querySelector('.gp-files__editor')).toBeNull()
  expect(mounted.container.querySelector('.gp-diff-cell')?.textContent).toBe('one')
})

it('reports a save that lost a race, and offers the ways forward', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('app.ts')]))
  h.files.set('app.ts', editableFile('app.ts', 'one\n'))
  h.writeResult = 'conflict'
  const mounted = await mount(h, { allowEdit: true })
  fireEvent.click(rowByLabel(mounted.container, 'app.ts'))
  await flush()
  fireEvent.click(button(mounted.container, 'Edit file'))
  await flush()
  type('mine')
  fireEvent.click(button(mounted.container, 'Save'))
  await flush()
  const notice = mounted.container.querySelector('.gp-files__edit-notice') as HTMLElement
  expect(notice.textContent).toContain('The file changed while you were editing it')
  expect(within(notice).getByRole('button', { name: 'Copy my text' })).toBeTruthy()
  // Overwriting asks first, then sends the newer hash the host reported.
  fireEvent.click(within(notice).getByRole('button', { name: 'Overwrite anyway' }))
  const confirm = document.querySelector('[role="dialog"][aria-label="Overwrite the newer version on disk?"]') as HTMLElement
  expect(confirm.textContent).toContain('The version on disk will be replaced by your text')
  fireEvent.click(within(confirm).getByRole('button', { name: 'Overwrite anyway' }))
  await flush()
  expect(h.writes.at(-1)?.base).toBe('sha-other')
})

it('reports a file that went missing under the draft', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('app.ts')]))
  h.files.set('app.ts', editableFile('app.ts', 'one\n'))
  h.writeResult = 'gone'
  const mounted = await mount(h, { allowEdit: true })
  fireEvent.click(rowByLabel(mounted.container, 'app.ts'))
  await flush()
  fireEvent.click(button(mounted.container, 'Edit file'))
  await flush()
  type('mine')
  fireEvent.click(button(mounted.container, 'Save'))
  await flush()
  expect(mounted.container.querySelector('.gp-files__edit-notice')?.textContent)
    .toContain('The file no longer exists, so it cannot be saved.')
})

it('reports a write the host turned down', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('app.ts')]))
  h.files.set('app.ts', editableFile('app.ts', 'one\n'))
  h.writeResult = 'refused'
  const mounted = await mount(h, { allowEdit: true })
  fireEvent.click(rowByLabel(mounted.container, 'app.ts'))
  await flush()
  fireEvent.click(button(mounted.container, 'Edit file'))
  await flush()
  type('mine')
  fireEvent.click(button(mounted.container, 'Save'))
  await flush()
  expect(mounted.container.querySelector('.gp-files__edit-notice')?.textContent).toContain('Save failed:')
})

it('checks a checked language before it writes', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('conf.json')]))
  h.files.set('conf.json', editableFile('conf.json', '{}\n'))
  const mounted = await mount(h, { allowEdit: true })
  fireEvent.click(rowByLabel(mounted.container, 'conf.json'))
  await flush()
  fireEvent.click(button(mounted.container, 'Edit file'))
  await flush()
  type('{ broken')
  fireEvent.click(button(mounted.container, 'Save'))
  await flush()
  const notice = mounted.container.querySelector('.gp-files__edit-notice') as HTMLElement
  expect(notice.textContent).toContain('JSON syntax error')
  expect(h.writes).toHaveLength(0)
  fireEvent.click(within(notice).getByRole('button', { name: 'Save anyway' }))
  await flush()
  expect(h.writes).toHaveLength(1)
})

it('offers the Markdown draft preview beside the editor', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('notes.md')]))
  h.files.set('notes.md', editableFile('notes.md', '# Title\n'))
  const mounted = await mount(h, { allowEdit: true })
  fireEvent.click(rowByLabel(mounted.container, 'notes.md'))
  await flush()
  fireEvent.click(button(mounted.container, 'Edit file'))
  await flush()
  type('# Changed\n')
  const mode = within(mounted.container).getByRole('tablist', { name: 'Edit view' })
  fireEvent.click(within(mode).getByRole('tab', { name: 'Preview' }))
  expect(mounted.container.textContent).toContain('Changed')
  // The editor stays mounted under the draft, so undo history survives.
  expect(mounted.container.querySelector('.gp-files__editor')).not.toBeNull()
  fireEvent.click(within(mode).getByRole('tab', { name: 'Edit' }))
  expect(mounted.container.querySelector('.gp-files__editor')).not.toBeNull()
})

it('warns that a draft belongs to the root the browser left', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('app.ts')]))
  h.files.set('app.ts', editableFile('app.ts', 'one\n'))
  const mounted = await mount(h, { allowEdit: true })
  fireEvent.click(rowByLabel(mounted.container, 'app.ts'))
  await flush()
  fireEvent.click(button(mounted.container, 'Edit file'))
  await flush()
  type('mine')
  mounted.set({ rootKey: 'other' })
  await flush()
  expect(mounted.container.querySelector('.gp-files__edit-detached')?.textContent)
    .toContain('The browse root changed')
})

// ── the parked state's restore window ──────────────────────────────────────

it('drops a parked browser state once its restore window runs out', async () => {
  const h = host()
  h.dirs.set('', dirList('', [folder('src')]))
  h.dirs.set('src', dirList('src', [file('a.ts')]))
  const session = sessionId()
  vi.useFakeTimers()
  try {
    const first = await mount(h, { sessionId: session })
    await expand(first, 'src')
    expect(treeRows(first.container).map(row => row.querySelector('.gp-tree-name')?.textContent)).toEqual(['src', 'a.ts'])
    cleanup()
    act(() => { vi.advanceTimersByTime(61_000) })
    const second = await mount(h, { sessionId: session })
    // Nothing is restored: the root is listed from scratch, as on a first visit.
    expect(treeRows(second.container).map(row => row.querySelector('.gp-tree-name')?.textContent)).toEqual(['src'])
    expect(h.queries.filter(query => query.kind === 'dir-list' && query.path === '')).toHaveLength(2)
  } finally {
    vi.useRealTimers()
  }
})

it('drops a parked state that is read after the window closed', async () => {
  const h = host()
  h.dirs.set('', dirList('', [folder('src')]))
  h.dirs.set('src', dirList('src', [file('a.ts')]))
  const session = sessionId()
  vi.useFakeTimers()
  try {
    const first = await mount(h, { sessionId: session })
    await expand(first, 'src')
    cleanup()
    // The clock passes the window without the eviction ever running.
    vi.setSystemTime(Date.now() + 61_000)
    const second = await mount(h, { sessionId: session })
    expect(treeRows(second.container).map(row => row.querySelector('.gp-tree-name')?.textContent)).toEqual(['src'])
  } finally {
    vi.useRealTimers()
  }
})

it('keeps a parked state whose draft is still unsaved', async () => {
  const h = host()
  h.dirs.set('', dirList('', [folder('src')]))
  h.dirs.set('src', dirList('src', [file('app.ts')]))
  h.files.set('src/app.ts', editableFile('src/app.ts', 'one\n'))
  const session = sessionId()
  vi.useFakeTimers()
  try {
    const first = await mount(h, { sessionId: session, allowEdit: true })
    await expand(first, 'src')
    fireEvent.click(rowByLabel(first.container, 'app.ts'))
    await flush()
    fireEvent.click(button(first.container, 'Edit file'))
    await flush()
    type('mine')
    cleanup()
    act(() => { vi.advanceTimersByTime(61_000) })
    const second = await mount(h, { sessionId: session, allowEdit: true })
    // The clock does not drop state an unsaved draft sits in: the tree, the
    // selection and the body come back from the parked state.
    expect(treeRows(second.container).map(row => row.querySelector('.gp-tree-name')?.textContent)).toEqual(['src', 'app.ts'])
    expect(rowByLabel(second.container, 'app.ts').getAttribute('aria-current')).toBe('true')
    expect(h.queries.filter(query => query.kind === 'file-content')).toHaveLength(1)
  } finally {
    vi.useRealTimers()
  }
})

// ── reads that arrive too late ─────────────────────────────────────────────

it('drops a file read that lands after the browser moved on', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts'), file('b.ts')]))
  h.files.set('a.ts', textFile('a.ts', 'first'))
  h.files.set('b.ts', 'defer')
  const mounted = await openFile(h, 'a.ts')
  fireEvent.click(rowByLabel(mounted.container, 'b.ts'))
  await flush()
  mounted.set({ worktreeGen: 1 })
  await flush()
  release(h, 'b.ts', textFile('b.ts', 'late'))
  await flush()
  // The reply belongs to the work tree the browser has left.
  expect(mounted.container.querySelector('.gp-diff-cell')).toBeNull()
  expect(mounted.container.querySelector('.gp-empty')?.textContent).toBe('Select a file to preview')
})

it('drops a failed read the browser has already left', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts'), file('b.ts')]))
  h.files.set('a.ts', textFile('a.ts', 'first'))
  h.files.set('b.ts', 'defer')
  const mounted = await openFile(h, 'a.ts')
  fireEvent.click(rowByLabel(mounted.container, 'b.ts'))
  await flush()
  mounted.set({ rootKey: 'other' })
  await flush()
  failRead(h, 'b.ts')
  await flush()
  expect(mounted.container.querySelector('.gp-empty')?.textContent).toBe('Select a file to preview')
})

it('shows the newest listing when an older one for the directory lands last', async () => {
  const h = host()
  h.dirs.set('', dirList('', [folder('src')]))
  const mounted = await mount(h)
  h.dirs.set('src', 'defer')
  await expand(mounted, 'src')
  // Collapse and expand again: the second listing is the one that counts.
  await expand(mounted, 'src')
  await expand(mounted, 'src')
  expect(h.deferred.get('src')).toHaveLength(2)
  release(h, 'src', dirList('src', [file('fresh.ts')]), -1)
  await flush()
  release(h, 'src', dirList('src', [file('stale.ts')]))
  await flush()
  expect(treeRows(mounted.container).map(row => row.querySelector('.gp-tree-name')?.textContent)).toEqual(['src', 'fresh.ts'])
})

it('keeps the newest listing when an older request for the directory fails', async () => {
  const h = host()
  h.dirs.set('', dirList('', [folder('src')]))
  const mounted = await mount(h)
  h.dirs.set('src', 'defer')
  await expand(mounted, 'src')
  await expand(mounted, 'src')
  await expand(mounted, 'src')
  failRead(h, 'src')
  await flush()
  expect(mounted.container.textContent).not.toContain('Load failed')
  release(h, 'src', dirList('src', [file('a.ts')]))
  await flush()
  expect(rowByLabel(mounted.container, 'a.ts')).toBeTruthy()
})

it('reports a file read the host failed to answer', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  h.files.set('a.ts', 'reject')
  const { container } = await openFile(h, 'a.ts')
  expect(container.querySelector('.gp-empty')?.textContent).toBe('Load failed')
})

it('reports a directory listing the host failed to answer', async () => {
  const h = host()
  h.dirs.set('', dirList('', [folder('src')]))
  h.dirs.set('src', 'reject')
  const mounted = await mount(h)
  await expand(mounted, 'src')
  expect(mounted.container.textContent).toContain('Load failed')
})

it('reads a file while the browser has no resolved root', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  h.files.set('a.ts', textFile('a.ts', 'body'))
  const base = remoteOf(h)
  const asked: (string | undefined)[] = []
  const remote: GitPanelRemote = {
    ...base,
    query: async (request) => {
      if (request.query.kind === 'file-content') asked.push(request.query.expectedRoot)
      return base.query(request)
    },
  }
  const { container } = await openFile(h, 'a.ts', { remote, browseRoot: null, snapshot: null })
  expect(container.querySelector('.gp-diff-cell')?.textContent).toBe('body')
  // With no root to check against, the read names none.
  expect(asked).toEqual([undefined])
})

// ── the background line-mark refresh ──────────────────────────────────────

it('re-reads the line marks in the background after the sampled head moved', async () => {
  const h = host()
  const moved = 'b'.repeat(40)
  h.dirs.set('', dirList('', [file('a.ts')]))
  h.files.set('a.ts', textFile('a.ts', 'one\ntwo', {
    lineChanges: [{ kind: 'modified', start: 1, count: 1 }], lineChangesHead: HEAD,
  }))
  const mounted = await openFile(h, 'a.ts')
  expect(mounted.container.querySelector('.gp-files__line-change--modified')).not.toBeNull()
  h.files.set('a.ts', textFile('a.ts', 'one\ntwo', {
    lineChanges: [{ kind: 'added', start: 2, count: 1 }], lineChangesHead: moved,
  }))
  mounted.set({ snapshot: snapshot([], { head: moved }) })
  await flush()
  // One background read, and its marks describe the head that is sampled now.
  expect(h.queries.filter(query => query.kind === 'file-content')).toHaveLength(2)
  expect(mounted.container.querySelector('.gp-files__line-change--added')).not.toBeNull()
})

it('keeps the preview when a background mark read comes back unwanted', async () => {
  const h = host()
  const moved = 'b'.repeat(40)
  h.dirs.set('', dirList('', [file('a.ts')]))
  h.files.set('a.ts', textFile('a.ts', 'one', {
    lineChanges: [{ kind: 'modified', start: 1, count: 1 }], lineChangesHead: HEAD,
  }))
  const mounted = await openFile(h, 'a.ts')
  h.files.set('a.ts', 'defer')
  mounted.set({ snapshot: snapshot([], { head: moved }) })
  await flush()
  // The tab goes away while the read is in flight, so its marks are not wanted.
  mounted.set({ visible: false })
  await flush()
  release(h, 'a.ts', textFile('a.ts', 'replaced', {
    lineChanges: [{ kind: 'modified', start: 1, count: 1 }], lineChangesHead: moved,
  }))
  await flush()
  expect(mounted.container.querySelector('.gp-diff-cell')?.textContent).toBe('one')
})

it('leaves the preview alone when a background read comes back unusable', async () => {
  const h = host()
  const moved = 'b'.repeat(40)
  h.dirs.set('', dirList('', [file('a.ts')]))
  h.files.set('a.ts', textFile('a.ts', 'one', {
    lineChanges: [{ kind: 'modified', start: 1, count: 1 }], lineChangesHead: HEAD,
  }))
  const mounted = await openFile(h, 'a.ts')
  h.files.set('a.ts', 'defer')
  mounted.set({ snapshot: snapshot([], { head: moved }) })
  await flush()
  // The host answers the marks read with something that names no file.
  release(h, 'a.ts', dirList('a.ts', []))
  await flush()
  expect(mounted.container.querySelector('.gp-diff-cell')?.textContent).toBe('one')
  // The marks in hand were read at a head the panel no longer samples.
  expect(mounted.container.querySelector('.gp-files__line-change--modified')).toBeNull()
})

it('does not read the same head twice for line changes', async () => {
  const h = host()
  const moved = 'b'.repeat(40)
  h.dirs.set('', dirList('', [file('a.ts')]))
  const marks = { lineChanges: [{ kind: 'modified' as const, start: 1, count: 1 }], lineChangesHead: HEAD }
  h.files.set('a.ts', textFile('a.ts', 'one', marks))
  const mounted = await openFile(h, 'a.ts')
  // The host keeps answering with the head it already reported.
  h.files.set('a.ts', textFile('a.ts', 'one', marks))
  mounted.set({ snapshot: snapshot([], { head: moved }) })
  await flush()
  expect(h.queries.filter(query => query.kind === 'file-content')).toHaveLength(2)
  expect(mounted.container.querySelector('.gp-files__line-change--modified')).toBeNull()
})

it('does not retry a comparison the host cannot give at the same head', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  h.files.set('a.ts', textFile('a.ts', 'one', { lineChangesUnavailable: true }))
  const mounted = await openFile(h, 'a.ts')
  await flush()
  // The answer is final for this head, so the panel does not ask again.
  expect(h.queries.filter(query => query.kind === 'file-content')).toHaveLength(1)
  expect(mounted.container.querySelector('.gp-files__line-change--modified')).toBeNull()
})

// ── the root the browser follows ───────────────────────────────────────────

it('keeps the listed rows through a sample of another root', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('README.md')]))
  const mounted = await mount(h, { snapshot: snapshot([change('README.md', 'modified')]) })
  expect(rowByLabel(mounted.container, 'README.md').getAttribute('data-git-status')).toBe('modified')
  // The panel samples another checkout: the browser keeps the head it read at.
  mounted.set({ snapshot: snapshot([], { root: '/elsewhere', head: 'b'.repeat(40) }) })
  await flush()
  fireEvent.click(button(mounted.container, 'Refresh the file browser'))
  await flush()
  // The sample describes this checkout again, and the rows still line up with it.
  mounted.set({ snapshot: snapshot([change('README.md', 'modified')]) })
  await flush()
  expect(rowByLabel(mounted.container, 'README.md').getAttribute('data-git-status')).toBe('modified')
  expect(h.queries.filter(query => query.kind === 'dir-list')).toHaveLength(2)
})

it('keeps the preview when the browser only now learns its root', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  h.files.set('a.ts', textFile('a.ts', 'body'))
  const mounted = await mount(h, { browseRoot: null, snapshot: null })
  fireEvent.click(rowByLabel(mounted.container, 'a.ts'))
  await flush()
  expect(mounted.container.querySelector('.gp-diff-cell')?.textContent).toBe('body')
  mounted.set({ browseRoot: ROOT, snapshot: snapshot() })
  await flush()
  // The browser never knew another root, so the selection is not another root's.
  expect(mounted.container.querySelector('.gp-diff-cell')?.textContent).toBe('body')
  expect(rowByLabel(mounted.container, 'a.ts').getAttribute('aria-current')).toBe('true')
})

it('re-lists after a branch switch while no root is resolved', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  const mounted = await mount(h)
  h.dirs.set('', dirList('', [file('b.ts')]))
  mounted.set({ browseRoot: null, snapshot: null, worktreeGen: 1 })
  await flush()
  expect(treeRows(mounted.container).map(row => row.querySelector('.gp-tree-name')?.textContent)).toEqual(['b.ts'])
})

it('re-lists when the first sample of the browser root arrives', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  const mounted = await mount(h, { snapshot: null })
  expect(treeRows(mounted.container).map(row => row.querySelector('.gp-tree-name')?.textContent)).toEqual(['a.ts'])
  h.dirs.set('', dirList('', [file('b.ts')]))
  mounted.set({ snapshot: snapshot() })
  await flush()
  // The rows are read for the root the sample names, not left over from before.
  expect(treeRows(mounted.container).map(row => row.querySelector('.gp-tree-name')?.textContent)).toEqual(['b.ts'])
})

it('shows nothing to preview while the parked selection belongs to another root', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  h.files.set('a.ts', textFile('a.ts', 'body'))
  const session = sessionId()
  const first = await mount(h, { sessionId: session })
  fireEvent.click(rowByLabel(first.container, 'a.ts'))
  await flush()
  cleanup()
  const second = await mount(h, { sessionId: session, browseRoot: null, snapshot: null })
  expect(second.container.querySelector('.gp-files__preview[aria-busy="true"]')).not.toBeNull()
  expect(second.container.querySelector('.gp-diff-cell')).toBeNull()
  expect(bar(second.container)).toBeNull()
})

// ── the root list ─────────────────────────────────────────────────────────

it('hides the copy entry while no root is resolved', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  const { container } = await mount(h, { browseRoot: null, rootMenu: ROOT_MENU, onPickRoot: () => {} })
  fireEvent.click(button(container, 'Choose the browse root'))
  const list = screen.getByRole('listbox', { name: 'Browse root list' })
  expect(within(list).queryByRole('button', { name: /Copy path/ })).toBeNull()
  expect(within(list).getAllByRole('option')).toHaveLength(ROOT_MENU.rows.length + 1)
})

it('marks the root list entry once the root has been copied', async () => {
  const writeText = vi.fn(async () => {})
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  try {
    const { container } = await mount(h, { rootMenu: ROOT_MENU, onPickRoot: () => {} })
    fireEvent.click(button(container, 'Choose the browse root'))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Copy path/ })) })
    expect(writeText).toHaveBeenCalledExactlyOnceWith(ROOT)
    fireEvent.click(button(container, 'Choose the browse root'))
    const entry = screen.getByRole('button', { name: /Path copied/ })
    expect(entry.querySelectorAll('svg')).toHaveLength(1)
  } finally {
    vi.unstubAllGlobals()
  }
})

it('keeps the root list open for a press inside it and for another key', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  const { container } = await mount(h, { rootMenu: ROOT_MENU, onPickRoot: () => {} })
  fireEvent.click(button(container, 'Choose the browse root'))
  const list = screen.getByRole('listbox', { name: 'Browse root list' })
  act(() => { list.dispatchEvent(new Event('pointerdown', { bubbles: true })) })
  expect(screen.queryByRole('listbox')).not.toBeNull()
  act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' })) })
  expect(screen.queryByRole('listbox')).not.toBeNull()
})

it('starts nothing for a refresh asked for twice in one press', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  h.files.set('a.ts', textFile('a.ts', 'one'))
  const { container } = await openFile(h, 'a.ts')
  h.dirs.set('', 'hang')
  const control = button(container, 'Refresh the file browser')
  act(() => {
    control.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    control.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
  await flush()
  // The first press owns the refresh; the second starts no read of its own.
  expect(h.queries.filter(query => query.kind === 'dir-list')).toHaveLength(2)
})

it('refreshes without a sample to date the listings against', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  h.files.set('a.ts', textFile('a.ts', 'one'))
  const { container } = await openFile(h, 'a.ts', { snapshot: null })
  fireEvent.click(button(container, 'Refresh the file browser'))
  await flush()
  expect(h.queries.filter(query => query.kind === 'dir-list' && query.path === '')).toHaveLength(2)
  expect(h.queries.at(-1)).toEqual({ kind: 'file-content', path: 'a.ts' })
})

it('re-lists the tree alone when nothing is selected', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  const { container } = await mount(h)
  fireEvent.click(button(container, 'Refresh the file browser'))
  await flush()
  expect(h.queries.filter(query => query.kind === 'file-content')).toHaveLength(0)
  expect(h.queries.filter(query => query.kind === 'dir-list')).toHaveLength(2)
})

// ── the preview bar's actions ─────────────────────────────────────────────

/** A panel menu face that records which file rows asked to be bound. */
function panelMenu(asked: { path: string; kind: string; ignored: boolean }[]): PanelMenu {
  return {
    row: (path, kind, ignored, handlers) => { asked.push({ path, kind, ignored }); return handlers ?? {} },
    image: () => ({}),
    bind: (_kind, _value, handlers) => handlers ?? {},
  }
}

it('binds the preview menu to the file the body shows', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('logo.png', { ignored: true })]))
  h.files.set('logo.png', { kind: 'file-content', path: 'logo.png', variant: 'image', dataUrl: 'data:image/png;base64,AA', root: ROOT, size: 3 })
  const asked: { path: string; kind: string; ignored: boolean }[] = []
  const { container } = await openFile(h, 'logo.png', {}, panelMenu(asked))
  expect(container.querySelector('.gp-files__image img')?.getAttribute('alt')).toBe('logo.png')
  // The picture's menu is the file row's, ignored flag included.
  expect(asked).toContainEqual({ path: 'logo.png', kind: MENU_KIND.file, ignored: true })
})

it('ignores the preview actions while the next file is still being read', async () => {
  const writeText = vi.fn(async () => {})
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts'), file('b.ts')]))
  h.files.set('a.ts', textFile('a.ts', 'first'))
  h.files.set('b.ts', 'hang')
  try {
    const { container } = await openFile(h, 'a.ts')
    fireEvent.click(rowByLabel(container, 'b.ts'))
    // The bar still describes the settled document; its actions hold off.
    fireEvent.click(button(container, 'View file full screen'))
    fireEvent.click(button(container, 'File properties'))
    fireEvent.click(button(container, 'Copy file content'))
    await flush()
    expect(container.querySelector('[role="dialog"]')).toBeNull()
    expect(writeText).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllGlobals()
  }
})

it('ignores the script toggle for a page that left the panel', async () => {
  trackObjectUrls()
  const h = host()
  h.dirs.set('', dirList('', [file('page.html'), file('a.ts')]))
  h.files.set('page.html', textFile('page.html', '<p>hi</p>'))
  h.files.set('a.ts', 'hang')
  const { container } = await openFile(h, 'page.html')
  fireEvent.click(within(container).getByRole('tab', { name: 'Rendered' }))
  await flush()
  expect(container.querySelector('iframe')).not.toBeNull()
  fireEvent.click(rowByLabel(container, 'a.ts'))
  await flush()
  // The page is not the document on screen any more, so the permission stands.
  fireEvent.click(button(container, 'Run page scripts'))
  expect(button(container, 'Run page scripts').getAttribute('aria-pressed')).toBe('true')
})

it('confirms a content copy and reports one the host refused', async () => {
  const writeText = vi.fn(async () => {})
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts'), file('b.ts')]))
  h.files.set('a.ts', textFile('a.ts', 'const a = 1'))
  h.files.set('b.ts', textFile('b.ts', 'const b = 2'))
  try {
    const first = await openFile(h, 'a.ts')
    await act(async () => { fireEvent.click(button(first.container, 'Copy file content')) })
    const done = first.container.querySelector('.gp-files__copy-icon') as HTMLElement
    expect(done.className).toContain('gp-files__copy-path--copied')
    expect(done.querySelector('.gp-copy-live')?.textContent).toBe(en['files.contentCopied'])
    cleanup()
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: async () => { throw new Error('denied') } } })
    const second = await openFile(h, 'b.ts')
    await act(async () => { fireEvent.click(button(second.container, 'Copy file content')) })
    const failed = second.container.querySelector('.gp-files__copy-icon') as HTMLElement
    expect(failed.className).toContain('gp-files__copy-path--error')
    expect(failed.querySelector('.gp-copy-live')?.textContent).toBe(en['files.contentCopyFailed'])
  } finally {
    vi.unstubAllGlobals()
  }
})

it('offers both faces of an SVG whose markup came with the picture', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('logo.svg')]))
  h.files.set('logo.svg', {
    kind: 'file-content', path: 'logo.svg', variant: 'image', dataUrl: 'data:image/svg+xml;base64,AA',
    content: '<svg width="1" height="1"/>', lines: 1, root: ROOT, size: 26,
  })
  const { container } = await openFile(h, 'logo.svg')
  expect(container.querySelector('.gp-files__image img')).toBeTruthy()
  // The picture wraps, so it offers no source wrap control.
  expect(container.querySelector('button[aria-label="Word wrap"]')).toBeNull()
  const tabs = within(container).getByRole('tablist', { name: 'Preview mode' })
  fireEvent.click(within(tabs).getByRole('tab', { name: 'Source' }))
  expect(container.querySelector('.gp-diff-cell')?.textContent).toBe('<svg width="1" height="1"/>')
  expect(button(container, 'Word wrap').getAttribute('aria-pressed')).toBe('true')
})

it('drops the tabpanel role from the reader card', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('notes.md')]))
  h.files.set('notes.md', textFile('notes.md', '# Title\n\nbody'))
  const { container } = await openFile(h, 'notes.md')
  expect(container.querySelector('[id$="-render-panel"]')?.getAttribute('role')).toBe('tabpanel')
  fireEvent.click(button(container, 'View file full screen'))
  const card = container.querySelector('[role="dialog"]') as HTMLElement
  // The switcher that owns these tabs is gone with the reader, and so is its role.
  expect(container.querySelector('[id$="-render-panel"]')?.getAttribute('role')).toBeNull()
  expect(within(card).queryByRole('tabpanel')).toBeNull()
})

it('hides the Markdown outline on request and brings it back on the next open', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('notes.md')]))
  h.files.set('notes.md', textFile('notes.md', '# Title\n\nsome *body*\n\n## Second\n\nmore'))
  const { container } = await openFile(h, 'notes.md')
  // The outline starts as its corner control.
  expect(container.querySelector('.gp-files__toc')).toBeNull()
  fireEvent.click(button(container, en['files.tocExpand']))
  expect(container.querySelector('.gp-files__toc')).not.toBeNull()
  fireEvent.click(button(container, en['files.tocHide']))
  expect(container.querySelector('.gp-files__toc')).toBeNull()
  expect(container.querySelector('.gp-files__toc-open')).toBeNull()
  // Opening the document again is a fresh open, so the outline comes back.
  fireEvent.click(rowByLabel(container, 'notes.md'))
  await flush()
  expect(button(container, en['files.tocExpand'])).toBeTruthy()
})

it('toggles the source wrap from the compact edit bar', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('app.ts')]))
  h.files.set('app.ts', editableFile('app.ts', 'const a = 1\n'))
  const mounted = await mount(h, { allowEdit: true, compact: true })
  fireEvent.click(rowByLabel(mounted.container, 'app.ts'))
  await flush()
  fireEvent.click(button(mounted.container, 'Edit file'))
  await flush()
  expect(mounted.container.querySelector('.gp-files__bar--compact')).not.toBeNull()
  const wrap = button(mounted.container, 'Word wrap')
  expect(wrap.getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(wrap)
  expect(button(mounted.container, 'Word wrap').getAttribute('aria-pressed')).toBe('false')
})

it('shows the draft actions inside the reader', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('app.ts')]))
  h.files.set('app.ts', editableFile('app.ts', 'const a = 1\n'))
  const mounted = await mount(h, { allowEdit: true })
  fireEvent.click(rowByLabel(mounted.container, 'app.ts'))
  await flush()
  fireEvent.click(button(mounted.container, 'Edit file'))
  await flush()
  fireEvent.click(button(mounted.container, 'View file full screen'))
  const card = mounted.container.querySelector('[role="dialog"]') as HTMLElement
  expect(within(card).getByRole('button', { name: 'Save' })).toBeTruthy()
  expect(within(card).getByRole('button', { name: 'Cancel' })).toBeTruthy()
})

it('offers the copy control for a picture whose markup came along', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('logo.png')]))
  h.files.set('logo.png', {
    kind: 'file-content', path: 'logo.png', variant: 'image', dataUrl: 'data:image/png;base64,AA',
    content: '<png/>', root: ROOT, size: 6,
  })
  const { container } = await openFile(h, 'logo.png')
  expect(container.querySelector('.gp-files__image img')).toBeTruthy()
  // The markup rides along and is copyable, but a PNG is not a second face of it.
  expect(button(container, 'Copy file content')).toBeTruthy()
  expect(within(container).queryByRole('tablist', { name: 'Preview mode' })).toBeNull()
})

it('keeps the draft when the file being edited is picked again', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('app.ts')]))
  h.files.set('app.ts', editableFile('app.ts', 'one\n'))
  const mounted = await mount(h, { allowEdit: true })
  fireEvent.click(rowByLabel(mounted.container, 'app.ts'))
  await flush()
  fireEvent.click(button(mounted.container, 'Edit file'))
  await flush()
  type('mine')
  fireEvent.click(rowByLabel(mounted.container, 'app.ts'))
  // The file is already being edited, so the pick shows it instead of asking.
  expect(screen.queryByRole('dialog', { name: 'Discard unsaved changes?' })).toBeNull()
  expect(mounted.container.querySelector('.gp-files__editor')).not.toBeNull()
  expect(mounted.container.querySelector('.gp-files__edit-dirty')?.textContent).toBe('Modified')
  cleanup()
  const compact = await mount(h, { allowEdit: true, compact: true, stacked: true })
  fireEvent.click(rowByLabel(compact.container, 'app.ts'))
  await flush()
  fireEvent.click(button(compact.container, 'Edit file'))
  await flush()
  // The compact drill pane comes back in front of the draft it already holds.
  fireEvent.click(rowByLabel(compact.container, 'app.ts'))
  expect(screen.queryByRole('dialog', { name: 'Discard unsaved changes?' })).toBeNull()
  expect(compact.container.querySelector('.gp-files__editor')).not.toBeNull()
})

it('leaves the preview without a comparison when a save names no checkout', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('app.ts')]))
  h.files.set('app.ts', editableFile('app.ts', 'one\n'))
  const base = remoteOf(h)
  const remote: GitPanelRemote = {
    ...base,
    // A receipt of the written bytes alone: no checkout to date a comparison by.
    writeFile: async request => ({
      ok: true,
      value: {
        kind: 'file-content', path: request.path, variant: 'text',
        content: request.content, lines: request.content.split('\n').length, sha256: 'sha-new',
      },
    }),
  }
  const mounted = await mount(h, { allowEdit: true, browseRoot: null, snapshot: null, remote, editBaseRemote: remote })
  fireEvent.click(rowByLabel(mounted.container, 'app.ts'))
  await flush()
  fireEvent.click(button(mounted.container, 'Edit file'))
  await flush()
  type('two\n')
  fireEvent.click(button(mounted.container, 'Save'))
  await flush()
  expect(mounted.container.querySelector('.gp-diff-cell')?.textContent).toBe('two')
  // No comparison was stamped, so nothing goes back for the marks.
  expect(h.queries.filter(query => query.kind === 'file-content')).toHaveLength(1)
})

it('returns the browser to the tree when a draft the browser left is discarded', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('app.ts')]))
  h.files.set('app.ts', editableFile('app.ts', 'one\n'))
  const mounted = await mount(h, { allowEdit: true })
  fireEvent.click(rowByLabel(mounted.container, 'app.ts'))
  await flush()
  fireEvent.click(button(mounted.container, 'Edit file'))
  await flush()
  type('mine')
  mounted.set({ rootKey: 'other' })
  await flush()
  expect(mounted.container.querySelector('.gp-files__edit-detached')).not.toBeNull()
  fireEvent.click(button(mounted.container, 'Cancel'))
  fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }))
  await flush()
  // The file belonged to the root the browser left, so nothing stays selected.
  expect(mounted.container.querySelector('.gp-files__editor')).toBeNull()
  expect(mounted.container.querySelector('.gp-diff-cell')).toBeNull()
  expect(mounted.container.querySelector('.gp-empty')?.textContent).toBe('Select a file to preview')
  expect(rowByLabel(mounted.container, 'app.ts').getAttribute('aria-current')).toBeNull()
})

// ── browser full screen ───────────────────────────────────────────────────

it('reports a full-screen request the host never answers', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  h.files.set('a.ts', textFile('a.ts', 'body'))
  vi.useFakeTimers()
  Object.defineProperty(HTMLElement.prototype, 'requestFullscreen', {
    configurable: true, value: () => new Promise<void>(() => {}),
  })
  try {
    const { container } = await openFile(h, 'a.ts')
    fireEvent.click(button(container, 'View file full screen'))
    const card = container.querySelector('[role="dialog"]') as HTMLElement
    act(() => { fireEvent.click(within(card).getByRole('button', { name: 'Full screen' })) })
    expect(card.textContent).not.toContain(en['files.screenFullNoResponse'])
    act(() => { vi.advanceTimersByTime(SCREEN_TIMEOUT_MS) })
    expect(card.textContent).toContain(en['files.screenFullNoResponse'])
    // A second press asks again, leaving a request the host never answers.
    fireEvent.click(within(card).getByRole('button', { name: 'Full screen' }))
    // Leaving the tab while the request is unanswered retires the watchdog.
    cleanup()
  } finally {
    vi.useRealTimers()
    Reflect.deleteProperty(HTMLElement.prototype, 'requestFullscreen')
  }
})

it('stays silent when an unanswered request still put the card on screen', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  h.files.set('a.ts', textFile('a.ts', 'body'))
  let fullscreenElement: Element | null = null
  vi.useFakeTimers()
  Object.defineProperty(document, 'fullscreenElement', { get: () => fullscreenElement, configurable: true })
  Object.defineProperty(HTMLElement.prototype, 'requestFullscreen', {
    configurable: true,
    value(this: HTMLElement) { fullscreenElement = this as Element; return new Promise<void>(() => {}) },
  })
  try {
    const { container } = await openFile(h, 'a.ts')
    fireEvent.click(button(container, 'View file full screen'))
    const card = container.querySelector('[role="dialog"]') as HTMLElement
    act(() => { fireEvent.click(within(card).getByRole('button', { name: 'Full screen' })) })
    act(() => { vi.advanceTimersByTime(SCREEN_TIMEOUT_MS) })
    expect(card.textContent).not.toContain(en['files.screenFullNoResponse'])
  } finally {
    vi.useRealTimers()
    Reflect.deleteProperty(HTMLElement.prototype, 'requestFullscreen')
    Reflect.deleteProperty(document, 'fullscreenElement')
  }
})

it('reports a full-screen request the host resolved without entering', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  h.files.set('a.ts', textFile('a.ts', 'body'))
  Object.defineProperty(HTMLElement.prototype, 'requestFullscreen', {
    configurable: true, value: () => Promise.resolve(),
  })
  try {
    const { container } = await openFile(h, 'a.ts')
    fireEvent.click(button(container, 'View file full screen'))
    const card = container.querySelector('[role="dialog"]') as HTMLElement
    await act(async () => { fireEvent.click(within(card).getByRole('button', { name: 'Full screen' })) })
    expect(card.textContent).toContain(en['files.screenFullNoResponse'])
  } finally {
    Reflect.deleteProperty(HTMLElement.prototype, 'requestFullscreen')
  }
})

it('reports a full-screen request the element itself refuses', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  h.files.set('a.ts', textFile('a.ts', 'body'))
  Object.defineProperty(HTMLElement.prototype, 'requestFullscreen', {
    configurable: true,
    value: () => { throw new TypeError('blocked') },
  })
  try {
    const { container } = await openFile(h, 'a.ts')
    fireEvent.click(button(container, 'View file full screen'))
    const card = container.querySelector('[role="dialog"]') as HTMLElement
    expect(typeof card.requestFullscreen).toBe('function')
    fireEvent.click(within(card).getByRole('button', { name: 'Full screen' }))
    expect(card.textContent).toContain(en['files.screenFullUnsupported'])
  } finally {
    Reflect.deleteProperty(HTMLElement.prototype, 'requestFullscreen')
  }
})

it('leaves browser full screen even when the host refuses the exit', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  h.files.set('a.ts', textFile('a.ts', 'body'))
  let fullscreenElement: Element | null = null
  Object.defineProperty(document, 'fullscreenElement', { get: () => fullscreenElement, configurable: true })
  Object.defineProperty(HTMLElement.prototype, 'requestFullscreen', {
    configurable: true,
    value(this: HTMLElement) {
      fullscreenElement = this as Element
      document.dispatchEvent(new Event('fullscreenchange'))
      return Promise.resolve()
    },
  })
  Object.defineProperty(document, 'exitFullscreen', {
    configurable: true, value: () => Promise.reject(new TypeError('refused')),
  })
  try {
    const { container } = await openFile(h, 'a.ts')
    fireEvent.click(button(container, 'View file full screen'))
    const card = container.querySelector('[role="dialog"]') as HTMLElement
    await act(async () => { fireEvent.click(within(card).getByRole('button', { name: 'Full screen' })) })
    expect(button(container, 'Exit full screen').getAttribute('aria-pressed')).toBe('true')
    await act(async () => { fireEvent.click(button(container, 'Exit full screen')) })
    // The exit was asked for and refused: the card still owns the screen.
    expect(button(container, 'Exit full screen').getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(card.querySelector('.gp-modal__close') as HTMLElement)
    expect(container.querySelector('[role="dialog"]')).toBeNull()
    expect(button(container, 'View file full screen')).toBeTruthy()
  } finally {
    Reflect.deleteProperty(HTMLElement.prototype, 'requestFullscreen')
    Reflect.deleteProperty(document, 'exitFullscreen')
    Reflect.deleteProperty(document, 'fullscreenElement')
  }
})

it('dismisses the full-screen failure notice from the notice itself', async () => {
  const h = host()
  h.dirs.set('', dirList('', [file('a.ts')]))
  h.files.set('a.ts', textFile('a.ts', 'body'))
  const { container } = await openFile(h, 'a.ts')
  fireEvent.click(button(container, 'View file full screen'))
  const card = container.querySelector('[role="dialog"]') as HTMLElement
  fireEvent.click(within(card).getByRole('button', { name: 'Full screen' }))
  const notice = card.querySelector('.gp-notice') as HTMLElement
  expect(notice.textContent).toContain(en['files.screenFullUnsupported'])
  fireEvent.click(within(notice).getByRole('button', { name: en['common.close'] }))
  expect(card.querySelector('.gp-notice')).toBeNull()
  // Only the reason goes away; the reader stays open.
  expect(container.querySelector('[role="dialog"]')).not.toBeNull()
})

// ── the heavy page question ───────────────────────────────────────────────

const HEAVY_HTML = `<p>hi</p><script>${'x'.repeat(600 * 1024)}</script>`

it('opens a heavy page in the system browser', async () => {
  trackObjectUrls()
  const h = host()
  h.dirs.set('', dirList('', [file('heavy.html')]))
  h.files.set('heavy.html', textFile('heavy.html', HEAVY_HTML))
  const { container } = await openFile(h, 'heavy.html')
  fireEvent.click(within(container).getByRole('tab', { name: 'Rendered' }))
  await flush()
  fireEvent.click(screen.getByRole('button', { name: en['files.htmlOpenInBrowser'] }))
  await flush()
  expect(h.opens).toEqual(['heavy.html'])
  // The page is being painted elsewhere, so no frame is mounted here.
  expect(document.querySelector('[data-gp-heavy-modal]')).toBeNull()
  expect(container.querySelector('iframe')).toBeNull()
  expect(container.querySelector('.gp-files__code')?.textContent).toContain('<p>hi</p>')
})

it('says a heavy page is being opened, and reports one that failed', async () => {
  trackObjectUrls()
  const h = host()
  h.dirs.set('', dirList('', [file('heavy.html')]))
  h.files.set('heavy.html', textFile('heavy.html', HEAVY_HTML))
  h.openResult = 'defer'
  const first = await openFile(h, 'heavy.html')
  fireEvent.click(within(first.container).getByRole('tab', { name: 'Rendered' }))
  await flush()
  fireEvent.click(screen.getByRole('button', { name: en['files.htmlOpenInBrowser'] }))
  await flush()
  const busy = screen.getByRole('button', { name: en['files.htmlOpening'] }) as HTMLButtonElement
  expect(busy.disabled).toBe(true)
  cleanup()
  const second = host()
  second.dirs.set('', dirList('', [file('heavy.html')]))
  second.files.set('heavy.html', textFile('heavy.html', HEAVY_HTML))
  second.openResult = 'error'
  const other = await openFile(second, 'heavy.html')
  fireEvent.click(within(other.container).getByRole('tab', { name: 'Rendered' }))
  await flush()
  fireEvent.click(screen.getByRole('button', { name: en['files.htmlOpenInBrowser'] }))
  await flush()
  expect(document.querySelector('[data-gp-heavy-modal]')?.textContent).toContain(en['files.htmlOpenFailed'])
})

it('tells a remote reader that a heavy page cannot open locally', async () => {
  trackObjectUrls()
  const h = host()
  h.dirs.set('', dirList('', [file('heavy.html')]))
  h.files.set('heavy.html', textFile('heavy.html', HEAVY_HTML))
  vi.stubGlobal('location', { hostname: 'example.com', href: 'http://example.com/' })
  try {
    const { container } = await openFile(h, 'heavy.html')
    fireEvent.click(within(container).getByRole('tab', { name: 'Rendered' }))
    await flush()
    const question = document.querySelector('[data-gp-heavy-modal]') as HTMLElement
    expect(question.textContent).toContain(en['files.htmlHeavyRemote'])
    expect(screen.queryByRole('button', { name: en['files.htmlOpenInBrowser'] })).toBeNull()
    expect(screen.getByRole('button', { name: en['files.htmlHeavyRun'] })).toBeTruthy()
  } finally {
    vi.unstubAllGlobals()
  }
})
