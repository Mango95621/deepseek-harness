import type { GitSuggestPromptInstructions, GitSuggestPromptPreview, GitSuggestPromptView, SuggestLanguage } from './types.ts'
import { SUGGEST_PROMPT_MAX_BYTES, SUGGEST_PROMPT_PREVIEW_MAX_BYTES } from './types.ts'

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Exact field declaration, either a direct schema or settings' serialized graph.
 * Only the root and this field are read; hydration could execute schema callbacks.
 * @param schema - the settings schema, or its serialized node graph, or anything else the UI was handed.
 * @returns whether the root's `dict` declares `suggestPrompt` as a field reference.
 */
export function supportsSuggestPrompt(schema: unknown): boolean {
  if (!record(schema)) return false
  if (record(schema.dict)) return Object.hasOwn(schema.dict, 'suggestPrompt')
  const uid = schema.uid
  const refs = schema.refs
  if (typeof uid !== 'number' || !Number.isSafeInteger(uid) || uid < 0 || !record(refs) || !Object.hasOwn(refs, uid)) return false
  const root = refs[uid]
  if (!record(root) || root.type !== 'object' || !record(root.dict) || !Object.hasOwn(root.dict, 'suggestPrompt')) return false
  const field = root.dict.suggestPrompt
  return typeof field === 'number' && Number.isSafeInteger(field) && field >= 0 && Object.hasOwn(refs, field) && record(refs[field])
}

/**
 * TextEncoder replaces isolated surrogates with U+FFFD; the fallback does too.
 * @param text - the text to measure.
 * @returns the UTF-8 byte length the host would see.
 */
export function promptUtf8Bytes(text: string): number {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).byteLength
  let bytes = 0
  for (const char of text) {
    // The iterator yields one code point per step, never an empty string, so the
    // read is total; the default spells that instead of an unreadable arm.
    const [point = 0] = [char.codePointAt(0)]
    bytes += point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4
  }
  return bytes
}

/**
 * The stored form of a prompt: blank text is the empty string, and any other text keeps its own whitespace.
 * @param text - the editor or settings text.
 * @returns the text, or `''` when it holds only whitespace.
 */
export function normalizePrompt(text: string): string {
  return text.trim() === '' ? '' : text
}

/**
 * Missing is the host default; malformed configured values remain unknown.
 * @param value - the `suggestPrompt` field of the settings snapshot, as read from the wire.
 * @returns the stored prompt, `''` for a missing field, or null when the value is not a string or exceeds the byte limit.
 */
export function savedPrompt(value: unknown): string | null {
  if (value === undefined) return ''
  if (typeof value !== 'string') return null
  const normalized = normalizePrompt(value)
  return promptUtf8Bytes(normalized) <= SUGGEST_PROMPT_MAX_BYTES ? normalized : null
}

/**
 * The stored prompt language.
 * @param value - the `suggestLanguage` field of the settings snapshot, as read from the wire.
 * @returns the stored language, or `auto` when the field is missing or names no supported language.
 */
export function savedPromptLanguage(value: unknown): SuggestLanguage {
  return value === 'zh' || value === 'en' ? value : 'auto'
}

/** What makes a preview the answer to the editor's current request rather than to an earlier one. */
export interface PromptIdentity {
  readonly configuredPrompt: string
  readonly languageSetting: SuggestLanguage
}

/**
 * Compare the identity carried by a preview with the editor's current one.
 * @param preview - the identity the host echoed for the preview it returned.
 * @param expected - the identity of the settings the panel is editing.
 * @returns whether the preview describes the settings currently being edited.
 */
export function samePromptIdentity(preview: PromptIdentity, expected: PromptIdentity): boolean {
  return preview.configuredPrompt === expected.configuredPrompt && preview.languageSetting === expected.languageSetting
}

/** Why a preview could not be shown: the stored settings value is rejected, the host failed, or the response is malformed. */
export type PromptPreviewErrorStatus = 'config-invalid' | 'failed' | 'invalid'

/**
 * Business rejection is distinct from malformed wire data and transport failure.
 * @param response - the raw error response.
 * @param view - the preview variant that was requested.
 * @returns the status the editor reports for this response.
 */
export function promptPreviewErrorStatus(response: unknown, view: GitSuggestPromptView): PromptPreviewErrorStatus {
  if (!record(response) || response.ok !== false) return 'invalid'
  return view === 'effective' && record(response.error) && response.error.code === 'suggest-prompt-invalid' ? 'config-invalid' : 'failed'
}

/**
 * Both variants are checked, even when a fixed language renders only one.
 * @param response - the raw `suggest-prompt` query response.
 * @param view - the preview variant that was requested.
 * @returns the validated preview, or null for any field the checks did not prove.
 */
