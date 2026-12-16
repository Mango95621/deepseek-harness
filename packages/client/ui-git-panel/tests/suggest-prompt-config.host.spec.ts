
import { expect, it } from 'vitest'
import { GitPanelService } from '../src/host/index.ts'
import {
  supportsSuggestPrompt, promptUtf8Bytes, normalizePrompt, savedPrompt, savedPromptLanguage,
  samePromptIdentity, parsePromptPreview, promptPreviewErrorStatus, promptEditorInitial, promptEditorDirty, promptEditorReduce,
} from '../src/client/suggest-prompt-config.ts'
import type { PromptEditorState } from '../src/client/suggest-prompt-config.ts'

const MAX = 16 * 1024
// Independent wire contract oracle: 16 KiB rules plus a 4 KiB host wrapper.
const PREVIEW_MAX = 20 * 1024
const LANGUAGES: readonly ('auto' | 'zh' | 'en')[] = ['auto', 'zh', 'en']
const RENDERED_LANGUAGES: readonly ('zh' | 'en')[] = ['zh', 'en']
const VARIANT_FIELDS: readonly ('system' | 'userReminder')[] = ['system', 'userReminder']

/** One rendered variant. The reader's cases write every field of it, so the
 * values are read back as unknown. */
interface PreviewVariant {
  [field: string]: unknown
}

/** The preview reply; its fields are writable because the cases rewrite them. */
interface PreviewReply {
  ok: boolean
  value: {
    kind: string
    view: string
    source: string
    configuredPrompt: string
    languageSetting: string
    variants: Record<'zh' | 'en', PreviewVariant>
  }
}

const preview = (prompt = '', languageSetting = 'auto', view = 'effective'): PreviewReply => ({
  ok: true,
  value: {
    kind: 'suggest-prompt', view, source: prompt === '' ? 'default' : 'custom', configuredPrompt: prompt, languageSetting,
    variants: { zh: { system: '中文系统\n原文', userReminder: '中文提醒' }, en: { system: 'English system\noriginal', userReminder: 'English reminder' } },
  },
})
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value))

it('prompt edit support is an exact schema declaration, never a value or description', () => {
  for (const schema of [undefined, null, [], {}, { value: { suggestPrompt: '' } }, { description: 'suggestPrompt' }, { dict: [] }, { dict: { suggestPromptOther: {} } }]) {
    expect(supportsSuggestPrompt(schema)).toBe(false)
  }
  expect(supportsSuggestPrompt({ dict: { suggestPrompt: {} } })).toBe(true)
  expect(supportsSuggestPrompt({ dict: Object.create({ suggestPrompt: {} }) })).toBe(false)
})

/** One ref of the serialized config graph. A case plants a callback on it to
 * prove the declaration reader never executes one. */
interface ConfigGraphRef {
  type: string
  dict?: Record<string, number>
  description?: string
  callback?: () => void
}

it('actual host Config.toJSON serialization declares prompt support without hydrating callbacks', () => {
  const serialized = GitPanelService.Config.toJSON()
  expect(supportsSuggestPrompt(serialized)).toBe(true)
  const old = clone(serialized)
  const oldRoot = old.refs?.[old.uid]
  if (oldRoot?.dict === undefined) throw new Error('the serialized config root declares no dict')
  delete oldRoot.dict.suggestPrompt
  expect(supportsSuggestPrompt(old)).toBe(false)
  const graph: { readonly uid: number; readonly refs: { 1: ConfigGraphRef; 3: ConfigGraphRef; 4: ConfigGraphRef } } = {
    uid: 4,
    refs: { 1: { type: 'boolean' }, 3: { type: 'any' }, 4: { type: 'object', dict: { showInputPill: 1, suggestPrompt: 3 } } },
  }
  expect(supportsSuggestPrompt(graph)).toBe(true)
  for (const invalid of [
    { uid: 7, refs: graph.refs }, { uid: '4', refs: graph.refs }, { uid: -1, refs: graph.refs },
    { uid: 4, refs: [] }, { uid: 4, refs: null }, { uid: 4, refs: { 4: { type: 'object', dict: { suggestPrompt: 3 } } } },
    { uid: 4, refs: { 4: { type: 'union', dict: { suggestPrompt: 3 } }, 3: {} } },
    { uid: 4, refs: { 4: { type: 'object', dict: { suggestPrompt: '3' } }, 3: {} } },
    { uid: 4, refs: { 4: { type: 'object', dict: { suggestPrompt: 3 } }, 3: null } },
    { uid: 4, refs: { 4: { type: 'object', description: 'suggestPrompt' }, 3: { type: 'any' } } },
    { uid: 4, refs: { 4: { type: 'object', dict: {} }, 3: { type: 'object', dict: { suggestPrompt: 4 } } } },
  ]) expect(supportsSuggestPrompt(invalid)).toBe(false)
  graph.refs[3].callback = () => { throw new Error('callback must not execute') }
  expect(supportsSuggestPrompt(graph)).toBe(true)
})

