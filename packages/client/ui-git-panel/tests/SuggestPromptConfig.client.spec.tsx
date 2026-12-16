// @vitest-environment jsdom
/**
 * The custom-commit-writing-rules field: the explicit-save draft and its byte
 * ceiling, the two read-only prompt readers (defaults and saved prompt) with
 * their on-demand read states, and the banners for an unsupported or read-only
 * host, a failed save, an external change, and a settings mirror that has not
 * caught up. Every host reply is the RPC transport envelope the client unwraps.
 */
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import type { RenderResult } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { en } from '../src/client/locales.ts'
import type { GitKey } from '../src/client/locales.ts'
import { SuggestPromptConfig } from '../src/client/SuggestPromptConfig.tsx'
import type { ClientCtx, ConfigFormFace, ConfigFormSnapshot } from '../src/client/rpc.ts'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  Reflect.deleteProperty(navigator, 'clipboard')
})

// The component's own timers (the bounded prompt re-reads, the mirror grace
// period) are the only ones faked; React's scheduling stays real.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => {} } })
})

function t(key: GitKey, params?: Record<string, string | number>): string {
  let s: string = en[key] ?? key
  for (const [name, value] of Object.entries(params ?? {})) s = s.split(`{${name}}`).join(String(value))
  return s
}

const VARIANTS = {
  zh: { system: 'ZH system', userReminder: 'ZH reminder' },
  en: { system: 'EN system', userReminder: 'EN reminder' },
}

type View = 'default' | 'effective'

/** The business preview the host answers with, shaped by the requested view. */
function preview(view: View, over: Record<string, unknown> = {}): Record<string, unknown> {
  const configuredPrompt = typeof over.configuredPrompt === 'string' ? over.configuredPrompt : ''
  return {
    kind: 'suggest-prompt', view, configuredPrompt,
    source: configuredPrompt === '' ? 'default' : 'custom',
    languageSetting: 'auto', variants: VARIANTS, ...over,
  }
}

/** Await the pending promise chain and the React updates it schedules. */
async function flush(steps = 6): Promise<void> {
  for (let i = 0; i < steps; i += 1) await act(async () => { await Promise.resolve() })
}

/** Advance a component timer and let the continuation it starts settle. */
async function tick(ms: number): Promise<void> {
  await act(async () => { vi.advanceTimersByTime(ms) })
  await flush()
}

function defer<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

function readySnapshot(value: Record<string, unknown>, writable = true): ConfigFormSnapshot {
  return { status: 'ready', writable, revision: 1, value }
}

interface Panel {
  snapshot: ConfigFormSnapshot
  schema: unknown
  visible: boolean
  disabled: boolean
}

/** One prompt-read query as the RPC wrapper sends it: `{ args: { request } }`. */
interface Query {
  readonly query: { readonly kind: string; readonly view: View }
}

type Reply = (request: Query) => Promise<unknown>

function harness() {
  const calls: Query['query'][] = []
  // The transport envelope: `{ ok, value }` around the host's business result.
  let reply: Reply = async request => ({ ok: true, value: { ok: true, value: preview(request.query.view) } })
  let setImpl: (field: string, value: unknown) => Promise<boolean> = async () => true
  const view: Panel = {
    snapshot: readySnapshot({ suggestPrompt: '', suggestLanguage: 'auto' }),
    schema: { dict: { suggestPrompt: {} } },
    visible: true,
    disabled: false,
  }
  const form: ConfigFormFace = {
    getSnapshot: () => view.snapshot,
    subscribe: () => () => {},
    set: (field, value) => setImpl(field, value),
  }
  const ctx: ClientCtx = {
    get: key => (key === 'connection' ? {
      rpc: {
        call: (_channel: string, _endpoint: string, body: { readonly args: { readonly request: Query } }) => {
          calls.push(body.args.request.query)
          return reply(body.args.request)
        },
      },
    } : undefined),
    effect: () => {},
    on: () => () => {},
    inject: () => {},
    slots: { inject: () => undefined, register: () => undefined },
    locale: { register: () => () => {}, bind: () => () => '' },
  }
  const element = () => (
    <SuggestPromptConfig
      ctx={ctx} form={form} snapshot={view.snapshot} schema={view.schema}
      visible={view.visible} disabled={view.disabled} t={t}
    />
  )
  return {
    calls, view,
    setReply: (next: typeof reply) => { reply = next },
    setSet: (next: typeof setImpl) => { setImpl = next },
    draw: (over: Partial<Panel> = {}): RenderResult => { Object.assign(view, over); return render(element()) },
    redraw: (result: RenderResult, over: Partial<Panel> = {}): void => { Object.assign(view, over); result.rerender(element()) },
  }
}

