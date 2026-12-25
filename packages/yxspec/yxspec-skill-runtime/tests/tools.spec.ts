/**
 * The skill-runtime plugin entry and tool registration.
 *
 * The seven shared protocol tools register under the YXSpec project guard and
 * resolve the calling agent's working directory before invoking their module.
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
import * as runtime from '../src/index.ts'
import { registerSkillRuntimeTools } from '../src/tools.ts'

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
  return { session: { id: 'runtime-agent' } } as never
}

describe('yxspec-skill-runtime plugin', () => {
  it('declares its loader identity and injected services', () => {
    expect(runtime.name).toBe('yxspec-skill-runtime')
    expect(runtime.inject).toEqual(['tools', 'workingDirectory', 'workspaceRegistry'])
  })

  it('registers all seven protocol tools through apply', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-skill-runtime-tools-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const { ctx, registrations } = fakeContext(root)
    runtime.apply(ctx)
    expect([...registrations.keys()].sort()).toEqual([
      'yxspec_fault_record', 'yxspec_fault_report', 'yxspec_ledger_command',
      'yxspec_ledger_report', 'yxspec_ledger_step', 'yxspec_skill_inject',
      'yxspec_snapshot_checkpoint',
    ])
    for (const { definition, options } of registrations.values()) {
      expect(definition.description.length).toBeGreaterThan(0)
      expect(options.when).toBeTypeOf('function')
    }
  })

  it('activates only in a project declaring a YXSpec process', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-skill-runtime-guard-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const { ctx, registrations } = fakeContext(root)
    registerSkillRuntimeTools(ctx)
    const when = registrations.get('yxspec_ledger_step')?.options.when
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
    const root = await mkdtemp(join(tmpdir(), 'dsh-skill-runtime-exec-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    await mkdir(join(root, 'project'), { recursive: true })
    const { ctx, registrations } = fakeContext(root)
    runtime.apply(ctx)
    const definition = registrations.get('yxspec_ledger_command')?.definition
    const result = await definition?.execute(
      {},
      { agent: fakeAgent(), signal: new AbortController().signal } as never,
    )
    expect(result).toMatchObject({ exitCode: 0 })
    expect(existsSync(join(root, 'project/config/yxspec.json'))).toBe(true)
  })

  it('falls back to the process directory when no agent is attached', async () => {
    const { ctx, registrations } = fakeContext(process.cwd())
    registerSkillRuntimeTools(ctx)
    const definition = registrations.get('yxspec_skill_inject')?.definition
    const result = await definition?.execute(
      { skill: 'missing-skill-for-test' },
      { signal: new AbortController().signal } as never,
    )
    expect(result).toMatchObject({ exitCode: 1 })
  })
})
