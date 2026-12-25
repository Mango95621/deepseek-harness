/**
 * The common-skills plugin entry and tool registration.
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
import * as common from '../src/index.ts'
import { registerCommonTools } from '../src/tools.ts'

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
  return { session: { id: 'common-agent' } } as never
}

describe('yxspec-common-skills plugin', () => {
  it('declares its loader identity and injected services', () => {
    expect(common.name).toBe('yxspec-common-skills')
    expect(common.inject).toEqual(['tools', 'workingDirectory', 'workspaceRegistry'])
  })

  it('registers all common tools through apply', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-common-tools-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const { ctx, registrations } = fakeContext(root)
    common.apply(ctx)
    expect(registrations.size).toBe(25)
    for (const name of [
      'yxspec_apply_enhancement_patches', 'yxspec_build_def_context', 'yxspec_context_build',
      'yxspec_enhance_patches', 'yxspec_find_module_candidates', 'yxspec_generate_defect_reports',
      'yxspec_generate_enhancement_patches', 'yxspec_report_render', 'yxspec_verify_defect_enhancement',
      'yxspec_gates_sqt_tp', 'yxspec_score_weighted', 'yxspec_blocks_regex_split',
      'yxspec_render_json2md', 'yxspec_sources_map', 'yxspec_score_engine', 'yxspec_score_tr_engine',
      'yxspec_target_scan', 'yxspec_verdict_counts', 'yxspec_writeback_inline',
      'yxspec_bootstrap_check_structure', 'yxspec_bootstrap_collect_check',
      'yxspec_bootstrap_collect_check_prd', 'yxspec_bootstrap_render_prompt',
      'yxspec_bootstrap_scan_srs', 'yxspec_submodule_commit',
    ]) {
      expect(registrations.has(name)).toBe(true)
    }
    for (const { definition, options } of registrations.values()) {
      expect(definition.description.length).toBeGreaterThan(0)
      expect(options.when).toBeTypeOf('function')
    }
  })

  it('activates only in a project declaring a YXSpec process', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-common-guard-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const { ctx, registrations } = fakeContext(root)
    registerCommonTools(ctx)
    const when = registrations.get('yxspec_submodule_commit')?.options.when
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
    const root = await mkdtemp(join(tmpdir(), 'dsh-common-exec-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const { ctx, registrations } = fakeContext(root)
    registerCommonTools(ctx)
    const definition = registrations.get('yxspec_bootstrap_check_structure')?.definition
    expect(definition).toBeDefined()
    const result = await definition?.execute(
      { plan: 'missing-plan.md', doc: 'missing-doc.md' },
      { agent: fakeAgent(), signal: new AbortController().signal } as never,
    )
    expect(result).toMatchObject({ exitCode: 4, data: null })
  })

  it('falls back to the process directory when no agent is attached', async () => {
    const { ctx, registrations } = fakeContext(process.cwd())
    registerCommonTools(ctx)
    const definition = registrations.get('yxspec_bootstrap_check_structure')?.definition
    expect(definition).toBeDefined()
    const result = await definition?.execute(
      { plan: 'missing-plan-for-test.json' },
      { signal: new AbortController().signal } as never,
    )
    expect(result).toMatchObject({ exitCode: 4, data: null })
  })
})
