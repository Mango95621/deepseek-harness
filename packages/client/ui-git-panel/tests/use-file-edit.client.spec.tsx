// @vitest-environment jsdom
/**
 * useFileEdit: the file browser's edit state — entering and leaving edit mode,
 * the compare-and-swap save with its pre-save syntax check, the conflict and
 * failure notices, the reload, and the unsaved-change guards.
 *
 * The editor chunk is the seam replaced here: CodeMirror owns the buffer and
 * the hook never renders it. `loadEditorChunk` answers on demand, so a draft can
 * be opened with the chunk warm or cold, and the editor's handle is planted
 * through the props the hook hands `FileEditor` — the same hand-over the real
 * component performs when it mounts the view.
 *
 * The promises pinned here: a draft records the bytes, the hash and the root it
 * was read from; a save writes the editor's text against that hash; a document
 * the check refuses never reaches the host; every failure answer becomes the
 * notice that names the way forward; and leaving with unsaved text asks first.
 */
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { GitKey } from '../src/client/locales.ts'
import type { GitPanelRemote } from '../src/client/rpc.ts'
import type {
  GitQuery, GitQueryRequest, GitQueryResponse, GitQueryResult, GitWriteFileRequest, GitWriteFileResult,
} from '../src/client/types.ts'
import type { EditDraft } from '../src/client/edit-store.ts'
import type { EditorHandle } from '../src/client/editor-chunk.ts'
import type { EditNotice, EditNoticeActions } from '../src/client/edit-notice.tsx'
import type { FileState } from '../src/client/files-preview.tsx'
import { discardUnsavedEdit, resetEditStore, stashDraft } from '../src/client/edit-store.ts'
import { useFileEdit } from '../src/client/use-file-edit.ts'

/** The lazily loaded editor chunk; `loaded` decides whether a press loads it. */
const editor = vi.hoisted(() => ({
  loaded: false,
  loads: 0,
  failNext: false,
  validateYaml: (_text: string): { line: number; column: number; message: string; count: number } | null => null,
}))

/** The chunk the mocked loader hands the hook. */
const chunkOf = () => ({
  createEditor: (): never => { throw new Error('the editor is never mounted here') },
  validateYaml: editor.validateYaml,
})

vi.mock('../src/client/FileEditor.tsx', () => ({
  editorChunkIfLoaded: () => (editor.loaded ? chunkOf() : null),
  loadEditorChunk: () => {
    editor.loads += 1
    if (editor.failNext) {
      editor.failNext = false
      return Promise.reject(new Error('the chunk is unavailable'))
    }
    editor.loaded = true
    return Promise.resolve(chunkOf())
  },
  FileEditor: () => null,
}))

/** Every confirmation the hook raised, so a test can answer it. */
const confirms = vi.hoisted(() => ({ calls: [] as Array<Parameters<typeof renderConfirmModal>[0]> }))
/** Every notice and its actions, in the order the hook built them. */
const notices = vi.hoisted(() => ({ calls: [] as Array<{ notice: EditNotice | null; actions: EditNoticeActions }> }))

vi.mock('../src/client/ops-modals.tsx', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/client/ops-modals.tsx')>()
  return {
    ...real,
    renderConfirmModal: (cb: Parameters<typeof real.renderConfirmModal>[0]) => {
      confirms.calls.push(cb)
      return real.renderConfirmModal(cb)
    },
  }
})

vi.mock('../src/client/edit-notice.tsx', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/client/edit-notice.tsx')>()
  return {
    ...real,
    renderEditNotice: (notice: EditNotice | null, cb: EditNoticeActions) => {
      notices.calls.push({ notice, actions: cb })
      return real.renderEditNotice(notice, cb)
    },
  }
})

import type { renderConfirmModal } from '../src/client/ops-modals.tsx'

const t = (key: GitKey): string => key

type TextFile = Extract<FileState, { kind: 'text' }>

/** A loadable JSON file the host offers to edit. */
const textFile = (overrides: Partial<TextFile> = {}): TextFile => ({
  kind: 'text', path: 'app.json', content: '{ "a": 1 }', lines: 1,
  root: '/repo', sha256: 'sha-a', edit: { ok: true, eol: 'lf', bom: false }, ...overrides,
})

const okRead = (content: string, sha256: string): GitQueryResponse => ({
  ok: true,
  value: {
    kind: 'file-content', path: 'app.json', root: '/repo', variant: 'text', content, sha256,
    edit: { ok: true, eol: 'lf', bom: false },
  },
})

const okWrite = (root: string | undefined): GitWriteFileResult => ({
  ok: true,
  value: {
    kind: 'file-content', path: 'app.json', variant: 'text', content: 'written', lines: 1,
    sha256: 'sha-b', edit: { ok: true, eol: 'lf', bom: false },
    ...(root === undefined ? {} : { root }),
  },
})

const unused = async (): Promise<never> => { throw new Error('the edit flow only reads and writes') }

/** The successful file-content reply inside a query response; the cases that
 * retarget one answer build it from this. */
function contentReply (response: GitQueryResponse): Extract<GitQueryResult, { kind: 'file-content' }> {
  if (!response.ok || response.value.kind !== 'file-content') throw new Error('the case answers with a file-content reply')
  return response.value
}

/** A complete remote whose unused methods fail loudly. */
const remoteOf = (query: GitPanelRemote['query'], writeFile: GitPanelRemote['writeFile']): GitPanelRemote =>
  ({ query, writeFile, snapshot: unused, run: unused, suggest: unused, version: unused, openFile: unused })

/** A handle standing in for the mounted editor's buffer. */
function fakeHandle (text: string, selection = { anchor: 2, head: 5 }) {
  const replaced: Array<readonly [string, string]> = []
  return {
    replaced,
    getText: (): string => text,
    getSelection: (): { anchor: number; head: number } => selection,
    setWrap: (): void => {},
    setReadOnly: (): void => {},
    replaceAll: (next: string, baseline: string): void => { replaced.push([next, baseline]) },
    markClean: (): void => {},
    focus: (): void => {},
    destroy: (): void => {},
  }
}

interface Control {
  file: FileState
  rootKey: string
  rootPath: string | null
  allowEdit: boolean
  restoreSelected: string | null
  /** Holds every write reply until the test settles it. */
  hold: Promise<void> | null
  /** Holds every file read until the test settles it. */
  readHold: Promise<void> | null
  readonly writes: GitWriteFileRequest[]
  readonly reads: GitQuery[]
  readonly saved: Array<{ readonly written: boolean }>
  written: number
  detachedEnds: number
  write: GitWriteFileResult
  read: GitQueryResponse
}

