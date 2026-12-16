// @vitest-environment jsdom
/**
 * The plugin detail-page config form (`plugins.bundle.config`): the four
 * collapsible sections, every control's write through the settings form, the
 * numeric drafts, the model-catalog cascade, and the workspace-file picker.
 *
 * The form owns no configuration of its own: it reads the settings mirror
 * (`configForms.describe()`), writes single fields through `configForms.get(ns)`,
 * and reloads the model catalog through the panel remote. The harness below
 * stands in for exactly those two services; every host reply is the RPC
 * transport envelope the client unwraps.
 */
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import type { RenderResult } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { en } from '../src/client/locales.ts'
import type { GitKey } from '../src/client/locales.ts'
import { PillConfig } from '../src/client/PillConfig.tsx'
import type { ClientCtx, ConfigDescribeFace, ConfigFormFace, ConfigFormSnapshot, ConfigFormsFace, SettingsNamespaceView } from '../src/client/rpc.ts'
import { EDITABLE_EXTENSIONS, EDITABLE_FILENAMES, SUGGEST_LIMITS, REPO_LIMITS } from '../src/client/types.ts'
import type { SuggestCatalogGroup } from '../src/client/types.ts'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

// The form's own timers (the workspace settle, the skipped-name reset) are the
// only ones faked; React's scheduling stays real.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})

function t(key: GitKey, params?: Record<string, string | number>): string {
  let s: string = en[key] ?? key
  for (const [name, value] of Object.entries(params ?? {})) s = s.split(`{${name}}`).join(String(value))
  return s
}

const CONFIG_NS = 'dbGitPanel'

/** A namespace schema declaring exactly `fields` — the volatile projection. */
function declaring(...fields: readonly string[]): unknown {
  return { dict: Object.fromEntries(fields.map(f => [f, {}])) }
}

const HOST_FIELDS = ['markerStyle', 'showInputPill', 'hideComposer', 'placement', 'suggestPrompt'] as const

const CATALOG: readonly SuggestCatalogGroup[] = [
  {
    id: 'alpha',
    name: 'Alpha',
    models: [
      { id: 'a1', name: 'Alpha One', reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } },
      { id: 'a2', name: 'Alpha Two' },
    ],
  },
  { id: 'beta', name: 'Beta', models: [{ id: 'a1', name: 'Beta One' }] },
]

/** The request body the client RPC wrapper sends: `{ args: { request } }`. */
interface CallBody {
  readonly args: { readonly request: { readonly query: { readonly kind: string } } }
}

interface CatalogReply {
  readonly groups: readonly SuggestCatalogGroup[]
  readonly failures: readonly { id: string; name: string; message: string }[]
}

function catalog(reply: CatalogReply): unknown {
  return { ok: true, value: { ok: true, value: { kind: 'model-catalog', ...reply } } }
}

/** Await the pending promise chain and the React updates it schedules. */
async function flush(steps = 6): Promise<void> {
  for (let i = 0; i < steps; i += 1) await act(async () => { await Promise.resolve() })
}

function defer<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

interface PanelState {
  /** `configForms` reachable from the context. */
  forms: boolean
  /** The settings mirror's own status. */
  mirrorStatus: string
  /** Whether the mirror publishes a config view at all. */
  hasView: boolean
  namespaces: SettingsNamespaceView[]
  /** The discovered namespace's form snapshot. */
  status: string
  writable: boolean
  value: Record<string, unknown>
}

function harness() {
  const writes: { field: string; value: unknown }[] = []
  const queries: string[] = []
  let reply: (view: string) => Promise<unknown> = async () => catalog({ groups: CATALOG, failures: [] })
  let setImpl: (field: string, value: unknown) => Promise<boolean> = async () => true

  const state: PanelState = {
    forms: true,
    mirrorStatus: 'ready',
    hasView: true,
    namespaces: [
      { ns: 'unrelatedPlugin', schema: { dict: { unrelated: {} } } },
      { ns: CONFIG_NS, schema: declaring(...HOST_FIELDS) },
    ],
    status: 'ready',
    writable: true,
    value: { suggestPrompt: '', suggestLanguage: 'auto' },
  }

  const snapshot = (): ConfigFormSnapshot => ({
    status: state.status, writable: state.writable, revision: 1, value: state.value,
  })
  const mirrorSubs = new Set<() => void>()
  const formSubs = new Set<() => void>()
  const mirror: ConfigDescribeFace = {
    getSnapshot: () => ({ status: state.mirrorStatus, ...(state.hasView ? { view: { namespaces: state.namespaces } } : {}) }),
    subscribe: (listener) => { mirrorSubs.add(listener); return () => { mirrorSubs.delete(listener) } },
    ensure: async () => {},
  }
  const form: ConfigFormFace = {
    getSnapshot: snapshot,
    subscribe: (listener) => { formSubs.add(listener); return () => { formSubs.delete(listener) } },
    set: (field, value) => { writes.push({ field, value }); return setImpl(field, value) },
  }
  const forms: ConfigFormsFace = { describe: () => mirror, get: () => form }
  const services: Record<string, unknown> = {
    configForms: forms,
    connection: {
      rpc: {
        call: (_channel: string, _endpoint: string, body: CallBody) => {
          const request = body.args.request.query
          queries.push(request.kind)
          return reply(request.kind)
        },
      },
    },
  }
  const ctx: ClientCtx = {
    get: key => (key === 'configForms' && !state.forms ? undefined : services[key]),
    effect: () => {},
    on: () => () => {},
    inject: () => {},
    slots: { inject: () => undefined, register: () => undefined },
    locale: { register: () => () => {}, bind: () => () => '' },
  }
  const element = () => <PillConfig ctx={ctx} t={t} />
  let drawn: RenderResult | undefined

  /** Re-read the contexts and render again, as a subscriber notification would. */
  const show = async (): Promise<void> => {
    await act(async () => { drawn?.rerender(element()) })
  }
  /** Push a settings change the way the mirror or the form would. */
  const notify = async (): Promise<void> => {
    await act(async () => {
      for (const listener of [...mirrorSubs, ...formSubs]) listener()
      await Promise.resolve()
    })
  }
  /** Advance a component timer and let the continuation it starts settle. */
  const run = async (ms: number): Promise<void> => {
    await act(async () => { vi.advanceTimersByTime(ms) })
    await flush()
  }
  return {
    state, writes, queries, show, notify, run, flush,
    setReply: (next: typeof reply) => { reply = next },
    setSet: (next: typeof setImpl) => { setImpl = next },
    draw: (over: Partial<PanelState> = {}): RenderResult => {
      Object.assign(state, over)
      drawn = render(element())
      return drawn
    },
  }
}

const one = <T extends Element>(selector: string, root: ParentNode = document): T => {
  const found = root.querySelector<T>(selector)
  if (found === null) throw new Error(`missing ${selector}`)
  return found
}
const maybe = <T extends Element>(selector: string, root: ParentNode = document): T | null => root.querySelector<T>(selector)
const texts = (selector: string, root: ParentNode = document): string[] =>
  [...root.querySelectorAll(selector)].map(el => el.textContent ?? '')
const alerts = (root: ParentNode = document): string[] => texts('[role="alert"]', root)

const section = (title: string, root: ParentNode = document): HTMLElement => {
  const found = [...root.querySelectorAll<HTMLElement>('.gp-cfg__section')]
    .find(s => s.querySelector('.gp-cfg__section-title')?.textContent === title)
  if (found === undefined) throw new Error(`no section titled ${title}`)
  return found
}
const head = (title: string, root: ParentNode = document): HTMLButtonElement => one<HTMLButtonElement>('.gp-cfg__section-hd', section(title, root))
const body = (title: string, root: ParentNode = document): HTMLElement => one<HTMLElement>('.gp-cfg__section-body', section(title, root))
const openSection = (title: string, root: ParentNode = document): void => {
  if (head(title, root).getAttribute('aria-expanded') === 'false') fireEvent.click(head(title, root))
}