it('UTF-8 ceiling counts bytes, including emoji and isolated surrogates', () => {
  for (const text of ['ascii', '中文', '😀', '\ud800', '\udc00', 'a😀中']) {
    expect(promptUtf8Bytes(text)).toBe(Buffer.byteLength(text, 'utf8'))
  }
  expect(savedPrompt('😀'.repeat(MAX / 4))).toBe('😀'.repeat(MAX / 4))
  expect(savedPrompt('😀'.repeat(MAX / 4) + 'a')).toBe(null)
  expect(savedPrompt('a'.repeat(MAX))).toBe('a'.repeat(MAX))
  expect(savedPrompt('a'.repeat(MAX + 1))).toBe(null)
  expect(savedPrompt(42)).toBe(null)
  expect(savedPrompt(null)).toBe(null)
})

it('fallback byte counting is the TextEncoder equivalent', () => {
  const encoder = globalThis.TextEncoder
  try {
    Reflect.set(globalThis, 'TextEncoder', undefined)
    expect(promptUtf8Bytes('a😀中\ud800\udc00\ud800')).toBe(Buffer.byteLength('a😀中\ud800\udc00\ud800'))
  } finally {
    globalThis.TextEncoder = encoder
  }
})

it('blank defaults normalize while non-empty rules preserve every original character', () => {
  expect(savedPrompt(undefined)).toBe('')
  expect(normalizePrompt(' \t\n\r\u3000')).toBe('')
  expect(savedPrompt(' \t\n\r\u3000')).toBe('')
  expect(savedPrompt(' '.repeat(MAX + 1)), 'arbitrary whitespace is always the default').toBe('')
  expect(promptUtf8Bytes(normalizePrompt(' '.repeat(MAX + 1))), 'display/save ceiling treats blank as default').toBe(0)
  expect(normalizePrompt('  title\r\n\tbody\r  '), 'non-empty indentation and line endings are never normalized').toBe('  title\r\n\tbody\r  ')
  expect(savedPromptLanguage('zh')).toBe('zh')
  expect(savedPromptLanguage('en')).toBe('en')
  expect(savedPromptLanguage('unknown')).toBe('auto')
})

it('preview identity uses both original prompt and language, without concatenation collisions', () => {
  expect(samePromptIdentity({ configuredPrompt: 'en|auto', languageSetting: 'zh' }, { configuredPrompt: 'en|auto', languageSetting: 'zh' })).toBe(true)
  expect(samePromptIdentity({ configuredPrompt: 'x', languageSetting: 'zh' }, { configuredPrompt: 'x', languageSetting: 'en' })).toBe(false)
  expect(samePromptIdentity({ configuredPrompt: ' x', languageSetting: 'auto' }, { configuredPrompt: 'x', languageSetting: 'auto' })).toBe(false)
})

