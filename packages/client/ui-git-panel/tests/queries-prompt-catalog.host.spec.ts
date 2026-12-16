/**
 * The two config-form queries that never touch a workspace: `suggest-prompt`
 * (a static instruction preview) and `model-catalog` (the ctx.llm aggregation).
 *
 * Both are read-only previews for the settings form, so the contract each case
 * pins is which configuration the answer was composed from — the `default`
 * view must not leak the saved rules, `effective` must report them and refuse
 * an over-long one, and one broken provider or model lookup must degrade into
 * `failures` instead of blanking the whole catalog.
 */
import { expect, it } from 'vitest'

import { Script, ask, configWith, SID } from './queries-harness.host.ts'
import { DEFAULT_CONFIG, runQuery } from '../src/host/index.ts'
import { buildSuggestPrompt } from '../src/host/suggest-prompt.ts'
import { SUGGEST_PROMPT_MAX_BYTES } from '../src/types.ts'
import type { GitSuggestPromptView } from '../src/types.ts'
import type { LlmFace } from '../src/host/llm-face.ts'

/** A host llm face; `stream` is required by the interface and unused here. */
function llmFace (over: Partial<LlmFace> = {}): LlmFace {
  return {
    stream: () => { throw new Error('the catalog never streams') },
    ...over,
  }
}

/** A scripted host with no workspace at all: both queries must not need one. */
const script = new Script(null)

it('the default suggest-prompt view composes the built-in instructions and ignores the saved rules', async () => {
  const res = await ask(script, { kind: 'suggest-prompt' }, configWith({ suggestPrompt: 'Always write JSON.', suggestLanguage: 'zh' }))
  expect(res.ok).toBe(true)
  if (!res.ok) return
  expect(res.value).toEqual({
    kind: 'suggest-prompt',
    view: 'default',
    source: 'default',
    languageSetting: 'zh',
    configuredPrompt: '',
    variants: { zh: buildSuggestPrompt('zh', ''), en: buildSuggestPrompt('en', '') },
  })
})

it('an explicit default view answers exactly like the omitted one', async () => {
  const res = await ask(script, { kind: 'suggest-prompt', view: 'default' })
  expect(res.ok && res.value.view).toBe('default')
  expect(res.ok && res.value.source).toBe('default')
})

it('the effective view reports the saved rules as a custom source', async () => {
  const rules = 'Subject must name the module.'
  const res = await ask(script, { kind: 'suggest-prompt', view: 'effective' }, configWith({ suggestPrompt: rules, suggestLanguage: 'en' }))
  expect(res.ok).toBe(true)
  if (!res.ok) return
  expect(res.value.source).toBe('custom')
  expect(res.value.configuredPrompt).toBe(rules)
  expect(res.value.variants.en).toEqual(buildSuggestPrompt('en', rules))
  expect(res.value.variants.zh).toEqual(buildSuggestPrompt('zh', rules))
})

it('an effective view with no saved rules still reports the default source', async () => {
  const res = await ask(script, { kind: 'suggest-prompt', view: 'effective' }, configWith({ suggestPrompt: '' }))
  expect(res.ok && res.value.source).toBe('default')
  expect(res.ok && res.value.configuredPrompt).toBe('')
})

it('an over-long saved rule refuses the effective view only', async () => {
  const invalid = configWith({ suggestPrompt: 'x'.repeat(SUGGEST_PROMPT_MAX_BYTES + 1), suggestPromptInvalid: true })
  const effective = await ask(script, { kind: 'suggest-prompt', view: 'effective' }, invalid)
  expect(effective.ok).toBe(false)
  expect(!effective.ok && effective.error.code).toBe('suggest-prompt-invalid')
  expect(!effective.ok && effective.error.message).toContain(`${SUGGEST_PROMPT_MAX_BYTES / 1024} KiB`)
  const fallback = await ask(script, { kind: 'suggest-prompt' }, invalid)
  expect(fallback.ok).toBe(true)
})

it('an unknown view is refused before any instruction is composed', async () => {
  const view: string = 'compiled'
  const res = await ask(script, { kind: 'suggest-prompt', view: view as GitSuggestPromptView })
  expect(res.ok).toBe(false)
  expect(!res.ok && res.error.code).toBe('invalid-name')
  expect(!res.ok && res.error.message).toBe('unknown suggest prompt view')
})

it('a host without an llm reports an empty catalog', async () => {
  const res = await ask(script, { kind: 'model-catalog' }, DEFAULT_CONFIG)
  expect(res.ok && res.value.groups).toEqual([])
  expect(res.ok && res.value.failures).toEqual([])
})