const fieldByTitle = (title: string, root: ParentNode = document): HTMLElement => {
  const found = [...root.querySelectorAll<HTMLElement>('.gp-cfg__field')]
    .find(f => f.querySelector('.gp-cfg__title')?.textContent === title)
  if (found === undefined) throw new Error(`no field titled ${title}`)
  return found
}
const switchFor = (text: string, root: ParentNode = document): HTMLInputElement => {
  const row = [...root.querySelectorAll<HTMLElement>('.gp-cfg__row')]
    .find(r => r.querySelector('.gp-cfg__text')?.textContent === text)
  if (row === undefined) throw new Error(`no switch row labelled ${text}`)
  return one<HTMLInputElement>('input', row)
}
const seg = (root: ParentNode, label: string): HTMLButtonElement => {
  const found = [...root.querySelectorAll<HTMLButtonElement>('.gp-seg__btn')].find(b => b.textContent === label)
  if (found === undefined) throw new Error(`no segment labelled ${label}`)
  return found
}
/** The segmented control whose `aria-label` names it (placement, marker, language, workspace). */
const group = (label: string, root: ParentNode = document): HTMLElement => {
  const found = [...root.querySelectorAll<HTMLElement>('.gp-cfg__seg')].find(g => g.getAttribute('aria-label') === label)
  if (found === undefined) throw new Error(`no segment group labelled ${label}`)
  return found
}
const pressed = (root: ParentNode): string[] =>
  [...root.querySelectorAll<HTMLButtonElement>('.gp-seg__btn')]
    .filter(b => b.getAttribute('aria-pressed') === 'true').map(b => b.textContent ?? '')

const trigger = (label: string): HTMLButtonElement => {
  const found = [...document.querySelectorAll<HTMLButtonElement>('.gp-cfg__select-trigger')]
    .find(b => b.querySelector('.gp-select-trigger__label')?.textContent === label)
  if (found === undefined) throw new Error(`no select trigger labelled ${label}`)
  return found
}
const row = (label: string): HTMLButtonElement => {
  const found = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(b => b.textContent === label)
  if (found === undefined) throw new Error(`no menu row labelled ${label}`)
  return found
}
/** Focus a control and leave it, which is how the drafts commit. */
const leave = (el: HTMLElement): void => { el.focus(); fireEvent.focusOut(el) }
/**
 * Press a switch so that React reads back `reported`: activating a checkbox
 * flips the state the event carries, so the handler's value is the negation of
 * what the press was given.
 */
const pressReporting = (el: HTMLInputElement, reported: boolean): void => {
  fireEvent.click(el, { target: { checked: !reported } })
}

it('reports a missing settings service instead of rendering a dead form', () => {
  const h = harness()
  const { container } = h.draw({ forms: false })

  expect(texts('.gp-cfg__hint', container)).toEqual([t('cfg.notLoaded')])
  expect(maybe('.gp-cfg__section', container)).toBeNull()
})

it('waits for the mirror, then reports a mirror without a config view', async () => {
  const h = harness()
  const result = h.draw({ mirrorStatus: 'idle', hasView: false })
  expect(texts('.gp-cfg__hint', result.container)).toEqual([t('common.loading')])

  h.state.mirrorStatus = 'loading'
  await h.show()
  expect(texts('.gp-cfg__hint', result.container)).toEqual([t('common.loading')])

  h.state.mirrorStatus = 'ready'
  await h.show()
  expect(texts('.gp-cfg__hint', result.container)).toEqual([t('cfg.notLoaded')])
})

it('waits for the discovered form to become readable', () => {
  const h = harness()
  const { container } = h.draw({ status: 'loading' })

  expect(texts('.gp-cfg__hint', container)).toEqual([t('cfg.notLoaded')])
  expect(maybe('.gp-cfg__section', container)).toBeNull()
})

it('boots with basics expanded and toggles each section body', () => {
  const h = harness()
  const { container } = h.draw()

  const titles = ['cfg.sectionBasic', 'cfg.sectionView', 'cfg.suggestTitle', 'cfg.sectionRepos'].map(k => t(k as GitKey))
  expect(texts('.gp-cfg__section-title', container)).toEqual(titles)
  expect(head(titles[0]!).getAttribute('aria-expanded')).toBe('true')
  expect(head(titles[0]!).getAttribute('aria-controls')).toBe('gp-cfg-sec-basic')
  expect(body(titles[0]!).id).toBe('gp-cfg-sec-basic')
  expect(body(titles[0]!).hasAttribute('hidden')).toBe(false)
  for (const title of titles.slice(1)) {
    expect(head(title).getAttribute('aria-expanded')).toBe('false')
    expect(body(title).hasAttribute('hidden')).toBe(true)
  }

  fireEvent.click(head(titles[1]!))
  expect(head(titles[1]!).getAttribute('aria-expanded')).toBe('true')
  expect(body(titles[1]!).hasAttribute('hidden')).toBe(false)
  fireEvent.click(head(titles[1]!))
  expect(body(titles[1]!).hasAttribute('hidden')).toBe(true)
})

it('writes the mount choice and shows the snapshot it is on', async () => {
  const h = harness()
  const { container } = h.draw()
  const placement = fieldByTitle(t('cfg.placementTitle'), container)
  expect(pressed(placement)).toEqual([t('cfg.placementAll')])

  fireEvent.click(seg(placement, t('cfg.placementSidebar')))
  await h.flush()
  expect(h.writes).toEqual([{ field: 'placement', value: 'sidebar' }])

  // The optimistic value is dropped once the write lands, so the control reads
  // the mirror again — still `all` here, because that snapshot has not moved.
  expect(pressed(placement)).toEqual([t('cfg.placementAll')])

  fireEvent.click(seg(placement, t('cfg.placementAll')))
  await h.flush()
  expect(h.writes).toHaveLength(1)
})

it('reflects a placement the host already holds', () => {
  const h = harness()
  const { container } = h.draw({ value: { placement: 'tab' } })
  expect(pressed(fieldByTitle(t('cfg.placementTitle'), container))).toEqual([t('cfg.placementTab')])
})

it('offers the composer switch only on a host that declares it', async () => {
  const h = harness()
  const result = h.draw()
  const composer = switchFor(t('cfg.composerToggle'), result.container)
  expect(composer.checked).toBe(false)

  fireEvent.click(composer)
  await h.flush()
  expect(h.writes).toEqual([{ field: 'hideComposer', value: true }])

  h.state.namespaces = [{ ns: CONFIG_NS, schema: declaring('markerStyle', 'placement', 'suggestPrompt') }]
  await h.show()
  const titles = texts('.gp-cfg__title', result.container)
  expect(titles).not.toContain(t('cfg.composerTitle'))
  expect(titles).toContain(t('cfg.title'))
  expect(texts('.gp-cfg__text', result.container)).not.toContain(t('cfg.composerToggle'))
})

it('shows a composer already hidden', () => {
  const h = harness()
  const { container } = h.draw({ value: { hideComposer: true } })
  expect(switchFor(t('cfg.composerToggle'), container).checked).toBe(true)
})

it('picks a marker appearance and says when the selection is only a fallback', async () => {
  const h = harness()
  const result = h.draw()
  const marker = fieldByTitle(t('cfg.title'), result.container)

  expect(pressed(marker)).toEqual([t('cfg.markerPill')])
  expect(texts('.gp-cfg__hint', marker)).toEqual([t('cfg.markerMigratedHint'), t('cfg.hint')])

  fireEvent.click(seg(marker, t('cfg.markerColor')))
  await h.flush()
  expect(h.writes).toEqual([{ field: 'markerStyle', value: 'color' }])
  // Cleared on completion: the mirror has not caught up, so the fallback shows again.
  expect(pressed(marker)).toEqual([t('cfg.markerPill')])

  h.state.value = { markerStyle: 'color', suggestPrompt: '', suggestLanguage: 'auto' }
  await h.notify()
  expect(pressed(marker)).toEqual([t('cfg.markerColor')])
  expect(texts('.gp-cfg__hint', marker)).toEqual([t('cfg.hint')])
})

it('writes the shown appearance on a migrated profile but not on a written one', async () => {
  const h = harness()
  const result = h.draw()
  const marker = fieldByTitle(t('cfg.title'), result.container)

  // No `markerStyle` in the mirror: the capsule is a fallback, so it is writable.
  fireEvent.click(seg(marker, t('cfg.markerPill')))
  await h.flush()
  expect(h.writes).toEqual([{ field: 'markerStyle', value: 'pill' }])

  h.state.value = { markerStyle: 'pill', suggestPrompt: '', suggestLanguage: 'auto' }
  await h.notify()
  fireEvent.click(seg(marker, t('cfg.markerPill')))
  await h.flush()
  expect(h.writes).toHaveLength(1)
})

