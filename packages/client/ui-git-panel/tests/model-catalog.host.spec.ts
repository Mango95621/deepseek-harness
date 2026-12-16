/**
 * model-catalog query (issue #54): aggregates ctx.llm providers / models /
 * reasoning metadata for the plugin config form. Every failure is isolated —
 * one broken adapter must never blank the whole catalog.
 */
import { expect, it } from 'vitest'

import { runQuery, DEFAULT_CONFIG } from '../src/host/index.ts'
import type { SnapshotDeps } from '../src/host/core.ts'
import type { LlmFace } from '../src/host/llm-face.ts'
import { succeeded } from './result-helpers.ts'
import type { GitQueryRequest, GitQueryResponse, GitQueryResult, SuggestCatalogGroup, SuggestCatalogModel } from '../src/types.ts'

/** The `model-catalog` member of a query result — this suite's only query kind. */
type CatalogResult = Extract<GitQueryResult, { kind: 'model-catalog' }>

/** The catalog a query returned, once its own success assertion has run. */
function catalogOf (res: GitQueryResponse): CatalogResult {
  const value = succeeded(res).value
  if (value.kind !== 'model-catalog') throw new Error(`expected a model-catalog result, got ${value.kind}`)
  return value
}

/** The provider group with this id, over the order the host reported. */
function groupOf (value: CatalogResult, id: string): SuggestCatalogGroup {
  const found = value.groups.find(g => g.id === id)
  if (found === undefined) throw new Error(`expected the ${id} provider group`)
  return found
}

/** The one group the catalog listed. */
function singleGroup (value: CatalogResult): SuggestCatalogGroup {
  const found = value.groups[0]
  if (found === undefined) throw new Error('expected one provider group')
  return found
}

/** The one model the group listed. */
function singleModel (group: SuggestCatalogGroup): SuggestCatalogModel {
  const found = group.models[0]
  if (found === undefined) throw new Error('expected one model')
  return found
}

/** The model with this id inside one group. */
function modelOf (group: SuggestCatalogGroup, id: string): SuggestCatalogModel {
  const found = group.models.find(m => m.id === id)
  if (found === undefined) throw new Error(`expected the ${id} model`)
  return found
}

/** The model's reasoning metadata; the case here asserts the adapter advertised it. */
function reasoningOf (model: SuggestCatalogModel): NonNullable<SuggestCatalogModel['reasoning']> {
  const reasoning = model.reasoning
  if (reasoning === undefined) throw new Error(`expected reasoning metadata on ${model.id}`)
  return reasoning
}

/** Read a key the wire type does not declare: the case here proves an adapter's
 * extra field is not propagated onto the catalog model. */
function undeclared (value: object, key: string): unknown {
  return Object.entries(value).find(([name]) => name === key)?.[1]
}

/** The llm members the catalog reads; the host face's `stream` is never opened. */
type CatalogLlm = Omit<LlmFace, 'stream'>

/** SnapshotDeps slice for a pure host-level query (no git, no workspace). */
function depsWithLlm (llm: CatalogLlm | undefined): SnapshotDeps {
  const unused = (): never => { throw new Error('model-catalog must not touch the filesystem') }
  const stream: LlmFace['stream'] = () => { throw new Error('model-catalog must not open a model stream') }
  return {
    run: { run: async () => { throw new Error('git must not run for model-catalog') } },
    fs: {
      realpath: unused, stat: unused, lstat: unused, readFile: unused, symlinkTarget: unused,
      readdir: unused, remove: unused, writeExclusive: unused, rename: unused, unlink: unused, writable: unused,
    },
    sessions: { liveCwd: () => undefined, persistedMeta: async () => undefined },
    getLlm: () => llm === undefined ? undefined : { ...llm, stream },
  }
}

function catalogQuery (): GitQueryRequest {
  return { sessionId: '', query: { kind: 'model-catalog' } }
}

it('no llm service yields an empty catalog, not an error', async () => {
  const res = await runQuery({ ...depsWithLlm(undefined), getLlm: () => undefined }, DEFAULT_CONFIG, catalogQuery())
  expect(res.ok).toBe(true)
  const value = catalogOf(res)
  expect(value.kind).toBe('model-catalog')
  expect(value.groups).toEqual([])
  expect(value.failures).toEqual([])
})

it('aggregates providers, models and reasoning efforts', async () => {
  const llm = {
    listProviders: () => [
      { id: 'p1', name: 'Provider One' },
      { id: 'p2', name: 'Provider Two' },
    ],
    async listModels (provider: string) {
      if (provider === 'p1') return [{ id: 'm1', name: 'Model One' }, { id: 'm2', name: 'Model Two' }]
      return [{ id: 'm3', name: 'Model Three' }]
    },
    async resolveModelInfo (provider: string, model: string) {
      if (provider === 'p1' && model === 'm2') {
        return { reasoning: { efforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }], defaultEffort: 'low' } }
      }
      return {}
    },
  }
  const res = await runQuery(depsWithLlm(llm), DEFAULT_CONFIG, catalogQuery())
  expect(res.ok).toBe(true)
  const value = catalogOf(res)
  expect(value.groups.length).toBe(2)
  const p1 = groupOf(value, 'p1')
  expect(p1.name).toBe('Provider One')
  expect(p1.models.length).toBe(2)
  const m2 = modelOf(p1, 'm2')
  expect(reasoningOf(m2).efforts.map(e => e.id)).toEqual(['low', 'high'])
  // The adapter's defaultEffort is not propagated: the wire type carries only
  // the effort ids the form renders.
  expect(undeclared(reasoningOf(m2), 'defaultEffort')).toBe(undefined)
  // A model without metadata has no reasoning key.
  const m1 = modelOf(p1, 'm1')
  expect(m1.reasoning).toBe(undefined)
})

