// @vitest-environment jsdom
/**
 * The commit-message prompt's two client hooks: `usePromptPreview` (the
 * on-demand read of a rendered prompt, with its bounded re-reads while volatile
 * config propagates) and `useSuggestPromptConfig` (the detail-page editor: the
 * mirror, the draft, the save, and the propagation window).
 *
 * The host is driven through its real RPC envelope, so the reads travel the
 * production path (`gitPanelRemoteOf` → connection → two wrapped `ok` values).
 * Timers are faked: the re-read schedule (250 ms then 1 s) and the propagation
 * window (1.8 s) are the behaviour under test, not incidental waiting.
 */
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ClientCtx, ConfigFormFace, ConfigFormSnapshot, GitPanelRemote } from '../src/client/rpc.ts'
import { gitPanelRemoteOf } from '../src/client/rpc.ts'
import type {
  GitQueryRequest, GitSuggestPromptPreview, GitSuggestPromptView, SuggestLanguage,
} from '../src/client/types.ts'
import { SUGGEST_PROMPT_MAX_BYTES } from '../src/client/types.ts'
import type { PromptIdentity } from '../src/client/suggest-prompt-config.ts'
import { usePromptPreview, useSuggestPromptConfig } from '../src/client/use-suggest-prompt-config.ts'

/** The answer the host gives for one query, as the transport reports it. */
type Answer = (request: GitQueryRequest) => unknown

/** One query as the connection hands it over. */
interface Envelope {
  readonly args: { readonly request: GitQueryRequest }
}

/** A client context whose one connection answers through `host`. */
function ctxOf (host: (payload: Envelope, signal?: AbortSignal) => Promise<unknown>): ClientCtx {
  const call = (_channel: string, _endpoint: string, payload: unknown, signal?: AbortSignal): Promise<unknown> =>
    host(payload as Envelope, signal)
  return {
    get: (key: string) => (key === 'connection' ? { rpc: { call } } : undefined),
    effect () {}, on () {}, inject () {},
    slots: { inject () {}, register () {} },
    locale: { register () {}, bind: () => (key: string) => key },
  }
}

/** The two-envelope success the facade unwraps once. */
const answered = (value: unknown): unknown => ({ ok: true, value })

const previewValue = (
  view: GitSuggestPromptView,
  configuredPrompt = '',
  languageSetting: SuggestLanguage = 'auto',
): GitSuggestPromptPreview => ({
  kind: 'suggest-prompt',
  view,
  source: configuredPrompt === '' ? 'default' : 'custom',
  languageSetting,
  configuredPrompt,
  variants: {
    zh: { system: 'zh system', userReminder: 'zh reminder' },
    en: { system: 'en system', userReminder: 'en reminder' },
  },
})

const answeredPreview = (view: GitSuggestPromptView, configuredPrompt = '', language: SuggestLanguage = 'auto'): unknown =>
  answered({ ok: true, value: previewValue(view, configuredPrompt, language) })

/** A remote over one answering host, plus the requests it saw. */
function previewHost (answer: Answer) {
  const requests: GitQueryRequest[] = []
  const signals: Array<AbortSignal | undefined> = []
  const remote: GitPanelRemote = gitPanelRemoteOf(ctxOf(async (payload, signal) => {
    requests.push(payload.args.request)
    signals.push(signal)
    return answer(payload.args.request)
  }))
  return { remote, requests, signals }
}

const identityOf = (configuredPrompt: string, languageSetting: SuggestLanguage): PromptIdentity => ({ configuredPrompt, languageSetting })

/** A remote whose one read the test scripts; every other method is unused. */
function remoteWith (query: GitPanelRemote['query']): GitPanelRemote {
  const unused = async (): Promise<never> => { throw new Error('the preview only queries') }
  return { query, snapshot: unused, run: unused, suggest: unused, version: unused, openFile: unused, writeFile: unused }
}

interface PreviewProps {
  readonly remote: GitPanelRemote
  readonly view: GitSuggestPromptView
  readonly active: boolean
  readonly expected: PromptIdentity | null
}

const mountPreview = (initial: PreviewProps) =>
  renderHook((props: PreviewProps) => usePromptPreview(props.remote, props.view, props.active, props.expected), { initialProps: initial })

