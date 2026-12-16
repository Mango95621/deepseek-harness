import { useCallback, useEffect, useReducer, useRef, useState } from 'react'
import { resyncAfterWrite } from './config-write.ts'
import { gitPanelRemoteOf, SESSION_PLACEHOLDER } from './rpc.ts'
import type { ClientCtx, ConfigFormFace, ConfigFormSnapshot, GitPanelRemote } from './rpc.ts'
import type { GitSuggestPromptPreview, GitSuggestPromptView } from './types.ts'
import { SUGGEST_PROMPT_MAX_BYTES } from './types.ts'
import {
  normalizePrompt, parsePromptPreview, promptPreviewErrorStatus, promptEditorDirty, promptEditorInitial, promptEditorReduce,
  promptUtf8Bytes, samePromptIdentity, savedPrompt, savedPromptLanguage, supportsSuggestPrompt,
} from './suggest-prompt-config.ts'
import type { PromptEditorState, PromptIdentity } from './suggest-prompt-config.ts'

/**
 * State of one prompt-preview read: `idle` before the preview is active,
 * `loading` while a request is in flight, `ready` when a preview matching the
 * expected identity has arrived, and otherwise why the read produced no
 * preview the caller may show.
 */
export type PromptReadStatus = 'idle' | 'loading' | 'ready' | 'failed' | 'invalid' | 'config-invalid' | 'sync'

/** What one prompt-preview read reports: the matching preview, its read status, and a retry. */
interface PromptPreviewState {
  readonly value: GitSuggestPromptPreview | null
  readonly status: PromptReadStatus
  readonly retry: () => void
}

/**
 * On-demand query, with at most two re-reads while volatile config propagates.
 *
 * A preview that no longer matches the accepted identity is withheld rather
 * than shown: the value is reported as null until a read for the current
 * identity arrives, so a caller never renders prompts from config the host has
 * already replaced.
 * @param remote - the panel remote the query is sent through.
 * @param view - which prompt variant to read.
 * @param active - whether this preview is wanted; an inactive preview sends nothing.
 * @param expected - the accepted prompt identity a read must match, or null for the defaults view, which matches anything.
 * @returns a `PromptPreviewState`: the matching preview (null while none matches), its read status, and a retry that starts a further read.
 */
export function usePromptPreview(
  remote: GitPanelRemote, view: GitSuggestPromptView, active: boolean, expected: PromptIdentity | null,
): PromptPreviewState {
  const [value, setValue] = useState<GitSuggestPromptPreview | null>(null)
  const [status, setStatus] = useState<PromptReadStatus>('idle')
  const [retry, setRetry] = useState(0)
  const generation = useRef(0)
  const latest = useRef({ remote, view, active, expected, retry })
  latest.current = { remote, view, active, expected, retry }
  const prompt = expected?.configuredPrompt
  const language = expected?.languageSetting

  useEffect(() => {
    const seq = ++generation.current
    if (!active) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const current = (): boolean => {
      const now = latest.current
      return seq === generation.current && !controller.signal.aborted && now.active && now.remote === remote
        && now.view === view && now.retry === retry && now.expected?.configuredPrompt === prompt
        && now.expected?.languageSetting === language
    }
    const retryPropagation = (attempt: number, finalStatus: PromptReadStatus): void => {
      // The final read is beyond the settings service's 1s follow-up pull.
      if (attempt < 2) timer = setTimeout(() => { void run(attempt + 1) }, attempt === 0 ? 250 : 1000)
      else setStatus(finalStatus)
    }
    const run = async (attempt: number): Promise<void> => {
      /* v8 ignore next -- unreachable: every value `current()` reads is a dependency of the effect that scheduled this run. */
      if (!current()) return
      setStatus('loading')
      try {
        const response = await remote.query({ sessionId: SESSION_PLACEHOLDER, query: { kind: 'suggest-prompt', view } }, controller.signal)
        if (!current()) return
        const preview = parsePromptPreview(response, view)
        if (preview === null) {
          const errorStatus = promptPreviewErrorStatus(response, view)
          // A valid accepted identity may precede the host leaving its old invalid config.
          if (errorStatus === 'config-invalid' && prompt !== undefined && language !== undefined) retryPropagation(attempt, errorStatus)
          else setStatus(errorStatus)
          return
        }
        const expectedIdentity = prompt === undefined || language === undefined
          ? null
          : { configuredPrompt: prompt, languageSetting: language }
        if (view === 'effective' && (expectedIdentity === null || !samePromptIdentity(preview, expectedIdentity))) {
          retryPropagation(attempt, 'sync')
          return
        }
        setValue(preview)
        setStatus('ready')
      } catch {
        if (current()) setStatus('failed')
      }
    }
    void run(0)
    return () => {
      controller.abort()
      if (timer !== undefined) clearTimeout(timer)
    }
    // The two scalar identity fields define the query; a new object is not a new config.
  }, [remote, view, active, prompt, language, retry])

  const matching = value !== null && (view === 'default' || (expected !== null && samePromptIdentity(value, expected)))
  return { value: matching && status !== 'config-invalid' ? value : null, status, retry: (): void => { setRetry(n => n + 1) } }
}

/** Everything the suggest-prompt settings surface reads from its host. */
export interface SuggestPromptConfigInput {
  readonly ctx: ClientCtx
  readonly form: ConfigFormFace | undefined
  readonly snapshot: ConfigFormSnapshot | undefined
  readonly schema: unknown
  readonly visible: boolean
  readonly disabled: boolean
}

