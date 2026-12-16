// @vitest-environment jsdom
/**
 * The file browser's edit-mode controls.
 *
 * `renderEditControls` is a pure builder — the caller composes the returned
 * elements into its wide, compact and reader bars — so what is pinned here is
 * which control exists in which state and what its handler does: the entry is
 * absent while editing and for a file the host says cannot be edited (disabled
 * with its reason in the tip instead), save and cancel are the only way out,
 * the wrap toggle is absent from the Markdown draft preview it does not apply
 * to, and the edit/preview switch hands the editor's current text to the
 * preview rather than a stale snapshot.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import type { JSX } from 'react'
import { renderEditControls, useEditPreview } from '../src/client/files-edit-ui.ts'
import type { FileEditApi } from '../src/client/use-file-edit.ts'
import type { EditAvailability } from '../src/client/edit-buffer.ts'
import type { GitKey } from '../src/client/locales.ts'

/** A dictionary stand-in: the key plus the params it was called with. */
const t = (key: GitKey, params?: Record<string, string | number>): string =>
  params === undefined ? key : `${key}(${JSON.stringify(params)})`

/** The API a FilesTab bar passes in, with only the fields a case cares about. */
function fileEdit(overrides: Partial<FileEditApi> = {}): FileEditApi {
  return {
    availability: { state: 'ready' },
    draft: null, dirty: false, saving: false, starting: false, detached: false, rootMoved: false,
    start: vi.fn(), cancel: vi.fn(), save: vi.fn(), guard: vi.fn(), drop: vi.fn(),
    snapshot: () => null, currentText: () => 'the editor text',
    editorNode: () => null, noticeNode: [], confirmNode: () => null,
    ...overrides,
  }
}

/** The props of a rendered element, so a handler can be invoked directly. */
const props = (element: JSX.Element | null): Record<string, unknown> => {
  if (element === null) throw new Error('expected an element')
  return element.props as Record<string, unknown>
}

/** The button inside a ShortTip wrapper. */
const tipButton = (element: JSX.Element | null): JSX.Element => props(element).children as JSX.Element

const build = (o: Partial<Parameters<typeof renderEditControls>[0]> = {}) => renderEditControls({
  fileEdit: fileEdit(), editing: false, markdown: false,
  preview: { text: null, set: vi.fn() }, wrap: false, toggleWrap: vi.fn(),
  tipResetKey: 'k', modeId: 'm', t,
  ...o,
})

afterEach(() => { cleanup() })

describe('the edit entry', () => {
  it('offers the entry for a file that can be edited', () => {
    const edit = fileEdit()
    const { editButton } = build({ fileEdit: edit })
    expect(props(editButton).label).toBe('files.edit')
    const button = tipButton(editButton)
    expect(props(button)['aria-busy']).toBe(false)
    expect('aria-disabled' in (button.props as object)).toBe(false)
    act(() => { (props(button).onClick as () => void)() })
    expect(edit.start).toHaveBeenCalledTimes(1)
  })

  it('says it is still checking the file while the read is in flight', () => {
    const edit = fileEdit({ starting: true })
    const button = tipButton(build({ fileEdit: edit }).editButton)
    expect(props(build({ fileEdit: edit }).editButton).label).toBe('files.editStarting')
    act(() => { (props(button).onClick as () => void)() })
    expect(edit.start, 'a second click while starting would queue another read').not.toHaveBeenCalled()
  })

  it('shows a file the host refuses to edit as disabled, with the reason in its tip', () => {
    const edit = fileEdit({ availability: { state: 'disabled', reason: 'files.editBlockedMixedEol' } })
    const { editButton } = build({ fileEdit: edit })
    expect(props(editButton).label, 'the tip states which rule blocked it').toBe('files.editBlockedMixedEol')
    const button = tipButton(editButton)
    expect(props(button)['aria-disabled']).toBe(true)
    act(() => { (props(button).onClick as () => void)() })
    expect(edit.start).not.toHaveBeenCalled()
  })

  it('hides the entry for a file with no edit path', () => {
    const edit = fileEdit({ availability: { state: 'hidden' } })
    expect(build({ fileEdit: edit }).editButton).toBe(null)
  })

  it('hides the entry while the file is already being edited', () => {
    const edit = fileEdit()
    expect(build({ fileEdit: edit, editing: true }).editButton).toBe(null)
    expect(edit.start).not.toHaveBeenCalled()
  })

  it('prefers the settled answer the caller passes over the in-flight one', () => {
    // The bar keeps showing the settled file's answer while the next read is
    // in flight, so the entry does not blink out between two documents.
    const settled: EditAvailability = { state: 'disabled', reason: 'files.editBlockedTooLarge' }
    const { editButton } = build({ fileEdit: fileEdit({ availability: { state: 'hidden' } }), availability: settled })
    expect(props(editButton).label).toBe('files.editBlockedTooLarge')
  })
})