it('an llm that resolves to nothing reports an empty catalog', async () => {
  const res = await runQuery(
    { ...script.deps(), getLlm: () => undefined },
    DEFAULT_CONFIG,
    { sessionId: SID, query: { kind: 'model-catalog' } },
  )
  expect(res.ok).toBe(true)
  expect(res.ok && res.value).toEqual({ kind: 'model-catalog', groups: [], failures: [] })
})

it('an llm without a catalog method reports an empty catalog', async () => {
  const res = await runQuery(
    { ...script.deps(), getLlm: () => llmFace() },
    DEFAULT_CONFIG,
    { sessionId: SID, query: { kind: 'model-catalog' } },
  )
  expect(res.ok && res.value).toEqual({ kind: 'model-catalog', groups: [], failures: [] })
})

it('an llm with no provider list reports an empty catalog', async () => {
  const res = await runQuery(
    { ...script.deps(), getLlm: () => llmFace({ listModels: async () => [{ id: 'm1' }] }) },
    DEFAULT_CONFIG,
    { sessionId: SID, query: { kind: 'model-catalog' } },
  )
  expect(res.ok && res.value).toEqual({ kind: 'model-catalog', groups: [], failures: [] })
})

it('a throwing llm resolver surfaces as a catalog error, not an activation failure', async () => {
  const res = await runQuery(
    { ...script.deps(), getLlm: () => { throw new Error('llm service is gone') } },
    DEFAULT_CONFIG,
    { sessionId: SID, query: { kind: 'model-catalog' } },
  )
  expect(res.ok).toBe(false)
  expect(!res.ok && res.error.code).toBe('git-error')
  expect(!res.ok && res.error.message).toBe('llm service is gone')
})

it('a broken provider lands in failures while its peers still list', async () => {
  const llm = llmFace({
    listProviders: () => [{ id: 'broken' }, { id: 'throwing', name: 'Throwing' }, { id: 'empty' }, { id: 'ok', name: 'Main' }],
    listModels: async (provider) => {
      if (provider === 'broken') throw new Error('adapter offline')
      if (provider === 'throwing') throw 'adapter offline'
      if (provider === 'empty') return []
      return [{ id: 'm1' }]
    },
  })
  const res = await runQuery({ ...script.deps(), getLlm: () => llm }, DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'model-catalog' } })
  expect(res.ok).toBe(true)
  if (!res.ok) return
  const value = res.value
  if (value.kind !== 'model-catalog') throw new Error('expected a catalog payload')
  expect(value.failures).toEqual([
    { id: 'broken', name: 'broken', message: 'adapter offline' },
    { id: 'throwing', name: 'Throwing', message: 'adapter offline' },
  ])
  expect(value.groups).toEqual([{ id: 'ok', name: 'Main', models: [{ id: 'm1', name: 'm1' }] }])
})

it('reasoning efforts ride along only when the adapter advertises some', async () => {
  const llm = llmFace({
    listProviders: () => [{ id: 'p', name: 'P' }],
    listModels: async () => [{ id: 'think', name: 'Thinker' }, { id: 'plain' }, { id: 'advisory' }, { id: 'nodata' }],
    resolveModelInfo: async (_provider, model) => {
      if (model === 'think') return { reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } }
      if (model === 'advisory') throw new Error('metadata unavailable')
      if (model === 'nodata') return { reasoning: { efforts: [] } }
      return {}
    },
  })
  const res = await runQuery({ ...script.deps(), getLlm: () => llm }, DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'model-catalog' } })
  expect(res.ok).toBe(true)
  if (!res.ok) return
  const value = res.value
  if (value.kind !== 'model-catalog') throw new Error('expected a catalog payload')
  expect(value.groups).toEqual([{
    id: 'p',
    name: 'P',
    models: [
      { id: 'think', name: 'Thinker', reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } },
      { id: 'plain', name: 'plain' },
      { id: 'advisory', name: 'advisory' },
      { id: 'nodata', name: 'nodata' },
    ],
  }])
})

it('a host without metadata resolution still lists the models', async () => {
  const llm = llmFace({
    listProviders: () => [{ id: 'p' }],
    listModels: async () => [{ id: 'm1', name: 'One' }],
  })
  const res = await runQuery({ ...script.deps(), getLlm: () => llm }, DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'model-catalog' } })
  expect(res.ok).toBe(true)
  expect(res.ok && res.value).toEqual({
    kind: 'model-catalog',
    groups: [{ id: 'p', name: 'p', models: [{ id: 'm1', name: 'One' }] }],
    failures: [],
  })
})
