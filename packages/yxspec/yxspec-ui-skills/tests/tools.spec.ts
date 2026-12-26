/**
 * The UI-toolchain skills plugin entry and tool registration.
 *
 * The 42 MasterGo-to-LVGL and UI-autotune tools register under the YXSpec
 * project guard and resolve the calling agent's working directory before
 * invoking their module.
 * @module
 */

import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition, ToolRegistrationOptions } from '@deepseek-ai/dsh-tools'
import * as uiSkills from '../src/index.ts'
import { registerUiSkillsTools } from '../src/tools.ts'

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
  return { session: { id: 'ui-skills-agent' } } as never
}

describe('yxspec-ui-skills plugin', () => {
  it('declares its loader identity and injected services', () => {
    expect(uiSkills.name).toBe('yxspec-ui-skills')
    expect(uiSkills.inject).toEqual(['tools', 'workingDirectory', 'workspaceRegistry'])
  })

  it('registers all UI tools through apply', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-ui-tools-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const { ctx, registrations } = fakeContext(root)
    uiSkills.apply(ctx)
    expect(registrations.size).toBe(42)
    for (const name of [
      'yxspec_mastergo_asset_import_mcp', 'yxspec_mastergo_asset_dedup_cluster',
      'yxspec_mastergo_asset_dedup_cross', 'yxspec_mastergo_asset_dedup_plan',
      'yxspec_mastergo_asset_dedup_scan', 'yxspec_mastergo_asset_dedup_usage',
      'yxspec_mastergo_asset_index_regen', 'yxspec_mastergo_bulk_v4',
      'yxspec_mastergo_coverage_gap_audit', 'yxspec_mastergo_dedup_library_chain',
      'yxspec_mastergo_docgate_hard_gates', 'yxspec_mastergo_docgen_manifest_io',
      'yxspec_mastergo_docverify_uiue', 'yxspec_mastergo_element_audit_five_checks',
      'yxspec_mastergo_element_geometry_audit', 'yxspec_mastergo_element_offset_audit',
      'yxspec_mastergo_gen_mapping_table', 'yxspec_mastergo_gen_transition_index',
      'yxspec_mastergo_gen_ui_lvgl_handoff', 'yxspec_mastergo_gen_ui_md',
      'yxspec_mastergo_ink_diff', 'yxspec_mastergo_mapping_table_gen',
      'yxspec_mastergo_mcp_import_record', 'yxspec_mastergo_page_build_mcp_batch',
      'yxspec_mastergo_page_build_record', 'yxspec_mastergo_rebuild_v4',
      'yxspec_mastergo_redundancy_audit', 'yxspec_mastergo_render_diff_composite',
      'yxspec_mastergo_screen_dedup', 'yxspec_mastergo_stage_mastergo_assets',
      'yxspec_mastergo_staging_mastergo', 'yxspec_mastergo_state_visibility_audit',
      'yxspec_mastergo_uiue_gate', 'yxspec_mastergo_uiue_gate_scan',
      'yxspec_mastergo_uiue_verify', 'yxspec_mastergo_verify_render',
      'yxspec_autotune_closed_loop', 'yxspec_autotune_specgen_multi_channel',
      'yxspec_autotune_ui_pos_detect', 'yxspec_autotune_ui_pos_diff',
      'yxspec_autotune_ui_pos_fix', 'yxspec_autotune_ui_pos_spec',
    ]) {
      expect(registrations.has(name)).toBe(true)
    }
    for (const { definition, options } of registrations.values()) {
      expect(definition.description.length).toBeGreaterThan(0)
      expect(options.when).toBeTypeOf('function')
    }
  })

  it('activates only in a project declaring a YXSpec process', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-ui-guard-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const { ctx, registrations } = fakeContext(root)
    registerUiSkillsTools(ctx)
    const when = registrations.get('yxspec_mastergo_ink_diff')?.options.when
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
    const root = await mkdtemp(join(tmpdir(), 'dsh-ui-exec-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const { ctx, registrations } = fakeContext(root)
    registerUiSkillsTools(ctx)
    const definition = registrations.get('yxspec_mastergo_asset_dedup_scan')?.definition
    expect(definition).toBeDefined()
    const result = await definition?.execute(
      { assets: 'missing-assets-dir' },
      { agent: fakeAgent(), signal: new AbortController().signal } as never,
    )
    expect(result).toMatchObject({ exitCode: 2, data: null })
  })

  it('falls back to the process directory when no agent is attached', async () => {
    const { ctx, registrations } = fakeContext(process.cwd())
    registerUiSkillsTools(ctx)
    const definition = registrations.get('yxspec_mastergo_asset_dedup_scan')?.definition
    expect(definition).toBeDefined()
    const result = await definition?.execute(
      { assets: 'missing-assets-dir-for-test' },
      { signal: new AbortController().signal } as never,
    )
    expect(result).toMatchObject({ exitCode: 2, data: null })
  })
})
