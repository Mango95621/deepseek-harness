// @vitest-environment jsdom
/**
 * The lazy editor chunk: the one CodeMirror mount in the shipped tree.
 *
 * This is the only module allowed to pull CodeMirror in, and it is loaded the
 * first time the user presses "edit" — so the contract the panel depends on is
 * the handle it hands back: the text it currently holds, the selection, a
 * buffer that can be replaced wholesale, a baseline that moves when the user
 * saves, and the three callbacks (dirty, cursor, save) the surrounding edit
 * state is driven by.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createEditor, validateYaml } from '../src/client/editor-chunk.ts'
import type { EditorOptions } from '../src/client/editor-chunk.ts'
import type { EditorLanguage } from '../src/client/edit-buffer.ts'

/** The options a FilesTab passes, with only the fields a case cares about. */
function options(overrides: Partial<EditorOptions> = {}): EditorOptions & {
  readonly dirty: boolean[]
  readonly cursors: Array<[number, number]>
  readonly saves: number[]
} {
  const dirty: boolean[] = []
  const cursors: Array<[number, number]> = []
  const saves: number[] = []
  return {
    doc: '{"a": 1}\n',
    baseline: '{"a": 1}\n',
    language: 'json',
    indentUnit: '  ',
    wrap: false,
    readOnly: false,
    ariaLabel: 'config.json',
    onDirty: (next) => { dirty.push(next) },
    onCursor: (line, column) => { cursors.push([line, column]) },
    onSave: () => { saves.push(saves.length + 1) },
    dirty, cursors, saves,
    ...overrides,
  }
}

/** The element an editor is mounted into. */
function host(): HTMLElement {
  const parent = document.createElement('div')
  document.body.appendChild(parent)
  return parent
}

afterEach(() => { document.body.innerHTML = '' })

describe('mounting an editor', () => {
  it('reports the text it holds and the baseline it was opened against', () => {
    const o = options()
    const handle = createEditor(host(), o)
    expect(handle.getText()).toBe('{"a": 1}\n')
    expect(handle.getSelection()).toEqual({ anchor: 0, head: 0 })
    expect(o.cursors, 'the cursor starts on line 1, column 1').toContainEqual([1, 1])
    expect(o.dirty, 'a document that already matches its baseline reports no change').toEqual([])
    handle.destroy()
  })

  it('reports dirty once the buffer stops matching the baseline', () => {
    const o = options()
    const handle = createEditor(host(), o)
    handle.replaceAll('{"a": 2}\n')
    expect(o.dirty).toEqual([true])
    handle.replaceAll('{"a": 1}\n')
    expect(o.dirty, 'putting the text back clears the flag rather than toggling it again').toEqual([true, false])
    handle.destroy()
  })

  it('moves the baseline when a save makes the current text clean', () => {
    const o = options()
    const handle = createEditor(host(), o)
    handle.replaceAll('{"a": 2}\n')
    handle.markClean()
    expect(o.dirty.at(-1), 'the saved text is the new baseline').toBe(false)
    expect(handle.getText()).toBe('{"a": 2}\n')
    handle.destroy()
  })

  it('takes a replacement with its own baseline in one step', () => {
    const o = options()
    const handle = createEditor(host(), o)
    handle.replaceAll('changed\n')
    expect(o.dirty.at(-1)).toBe(true)
    handle.replaceAll('other\n', 'other\n')
    expect(handle.getText()).toBe('other\n')
    expect(o.dirty.at(-1), 'the reloaded document is clean against the text it came from').toBe(false)
    handle.destroy()
  })

  it('clamps an opening selection to the document that arrived', () => {
    // The remembered cursor comes from a previous version of the file.
    const handle = createEditor(host(), options({ doc: 'short\n', baseline: 'short\n', selection: { anchor: 999, head: 500 } }))
    expect(handle.getSelection(), 'both ends land on the end of the short document').toEqual({ anchor: 6, head: 6 })
    handle.destroy()
  })

  it('applies an opening selection that fits', () => {
    const handle = createEditor(host(), options({ doc: 'one\ntwo\n', baseline: 'one\ntwo\n', selection: { anchor: 0, head: 3 } }))
    expect(handle.getSelection()).toEqual({ anchor: 0, head: 3 })
    handle.destroy()
  })

  it('opens already wrapped when the caller asked for it', () => {
    const handle = createEditor(host(), options({ wrap: true }))
    expect(handle.getText()).toBe('{"a": 1}\n')
    handle.destroy()
  })

  it('switches wrapping, read-only and focus on demand', () => {
    const o = options()
    const handle = createEditor(host(), o)
    expect(() => {
      handle.setWrap(true)
      handle.setWrap(false)
      handle.setReadOnly(true)
      handle.setReadOnly(false)
      handle.focus()
    }).not.toThrow()
    handle.destroy()
  })

  it('reports the cursor as the selection moves', () => {
    const o = options()
    const handle = createEditor(host(), o)
    handle.replaceAll('first\nsecond\n')
    expect(o.cursors.length, 'every move reports the 1-based line and column').toBeGreaterThan(1)
    const last = o.cursors.at(-1)
    expect(last?.[0]).toBeGreaterThanOrEqual(1)
    expect(last?.[1]).toBeGreaterThanOrEqual(1)
    handle.destroy()
  })

  it('destroys the editor it mounted', () => {
    const parent = host()
    const handle = createEditor(parent, options())
    expect(parent.querySelector('.cm-editor')).not.toBe(null)
    handle.destroy()
    expect(parent.querySelector('.cm-editor')).toBe(null)
  })
})

