/**
 * The UIUE parse plugin entry and tool registration.
 *
 * Every converted script is registered once under its model-facing name with
 * a YXSpec-project guard, and each execution resolves the calling agent's
 * working directory before handing the operation to the script module.
 * @module
 */

import { afterEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition, ToolRegistrationOptions } from '@deepseek-ai/dsh-tools'
import * as uiueParse from '../src/index.ts'
import { registerUiueTools } from '../src/tools.ts'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup()
  cleanups.length = 0
})

interface Registration {
  readonly definition: ToolDefinition
  readonly options: ToolRegistrationOptions
}

/** A registrant context that records tool registrations and answers one directory. */
function fakeContext(root: string, roots: readonly string[] = [root]): {
  ctx: Context
  registrations: Map<string, Registration>
} {
  const registrations = new Map<string, Registration>()
  const ctx = {
    tools: {
      register(definition: ToolDefinition, options: ToolRegistrationOptions = {}): () => void {
        registrations.set(definition.name, { definition, options })
        return () => registrations.delete(definition.name)
      },
    },
    workingDirectory: { get: () => root },
    workspaceRegistry: { list: () => roots.map(entry => ({ roots: [entry] })) },
  }
  return { ctx: ctx as never, registrations }
}

/** A minimal agent identity for activation and execution checks. */
function fakeAgent(): Agent {
  return { session: { id: 'uiue-agent' } } as never
}

describe('yxspec-uiue-parse plugin', () => {
  it('declares its loader identity and injected services', () => {
    expect(uiueParse.name).toBe('yxspec-uiue-parse')
    expect(uiueParse.inject).toEqual(['tools', 'workingDirectory', 'workspaceRegistry'])
  })

  it('registers the 26 UIUE tools through apply', () => {
    const root = mkdtempSyncRoot()
    const { ctx, registrations } = fakeContext(root)
    uiueParse.apply(ctx)

    expect([...registrations.keys()].sort()).toEqual([
      'uiue_cdp_browser', 'uiue_check_complete', 'uiue_complete', 'uiue_corpus_rebuild',
      'uiue_credential_pat_link', 'uiue_doc_normalize', 'uiue_doc_sync', 'uiue_domain_doc',
      'uiue_enum_prefix_tree', 'uiue_export_api', 'uiue_export_variants', 'uiue_final_audit',
      'uiue_fix_coords', 'uiue_fix_residue', 'uiue_font_note_backfill', 'uiue_gatecheck_toolchain',
      'uiue_index_rebuild', 'uiue_migrate_zh_dirs', 'uiue_naming', 'uiue_nn_name', 'uiue_note_join',
      'uiue_parsed_supplement', 'uiue_purge_hidden', 'uiue_rebuild_ui', 'uiue_recheck',
      'uiue_reconcile', 'uiue_rename_apply', 'uiue_state_card', 'uiue_supplement_apply',
      'uiue_supplement_reverse_check', 'uiue_topo_check', 'uiue_topo_fix', 'uiue_topo_qa',
      'uiue_ue_coverage_report', 'uiue_ue_slim_migrate', 'uiue_ue_variant_asset_coverage',
      'uiue_ue_wave_accept', 'uiue_variants_link', 'uiue_verify_live', 'uiue_verify_ui',
      'uiue_vnext_build',
    ])
    for (const { definition, options } of registrations.values()) {
      expect(definition.description.length).toBeGreaterThan(0)
      expect(options.when).toBeTypeOf('function')
    }
  })

  it('activates only in a project declaring a YXSpec process', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-uiue-tools-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const { ctx, registrations } = fakeContext(root)
    registerUiueTools(ctx)
    const when = registrations.get('uiue_index_rebuild')?.options.when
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
    const root = await mkdtemp(join(tmpdir(), 'dsh-uiue-index-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    await mkdir(join(root, 'artifacts', 'ui', 'D1', 'S1'), { recursive: true })
    await writeFile(join(root, 'artifacts', 'ui', 'D1', 'S1', 'S1.md'), '# screen\n', 'utf8')
    const { ctx, registrations } = fakeContext(root)
    registerUiueTools(ctx)
    const definition = registrations.get('uiue_index_rebuild')?.definition
    expect(definition).toBeDefined()

    const result = await definition?.execute(
      { root: 'artifacts', apply: true },
      { agent: fakeAgent(), signal: new AbortController().signal } as never,
    )
    expect(result).toMatchObject({ exitCode: 0 })
    expect(typeof (result as { output?: unknown }).output).toBe('string')
    expect((result as { data?: unknown }).data).toBeNull()
  })

  it('falls back to the process directory when no agent is attached', async () => {
    const { ctx, registrations } = fakeContext(process.cwd())
    registerUiueTools(ctx)
    const definition = registrations.get('uiue_index_rebuild')?.definition
    expect(definition).toBeDefined()

    const result = await definition?.execute(
      { root: 'definitely-missing-uiue-parse-root', apply: false },
      { signal: new AbortController().signal } as never,
    )
    expect(result).toMatchObject({ exitCode: 1 })
    expect(existsSync('definitely-missing-uiue-parse-root')).toBe(false)
  })
})

/** Synchronous temp directory used by the pure registration tests. */
function mkdtempSyncRoot(): string {
  // Registration never touches the filesystem; a stable nonexistent-looking
  // path is enough for the guard shim, which only compares roots.
  return join(tmpdir(), 'dsh-uiue-tools-root')
}