function mountEdit (start: Partial<Pick<Control, 'file' | 'rootKey' | 'rootPath' | 'allowEdit' | 'restoreSelected'>> = {}) {
  const control: Control = {
    file: start.file ?? textFile(),
    rootKey: start.rootKey ?? 'repo-a',
    rootPath: start.rootPath === undefined ? '/repo' : start.rootPath,
    allowEdit: start.allowEdit ?? true,
    restoreSelected: start.restoreSelected ?? null,
    hold: null,
    readHold: null,
    writes: [], reads: [], saved: [], written: 0, detachedEnds: 0,
    write: okWrite('/repo'),
    read: okRead('{ "a": 1 }', 'sha-a'),
  }
  const remote = remoteOf(
    async (request: GitQueryRequest) => {
      control.reads.push(request.query)
      if (control.readHold !== null) await control.readHold
      return control.read
    },
    async (request) => {
      control.writes.push(request)
      if (control.hold !== null) await control.hold
      return control.write
    },
  )
  const mounted = renderHook(() => useFileEdit({
    remote,
    sessionId: 'sess',
    file: control.file,
    rootKey: control.rootKey,
    rootPath: control.rootPath,
    allowEdit: control.allowEdit,
    restoreSelected: control.restoreSelected,
    onSaved: (_value, written) => { control.saved.push({ written }) },
    onWritten: () => { control.written += 1 },
    onDetachedEnd: () => { control.detachedEnds += 1 },
    t,
  }))
  return { control, ...mounted }
}

type Api = ReturnType<typeof useFileEdit>

/** The draft the hook holds; every caller here has just opened one. */
const draftOf = (api: Api): EditDraft => {
  if (api.draft === null) throw new Error('no draft is open')
  return api.draft
}

/** The props the hook hands the editor component (the hand-over seam). */
const propsOf = (api: Api): Record<string, unknown> => {
  const node = api.editorNode(false, false)
  if (node === null) throw new Error('no editor is offered')
  return node.props as Record<string, unknown>
}

/** Plant a buffer, as the mounted editor does through its handle ref. */
const plant = (api: Api, handle: ReturnType<typeof fakeHandle>): void => {
  ;(propsOf(api).handleRef as { current: EditorHandle | null }).current = handle
}

const markDirty = (api: Api, dirty: boolean): void => {
  ;(propsOf(api).onDirty as (value: boolean) => void)(dirty)
}

/** Ask for a reload through the notice bar's own action. */
const pressReload = (): void => { notices.calls.at(-1)?.actions.reload() }

/** Render the confirmation the hook raised; the dialog itself is built on demand. */
const showConfirm = (api: Api): void => { api.confirmNode(null) }

const answerConfirm = (): void => { confirms.calls.at(-1)?.onConfirm() }

const lastNotice = (): EditNotice | null => notices.calls.at(-1)?.notice ?? null

beforeEach(() => {
  resetEditStore()
  editor.loaded = false
  editor.loads = 0
  editor.failNext = false
  editor.validateYaml = () => null
  confirms.calls.length = 0
  notices.calls.length = 0
})

afterEach(() => {
  cleanup()
  resetEditStore()
})

it('starting an edit records the bytes, the hash and the root they were read from', async () => {
  editor.loaded = true
  const { control, result } = mountEdit()
  act(() => { result.current.start() })
  await act(async () => {})

  const draft = draftOf(result.current)
  expect(draft.path).toBe('app.json')
  expect(draft.text, 'the buffer starts as the disk version').toBe('{ "a": 1 }')
  expect(draft.baseline, 'the baseline is what "modified" is measured against').toBe('{ "a": 1 }')
  expect(draft.baseSha256, 'a save compares against the bytes that were read').toBe('sha-a')
  expect(draft.eol).toBe('lf')
  expect(draft.bom).toBe(false)
  expect(draft.rootKey).toBe('repo-a')
  expect(draft.rootPath, 'the absolute root comes from the file itself').toBe('/repo')
  expect(result.current.dirty).toBe(false)
  expect(result.current.availability).toEqual({ state: 'ready' })
  expect(control.writes, 'entering edit mode writes nothing').toEqual([])
})

it('pressing edit with a cold chunk reports the load and then opens the draft', async () => {
  const { result } = mountEdit()
  act(() => { result.current.start() })
  expect(result.current.starting, 'the press is reported while the chunk loads').toBe(true)
  expect(result.current.draft, 'no draft exists before the editor can be built').toBe(null)

  await act(async () => {})
  expect(editor.loads).toBe(1)
  expect(result.current.starting).toBe(false)
  expect(result.current.draft?.text).toBe('{ "a": 1 }')
})

it('a chunk that will not load offers the retry, and the retry opens the draft', async () => {
  editor.failNext = true
  const { result } = mountEdit()
  act(() => { result.current.start() })
  await act(async () => {})
  expect(result.current.draft).toBe(null)
  expect(result.current.starting, 'a failed load is not a load in flight').toBe(false)
  expect(lastNotice(), 'the failure names the editor chunk').toEqual({ kind: 'chunk-failed' })
  const retry = notices.calls.at(-1)?.actions.retryChunk

  act(() => { retry?.() })
  await act(async () => {})
  expect(result.current.draft?.path).toBe('app.json')
})

it('a file the host does not offer for editing opens nothing', async () => {
  editor.loaded = true
  const binary = mountEdit({ file: { kind: 'binary', path: 'logo.png' } })
  expect(binary.result.current.availability, 'a binary file has no edit entry').toEqual({ state: 'hidden' })
  act(() => { binary.result.current.start() })
  await act(async () => {})
  expect(binary.result.current.draft).toBe(null)

  const blocked = mountEdit({ file: textFile({ edit: { ok: false, reason: 'read-only' } }) })
  expect(blocked.result.current.availability, 'a blocked file says why the button is off').toEqual({ state: 'disabled', reason: 'files.editBlockedReadOnly' })
  act(() => { blocked.result.current.start() })
  await act(async () => {})
  expect(blocked.result.current.draft).toBe(null)

  const noHash = textFile()
  delete (noHash as { sha256?: string }).sha256
  const unhashed = mountEdit({ file: noHash })
  expect(unhashed.result.current.availability, 'without a hash there is nothing to compare a save against').toEqual({ state: 'hidden' })
  act(() => { unhashed.result.current.start() })
  await act(async () => {})
  expect(unhashed.result.current.draft).toBe(null)
})

