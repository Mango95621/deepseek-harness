/**
 * The coding-skills plugin entry and tool registration.
 *
 * The 22 converted tools register under the YXSpec project guard and resolve
 * the calling agent's working directory before invoking their module.
 * @module
 */

import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition, ToolRegistrationOptions } from '@deepseek-ai/dsh-tools'
import * as coding from '../src/index.ts'
import { registerCodingTools } from '../src/tools.ts'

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
  return { session: { id: 'coding-agent' } } as never
}

describe('yxspec-coding-skills plugin', () => {
  it('declares its loader identity and injected services', () => {
    expect(coding.name).toBe('yxspec-coding-skills')
    expect(coding.inject).toEqual(['tools', 'workingDirectory', 'workspaceRegistry'])
  })

  it('registers all coding tools through apply', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-coding-tools-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const { ctx, registrations } = fakeContext(root)
    coding.apply(ctx)
    expect(registrations.size).toBe(22)
    for (const name of [
      'yxspec_fix_loop', 'yxspec_build_fix_context', 'yxspec_version_state',
      'yxspec_version_bump_macro', 'yxspec_release_pack', 'yxspec_version_promote_macro',
      'yxspec_version_macro_sync', 'yxspec_tag_bsp', 'yxspec_state_writeback',
      'yxspec_misra', 'yxspec_issue_parser', 'yxspec_runner', 'yxspec_translator',
      'yxspec_brief_check', 'yxspec_collect_check', 'yxspec_dep_scan', 'yxspec_gate_check',
      'yxspec_render_prompt', 'yxspec_report_check', 'yxspec_scenario_check',
      'yxspec_scope_scan', 'yxspec_ut_report',
    ]) {
      expect(registrations.has(name)).toBe(true)
    }
    for (const { definition, options } of registrations.values()) {
      expect(definition.description.length).toBeGreaterThan(0)
      expect(options.when).toBeTypeOf('function')
    }
  })

  it('activates only in a project declaring a YXSpec process', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-coding-guard-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const { ctx, registrations } = fakeContext(root)
    registerCodingTools(ctx)
    const when = registrations.get('yxspec_fix_loop')?.options.when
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
    const root = await mkdtemp(join(tmpdir(), 'dsh-coding-exec-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const { ctx, registrations } = fakeContext(root)
    registerCodingTools(ctx)
    const definition = registrations.get('yxspec_version_state')?.definition
    expect(definition).toBeDefined()
    const result = await definition?.execute(
      { command: 'parse', appVer: 'not-a-version' },
      { agent: fakeAgent(), signal: new AbortController().signal } as never,
    )
    expect(result).toMatchObject({ exitCode: expect.any(Number) })
  })

  it('falls back to the process directory when no agent is attached', async () => {
    const { ctx, registrations } = fakeContext(process.cwd())
    registerCodingTools(ctx)
    const definition = registrations.get('yxspec_build_fix_context')?.definition
    expect(definition).toBeDefined()
    const result = await definition?.execute(
      { failureRecordJson: 'definitely-missing-fix-record.json' },
      { signal: new AbortController().signal } as never,
    )
    expect(result).toMatchObject({ exitCode: expect.any(Number), data: null })
  })
})
