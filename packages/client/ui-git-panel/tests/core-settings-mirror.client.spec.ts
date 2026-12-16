/**
 * The settings mirror reader: this plugin's namespace value as the host's
 * settings service currently holds it, and the follow that reports every
 * answer and every later change.
 *
 * The preference readers (`placement-config.ts`, `composer-hide.ts`) both sit
 * on this module, so what it promises is what they get: a host without a
 * settings surface, a mirror that has not answered yet, a mirror that throws
 * while being read, and a namespace that is not ours must all report "no
 * value" rather than a wrong one — the caller keeps its default. A change
 * reports once per notification even when the value is unchanged, because
 * this reader cannot know which field a caller depends on.
 */
import { expect, it, describe } from 'vitest'

import { readConfigValue, watchConfigValue } from '../src/client/settings-mirror.ts'
import type { ClientCtx, SettingsNamespaceView } from '../src/client/rpc.ts'

/** Our namespace row, as the settings host publishes it. */
function ours(value: unknown): SettingsNamespaceView {
  return { ns: 'dbGitPanel', schema: { dict: { placement: {}, markerStyle: {} } }, value }
}

/** A settings mirror holding one namespace list. */
function mirrorWith(rows: readonly SettingsNamespaceView[]) {
  const listeners = new Set<() => void>()
  let current = rows
  return {
    getSnapshot: () => ({ status: 'ready', view: { namespaces: current } }),
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    ensure: async () => {},
    listeners,
    put(next: readonly SettingsNamespaceView[]) { current = next; for (const listener of listeners) listener() },
  }
}

/** A client context whose only service is the settings form. */
function ctxWith(mirror: unknown): ClientCtx {
  return ctxWithForms({ describe: () => mirror })
}

/** A client context carrying one `configForms` face verbatim. */
function ctxWithForms(forms: unknown): ClientCtx {
  return {
    get: (key: string) => (key === 'configForms' ? forms : undefined),
    effect() {}, on() {}, inject() {},
    slots: { inject() {}, register() {} },
    locale: { register() {}, bind: () => (s: string) => s },
  }
}

/** A context whose service store has been torn down. */
function ctxWithoutForms(): ClientCtx {
  return {
    get: () => undefined, effect() {}, on() {}, inject() {},
    slots: { inject() {}, register() {} },
    locale: { register() {}, bind: () => (s: string) => s },
  }
}

const flush = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0))

describe('readConfigValue', () => {
  it('reports no value where the host has no settings surface', () => {
    expect(readConfigValue(ctxWithoutForms())).toBe(undefined)
  })

  it('reports no value for a service that is not a settings form', () => {
    // The property proxy yields whatever was registered under the name; only a
    // face that can describe itself is usable.
    expect(readConfigValue({ ...ctxWithoutForms(), get: () => ({}) })).toBe(undefined)
  })

  it('reports the value of our own namespace', () => {
    const value = { placement: 'tab', markerStyle: 'dot' }
    expect(readConfigValue(ctxWith(mirrorWith([ours(value)])))).toBe(value)
  })

  it('reports no value before the mirror has answered', () => {
    expect(readConfigValue(ctxWith(mirrorWith([])))).toBe(undefined)
    const noView = { getSnapshot: () => ({ status: 'loading' }), subscribe: () => () => {}, ensure: async () => {} }
    expect(readConfigValue(ctxWith(noView))).toBe(undefined)
  })

  it('reports no value rather than a foreign namespace', () => {
    const other: SettingsNamespaceView = { ns: 'other-plugin', schema: { dict: { position: {} } }, value: { placement: 'sidebar' } }
    expect(readConfigValue(ctxWith(mirrorWith([other])))).toBe(undefined)
  })

  it('reports no value for a namespace entry that carries no usable value', () => {
    expect(readConfigValue(ctxWith(mirrorWith([{ ns: 'dbGitPanel', schema: { dict: { placement: {} } } }])))).toBe(undefined)
    expect(readConfigValue(ctxWith(mirrorWith([ours(null)]))), 'null is not a config object').toBe(undefined)
    expect(readConfigValue(ctxWith(mirrorWith([ours('tab')]))), 'a scalar is not a config object').toBe(undefined)
  })

  it('reports no value when the mirror throws while being read', () => {
    const broken = { getSnapshot: () => { throw new Error('torn down') }, subscribe: () => () => {}, ensure: async () => {} }
    expect(readConfigValue(ctxWith(broken))).toBe(undefined)
  })
})