describe('the editor\'s keymap and text handling', () => {
  it('saves on Mod-s and leaves the browser shortcut alone', () => {
    const o = options()
    const handle = createEditor(host(), o)
    const content = document.querySelector('.cm-content')
    expect(content, 'CodeMirror mounted a content element').not.toBe(null)
    content?.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true }))
    expect(o.saves, 'Ctrl/Cmd+S is the panel\'s save, not the browser\'s').toHaveLength(1)
    handle.destroy()
  })
})

describe('the languages the panel can open', () => {
  const cases: Array<[EditorLanguage, string]> = [
    ['json', '{"a": 1}'],
    ['xml', '<a/>'],
    ['markdown', '# Title\n'],
    ['yaml', 'a: 1\n'],
    ['toml', 'a = 1\n'],
    ['properties', 'a=1\n'],
    ['text', 'plain\n'],
  ]

  for (const [language, doc] of cases) {
    it(`mounts a ${language} document`, () => {
      const handle = createEditor(host(), options({ language, doc, baseline: doc }))
      expect(handle.getText()).toBe(doc)
      handle.destroy()
    })
  }

  it('uses tabs as the indent unit when the file does', () => {
    const handle = createEditor(host(), options({ language: 'text', indentUnit: '\t' }))
    expect(handle.getText()).toBe('{"a": 1}\n')
    handle.destroy()
  })
})

describe('validateYaml', () => {
  it('is re-exported so the chunk is the one place the YAML parser lives', () => {
    expect(validateYaml('a: 1\n')).toBe(null)
    expect(validateYaml('a: [1\n')).not.toBe(null)
  })
})

describe('a read-only editor', () => {
  it('still reports its text without letting the buffer change', () => {
    const o = options({ readOnly: true })
    const handle = createEditor(host(), o)
    expect(handle.getText()).toBe('{"a": 1}\n')
    expect(o.dirty, 'a read-only mount reports nothing to save').toEqual([])
    handle.destroy()
  })
})

describe('the theme and highlight style', () => {
  it('are applied without a browser error', () => {
    const spy = vi.spyOn(console, 'error')
    try {
      const handle = createEditor(host(), options({ language: 'json' }))
      expect(spy.mock.calls, 'a broken highlight definition would log here').toEqual([])
      handle.destroy()
    } finally {
      spy.mockRestore()
    }
  })
})