/** Let the queued read settle, then run the re-read schedule the hook queued. */
async function settle (milliseconds = 0): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve()
    if (milliseconds > 0) await vi.advanceTimersByTimeAsync(milliseconds)
    for (let i = 0; i < 6; i++) await Promise.resolve()
  })
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { cleanup(); vi.useRealTimers() })

it('an inactive preview reads nothing and publishes nothing', async () => {
  const host = previewHost(() => answeredPreview('effective', 'be nice'))
  const props: PreviewProps = { remote: host.remote, view: 'effective', active: false, expected: identityOf('be nice', 'auto') }
  const { result, rerender } = mountPreview(props)
  await settle()
  expect(host.requests, 'a closed panel asks the host nothing').toEqual([])
  expect(result.current).toMatchObject({ value: null, status: 'idle' })

  act(() => { rerender({ ...props, active: true }) })
  await settle()
  expect(host.requests).toEqual([{ sessionId: '', query: { kind: 'suggest-prompt', view: 'effective' } }])
  expect(result.current.status, 'the effective prompt matching the saved one is ready').toBe('ready')
  expect(result.current.value?.configuredPrompt).toBe('be nice')
})

it('a default preview is published without an identity to match', async () => {
  const host = previewHost(() => answeredPreview('default'))
  const { result } = mountPreview({ remote: host.remote, view: 'default', active: true, expected: null })
  await settle()
  expect(result.current.status).toBe('ready')
  expect(result.current.value?.variants.zh.system).toBe('zh system')
})

it('a prompt that is still the previous one is re-read before it is reported as syncing', async () => {
  const host = previewHost(() => answeredPreview('effective', 'the old text'))
  const { result } = mountPreview({
    remote: host.remote, view: 'effective', active: true, expected: identityOf('the new text', 'auto'),
  })
  await settle()
  expect(result.current.value, 'another configuration is never painted as this one').toBe(null)

  // Two bounded re-reads, then the state is reported: the first after 250 ms,
  // the second after a further second.
  await settle(250)
  expect(host.requests.length, 'the first re-read runs a quarter second later').toBe(2)
  expect(result.current.status).toBe('loading')
  await settle(1000)
  expect(host.requests.length, 'the second re-read runs a second later').toBe(3)
  await settle(1000)
  expect(host.requests.length, 'and the schedule stops there').toBe(3)
  expect(result.current.status, 'a prompt that never caught up is reported as out of sync').toBe('sync')
})

it('a re-read that catches up publishes the prompt', async () => {
  let configured = 'the old text'
  const host = previewHost(() => answeredPreview('effective', configured))
  const { result } = mountPreview({
    remote: host.remote, view: 'effective', active: true, expected: identityOf('the new text', 'auto'),
  })
  await settle()
  configured = 'the new text'
  await settle(250)
  expect(result.current.status).toBe('ready')
  expect(result.current.value?.configuredPrompt).toBe('the new text')
})

it('a rejected configuration is re-read before it is reported', async () => {
  const host = previewHost(() => answered({ ok: false, error: { code: 'suggest-prompt-invalid' } }))
  const { result } = mountPreview({
    remote: host.remote, view: 'effective', active: true, expected: identityOf('the text', 'auto'),
  })
  await settle(250 + 1000)
  expect(host.requests.length, 'the accepted identity is given the propagation window').toBe(3)
  expect(result.current.status, 'and then reported as a configuration the host refuses').toBe('config-invalid')
  expect(result.current.value).toBe(null)
})

it('a rejected configuration with no identity to wait for is reported at once', async () => {
  const host = previewHost(() => answered({ ok: false, error: { code: 'suggest-prompt-invalid' } }))
  const { result } = mountPreview({ remote: host.remote, view: 'effective', active: true, expected: null })
  await settle()
  expect(host.requests.length, 'nothing can catch up, so nothing is re-read').toBe(1)
  expect(result.current.status).toBe('config-invalid')
})

it('an answer that is not a rendered prompt is reported as malformed, not as this view', async () => {
  const cases: ReadonlyArray<readonly [string, unknown, string]> = [
    // A well-formed answer for another view is malformed data, not a host that
    // refused the configuration.
    ['a prompt for the other view', answeredPreview('default'), 'invalid'],
    ['a payload missing its fields', answered({ ok: true, value: { kind: 'suggest-prompt' } }), 'invalid'],
    // A business failure carries a code the host chose: the read failed.
    ['a business failure', answered({ ok: false, error: { code: 'git-error' } }), 'failed'],
    ['a transport failure', { ok: false, error: { code: 'transport' } }, 'failed'],
  ]
  for (const [label, reply, status] of cases) {
    const host = previewHost(() => reply)
    const { result, unmount } = mountPreview({ remote: host.remote, view: 'effective', active: true, expected: null })
    await settle()
    expect(result.current.status, label).toBe(status)
    expect(result.current.value, `${label}: no prompt is painted`).toBe(null)
    unmount()
  }
})