it('the host edit switch hides the entry', async () => {
  editor.loaded = true
  const { result } = mountEdit({ allowEdit: false })
  expect(result.current.availability, 'no edit entry is offered at all').toEqual({ state: 'hidden' })
})

it('a second press while a draft is open opens nothing new', async () => {
  editor.loaded = true
  const { result } = mountEdit()
  act(() => { result.current.start() })
  await act(async () => {})
  const first = draftOf(result.current)
  act(() => { result.current.start() })
  await act(async () => {})
  expect(draftOf(result.current)).toBe(first)
})

it('saving writes the editor text against the base hash and leaves edit mode', async () => {
  editor.loaded = true
  const { control, result } = mountEdit()
  act(() => { result.current.start() })
  await act(async () => {})
  plant(result.current, fakeHandle('{ "a": 2 }'))
  act(() => { markDirty(result.current, true) })
  expect(result.current.dirty).toBe(true)

  act(() => { result.current.save() })
  await act(async () => {})
  expect(control.writes, 'the write is tagged with the root the draft was read from').toEqual([{
    sessionId: 'sess', repo: 'repo-a', expectedRoot: '/repo',
    path: 'app.json', content: '{ "a": 2 }', baseSha256: 'sha-a',
  }])
  expect(result.current.draft, 'a landed save leaves edit mode').toBe(null)
  expect(result.current.dirty).toBe(false)
  expect(control.written, 'any landed write is announced to the panel').toBe(1)
  expect(control.saved, 'the preview is handed the saved bytes').toEqual([{ written: true }])
})

it('an invalid document is refused before the host is asked', async () => {
  editor.loaded = true
  const { control, result } = mountEdit()
  act(() => { result.current.start() })
  await act(async () => {})
  plant(result.current, fakeHandle('{ "a": }'))
  act(() => { markDirty(result.current, true) })

  act(() => { result.current.save() })
  await act(async () => {})
  expect(control.writes, 'the host never sees an invalid document').toEqual([])
  expect(result.current.draft, 'the draft is kept for the fix').not.toBe(null)
  expect(lastNotice()?.kind).toBe('syntax')

  act(() => { notices.calls.at(-1)?.actions.saveAnyway() })
  await act(async () => {})
  expect(control.writes.map(request => request.content), 'saving anyway writes what the check refused').toEqual(['{ "a": }'])
})

it('a document no check applies to is written as it stands', async () => {
  editor.loaded = true
  const { control, result } = mountEdit({ file: textFile({ path: 'notes.md' }) })
  act(() => { result.current.start() })
  await act(async () => {})
  plant(result.current, fakeHandle('# notes'))
  act(() => { markDirty(result.current, true) })
  act(() => { result.current.save() })
  await act(async () => {})
  expect(control.writes.map(request => request.content), 'the editor language picks the check, and this one has none').toEqual(['# notes'])
})

it('a restored YAML draft is written while its editor chunk is still loading', async () => {
  const writes: GitWriteFileRequest[] = []
  const remote = remoteOf(
    () => Promise.resolve({ ok: false, error: { code: 'git-error', message: 'transport' } }),
    (request) => { writes.push(request); return Promise.resolve(okWrite('/repo')) },
  )
  const draft: EditDraft = {
    id: 9300, path: 'conf/app.yaml', remote, rootKey: 'repo-a', rootPath: '/repo',
    baseSha256: 'sha-a', baseline: 'a: 1', eol: 'lf', bom: false, text: 'a: 2', dirty: true,
  }
  stashDraft('sess', draft)
  const { result } = mountEdit({ restoreSelected: 'conf/app.yaml', file: textFile({ path: 'conf/app.yaml' }) })
  // The chunk holding the YAML grammar has not arrived yet; the draft's own
  // text is what gets written, unchecked.
  act(() => { result.current.save() })
  await act(async () => {})
  expect(writes).toEqual([{
    sessionId: 'sess', repo: 'repo-a', expectedRoot: '/repo', path: 'conf/app.yaml', content: 'a: 2', baseSha256: 'sha-a',
  }])
})

it('a YAML document is checked by the editor chunk before the write', async () => {
  editor.loaded = true
  editor.validateYaml = text => (text === 'bad: [' ? { line: 1, column: 6, message: 'bad flow', count: 1 } : null)
  const { control, result } = mountEdit({ file: textFile({ path: 'conf/app.yaml' }) })
  act(() => { result.current.start() })
  await act(async () => {})
  plant(result.current, fakeHandle('bad: ['))
  act(() => { markDirty(result.current, true) })
  act(() => { result.current.save() })
  await act(async () => {})
  expect(control.writes, 'the chunk owns the YAML grammar').toEqual([])
  expect(lastNotice()?.kind).toBe('syntax')
})

it('an XML document is checked by the browser parser before the write', async () => {
  editor.loaded = true
  const { control, result } = mountEdit({ file: textFile({ path: 'conf/app.xml' }) })
  act(() => { result.current.start() })
  await act(async () => {})
  plant(result.current, fakeHandle('<a></b>'))
  act(() => { markDirty(result.current, true) })
  act(() => { result.current.save() })
  await act(async () => {})
  expect(control.writes).toEqual([])
  expect(lastNotice()?.kind).toBe('syntax')
})

it('a document past the compare-and-swap asks to overwrite, and overwriting retries', async () => {
  editor.loaded = true
  const { control, result } = mountEdit()
  act(() => { result.current.start() })
  await act(async () => {})
  plant(result.current, fakeHandle('{ "a": 2 }'))
  act(() => { markDirty(result.current, true) })

  control.write = { ok: false, error: { code: 'file-changed', currentSha256: 'sha-c' } }
  act(() => { result.current.save() })
  await act(async () => {})
  expect(lastNotice(), 'the file that changed on disk is a conflict, not a generic failure').toEqual({ kind: 'conflict', currentSha256: 'sha-c' })
  expect(result.current.draft, 'the draft is kept while the user decides').not.toBe(null)

  act(() => { notices.calls.at(-1)?.actions.overwrite('sha-c') })
  act(() => { showConfirm(result.current) })
  expect(confirms.calls.at(-1)?.confirmLabel, 'overwriting a changed file is confirmed first').toBe('files.editOverwrite')

  control.write = okWrite('/repo')
  act(() => { answerConfirm() })
  await act(async () => {})
  expect(control.writes.at(-1), 'the retry is a compare-and-swap against the bytes now on disk').toMatchObject({
    content: '{ "a": 2 }', baseSha256: 'sha-c',
  })
  expect(result.current.draft).toBe(null)
})

