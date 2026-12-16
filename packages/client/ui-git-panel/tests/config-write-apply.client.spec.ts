/**
 * Writing one volatile config field from outside the detail-page form.
 *
 * The wide-layout font stepper and the flow toggle share one write path with
 * the settings form, so this module owns the two rules that path has to keep:
 * which settings namespace is ours (a marker field, or an old host's schema
 * text — never a common word like `placement` mentioned by another plugin), and
 * what a successful write does to the panel (a resync now, and a second one a
 * second later for the settings service handing the value on to the panel host).
 */
import { expect, onTestFinished, it, vi } from 'vitest'

import {
  applyVolatileField, findNamespace, hasConfigForms, namespaceDeclares, resyncAfterWrite, writePanelConfigField,
} from '../src/client/config-write.ts'
import { bindContext, controllerFor, disposeAll } from '../src/client/hookkit.ts'
import type { ClientCtx, ConfigFormsFace, SettingsNamespaceView } from '../src/client/rpc.ts'

/** A mirror over namespace rows: records what was asked and what was written. */
function formsFace(rows: readonly SettingsNamespaceView[], answer = true): ConfigFormsFace & {
  readonly writes: [string, unknown][]
  readonly ensured: number
} {
  const writes: [string, unknown][] = []
  let ensured = 0
  return {
    writes,
    get ensured() { return ensured },
    describe: () => ({
      getSnapshot: () => ({ status: 'ready', view: { namespaces: rows } }),
      subscribe: () => () => {},
      ensure: async () => { ensured += 1 },
    }),
    get: (entryId: string) => ({
      getSnapshot: () => ({ status: 'ready', revision: 1, writable: true }),
      subscribe: () => () => {},
      // The entry id is part of the record: a write into another plugin's
      // namespace is a different fact from a write into ours.
      set: async (field: string, value: unknown) => { writes.push([`${entryId}.${field}`, value]); return answer },
    }),
  }
}

const OUR_ROW: SettingsNamespaceView = { ns: 'dbGitPanel', schema: { dict: { markerStyle: {}, fontDelta: {} } }, value: {} }

/** A client context whose only service is the settings form face. */
function ctxWith(services: Record<string, unknown>): ClientCtx {
  return {
    get: (key: string) => services[key],
    effect: () => {},
    on: () => () => {},
    inject: () => {},
    slots: { inject: () => undefined, register: () => undefined },
    locale: { register: () => undefined, bind: () => () => '' },
  }
}

it('our namespace is found by a marker field, and only by its exact text on an old host', () => {
  expect(findNamespace([OUR_ROW])).toBe('dbGitPanel')
  expect(findNamespace([{ ns: 'pre165', schema: { dict: { showInputPill: {} } } }]), 'the field before #165').toBe('pre165')
  expect(findNamespace([{ ns: 'placed', schema: { dict: { placement: {} } } }])).toBe('placed')
  expect(findNamespace([
    { ns: 'someone-else', schema: { dict: { fontSize: {} } } },
    { ns: 'mentioned', schema: { description: 'an old host that only names markerStyle here' } },
  ]), 'the substring fallback accepts our unique field names').toBe('mentioned')
  expect(findNamespace([{ ns: 'show', schema: { description: 'hideComposer and showInputPill' } }])).toBe('show')
  expect(findNamespace([])).toBe(undefined)
  expect(findNamespace([{ ns: 'plain', schema: {} }])).toBe(undefined)
  expect(findNamespace([{ ns: 'nulled', schema: null }])).toBe(undefined)
  expect(findNamespace([{ ns: 'nested', schema: { dict: { placementOther: {} }, description: 'font' } }])).toBe(undefined)
})

it('a namespace declares a field through its dict or through the serialized schema', () => {
  expect(namespaceDeclares({ dict: { markerStyle: {} } }, 'markerStyle')).toBe(true)
  expect(namespaceDeclares({ dict: { markerStyle: {} } }, 'hideComposer')).toBe(false)
  expect(namespaceDeclares({ properties: { hideComposer: true } }, 'hideComposer')).toBe(true)
  expect(namespaceDeclares(undefined, 'markerStyle'), 'a host that never answered declares nothing').toBe(false)
  expect(namespaceDeclares(null, 'placement')).toBe(false)
})