export function parsePromptPreview(response: unknown, view: GitSuggestPromptView): GitSuggestPromptPreview | null {
  if (!record(response) || response.ok !== true || !record(response.value)) return null
  const value = response.value
  if (value.kind !== 'suggest-prompt' || value.view !== view) return null
  if (value.languageSetting !== 'auto' && value.languageSetting !== 'zh' && value.languageSetting !== 'en') return null
  if (typeof value.configuredPrompt !== 'string' || savedPrompt(value.configuredPrompt) !== value.configuredPrompt) return null
  const source = value.source === 'default' || value.source === 'custom' ? value.source : null
  if (source === null || source !== (value.configuredPrompt === '' ? 'default' : 'custom')) return null
  if (view === 'default' && (value.configuredPrompt !== '' || source !== 'default')) return null
  if (!record(value.variants)) return null
  const variants: Record<'zh' | 'en', GitSuggestPromptInstructions> = { zh: { system: '', userReminder: '' }, en: { system: '', userReminder: '' } }
  for (const language of ['zh', 'en'] as const) {
    const variant = value.variants[language]
    if (!record(variant)) return null
    const instructions = { system: '', userReminder: '' }
    for (const field of ['system', 'userReminder'] as const) {
      const text = variant[field]
      // Includes the bounded custom rules plus the host-owned task/language wrapper.
      if (typeof text !== 'string' || text.length === 0 || promptUtf8Bytes(text) > SUGGEST_PROMPT_PREVIEW_MAX_BYTES) return null
      instructions[field] = text
    }
    variants[language] = instructions
  }
  // The validated fields are copied into the typed value here rather than asserted: the wire
  // payload is untrusted, so what leaves this parser is what the checks above proved.
  return {
    kind: 'suggest-prompt',
    view,
    source,
    languageSetting: value.languageSetting,
    configuredPrompt: value.configuredPrompt,
    variants,
  }
}

/** The suggest-prompt settings editor: the draft text, the last confirmed value, and the write in flight. */
export interface PromptEditorState {
  readonly draft: string
  readonly saved: string | null
  readonly conflict: boolean
  readonly saving: boolean
  readonly pending: { readonly before: string | null; readonly target: string } | null
  readonly result: 'idle' | 'saved' | 'failed'
}

/** Every input the settings editor reduces: an edit, a save in flight, its outcome, and the settings snapshot. */
export type PromptEditorAction =
  | { readonly type: 'mirror'; readonly value: string | null }
  | { readonly type: 'edit'; readonly text: string }
  | { readonly type: 'start' }
  | { readonly type: 'success' }
  | { readonly type: 'failure' }
  | { readonly type: 'reload'; readonly value: string | null }

/**
 * Start an editor on one stored value.
 * @param value - the value the settings currently hold, null when it could not be read.
 * @returns the editor state for that value, with nothing in flight.
 */
export function promptEditorInitial(value: string | null): PromptEditorState {
  return { draft: value ?? '', saved: value, conflict: false, saving: false, pending: null, result: 'idle' }
}

/**
 * Whether the draft differs from the value the editor last confirmed.
 * @param state - the editor state to inspect.
 * @returns whether saving would change the stored value.
 */
export function promptEditorDirty(state: PromptEditorState): boolean {
  return normalizePrompt(state.draft) !== state.saved
}

/**
 * A successful write holds its captured text until the settings mirror catches up.
 * @param state - the current editor state.
 * @param action - the edit, save, or settings-mirror input to apply.
 * @returns the next editor state.
 */
export function promptEditorReduce(state: PromptEditorState, action: PromptEditorAction): PromptEditorState {
  switch (action.type) {
    case 'edit': return { ...state, draft: action.text, result: 'idle' }
    case 'reload': return promptEditorInitial(action.value)
    case 'start': return { ...state, saving: true, result: 'idle', pending: { before: state.saved, target: normalizePrompt(state.draft) } }
    case 'success': {
      if (state.pending === null) return { ...state, saving: false, result: 'saved' }
      const target = state.pending.target
      if (state.conflict) return { ...state, saving: false, draft: target, pending: null, result: 'saved' }
      return { ...state, saving: false, saved: target, draft: target, result: 'saved' }
    }
    case 'failure': return { ...state, saving: false, pending: null, result: 'failed' }
    case 'mirror': {
      if (state.pending !== null) {
        if (action.value === state.pending.target) {
          return { ...state, saved: action.value, pending: state.saving ? state.pending : null }
        }
        if (action.value === state.pending.before) return state
        return { ...state, saved: action.value, conflict: true, pending: state.saving ? state.pending : null }
      }
      if (action.value === state.saved) return state
      if (promptEditorDirty(state) || state.saving) return { ...state, saved: action.value, conflict: true }
      return promptEditorInitial(action.value)
    }
  }
}