const field = (root: ParentNode = document): HTMLTextAreaElement => root.querySelector('.gp-cfg__prompt-input') as HTMLTextAreaElement
const byClass = <T extends Element>(cls: string, root: ParentNode = document): T => root.querySelector(cls) as T
const dialog = (): Element | null => document.querySelector('[role="dialog"]')
const texts = (cls: string, root: ParentNode = document): string[] => [...root.querySelectorAll(cls)].map(el => el.textContent ?? '')
const originals = (): string[] => texts('.gp-cfg__prompt-original')

/** Open one reader with the reply the test set up, and wait for the answer. */
async function openReader(control: HTMLElement): Promise<void> {
  fireEvent.click(control)
  await flush()
}

it('renders the draft field wired to its hint and byte counter', () => {
  const h = harness()
  const { container } = h.draw()

  const input = field(container)
  expect(input.value).toBe('')
  expect(input.getAttribute('rows')).toBe('6')
  expect(input.placeholder).toBe(t('cfg.suggestPromptPlaceholder'))
  expect(input.disabled).toBe(false)
  expect(input.hasAttribute('aria-invalid')).toBe(false)
  const hintId = byClass('.gp-cfg__hint', container).id
  const bytesId = byClass('.gp-cfg__prompt-bytes', container).id
  expect(input.getAttribute('aria-describedby')).toBe(`${hintId} ${bytesId}`)
  expect(document.getElementById(hintId)?.textContent).toBe(t('cfg.suggestPromptHint'))
  expect(document.getElementById(bytesId)?.textContent).toBe('0 B / 16 KiB (UTF-8)')
  expect(byClass<HTMLLabelElement>('label', container).htmlFor).toBe(input.id)
  expect(byClass<HTMLLabelElement>('label', container).textContent).toBe('Custom commit writing rules')
  // An empty draft matches the saved default: neither action applies.
  expect(byClass<HTMLButtonElement>('.gp-cfg__prompt-save', container).disabled).toBe(true)
  expect(byClass<HTMLButtonElement>('.gp-cfg__prompt-clear', container).disabled).toBe(true)
})

it('counts the draft in UTF-8 bytes and offers save once it differs from the saved rules', () => {
  const h = harness()
  const { container } = h.draw()
  const input = field(container)
  const save = byClass<HTMLButtonElement>('.gp-cfg__prompt-save', container)
  const clear = byClass<HTMLButtonElement>('.gp-cfg__prompt-clear', container)

  fireEvent.change(input, { target: { value: '中文 rules' } })
  expect(input.value).toBe('中文 rules')
  expect(texts('.gp-cfg__prompt-bytes', container)).toEqual(['12 B / 16 KiB (UTF-8)'])
  expect(save.disabled).toBe(false)
  expect(clear.disabled).toBe(false)

  fireEvent.click(clear)
  expect(input.value).toBe('')
  expect(texts('.gp-cfg__prompt-bytes', container)).toEqual(['0 B / 16 KiB (UTF-8)'])
  expect(save.disabled).toBe(true)
  expect(clear.disabled).toBe(true)
})

