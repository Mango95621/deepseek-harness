/**
 * The panel's mount: the user's preference, the mounts it asks for, and the
 * reduction to what the host can actually serve.
 *
 * The capability cases matter most: a `sidebar`-only preference on a host
 * without the right sidebar would leave the panel with no entry point at all,
 * so it degrades to `all` rather than to nothing — and the degradation is
 * temporary, because the sidebar may arrive later.
 */
import { expect, it } from 'vitest'

import { normalizePlacement, mountState, resolvePlacement, PLACEMENTS, findNamespace, namespaceDeclares } from '../src/client/testkit.ts'

it('a known placement is kept as it is', () => {
  for (const value of PLACEMENTS) {
    expect(normalizePlacement(value)).toBe(value)
  }
})

it('an unknown or malformed placement falls back to the default', () => {
  expect(normalizePlacement('nowhere')).toBe('all')
  expect(normalizePlacement(undefined)).toBe('all')
  expect(normalizePlacement(null)).toBe('all')
  expect(normalizePlacement(42)).toBe('all')
  expect(normalizePlacement({ placement: 'tab' })).toBe('all')
})

it('the fallback is the caller\'s choice, not always the default', () => {
  expect(normalizePlacement('nowhere', 'tab')).toBe('tab')
  expect(normalizePlacement('nowhere', 'sidebar')).toBe('sidebar')
})

it('each placement asks for its own mount points', () => {
  expect(mountState('all')).toEqual({ tab: true, sidebar: true })
  expect(mountState('tab')).toEqual({ tab: true, sidebar: false })
  expect(mountState('sidebar')).toEqual({ tab: false, sidebar: true })
})

it('a sidebar-only preference degrades to both mounts when the sidebar is absent', () => {
  // Without this, the conversation tab is gone AND the sidebar page type is
  // gone: the panel would have no entry point at all.
  expect(resolvePlacement('sidebar', false)).toBe('all')
})

it('a sidebar-only preference stands where the sidebar is available', () => {
  expect(resolvePlacement('sidebar', true)).toBe('sidebar')
})

it('the other placements are unaffected by the sidebar being absent', () => {
  expect(resolvePlacement('tab', false)).toBe('tab')
  expect(resolvePlacement('tab', true)).toBe('tab')
  expect(resolvePlacement('all', false)).toBe('all')
  expect(resolvePlacement('all', true)).toBe('all')
})

it('the namespace is found by any of our own fields', () => {
  const ns = (fields: Record<string, unknown>) => [{ ns: 'dbGitPanel', schema: { dict: fields } }]
  expect(findNamespace(ns({ markerStyle: {} }))).toBe('dbGitPanel')
  expect(findNamespace(ns({ showInputPill: {} }))).toBe('dbGitPanel')
  expect(findNamespace(ns({ placement: {} }))).toBe('dbGitPanel')
  expect(findNamespace(ns({ showInputPill: {}, placement: {} }))).toBe('dbGitPanel')
  expect(findNamespace(ns({ somethingElse: {} }))).toBe(undefined)
  expect(findNamespace([])).toBe(undefined)
})

it('a field is reported as declared only where the host form carries it', () => {
  // The settings host publishes the volatile projection of our schema: the
  // form's dict is the reliable answer, and the serialized fallback covers the
  // same field when the projection is JSON instead of a dict.
  const current = { dict: { markerStyle: {}, placement: {} } }
  expect(namespaceDeclares(current, 'markerStyle')).toBe(true)
  expect(namespaceDeclares(current, 'showInputPill'), 'a non-volatile field never reaches the form').toBe(false)
  const legacy = { dict: { showInputPill: {}, placement: {} } }
  expect(namespaceDeclares(legacy, 'showInputPill')).toBe(true)
  expect(namespaceDeclares(legacy, 'markerStyle')).toBe(false)
  const serialized = { type: 'object', properties: { markerStyle: {} } }
  expect(namespaceDeclares(serialized, 'markerStyle')).toBe(true)
  expect(namespaceDeclares(undefined, 'markerStyle')).toBe(false)
  // A substring of another name must not count as a declared field.
  expect(namespaceDeclares({ dict: { markerStyleHint: {} } }, 'markerStyle')).toBe(false)
})

it('the namespace is found when the schema is not in dict form', () => {
  // The serialized path may only match a unique field name. Our own schema
  // always declares `markerStyle`, so it is the reliable marker there; the
  // pre-#165 name stays listed for a host that still declares it.
  const rows = [{ ns: 'dbGitPanel', schema: { type: 'object', properties: { markerStyle: {}, placement: {} } } }]
  expect(findNamespace(rows)).toBe('dbGitPanel')
  const legacy = [{ ns: 'dbGitPanel', schema: { type: 'object', properties: { showInputPill: {}, placement: {} } } }]
  expect(findNamespace(legacy)).toBe('dbGitPanel')
})

it('a foreign schema that merely mentions placement is not mistaken for ours', () => {
  // `placement` is a common settings word: a substring match on it would bind
  // this form to another plugin's namespace, then read its values and write
  // ours into it. Only the unique field name may match on the serialized path.
  const rows = [
    { ns: 'other-plugin', schema: { type: 'object', dict: { position: {} }, title: 'Cursor placement for the widget' } },
    { ns: 'dbGitPanel', schema: { dict: { showInputPill: {}, placement: {} } } },
  ]
  expect(findNamespace(rows)).toBe('dbGitPanel')
})
