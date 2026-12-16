// @vitest-environment jsdom
/**
 * The file browser's editor host: what the lazily loaded editor chunk is
 * mounted with, the standing facts strip, the unsaved marker, the wrap and
 * read-only follow-ups, and the handle hand-over at unmount.
 *
 * The chunk is the seam under test here — the fake stands in for CodeMirror,
 * which owns the buffer. A second, freshly loaded copy of the module pins the
 * lazy import's failure path (the memo is dropped so the next press retries).
 */
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { createElement, createRef, type MutableRefObject } from 'react'
import { createRoot } from 'react-dom/client'
import { en } from '../src/client/locales.ts'
import type { EditorChunk, EditorHandle, FileEditorProps } from '../src/client/FileEditor.tsx'
import type { EditorOptions } from '../src/client/editor-chunk.ts'

const chunkMock = vi.hoisted(() => ({ createEditor: () => { throw new Error('unset') }, validateYaml: () => null }))
vi.mock('../src/client/editor-chunk.ts', () => chunkMock)

const { FileEditor, editorChunkIfLoaded, loadEditorChunk } = await import('../src/client/FileEditor.tsx')

afterEach(cleanup)

const t = (key: keyof typeof en, params?: Record<string, string | number>): string => {
  const raw = en[key]
  if (params === undefined) return raw
  return raw.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? ''))
}

class FakeHandle implements EditorHandle {
  readonly wraps: boolean[] = []
  readonly readOnlys: boolean[] = []
  focused = 0
  destroyed = 0

  constructor(readonly text: string, readonly selection = { anchor: 0, head: 0 }) {}

  getText(): string { return this.text }
  getSelection(): { anchor: number; head: number } { return this.selection }
  setWrap(wrap: boolean): void { this.wraps.push(wrap) }
  setReadOnly(readOnly: boolean): void { this.readOnlys.push(readOnly) }
  replaceAll(): void {}
  markClean(): void {}
  focus(): void { this.focused += 1 }
  destroy(): void { this.destroyed += 1 }
}

/** One mount's record: the options the chunk was handed, and the handle it returned. */
function mountHandle(overrides: { readonly doc?: string; readonly selection?: { anchor: number; head: number } } = {}) {
  const handle = new FakeHandle(overrides.doc ?? 'hello', overrides.selection)
  const calls: Array<{ parent: HTMLElement; options: EditorOptions }> = []
  const chunk: EditorChunk = {
    createEditor: (parent, options) => { calls.push({ parent, options }); return handle },
    validateYaml: () => null,
  }
  return { handle, calls, chunk, lastOptions: (): EditorOptions => calls[calls.length - 1]!.options }
}

function editorProps(overrides: Partial<FileEditorProps>, chunk: EditorChunk): FileEditorProps {
  return {
    chunk,
    path: 'src/app.ts',
    initial: () => ({ doc: 'hello' }),
    baseline: 'hello',
    language: 'text',
    indentUnit: '  ',
    wrap: false,
    readOnly: false,
    dirty: false,
    eol: 'lf',
    bom: false,
    hidden: false,
    handleRef: createRef<EditorHandle | null>() as MutableRefObject<EditorHandle | null>,
    onUnmount: () => {},
    onDirty: () => {},
    onSave: () => {},
    t,
    ...overrides,
  }
}

function draw(overrides: Partial<FileEditorProps> = {}, chunk: EditorChunk): {
  container: HTMLElement
  handleRef: MutableRefObject<EditorHandle | null>
} {
  const props = editorProps(overrides, chunk)
  return { container: render(createElement(FileEditor, props)).container, handleRef: props.handleRef }
}