it('refuses an over-limit draft and marks the field invalid', () => {
  const h = harness()
  const { container } = h.draw()
  const input = field(container)

  fireEvent.change(input, { target: { value: 'x'.repeat(16 * 1024 + 1) } })
  expect(input.getAttribute('aria-invalid')).toBe('true')
  expect(texts('.gp-cfg__prompt-bytes', container)).toEqual(['16385 B / 16 KiB (UTF-8)'])
  expect(byClass('[role="alert"]', container).textContent).toBe(t('cfg.suggestPromptTooLong', { max: 16 }))
  expect(byClass<HTMLButtonElement>('.gp-cfg__prompt-save', container).disabled).toBe(true)

  fireEvent.change(input, { target: { value: 'x'.repeat(16 * 1024) } })
  expect(input.hasAttribute('aria-invalid')).toBe(false)
  expect(container.querySelector('[role="alert"]')).toBeNull()
  expect(byClass<HTMLButtonElement>('.gp-cfg__prompt-save', container).disabled).toBe(false)
})

it('reports an unsupported host schema instead of a read-only snapshot', async () => {
  const h = harness()
  const { container } = h.draw({ schema: { dict: { unrelated: {} } } })

  expect(field(container).disabled).toBe(true)
  const hints = texts('.gp-cfg__hint', container)
  expect(hints).toContain(t('cfg.suggestPromptUnsupported'))
  expect(hints).not.toContain(t('cfg.suggestPromptReadOnly'))
  // The defaults stay readable on a host that cannot write the field.
  await openReader(byClass('.gp-cfg__prompt-default', container))
  expect(dialog()).not.toBeNull()
})

it('reports a read-only snapshot and a panel-level disable as unavailable writes', () => {
  const h = harness()
  const first = h.draw({ snapshot: readySnapshot({ suggestPrompt: '' }, false) })
  expect(field(first.container).disabled).toBe(true)
  expect(texts('.gp-cfg__hint', first.container)).toContain(t('cfg.suggestPromptReadOnly'))
  expect(byClass<HTMLButtonElement>('.gp-cfg__prompt-save', first.container).disabled).toBe(true)

  const second = h.draw({ snapshot: readySnapshot({ suggestPrompt: '' }), disabled: true })
  expect(field(second.container).disabled).toBe(true)
  expect(byClass<HTMLButtonElement>('.gp-cfg__prompt-clear', second.container).disabled).toBe(true)
  expect(byClass<HTMLButtonElement>('.gp-cfg__prompt-save', second.container).disabled).toBe(true)
  expect(texts('.gp-cfg__hint', second.container)).not.toContain(t('cfg.suggestPromptReadOnly'))
})

it('reads the default prompts on open and switches between both language variants', async () => {
  const h = harness()
  const { container } = h.draw()

  await openReader(byClass('.gp-cfg__prompt-default', container))
  // The read is on demand: nothing was asked before the dialog opened.
  expect(h.calls).toEqual([{ kind: 'suggest-prompt', view: 'default' }])
  const shell = dialog()!
  expect(shell.getAttribute('aria-label')).toBe(t('cfg.suggestPromptDefaultTitle'))
  expect(shell.className).toContain('gp-cfg__prompt-modal--default')
  expect(byClass('.gp-cfg__prompt-read', shell).getAttribute('aria-busy')).toBe('false')
  expect(texts('.gp-cfg__hint', shell)).toContain(t('cfg.suggestPromptSourceDefault'))
  expect(texts('.gp-cfg__prompt-label', shell)).toEqual([t('cfg.suggestPromptSystem'), t('cfg.suggestPromptUserReminder')])
  expect(originals()).toEqual(['ZH system', 'ZH reminder'])

  const seg = byClass('.gp-cfg__seg', shell)
  expect(seg.getAttribute('aria-label')).toBe(t('cfg.suggestLangLabel'))
  const picks = [...seg.querySelectorAll('button')]
  expect(picks.map(b => [b.textContent, b.getAttribute('aria-pressed')])).toEqual([['中文', 'true'], ['English', 'false']])
  fireEvent.click(picks[1]!)
  expect(originals()).toEqual(['EN system', 'EN reminder'])

  // Switching readers replaces the content of the one open shell.
  fireEvent.click(byClass('.gp-cfg__prompt-effective', container))
  await flush()
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1)
  expect(dialog()?.className).toContain('gp-cfg__prompt-modal--effective')

  fireEvent.click(byClass('.gp-modal__footer .gp-btn'))
  expect(dialog()).toBeNull()
})

