/**
 * The SQT-skills plugin entry and tool registration.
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
import * as sqt from '../src/index.ts'
import { registerYxspecSqtSkillsTools } from '../src/tools.ts'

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
  return { session: { id: 'sqt-skills-agent' } } as never
}

describe('yxspec-sqt-skills plugin', () => {
  it('declares its loader identity and injected services', () => {
    expect(sqt.name).toBe('yxspec-sqt-skills')
    expect(sqt.inject).toEqual(['tools', 'workingDirectory', 'workspaceRegistry'])
  })

  it('registers all SQT tools through apply', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-sqt-tools-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const { ctx, registrations } = fakeContext(root)
    sqt.apply(ctx)
    expect(registrations.size).toBe(64)
    for (const name of [
      'yxspec_sqt_arch_ctx_load', 'yxspec_sqt_audit', 'yxspec_sqt_cap_run', 'yxspec_sqt_cat_log',
      'yxspec_sqt_check_params_compat', 'yxspec_sqt_checker', 'yxspec_sqt_collect_check',
      'yxspec_sqt_commit', 'yxspec_sqt_coverage_gate', 'yxspec_sqt_defect_host_skill_check',
      'yxspec_sqt_diagnose_reset', 'yxspec_sqt_diff_run', 'yxspec_sqt_dispatch_batch_dispatch',
      'yxspec_sqt_flash_device', 'yxspec_sqt_frame_check', 'yxspec_sqt_freeze_run',
      'yxspec_sqt_gen_run', 'yxspec_sqt_generate_sqt_dr', 'yxspec_sqt_index_check',
      'yxspec_sqt_load_gate_load_gate', 'yxspec_sqt_ota_flash', 'yxspec_sqt_pairing_scaffold',
      'yxspec_sqt_parallel_sliding_window', 'yxspec_sqt_pc_build_check', 'yxspec_sqt_pc_gate_tour',
      'yxspec_sqt_pc_gate_visualize', 'yxspec_sqt_pc_log_search', 'yxspec_sqt_pc_migrate_check',
      'yxspec_sqt_pc_pos_gate', 'yxspec_sqt_pc_req_trace', 'yxspec_sqt_pc_run',
      'yxspec_sqt_pc_smoke_run', 'yxspec_sqt_pc_snapshot_run', 'yxspec_sqt_pc_visual_check',
      'yxspec_sqt_pc_visual_diff', 'yxspec_sqt_profile_yaml_lite_profile',
      'yxspec_sqt_promote_apply', 'yxspec_sqt_quantify_tr_metrics', 'yxspec_sqt_readiness_scan',
      'yxspec_sqt_rollup', 'yxspec_sqt_run_selector_route', 'yxspec_sqt_scan_changes',
      'yxspec_sqt_scope_resolve', 'yxspec_sqt_search_log', 'yxspec_sqt_soak_resident_collect',
      'yxspec_sqt_sqt_auto_test_check', 'yxspec_sqt_sqt_case_design_cr_stub_refill',
      'yxspec_sqt_sqt_case_design_gate', 'yxspec_sqt_sqt_case_design_guard',
      'yxspec_sqt_sqt_defect_feedback_gate', 'yxspec_sqt_sqt_defect_lifecycle',
      'yxspec_sqt_sqt_script_gen_gate', 'yxspec_sqt_sqt_strategy_cr_stub_refill',
      'yxspec_sqt_sqt_strategy_gate', 'yxspec_sqt_sqt_strategy_guard',
      'yxspec_sqt_sqt_tr_analysis_check', 'yxspec_sqt_sqt_tr_analysis_cr_stub_refill',
      'yxspec_sqt_sqt_tr_analysis_gate', 'yxspec_sqt_sqt_tr_analysis_guard', 'yxspec_sqt_tc_run',
      'yxspec_sqt_test_stability_check', 'yxspec_sqt_verify_fields', 'yxspec_sqt_verify_sequence',
      'yxspec_sqt_yxspec_naming',
    ]) {
      expect(registrations.has(name)).toBe(true)
    }
    for (const { definition, options } of registrations.values()) {
      expect(definition.description.length).toBeGreaterThan(0)
      expect(options.when).toBeTypeOf('function')
    }
  })

  it('activates only in a project declaring a YXSpec process', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-sqt-guard-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const { ctx, registrations } = fakeContext(root)
    registerYxspecSqtSkillsTools(ctx)
    const when = registrations.get('yxspec_sqt_cat_log')?.options.when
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
    const root = await mkdtemp(join(tmpdir(), 'dsh-sqt-exec-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const { ctx, registrations } = fakeContext(root)
    registerYxspecSqtSkillsTools(ctx)
    const stability = registrations.get('yxspec_sqt_test_stability_check')?.definition
    expect(stability).toBeDefined()
    const passed = await stability?.execute(
      {},
      { agent: fakeAgent(), signal: new AbortController().signal } as never,
    )
    expect(passed).toMatchObject({ exitCode: 0, data: expect.any(Object) })
    const catLog = registrations.get('yxspec_sqt_cat_log')?.definition
    expect(catLog).toBeDefined()
    const missing = await catLog?.execute(
      {},
      { agent: fakeAgent(), signal: new AbortController().signal } as never,
    )
    expect(missing).toMatchObject({ exitCode: 2, data: null })
  })

  it('falls back to the process directory when no agent is attached', async () => {
    const { ctx, registrations } = fakeContext(process.cwd())
    registerYxspecSqtSkillsTools(ctx)
    const definition = registrations.get('yxspec_sqt_cat_log')?.definition
    expect(definition).toBeDefined()
    const result = await definition?.execute(
      {},
      { signal: new AbortController().signal } as never,
    )
    expect(result).toMatchObject({ exitCode: 2, data: null })
  })
})