it('a read the transport itself refuses is reported as failed', async () => {
  // The RPC facade never rejects (it types its own failures), so a rejecting
  // query is the connection the hook must also survive.
  const remote = remoteWith(() => Promise.reject(new Error('the socket closed')))
  const { result } = mountPreview({ remote, view: 'effective', active: true, expected: null })
  await settle()
  expect(result.current.status).toBe('failed')
  expect(result.current.value).toBe(null)
})

it('a read that fails after the panel has moved on reports nothing', async () => {
  const gates: Array<(error: Error) => void> = []
  const remote = remoteWith(() => new Promise((_resolve, reject) => { gates.push(reject) }))
  const props: PreviewProps = { remote, view: 'effective', active: true, expected: null }
  const { result, rerender } = mountPreview(props)

  act(() => { rerender({ ...props, active: false }) })
  gates[0]?.(new Error('the socket closed'))
  await settle()
  expect(result.current.status, 'a failure for a read the panel abandoned is not reported').not.toBe('failed')
  expect(result.current.value).toBe(null)
})

it('a read that never answers is reported as failed', async () => {
  const host = previewHost(() => { throw new Error('the connection dropped') })
  const { result } = mountPreview({ remote: host.remote, view: 'effective', active: true, expected: null })
  await settle()
  expect(result.current.status).toBe('failed')
})

it('an answer for a view the panel has left is dropped', async () => {
  const requests: GitQueryRequest[] = []
  const signals: Array<AbortSignal | undefined> = []
  const gates: Array<(value: unknown) => void> = []
  const remote = gitPanelRemoteOf(ctxOf(async (payload, signal) => {
    requests.push(payload.args.request)
    signals.push(signal)
    return new Promise((resolve) => { gates.push(resolve) })
  }))
  const props: PreviewProps = { remote, view: 'effective', active: true, expected: null }
  const { result, rerender } = mountPreview(props)
  expect(gates, 'the open view started its read').toHaveLength(1)

  act(() => { rerender({ ...props, view: 'default' }) })
  expect(gates, 'the new view started its own read').toHaveLength(2)
  gates[0]?.(answeredPreview('effective'))
  await settle()
  expect(result.current.status, 'the answer belongs to the view the panel left').not.toBe('ready')

  gates[1]?.(answeredPreview('default'))
  await settle()
  expect(result.current.status).toBe('ready')
  expect(signals[0]?.aborted, 'leaving the view aborts the read it started').toBe(true)
  expect(requests.map(request => request.query)).toEqual([
    { kind: 'suggest-prompt', view: 'effective' },
    { kind: 'suggest-prompt', view: 'default' },
  ])
})

it('the retry re-reads the same prompt', async () => {
  const host = previewHost(() => answeredPreview('default'))
  const { result } = mountPreview({ remote: host.remote, view: 'default', active: true, expected: null })
  await settle()
  expect(host.requests.length).toBe(1)
  act(() => { result.current.retry() })
  await settle()
  expect(host.requests.length, 'a retry asks the host again').toBe(2)
})

interface FormControl {
  snapshot: ConfigFormSnapshot
  schema: unknown
  visible: boolean
  disabled: boolean
  form: ConfigFormFace | undefined
  readonly sets: Array<{ readonly field: string; readonly value: unknown }>
  setResult: boolean
  setThrows: boolean
  hold: Promise<void> | null
}