/**
 * Configure the AI commit-message rules: the prompt editor, its save, and the saved and default prompt previews.
 *
 * The editor mirrors the saved value until the user edits it, and a save is
 * accepted only while the form it started on is still the bound one and the
 * mirror has not moved underneath it.
 * @param input - the host's config form face and snapshot, the panel schema, and the visibility and disabled flags.
 * @returns the editor state, the save action, both prompt previews, and the preview slot the panel has open.
 */
export function useSuggestPromptConfig(input: SuggestPromptConfigInput): {
  readonly editor: PromptEditorState
  readonly bytes: number
  readonly overLimit: boolean
  readonly dirty: boolean
  readonly canSave: boolean
  readonly supported: boolean
  readonly writable: boolean
  readonly syncPending: boolean
  readonly previewView: GitSuggestPromptView | null
  readonly effective: PromptPreviewState
  readonly defaults: PromptPreviewState
  readonly edit: (text: string) => void
  readonly reload: () => void
  readonly openEffective: () => void
  readonly openDefault: () => void
  readonly closePreview: () => void
  readonly save: () => Promise<boolean>
} {
  const { ctx, form, snapshot, schema, visible, disabled } = input
  const mirrorPrompt = savedPrompt(snapshot?.value?.suggestPrompt)
  const language = savedPromptLanguage(snapshot?.value?.suggestLanguage)
  const [storedEditor, dispatch] = useReducer(promptEditorReduce, mirrorPrompt, promptEditorInitial)
  const owner = useRef(form)
  const bound = owner.current === form
  const editor = bound ? storedEditor : promptEditorInitial(mirrorPrompt)
  const [previewView, setPreviewView] = useState<GitSuggestPromptView | null>(null)
  const [refresh, setRefresh] = useState(0)
  const [syncPending, setSyncPending] = useState(false)
  const lifetime = useRef({ generation: 0 }).current
  const saving = useRef(false)
  const latest = useRef({ form, snapshot, schema, disabled, mirrorPrompt })
  latest.current = { form, snapshot, schema, disabled, mirrorPrompt }
  const supported = supportsSuggestPrompt(schema)
  const writable = supported && snapshot?.status === 'ready' && snapshot.writable === true && form !== undefined
  const bytes = promptUtf8Bytes(normalizePrompt(editor.draft))
  const dirty = promptEditorDirty(editor)
  const overLimit = bytes > SUGGEST_PROMPT_MAX_BYTES
  const canSave = bound && writable && !disabled && !editor.saving && editor.pending === null && !editor.conflict && dirty && !overLimit
  const remote = gitPanelRemoteOf(ctx)
  const identity: PromptIdentity | null = editor.saved === null ? null : { configuredPrompt: editor.saved, languageSetting: language }
  const effective = usePromptPreview(remote, 'effective', bound && visible && previewView === 'effective', identity)
  const defaults = usePromptPreview(remote, 'default', bound && visible && previewView === 'default', null)

  useEffect(() => {
    dispatch({ type: 'mirror', value: mirrorPrompt })
  }, [mirrorPrompt, editor.saving])

  useEffect(() => {
    ++lifetime.generation
    owner.current = form
    saving.current = false
    dispatch({ type: 'reload', value: latest.current.mirrorPrompt })
    setPreviewView(null)
    setSyncPending(false)
    return () => { ++lifetime.generation }
  }, [form, lifetime])

  // The accepted draft never falls back to a stale mirror. A bounded read makes
  // propagation trouble visible; only explicit reload abandons the accepted text.
  useEffect(() => {
    if (editor.pending === null || editor.saving) {
      setSyncPending(false)
      return
    }
    if (mirrorPrompt === editor.pending.target) return
    const timer = setTimeout(() => { setSyncPending(true) }, 1800)
    return () => { clearTimeout(timer) }
  }, [editor.pending, editor.saving, mirrorPrompt, refresh])

  const save = useCallback(async (): Promise<boolean> => {
    if (form === undefined || !canSave || saving.current) return false
    const now = latest.current
    if (now.form !== form || !supportsSuggestPrompt(now.schema) || now.snapshot?.status !== 'ready' || now.snapshot.writable !== true || now.disabled) return false
    if (now.mirrorPrompt !== editor.saved) {
      dispatch({ type: 'mirror', value: now.mirrorPrompt })
      return false
    }
    saving.current = true
    const seq = lifetime.generation
    dispatch({ type: 'start' })
    try {
      const ok = await form.set('suggestPrompt', normalizePrompt(editor.draft))
      if (seq !== lifetime.generation || latest.current.form !== form) return false
      dispatch({ type: ok ? 'success' : 'failure' })
      if (ok) {
        resyncAfterWrite()
        // Also refresh when a successful save keeps the same identity (e.g. clearing whitespace).
        effective.retry()
        setRefresh(n => n + 1)
      }
      return ok
    } catch {
      if (seq === lifetime.generation && latest.current.form === form) dispatch({ type: 'failure' })
      return false
    } finally {
      if (seq === lifetime.generation) saving.current = false
    }
  }, [canSave, form, editor.draft, editor.saved, effective, lifetime])

  const retryEffective = (): void => {
    setPreviewView('effective')
    effective.retry()
  }

  return {
    editor, bytes, overLimit, dirty, canSave, supported, writable, syncPending: bound && syncPending,
    previewView: bound ? previewView : null,
    effective: { ...effective, retry: retryEffective }, defaults,
    edit: (text: string): void => { dispatch({ type: 'edit', text }) },
    reload: (): void => {
      dispatch({ type: 'reload', value: latest.current.mirrorPrompt })
      effective.retry()
    },
    openEffective: (): void => { setPreviewView('effective') },
    openDefault: (): void => { setPreviewView('default') },
    closePreview: (): void => { setPreviewView(null) },
    save,
  }
}