it('mounts the chunk into the editor host with the file contract it was given', () => {
  const { calls, chunk, lastOptions } = mountHandle({ doc: 'let x = 1', selection: { anchor: 3, head: 5 } })
  const { container } = draw({
    initial: () => ({ doc: 'let x = 1', selection: { anchor: 3, head: 5 } }),
    baseline: 'let x = 0',
    language: 'json',
    indentUnit: '\t',
    wrap: true,
    readOnly: true,
  }, chunk)
  const host = container.querySelector('.gp-files__editor-host')
  expect(calls).toHaveLength(1)
  expect(calls[0]!.parent).toBe(host)
  expect(lastOptions()).toMatchObject({
    doc: 'let x = 1', baseline: 'let x = 0', language: 'json', indentUnit: '\t',
    wrap: true, readOnly: true, selection: { anchor: 3, head: 5 }, ariaLabel: 'Edit src/app.ts',
  })
})

it('omits the selection when the file opened at no particular cursor', () => {
  const { chunk, lastOptions } = mountHandle()
  draw({}, chunk)
  expect('selection' in lastOptions()).toBe(false)
})

it('owns the keys and focuses the view it just built', () => {
  const { chunk, handle } = mountHandle()
  const { container, handleRef } = draw({}, chunk)
  expect(container.querySelector('.gp-files__editor')?.getAttribute('data-gp-keys-owner')).toBe('')
  expect(handleRef.current).toBe(handle)
  expect(handle.focused).toBe(1)
})

it('routes the buffer callbacks back to the props of the current render', () => {
  const onDirty = vi.fn()
  const onSave = vi.fn()
  const { chunk, lastOptions } = mountHandle()
  draw({ onDirty, onSave }, chunk)
  lastOptions().onDirty(true)
  lastOptions().onSave()
  expect(onDirty).toHaveBeenCalledExactlyOnceWith(true)
  expect(onSave).toHaveBeenCalledTimes(1)
})

it('reads the initial buffer at mount time, not at construction', () => {
  const { chunk, lastOptions } = mountHandle()
  let doc = 'first'
  draw({ initial: () => ({ doc }) }, chunk)
  doc = 'second'
  expect(lastOptions().doc).toBe('first')
})

it('shows the line-ending, encoding and cursor facts, and follows the cursor', () => {
  const { chunk, lastOptions } = mountHandle()
  const { container } = draw({ eol: 'crlf', bom: true }, chunk)
  expect(container.querySelector('.gp-files__editor-facts')?.textContent).toBe('CRLF · UTF-8 BOM · Ln 1, Col 1')
  expect(container.querySelector('.gp-files__editor-hint')?.textContent)
    .toBe('Tab indents; press Esc, then Tab, to move focus out of the editor')
  act(() => { lastOptions().onCursor(12, 4) })
  expect(container.querySelector('.gp-files__editor-facts')?.textContent).toBe('CRLF · UTF-8 BOM · Ln 12, Col 4')
  // Repeating the same position keeps the previous state object.
  const before = container.querySelector('.gp-files__editor-facts')
  act(() => { lastOptions().onCursor(12, 4) })
  expect(container.querySelector('.gp-files__editor-facts')).toBe(before)
})

it('reports LF and UTF-8 when nothing else applies', () => {
  const { chunk } = mountHandle()
  const { container } = draw({}, chunk)
  expect(container.querySelector('.gp-files__editor-facts')?.textContent).toBe('LF · UTF-8 · Ln 1, Col 1')
})

it('floats the unsaved marker only while the buffer is dirty', () => {
  const { chunk } = mountHandle()
  const { container } = draw({ dirty: false }, chunk)
  expect(container.querySelector('.gp-files__edit-dirty')).toBeNull()
  cleanup()
  const second = mountHandle()
  const shown = draw({ dirty: true }, second.chunk).container
  expect(shown.querySelector('.gp-files__edit-dirty')?.textContent).toBe('Modified')
  expect(shown.querySelector('.gp-files__edit-dot')?.getAttribute('aria-hidden')).toBe('true')
})

it('keeps a hidden editor mounted but out of the layout', () => {
  const { chunk, handle } = mountHandle()
  const { container } = draw({ hidden: true }, chunk)
  expect((container.querySelector('.gp-files__editor') as HTMLElement).style.display).toBe('none')
  expect(handle.destroyed).toBe(0)
})