it('reads an off profile without a markerStyle from the legacy boolean', () => {
  const h = harness()
  const { container } = h.draw({ value: { showInputPill: false } })

  const marker = fieldByTitle(t('cfg.title'), container)
  expect(pressed(marker)).toEqual([t('cfg.markerOff')])
  // The appearance is a fallback here, and the field itself is declared: both
  // lines show, unlike the legacy-host case below.
  expect(texts('.gp-cfg__hint', marker)).toEqual([t('cfg.markerMigratedHint'), t('cfg.hint')])
})

it('offers the legacy switch on a host without the appearances', async () => {
  const h = harness()
  const result = h.draw({ namespaces: [{ ns: CONFIG_NS, schema: declaring('showInputPill', 'placement', 'suggestPrompt') }] })
  const marker = fieldByTitle(t('cfg.title'), result.container)

  const legacy = switchFor(t('cfg.markerLegacyToggle'), result.container)
  expect(legacy.checked).toBe(true)
  expect(texts('.gp-cfg__hint', marker)).toEqual([t('cfg.markerLegacyHint')])

  fireEvent.click(legacy)
  await h.flush()
  expect(h.writes).toEqual([{ field: 'showInputPill', value: false }])
})

it('shows a legacy switch the host switched off', () => {
  const h = harness()
  const { container } = h.draw({
    namespaces: [{ ns: CONFIG_NS, schema: declaring('showInputPill', 'placement', 'suggestPrompt') }],
    value: { showInputPill: false },
  })
  expect(switchFor(t('cfg.markerLegacyToggle'), container).checked).toBe(false)
})

it('disables the appearance selector on a host that declares neither field', () => {
  const h = harness()
  const { container } = h.draw({ namespaces: [{ ns: CONFIG_NS, schema: declaring('placement', 'suggestPrompt') }] })
  const marker = fieldByTitle(t('cfg.title'), container)
  const picks = [...marker.querySelectorAll<HTMLButtonElement>('.gp-seg__btn')]

  expect(picks).toHaveLength(4)
  expect(picks.every(b => b.disabled)).toBe(true)
  expect(texts('.gp-cfg__hint', marker)).toEqual([t('cfg.hint')])
})

it('writes the file-edit switch and explains the allow-list', async () => {
  const h = harness()
  const { container } = h.draw()
  const edit = switchFor(t('cfg.fileEditToggle'), container)

  expect(edit.checked).toBe(true)
  expect(texts('.gp-cfg__hint', fieldByTitle(t('cfg.fileEditTitle'), container))).toEqual([
    t('cfg.fileEditHint', { exts: EDITABLE_EXTENSIONS.join(', '), names: EDITABLE_FILENAMES.join(', ') }),
  ])

  fireEvent.click(edit)
  await h.flush()
  expect(h.writes).toEqual([{ field: 'allowFileEdit', value: false }])
})

it('shows editing switched off by the host', () => {
  const h = harness()
  const { container } = h.draw({ value: { allowFileEdit: false } })
  expect(switchFor(t('cfg.fileEditToggle'), container).checked).toBe(false)
})

it('writes the Git Flow switch both ways round', async () => {
  const h = harness()
  const { container } = h.draw({ value: { flowEnabled: false } })
  const flow = switchFor(t('cfg.flowToggle'), container)
  expect(flow.checked).toBe(false)

  fireEvent.click(flow)
  await h.flush()
  expect(h.writes).toEqual([{ field: 'flowEnabled', value: true }])
})

it('defaults the Git Flow switch on for a host that predates it', () => {
  const h = harness()
  const { container } = h.draw()
  expect(switchFor(t('cfg.flowToggle'), container).checked).toBe(true)
})

it('writes the default diff view', async () => {
  const h = harness()
  const { container } = h.draw()
  openSection(t('cfg.sectionView'), container)
  const field = fieldByTitle(t('cfg.diffTitle'), container)
  expect(pressed(field)).toEqual([t('cfg.diffUnified')])

  fireEvent.click(seg(field, t('cfg.diffSplit')))
  await h.flush()
  expect(h.writes).toEqual([{ field: 'defaultDiffView', value: 'split' }])
})

it('shows a split diff view the host already holds and leaves the active pick alone', async () => {
  const h = harness()
  const { container } = h.draw({ value: { defaultDiffView: 'split' } })
  openSection(t('cfg.sectionView'), container)
  const field = fieldByTitle(t('cfg.diffTitle'), container)
  expect(pressed(field)).toEqual([t('cfg.diffSplit')])

  fireEvent.click(seg(field, t('cfg.diffSplit')))
  await h.flush()
  expect(h.writes).toEqual([])

  fireEvent.click(seg(field, t('cfg.diffUnified')))
  await h.flush()
  expect(h.writes).toEqual([{ field: 'defaultDiffView', value: 'unified' }])
})

it('writes the change-list view and leaves the active pick alone', async () => {
  const h = harness()
  const { container } = h.draw({ value: { changesView: 'tree' } })
  openSection(t('cfg.sectionView'), container)
  const field = fieldByTitle(t('changes.view'), container)
  expect(pressed(field)).toEqual([t('changes.viewTree')])

  fireEvent.click(seg(field, t('changes.viewTree')))
  await h.flush()
  expect(h.writes).toEqual([])

  fireEvent.click(seg(field, t('changes.viewFlat')))
  await h.flush()
  expect(h.writes).toEqual([{ field: 'changesView', value: 'flat' }])
})

it('writes the package-folding switch', async () => {
  const h = harness()
  const { container } = h.draw()
  openSection(t('cfg.sectionView'), container)
  const packages = switchFor(t('cfg.packagesToggle'), container)
  expect(packages.checked).toBe(true)

  fireEvent.click(packages)
  await h.flush()
  expect(h.writes).toEqual([{ field: 'compactPackages', value: false }])
})

it('shows package folding switched off by the host', () => {
  const h = harness()
  const { container } = h.draw({ value: { compactPackages: false } })
  openSection(t('cfg.sectionView'), container)
  expect(switchFor(t('cfg.packagesToggle'), container).checked).toBe(false)
})

it('writes the commit-graph line style', async () => {
  const h = harness()
  const { container } = h.draw({ value: { graphStyle: 'compact' } })
  openSection(t('cfg.sectionView'), container)
  const field = fieldByTitle(t('cfg.graphTitle'), container)
  expect(pressed(field)).toEqual([t('cfg.graphCompact')])

  fireEvent.click(seg(field, t('cfg.graphCompact')))
  await h.flush()
  expect(h.writes).toEqual([])

  fireEvent.click(seg(field, t('cfg.graphParallel')))
  await h.flush()
  expect(h.writes).toEqual([{ field: 'graphStyle', value: 'parallel' }])
})

it('maps the three font steps onto the delta field', async () => {
  const h = harness()
  const result = h.draw({ value: { fontDelta: -1 } })
  openSection(t('cfg.sectionView'), result.container)
  const field = fieldByTitle(t('cfg.fontTitle'), result.container)
  expect(pressed(field)).toEqual([t('cfg.fontSmaller')])

  fireEvent.click(seg(field, t('cfg.fontLarger')))
  await h.flush()
  expect(h.writes).toEqual([{ field: 'fontDelta', value: 1 }])

  fireEvent.click(seg(field, t('cfg.fontDefault')))
  await h.flush()
  expect(h.writes).toEqual([{ field: 'fontDelta', value: 1 }, { field: 'fontDelta', value: 0 }])

  // Once the mirror carries the written step, that step is a no-op.
  h.state.value = { fontDelta: 0, suggestPrompt: '', suggestLanguage: 'auto' }
  await h.notify()
  expect(pressed(field)).toEqual([t('cfg.fontDefault')])
  fireEvent.click(seg(field, t('cfg.fontDefault')))
  await h.flush()
  expect(h.writes).toHaveLength(2)
})

it('ignores a font delta outside the three steps', () => {
  const h = harness()
  const { container } = h.draw({ value: { fontDelta: 2 } })
  openSection(t('cfg.sectionView'), container)
  expect(pressed(fieldByTitle(t('cfg.fontTitle'), container))).toEqual([t('cfg.fontDefault')])
})