/** The settings form as the panel sees it, plus the writes it received. */
function mountForm (start: Partial<Pick<FormControl, 'snapshot' | 'schema' | 'visible' | 'disabled'>> = {}, answer: Answer = () => answeredPreview('effective')) {
  const control: FormControl = {
    snapshot: start.snapshot ?? { status: 'ready', value: { suggestPrompt: 'be nice' }, revision: 1, writable: true },
    schema: start.schema ?? { dict: { suggestPrompt: { type: 'string' } } },
    visible: start.visible ?? true,
    disabled: start.disabled ?? false,
    form: undefined,
    sets: [],
    setResult: true,
    setThrows: false,
    hold: null,
  }
  const form: ConfigFormFace = {
    getSnapshot: () => control.snapshot,
    subscribe: () => () => {},
    set: async (field, value) => {
      control.sets.push({ field, value })
      if (control.hold !== null) await control.hold
      if (control.setThrows) throw new Error('the settings write failed')
      return control.setResult
    },
  }
  control.form = form
  // One context per mount: the remote is derived from it, and a fresh one each
  // render would restart every read the panel has open.
  const ctx = ctxOf(async payload => answer(payload.args.request))
  const mounted = renderHook(() => useSuggestPromptConfig({
    ctx,
    form: control.form,
    snapshot: control.snapshot,
    schema: control.schema,
    visible: control.visible,
    disabled: control.disabled,
  }))
  return { control, form, ...mounted }
}

it('the editor starts from the configured prompt and reports it clean', async () => {
  const { result } = mountForm()
  expect(result.current.editor.draft).toBe('be nice')
  expect(result.current.editor.saved).toBe('be nice')
  expect(result.current.dirty).toBe(false)
  expect(result.current.canSave).toBe(false)
  expect(result.current.supported).toBe(true)
  expect(result.current.writable).toBe(true)
  expect(result.current.overLimit).toBe(false)
  expect(result.current.bytes, 'the byte count is measured on the normalized draft').toBe(7)
})

it('a changed draft saves the text the user wrote and reports the saved editor', async () => {
  const { control, result } = mountForm()
  act(() => { result.current.edit('be kinder') })
  expect(result.current.dirty).toBe(true)
  expect(result.current.canSave).toBe(true)
  expect(result.current.bytes, 'the byte count is measured on the saved text').toBe(9)

  let ok = false
  await act(async () => { ok = await result.current.save() })
  expect(ok).toBe(true)
  expect(control.sets, 'the form is asked for the field the schema declares').toEqual([{ field: 'suggestPrompt', value: 'be kinder' }])
  expect(result.current.editor.result).toBe('saved')
  expect(result.current.editor.saved).toBe('be kinder')
  expect(result.current.editor.draft, 'the accepted text is what stays on screen').toBe('be kinder')
})

it('a whitespace-only draft saves as the empty prompt, which is the host default', async () => {
  const { control, result } = mountForm()
  act(() => { result.current.edit('   ') })
  expect(result.current.editor.draft).toBe('   ')
  expect(result.current.dirty, 'clearing the field is a change to the empty prompt').toBe(true)
  expect(result.current.bytes, 'the empty prompt is zero bytes').toBe(0)

  await act(async () => { await result.current.save() })
  expect(control.sets, 'the saved value is the empty prompt, not the spacing').toEqual([{ field: 'suggestPrompt', value: '' }])
})

it('a draft past the byte ceiling cannot be saved', async () => {
  const { result } = mountForm()
  act(() => { result.current.edit('x'.repeat(SUGGEST_PROMPT_MAX_BYTES + 1)) })
  expect(result.current.overLimit).toBe(true)
  expect(result.current.canSave).toBe(false)
  expect(result.current.bytes).toBe(SUGGEST_PROMPT_MAX_BYTES + 1)
})

it('the save is refused while the form cannot accept it', async () => {
  const cases: ReadonlyArray<readonly [string, Partial<Pick<FormControl, 'snapshot' | 'schema' | 'disabled' | 'form'>>]> = [
    ['a form that is not ready', { snapshot: { status: 'loading', value: { suggestPrompt: 'be nice' }, revision: 1, writable: true } }],
    ['a read-only form', { snapshot: { status: 'ready', value: { suggestPrompt: 'be nice' }, revision: 1, writable: false } }],
    ['a schema without the prompt field', { schema: { dict: { other: {} } } }],
    ['a host that disabled the form', { disabled: true }],
  ]
  for (const [label, overrides] of cases) {
    const { control, result } = mountForm(overrides)
    act(() => { result.current.edit('be kinder') })
    expect(result.current.canSave, label).toBe(false)
    let ok = true
    await act(async () => { ok = await result.current.save() })
    expect(ok, `${label}: the write is refused`).toBe(false)
    expect(control.sets, `${label}: the form is never asked`).toEqual([])
  }
})