it('every refused write becomes the notice that names the way forward', async () => {
  editor.loaded = true
  const cases: ReadonlyArray<readonly [string, GitWriteFileResult, EditNotice['kind']]> = [
    ['a deleted file', { ok: false, error: { code: 'file-not-found' } }, 'gone'],
    ['a host that stopped allowing edits', { ok: false, error: { code: 'edit-disabled' } }, 'disabled'],
    ['an unreadable repository', { ok: false, error: { code: 'invalid-repo' } }, 'root-unavailable'],
    ['a block the host names', { ok: false, error: { code: 'not-editable', reason: 'mixed-eol' } }, 'error'],
    ['any other failure', { ok: false, error: { code: 'git-error', message: 'boom' } }, 'error'],
  ]
  for (const [label, reply, kind] of cases) {
    const { control, result, unmount } = mountEdit()
    act(() => { result.current.start() })
    await act(async () => {})
    plant(result.current, fakeHandle('{ "a": 2 }'))
    act(() => { markDirty(result.current, true) })
    control.write = reply
    act(() => { result.current.save() })
    await act(async () => {})
    expect(lastNotice()?.kind, `${label} names ${kind}`).toBe(kind)
    expect(result.current.draft, `a refused write (${label}) keeps the draft`).not.toBe(null)
    unmount()
  }
})

it('a legacy answer whose root moved mid-write is reported as a root this panel lost', async () => {
  editor.loaded = true
  const { control, result, rerender } = mountEdit()
  act(() => { result.current.start() })
  await act(async () => {})
  plant(result.current, fakeHandle('{ "a": 2 }'))
  act(() => { markDirty(result.current, true) })

  let releaseWrite!: () => void
  control.hold = new Promise<void>((resolve) => { releaseWrite = resolve })
  // A host from before the receipt carried a root cannot say where this write
  // landed; with the selector moved meanwhile, the draft must not claim it.
  control.write = okWrite(undefined)
  act(() => { result.current.save() })
  control.rootPath = '/moved'
  act(() => { rerender() })
  releaseWrite()
  await act(async () => {})
  expect(lastNotice(), 'the answer cannot be trusted for this draft').toEqual({ kind: 'root-unavailable' })
  expect(result.current.draft, 'the draft is kept').not.toBe(null)
  expect(control.saved).toEqual([])
})

it('a write that landed for another root is reported as a root this panel lost', async () => {
  editor.loaded = true
  const { control, result } = mountEdit()
  act(() => { result.current.start() })
  await act(async () => {})
  plant(result.current, fakeHandle('{ "a": 2 }'))
  act(() => { markDirty(result.current, true) })
  control.write = okWrite('/somewhere-else')
  act(() => { result.current.save() })
  await act(async () => {})
  expect(lastNotice()?.kind).toBe('root-unavailable')
  expect(result.current.draft, 'the bytes went somewhere this draft cannot claim').not.toBe(null)
  expect(control.saved, 'the preview is not told the draft landed here').toEqual([])
})

it('an untouched draft is not written', async () => {
  editor.loaded = true
  const { control, result } = mountEdit()
  act(() => { result.current.start() })
  await act(async () => {})
  act(() => { result.current.save() })
  await act(async () => {})
  expect(control.writes).toEqual([])
})

it('reloading replaces the draft with the bytes now on disk', async () => {
  editor.loaded = true
  const { control, result } = mountEdit()
  act(() => { result.current.start() })
  await act(async () => {})
  const handle = fakeHandle('{ "a": 2 }')
  plant(result.current, handle)
  act(() => { markDirty(result.current, true) })

  control.read = okRead('{ "a": 3 }', 'sha-d')
  act(() => { pressReload() })
  act(() => { showConfirm(result.current) })
  expect(confirms.calls.at(-1)?.title, 'throwing away the draft is confirmed first').toBe('files.editReloadTitle')
  act(() => { answerConfirm() })
  await act(async () => {})

  expect(control.reads.at(-1), 'the reload reads the same file from the same root').toEqual({
    kind: 'file-content', path: 'app.json', includeLineChanges: true, expectedRoot: '/repo',
  })
  const draft = draftOf(result.current)
  expect(draft.text, 'the draft becomes the disk version').toBe('{ "a": 3 }')
  expect(draft.baseline).toBe('{ "a": 3 }')
  expect(draft.baseSha256).toBe('sha-d')
  expect(draft.dirty, 'the reloaded draft is clean').toBe(false)
  // The buffer is now the baseline, so the editor reports clean on its own; the
  // handle is told to replace the text it holds.
  expect(handle.replaced, 'the editor buffer is replaced with the reloaded text').toEqual([['{ "a": 3 }', '{ "a": 3 }']])
  expect(notices.calls.at(-1)?.notice, 'a clean reload clears whatever was reported').toBe(null)
  expect(control.saved, 'the preview is handed the reloaded bytes').toEqual([{ written: false }])
})

it('a reload the host cannot answer leaves the draft alone and says why', async () => {
  editor.loaded = true
  const cases: ReadonlyArray<readonly [string, GitQueryResponse, EditNotice['kind']]> = [
    ['the file is gone', { ok: false, error: { code: 'file-not-found' } }, 'gone'],
    ['the read failed', { ok: false, error: { code: 'git-error', message: 'boom' } }, 'error'],
    ['the repository moved away', { ok: false, error: { code: 'invalid-repo' } }, 'root-unavailable'],
    ['an answer with no body', { ok: true, value: { kind: 'file-content', path: 'app.json', variant: 'text', sha256: 'sha-d', edit: { ok: true, eol: 'lf', bom: false } } }, 'error'],
    ['an answer whose edits are refused', { ok: true, value: { kind: 'file-content', path: 'app.json', variant: 'text', content: 'x', lines: 1, sha256: 'sha-d', edit: { ok: false, reason: 'encoding' } } }, 'error'],
    ['an answer for another root', okRead('{ "a": 3 }', 'sha-d'), 'root-unavailable'],
  ]
  for (const [label, reply, kind] of cases) {
    const { control, result, unmount } = mountEdit()
    act(() => { result.current.start() })
    await act(async () => {})
    plant(result.current, fakeHandle('{ "a": 2 }'))
    act(() => { markDirty(result.current, true) })
    control.read = label === 'an answer for another root'
      ? { ok: true, value: { ...contentReply(reply), root: '/elsewhere' } }
      : reply
    act(() => { pressReload() })
    act(() => { showConfirm(result.current) })
    act(() => { answerConfirm() })
    await act(async () => {})
    expect(lastNotice()?.kind, `${label} names ${kind}`).toBe(kind)
    expect(result.current.draft?.text, `${label} keeps the draft's bytes`).toBe('{ "a": 1 }')
    expect(result.current.draft, `${label} keeps the draft open`).not.toBe(null)
    unmount()
  }
})

