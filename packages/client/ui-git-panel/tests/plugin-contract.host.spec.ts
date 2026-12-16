/**
 * Plugin contract tests for the host half: the module namespace is the object
 * plugin ({ apply, inject, Config, name }) that constructs the service, and the
 * service declares the subprocess/sessions/sessionPersistence injects and
 * carries @Remote markers. The client half's own contract (its namespace
 * exports, inject list and slot registrations) is asserted in
 * `plugin-contract.client.spec.ts`: the two faces are separate programs, so
 * neither file may import the other's sources.
 *
 * The upstream file also asserted the standalone npm bundle (`lib/host/`,
 * `lib/client.js` ModuleLoader registration, install identity, tarball
 * contents). Distribution here is the monorepo's, so those cases have no
 * subject in this package.
 */
import { expect, it } from 'vitest'

import { readFileSync } from 'node:fs'
import * as plugin from '../src/host/index.ts'
import type { RemoteMethod } from '../src/types.ts'

it('host bundle exports the plugin object + GitPanelService', () => {
  expect(typeof plugin.apply, 'the module namespace is the object plugin').toBe('function')
  // Fiber display name: it matches the cordis.patch.yml row id so logs such as
  // "service ... has been registered at <git-panel>" point at the right row.
  expect(plugin.name).toBe('git-panel')
  expect(typeof plugin.GitPanelService, 'the service class is still exported').toBe('function')
  expect(plugin.GitPanelService.name).toBe('GitPanelService')
  expect(plugin.Config !== undefined, 'the plugin object carries the config schema').toBeTruthy()
  for (const dep of ['subprocess', 'sessions', 'sessionPersistence']) {
    expect(plugin.GitPanelService.inject.includes(dep), `static inject must include ${dep}`).toBeTruthy()
    expect(plugin.inject.includes(dep), `plugin inject must include ${dep}`).toBeTruthy()
  }
  // Pure endpoint functions are re-exported for standalone use / testing.
  expect(typeof plugin.runAction).toBe('function')
  expect(typeof plugin.runQuery).toBe('function')
  expect(typeof plugin.snapshotForSession).toBe('function')
  expect(typeof plugin.readVersionInfo).toBe('function')
  expect(typeof plugin.checkLatestVersion).toBe('function')
  expect(typeof plugin.compareVersions).toBe('function')
})

it('hideComposer is declared volatile with an off default', () => {
  // The settings mirror projects only volatile fields, and the client reads
  // this one from the mirror: dropping `.volatile()` (or renaming the key)
  // would hide the switch and the marker with every other test still green.
  const field = plugin.Config.dict!.hideComposer
  expect(field !== undefined, 'the config schema declares hideComposer').toBeTruthy()
  expect(field!.meta.volatile, 'the settings host only projects volatile fields').toBe(true)
  expect(field!.meta.default, 'the switch is off unless the profile opts in').toBe(false)
})

// The host publishes its endpoints through typert's SRC reflection: the Gateway
// reads each method's parameter list out of its source text, so the parameter
// NAMES are the wire argument keys and a signature it cannot derive is refused
// before the body runs (dsh `packages/api/gateway/src/index.ts`,
// `methodParameterNames`). Three ways to break that are invisible to
// TypeScript, and each one breaks every affected endpoint:
//   - renaming a parameter renames the wire key, while the client sends a fixed
//     `{ args: { request } }` payload;
//   - destructuring, a default value or a rest parameter makes the method
//     unbindable;
//   - `signal` must be the final parameter wherever it is accepted.
// Running against the source module still pins the parameter spellings the
// Gateway reads; the shipped bundle must never minify them.
it('host endpoints keep the typert SRC wire contract', () => {
  const EXPECTED: Record<RemoteMethod, readonly string[]> = {
    snapshot: ['request', 'signal'],
    run: ['request', 'signal'],
    query: ['request', 'signal'],
    suggest: ['request', 'signal'],
    version: ['request'],
    openFile: ['request'],
    writeFile: ['request'],
  }
  // The shared constant is the type the client's invoke() accepts, so the two
  // halves cannot list different endpoints.
  expect([...plugin.REMOTE_METHODS], 'REMOTE_METHODS is the single endpoint list').toEqual(Object.keys(EXPECTED))
  const proto = plugin.GitPanelService.prototype
  for (const endpoint of plugin.REMOTE_METHODS) {
    const params = EXPECTED[endpoint]
    const fn = proto[endpoint]
    expect(typeof fn, `${endpoint} must stay a prototype method`).toBe('function')
    const list = /^[^(]*\(([^)]*)\)/.exec(Function.prototype.toString.call(fn))?.[1] ?? ''
    const raws = list.split(',').map(part => part.trim()).filter(Boolean)
    for (const raw of raws) {
      expect(!raw.includes('='), `${endpoint}: '${raw}' must not carry a default (SRC rejects it)`).toBeTruthy()
      expect(!/[{[]/.test(raw), `${endpoint}: '${raw}' must not destructure (SRC rejects it)`).toBeTruthy()
      expect(!raw.startsWith('...'), `${endpoint}: '${raw}' must not be a rest parameter (SRC rejects it)`).toBeTruthy()
    }
    expect(raws, `${endpoint} wire arguments (the client sends { args: { request } })`).toEqual(params)
  }
})

// N15: the config values hard-coded in cordis.patch.yml must match the host's
// DEFAULT_CONFIG, or a default change silently drifts from the shipped row.
it('cordis.patch.yml config matches DEFAULT_CONFIG', () => {
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  const num = (key: string): number => Number(new RegExp(`${key}:\\s*(\\d+)`).exec(patch)?.[1])
  const keys: readonly (keyof typeof plugin.DEFAULT_CONFIG)[] = ['timeoutMs', 'maxBytes', 'maxChanges', 'refreshIntervalMs']
  for (const key of keys) {
    expect(num(key), `${key} in patch must equal DEFAULT_CONFIG`).toBe(plugin.DEFAULT_CONFIG[key])
  }
})