it('strict preview validation accepts both complete variants and correct view/source', () => {
  for (const language of LANGUAGES) {
    expect(parsePromptPreview(preview('  custom\ntext  ', language), 'effective')).toEqual(preview('  custom\ntext  ', language).value)
    expect(parsePromptPreview(preview('', language, 'default'), 'default')).toEqual(preview('', language, 'default').value)
  }
  expect(parsePromptPreview(preview('custom'), 'default')).toBe(null)
  expect(parsePromptPreview({ ok: false, error: { code: 'transport' } }, 'effective')).toBe(null)
  expect(parsePromptPreview({ ok: true, value: { ok: true, value: preview().value } }, 'effective'), 'transport envelope cannot masquerade as the business result').toBe(null)
  for (const data of [null, undefined, true, [], {}, { ok: true }, { ok: true, value: [] }]) expect(parsePromptPreview(data, 'effective')).toBe(null)
})

it('preview business errors distinguish invalid saved config from retryable failures and malformed wire data', () => {
  expect(promptPreviewErrorStatus({ ok: false, error: { code: 'suggest-prompt-invalid' } }, 'effective')).toBe('config-invalid')
  expect(promptPreviewErrorStatus({ ok: false, error: { code: 'suggest-prompt-invalid' } }, 'default'), 'custom config rejection cannot make the default reader non-retryable').toBe('failed')
  for (const code of ['transport', 'unsupported-query', '', null, 17]) {
    expect(promptPreviewErrorStatus({ ok: false, error: { code } }, 'effective')).toBe('failed')
  }
  for (const error of [undefined, null, [], 'suggest-prompt-invalid']) {
    expect(promptPreviewErrorStatus({ ok: false, error }, 'effective')).toBe('failed')
  }
  const responses: unknown[] = [null, undefined, [], {}, preview(), { ok: true, error: { code: 'suggest-prompt-invalid' } }, { ok: false, value: { ok: false, error: { code: 'suggest-prompt-invalid' } } }]
  for (const data of responses) {
    expect(promptPreviewErrorStatus(data, 'effective'), 'only the direct business error code changes the failure class').toBe(envelopeFailed(data) ? 'failed' : 'invalid')
  }
})

/** Whether a reply's own envelope reports a failure. */
function envelopeFailed (response: unknown): boolean {
  return typeof response === 'object' && response !== null && 'ok' in response && response.ok === false
}

/** The variants object of a reply body a case rewrites. */
interface PreviewVariants {
  zh?: PreviewVariant | null
  en?: PreviewVariant | null
}

/** One reply body a corruption case rewrites. Every field is optional and
 * loosely typed: each case plants a value the wire contract forbids, and the
 * reader under test is what has to reject it. */
interface PreviewBody {
  kind?: unknown
  view?: unknown
  source?: unknown
  configuredPrompt?: unknown
  languageSetting?: unknown
  variants?: PreviewVariants | readonly unknown[]
}

/** The variants object of a body a case rewrites; every fixture carries one. */
function variantsOf (v: PreviewBody): PreviewVariants {
  const variants = v.variants
  if (variants === undefined || !('zh' in variants)) throw new Error('the preview fixture carries no variants object')
  return variants
}

it('every wire discriminator, field, type and bound is checked, including the hidden variant', () => {
  const mutations: Array<(v: PreviewBody) => void> = [
    (v) => { delete v.kind }, (v) => { v.kind = 'model-catalog' }, (v) => { v.view = 'default' },
    (v) => { v.source = 'custom' }, (v) => { v.languageSetting = 'fr' }, (v) => { delete v.languageSetting },
    (v) => { v.configuredPrompt = 0 }, (v) => { delete v.configuredPrompt }, (v) => { v.configuredPrompt = ' \n' },
    (v) => { v.configuredPrompt = 'a'.repeat(MAX + 1); v.source = 'custom' },
    (v) => { delete v.variants }, (v) => { v.variants = [] }, (v) => { delete variantsOf(v).en },
    (v) => { variantsOf(v).zh = null }, (v) => { variantsOf(v).en!.userReminder = 1 },
    (v) => { variantsOf(v).en!.system = '' }, (v) => { delete variantsOf(v).zh!.userReminder },
    (v) => { variantsOf(v).zh!.system = '😀'.repeat(PREVIEW_MAX / 4 + 1) },
  ]
  for (const mutate of mutations) {
    const response = clone(preview('', 'zh'))
    mutate(response.value)
    expect(parsePromptPreview(response, 'effective'), mutate.toString()).toBe(null)
  }
})