it('shows the suggest-limit defaults in their display units', () => {
  const h = harness()
  const { container } = h.draw()
  openSection(t('cfg.suggestTitle'), container)

  expect(one<HTMLInputElement>('#gp-cfg-maxkib', container).value).toBe(String(SUGGEST_LIMITS.maxBytes.default / 1024))
  expect(one<HTMLInputElement>('#gp-cfg-outtok', container).value).toBe(String(SUGGEST_LIMITS.maxOutputTokens.default))
  expect(one<HTMLInputElement>('#gp-cfg-timeout', container).value).toBe(String(SUGGEST_LIMITS.timeoutMs.default / 1000))
  expect(one<HTMLInputElement>('#gp-cfg-maxkib', container).getAttribute('min')).toBe(String(SUGGEST_LIMITS.maxBytes.min / 1024))
  expect(one<HTMLInputElement>('#gp-cfg-maxkib', container).getAttribute('max')).toBe(String(SUGGEST_LIMITS.maxBytes.max / 1024))
  expect(one<HTMLInputElement>('#gp-cfg-maxkib', container).getAttribute('aria-describedby')).toBe('gp-cfg-maxkib-hint')
  expect(one('#gp-cfg-maxkib-hint', container).textContent).toBe(t('cfg.suggestMaxBytesHint'))
})

it('clamps a stored value into range, in display units', () => {
  const h = harness()
  const { container } = h.draw({
    value: { suggestMaxBytes: 4 * 1024 * 1024, suggestMaxOutputTokens: 1, suggestTimeoutMs: 1, repoLimit: 1 },
  })
  openSection(t('cfg.suggestTitle'), container)
  openSection(t('cfg.sectionRepos'), container)

  expect(one<HTMLInputElement>('#gp-cfg-maxkib', container).value).toBe(String(SUGGEST_LIMITS.maxBytes.max / 1024))
  expect(one<HTMLInputElement>('#gp-cfg-outtok', container).value).toBe(String(SUGGEST_LIMITS.maxOutputTokens.min))
  expect(one<HTMLInputElement>('#gp-cfg-timeout', container).value).toBe(String(SUGGEST_LIMITS.timeoutMs.min / 1000))
  expect(one<HTMLInputElement>('#gp-cfg-repolimit', container).value).toBe(String(REPO_LIMITS.min))
})

it('commits a KiB draft in bytes on blur', async () => {
  const h = harness()
  const { container } = h.draw()
  openSection(t('cfg.suggestTitle'), container)
  const input = one<HTMLInputElement>('#gp-cfg-maxkib', container)

  fireEvent.change(input, { target: { value: '32' } })
  expect(input.value).toBe('32')
  expect(h.writes).toEqual([])
  leave(input)
  await h.flush()
  expect(h.writes).toEqual([{ field: 'suggestMaxBytes', value: 32 * 1024 }])
  // Cleared on completion, so the live value is back until the mirror catches up.
  expect(input.value).toBe(String(SUGGEST_LIMITS.maxBytes.default / 1024))
})

it('commits an out-of-range draft at the clamped bound', async () => {
  const h = harness()
  const { container } = h.draw()
  openSection(t('cfg.suggestTitle'), container)
  const input = one<HTMLInputElement>('#gp-cfg-maxkib', container)

  fireEvent.change(input, { target: { value: '9999' } })
  leave(input)
  await h.flush()
  expect(h.writes).toEqual([{ field: 'suggestMaxBytes', value: SUGGEST_LIMITS.maxBytes.max }])

  fireEvent.change(input, { target: { value: '1' } })
  leave(input)
  await h.flush()
  expect(h.writes[1]).toEqual({ field: 'suggestMaxBytes', value: SUGGEST_LIMITS.maxBytes.min })
})

it('reverts a blank draft without writing', async () => {
  const h = harness()
  const { container } = h.draw()
  openSection(t('cfg.suggestTitle'), container)
  const input = one<HTMLInputElement>('#gp-cfg-maxkib', container)

  fireEvent.change(input, { target: { value: '' } })
  leave(input)
  await h.flush()
  expect(h.writes).toEqual([])
  expect(input.value).toBe(String(SUGGEST_LIMITS.maxBytes.default / 1024))
})

it('commits a numeric draft on Enter', async () => {
  const h = harness()
  const { container } = h.draw()
  openSection(t('cfg.suggestTitle'), container)
  const input = one<HTMLInputElement>('#gp-cfg-maxkib', container)

  fireEvent.change(input, { target: { value: '64' } })
  input.focus()
  fireEvent.keyDown(input, { key: 'Enter' })
  await h.flush()
  expect(h.writes).toEqual([{ field: 'suggestMaxBytes', value: 64 * 1024 }])

  // Any other key leaves the draft alone.
  fireEvent.change(input, { target: { value: '128' } })
  input.focus()
  fireEvent.keyDown(input, { key: 'Tab' })
  await h.flush()
  expect(h.writes).toHaveLength(1)
})

it('commits the output-token and timeout drafts in storage units', async () => {
  const h = harness()
  const { container } = h.draw()
  openSection(t('cfg.suggestTitle'), container)
  const tokens = one<HTMLInputElement>('#gp-cfg-outtok', container)
  const timeout = one<HTMLInputElement>('#gp-cfg-timeout', container)

  fireEvent.change(tokens, { target: { value: '512' } })
  leave(tokens)
  fireEvent.change(timeout, { target: { value: '30' } })
  leave(timeout)
  await h.flush()
  expect(h.writes).toEqual([
    { field: 'suggestMaxOutputTokens', value: 512 },
    { field: 'suggestTimeoutMs', value: 30000 },
  ])
})

it('clamps the repository limit and commits a plain count', async () => {
  const h = harness()
  const { container } = h.draw()
  openSection(t('cfg.sectionRepos'), container)
  const input = one<HTMLInputElement>('#gp-cfg-repolimit', container)
  expect(input.value).toBe(String(REPO_LIMITS.default))
  expect(input.getAttribute('max')).toBe(String(REPO_LIMITS.max))

  fireEvent.change(input, { target: { value: '7' } })
  leave(input)
  await h.flush()
  expect(h.writes).toEqual([{ field: 'repoLimit', value: REPO_LIMITS.min }])

  fireEvent.change(input, { target: { value: '80' } })
  leave(input)
  await h.flush()
  expect(h.writes[1]).toEqual({ field: 'repoLimit', value: 80 })
})

it('writes the suggest switch both ways round', async () => {
  const h = harness()
  const { container } = h.draw({ value: { suggestEnabled: false } })
  openSection(t('cfg.suggestTitle'), container)
  const toggle = switchFor(t('cfg.suggestToggle'), container)
  expect(toggle.checked).toBe(false)

  fireEvent.click(toggle)
  await h.flush()
  expect(h.writes).toEqual([{ field: 'suggestEnabled', value: true }])
})

it('writes the suggest language and leaves the pinned one alone', async () => {
  const h = harness()
  const { container } = h.draw({ value: { suggestLanguage: 'zh' } })
  openSection(t('cfg.suggestTitle'), container)
  const field = group(t('cfg.suggestLangLabel'), container)
  expect(pressed(field)).toEqual([t('cfg.suggestLangZh')])

  fireEvent.click(seg(field, t('cfg.suggestLangZh')))
  await h.flush()
  expect(h.writes).toEqual([])

  fireEvent.click(seg(field, t('cfg.suggestLangEn')))
  await h.flush()
  expect(h.writes).toEqual([{ field: 'suggestLanguage', value: 'en' }])
})

it('falls back to auto for a language the host cannot hold', () => {
  const h = harness()
  const { container } = h.draw({ value: { suggestLanguage: 'fr' } })
  openSection(t('cfg.suggestTitle'), container)
  expect(pressed(group(t('cfg.suggestLangLabel'), container))).toEqual([t('cfg.suggestLangAuto')])
})

it('embeds the custom-rules field against this form and snapshot', () => {
  const h = harness()
  const { container } = h.draw()
  const prompt = one<HTMLTextAreaElement>('.gp-cfg__prompt-input', container)

  expect(prompt.disabled).toBe(false)
  openSection(t('cfg.suggestTitle'), container)
  fireEvent.change(prompt, { target: { value: 'no type prefix' } })
  expect(prompt.value).toBe('no type prefix')
  expect(one<HTMLButtonElement>('.gp-cfg__prompt-save', container).disabled).toBe(false)
})

it('disables the embedded custom-rules field while a settings write is in flight', async () => {
  const h = harness()
  const pending = defer<boolean>()
  h.setSet(() => pending.promise)
  const { container } = h.draw()
  openSection(t('cfg.suggestTitle'), container)

  fireEvent.click(switchFor(t('cfg.suggestToggle'), container))
  await h.flush()
  expect(one<HTMLTextAreaElement>('.gp-cfg__prompt-input', container).disabled).toBe(true)

  await act(async () => { pending.resolve(true) })
  await h.flush()
  expect(one<HTMLTextAreaElement>('.gp-cfg__prompt-input', container).disabled).toBe(false)
})