describe('watchConfigValue', () => {
  it('does nothing where the host has no settings surface', async () => {
    const seen: unknown[] = []
    const stop = watchConfigValue(ctxWithoutForms(), (value) => { seen.push(value) })
    expect(typeof stop, 'the caller still gets a working stop').toBe('function')
    await flush()
    stop()
    expect(seen).toEqual([])
  })

  it('does nothing where the mirror cannot be described', async () => {
    const seen: unknown[] = []
    const stop = watchConfigValue(ctxWithForms({ describe: () => { throw new Error('torn down') } }), (value) => { seen.push(value) })
    stop()
    expect(seen).toEqual([])
  })

  it('reports an answer that arrives only after the first ensure', async () => {
    let rows: readonly SettingsNamespaceView[] = []
    const mirror = {
      getSnapshot: () => (rows.length === 0 ? { status: 'idle' } : { status: 'ready', view: { namespaces: rows } }),
      subscribe: () => () => {},
      ensure: async () => { rows = [ours({ placement: 'tab' })] },
    }
    const seen: unknown[] = []
    const stop = watchConfigValue(ctxWith(mirror), (value) => { seen.push(value) })
    await flush()
    expect(seen).toEqual([{ placement: 'tab' }])
    stop()
  })

  it('reports each notification, including one that leaves the value unchanged', async () => {
    const mirror = mirrorWith([ours({ placement: 'tab' })])
    const seen: unknown[] = []
    const stop = watchConfigValue(ctxWith(mirror), (value) => { seen.push(value) })
    await flush()
    expect(seen, 'the value the mirror already held is reported once').toEqual([{ placement: 'tab' }])
    mirror.put([ours({ placement: 'tab' })])
    expect(seen, 'normalizing and deduping is the preference reader\'s job').toEqual([
      { placement: 'tab' }, { placement: 'tab' },
    ])
    mirror.put([ours({ placement: 'sidebar' })])
    expect(seen.at(-1)).toEqual({ placement: 'sidebar' })
    stop()
  })

  it('reports no value when the mirror answers without our namespace', async () => {
    const mirror = mirrorWith([ours({ placement: 'tab' })])
    const seen: unknown[] = []
    const stop = watchConfigValue(ctxWith(mirror), (value) => { seen.push(value) })
    await flush()
    mirror.put([])
    expect(seen).toEqual([{ placement: 'tab' }, undefined])
    stop()
  })

  it('reports no value for a notification that carries no view at all', async () => {
    // A mirror going back to idle notifies without a view; the caller has to
    // hear "no answer" rather than keep a value the host no longer holds.
    const listeners = new Set<() => void>()
    let answered = true
    const mirror = {
      getSnapshot: () => (answered ? { status: 'ready', view: { namespaces: [ours({ placement: 'tab' })] } } : { status: 'idle' }),
      subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      ensure: async () => {},
    }
    const seen: unknown[] = []
    const stop = watchConfigValue(ctxWith(mirror), (value) => { seen.push(value) })
    await flush()
    answered = false
    for (const listener of listeners) listener()
    expect(seen).toEqual([{ placement: 'tab' }, undefined])
    stop()
  })

  it('survives a mirror that throws while reporting, and one that refuses to subscribe', async () => {
    let reads = 0
    const flaky = {
      getSnapshot: () => { reads += 1; if (reads === 2) throw new Error('torn down'); return { status: 'ready', view: { namespaces: [ours({ placement: 'all' })] } } },
      subscribe: () => { throw new Error('no subscription') },
      ensure: async () => {},
    }
    const seen: unknown[] = []
    const stop = watchConfigValue(ctxWith(flaky), (value) => { seen.push(value) })
    await flush()
    expect(seen, 'a torn-down mirror stops reporting instead of throwing into the caller').toEqual([{ placement: 'all' }])
    stop()
  })

  it('keeps the caller\'s default when the first ensure rejects', async () => {
    const failing = {
      getSnapshot: () => ({ status: 'idle' }),
      subscribe: () => () => {},
      ensure: async () => { throw new Error('no settings host') },
    }
    const seen: unknown[] = []
    const stop = watchConfigValue(ctxWith(failing), (value) => { seen.push(value) })
    await flush()
    expect(seen, 'a refused ensure leaves the caller on its default').toEqual([])
    stop()
  })

  it('stops reporting and unsubscribes once stopped', async () => {
    const mirror = mirrorWith([ours({ placement: 'tab' })])
    const seen: unknown[] = []
    const stop = watchConfigValue(ctxWith(mirror), (value) => { seen.push(value) })
    await flush()
    stop()
    const remaining = mirror.listeners.size
    mirror.put([ours({ placement: 'sidebar' })])
    expect(seen, 'a stopped follow reports nothing').toEqual([{ placement: 'tab' }])
    expect(mirror.listeners.size, 'stop releases the mirror subscription').toBe(remaining)
  })

  it('ignores an answer that lands after stop', async () => {
    // ensure() is a round trip: its reply must not reach a caller that has
    // already moved on.
    let answer: (() => void) | undefined
    const pending = new Promise<void>((resolve) => { answer = resolve })
    let ready = false
    const slow = {
      getSnapshot: () => (ready ? { status: 'ready', view: { namespaces: [ours({ placement: 'tab' })] } } : { status: 'idle' }),
      subscribe: () => () => {},
      ensure: () => pending,
    }
    const seen: unknown[] = []
    const stop = watchConfigValue(ctxWith(slow), (value) => { seen.push(value) })
    stop()
    ready = true
    answer?.()
    await flush()
    expect(seen).toEqual([])
  })
})
