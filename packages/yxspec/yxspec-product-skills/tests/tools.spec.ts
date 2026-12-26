/**
 * The product-skills plugin entry and tool registration.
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
import * as product from '../src/index.ts'
import { registerYxspecProductSkillsTools } from '../src/tools.ts'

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
  return { session: { id: 'product-skills-agent' } } as never
}

describe('yxspec-product-skills plugin', () => {
  it('declares its loader identity and injected services', () => {
    expect(product.name).toBe('yxspec-product-skills')
    expect(product.inject).toEqual(['tools', 'workingDirectory', 'workspaceRegistry'])
  })

  it('registers all product tools through apply', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-product-tools-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const { ctx, registrations } = fakeContext(root)
    product.apply(ctx)
    expect(registrations.size).toBe(60)
    for (const name of [
      'yxspec_product_answer_collect', 'yxspec_product_apply_back',
      'yxspec_product_arch_worker_single_worker', 'yxspec_product_audio_index',
      'yxspec_product_batching_domain_greedy', 'yxspec_product_binding_consolidate',
      'yxspec_product_brief_consolidated', 'yxspec_product_bucket_volume_greedy',
      'yxspec_product_candidate_build', 'yxspec_product_cause_classify',
      'yxspec_product_config_completeness', 'yxspec_product_crdoc_assemble',
      'yxspec_product_create_uf_register', 'yxspec_product_diff_rule_based',
      'yxspec_product_dispatch_sliding_window', 'yxspec_product_export_decisions',
      'yxspec_product_feedback_ops', 'yxspec_product_fix_dispatch_scoped_subagent',
      'yxspec_product_gen_rules', 'yxspec_product_hash_baseline', 'yxspec_product_import_batch',
      'yxspec_product_index_rebuild', 'yxspec_product_infer_cascade', 'yxspec_product_ingest_clq',
      'yxspec_product_init_copy_native', 'yxspec_product_init_manifest_scan',
      'yxspec_product_init_scan_manifest_copy_native',
      'yxspec_product_init_scan_manifest_manifest_scan',
      'yxspec_product_init_scan_manifest_summary_gen', 'yxspec_product_init_summary_gen',
      'yxspec_product_log_gen', 'yxspec_product_matrix_three_phase', 'yxspec_product_merge_amb',
      'yxspec_product_pipeline', 'yxspec_product_plan_lint', 'yxspec_product_prd_config',
      'yxspec_product_prd_coverage', 'yxspec_product_prd_lease', 'yxspec_product_prd_retry',
      'yxspec_product_prd_signoff', 'yxspec_product_prd_state', 'yxspec_product_prd_watchdog',
      'yxspec_product_pre_extract_gap_scan', 'yxspec_product_quality_cross_phase',
      'yxspec_product_quality_gate_four_state', 'yxspec_product_recall_check',
      'yxspec_product_render_prompt', 'yxspec_product_rules_parity_check',
      'yxspec_product_scan_changes', 'yxspec_product_stage_router_matrix',
      'yxspec_product_stub_per_stage', 'yxspec_product_sys_analysis_impact_stub_refill',
      'yxspec_product_sys_arch_impact_stub_refill', 'yxspec_product_template_gen',
      'yxspec_product_ut_report', 'yxspec_product_validate_migration_package',
      'yxspec_product_verdict_auto', 'yxspec_product_verify_close_scoped_subagent',
      'yxspec_product_writeback_prd_index', 'yxspec_product_yxspec_to_product',
    ]) {
      expect(registrations.has(name)).toBe(true)
    }
    for (const { definition, options } of registrations.values()) {
      expect(definition.description.length).toBeGreaterThan(0)
      expect(options.when).toBeTypeOf('function')
    }
  })

  it('activates only in a project declaring a YXSpec process', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-product-guard-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const { ctx, registrations } = fakeContext(root)
    registerYxspecProductSkillsTools(ctx)
    const when = registrations.get('yxspec_product_scan_changes')?.options.when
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
    const root = await mkdtemp(join(tmpdir(), 'dsh-product-exec-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const { ctx, registrations } = fakeContext(root)
    registerYxspecProductSkillsTools(ctx)
    const scan = registrations.get('yxspec_product_scan_changes')?.definition
    expect(scan).toBeDefined()
    const validated = await scan?.execute(
      { command: 'validate', changesDir: 'missing-changes', specsDir: 'missing-specs' },
      { agent: fakeAgent(), signal: new AbortController().signal } as never,
    )
    expect(validated).toMatchObject({ exitCode: 0, data: expect.any(Object) })
    const feedback = registrations.get('yxspec_product_feedback_ops')?.definition
    expect(feedback).toBeDefined()
    const failed = await feedback?.execute(
      { command: 'list', feedbackDir: 'missing-feedback' },
      { agent: fakeAgent(), signal: new AbortController().signal } as never,
    )
    expect(failed).toMatchObject({ exitCode: 2, data: null })
  })

  it('falls back to the process directory when no agent is attached', async () => {
    const { ctx, registrations } = fakeContext(process.cwd())
    registerYxspecProductSkillsTools(ctx)
    const definition = registrations.get('yxspec_product_feedback_ops')?.definition
    expect(definition).toBeDefined()
    const result = await definition?.execute(
      { command: 'list', feedbackDir: 'missing-feedback-for-test' },
      { signal: new AbortController().signal } as never,
    )
    expect(result).toMatchObject({ exitCode: 2, data: null })
  })
})
