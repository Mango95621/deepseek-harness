/**
 * The packaged architecture skill: what a deployment's Sessions load when it asks for the
 * guidance, rendered from the same table the gate refuses writes by.
 * @module
 */

import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { SkillProvider, SkillProviderControl } from '@deepseek-ai/dsh-skill'
import { ARCHITECTURE_SKILL_NAME, architectureSkillProvider, renderArchitectureSkill, skillSection } from '../src/architecture.ts'
import type { ArchProfile } from '../src/index.ts'
import * as archGate from '../src/index.ts'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup()
  cleanups.length = 0
})

/** A standard whose project documents were not read, so only its layers and rules render. */
const UNREAD: ArchProfile = {
  id: 'unread-standard',
  detect: { markers: ['place'] },
  layers: [{ name: 'one', rank: 1, paths: ['place'] }],
}

describe('the skill body', () => {
  it('carries every shipped standard', () => {
    const body = renderArchitectureSkill()
    for (const profile of ['yx-os-app', 'yx-os-mcu', 'yx-os-app-src']) expect(body).toContain(`## ${profile}`)
  })

  it('renders the layer table the gate enforces', () => {
    const body = renderArchitectureSkill()
    expect(body).toContain('| rank | 层 | 目录（工程根相对） | 档位 | 允许的调用方 |')
    expect(body).toContain('`YX_CommonLib`')
    expect(body).toContain('`source/hal/aclib`')
    expect(body).toContain('完全冻结（整体替换）')
    expect(body).toContain('仅 dal、hal')
  })

  it('carries what a document said about modules, channels, and landing work', () => {
    const body = renderArchitectureSkill()
    expect(body).toContain('13 个业务 App 各自独立进程')
    expect(body).toContain('@Binds @IntoMap @SkillIdKey')
    expect(body).toContain('新代码怎么落位')
  })

  it('renders a standard with no architecture prose from its layers and rules alone', () => {
    const section = skillSection(UNREAD)
    expect(section).toContain('## unread-standard')
    expect(section).toContain('`place`')
    expect(section).toContain('依赖只能向下')
    expect(section).not.toContain('运行形态')
  })
})

describe('the provider', () => {
  it('lists one bundled candidate', async () => {
    const provider = architectureSkillProvider()
    const listed = await provider.list({})
    if (!Array.isArray(listed)) throw new Error('expected a complete candidate list')
    expect(listed).toHaveLength(1)
    expect(listed[0]).toMatchObject({
      name: ARCHITECTURE_SKILL_NAME,
      source: 'bundled',
      locator: null,
      invocation: { modelInvocable: true, userInvocable: true },
    })
  })

  it('serves the body it renders', async () => {
    const provider = architectureSkillProvider()
    const listed = await provider.list({})
    if (!Array.isArray(listed)) throw new Error('expected a complete candidate list')
    const candidate = listed[0]
    if (candidate === undefined) throw new Error('expected one candidate')
    const definition = await provider.get(candidate, {})
    if (definition === undefined) throw new Error('expected a skill body')
    expect(definition.content).toBe(renderArchitectureSkill())
    expect(definition.provider).toBe(ARCHITECTURE_SKILL_NAME)
  })
})

/** The skills service a deployment would compose, recording what the gate registers. */
function skillsStub(registered: SkillProvider[]) {
  return {
    registerProvider: (create: (control: SkillProviderControl) => SkillProvider) => {
      registered.push(create({} as SkillProviderControl))
      return () => undefined
    },
  }
}

/** Mount the gate over a bare pipeline and a skills stub. */
async function mount(config: Parameters<typeof archGate.apply>[1], withSkills: boolean) {
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  ctx.provide('workingDirectory', { get: () => '/tmp' } as never)
  const registered: SkillProvider[] = []
  if (withSkills) ctx.provide('skills', skillsStub(registered) as never)
  await ctx.plugin(archGate, config)
  return registered
}

describe('the skill a deployment asks for', () => {
  it('registers the provider when the deployment turns it on', async () => {
    const registered = await mount({ agentSkill: true }, true)
    expect(registered).toHaveLength(1)
    const listed = await registered[0]?.list({})
    if (!Array.isArray(listed)) throw new Error('expected a complete candidate list')
    expect(listed[0]?.name).toBe(ARCHITECTURE_SKILL_NAME)
  })

  it('registers nothing when the deployment leaves it off', async () => {
    const registered = await mount({}, true)
    expect(registered).toEqual([])
  })

  it('refuses the load when asked for it without a skills service', async () => {
    await expect(mount({ agentSkill: true }, false)).rejects.toThrow('没有可用的 skills 服务')
  })
})