it('labels the model cascade from the untouched configuration', async () => {
  const h = harness()
  const { container } = h.draw()
  await h.flush()
  openSection(t('cfg.suggestTitle'), container)

  expect(trigger(t('cfg.suggestModelSession')).disabled).toBe(false)
  expect(h.queries).toEqual(['model-catalog'])
  // No provider chosen: neither the model nor the effort row exists.
  expect(texts('.gp-cfg__menulabel', container)).toEqual([t('cfg.suggestModelLabel')])
  expect(trigger(t('cfg.suggestModelSession')).getAttribute('aria-expanded')).toBe('false')
  expect(maybe('.gp-cfg__retry', container)).toBeNull()
})

it('picks a provider from the catalog and writes the route together', async () => {
  const h = harness()
  const { container } = h.draw()
  await h.flush()
  openSection(t('cfg.suggestTitle'), container)

  fireEvent.click(trigger(t('cfg.suggestModelSession')))
  expect(trigger(t('cfg.suggestModelSession')).getAttribute('aria-expanded')).toBe('true')
  expect(texts('[role="menuitem"]')).toEqual([t('cfg.suggestModelSession'), 'Alpha', 'Beta'])

  fireEvent.click(row('Alpha'))
  await h.flush()
  expect(h.writes).toEqual([
    { field: 'suggestProvider', value: 'alpha' },
    { field: 'suggestModel', value: '' },
    { field: 'suggestReasoningEffort', value: '' },
  ])
  // The half-written pair is held: the host drops provider-without-model, so
  // the snapshot alone cannot show "provider picked".
  expect(trigger('Alpha').disabled).toBe(false)
  expect(trigger(t('cfg.suggestModelPick')).disabled).toBe(false)
})

it('cascades provider to model to effort', async () => {
  const h = harness()
  const { container } = h.draw({ value: { suggestProvider: 'alpha' } })
  await h.flush()
  openSection(t('cfg.suggestTitle'), container)
  expect(trigger('Alpha').disabled).toBe(false)

  fireEvent.click(trigger(t('cfg.suggestModelPick')))
  expect(texts('[role="menuitem"]')).toEqual([t('cfg.suggestModelPick'), 'Alpha One', 'Alpha Two'])
  fireEvent.click(row('Alpha One'))
  await h.flush()
  expect(h.writes).toEqual([
    { field: 'suggestProvider', value: 'alpha' },
    { field: 'suggestModel', value: 'a1' },
    { field: 'suggestReasoningEffort', value: '' },
  ])

  // The complete pair is not held optimistically: the mirror has to carry it,
  // which is what brings the effort row (the model's advertised efforts) up.
  h.state.value = { suggestProvider: 'alpha', suggestModel: 'a1', suggestReasoningEffort: '', suggestPrompt: '', suggestLanguage: 'auto' }
  await h.notify()
  expect(trigger('Alpha One')).toBeTruthy()

  fireEvent.click(trigger(t('cfg.suggestEffortUnset')))
  expect(texts('[role="menuitem"]')).toEqual([t('cfg.suggestEffortUnset'), 'Low', 'High'])
  fireEvent.click(row('High'))
  await h.flush()
  expect(h.writes.slice(3)).toEqual([
    { field: 'suggestProvider', value: 'alpha' },
    { field: 'suggestModel', value: 'a1' },
    { field: 'suggestReasoningEffort', value: 'high' },
  ])
})

it('keeps a model across a provider switch only when the new provider has it', async () => {
  const h = harness()
  const { container } = h.draw({ value: { suggestProvider: 'alpha', suggestModel: 'a1', suggestReasoningEffort: 'low' } })
  await h.flush()
  openSection(t('cfg.suggestTitle'), container)

  fireEvent.click(trigger('Alpha'))
  fireEvent.click(row('Beta'))
  await h.flush()
  // Beta advertises a1 but no efforts: the model survives, the effort does not.
  expect(h.writes).toEqual([
    { field: 'suggestProvider', value: 'beta' },
    { field: 'suggestModel', value: 'a1' },
    { field: 'suggestReasoningEffort', value: '' },
  ])
})

it('drops a model the new provider does not advertise', async () => {
  const h = harness()
  const { container } = h.draw({ value: { suggestProvider: 'alpha', suggestModel: 'a2', suggestReasoningEffort: 'low' } })
  await h.flush()
  openSection(t('cfg.suggestTitle'), container)

  fireEvent.click(trigger('Alpha'))
  fireEvent.click(row('Beta'))
  await h.flush()
  expect(h.writes).toEqual([
    { field: 'suggestProvider', value: 'beta' },
    { field: 'suggestModel', value: '' },
    { field: 'suggestReasoningEffort', value: '' },
  ])
})

it('clears the whole route when the session default is picked back', async () => {
  const h = harness()
  const { container } = h.draw({ value: { suggestProvider: 'alpha', suggestModel: 'a1', suggestReasoningEffort: 'high' } })
  await h.flush()
  openSection(t('cfg.suggestTitle'), container)

  fireEvent.click(trigger('Alpha'))
  fireEvent.click(row(t('cfg.suggestModelSession')))
  await h.flush()
  expect(h.writes).toEqual([
    { field: 'suggestProvider', value: '' },
    { field: 'suggestModel', value: '' },
    { field: 'suggestReasoningEffort', value: '' },
  ])
  // The snapshot has no provider either, so the trigger reads as the session default.
  h.state.value = { suggestPrompt: '', suggestLanguage: 'auto' }
  await h.notify()
  expect(trigger(t('cfg.suggestModelSession')).disabled).toBe(false)
})

it('clears the model half when the model picker asks for the default', async () => {
  const h = harness()
  const { container } = h.draw({ value: { suggestProvider: 'alpha', suggestModel: 'a1', suggestReasoningEffort: 'high' } })
  await h.flush()
  openSection(t('cfg.suggestTitle'), container)

  fireEvent.click(trigger('Alpha One'))
  fireEvent.click(row(t('cfg.suggestModelPick')))
  await h.flush()
  expect(h.writes).toEqual([
    { field: 'suggestProvider', value: 'alpha' },
    { field: 'suggestModel', value: '' },
    { field: 'suggestReasoningEffort', value: '' },
  ])
  expect(trigger(t('cfg.suggestModelPick')).disabled).toBe(false)
})

it('names a provider and model the catalog does not know', async () => {
  const h = harness()
  const { container } = h.draw({ value: { suggestProvider: 'ghost', suggestModel: 'zz' } })
  await h.flush()
  openSection(t('cfg.suggestTitle'), container)

  expect(trigger('ghost').disabled).toBe(false)
  // The unknown id is shown as it is stored, and the model picker cannot be
  // opened: the catalog has no group to list models from.
  expect(trigger('zz').disabled).toBe(true)
  fireEvent.click(trigger('ghost'))
  expect(texts('[role="menuitem"]')).toEqual([t('cfg.suggestModelSession'), 'Alpha', 'Beta'])
  await h.flush()
})

it('names a model the catalog does not know', async () => {
  const h = harness()
  const { container } = h.draw({ value: { suggestProvider: 'alpha', suggestModel: 'zz' } })
  await h.flush()
  openSection(t('cfg.suggestTitle'), container)

  expect(trigger('zz')).toBeTruthy()
  // The unknown model advertises no efforts, so the effort row stays away.
  expect(texts('.gp-cfg__menulabel', container))
    .toEqual([t('cfg.suggestModelLabel'), t('cfg.suggestProviderLabel')])
})

it('names an effort the chosen model does not advertise', async () => {
  const h = harness()
  const { container } = h.draw({ value: { suggestProvider: 'alpha', suggestModel: 'a1', suggestReasoningEffort: 'ultra' } })
  await h.flush()
  openSection(t('cfg.suggestTitle'), container)

  expect(texts('.gp-cfg__menulabel', container)).toContain(t('cfg.suggestEffortLabel'))
  expect(trigger('ultra')).toBeTruthy()
})

it('shows the catalog loading until the host answers', async () => {
  const h = harness()
  const pending = defer<unknown>()
  h.setReply(() => pending.promise)
  const { container } = h.draw()
  openSection(t('cfg.suggestTitle'), container)

  expect(texts('.gp-cfg__rangehint', container)).toContain(t('cfg.suggestModelLoading'))
  expect(trigger(t('cfg.suggestModelSession')).disabled).toBe(true)

  await act(async () => { pending.resolve(catalog({ groups: CATALOG, failures: [] })) })
  await h.flush()
  expect(texts('.gp-cfg__rangehint', container)).not.toContain(t('cfg.suggestModelLoading'))
  expect(trigger(t('cfg.suggestModelSession')).disabled).toBe(false)
})