describe('save and cancel', () => {
  it('are absent outside edit mode', () => {
    expect(build().editActions).toBe(null)
  })

  it('cancel leaves the draft behind without asking', () => {
    const edit = fileEdit()
    const set = vi.fn()
    const actions = build({ fileEdit: edit, editing: true, preview: { text: 'draft', set } })
    const cancel = tipButton((props(actions.editActions).children as JSX.Element[])[0] as JSX.Element)
    expect(props(cancel).disabled).toBe(false)
    act(() => { (props(cancel).onClick as () => void)() })
    expect(set, 'the draft preview is dropped with the draft').toHaveBeenCalledWith(null)
    expect(edit.cancel).toHaveBeenCalledTimes(1)
  })

  it('save refuses while there is nothing to save, while saving, or after the root moved', () => {
    const cases: Array<[Partial<FileEditApi>, boolean]> = [
      [{ dirty: false }, true],
      [{ dirty: true }, false],
      [{ dirty: true, saving: true }, true],
      [{ dirty: true, rootMoved: true }, true],
    ]
    for (const [overrides, disabled] of cases) {
      const { editActions } = build({ fileEdit: fileEdit(overrides), editing: true })
      const save = tipButton((props(editActions).children as JSX.Element[])[1] as JSX.Element)
      expect(props(save).disabled, JSON.stringify(overrides)).toBe(disabled)
    }
  })

  it('save reports its progress and writes the draft', () => {
    const edit = fileEdit({ dirty: true })
    const save = tipButton((props(build({ fileEdit: edit, editing: true }).editActions).children as JSX.Element[])[1] as JSX.Element)
    expect(props(save).children, 'the label states the operation in progress').toBe('files.editSave')
    expect(props(save)['aria-busy']).toBe(false)
    act(() => { (props(save).onClick as () => void)() })
    expect(edit.save).toHaveBeenCalledTimes(1)

    const saving = build({ fileEdit: fileEdit({ dirty: true, saving: true }), editing: true })
    const busy = tipButton((props(saving.editActions).children as JSX.Element[])[1] as JSX.Element)
    expect(props(busy).children).toBe('files.editSaving')
    expect(props(busy)['aria-busy']).toBe(true)
  })
})

describe('the wrap toggle', () => {
  it('is offered in edit mode and reports whether wrap is on', () => {
    const toggleWrap = vi.fn()
    const { editWrapButton } = build({ editing: true, wrap: true, toggleWrap })
    const button = tipButton(editWrapButton)
    expect(props(button)['aria-pressed']).toBe(true)
    act(() => { (props(button).onClick as () => void)() })
    expect(toggleWrap).toHaveBeenCalledTimes(1)
  })

  it('is absent outside edit mode', () => {
    expect(build({ wrap: true }).editWrapButton).toBe(null)
  })

  it('is absent from the Markdown draft preview, which wraps on its own', () => {
    expect(build({ editing: true, preview: { text: 'draft', set: vi.fn() } }).editWrapButton).toBe(null)
  })
})

describe('the edit / preview switch', () => {
  const options = (element: JSX.Element | null): string[] =>
    (props(element).options as Array<{ value: string }>).map(option => option.value)

  it('is offered for a Markdown draft in edit mode', () => {
    const { editModeSeg } = build({ editing: true, markdown: true })
    expect(props(editModeSeg).value).toBe('edit')
    expect(options(editModeSeg)).toEqual(['edit', 'preview'])
    expect(props(editModeSeg).id).toBe('m')
  })

  it('is absent outside edit mode and for a file that is not Markdown', () => {
    expect(build({ editing: false, markdown: true }).editModeSeg).toBe(null)
    expect(build({ editing: true, markdown: false }).editModeSeg).toBe(null)
  })

  it('hands the editor\'s current text to the preview, and back to the editor', () => {
    const edit = fileEdit({ currentText: () => 'live text' })
    const set = vi.fn()
    const { editModeSeg } = build({ fileEdit: edit, editing: true, markdown: true, preview: { text: null, set } })
    act(() => { (props(editModeSeg).onChange as (next: string) => void)('preview') })
    expect(set, 'a stale snapshot would show text the editor has since changed').toHaveBeenCalledWith('live text')
    act(() => { (props(editModeSeg).onChange as (next: string) => void)('edit') })
    expect(set).toHaveBeenLastCalledWith(null)
  })

  it('shows the preview as the selected option once a draft is being previewed', () => {
    const { editModeSeg } = build({ editing: true, markdown: true, preview: { text: 'draft', set: vi.fn() } })
    expect(props(editModeSeg).value).toBe('preview')
  })
})

describe('useEditPreview', () => {
  const mount = (editing: boolean) =>
    renderHook((props: { editing: boolean }) => useEditPreview(props.editing), { initialProps: { editing } })

  it('holds no draft until the caller switches to the preview', () => {
    const { result } = mount(true)
    expect(result.current.text).toBe(null)
    expect(result.current.segments, 'nothing to render without a draft').toBe(undefined)
  })

  it('renders the draft into mermaid figures and Markdown around them', () => {
    const { result } = mount(true)
    act(() => { result.current.set('Intro\n\n```mermaid\ngraph TD; A-->B\n```\n\nOutro\n') })
    expect(result.current.text).not.toBe(null)
    expect(result.current.segments?.map(segment => segment.kind)).toEqual(['markdown', 'mermaid', 'markdown'])
  })

  it('turns keyboard markup in the Markdown half into code', () => {
    const { result } = mount(true)
    act(() => { result.current.set('press <kbd>Mod</kbd>+<kbd>S</kbd>\n') })
    const [segment] = result.current.segments ?? []
    expect(segment?.kind).toBe('markdown')
    expect(segment?.kind === 'markdown' ? segment.text : '').not.toContain('<kbd>')
  })

  it('drops the draft when the caller leaves edit mode', () => {
    const { result, rerender } = mount(true)
    act(() => { result.current.set('# draft\n') })
    expect(result.current.text).toBe('# draft\n')
    rerender({ editing: false })
    expect(result.current.text, 'leaving edit mode must not keep a stale preview').toBe(null)
    expect(result.current.segments).toBe(undefined)
  })
})