it('pushes wrap and read-only changes through the live handle', () => {
  const { chunk, handle } = mountHandle()
  const handleRef = createRef<EditorHandle | null>() as MutableRefObject<EditorHandle | null>
  const base = { handleRef } as Partial<FileEditorProps>
  const view = render(createElement(FileEditor, {
    chunk, path: 'a.ts', initial: () => ({ doc: 'x' }), baseline: 'x', language: 'text',
    indentUnit: '  ', wrap: false, readOnly: false, dirty: false, eol: 'lf', bom: false, hidden: false,
    handleRef, onUnmount: () => {}, onDirty: () => {}, onSave: () => {}, t, ...base,
  }))
  view.rerender(createElement(FileEditor, {
    chunk, path: 'a.ts', initial: () => ({ doc: 'x' }), baseline: 'x', language: 'text',
    indentUnit: '  ', wrap: true, readOnly: true, dirty: false, eol: 'lf', bom: false, hidden: false,
    handleRef, onUnmount: () => {}, onDirty: () => {}, onSave: () => {}, t, ...base,
  }))
  expect(handle.wraps).toEqual([false, true])
  expect(handle.readOnlys).toEqual([false, true])
})

it('hands the buffer and selection back and destroys the view at unmount', () => {
  const onUnmount = vi.fn()
  const { chunk, handle } = mountHandle({ doc: 'edited text', selection: { anchor: 2, head: 7 } })
  const { handleRef } = draw({ onUnmount }, chunk)
  expect(handleRef.current).toBe(handle)
  cleanup()
  expect(onUnmount).toHaveBeenCalledExactlyOnceWith('edited text', { anchor: 2, head: 7 })
  expect(handle.destroyed).toBe(1)
  expect(handleRef.current).toBeNull()
})

it('builds nothing into a host React has already removed', () => {
  // A pane switch can tear the preview down in the batch that mounted it: the
  // tree is deleted before this mount-only effect flushes, so the editor must
  // not be built into a host node that is already gone.
  const live = mountHandle()
  render(createElement(FileEditor, editorProps({}, live.chunk)))
  const handle = new FakeHandle('gone')
  const createEditor = vi.fn(() => handle)
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  root.render(createElement(FileEditor, editorProps({}, { createEditor, validateYaml: () => null })))
  act(() => { root.unmount() })
  expect(createEditor).not.toHaveBeenCalled()
  expect(handle.focused).toBe(0)
  container.remove()
})

it('leaves a handle the parent has already replaced alone', () => {
  const { chunk } = mountHandle()
  const { handleRef } = draw({}, chunk)
  const replacement = new FakeHandle('other')
  handleRef.current = replacement
  cleanup()
  expect(handleRef.current).toBe(replacement)
})

it('loads the editor chunk once and keeps it for the next mount', async () => {
  expect(editorChunkIfLoaded()).toBeNull()
  const loaded = await loadEditorChunk()
  expect(loaded).toBe(editorChunkIfLoaded())
  expect(typeof loaded.createEditor).toBe('function')
  expect(await loadEditorChunk()).toBe(loaded)
})

it('drops the memo when the chunk cannot be loaded, so the next press retries', async () => {
  vi.resetModules()
  vi.doMock('../src/client/editor-chunk.ts', () => Promise.reject(new Error('chunk unavailable')))
  try {
    const fresh = await import('../src/client/FileEditor.tsx')
    expect(fresh.editorChunkIfLoaded()).toBeNull()
    await expect(fresh.loadEditorChunk()).rejects.toThrow()
    expect(fresh.editorChunkIfLoaded()).toBeNull()
    // The failure left no memo behind: a chunk that loads on the retry mounts,
    // where a replayed rejected promise would refuse forever.
    vi.doMock('../src/client/editor-chunk.ts', () => ({ createEditor: () => { throw new Error('unused') }, validateYaml: () => null }))
    expect(await fresh.loadEditorChunk()).toBe(fresh.editorChunkIfLoaded())
  } finally {
    vi.doUnmock('../src/client/editor-chunk.ts')
  }
})