it('reports a failed catalog with a retry that reads again', async () => {
  const h = harness()
  h.setReply(async () => ({ ok: false, error: { code: 'transport' } }))
  const { container } = h.draw()
  await h.flush()
  openSection(t('cfg.suggestTitle'), container)

  const failure = one<HTMLElement>('.gp-cfg__err[role="alert"]', container)
  expect(failure.textContent).toBe(`${t('cfg.suggestModelFailed')} ${t('cfg.suggestModelRetry')}`)
  const retry = one<HTMLButtonElement>('.gp-cfg__retry', failure)

  h.setReply(async () => catalog({ groups: CATALOG, failures: [] }))
  fireEvent.click(retry)
  expect(h.queries).toHaveLength(2)
  await h.flush()
  expect(maybe('.gp-cfg__retry', container)).toBeNull()
})

it('treats a catalog reply of another kind as a failure', async () => {
  const h = harness()
  h.setReply(async () => ({ ok: true, value: { ok: true, value: { kind: 'branches', branches: [] } } }))
  const { container } = h.draw()
  await h.flush()
  openSection(t('cfg.suggestTitle'), container)

  expect(one<HTMLElement>('.gp-cfg__err[role="alert"]', container).textContent).toBe(`${t('cfg.suggestModelFailed')} ${t('cfg.suggestModelRetry')}`)
})

it('reports a catalog read the transport could not deliver', async () => {
  const h = harness()
  h.setReply(async () => { throw new Error('no connection') })
  const { container } = h.draw()
  await h.flush()
  openSection(t('cfg.suggestTitle'), container)

  expect(one<HTMLElement>('.gp-cfg__err[role="alert"]', container).textContent).toBe(`${t('cfg.suggestModelFailed')} ${t('cfg.suggestModelRetry')}`)
})

it('names the providers whose catalog lookup failed', async () => {
  const h = harness()
  h.setReply(async () => catalog({ groups: CATALOG, failures: [{ id: 'g', name: 'Ghost', message: 'boom' }] }))
  const { container } = h.draw()
  await h.flush()
  openSection(t('cfg.suggestTitle'), container)

  expect(texts('.gp-cfg__rangehint', container)).toContain(`${t('cfg.suggestModelFailed')}: Ghost`)
  expect(maybe('.gp-cfg__err', container)).toBeNull()
})

it('says so when the host reports no models at all', async () => {
  const h = harness()
  h.setReply(async () => catalog({ groups: [], failures: [] }))
  const { container } = h.draw()
  await h.flush()
  openSection(t('cfg.suggestTitle'), container)

  expect(texts('.gp-cfg__rangehint', container)).toContain(t('cfg.suggestModelEmpty'))
})

it('reports a rejected write and falls back to the live value', async () => {
  const h = harness()
  h.setSet(async () => false)
  const { container } = h.draw()
  const flow = switchFor(t('cfg.flowToggle'), container)

  fireEvent.click(flow)
  await h.flush()
  expect(alerts(container)).toEqual([t('cfg.saveFailed')])
  expect(flow.checked).toBe(true)
})

it('reports a write that throws', async () => {
  const h = harness()
  h.setSet(async () => { throw new Error('rejected') })
  const { container } = h.draw()

  fireEvent.click(switchFor(t('cfg.flowToggle'), container))
  await h.flush()
  expect(alerts(container)).toEqual([t('cfg.saveFailed')])
})

it('clears the error once the next write starts', async () => {
  const h = harness()
  h.setSet(async () => false)
  const { container } = h.draw()
  fireEvent.click(switchFor(t('cfg.flowToggle'), container))
  await h.flush()
  expect(alerts(container)).toEqual([t('cfg.saveFailed')])

  h.setSet(async () => true)
  fireEvent.click(switchFor(t('cfg.flowToggle'), container))
  await h.flush()
  expect(alerts(container)).toEqual([])
})

it('disables every control while a write is in flight', async () => {
  const h = harness()
  const pending = defer<boolean>()
  h.setSet(() => pending.promise)
  const { container } = h.draw({ value: { suggestProvider: 'alpha', suggestModel: 'a1' } })
  await h.flush()
  openSection(t('cfg.suggestTitle'), container)

  fireEvent.click(switchFor(t('cfg.flowToggle'), container))
  await h.flush()
  expect([...container.querySelectorAll<HTMLInputElement>('.gp-cfg__switch')].every(el => el.disabled)).toBe(true)
  expect(trigger('Alpha').disabled).toBe(true)
  expect(trigger('Alpha One').disabled).toBe(true)
  expect(one<HTMLInputElement>('#gp-cfg-maxkib', container).disabled).toBe(true)
  expect([...container.querySelectorAll<HTMLButtonElement>('.gp-seg__btn')].every(el => el.disabled)).toBe(true)

  await act(async () => { pending.resolve(true) })
  await h.flush()
  expect([...container.querySelectorAll<HTMLInputElement>('.gp-cfg__switch')].every(el => el.disabled)).toBe(false)
  expect(trigger('Alpha').disabled).toBe(false)
})

it('disables every write control on a read-only snapshot', async () => {
  const h = harness()
  const { container } = h.draw({ writable: false, value: { suggestProvider: 'alpha', suggestModel: 'a1' } })
  await h.flush()
  openSection(t('cfg.suggestTitle'), container)

  expect([...container.querySelectorAll<HTMLInputElement>('.gp-cfg__switch')].every(el => el.disabled)).toBe(true)
  expect(trigger('Alpha').disabled).toBe(true)
  expect(one<HTMLInputElement>('#gp-cfg-maxkib', container).disabled).toBe(true)
  expect([...container.querySelectorAll<HTMLButtonElement>('.gp-seg__btn')].every(el => el.disabled)).toBe(true)
})

it('reads the three workspace states off the stored value', () => {
  const field = t('cfg.cwTitle')
  const off = harness().draw({ value: { codeWorkspace: 'off' } })
  expect(pressed(fieldByTitle(field, off.container))).toEqual([t('cfg.cwOff')])
  expect(maybe('.gp-cfg__textinput', off.container)).toBeNull()
  cleanup()

  const missing = harness().draw()
  expect(pressed(fieldByTitle(field, missing.container))).toEqual([t('cfg.cwOff')])
  cleanup()

  const auto = harness().draw({ value: { codeWorkspace: 'auto' } })
  expect(pressed(fieldByTitle(field, auto.container))).toEqual([t('cfg.cwAuto')])
  cleanup()

  const custom = harness().draw({ value: { codeWorkspace: 'hub.code-workspace' } })
  expect(pressed(fieldByTitle(field, custom.container))).toEqual([t('cfg.cwCustom')])
  expect(one<HTMLInputElement>('.gp-cfg__textinput', custom.container).value).toBe('hub.code-workspace')
})

it('writes the two named workspace modes directly', async () => {
  const h = harness()
  const { container } = h.draw({ value: { codeWorkspace: 'off' } })
  openSection(t('cfg.sectionRepos'), container)
  const field = fieldByTitle(t('cfg.cwTitle'), container)

  fireEvent.click(seg(field, t('cfg.cwOff')))
  await h.flush()
  expect(h.writes).toEqual([])

  fireEvent.click(seg(field, t('cfg.cwAuto')))
  await h.flush()
  expect(h.writes).toEqual([{ field: 'codeWorkspace', value: 'auto' }])
})

it('reveals the name box for a specific file and commits the typed name', async () => {
  const h = harness()
  const { container } = h.draw({ value: { codeWorkspace: 'off' } })
  openSection(t('cfg.sectionRepos'), container)
  const field = fieldByTitle(t('cfg.cwTitle'), container)

  fireEvent.click(seg(field, t('cfg.cwCustom')))
  expect(pressed(field)).toEqual([t('cfg.cwCustom')])
  const box = one<HTMLInputElement>('.gp-cfg__textinput', container)
  expect(box.value).toBe('')
  expect(box.placeholder).toBe(t('cfg.cwNamePlaceholder'))
  expect(h.writes).toEqual([])

  fireEvent.change(box, { target: { value: 'hub.code-workspace' } })
  box.focus()
  fireEvent.keyDown(box, { key: 'Enter' })
  await h.flush()
  expect(h.writes).toEqual([{ field: 'codeWorkspace', value: 'hub.code-workspace' }])
})