it('preview bound is exactly 20 KiB UTF-8 for every field, including non-rendered variants', () => {
  const boundaryTexts = ['a'.repeat(PREVIEW_MAX), '😀'.repeat(PREVIEW_MAX / 4), '中'.repeat(Math.floor(PREVIEW_MAX / 3)) + 'aa']
  for (const language of RENDERED_LANGUAGES) {
    for (const field of VARIANT_FIELDS) {
      for (const text of boundaryTexts) {
        const response = preview('', language === 'zh' ? 'en' : 'zh')
        response.value.variants[language][field] = text
        expect(Buffer.byteLength(text, 'utf8')).toBe(PREVIEW_MAX)
        expect(parsePromptPreview(response, 'effective'), `${language}.${field} accepts exactly the ceiling`).toEqual(response.value)
        response.value.variants[language][field] += 'a'
        expect(parsePromptPreview(response, 'effective'), `${language}.${field} rejects one extra UTF-8 byte`).toBe(null)
      }
    }
  }
})

const reduce = promptEditorReduce
const edit = (state: PromptEditorState, text: string): PromptEditorState => reduce(state, { type: 'edit', text })
const mirror = (state: PromptEditorState, value: string | null): PromptEditorState => reduce(state, { type: 'mirror', value })

it('draft edits and unrelated mirrors never write or replace user text; failed save preserves draft', () => {
  let state = edit(promptEditorInitial('old'), 'new\nline')
  expect(promptEditorDirty(state)).toBe(true)
  expect(mirror(state, 'old')).toBe(state)
  state = reduce(reduce(state, { type: 'start' }), { type: 'failure' })
  expect(state.draft).toBe('new\nline')
  expect(state.saved).toBe('old')
  expect(state.result).toBe('failed')
  expect(state.pending).toBe(null)
})

it('successful save holds captured text across old mirrors until acknowledgment', () => {
  let state = edit(promptEditorInitial('old'), '  next\ntext ')
  state = reduce(reduce(state, { type: 'start' }), { type: 'success' })
  expect(state.draft).toBe('  next\ntext ')
  expect(state.saved).toBe('  next\ntext ')
  expect(promptEditorDirty(state)).toBe(false)
  expect(mirror(state, 'old'), 'no flashback to pre-save mirror').toBe(state)
  state = mirror(state, '  next\ntext ')
  expect(state.pending).toBe(null)
  expect(state.conflict).toBe(false)
})

it('mirror acknowledgment before set resolves is not an edit conflict', () => {
  let state = reduce(edit(promptEditorInitial('old'), 'new'), { type: 'start' })
  state = mirror(state, 'new')
  expect(state.conflict).toBe(false)
  state = reduce(state, { type: 'success' })
  state = mirror(state, 'new')
  expect(state.pending).toBe(null)
  expect(state.draft).toBe('new')
})

it('external changes during editing or saving demand explicit reload; never silently overwrite', () => {
  let state = edit(promptEditorInitial('old'), 'draft')
  state = mirror(state, 'external')
  expect(state.conflict).toBe(true)
  expect(state.draft).toBe('draft')
  expect(state.saved).toBe('external')
  state = reduce(state, { type: 'reload', value: 'external' })
  expect(state).toEqual(promptEditorInitial('external'))
  state = reduce(edit(state, 'next'), { type: 'start' })
  state = mirror(state, 'other')
  state = reduce(state, { type: 'success' })
  expect(state.conflict).toBe(true)
  expect(state.saved).toBe('other')
  expect(state.draft).toBe('next')
})

it('clear remains a draft operation, and blank save restores normalized default only on success', () => {
  let state = edit(promptEditorInitial('custom'), ' \n\t')
  expect(state.saved).toBe('custom')
  expect(promptEditorDirty(state)).toBe(true)
  state = reduce(reduce(state, { type: 'start' }), { type: 'success' })
  expect(state.draft).toBe('')
  expect(state.saved).toBe('')
  expect(mirror(state, 'custom')).toBe(state)
  expect(mirror(state, '').pending).toBe(null)
})
