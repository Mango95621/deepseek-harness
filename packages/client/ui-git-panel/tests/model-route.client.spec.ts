/**
 * Model cascade invariants (issue #54 follow-up review): which selection
 * survives a provider / model switch. The one hard error these guard is an
 * effort a model does not advertise reaching `GenerateOptions.reasoningEffort`,
 * so every step drops stale halves the same way.
 */
import { expect, it } from 'vitest'

import { modelForProvider, effortForModel } from '../src/client/testkit.ts'

/** Two providers sharing the same model id with disjoint effort sets, plus a
 * provider whose copy of the model exposes no efforts at all. */
const catalog = [
  {
    id: 'a', name: 'A', models: [
      { id: 'shared', name: 'Shared' },
      { id: 'asonly', name: 'A-Only', reasoning: { efforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }] } },
    ],
  },
  {
    id: 'b', name: 'B', models: [
      { id: 'shared', name: 'Shared', reasoning: { efforts: [{ id: 'minimal', name: 'minimal' }, { id: 'medium', name: 'medium' }] } },
    ],
  },
  { id: 'bare', name: 'Bare', models: [{ id: 'plain', name: 'Plain' }] },
]

it('modelForProvider keeps a model the new provider also advertises', () => {
  expect(modelForProvider(catalog, 'b', 'shared')).toBe('shared')
})

it('modelForProvider drops a model unknown to the new provider', () => {
  expect(modelForProvider(catalog, 'b', 'asonly')).toBe('')
})

it('modelForProvider clears with the session-default (empty) provider', () => {
  expect(modelForProvider(catalog, '', 'shared')).toBe('')
})

it('modelForProvider handles an unknown provider defensively', () => {
  expect(modelForProvider(catalog, 'missing', 'shared')).toBe('')
})

it('effortForModel keeps an effort the model still advertises', () => {
  expect(effortForModel(catalog, 'a', 'asonly', 'high')).toBe('high')
})

it('effortForModel drops an effort the new model does not advertise (same model id, other provider)', () => {
  // Provider A's 'high' must not ride along when the shared model lands on B.
  expect(effortForModel(catalog, 'b', 'shared', 'high')).toBe('')
  expect(effortForModel(catalog, 'a', 'asonly', 'minimal')).toBe('')
})

it('effortForModel drops any effort on a model without efforts entry', () => {
  expect(effortForModel(catalog, 'bare', 'plain', 'high')).toBe('')
})

it('effortForModel clears without a model', () => {
  expect(effortForModel(catalog, 'a', '', 'high')).toBe('')
  expect(effortForModel(catalog, 'missing', 'asonly', 'high')).toBe('')
})
