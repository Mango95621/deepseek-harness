/**
 * The prompt editor's idle transitions: what a mirror or a save result does
 * when the editor has no write of its own in flight.
 *
 * An editor nobody has typed in has nothing to protect, so an external value is
 * simply adopted as the new baseline instead of being flagged as a conflict —
 * the conflict rule exists for the user's unsaved text, and reporting one over a
 * clean editor would ask them to reload a value they never changed. A success
 * that arrives with no captured write cannot invent saved text either.
 */
import { expect, it } from 'vitest'

import { parsePromptPreview, promptEditorInitial, promptEditorReduce, promptUtf8Bytes } from '../src/client/testkit.ts'
import type { PromptEditorState } from '../src/client/suggest-prompt-config.ts'

const mirror = (state: PromptEditorState, value: string | null): PromptEditorState =>
  promptEditorReduce(state, { type: 'mirror', value })

it('the fallback byte count spans every UTF-8 width, including isolated surrogates', () => {
  const encoder = globalThis.TextEncoder
  try {
    Reflect.set(globalThis, 'TextEncoder', undefined)
    const text = 'aé中😀\ud800'
    expect(promptUtf8Bytes(text), 'one, two, three and four byte characters').toBe(Buffer.byteLength(text, 'utf8'))
  } finally {
    globalThis.TextEncoder = encoder
  }
})

/** A complete preview payload, mutated by each case. */
const previewValue = (overrides: Record<string, unknown> = {}) => ({
  kind: 'suggest-prompt',
  view: 'effective',
  source: 'default',
  configuredPrompt: '',
  languageSetting: 'auto',
  variants: { zh: { system: 's', userReminder: 'u' }, en: { system: 's', userReminder: 'u' } },
  ...overrides,
})

it('a preview naming a source the protocol does not define is rejected', () => {
  expect(parsePromptPreview({ ok: true, value: previewValue() }, 'effective')).not.toBe(null)
  expect(parsePromptPreview({ ok: true, value: previewValue({ source: 'somewhere-else' }) }, 'effective')).toBe(null)
  expect(parsePromptPreview({ ok: true, value: previewValue({ source: 'custom' }) }, 'effective'), 'a custom source needs a custom prompt').toBe(null)
  expect(parsePromptPreview({ ok: true, value: previewValue({ view: 'default', source: 'custom', configuredPrompt: 'mine' }) }, 'default'), 'the default reader shows the host default, never a custom rule').toBe(null)
})

it('a mirror over a clean editor is adopted as the new baseline, never a conflict', () => {
  const adopted = mirror(promptEditorInitial('old'), 'external')
  expect(adopted).toEqual(promptEditorInitial('external'))
  expect(adopted.conflict).toBe(false)
  expect(adopted.result, 'the previous save result does not survive the adoption').toBe('idle')
})

it('a mirror that clears the configured prompt adopts the empty default', () => {
  expect(mirror(promptEditorInitial('old'), null)).toEqual(promptEditorInitial(null))
  expect(mirror(promptEditorInitial('old'), ''), 'a clean editor takes the cleared value').toEqual(promptEditorInitial(''))
})

it('a mirror that differs while the draft is unsaved is a conflict, and an unchanged one is not a change', () => {
  const state = promptEditorInitial('old')
  expect(mirror(state, 'old'), 'an unchanged baseline is the same state object').toBe(state)
  const edited = promptEditorReduce(state, { type: 'edit', text: 'draft' })
  const external = mirror(edited, 'external')
  expect(external.draft, 'the user text is left alone').toBe('draft')
  expect(external.saved, 'the host value is recorded as what it now holds').toBe('external')
  expect(external.conflict, 'the editor is holding text the host never saw').toBe(true)
})

it('a mirror during an edit or a save is a conflict, not an adoption', () => {
  const edited = promptEditorReduce(promptEditorInitial('old'), { type: 'edit', text: 'draft' })
  expect(mirror(edited, 'external').conflict, 'unsaved text is never replaced').toBe(true)
  const saving = promptEditorReduce(edited, { type: 'start' })
  expect(mirror(saving, 'external').conflict, 'a write in flight is not a clean editor').toBe(true)
})

it('a success with no captured write reports saved without inventing text', () => {
  const state = promptEditorInitial('old')
  const done = promptEditorReduce(state, { type: 'success' })
  expect(done).toEqual({ ...state, saving: false, result: 'saved' })
  expect(done.draft, 'the draft is the user text, not a guess').toBe('old')
  expect(done.saved).toBe('old')
})

it('a mirror that contradicts a completed save closes the pending step', () => {
  let state = promptEditorReduce(promptEditorInitial('old'), { type: 'edit', text: 'next' })
  state = promptEditorReduce(state, { type: 'start' })
  state = promptEditorReduce(state, { type: 'success' })
  expect(state.pending, 'the captured write is held until the mirror agrees').toEqual({ before: 'old', target: 'next' })
  const conflicted = mirror(state, 'other')
  expect(conflicted.conflict).toBe(true)
  expect(conflicted.saved).toBe('other')
  expect(conflicted.pending, 'no write is in flight, so nothing further is held').toBe(null)
})

it('a success after a save acknowledges the captured text and closes the pending step', () => {
  let state = promptEditorReduce(promptEditorInitial('old'), { type: 'edit', text: '  next  ' })
  state = promptEditorReduce(state, { type: 'start' })
  state = promptEditorReduce(state, { type: 'success' })
  expect(state.draft).toBe('  next  ')
  expect(state.saved, 'the normalized target is what the host stored').toBe('  next  ')
  expect(state.pending, 'the captured write is held until the mirror agrees').toEqual({ before: 'old', target: '  next  ' })
  expect(mirror(state, '  next  ').pending).toBe(null)
})
