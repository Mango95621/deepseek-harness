/**
 * ui-session-panel plugin halves: the browser entry's dictionaries, fold
 * control Factory, the three section pages, the Environment section, and the
 * project row against the real SlotRegistry, the inject faces those entries
 * receive, the section roster projection, fiber teardown removing every
 * contribution (HMR safety), and the inert node entry.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { resolveSlotLabel } from '@deepseek-ai/dsh-client-ui-slots'
import { stubConfigForm } from '@deepseek-ai/dsh-client-test-runtime'
import { apply as applyLocale, inject as localeInject } from '@deepseek-ai/dsh-client-locale/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { apply, inject } from '../src/client/index.ts'
import type { ProjectRowInjected, SectionPageInjected } from '../src/client/slots.ts'
import { apply as applyNode } from '../src/index.ts'

const SID = 'session-1' as SessionId

afterEach(() => {
  vi.restoreAllMocks()
})

/** Boot the browser half over a real slot tree that declares the Conversation View list. */
async function bench() {
  const ctx = new Context()
  await ctx.plugin(SlotRegistry).await()
  ctx.slots.register({
    name: 'root',
    children: {
      'conversation.view': { kind: 'list', scope: 'session' },
    },
  } as never, () => null)
  const host = { home: '/Users/me', isLoopback: true }
  ctx.provide('connection', { api: { settings: {} }, isLoopback: false } as never)
  ctx.provide('remote', { $on: () => () => {}, $host: host } as never)
  ctx.provide('configForms', { developerTools: { enabled: createSnapshotStore(true) }, get: () => stubConfigForm().scope } as never)
  await ctx.plugin({ inject: localeInject, apply: applyLocale }).await()
  ctx.locale.setLocale('zh')
  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber.await()
  return { ctx, fiber, host }
}

/** Inject face of one registration, called for the test Session. */
function faceOf(ctx: Context, slot: string, id: string | undefined): unknown {
  const entry = ctx.slots.entries(slot as never).find(candidate => candidate.options.id === id)
  const face = entry?.inject as ((sessionId: SessionId) => unknown) | undefined
  if (face === undefined) throw new Error(`${slot} entry ${id ?? '(single)'} registered no inject face`)
  return face(SID)
}

describe('ui-session-panel browser half', () => {
  it('declares the services it binds', () => {
    expect(inject).toEqual(['slots', 'locale', 'remote'])
  })

  it('registers the fold control and row details Factories, the three section pages, the Environment section, and the project row', async () => {
    const { ctx } = await bench()
    expect(ctx.slots.snapshot('factory:conversation.section.fold')).toHaveLength(1)
    expect(ctx.slots.snapshot('factory:conversation.section.details')).toHaveLength(1)
    const pages = [
      // The Environment page's tab is named for the process this deployment follows.
      { id: 'environment', order: 20, label: 'ASPICE4.0' },
      { id: 'subagents', order: 30, label: '子智能体' },
      { id: 'config', order: 40, label: '配置' },
    ]
    for (const page of pages) {
      const view = ctx.slots.entries('conversation.view').find(entry => entry.options.id === page.id)
      expect(view?.options.order).toBe(page.order)
      expect(resolveSlotLabel(view?.options.label)).toBe(page.label)
    }
    // Each page owns the section list it draws, and the Environment page owns
    // the rows of its built-in section.
    expect(ctx.slots.spec('conversation.environment.section')).toBeDefined()
    expect(ctx.slots.spec('conversation.environment.section.actions')).toBeDefined()
    expect(ctx.slots.spec('conversation.subagents.section')).toBeDefined()
    expect(ctx.slots.spec('conversation.subagents.section.actions')).toBeDefined()
    expect(ctx.slots.spec('conversation.config.section')).toBeDefined()
    expect(ctx.slots.spec('conversation.environment.row')).toBeDefined()
    const section = ctx.slots.entries('conversation.environment.section').find(entry => entry.options.id === 'environment')
    expect(section?.options.order).toBe(0)
    expect(ctx.slots.entries('conversation.environment.row').map(entry => entry.options.id)).toEqual(['project'])
  })

  it('projects each page\'s own section roster in the active locale and keeps it stable between changes', async () => {
    const { ctx } = await bench()
    const view = faceOf(ctx, 'conversation.view', 'environment') as SectionPageInjected
    const roster = view.hooks.sections
    const first = roster.getSnapshot()
    expect(first).toEqual([{ id: 'environment', label: '环境' }])
    expect(roster.getSnapshot()).toBe(first)
    const listener = vi.fn()
    const off = roster.subscribe(listener)
    ctx.locale.setLocale('en')
    expect(listener).toHaveBeenCalled()
    expect(roster.getSnapshot()).toEqual([{ id: 'environment', label: 'Environment' }])

    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const dispose = ctx.slots.register({ name: 'conversation.environment.section', id: 'untitled', order: 5 }, () => null)
    expect(roster.getSnapshot()).toEqual([{ id: 'environment', label: 'Environment' }])
    roster.getSnapshot()
    expect(error).toHaveBeenCalledTimes(1)
    ctx.locale.setLocale('zh')
    roster.getSnapshot()
    expect(error).toHaveBeenCalledTimes(1)
    dispose()
    off()
  })

  it('gives each page the roster of its own section list, not of another page\'s', async () => {
    const { ctx } = await bench()
    const dispose = ctx.slots.register({ name: 'conversation.subagents.section', id: 'subagents', order: 0, label: '子智能体' }, () => null)
    const subagents = (faceOf(ctx, 'conversation.view', 'subagents') as SectionPageInjected).hooks.sections
    const config = (faceOf(ctx, 'conversation.view', 'config') as SectionPageInjected).hooks.sections
    expect(subagents.getSnapshot()).toEqual([{ id: 'subagents', label: '子智能体' }])
    expect(config.getSnapshot()).toEqual([])
    dispose()
    expect(subagents.getSnapshot()).toEqual([])
  })

  it('gives the project row the Host facts and follows connection resets', async () => {
    const { ctx, host } = await bench()
    const row = faceOf(ctx, 'conversation.environment.row', 'project') as ProjectRowInjected
    expect(row.hooks.host.getSnapshot()).toBe(host)
    const listener = vi.fn()
    const off = row.hooks.host.subscribe(listener)
    ctx.emit('connection/reset' as never)
    expect(listener).toHaveBeenCalledTimes(1)
    off()
  })

  it('removes every contribution with the fiber (HMR safety)', async () => {
    const { ctx, fiber } = await bench()
    await fiber.dispose()
    expect(ctx.slots.snapshot('factory:conversation.section.fold')).toHaveLength(0)
    expect(ctx.slots.snapshot('factory:conversation.section.details')).toHaveLength(0)
    expect(ctx.slots.entries('conversation.view')).toHaveLength(0)
    expect(ctx.slots.entries('conversation.environment.section')).toHaveLength(0)
  })
})

describe('ui-session-panel node half', () => {
  it('contributes no host behavior', () => {
    expect(applyNode).not.toThrow()
  })
})
