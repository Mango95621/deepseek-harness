/**
 * The Git tab's composer switch (issue #171; contract in AGENTS.md).
 *
 * The preference is client-only: the panel cannot unmount the platform
 * composer, so the client puts a marker on <html> and the stylesheet hides the
 * seat. These tests pin the field shape (absent means off, only a literal
 * `true` opts in), the settings-mirror read (it must work before any session
 * snapshot), the live follow (one report per real change, stop unsubscribes)
 * and the marker lifecycle. Browser geometry lives in `test/e2e/composer-hide.mjs`.
 */
import { expect, it } from 'vitest'

import {
  HIDE_COMPOSER_ATTR, HIDE_COMPOSER_FIELD, hideComposerFromValue,
  readHideComposerFromConfig, watchHideComposer, applyHideComposerFlag, resyncHideComposerFlag,
} from '../src/client/testkit.ts'
import type { ClientCtx, SettingsNamespaceView } from '../src/client/rpc.ts'
import type { HideComposerHost } from '../src/client/composer-hide.ts'

/** The describe face a stand-in mirror offers the settings reader. */
interface StandInMirror {
  getSnapshot(): { readonly status: string; readonly view?: { readonly namespaces: readonly SettingsNamespaceView[] } | undefined }
  subscribe(listener: () => void): () => void
  ensure(): Promise<void>
}

/** A stand-in mirror that also lets the test publish a new value to its listeners. */
interface PublishingMirror extends StandInMirror {
  readonly listeners: Set<() => void>
  put(next: Record<string, unknown>): void
}

/** A settings mirror over one mutable namespace value. */
function mirrorWith(value: Record<string, unknown> | undefined): PublishingMirror {
  const listeners = new Set<() => void>()
  let current = value
  const mirror = {
    getSnapshot: () => ({
      status: 'ready',
      view: { namespaces: [{ ns: 'dbGitPanel', schema: { dict: { markerStyle: {}, hideComposer: {} } }, value: current }] },
    }),
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    ensure: async () => {},
    listeners,
    put(next: Record<string, unknown>) { current = next; for (const listener of listeners) listener() },
  }
  return mirror
}

/** A client context whose only service is the settings form. */
function ctxWith(mirror: StandInMirror | undefined): ClientCtx {
  return {
    get: (key: string) => key === 'configForms'
      ? { describe: () => mirror }
      : undefined,
    effect: () => {},
    on: () => () => {},
    inject: () => {},
    slots: { inject: () => undefined, register: () => undefined },
    locale: { register: () => undefined, bind: () => () => '' },
  }
}

/** A document stand-in that records the marker writes. */
function docWith(): HideComposerHost & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    documentElement: {
      setAttribute: (name: string, value: string) => { calls.push(`set ${name}=${value}`) },
      removeAttribute: (name: string) => { calls.push(`remove ${name}`) },
    },
  }
}

it('the config field and marker names are the contract', () => {
  expect(HIDE_COMPOSER_FIELD).toBe('hideComposer')
  expect(HIDE_COMPOSER_ATTR).toBe('data-gp-hide-composer')
})

it('only a literal true opts in', () => {
  expect(hideComposerFromValue(true)).toBe(true)
  for (const value of [false, undefined, null, 'true', 1, {}, []]) {
    expect(hideComposerFromValue(value), `${JSON.stringify(value)} is not true`).toBe(false)
  }
})

it('the preference reads from the settings mirror, before any session snapshot', () => {
  expect(readHideComposerFromConfig(ctxWith(undefined)), 'no settings surface means off').toBe(false)
  expect(readHideComposerFromConfig(ctxWith(mirrorWith(undefined))), 'no answer yet means off').toBe(false)
  expect(readHideComposerFromConfig(ctxWith(mirrorWith({ hideComposer: false })))).toBe(false)
  expect(readHideComposerFromConfig(ctxWith(mirrorWith({ hideComposer: true })))).toBe(true)
  expect(readHideComposerFromConfig(ctxWith(mirrorWith({ hideComposer: 'true' })))).toBe(false)
  expect(readHideComposerFromConfig(ctxWith(mirrorWith({ placement: 'tab' }))), 'our namespace without the field').toBe(false)
  const broken: StandInMirror = { getSnapshot: () => { throw new Error('torn down') }, subscribe: () => () => {}, ensure: async () => {} }
  expect(readHideComposerFromConfig(ctxWith(broken)), 'a failing mirror keeps the default').toBe(false)
})

it('following reports each real change once and stops cleanly', async () => {
  const mirror = mirrorWith({ hideComposer: false })
  const ctx = ctxWith(mirror)
  const seen: boolean[] = []
  const stop = watchHideComposer(ctx, (hidden) => { seen.push(hidden) })
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(seen, 'the first answer matches the default').toEqual([])

  mirror.put({ hideComposer: true })
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(seen).toEqual([true])

  mirror.put({ hideComposer: true })
  expect(seen, 'an unchanged value is not a change').toEqual([true])

  mirror.put({ hideComposer: false })
  expect(seen).toEqual([true, false])

  stop()
  const remaining = mirror.listeners.size
  mirror.put({ hideComposer: true })
  expect(seen, 'a stopped follow reports nothing').toEqual([true, false])
  expect(mirror.listeners.size, 'stop unsubscribes from the mirror').toBe(remaining)
})

it('a first answer that arrives late still applies', async () => {
  // The mirror holds no view at apply time; ensure() answers without notifying
  // subscribers, so only the follow-up read can apply it.
  let view: { readonly namespaces: readonly SettingsNamespaceView[] } | undefined
  const listeners = new Set<() => void>()
  const mirror = {
    getSnapshot: () => ({ status: 'ready', view }),
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    ensure: async () => {
      view = { namespaces: [{ ns: 'dbGitPanel', schema: { dict: { markerStyle: {}, hideComposer: {} } }, value: { hideComposer: true } }] }
    },
  }
  const seen: boolean[] = []
  const stop = watchHideComposer(ctxWith(mirror), (hidden) => { seen.push(hidden) })
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(seen, 'the late answer arrives before the first change').toEqual([true])
  stop()
})

it('a reset re-asserts the marker but never clears it without an answer', () => {
  const doc = docWith()
  resyncHideComposerFlag(ctxWith(undefined), doc)
  resyncHideComposerFlag(ctxWith(mirrorWith(undefined)), doc)
  expect(doc.calls, 'a missing answer leaves the marker alone').toEqual([])
  resyncHideComposerFlag(ctxWith(mirrorWith({ hideComposer: true })), doc)
  expect(doc.calls, 'the current answer is re-applied').toEqual([`set ${HIDE_COMPOSER_ATTR}=`])
  resyncHideComposerFlag(ctxWith(mirrorWith({ hideComposer: false })), doc)
  expect(doc.calls, 'an explicit off still clears it').toEqual([`set ${HIDE_COMPOSER_ATTR}=`, `remove ${HIDE_COMPOSER_ATTR}`])
})

it('the document marker is presence-only and clears on teardown', () => {
  const doc = docWith()
  applyHideComposerFlag(doc, true)
  expect(doc.calls, 'presence is the signal; no state string').toEqual([`set ${HIDE_COMPOSER_ATTR}=`])
  applyHideComposerFlag(doc, false)
  expect(doc.calls).toEqual([`set ${HIDE_COMPOSER_ATTR}=`, `remove ${HIDE_COMPOSER_ATTR}`])
  applyHideComposerFlag(undefined, true)
  expect(doc.calls.length, 'a host without a document is a no-op').toEqual(2)
})