it('a write that is accepted reports success; a host with no answer or no namespace refuses', async () => {
  const accepted = formsFace([OUR_ROW])
  expect(await applyVolatileField(accepted, 'fontDelta', 2)).toBe(true)
  expect(accepted.writes, 'the write goes to the namespace the marker identified').toEqual([['dbGitPanel.fontDelta', 2]])

  const refused = formsFace([OUR_ROW], false)
  expect(await applyVolatileField(refused, 'fontDelta', 2), 'the settings service said no').toBe(false)
  expect(refused.writes, 'it was still asked').toEqual([['dbGitPanel.fontDelta', 2]])

  const unresolved = formsFace([])
  expect(await applyVolatileField(unresolved, 'fontDelta', 2), 'our namespace is not in the schema').toBe(false)
  expect(unresolved.writes).toEqual([])
})

it('a mirror that has no view yet refuses instead of writing blind', async () => {
  const forms: ConfigFormsFace = {
    describe: () => ({ getSnapshot: () => ({ status: 'loading' }), subscribe: () => () => {}, ensure: async () => {} }),
    get: () => expect.fail('no namespace can be resolved from an absent view'),
  }
  expect(await applyVolatileField(forms, 'fontDelta', 2)).toBe(false)
})

it('writing through the context needs the settings service, and survives a mirror that throws', async () => {
  expect(hasConfigForms(ctxWith({}))).toBe(false)
  expect(hasConfigForms(ctxWith({ configForms: { describe: () => ({}) } }))).toBe(true)
  expect(await writePanelConfigField(ctxWith({}), 'fontDelta', 1), 'no settings surface').toBe(false)

  const forms = formsFace([OUR_ROW])
  expect(await writePanelConfigField(ctxWith({ configForms: forms }), 'fontDelta', 1)).toBe(true)
  expect(forms.writes).toEqual([['dbGitPanel.fontDelta', 1]])

  const broken: ConfigFormsFace = { describe: () => { throw new Error('torn down') }, get: () => expect.fail('never asked') }
  expect(await writePanelConfigField(ctxWith({ configForms: broken }), 'fontDelta', 1), 'a torn-down mirror is not a panel failure').toBe(false)
})

const drain = async (): Promise<void> => { for (let i = 0; i < 20; i++) await Promise.resolve() }

/** One sample per snapshot call, so a resync is observable as another call. */
function countSamples(): { get calls(): number } {
  let calls = 0
  bindContext(ctxWith({
    connection: {
      rpc: {
        call: async () => {
          calls += 1
          return { ok: true, value: { ok: true, value: {
            root: '/fixture', checkedAt: calls, stateFingerprint: 'same', refreshIntervalMs: 300_000, changes: [],
          } } }
        },
      },
    },
  }))
  return { get calls() { return calls } }
}

it('a successful write pulls a fresh sample now and again once the host catches up', async () => {
  disposeAll()
  vi.useFakeTimers({ toFake: ['setTimeout'] })
  onTestFinished(() => { disposeAll(); vi.useRealTimers() })
  const samples = countSamples()
  const controller = controllerFor('cfg-write')
  controller.subscribe(() => {})
  controller.ensure()
  await drain()
  expect(samples.calls).toBe(1)

  expect(await applyVolatileField(formsFace([OUR_ROW]), 'fontDelta', 4)).toBe(true)
  await drain()
  expect(samples.calls, 'the panel reflects the write without waiting for the next poll').toBe(2)

  vi.advanceTimersByTime(1_000)
  await drain()
  expect(samples.calls, 'the second pull covers the settings service handing the value on').toBe(3)

  vi.advanceTimersByTime(1_000)
  await drain()
  expect(samples.calls, 'two pulls, not a repeating timer').toBe(3)
})

it('a refused write leaves the panel on the sample it already has', async () => {
  disposeAll()
  vi.useFakeTimers({ toFake: ['setTimeout'] })
  onTestFinished(() => { disposeAll(); vi.useRealTimers() })
  const samples = countSamples()
  const controller = controllerFor('cfg-refused')
  controller.subscribe(() => {})
  controller.ensure()
  await drain()
  expect(samples.calls).toBe(1)

  expect(await applyVolatileField(formsFace([OUR_ROW], false), 'fontDelta', 4)).toBe(false)
  await drain()
  vi.advanceTimersByTime(1_000)
  await drain()
  expect(samples.calls, 'nothing changed, so nothing is pulled').toBe(1)
})

it('an explicit resync pull re-reads the panel state immediately', async () => {
  disposeAll()
  vi.useFakeTimers({ toFake: ['setTimeout'] })
  onTestFinished(() => { disposeAll(); vi.useRealTimers() })
  const samples = countSamples()
  const controller = controllerFor('cfg-resync')
  controller.subscribe(() => {})
  controller.ensure()
  await drain()
  resyncAfterWrite()
  await drain()
  expect(samples.calls).toBe(2)
  vi.advanceTimersByTime(1_000)
  await drain()
  expect(samples.calls).toBe(3)
})