it('a reload of a draft whose root moved is refused', async () => {
  editor.loaded = true
  const { control, result, rerender } = mountEdit()
  act(() => { result.current.start() })
  await act(async () => {})
  control.rootPath = '/moved'
  act(() => { rerender() })
  act(() => { pressReload() })
  act(() => { answerConfirm() })
  await act(async () => {})
  expect(control.reads, 'a root the draft cannot claim is never read').toEqual([])
  expect(lastNotice()?.kind).toBe('root-unavailable')
})

it('leaving edit mode with unsaved text asks first, and closing keeps the draft', async () => {
  editor.loaded = true
  const { result } = mountEdit()
  act(() => { result.current.start() })
  await act(async () => {})
  plant(result.current, fakeHandle('{ "a": 2 }'))
  act(() => { markDirty(result.current, true) })

  act(() => { result.current.cancel() })
  expect(result.current.draft, 'the question does not leave on its own').not.toBe(null)
  act(() => { showConfirm(result.current) })
  expect(confirms.calls.at(-1)?.title).toBe('files.editDiscardTitle')
  act(() => { confirms.calls.at(-1)?.onClose() })
  await act(async () => {})
  expect(result.current.draft, 'closing the question keeps the draft').not.toBe(null)

  let proceeded = 0
  act(() => { result.current.guard(() => { proceeded += 1 }) })
  act(() => { showConfirm(result.current) })
  act(() => { answerConfirm() })
  await act(async () => {})
  expect(result.current.draft).toBe(null)
  expect(proceeded, 'confirming runs what waited for the draft').toBe(1)
})

it('a guard with nothing unsaved proceeds at once', async () => {
  editor.loaded = true
  const { result } = mountEdit()
  let proceeded = 0
  act(() => { result.current.guard(() => { proceeded += 1 }) })
  expect(proceeded, 'no draft is nothing in the way').toBe(1)

  act(() => { result.current.start() })
  await act(async () => {})
  act(() => { result.current.guard(() => { proceeded += 1 }) })
  expect(proceeded, 'a clean draft leaves edit mode and proceeds').toBe(2)
  expect(result.current.draft).toBe(null)
})

it('a leave that waits for a write in flight is parked until the answer', async () => {
  editor.loaded = true
  const { control, result } = mountEdit()
  act(() => { result.current.start() })
  await act(async () => {})
  plant(result.current, fakeHandle('{ "a": 2 }'))
  act(() => { markDirty(result.current, true) })

  let releaseWrite!: () => void
  control.hold = new Promise<void>((resolve) => { releaseWrite = resolve })
  control.write = { ok: false, error: { code: 'git-error', message: 'boom' } }
  act(() => { result.current.save() })
  let proceeded = 0
  act(() => { result.current.guard(() => { proceeded += 1 }) })
  expect(proceeded, 'the leave waits for the write it started behind').toBe(0)

  releaseWrite()
  await act(async () => {})
  expect(lastNotice()?.kind, 'the failed write is reported').toBe('error')
  act(() => { showConfirm(result.current) })
  expect(confirms.calls.at(-1)?.title, 'the parked leave asks now that the write failed').toBe('files.editDiscardTitle')
  expect(proceeded).toBe(0)

  act(() => { answerConfirm() })
  await act(async () => {})
  expect(proceeded, 'the leave runs once the user answers').toBe(1)

  // A write that lands lets the parked leave through without asking.
  const landed = mountEdit()
  act(() => { landed.result.current.start() })
  await act(async () => {})
  plant(landed.result.current, fakeHandle('{ "a": 2 }'))
  act(() => { markDirty(landed.result.current, true) })
  landed.control.hold = new Promise<void>((resolve) => { releaseWrite = resolve })
  act(() => { landed.result.current.save() })
  let landedProceeded = 0
  act(() => { landed.result.current.guard(() => { landedProceeded += 1 }) })
  releaseWrite()
  await act(async () => {})
  expect(landedProceeded, 'a landed save leaves at once').toBe(1)
  expect(landed.result.current.draft).toBe(null)
})

it('drop leaves edit mode without asking', async () => {
  editor.loaded = true
  const { result } = mountEdit()
  act(() => { result.current.start() })
  await act(async () => {})
  plant(result.current, fakeHandle('{ "a": 2 }'))
  act(() => { markDirty(result.current, true) })

  act(() => { result.current.drop() })
  expect(confirms.calls, 'dropping never asks').toEqual([])
  expect(result.current.draft).toBe(null)
  expect(result.current.dirty).toBe(false)
})

it('a draft whose selector resolves to another root is detached and says which root', async () => {
  editor.loaded = true
  const { control, result, rerender } = mountEdit()
  act(() => { result.current.start() })
  await act(async () => {})

  control.rootPath = '/elsewhere'
  act(() => { rerender() })
  expect(result.current.rootMoved, 'the same selector now names another root').toBe(true)
  expect(result.current.detached).toBe(true)
  expect(notices.calls.at(-1)?.notice, 'a moved root is what the bar reports').toEqual({ kind: 'root-unavailable' })
  expect(notices.calls.at(-1)?.actions.close, 'a moved root cannot be dismissed away').toBeUndefined()

  // Another selector is a detach, not a moved root: the draft is not addressed
  // by the browser any more, but it is still the file it was read from.
  control.rootPath = '/repo'
  control.rootKey = 'repo-b'
  act(() => { rerender() })
  expect(result.current.rootMoved).toBe(false)
  expect(result.current.detached).toBe(true)
  expect(result.current.noticeNode.length, 'the detached draft says where it came from').toBe(1)

  // Leaving it parked behind: the browser is back on this draft's root with
  // nothing open, which is the moment the panel hears the detach ended.
  act(() => { result.current.drop() })
  control.rootKey = 'repo-a'
  act(() => { rerender() })
  await act(async () => {})
  expect(result.current.detached).toBe(false)
  expect(control.detachedEnds, 'a draft that ended detached tells the panel').toBe(1)
})