it('parallel aggregation keeps provider input order regardless of completion order', async () => {
  const llm = {
    listProviders: () => [{ id: 'slow' }, { id: 'fast' }],
    async listModels (provider: string) {
      // 'slow' resolves last: output order must follow the input, not completion.
      if (provider === 'slow') await new Promise(resolve => setTimeout(resolve, 30))
      return [{ id: 'm', name: 'M' }]
    },
    resolveModelInfo: async () => ({}),
  }
  const res = await runQuery(depsWithLlm(llm), DEFAULT_CONFIG, catalogQuery())
  expect(res.ok).toBe(true)
  const value = catalogOf(res)
  expect(value.groups.map(g => g.id)).toEqual(['slow', 'fast'])
})

it('a failing provider is isolated into failures; others still load', async () => {
  const llm = {
    listProviders: () => [{ id: 'bad' }, { id: 'good' }],
    async listModels (provider: string) {
      if (provider === 'bad') throw new Error('adapter offline')
      return [{ id: 'm', name: 'M' }]
    },
    resolveModelInfo: async () => ({}),
  }
  const res = await runQuery(depsWithLlm(llm), DEFAULT_CONFIG, catalogQuery())
  expect(res.ok).toBe(true)
  const value = catalogOf(res)
  expect(value.groups.length).toBe(1)
  expect(value.groups[0]!.id).toBe('good')
  expect(value.failures.length).toBe(1)
  expect(value.failures[0]!.id).toBe('bad')
  expect(value.failures[0]!.message).toMatch(/adapter offline/)
})

it('a provider that lists zero models is dropped from groups', async () => {
  const llm = {
    listProviders: () => [{ id: 'empty' }, { id: 'full' }],
    async listModels (provider: string) {
      return provider === 'empty' ? [] : [{ id: 'm', name: 'M' }]
    },
    resolveModelInfo: async () => ({}),
  }
  const res = await runQuery(depsWithLlm(llm), DEFAULT_CONFIG, catalogQuery())
  const value = catalogOf(res)
  expect(value.groups.length).toBe(1)
  expect(value.groups[0]!.id).toBe('full')
  expect(value.failures.length).toBe(0)
})

it('a resolveModelInfo failure keeps the model without efforts', async () => {
  const llm = {
    listProviders: () => [{ id: 'p' }],
    async listModels() { return [{ id: 'm', name: 'M' }] },
    async resolveModelInfo() { throw new Error('metadata unavailable') },
  }
  const res = await runQuery(depsWithLlm(llm), DEFAULT_CONFIG, catalogQuery())
  expect(res.ok).toBe(true)
  const value = catalogOf(res)
  const only = singleModel(singleGroup(value))
  expect(only.id).toBe('m')
  expect(only.reasoning).toBe(undefined)
  expect(value.failures.length).toBe(0)
})

it('without listModels the catalog is empty (not an error)', async () => {
  const llm = { listProviders: () => [{ id: 'p', name: 'P' }] }
  const res = await runQuery(depsWithLlm(llm), DEFAULT_CONFIG, catalogQuery())
  expect(res.ok).toBe(true)
  const value = catalogOf(res)
  expect(value.groups).toEqual([])
})

// Host LlmRuntime implements listModels / resolveModelInfo with
// this.registration(...). Detaching those methods before the call would lose
// the receiver and blank every provider — lock the call-site binding shape.
it('catalog methods keep their receiver (this-dependent LlmRuntime shape)', async () => {
  const llm = {
    listProviders() { return [{ id: 'p', name: 'P' }] },
    async listModels (provider: string) {
      if (!this.listProviders().some(row => row.id === provider)) throw new Error('unknown provider')
      return [{ id: 'm', name: 'M' }]
    },
    async resolveModelInfo (provider: string, model: string) {
      await this.listModels(provider)
      if (model !== 'm') throw new Error('unknown model')
      return { reasoning: { efforts: [{ id: 'low', name: 'low' }] } }
    },
  }
  const res = await runQuery(depsWithLlm(llm), DEFAULT_CONFIG, catalogQuery())
  expect(res.ok).toBe(true)
  const value = catalogOf(res)
  expect(value.groups.length).toBe(1)
  const only = singleModel(singleGroup(value))
  const effort = reasoningOf(only).efforts[0]
  if (effort === undefined) throw new Error('expected one effort')
  expect(effort.id).toBe('low')
  expect(value.failures).toEqual([])
})