it('commits the typed name on blur too', async () => {
  const h = harness()
  const { container } = h.draw({ value: { codeWorkspace: 'hub.code-workspace' } })
  openSection(t('cfg.sectionRepos'), container)
  const box = one<HTMLInputElement>('.gp-cfg__textinput', container)

  fireEvent.change(box, { target: { value: 'other.code-workspace' } })
  leave(box)
  await h.flush()
  expect(h.writes).toEqual([{ field: 'codeWorkspace', value: 'other.code-workspace' }])
})

it('re-selecting the specific-file mode drops the pending draft', () => {
  const h = harness()
  const { container } = h.draw({ value: { codeWorkspace: 'hub.code-workspace' } })
  openSection(t('cfg.sectionRepos'), container)
  const field = fieldByTitle(t('cfg.cwTitle'), container)
  const box = one<HTMLInputElement>('.gp-cfg__textinput', container)

  fireEvent.change(box, { target: { value: 'draft' } })
  expect(box.value).toBe('draft')
  fireEvent.click(seg(field, t('cfg.cwCustom')))
  expect(one<HTMLInputElement>('.gp-cfg__textinput', container).value).toBe('hub.code-workspace')
})

it('refuses a name that is not a workspace file, and clears the refusal on edit', async () => {
  const h = harness()
  const { container } = h.draw({ value: { codeWorkspace: 'off' } })
  openSection(t('cfg.sectionRepos'), container)
  fireEvent.click(seg(fieldByTitle(t('cfg.cwTitle'), container), t('cfg.cwCustom')))
  const box = one<HTMLInputElement>('.gp-cfg__textinput', container)

  fireEvent.change(box, { target: { value: 'notes.txt' } })
  leave(box)
  await h.flush()
  expect(h.writes).toEqual([])
  expect(alerts(container)).toEqual([t('cfg.cwNameInvalid')])
  expect(box.getAttribute('aria-invalid')).toBe('true')
  expect(box.className).toContain('gp-cfg__textinput--err')

  fireEvent.change(box, { target: { value: 'hub.code-workspace' } })
  expect(alerts(container)).toEqual([])
  expect(box.hasAttribute('aria-invalid')).toBe(false)
})

it('closes an empty name box instead of pinning a state that was never written', async () => {
  const h = harness()
  const { container } = h.draw({ value: { codeWorkspace: 'off' } })
  openSection(t('cfg.sectionRepos'), container)
  fireEvent.click(seg(fieldByTitle(t('cfg.cwTitle'), container), t('cfg.cwCustom')))
  const box = one<HTMLInputElement>('.gp-cfg__textinput', container)

  fireEvent.change(box, { target: { value: '   ' } })
  leave(box)
  await h.flush()
  expect(h.writes).toEqual([])
  expect(maybe('.gp-cfg__textinput', container)).toBeNull()
})

it('drops a pending name when another mode is pressed first', async () => {
  const h = harness()
  const { container } = h.draw({ value: { codeWorkspace: 'hub.code-workspace' } })
  openSection(t('cfg.sectionRepos'), container)
  const field = fieldByTitle(t('cfg.cwTitle'), container)
  const box = one<HTMLInputElement>('.gp-cfg__textinput', container)

  fireEvent.change(box, { target: { value: 'other.code-workspace' } })
  // The press is the newer intent: it arrives before the blur and cancels it.
  fireEvent.pointerDown(seg(field, t('cfg.cwOff')))
  leave(box)
  fireEvent.click(seg(field, t('cfg.cwOff')))
  await h.flush()
  expect(h.writes).toEqual([{ field: 'codeWorkspace', value: 'off' }])
})

it('lets a later blur commit once the press ordering has been released', async () => {
  const h = harness()
  const { container } = h.draw({ value: { codeWorkspace: 'hub.code-workspace' } })
  openSection(t('cfg.sectionRepos'), container)
  const field = fieldByTitle(t('cfg.cwTitle'), container)
  const box = one<HTMLInputElement>('.gp-cfg__textinput', container)

  fireEvent.change(box, { target: { value: 'other.code-workspace' } })
  fireEvent.pointerDown(seg(field, t('cfg.cwOff')))
  await h.run(0)
  leave(box)
  await h.flush()
  expect(h.writes).toEqual([{ field: 'codeWorkspace', value: 'other.code-workspace' }])
})

it('holds the workspace write until the mirror agrees, then settles it', async () => {
  const h = harness()
  const { container } = h.draw({ value: { codeWorkspace: 'auto' } })
  openSection(t('cfg.sectionRepos'), container)
  const field = fieldByTitle(t('cfg.cwTitle'), container)

  fireEvent.click(seg(field, t('cfg.cwOff')))
  await h.flush()
  expect(h.writes).toEqual([{ field: 'codeWorkspace', value: 'off' }])
  // Held optimistically: the mirror still says auto.
  expect(pressed(field)).toEqual([t('cfg.cwOff')])

  h.state.value = { codeWorkspace: 'off', suggestPrompt: '', suggestLanguage: 'auto' }
  await h.notify()
  expect(pressed(field)).toEqual([t('cfg.cwOff')])
})

it('drops an unconfirmed workspace write after its bound', async () => {
  const h = harness()
  const { container } = h.draw({ value: { codeWorkspace: 'auto' } })
  openSection(t('cfg.sectionRepos'), container)
  const field = fieldByTitle(t('cfg.cwTitle'), container)

  fireEvent.click(seg(field, t('cfg.cwOff')))
  await h.flush()
  expect(pressed(field)).toEqual([t('cfg.cwOff')])

  await h.run(2000)
  expect(pressed(field)).toEqual([t('cfg.cwAuto')])
})

it('clears a rejected workspace write straight away', async () => {
  const h = harness()
  h.setSet(async () => false)
  const { container } = h.draw({ value: { codeWorkspace: 'auto' } })
  openSection(t('cfg.sectionRepos'), container)
  const field = fieldByTitle(t('cfg.cwTitle'), container)

  fireEvent.click(seg(field, t('cfg.cwOff')))
  await h.flush()
  expect(alerts(container)).toEqual([t('cfg.saveFailed')])
  expect(pressed(field)).toEqual([t('cfg.cwAuto')])
})

it('clears a workspace write that throws', async () => {
  const h = harness()
  h.setSet(async () => { throw new Error('rejected') })
  const { container } = h.draw({ value: { codeWorkspace: 'auto' } })
  openSection(t('cfg.sectionRepos'), container)
  const field = fieldByTitle(t('cfg.cwTitle'), container)

  fireEvent.click(seg(field, t('cfg.cwOff')))
  await h.flush()
  expect(alerts(container)).toEqual([t('cfg.saveFailed')])
  expect(pressed(field)).toEqual([t('cfg.cwAuto')])
})

it('writes the repos-section switches', async () => {
  const h = harness()
  const { container } = h.draw({
    value: { detectCheckouts: false, followSessionCheckout: false, filesFollowRepo: true, collapseReposOnPick: true },
  })
  openSection(t('cfg.sectionRepos'), container)

  const detect = switchFor(t('cfg.detectToggle'), container)
  const follow = switchFor(t('cfg.followSessionToggle'), container)
  const files = switchFor(t('cfg.filesFollowToggle'), container)
  const fold = switchFor(t('cfg.foldOnPickToggle'), container)
  expect([detect.checked, follow.checked, files.checked, fold.checked]).toEqual([false, false, true, true])

  fireEvent.click(detect)
  fireEvent.click(follow)
  fireEvent.click(files)
  fireEvent.click(fold)
  await h.flush()
  expect(h.writes).toEqual([
    { field: 'detectCheckouts', value: true },
    { field: 'followSessionCheckout', value: true },
    { field: 'filesFollowRepo', value: false },
    { field: 'collapseReposOnPick', value: false },
  ])
})

it('defaults the repos switches for a host that stores none of them', () => {
  const h = harness()
  const { container } = h.draw()
  openSection(t('cfg.sectionRepos'), container)

  expect(switchFor(t('cfg.detectToggle'), container).checked).toBe(true)
  expect(switchFor(t('cfg.followSessionToggle'), container).checked).toBe(true)
  expect(switchFor(t('cfg.filesFollowToggle'), container).checked).toBe(false)
  expect(switchFor(t('cfg.foldOnPickToggle'), container).checked).toBe(false)
})