it('a browser that moved to another root cannot write this draft there', async () => {
  editor.loaded = true
  const { control, result, rerender } = mountEdit()
  act(() => { result.current.start() })
  await act(async () => {})
  plant(result.current, fakeHandle('{ "a": 2 }'))
  act(() => { markDirty(result.current, true) })

  control.rootPath = '/moved'
  act(() => { rerender() })
  act(() => { result.current.save() })
  await act(async () => {})
  expect(control.writes, 'a moved root refuses the write instead of retargeting it').toEqual([])
})

it('a refresh that read another version of the file says so before the save does', async () => {
  editor.loaded = true
  const { control, result, rerender } = mountEdit()
  act(() => { result.current.start() })
  await act(async () => {})

  control.file = textFile({ sha256: 'sha-z', content: '{ "a": 9 }' })
  act(() => { rerender() })
  await act(async () => {})
  expect(lastNotice(), 'the file under the draft changed on disk').toEqual({ kind: 'conflict', currentSha256: 'sha-z' })
  expect(result.current.draft?.baseSha256, 'the draft still holds the bytes it started from').toBe('sha-a')
})

it('the editor is handed the draft, the language, the indent unit and the live flags', async () => {
  editor.loaded = true
  const { result } = mountEdit({ file: textFile({ content: '{\n    "a": 1\n}' }) })
  expect(result.current.editorNode(false, false), 'no draft means no editor').toBe(null)
  act(() => { result.current.start() })
  await act(async () => {})

  const props = propsOf(result.current)
  expect(props.path).toBe('app.json')
  expect(props.language, 'the editor language follows the file name').toBe('json')
  expect(props.indentUnit, 'the indent unit follows the document').toBe('    ')
  expect(props.wrap).toBe(false)
  expect(props.hidden).toBe(false)
  expect(props.readOnly, 'an idle editor takes keystrokes').toBe(false)
  expect(props.baseline).toBe('{\n    "a": 1\n}')
  expect((props.initial as () => { doc: string }).call(null).doc, 'the buffer starts from the disk version').toBe('{\n    "a": 1\n}')
  expect(result.current.editorNode(true, true)?.props.wrap, 'the caller chooses the wrap and the hiding').toBe(true)
  expect(result.current.editorNode(true, true)?.props.hidden).toBe(true)
})

it('the editor is read-only while a dialog asks about the draft', async () => {
  editor.loaded = true
  const { result } = mountEdit()
  act(() => { result.current.start() })
  await act(async () => {})
  plant(result.current, fakeHandle('{ "a": 2 }'))
  act(() => { markDirty(result.current, true) })
  act(() => { result.current.cancel() })
  expect(propsOf(result.current).readOnly, 'a keystroke must not race the question').toBe(true)
})

it('the draft is read back from the editor and survives a remount in the same commit', async () => {
  editor.loaded = true
  const { result } = mountEdit()
  act(() => { result.current.start() })
  await act(async () => {})
  expect(result.current.snapshot()?.text, 'without an editor the draft holds the text').toBe('{ "a": 1 }')
  expect(result.current.currentText()).toBe('{ "a": 1 }')

  const props = propsOf(result.current)
  plant(result.current, fakeHandle('{ "a": 7 }', { anchor: 3, head: 8 }))
  act(() => { markDirty(result.current, true) })
  expect(result.current.currentText()).toBe('{ "a": 7 }')
  const snapshot = result.current.snapshot()
  expect(snapshot?.text).toBe('{ "a": 7 }')
  expect(snapshot?.selection, 'the stash keeps the cursor too').toEqual({ anchor: 3, head: 8 })
  expect(snapshot?.dirty).toBe(true)

  // The view is destroyed and rebuilt in one commit (a layout tier switch): the
  // new view must start from the text the old one reported on its way out.
  act(() => { (props.onUnmount as (text: string, selection: { anchor: number; head: number }) => void)('{ "a": 8 }', { anchor: 1, head: 1 }) })
  const initial = (propsOf(result.current).initial as () => { doc: string; selection?: unknown }).call(null)
  expect(initial.doc, 'the rebuilt view starts from the reported text').toBe('{ "a": 8 }')
  expect(initial.selection).toEqual({ anchor: 1, head: 1 })
  expect(result.current.draft?.text).toBe('{ "a": 8 }')
})

it('a parked draft comes back for the selection it was made on, and a clean one is dropped', async () => {
  editor.loaded = true
  const draft: EditDraft = {
    id: 9001, path: 'app.json', remote: remoteOf(unused, unused), rootKey: 'repo-a', rootPath: '/repo',
    baseSha256: 'sha-a', baseline: '{ "a": 1 }', eol: 'lf', bom: false, text: '{ "a": 5 }', dirty: true,
  }
  stashDraft('sess', draft)
  const restored = mountEdit({ restoreSelected: 'app.json' })
  await act(async () => {})
  expect(restored.result.current.draft?.id, 'the parked draft is restored').toBe(9001)
  expect(restored.result.current.dirty, 'a parked unsaved draft comes back unsaved').toBe(true)

  const clean: EditDraft = { ...draft, id: 9002, path: 'other.json', dirty: false }
  stashDraft('sess', clean)
  const other = mountEdit({ restoreSelected: 'app.json' })
  await act(async () => {})
  expect(other.result.current.draft, 'a clean draft for another file is expired browser state').toBe(null)
})

it('the confirmation dialog is built for the draft that raised it', async () => {
  editor.loaded = true
  const { result } = mountEdit()
  act(() => { result.current.start() })
  await act(async () => {})
  expect(result.current.confirmNode(null), 'nothing to confirm means no dialog').toBe(null)

  plant(result.current, fakeHandle('{ "a": 2 }'))
  act(() => { markDirty(result.current, true) })
  act(() => { result.current.cancel() })
  expect(result.current.confirmNode(document.body), 'the dialog is portaled into the container it was given').not.toBe(null)
  expect(confirms.calls.at(-1)?.body).toBe('files.editDiscardBody')
})