it('holds the reader open in its loading state until the host answers', async () => {
  const h = harness()
  const pending = defer<unknown>()
  h.setReply(() => pending.promise)
  const { container } = h.draw()

  fireEvent.click(byClass('.gp-cfg__prompt-default', container))
  await flush()
  expect(byClass('.gp-cfg__prompt-read').getAttribute('aria-busy')).toBe('true')
  expect(byClass('.gp-cfg__prompt-loading').textContent).toBe(t('common.loading'))

  await act(async () => { pending.resolve({ ok: true, value: { ok: true, value: preview('default') } }) })
  await flush()
  expect(document.querySelector('.gp-cfg__prompt-loading')).toBeNull()
  expect(byClass('.gp-cfg__prompt-read').getAttribute('aria-busy')).toBe('false')
})

it('copies an original prompt and reports the outcome in place', async () => {
  const h = harness()
  const { container } = h.draw()
  await openReader(byClass('.gp-cfg__prompt-default', container))

  const copy = byClass<HTMLButtonElement>('.gp-cfg__prompt-button', dialog()!)
  expect(copy.getAttribute('aria-label')).toBe(`${t('cfg.suggestPromptSystem')}: ${t('cfg.suggestPromptCopy')}`)
  fireEvent.click(copy)
  await flush()
  const copied = byClass<HTMLElement>('[role="status"]', dialog()!)
  expect(copied.textContent).toBe(t('cfg.suggestPromptCopied'))
  expect(copied.className).toBe('gp-cfg__hint')

  const exec = Object.getOwnPropertyDescriptor(document, 'execCommand')
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('denied') } } })
  Object.defineProperty(document, 'execCommand', { configurable: true, value: undefined })
  fireEvent.click(copy)
  await flush()
  const failed = byClass<HTMLElement>('[role="status"]', dialog()!)
  expect(failed.textContent).toBe(t('cfg.suggestPromptCopyFailed'))
  expect(failed.className).toBe('gp-cfg__err')
  if (exec === undefined) Reflect.deleteProperty(document, 'execCommand')
  else Object.defineProperty(document, 'execCommand', exec)
})

it('reads the saved prompt for the effective reader and names the pinned language', async () => {
  const h = harness()
  h.setReply(async () => ({ ok: true, value: { ok: true, value: preview('effective', { configuredPrompt: 'no type prefix', languageSetting: 'zh' }) } }))
  const { container } = h.draw({ snapshot: readySnapshot({ suggestPrompt: 'no type prefix', suggestLanguage: 'zh' }) })

  await openReader(byClass('.gp-cfg__prompt-effective', container))
  const shell = dialog()!
  expect(shell.getAttribute('aria-label')).toBe(t('cfg.suggestPromptPreview'))
  expect(shell.querySelector('.gp-cfg__seg')).toBeNull()
  const hints = texts('.gp-cfg__hint', shell)
  expect(hints).toContain(t('cfg.suggestPromptSourceCustom'))
  expect(hints).toContain(t('cfg.suggestLangZh'))
  expect(originals()).toEqual(['ZH system', 'ZH reminder'])
})

