/**
 * Plugin contract tests for the client half: the module namespace exports
 * { apply, inject, name }, inject declares only the services apply() uses, and
 * apply() registers the conversation.view panel and the conversation.input.left
 * marker. The host half's own contract is asserted in
 * `plugin-contract.host.spec.ts`: the two faces are separate programs, so
 * neither file may import the other's sources.
 */
import { expect, it } from 'vitest'

import { readFileSync, readdirSync } from 'node:fs'
import * as client from '../src/client/index.ts'
import { NS } from '../src/client/namespace.ts'
import type { ClientCtx } from '../src/client/rpc.ts'

it('client namespace is the host service key', () => {
  // The service key lives inline in src/host/index.ts, which registers it with
  // `super(ctx, 'dbGitPanel')`; this half cannot import that module, and
  // mount-idempotency.host.spec.ts asserts the registered key there, so the
  // two halves meet on this literal.
  expect(NS, 'the client namespace is the host service key').toBe('dbGitPanel')
})

it('client factory returns a plugin with apply + inject', () => {
  expect(typeof client.apply).toBe('function')
  expect(Array.isArray(client.inject)).toBeTruthy()
  // inject declares exactly the services apply() consumes — no more, no less.
  expect([...client.inject].sort()).toEqual(['connection', 'locale', 'slots'])
})

it('apply registers the conversation.view panel and input.left marker', () => {
  const registered: unknown[] = []
  const namespaces: string[] = []
  const ctx: ClientCtx = {
    get: () => undefined,
    effect: (cb) => { try { cb() } catch (_error) { /* ignore */ } },
    on: () => () => {},
    inject: (_deps, cb) => cb(ctx),
    slots: {
      inject: (_name, provider) => provider(),
      register: (reg) => { registered.push(reg.name); return () => {} },
    },
    locale: { register: (ns) => { namespaces.push(ns); return () => {} }, bind: () => k => k },
  }
  client.apply(ctx)
  expect(registered.includes('conversation.view'), 'panel slot registered').toBeTruthy()
  expect(registered.includes('conversation.input.left'), 'marker slot registered').toBeTruthy()
  // The two halves meet on one name: the client registers its dictionaries
  // (and prefixes every RPC endpoint) with the host's service key.
  expect([...new Set(namespaces)], 'client namespace equals the host service key').toEqual([NS])
})

it('the detail documents load their images from absolute URLs', () => {
  // The plugin page renders README images from inside the package or from an
  // http(s) URL only; docs/ assets do not ship, so a relative image never loads.
  const pkg: { readonly files: readonly string[] } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const details = readdirSync(new URL('../docs/details/', import.meta.url)).filter(f => f.endsWith('.md'))
  for (const doc of ['README.md', 'README.zh.md', ...details.map(f => `docs/details/${f}`)]) {
    const text = readFileSync(new URL(`../${doc}`, import.meta.url), 'utf8')
    const images = [...text.matchAll(/!\[[^\]]*\]\(([^)\s]+)/g)].map(m => m[1]!)
    for (const src of images) {
      const shipped = pkg.files.some(entry => src === entry || src.startsWith(entry.replace(/\/?$/, '/')))
      expect(/^https:\/\//.test(src) || shipped, `${doc}: ${src} must be an https URL or a shipped file`).toBeTruthy()
    }
  }
})