it('a save the form refuses, and one that throws, report a failed editor', async () => {
  const refused = mountForm()
  act(() => { refused.result.current.edit('be kinder') })
  refused.control.setResult = false
  await act(async () => { expect(await refused.result.current.save()).toBe(false) })
  expect(refused.result.current.editor.result).toBe('failed')
  expect(refused.result.current.editor.saving).toBe(false)

  const thrown = mountForm()
  act(() => { thrown.result.current.edit('be kinder') })
  thrown.control.setThrows = true
  await act(async () => { expect(await thrown.result.current.save()).toBe(false) })
  expect(thrown.result.current.editor.result).toBe('failed')
  expect(thrown.control.sets, 'the write was attempted').toHaveLength(1)
})

it('a second press while a save is in flight writes nothing more', async () => {
  const { control, result } = mountForm()
  act(() => { result.current.edit('be kinder') })
  let release!: () => void
  control.hold = new Promise<void>((resolve) => { release = resolve })
  let first: Promise<boolean> | undefined
  act(() => { first = result.current.save() })
  let second = true
  await act(async () => { second = await result.current.save() })
  expect(second, 'the second press is dropped').toBe(false)
  release()
  await act(async () => { expect(await first).toBe(true) })
  expect(control.sets).toHaveLength(1)
})

it('the accepted text is held until the settings mirror catches up, and the wait is made visible', async () => {
  const { control, result, rerender } = mountForm()
  act(() => { result.current.edit('be kinder') })
  await act(async () => { await result.current.save() })
  expect(result.current.editor.pending, 'the accepted text waits for the mirror').toEqual({ before: 'be nice', target: 'be kinder' })
  expect(result.current.syncPending).toBe(false)

  await settle(1800)
  expect(result.current.syncPending, 'a mirror that never catches up is reported').toBe(true)
  expect(result.current.editor.draft, 'and the accepted text is still there').toBe('be kinder')

  // The settings service publishes the same value: the wait ends.
  control.snapshot = { ...control.snapshot, value: { suggestPrompt: 'be kinder' }, revision: 2 }
  act(() => { rerender() })
  await settle()
  expect(result.current.editor.pending).toBe(null)
  expect(result.current.syncPending).toBe(false)
  expect(result.current.dirty).toBe(false)
})

it('a press from a view that predates a mirror change copies the mirror instead of writing', async () => {
  const { control, result, rerender } = mountForm()
  act(() => { result.current.edit('be kinder') })
  const press = result.current.save

  // The settings mirror moves to a third value while that press is still the
  // one a rendered view holds: it would write text the host no longer holds.
  control.snapshot = { ...control.snapshot, value: { suggestPrompt: 'something else' }, revision: 2 }
  act(() => { rerender() })
  await settle()
  expect(result.current.editor.conflict, 'the disagreement is reported').toBe(true)

  let ok = true
  await act(async () => { ok = await press() })
  expect(ok, 'the press writes nothing while the mirror disagrees').toBe(false)
  expect(control.sets).toEqual([])
})

it('reloading abandons the accepted text for the mirror', async () => {
  const { result } = mountForm()
  act(() => { result.current.edit('be kinder') })
  await act(async () => { await result.current.save() })
  expect(result.current.editor.draft).toBe('be kinder')

  act(() => { result.current.reload() })
  expect(result.current.editor.draft, 'the reload is the way back to what the host holds').toBe('be nice')
  expect(result.current.editor.pending).toBe(null)
})

it('the effective and default previews are read on demand and closed again', async () => {
  const host = { requests: [] as GitQueryRequest[] }
  const { result } = mountForm({}, (request) => {
    host.requests.push(request)
    const view = request.query.kind === 'suggest-prompt' ? request.query.view ?? 'effective' : 'effective'
    return answeredPreview(view, view === 'effective' ? 'be nice' : '', 'auto')
  })
  await settle()
  expect(host.requests, 'nothing is read until a preview is opened').toEqual([])

  act(() => { result.current.openEffective() })
  await settle()
  expect(host.requests.at(-1)?.query, 'the effective preview is asked for by view').toEqual({ kind: 'suggest-prompt', view: 'effective' })
  expect(result.current.effective.status).toBe('ready')
  expect(result.current.previewView).toBe('effective')

  act(() => { result.current.openDefault() })
  await settle()
  expect(host.requests.at(-1)?.query).toEqual({ kind: 'suggest-prompt', view: 'default' })
  expect(result.current.defaults.status).toBe('ready')

  // The retry action goes back to the effective view and reads it again.
  const before = host.requests.length
  act(() => { result.current.effective.retry() })
  await settle()
  expect(host.requests.length).toBe(before + 1)
  expect(result.current.previewView).toBe('effective')

  act(() => { result.current.closePreview() })
  expect(result.current.previewView).toBe(null)
})