it('names a pinned English reader without a picker and echoes an unsaved draft', async () => {
  const h = harness()
  h.setReply(async () => ({ ok: true, value: { ok: true, value: preview('effective', { configuredPrompt: 'kept', languageSetting: 'en' }) } }))
  const { container } = h.draw({ snapshot: readySnapshot({ suggestPrompt: 'kept', suggestLanguage: 'en' }) })

  fireEvent.change(field(container), { target: { value: 'edited' } })
  await openReader(byClass('.gp-cfg__prompt-effective', container))
  const shell = dialog()!
  const hints = texts('.gp-cfg__hint', shell)
  expect(hints).toContain(t('cfg.suggestLangEn'))
  expect(hints).toContain(t('cfg.suggestPromptDirty'))
  expect(originals()).toEqual(['EN system', 'EN reminder'])
  // The reader reflects saved settings; the draft stays where the user left it.
  expect(field(container).value).toBe('edited')
})

it('reports a read failure with a retry that reads again', async () => {
  const h = harness()
  h.setReply(async () => ({ ok: false, error: { code: 'transport' } }))
  const { container } = h.draw()

  await openReader(byClass('.gp-cfg__prompt-default', container))
  const failure = byClass('.gp-cfg__prompt-error')
  expect(failure.getAttribute('role')).toBe('alert')
  expect(byClass('.gp-cfg__err', failure).textContent).toBe(t('cfg.suggestPromptPreviewFailed'))
  const retry = byClass<HTMLButtonElement>('.gp-cfg__prompt-button', failure)
  expect(retry.textContent).toBe(t('cfg.suggestPromptRetry'))

  h.setReply(async request => ({ ok: true, value: { ok: true, value: preview(request.query.view) } }))
  fireEvent.click(retry)
  await flush()
  expect(document.querySelector('.gp-cfg__prompt-error')).toBeNull()
  expect(originals()).toEqual(['ZH system', 'ZH reminder'])
})

it('reports malformed prompt data as invalid', async () => {
  const h = harness()
  h.setReply(async () => ({ ok: true, value: { ok: true, value: { kind: 'branches' } } }))
  const { container } = h.draw({ snapshot: readySnapshot({ suggestPrompt: 'mine' }) })

  await openReader(byClass('.gp-cfg__prompt-effective', container))
  expect(byClass('.gp-cfg__err', byClass('.gp-cfg__prompt-error')).textContent).toBe(t('cfg.suggestPromptPreviewInvalid'))
  expect(byClass('.gp-cfg__prompt-error button').textContent).toBe(t('cfg.suggestPromptRetry'))
})

it('treats a rejected saved config as terminal, with no retry and no saved banner', async () => {
  const h = harness()
  h.setReply(async () => ({ ok: false, error: { code: 'suggest-prompt-invalid' } }))
  const { container } = h.draw({ snapshot: readySnapshot({ suggestPrompt: 'broken' }) })

  fireEvent.change(field(container), { target: { value: 'repaired' } })
  fireEvent.click(byClass('.gp-cfg__prompt-save', container))
  await flush()
  expect(texts('.gp-cfg__hint[role="status"]', container)).toEqual([t('cfg.suggestPromptSaved')])

  await openReader(byClass('.gp-cfg__prompt-effective', container))
  // A valid accepted identity may precede the host leaving its old invalid config.
  await tick(250)
  await tick(1000)
  const failure = byClass('.gp-cfg__prompt-error')
  expect(byClass('.gp-cfg__err', failure).textContent).toBe(t('cfg.suggestPromptInvalidConfig'))
  expect(failure.querySelector('.gp-cfg__prompt-button')).toBeNull()
  expect(failure.textContent).not.toContain(t('cfg.suggestPromptSavedPreviewFailed'))
})

it('hides a preview that does not match the saved settings and offers a re-read', async () => {
  const h = harness()
  h.setReply(async request => ({ ok: true, value: { ok: true, value: preview(request.query.view, { configuredPrompt: 'other' }) } }))
  const { container } = h.draw({ snapshot: readySnapshot({ suggestPrompt: 'mine' }) })

  await openReader(byClass('.gp-cfg__prompt-effective', container))
  await tick(250)
  await tick(1000)
  expect(document.querySelector('.gp-cfg__prompt-original')).toBeNull()
  expect(byClass('.gp-cfg__err', byClass('.gp-cfg__prompt-error')).textContent).toBe(t('cfg.suggestPromptPreviewSync'))
  expect(byClass('.gp-cfg__prompt-error button').textContent).toBe(t('cfg.suggestPromptRetry'))
})