it('the notice bar is empty until something is reported', async () => {
  editor.loaded = true
  const { result } = mountEdit()
  act(() => { result.current.start() })
  await act(async () => {})
  expect(result.current.noticeNode, 'a clean draft has nothing to report').toEqual([])

  plant(result.current, fakeHandle('{ "a": ]'))
  act(() => { markDirty(result.current, true) })
  act(() => { result.current.save() })
  await act(async () => {})
  expect(result.current.noticeNode.length, 'the syntax failure reaches the bar').toBe(1)
  expect(notices.calls.at(-1)?.actions.close, 'a dismissible notice carries the close').toBeTypeOf('function')
})

it('copying the draft writes the text the editor holds', async () => {
  editor.loaded = true
  const writes: string[] = []
  const descriptor = Object.getOwnPropertyDescriptor(window.navigator, 'clipboard')
  Object.defineProperty(window.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (text: string) => { writes.push(text) } },
  })
  try {
    const { result } = mountEdit()
    act(() => { result.current.start() })
    await act(async () => {})
    plant(result.current, fakeHandle('{ "a": 3 }'))
    act(() => { notices.calls.at(-1)?.actions.copy() })
    await act(async () => {})
    expect(writes, 'the copy is the editor buffer, not the disk version').toEqual(['{ "a": 3 }'])
  } finally {
    if (descriptor === undefined) Reflect.deleteProperty(window.navigator, 'clipboard')
    else Object.defineProperty(window.navigator, 'clipboard', descriptor)
  }
})

it('a browser with no draft open has no snapshot, no text and nothing to save', async () => {
  const { result } = mountEdit()
  expect(result.current.snapshot(), 'nothing to stash').toBe(null)
  expect(result.current.currentText(), 'no editor and no draft is empty text').toBe('')
  act(() => { notices.calls.at(-1)?.actions.saveAnyway() })
  expect(result.current.draft).toBe(null)
})

it('cancelling a clean draft leaves without a question', async () => {
  editor.loaded = true
  const { result } = mountEdit()
  act(() => { result.current.start() })
  await act(async () => {})
  act(() => { result.current.cancel() })
  expect(confirms.calls, 'a clean draft has nothing to lose').toEqual([])
  expect(result.current.draft).toBe(null)
})

it('a draft read without an absolute root writes and reloads without a root precondition', async () => {
  editor.loaded = true
  const noRoot = textFile()
  delete (noRoot as { root?: string }).root
  const { control, result } = mountEdit({ rootPath: null, file: noRoot })
  act(() => { result.current.start() })
  await act(async () => {})
  expect(draftOf(result.current).rootPath, 'the host reported no root for these bytes').toBe(null)

  act(() => { pressReload() })
  act(() => { showConfirm(result.current) })
  act(() => { answerConfirm() })
  await act(async () => {})
  expect(control.reads.at(-1), 'a rootless draft asks for no root').toEqual({
    kind: 'file-content', path: 'app.json', includeLineChanges: true,
  })

  plant(result.current, fakeHandle('{ "a": 2 }'))
  act(() => { markDirty(result.current, true) })
  act(() => { result.current.save() })
  await act(async () => {})
  expect(control.writes, 'and writes without one either').toEqual([{
    sessionId: 'sess', repo: 'repo-a', path: 'app.json', content: '{ "a": 2 }', baseSha256: 'sha-a',
  }])
})

it('an unresolved address keeps the root the draft already knows', async () => {
  editor.loaded = true
  const { control, result, rerender } = mountEdit()
  act(() => { result.current.start() })
  await act(async () => {})

  control.rootPath = null
  act(() => { rerender() })
  expect(result.current.rootMoved, 'the draft still knows the root it was read from').toBe(false)

  // Another selector with no address at all knows nothing, and the draft is no
  // longer the file the browser addresses.
  control.rootKey = 'repo-b'
  act(() => { rerender() })
  expect(result.current.detached).toBe(true)
  control.rootKey = 'repo-a'
  act(() => { rerender() })

  plant(result.current, fakeHandle('{ "a": 2 }'))
  act(() => { markDirty(result.current, true) })
  act(() => { result.current.save() })
  await act(async () => {})
  expect(control.writes[0]?.expectedRoot, 'the root the draft was read from still guards the write').toBe('/repo')
})

it('a restored draft reloads the editor chunk it needs again', async () => {
  const draft: EditDraft = {
    id: 9100, path: 'app.json', remote: remoteOf(unused, unused), rootKey: 'repo-a', rootPath: '/repo',
    baseSha256: 'sha-a', baseline: '{ "a": 1 }', eol: 'lf', bom: false, text: '{ "a": 2 }', dirty: true,
  }
  stashDraft('sess', draft)
  const restored = mountEdit({ restoreSelected: 'app.json' })
  await act(async () => {})
  expect(editor.loads, 'the chunk is fetched for the draft that needs an editor').toBe(1)
  expect(restored.result.current.draft?.id).toBe(9100)
  expect(restored.result.current.editorNode(false, false), 'and the editor can be built').not.toBe(null)

  // The same restored draft with a chunk that will not load reports it.
  resetEditStore()
  stashDraft('sess', draft)
  editor.loaded = false
  editor.failNext = true
  const failed = mountEdit({ restoreSelected: 'app.json' })
  await act(async () => {})
  expect(lastNotice(), 'the restored draft says why it has no editor').toEqual({ kind: 'chunk-failed' })
  expect(failed.result.current.draft?.id, 'the unsaved text is not thrown away over it').toBe(9100)
  expect(failed.result.current.editorNode(false, false), 'and there is no editor to build').toBe(null)
})

it('a chunk that arrives after the draft is gone is dropped', async () => {
  const draft: EditDraft = {
    id: 9200, path: 'app.json', remote: remoteOf(unused, unused), rootKey: 'repo-a', rootPath: '/repo',
    baseSha256: 'sha-a', baseline: '{ "a": 1 }', eol: 'lf', bom: false, text: '{ "a": 2 }', dirty: true,
  }
  stashDraft('sess', draft)
  const loaded = mountEdit({ restoreSelected: 'app.json' })
  loaded.unmount()
  await act(async () => {})
  expect(editor.loads, 'the load was still attempted').toBe(1)

  resetEditStore()
  stashDraft('sess', draft)
  editor.loaded = false
  editor.failNext = true
  const failed = mountEdit({ restoreSelected: 'app.json' })
  failed.unmount()
  await act(async () => {})
  expect(lastNotice(), 'a failure that arrives after the draft is gone reports nothing').toBe(null)
})