it('a preview is not read for a panel that is not visible', async () => {
  const requests: GitQueryRequest[] = []
  const { result } = mountForm({ visible: false }, (request) => { requests.push(request); return answeredPreview('effective') })
  act(() => { result.current.openEffective() })
  await settle()
  expect(requests).toEqual([])
  expect(result.current.effective.value).toBe(null)
})

it('a replaced form reloads the editor and drops the previews', async () => {
  const { control, result, rerender } = mountForm()
  act(() => { result.current.openEffective() })
  await settle()
  expect(result.current.previewView).toBe('effective')

  const replacement: ConfigFormFace = { getSnapshot: () => control.snapshot, subscribe: () => () => {}, set: async () => true }
  control.form = replacement
  act(() => { rerender() })
  await settle()
  expect(result.current.previewView, 'the previews belong to the form that was replaced').toBe(null)
  expect(result.current.syncPending).toBe(false)
  expect(result.current.editor.draft, 'the new form starts from the mirror').toBe('be nice')
})

it('a save whose form was replaced meanwhile applies no answer', async () => {
  const replacement = (control: FormControl): ConfigFormFace =>
    ({ getSnapshot: () => control.snapshot, subscribe: () => () => {}, set: async () => true })

  const landed = mountForm()
  act(() => { landed.result.current.edit('be kinder') })
  let release!: () => void
  landed.control.hold = new Promise<void>((resolve) => { release = resolve })
  let saved: Promise<boolean> | undefined
  act(() => { saved = landed.result.current.save() })
  landed.control.form = replacement(landed.control)
  act(() => { landed.rerender() })
  release()
  await act(async () => { expect(await saved).toBe(false) })
  expect(landed.result.current.editor.result, 'the answer belongs to the form that is gone').not.toBe('saved')

  // The same race with a write that throws: the failure belongs to the form
  // that is gone too.
  const thrown = mountForm()
  act(() => { thrown.result.current.edit('be kinder') })
  thrown.control.setThrows = true
  thrown.control.hold = new Promise<void>((resolve) => { release = resolve })
  let failed: Promise<boolean> | undefined
  act(() => { failed = thrown.result.current.save() })
  thrown.control.form = replacement(thrown.control)
  act(() => { thrown.rerender() })
  release()
  await act(async () => { expect(await failed).toBe(false) })
  expect(thrown.result.current.editor.result).not.toBe('failed')

  // And a press held by a view that predates the replacement writes nothing at
  // all: the form it would write through is gone.
  const stale = mountForm()
  act(() => { stale.result.current.edit('be kinder') })
  const press = stale.result.current.save
  stale.control.form = replacement(stale.control)
  act(() => { stale.rerender() })
  let wrote = true
  await act(async () => { wrote = await press() })
  expect(wrote).toBe(false)
  expect(stale.control.sets, 'the replaced form is not asked through the old one').toEqual([])
})

it('a configured prompt the host cannot read leaves the editor without an identity', async () => {
  const { result } = mountForm({ snapshot: { status: 'ready', value: { suggestPrompt: 42 }, revision: 1, writable: true } })
  expect(result.current.editor.saved, 'a malformed configured value is unknown, not empty').toBe(null)
  expect(result.current.editor.draft, 'and the editor offers an empty field').toBe('')

  act(() => { result.current.openEffective() })
  await settle(250 + 1000)
  expect(result.current.effective.value, 'nothing can be claimed to be the configured prompt').toBe(null)
  expect(result.current.effective.status, 'so the effective view is reported as out of sync').toBe('sync')
})

it('a mirror published from outside the editor becomes the clean draft', async () => {
  const { control, result, rerender } = mountForm()
  control.snapshot = { ...control.snapshot, value: { suggestPrompt: 'a newer text' }, revision: 2 }
  act(() => { rerender() })
  await settle()
  expect(result.current.editor.draft, 'an untouched editor follows the mirror').toBe('a newer text')
  expect(result.current.editor.saved).toBe('a newer text')
  expect(result.current.dirty).toBe(false)
})
