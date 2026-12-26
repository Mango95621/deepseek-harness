/**
 * The UI design skills plugin entry and tool registration.
 *
 * The converted tools register under the YXSpec project guard and resolve the
 * calling agent's working directory before invoking their module.
 * @module
 */

import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition, ToolRegistrationOptions } from '@deepseek-ai/dsh-tools'
import * as ui from '../src/index.ts'
import { registerYxspecUiDesignSkillsTools } from '../src/tools.ts'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup()
  cleanups.length = 0
})

interface Registration {
  readonly definition: ToolDefinition
  readonly options: ToolRegistrationOptions
}

/** A registrant context that records registrations and answers one workspace. */
function fakeContext(root: string): { ctx: Context; registrations: Map<string, Registration> } {
  const registrations = new Map<string, Registration>()
  const ctx = {
    tools: {
      register(definition: ToolDefinition, options: ToolRegistrationOptions = {}): () => void {
        registrations.set(definition.name, { definition, options })
        return () => registrations.delete(definition.name)
      },
    },
    workingDirectory: { get: () => root },
    workspaceRegistry: { list: () => [{ roots: [root] }] },
  }
  return { ctx: ctx as never, registrations }
}

/** Minimal agent identity for activation and execution checks. */
function fakeAgent(): Agent {
  return { session: { id: 'ui-design-agent' } } as never
}

describe('yxspec-ui-design-skills plugin', () => {
  it('declares its loader identity and injected services', () => {
    expect(ui.name).toBe('yxspec-ui-design-skills')
    expect(ui.inject).toEqual(['tools', 'workingDirectory', 'workspaceRegistry'])
  })

  it('registers all UI design tools through apply', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-ui-design-tools-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const { ctx, registrations } = fakeContext(root)
    ui.apply(ctx)
    expect(registrations.size).toBe(21)
    for (const name of [
      'yxspec_ui_design_approx_ingest', 'yxspec_ui_design_binding_registry_anchor',
      'yxspec_ui_design_board', 'yxspec_ui_design_contact_sheet', 'yxspec_ui_design_dedupe',
      'yxspec_ui_design_diffregions', 'yxspec_ui_design_downscale_2x',
      'yxspec_ui_design_eez_project', 'yxspec_ui_design_family', 'yxspec_ui_design_find_image',
      'yxspec_ui_design_freshness_stale_report', 'yxspec_ui_design_gatecheck_nine_gates',
      'yxspec_ui_design_ink_boxes', 'yxspec_ui_design_label_fit',
      'yxspec_ui_design_match_evidence', 'yxspec_ui_design_normalize_slices',
      'yxspec_ui_design_postfix_semantic_names', 'yxspec_ui_design_probe_designer_caps',
      'yxspec_ui_design_refcheck', 'yxspec_ui_design_simulator',
      'yxspec_ui_design_triggers_extract',
    ]) {
      expect(registrations.has(name)).toBe(true)
    }
    for (const { definition, options } of registrations.values()) {
      expect(definition.description.length).toBeGreaterThan(0)
      expect(options.when).toBeTypeOf('function')
    }
  })

  it('activates only in a project declaring a YXSpec process', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-ui-design-guard-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const { ctx, registrations } = fakeContext(root)
    registerYxspecUiDesignSkillsTools(ctx)
    const when = registrations.get('yxspec_ui_design_refcheck')?.options.when
    expect(when).toBeDefined()
    const activation = {
      agent: fakeAgent(),
      modelSelection: {} as never,
      signal: new AbortController().signal,
    }
    expect(await when?.(activation)).toBe(false)
    await writeFile(join(root, 'yxspec.json'), '{}', 'utf8')
    expect(await when?.(activation)).toBe(true)
  })

  it('runs a tool in the calling agent working directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-ui-design-exec-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const { ctx, registrations } = fakeContext(root)
    registerYxspecUiDesignSkillsTools(ctx)
    const refcheck = registrations.get('yxspec_ui_design_refcheck')?.definition
    expect(refcheck).toBeDefined()
    const result = await refcheck?.execute(
      {},
      { agent: fakeAgent(), signal: new AbortController().signal } as never,
    )
    expect(result).toMatchObject({ exitCode: 1, data: expect.any(Object) })
    const family = registrations.get('yxspec_ui_design_family')?.definition
    expect(family).toBeDefined()
    const failed = await family?.execute(
      { mgdoc: 'missing-mgdoc.json', assetMap: 'missing-map.json', out: 'out.json' },
      { agent: fakeAgent(), signal: new AbortController().signal } as never,
    )
    expect(failed).toMatchObject({ exitCode: 1, data: null })
  })

  it('falls back to the process directory when no agent is attached', async () => {
    const { ctx, registrations } = fakeContext(process.cwd())
    registerYxspecUiDesignSkillsTools(ctx)
    const definition = registrations.get('yxspec_ui_design_family')?.definition
    expect(definition).toBeDefined()
    const result = await definition?.execute(
      { mgdoc: 'missing-mgdoc-for-test.json', assetMap: 'missing-map-for-test.json', out: 'missing-out.json' },
      { signal: new AbortController().signal } as never,
    )
    expect(result).toMatchObject({ exitCode: 1, data: null })
  })
})
