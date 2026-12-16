/**
 * Mounting the host half twice must not fail an entry.
 *
 * A profile can compose the same package under two entries (a diagnostic row
 * beside the real one, or a copied row). Cordis service keys are global, so the
 * second activation would throw "service ... has been registered" and leave that
 * entry's fiber failed (the rest of the tree, and the first entry, keep running).
 * The guard in the plugin object keeps the second mount inert and says so once.
 *
 * The guard is deliberately not a module-level flag: the service belongs to the
 * applying fiber, so disposal followed by a config-driven remount must register
 * a fresh instance. These tests pin both halves — including the two windows
 * where the provider is not yet active — with a real Cordis context.
 */
import { expect, it } from 'vitest'

import { Context } from '@deepseek-ai/cordis'
import type { Message } from '@deepseek-ai/cordis'
import * as plugin from '../src/host/index.ts'
import type { GitPanelConfig } from '../src/host/core.ts'

const { normalizeConfig } = plugin

/**
 * The cordis service key. `src/host/index.ts` keeps it inline, and the client's
 * `NS` is documented to equal it; the plugin object's own `name` is the row id.
 */
const SERVICE_KEY = 'dbGitPanel'

/** Minimal live services the plugin injects; mounting must not touch them. */
const STUBS = {
  subprocess: {
    spawn() {
      throw new Error('mount must not spawn a process')
    },
  },
  sessions: { get: () => undefined },
  sessionPersistence: { stat: async () => undefined },
}

function createRoot (): Context {
  const ctx = new Context()
  for (const [name, value] of Object.entries(STUBS)) ctx.provide(name, value)
  return ctx
}

/**
 * Collect every structured log message the context emits. The default logger
 * level hides `warn`, so this exporter raises its own threshold to `debug`
 * (cordis levels: error 0 / info 1 / warn 2 / debug 3).
 */
function capture (ctx: Context): Message[] {
  const messages: Message[] = []
  ctx.logger.exporter({ levels: { default: 3 }, export: (message: Message) => { messages.push(message) } })
  return messages
}

function errorsOf (messages: Message[]): string[] {
  return messages.filter(m => m.type === 'error').map(m => String(m.args[0]))
}

/**
 * The mount's resolved config, read back through the service instance.
 *
 * `rawConfig` is a TS-private field on purpose: the runtime value is the only
 * observable config source, and the test is checking what the plugin resolved,
 * not the schema. Reading it here is a test-only affordance.
 */
function configOf (ctx: Context): GitPanelConfig {
  const service = ctx.get(SERVICE_KEY)
  if (service === undefined) throw new Error('the mount registers the service')
  return normalizeConfig(service.rawConfig)
}

it('a second mount of the same module leaves the first service in place', async () => {
  const ctx = createRoot()
  const messages = capture(ctx)

  const first = ctx.plugin(plugin, { markerStyle: 'pill' })
  await first
  expect(configOf(ctx).markerStyle, 'the first mount registers the service').toBe('pill')
  expect(ctx.get(SERVICE_KEY).typertRemote.namespace, 'the wire namespace follows the service key').toBe(SERVICE_KEY)

  const second = ctx.plugin(plugin, { markerStyle: 'off' })
  await second

  expect(configOf(ctx).markerStyle, 'the second mount does not replace the instance').toBe('pill')
  expect(errorsOf(messages), 'no activation error reaches the tree').toEqual([])
  const warns = messages.filter(m => m.type === 'warn')
  expect(warns.length, 'the skipped mount is reported once').toBe(1)
  expect(String(warns[0]!.args[0])).toMatch(/already registered/)
  expect(warns[0]!.args.join(' '), 'the report names the service key').toContain(SERVICE_KEY)
})

it('a second copy of the module is guarded too', async () => {
  // Two entry rows can resolve to two module instances; their apply functions
  // differ, so the plugin registry does not deduplicate them for us.
  const copy = { ...plugin, apply: (ctx: Context, config: unknown) => plugin.apply(ctx, config) }
  const ctx = createRoot()
  const messages = capture(ctx)

  const first = ctx.plugin(plugin, { markerStyle: 'pill' })
  await first

  const second = ctx.plugin(copy, { markerStyle: 'off' })
  await second

  expect(configOf(ctx).markerStyle).toBe('pill')
  expect(errorsOf(messages)).toEqual([])
  expect(messages.filter(m => m.type === 'warn').length).toBe(1)
})

it('a config edit restarts the same fiber and re-registers the service', async () => {
  // A non-volatile config change restarts the fiber: the running service is
  // disposed and the plugin re-applies in place. The guard must not mistake
  // that transient absence for another owner. (Volatile fields skip the
  // restart in the loader; this pins the cordis restart path itself.)
  const ctx = createRoot()
  const fiber = ctx.plugin(plugin, { markerStyle: 'pill' })
  await fiber
  fiber.update({ markerStyle: 'off' })
  await fiber.await()
  expect(configOf(ctx).markerStyle).toBe('off')
})

it('the guard does not outlive the fiber: a remount registers a fresh service', async () => {
  const ctx = createRoot()

  const fiber = ctx.plugin(plugin, { markerStyle: 'pill' })
  await fiber
  expect(ctx.get(SERVICE_KEY)).toBeTruthy()

  await fiber.dispose()
  expect(ctx.get(SERVICE_KEY), 'disposal unregisters the service').toBe(undefined)

  const again = ctx.plugin(plugin, { markerStyle: 'off' })
  await again
  expect(configOf(ctx).markerStyle, 'a config-driven remount is not mistaken for a duplicate').toBe('off')

  await again.dispose()
})

it('mounts issued before either settles do not race the registration', async () => {
  // The loader mounts entries concurrently: both fibers activate in adjacent
  // microtasks, and the first registrant is still state 1 while the second
  // applies. A strict lookup would miss the taken key and the second provide
  // would throw "already registered".
  const ctx = createRoot()
  const messages = capture(ctx)

  const first = ctx.plugin(plugin, { markerStyle: 'pill' })
  const second = ctx.plugin(plugin, { markerStyle: 'off' })
  await Promise.allSettled([first, second])

  expect(ctx.get(SERVICE_KEY), 'one mount owns the service').toBeTruthy()
  expect(errorsOf(messages), 'neither mount fails').toEqual([])
  expect(messages.filter(m => m.type === 'warn').length, 'the loser reports once').toBe(1)

  await Promise.allSettled([first.dispose(), second.dispose()])
})

it('a provider restart reloads both mounts without an error', async () => {
  // Every dependent reloads in one batch when an injected provider restarts.
  // Both mounts re-apply; the guard must let exactly one through.
  const ctx = new Context()
  const messages = capture(ctx)
  const deps = {
    name: 'test-deps',
    apply (c: Context) {
      for (const [name, value] of Object.entries(STUBS)) c.provide(name, value)
    },
  }
  const depsFiber = ctx.plugin(deps)
  await depsFiber

  const first = ctx.plugin(plugin, { markerStyle: 'pill' })
  await first
  const second = ctx.plugin(plugin, { markerStyle: 'off' })
  await second
  messages.length = 0

  depsFiber.update({})
  await new Promise(resolve => setTimeout(resolve, 50))

  expect(ctx.get(SERVICE_KEY), 'the service survives the provider restart').toBeTruthy()
  expect(errorsOf(messages), 'no duplicate-registration error').toEqual([])
  expect(messages.filter(m => m.type === 'warn').length, 'the inert mount reports once').toBe(1)

  await Promise.allSettled([first.dispose(), second.dispose(), depsFiber.dispose()])
})
