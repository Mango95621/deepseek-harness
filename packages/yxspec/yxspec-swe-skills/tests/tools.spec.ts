/**
 * The SWE-skills plugin entry and tool registration.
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
import * as swe from '../src/index.ts'
import { registerSweSkillsTools } from '../src/tools.ts'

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
  return { session: { id: 'swe-skills-agent' } } as never
}

describe('yxspec-swe-skills plugin', () => {
  it('declares its loader identity and injected services', () => {
    expect(swe.name).toBe('yxspec-swe-skills')
    expect(swe.inject).toEqual(['tools', 'workingDirectory', 'workspaceRegistry'])
  })

  it('registers all SWE tools through apply', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-swe-tools-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const { ctx, registrations } = fakeContext(root)
    swe.apply(ctx)
    expect(registrations.size).toBe(125)
    for (const name of [
      'yxspec_swe_coding_batch', 'yxspec_swe_coding_review', 'yxspec_swe_collect_check', 'yxspec_swe_gate_check',
      'yxspec_swe_implicit_coverage', 'yxspec_swe_pipeline_state', 'yxspec_swe_plan_io',
      'yxspec_swe_probe_interfaces', 'yxspec_swe_probe_module_state',
      'yxspec_swe_protocol_extractor', 'yxspec_swe_resolve_workspace', 'yxspec_swe_scan_arch',
      'yxspec_swe_scan_changes', 'yxspec_swe_shared_file_groups', 'yxspec_swe_srs_lookup',
      'yxspec_swe_submodule_commit', 'yxspec_swe_track_env', 'yxspec_swe_transition',
      'yxspec_swe_yxspec_naming', 'yxspec_swe_brief_domain_brief', 'yxspec_swe_config_from_prd',
      'yxspec_swe_config_inject_implicit', 'yxspec_swe_config_inject_ue',
      'yxspec_swe_config_split_tracks', 'yxspec_swe_cross_track_gate',
      'yxspec_swe_dispatch_domain_parallel', 'yxspec_swe_display_api_closure',
      'yxspec_swe_gen_signal_binding', 'yxspec_swe_index_doc_anchor', 'yxspec_swe_index_prd_parse',
      'yxspec_swe_merge_swr_merge', 'yxspec_swe_shard_from_config', 'yxspec_swe_uiue_fact_extract',
      'yxspec_swe_uiue_link_brief', 'yxspec_swe_uiue_link_merge', 'yxspec_swe_verify_swr_audit',
      'yxspec_swe_gen_if_mod_template', 'yxspec_swe_if_index_aggregate',
      'yxspec_swe_if_index_check', 'yxspec_swe_if_zone_assert', 'yxspec_swe_ifmod_delta_parallel',
      'yxspec_swe_index_types_aggregate', 'yxspec_swe_plan_shard_merge',
      'yxspec_swe_plan_shard_parallel', 'yxspec_swe_registry_five_source',
      'yxspec_swe_uiue_api_extract', 'yxspec_swe_uiue_mount_audit', 'yxspec_swe_uiue_srs_align',
      'yxspec_swe_arch_brief_build', 'yxspec_swe_arch_clq_gate',
      'yxspec_swe_arch_consistency_gate', 'yxspec_swe_arch_freeze_stamp',
      'yxspec_swe_arch_impl_writeback', 'yxspec_swe_arch_track_cfg',
      'yxspec_swe_contract_cross_module', 'yxspec_swe_cr_stub_refill',
      'yxspec_swe_docgen_generate', 'yxspec_swe_freeze_user_confirm', 'yxspec_swe_gen_sw_arch',
      'yxspec_swe_if_contract_assert', 'yxspec_swe_judge_needs_review',
      'yxspec_swe_mapping_shard_build', 'yxspec_swe_mapping_shard_merge',
      'yxspec_swe_mapping_shard_parallel', 'yxspec_swe_build_check',
      'yxspec_swe_build_failure_records', 'yxspec_swe_build_mcu_check',
      'yxspec_swe_build_size_report', 'yxspec_swe_calc_max_tasks', 'yxspec_swe_check_types',
      'yxspec_swe_check_undeclared_symbols', 'yxspec_swe_freeze_interface_freeze',
      'yxspec_swe_freeze_interfaces', 'yxspec_swe_inject_infra_slice', 'yxspec_swe_remote_diag',
      'yxspec_swe_uiue_port', 'yxspec_swe_validate_result', 'yxspec_swe_wsl_toolchain_sync',
      'yxspec_swe_assemble_plan', 'yxspec_swe_auto_resolve', 'yxspec_swe_blocking_split',
      'yxspec_swe_check_irreversible', 'yxspec_swe_check_params_schema',
      'yxspec_swe_dispatch_sliding_window', 'yxspec_swe_init_index',
      'yxspec_swe_parse_confirmed_modules', 'yxspec_swe_resolution_dialog',
      'yxspec_swe_resolution_group', 'yxspec_swe_resolve_zero_block',
      'yxspec_swe_slice_registry_slice', 'yxspec_swe_build_pc_build_check',
      'yxspec_swe_check_imei_idle', 'yxspec_swe_gate_coding_verify', 'yxspec_swe_mqtt_classify',
      'yxspec_swe_pc_env_manager', 'yxspec_swe_restore_close_out', 'yxspec_swe_vp_plan_spawn',
      'yxspec_swe_verify_sequence', 'yxspec_swe_integration_brief_io',
      'yxspec_swe_integration_check', 'yxspec_swe_integration_plan', 'yxspec_swe_integration_scan',
      'yxspec_swe_check_build_coverage', 'yxspec_swe_check_mbd_ready',
      'yxspec_swe_check_mbd_scope', 'yxspec_swe_check_port_bridge', 'yxspec_swe_gen_chart_table',
      'yxspec_swe_gen_chart_units', 'yxspec_swe_gen_layout_units', 'yxspec_swe_gen_rte_contract',
      'yxspec_swe_gen_rte_stub', 'yxspec_swe_init_workspace', 'yxspec_swe_matlab_lock',
      'yxspec_swe_mbd_arch', 'yxspec_swe_mbd_gate', 'yxspec_swe_mbd_slices',
      'yxspec_swe_plan_from_arch_gen_layout_units', 'yxspec_swe_plan_from_arch_init_workspace',
      'yxspec_swe_plan_from_arch_slx_layout', 'yxspec_swe_plan_from_arch_verify_lock',
      'yxspec_swe_slx_layout', 'yxspec_swe_verify_lock', 'yxspec_swe_verify_pc_mbd',
      'yxspec_swe_lcov_gate', 'yxspec_swe_scope_scan',
    ]) {
      expect(registrations.has(name)).toBe(true)
    }
    for (const { definition, options } of registrations.values()) {
      expect(definition.description.length).toBeGreaterThan(0)
      expect(options.when).toBeTypeOf('function')
    }
  })

  it('activates only in a project declaring a YXSpec process', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-swe-guard-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const { ctx, registrations } = fakeContext(root)
    registerSweSkillsTools(ctx)
    const when = registrations.get('yxspec_swe_arch_clq_gate')?.options.when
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
    const root = await mkdtemp(join(tmpdir(), 'dsh-swe-exec-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const { ctx, registrations } = fakeContext(root)
    registerSweSkillsTools(ctx)
    const definition = registrations.get('yxspec_swe_arch_clq_gate')?.definition
    expect(definition).toBeDefined()
    const missing = await definition?.execute(
      {},
      { agent: fakeAgent(), signal: new AbortController().signal } as never,
    )
    expect(missing).toMatchObject({ exitCode: 2, data: null })
    await writeFile(
      join(root, 'clq.json'),
      JSON.stringify({ items: [{ clq_id: 'CLQ-1', severity: 'blocking', status: 'open' }] }),
      'utf8',
    )
    const blocked = await definition?.execute(
      { clqIndex: 'clq.json' },
      { agent: fakeAgent(), signal: new AbortController().signal } as never,
    )
    expect(blocked).toMatchObject({ exitCode: 1, data: expect.any(Object) })
  })

  it('falls back to the process directory when no agent is attached', async () => {
    const { ctx, registrations } = fakeContext(process.cwd())
    registerSweSkillsTools(ctx)
    const definition = registrations.get('yxspec_swe_arch_clq_gate')?.definition
    expect(definition).toBeDefined()
    const result = await definition?.execute(
      { clqIndex: 'missing-clq-for-test.json' },
      { signal: new AbortController().signal } as never,
    )
    expect(result).toMatchObject({ exitCode: 2, data: null })
  })
})