it('a chunk that arrives after the selection moved only gets cached', async () => {
  const { control, result, rerender } = mountEdit()
  act(() => { result.current.start() })
  control.file = textFile({ path: 'other.json' })
  act(() => { rerender() })
  await act(async () => {})
  expect(result.current.draft, 'the press belongs to the file that was on screen').toBe(null)
  expect(editor.loaded, 'the chunk is kept for the next press').toBe(true)
})

it('a conflict report is not replaced by a second look at the same file', async () => {
  editor.loaded = true
  const { control, result, rerender } = mountEdit()
  act(() => { result.current.start() })
  await act(async () => {})

  control.file = textFile({ sha256: 'sha-z', content: '{ "a": 9 }' })
  act(() => { rerender() })
  const reported = lastNotice()
  expect(reported).toEqual({ kind: 'conflict', currentSha256: 'sha-z' })

  // A file that is no longer text has no fingerprint to compare, and the same
  // changed file read again is the report already on screen.
  control.file = { kind: 'binary', path: 'app.json' }
  act(() => { rerender() })
  control.file = textFile({ sha256: 'sha-z', content: '{ "a": 9 }' })
  act(() => { rerender() })
  expect(lastNotice(), 'the same conflict is the same report').toBe(reported)
})

it('a detachment that ends with the draft still open leaves it where it is', async () => {
  editor.loaded = true
  const { control, result, rerender } = mountEdit()
  act(() => { result.current.start() })
  await act(async () => {})

  control.rootKey = 'repo-b'
  act(() => { rerender() })
  expect(result.current.detached).toBe(true)
  control.rootKey = 'repo-a'
  act(() => { rerender() })
  expect(result.current.detached).toBe(false)
  expect(control.detachedEnds, 'a draft still open has no detach to end').toBe(0)
  expect(result.current.draft).not.toBe(null)
})

it('a write that lands after the draft was left does not resurrect it', async () => {
  editor.loaded = true
  const { control, result } = mountEdit()
  act(() => { result.current.start() })
  await act(async () => {})
  plant(result.current, fakeHandle('{ "a": 2 }'))
  act(() => { markDirty(result.current, true) })

  let release!: () => void
  control.hold = new Promise<void>((resolve) => { release = resolve })
  act(() => { result.current.save() })
  act(() => { result.current.drop() })
  act(() => { result.current.start() })
  const replacement = draftOf(result.current).id
  release()
  await act(async () => {})
  expect(control.written, 'the write still landed').toBe(1)
  expect(control.saved, 'but the preview is not told it landed here').toEqual([])
  expect(result.current.draft?.id, 'the edit opened meanwhile is untouched').toBe(replacement)
  expect(notices.calls.at(-1)?.notice, 'and no failure is invented for it').toBe(null)
})

it('a landed write whose root moved meanwhile is not handed to the preview', async () => {
  editor.loaded = true
  const { control, result, rerender } = mountEdit()
  act(() => { result.current.start() })
  await act(async () => {})
  plant(result.current, fakeHandle('{ "a": 2 }'))
  act(() => { markDirty(result.current, true) })

  let release!: () => void
  control.hold = new Promise<void>((resolve) => { release = resolve })
  act(() => { result.current.save() })
  control.rootKey = 'repo-b'
  act(() => { rerender() })
  release()
  await act(async () => {})
  expect(control.written).toBe(1)
  expect(control.saved, 'the bytes belong to a root the browser left').toEqual([])
})

it('a reload with no draft, and one whose draft was replaced meanwhile, changes nothing', async () => {
  editor.loaded = true
  const { control, result } = mountEdit()
  act(() => { pressReload() })
  act(() => { showConfirm(result.current) })
  act(() => { answerConfirm() })
  await act(async () => {})
  expect(control.reads, 'no draft means nothing to reload').toEqual([])

  act(() => { result.current.start() })
  await act(async () => {})
  const replaced = draftOf(result.current).id
  let release!: () => void
  control.readHold = new Promise<void>((resolve) => { release = resolve })
  control.read = okRead('{ "a": 3 }', 'sha-d')
  act(() => { pressReload() })
  act(() => { showConfirm(result.current) })
  act(() => { answerConfirm() })
  act(() => { result.current.drop() })
  act(() => { result.current.start() })
  release()
  await act(async () => {})
  expect(result.current.draft?.id, 'the replacement edit is not overwritten by the stale answer').not.toBe(replaced)
  expect(result.current.draft?.baseSha256, 'and keeps the bytes it read').toBe('sha-a')
})

it('a retained editor view asked after the draft is gone starts empty', async () => {
  editor.loaded = true
  const { result } = mountEdit()
  act(() => { result.current.start() })
  await act(async () => {})
  const retained = propsOf(result.current)
  act(() => { result.current.drop() })

  const initial = (retained.initial as () => { doc: string; selection?: unknown }).call(null)
  expect(initial, 'a view built for a draft that is gone starts empty').toEqual({ doc: '' })
  act(() => { (retained.onUnmount as (text: string, selection: { anchor: number; head: number }) => void)('gone', { anchor: 0, head: 0 }) })
  expect(result.current.draft, 'its unmount report does not resurrect the draft').toBe(null)
})

it('the notice bar can be dismissed away', async () => {
  editor.loaded = true
  const { result } = mountEdit()
  act(() => { result.current.start() })
  await act(async () => {})
  plant(result.current, fakeHandle('{ "a": ]'))
  act(() => { markDirty(result.current, true) })
  act(() => { result.current.save() })
  await act(async () => {})
  expect(result.current.noticeNode.length).toBe(1)

  act(() => { notices.calls.at(-1)?.actions.close?.() })
  await act(async () => {})
  expect(result.current.noticeNode, 'closing the notice empties the bar').toEqual([])
  expect(result.current.draft, 'and leaves the draft open').not.toBe(null)
})

it('the panel discarding unsaved edits drops this draft too', async () => {
  editor.loaded = true
  const { result } = mountEdit()
  act(() => { result.current.start() })
  await act(async () => {})
  plant(result.current, fakeHandle('{ "a": 2 }'))
  act(() => { markDirty(result.current, true) })

  act(() => { discardUnsavedEdit('sess') })
  await act(async () => {})
  expect(result.current.draft, 'the confirmed discard reaches every mount of the session').toBe(null)
  expect(result.current.dirty).toBe(false)
})