it('leaves an already-loaded catalog alone when the form becomes readable again', async () => {
  const h = harness()
  const { container } = h.draw()
  await h.flush()
  expect(h.queries).toEqual(['model-catalog'])

  // A host that republishes the form re-runs the load effect; the list it
  // already holds is not thrown away and read again for it.
  h.state.status = 'loading'
  await h.notify()
  expect(maybe('.gp-cfg__section', container)).toBeNull()
  h.state.status = 'ready'
  await h.notify()

  expect(h.queries).toEqual(['model-catalog'])
  expect(trigger(t('cfg.suggestModelSession')).disabled).toBe(false)
})

it('reports a route write the host refuses', async () => {
  const h = harness()
  h.setSet(async () => false)
  const { container } = h.draw()
  await h.flush()
  openSection(t('cfg.suggestTitle'), container)

  fireEvent.click(trigger(t('cfg.suggestModelSession')))
  fireEvent.click(row('Alpha'))
  await h.flush()
  expect(alerts(container)).toEqual([t('cfg.saveFailed')])
  // The refused pair is dropped, so the snapshot decides again.
  expect(trigger(t('cfg.suggestModelSession')).disabled).toBe(false)
})

it('reports a route write that throws', async () => {
  const h = harness()
  h.setSet(async () => { throw new Error('rejected') })
  const { container } = h.draw()
  await h.flush()
  openSection(t('cfg.suggestTitle'), container)

  fireEvent.click(trigger(t('cfg.suggestModelSession')))
  fireEvent.click(row('Alpha'))
  await h.flush()
  expect(alerts(container)).toEqual([t('cfg.saveFailed')])
})

it('closes a dropdown on an outside press, on Escape, and on another trigger', async () => {
  const h = harness()
  const { container } = h.draw({ value: { suggestProvider: 'alpha', suggestModel: 'a1', suggestReasoningEffort: 'high' } })
  await h.flush()
  openSection(t('cfg.suggestTitle'), container)

  fireEvent.click(trigger('Alpha'))
  expect(texts('[role="menuitem"]')).toHaveLength(3)
  fireEvent.pointerDown(container)
  expect(maybe('[role="menuitem"]')).toBeNull()

  fireEvent.click(trigger('Alpha One'))
  expect(texts('[role="menuitem"]')).toHaveLength(3)
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(maybe('[role="menuitem"]')).toBeNull()

  fireEvent.click(trigger('High'))
  expect(texts('[role="menuitem"]')).toEqual([t('cfg.suggestEffortUnset'), 'Low', 'High'])
  // Another popup trigger replaces the open list rather than stacking on it.
  fireEvent.click(trigger('Alpha One'))
  expect(texts('[role="menuitem"]')).toEqual([t('cfg.suggestModelPick'), 'Alpha One', 'Alpha Two'])
  expect(trigger('High').getAttribute('aria-expanded')).toBe('false')
  expect(trigger('Alpha One').getAttribute('aria-expanded')).toBe('true')
})

it('turns the model picker off when its own trigger is pressed again', async () => {
  const h = harness()
  const { container } = h.draw({ value: { suggestProvider: 'alpha' } })
  await h.flush()
  openSection(t('cfg.suggestTitle'), container)

  fireEvent.click(trigger(t('cfg.suggestModelPick')))
  expect(texts('[role="menuitem"]')).toHaveLength(3)
  fireEvent.click(trigger(t('cfg.suggestModelPick')))
  expect(maybe('[role="menuitem"]')).toBeNull()
})

it('maps the smaller font step onto -1', async () => {
  const h = harness()
  const { container } = h.draw()
  openSection(t('cfg.sectionView'), container)

  fireEvent.click(seg(fieldByTitle(t('cfg.fontTitle'), container), t('cfg.fontSmaller')))
  await h.flush()
  expect(h.writes).toEqual([{ field: 'fontDelta', value: -1 }])
})

it('leaves a numeric field alone when it is only visited', async () => {
  const h = harness()
  const { container } = h.draw()
  openSection(t('cfg.suggestTitle'), container)
  const input = one<HTMLInputElement>('#gp-cfg-maxkib', container)

  leave(input)
  await h.flush()
  expect(h.writes).toEqual([])
  expect(input.value).toBe(String(SUGGEST_LIMITS.maxBytes.default / 1024))
})

it('commits the other numeric drafts on Enter and ignores any other key', async () => {
  const h = harness()
  const { container } = h.draw()
  openSection(t('cfg.suggestTitle'), container)
  openSection(t('cfg.sectionRepos'), container)

  const drafts = [['gp-cfg-outtok', '1024'], ['gp-cfg-timeout', '45'], ['gp-cfg-repolimit', '60']] as const
  for (const [id, value] of drafts) {
    const input = one<HTMLInputElement>(`#${id}`, container)
    fireEvent.keyDown(input, { key: 'Tab' })
    fireEvent.change(input, { target: { value } })
    input.focus()
    fireEvent.keyDown(input, { key: 'Enter' })
    // Each commit clears `busy` again, so the next field is writable.
    await h.flush()
  }
  expect(h.writes).toEqual([
    { field: 'suggestMaxOutputTokens', value: 1024 },
    { field: 'suggestTimeoutMs', value: 45000 },
    { field: 'repoLimit', value: 60 },
  ])
})

it('never lets a non-numeric draft reach the commit', async () => {
  const h = harness()
  const { container } = h.draw()
  openSection(t('cfg.suggestTitle'), container)
  const input = one<HTMLInputElement>('#gp-cfg-maxkib', container)

  // The number input drops anything that is not a finite float on assignment,
  // so a rejected keystroke arrives as a blank draft.
  fireEvent.change(input, { target: { value: 'abc' } })
  expect(input.value).toBe('')
  fireEvent.change(input, { target: { value: '1e999' } })
  expect(input.value).toBe('')
  leave(input)
  await h.flush()
  expect(h.writes).toEqual([])
})

it('turns down a numeric draft the browser kept although it means nothing', async () => {
  const h = harness()
  const { container } = h.draw()
  openSection(t('cfg.suggestTitle'), container)
  const input = one<HTMLInputElement>('#gp-cfg-maxkib', container)

  // A number field keeps a string whose value overflows to Infinity ("1e999" is
  // a valid floating-point number), which is not a quantity this form may write.
  // jsdom sanitizes that value away on assignment, so the field reports it.
  Object.defineProperty(input, 'value', { configurable: true, get: () => '1e999' })
  fireEvent.change(input)
  expect(h.writes).toEqual([])
  leave(input)
  await h.flush()
  expect(h.writes).toEqual([])

  // The next keystroke is read from the field again.
  Reflect.deleteProperty(input, 'value')
  fireEvent.change(input, { target: { value: '256' } })
  leave(input)
  await h.flush()
  expect(h.writes).toEqual([{ field: 'suggestMaxBytes', value: 256 * 1024 }])
})

it('leaves the stored workspace name alone when the box is only visited', async () => {
  const h = harness()
  const { container } = h.draw({ value: { codeWorkspace: 'hub.code-workspace' } })
  openSection(t('cfg.sectionRepos'), container)
  const box = one<HTMLInputElement>('.gp-cfg__textinput', container)

  fireEvent.keyDown(box, { key: 'Tab' })
  leave(box)
  await h.flush()
  expect(h.writes).toEqual([])
  expect(one<HTMLInputElement>('.gp-cfg__textinput', container).value).toBe('hub.code-workspace')
})

it('reports a catalog reply with no payload as a failure', async () => {
  const h = harness()
  h.setReply(async () => ({ ok: true, value: null }))
  const { container } = h.draw()
  await h.flush()
  openSection(t('cfg.suggestTitle'), container)

  expect(one<HTMLElement>('.gp-cfg__err[role="alert"]', container).textContent)
    .toBe(`${t('cfg.suggestModelFailed')} ${t('cfg.suggestModelRetry')}`)
})

it('ignores a legacy press that reports the appearance already on screen', async () => {
  const h = harness()
  const { container } = h.draw({
    namespaces: [{ ns: CONFIG_NS, schema: declaring('showInputPill', 'placement', 'suggestPrompt') }],
  })
  const legacy = switchFor(t('cfg.markerLegacyToggle'), container)
  expect(legacy.checked).toBe(true)

  // The reported state equals the one the switch displays: there is nothing to
  // write, and the control stays where it was.
  pressReporting(legacy, true)
  await h.flush()
  expect(h.writes).toEqual([])
  expect(legacy.checked).toBe(true)

  pressReporting(legacy, false)
  await h.flush()
  expect(h.writes).toEqual([{ field: 'showInputPill', value: false }])
})