it('marks the reader unreadable after a successful save, and retrying only reads', async () => {
  const h = harness()
  const { container } = h.draw({ snapshot: readySnapshot({ suggestPrompt: 'old' }) })

  fireEvent.change(field(container), { target: { value: 'accepted' } })
  fireEvent.click(byClass('.gp-cfg__prompt-save', container))
  await flush()
  expect(texts('.gp-cfg__hint[role="status"]', container)).toEqual([t('cfg.suggestPromptSaved')])

  let writes = 0
  h.setSet(async () => { writes += 1; return true })
  h.setReply(async () => ({ ok: false, error: { code: 'transport' } }))
  await openReader(byClass('.gp-cfg__prompt-effective', container))
  const failure = byClass('.gp-cfg__prompt-error')
  expect(texts('.gp-cfg__err', failure)).toEqual([t('cfg.suggestPromptSavedPreviewFailed'), t('cfg.suggestPromptPreviewFailed')])

  fireEvent.click(byClass('.gp-cfg__prompt-error button'))
  await flush()
  expect(writes).toBe(0)
})

it('shows the save in flight and confirms the saved rules', async () => {
  const h = harness()
  const pending = defer<boolean>()
  h.setSet(() => pending.promise)
  const { container } = h.draw()

  fireEvent.change(field(container), { target: { value: 'new rules' } })
  const save = byClass<HTMLButtonElement>('.gp-cfg__prompt-save', container)
  fireEvent.click(save)
  await flush()
  expect(save.disabled).toBe(true)
  expect(save.querySelector('svg[data-state="ongoing"]')).not.toBeNull()
  expect(container.querySelector('.gp-cfg__hint[role="status"]')).toBeNull()

  await act(async () => { pending.resolve(true) })
  await flush()
  expect(save.querySelector('svg[data-state="ongoing"]')).toBeNull()
  expect(texts('.gp-cfg__hint[role="status"]', container)).toEqual([t('cfg.suggestPromptSaved')])
  expect(save.disabled).toBe(true)
})

it('reports a failed save and keeps the draft', async () => {
  const h = harness()
  h.setSet(async () => false)
  const { container } = h.draw()

  fireEvent.change(field(container), { target: { value: 'new rules' } })
  fireEvent.click(byClass('.gp-cfg__prompt-save', container))
  await flush()
  expect(byClass('.gp-cfg__err[role="alert"]', container).textContent).toBe(t('cfg.saveFailed'))
  expect(field(container).value).toBe('new rules')
  expect(byClass<HTMLButtonElement>('.gp-cfg__prompt-save', container).disabled).toBe(false)
})

it('reports a saved value it cannot verify as an invalid configuration', async () => {
  const h = harness()
  const { container } = h.draw({ snapshot: readySnapshot({ suggestPrompt: 42 }) })

  const invalid = byClass('.gp-cfg__err', container)
  expect(invalid.textContent).toBe(t('cfg.suggestPromptInvalidConfig'))
  expect(invalid.getAttribute('role')).toBeNull()
  expect(texts('.gp-cfg__hint', container)).not.toContain(t('cfg.suggestPromptDirty'))
  // Clearing and saving is the offered repair, so an empty draft is savable.
  expect(byClass<HTMLButtonElement>('.gp-cfg__prompt-save', container).disabled).toBe(false)

  // The unverifiable value has no identity, so the reader waits for a settled one.
  await openReader(byClass('.gp-cfg__prompt-effective', container))
  expect(document.querySelector('.gp-cfg__prompt-original')).toBeNull()
})

it('demands an explicit reload when the saved rules change under an edit', () => {
  const h = harness()
  const result = h.draw({ snapshot: readySnapshot({ suggestPrompt: 'mine' }) })

  fireEvent.change(field(result.container), { target: { value: 'draft' } })
  h.redraw(result, { snapshot: readySnapshot({ suggestPrompt: 'elsewhere', revision: 2 }) })

  const banner = byClass('.gp-cfg__prompt-error', result.container)
  expect(byClass('.gp-cfg__hint', banner).textContent).toBe(t('cfg.suggestPromptConflict'))
  expect(texts('.gp-cfg__hint', result.container)).toContain(t('cfg.suggestPromptDirty'))
  const reload = byClass<HTMLButtonElement>('.gp-cfg__prompt-reload', banner)
  expect(reload.disabled).toBe(false)

  fireEvent.click(reload)
  expect(field(result.container).value).toBe('elsewhere')
  expect(result.container.querySelector('.gp-cfg__prompt-error')).toBeNull()
  expect(texts('.gp-cfg__hint', result.container)).not.toContain(t('cfg.suggestPromptDirty'))
})

it('keeps the accepted draft and reads again while the settings mirror lags', async () => {
  const h = harness()
  const { container } = h.draw({ snapshot: readySnapshot({ suggestPrompt: 'mine' }) })

  fireEvent.change(field(container), { target: { value: 'accepted' } })
  fireEvent.click(byClass('.gp-cfg__prompt-save', container))
  await flush()
  expect(container.querySelector('.gp-cfg__prompt-error')).toBeNull()

  h.setReply(async () => ({ ok: true, value: { ok: true, value: preview('effective', { configuredPrompt: 'accepted' }) } }))
  await tick(1800)
  const banner = byClass('.gp-cfg__prompt-error', container)
  expect(byClass('.gp-cfg__hint', banner).textContent).toBe(t('cfg.suggestPromptSyncMirror'))
  expect(field(container).value).toBe('accepted')

  // Retrying from the banner opens the saved-prompt reader and re-reads it.
  fireEvent.click(byClass('.gp-cfg__prompt-button:not(.gp-cfg__prompt-reload)', banner))
  await flush()
  expect(dialog()?.className).toContain('gp-cfg__prompt-modal--effective')
  expect(byClass('.gp-cfg__prompt-read').getAttribute('aria-busy')).toBe('false')
  expect(originals()).toEqual(['ZH system', 'ZH reminder'])

  fireEvent.click(byClass('.gp-cfg__prompt-reload', banner))
  expect(field(container).value).toBe('mine')
  expect(container.querySelector('.gp-cfg__prompt-error')).toBeNull()
})

it('reads nothing while the section is collapsed and reads once it opens', async () => {
  const h = harness()
  const result = h.draw({ visible: false })

  fireEvent.click(byClass('.gp-cfg__prompt-default', result.container))
  await flush()
  expect(dialog()).toBeNull()
  expect(h.calls).toEqual([])

  h.redraw(result, { visible: true })
  expect(h.calls).toEqual([{ kind: 'suggest-prompt', view: 'default' }])
  await flush()
  expect(dialog()?.getAttribute('aria-label')).toBe(t('cfg.suggestPromptDefaultTitle'))
})

it('keeps keyboard focus inside the open reader across a re-read', async () => {
  const h = harness()
  h.setReply(async () => ({ ok: false, error: { code: 'transport' } }))
  const { container } = h.draw({ snapshot: readySnapshot({ suggestPrompt: 'mine' }) })

  await openReader(byClass('.gp-cfg__prompt-effective', container))
  const shell = dialog()!
  expect(shell.contains(document.activeElement)).toBe(true)

  // A re-read drops the reader control that had focus; the open dialog keeps it.
  h.setReply(async () => ({ ok: true, value: { ok: true, value: preview('effective', { configuredPrompt: 'mine' }) } }))
  ;(document.activeElement as HTMLElement).blur()
  expect(document.activeElement).toBe(document.body)
  fireEvent.click(byClass('.gp-cfg__prompt-error button'))
  await flush()
  expect(document.activeElement).toBe(byClass('.gp-modal__footer .gp-btn'))
})
