/**
 * ui-session-panel plugin halves: the browser entry's dictionaries, fold
 * control Factory, the Environment and Subagents section pages, the project
 * configuration dialog and its project-menu command, the Environment section,
 * and the project row against the real SlotRegistry, the inject faces those
 * entries receive, the section roster projection, fiber teardown removing every
 * contribution (HMR safety), and the inert node entry.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { MenuRegistry } from '@deepseek-ai/dsh-client-ui-context-menu/src/client/registry.ts'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { resolveSlotLabel } from '@deepseek-ai/dsh-client-ui-slots'
import { stubConfigForm } from '@deepseek-ai/dsh-client-test-runtime'
import { apply as applyLocale, inject as localeInject } from '@deepseek-ai/dsh-client-locale/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/types'
import { apply, inject } from '../src/client/index.ts'
import type {
  ProjectConfigDialogInjected, ProjectRowInjected, SectionPageInjected,
} from '../src/client/slots.ts'
import { apply as applyNode } from '../src/index.ts'

const SID = 'session-1' as SessionId

afterEach(() => {
  vi.restoreAllMocks()
})

/** Boot the browser half over a real slot tree, context menus, and the overlay list. */
async function bench() {
  const ctx = new Context()
  await ctx.plugin(SlotRegistry).await()
  ctx.slots.register({
    name: 'root',
    children: {
      'conversation.view': { kind: 'list', scope: 'session' },
      'shell.overlay': { kind: 'list', scope: 'root' },
      'contextMenu.icon': { kind: 'keyed', scope: 'root', inline: true },
    },
  } as never, () => null)
  const menuRegistry = new MenuRegistry(vi.fn())
  const contextMenus = {
    register: menuRegistry.register.bind(menuRegistry),
    resolve: menuRegistry.resolve.bind(menuRegistry),
    active: createSnapshotStore(null),
    open: vi.fn(),
    close: vi.fn(),
  }
  ctx.provide('contextMenus', contextMenus as never)
  const host = { home: '/Users/me', isLoopback: true }
  ctx.provide('connection', { api: { settings: {} }, isLoopback: false } as never)
  ctx.provide('remote', { $on: () => () => {}, $host: host } as never)
  ctx.provide('configForms', { developerTools: { enabled: createSnapshotStore(true) }, get: () => stubConfigForm().scope } as never)
  await ctx.plugin({ inject: localeInject, apply: applyLocale }).await()
  ctx.locale.setLocale('zh')
  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber.await()
  return { ctx, fiber, host, contextMenus, menuRegistry }
}

/** Inject face of one registration, called for the test Session when the entry is session-scoped. */
function faceOf(ctx: Context, slot: string, id: string | undefined): unknown {
  const entry = ctx.slots.entries(slot as never).find(candidate => candidate.options.id === id)
  const face = entry?.inject as ((sessionId: SessionId) => unknown) | undefined
  if (face === undefined) throw new Error(`${slot} entry ${id ?? '(single)'} registered no inject face`)
  return face(SID)
}

describe('ui-session-panel browser half', () => {
  it('declares the services it binds', () => {
    expect(inject).toEqual(['contextMenus', 'slots', 'locale', 'remote'])
  })

  it('registers the fold control and row details Factories, the Environment and Subagents pages, the project configuration dialog, the Environment section, and the project row', async () => {
    const { ctx } = await bench()
    expect(ctx.slots.snapshot('factory:conversation.section.fold')).toHaveLength(1)
    expect(ctx.slots.snapshot('factory:conversation.section.details')).toHaveLength(1)
    const pages = [
      // The Environment page's tab is named for the process this deployment follows.
      { id: 'environment', order: 20, label: 'ASPICE4.0' },
      { id: 'subagents', order: 30, label: '子智能体' },
    ]
    for (const page of pages) {
      const view = ctx.slots.entries('conversation.view').find(entry => entry.options.id === page.id)
      expect(view?.options.order).toBe(page.order)
      expect(resolveSlotLabel(view?.options.label)).toBe(page.label)
    }
    // The Config tab is gone: the project configuration sections render inside the dialog.
    expect(ctx.slots.entries('conversation.view').some(entry => entry.options.id === 'config')).toBe(false)
    const dialog = ctx.slots.entries('shell.overlay').find(entry => entry.options.id === 'session-panel.project-config')
    expect(dialog).toBeDefined()
    expect(dialog?.locale).toBe('sessionPanel')
    expect(ctx.slots.entries('contextMenu.icon').map(entry => entry.options.key)).toEqual(['session-panel.project-config'])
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

  it('projects each section list\'s own roster in the active locale and keeps it stable between changes', async () => {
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

  it('gives each section list its own roster, including the project configuration sections', async () => {
    const { ctx } = await bench()
    const disposeSubagent = ctx.slots.register({ name: 'conversation.subagents.section', id: 'subagents', order: 0, label: '子智能体' }, () => null)
    const disposeConfig = ctx.slots.register({ name: 'conversation.config.section', id: 'repositories', order: 0, label: '代码库路径' }, () => null)
    const subagents = (faceOf(ctx, 'conversation.view', 'subagents') as SectionPageInjected).hooks.sections
    const config = (faceOf(ctx, 'shell.overlay', 'session-panel.project-config') as ProjectConfigDialogInjected).hooks.sections
    expect(subagents.getSnapshot()).toEqual([{ id: 'subagents', label: '子智能体' }])
    expect(config.getSnapshot()).toEqual([{ id: 'repositories', label: '代码库路径' }])
    disposeSubagent()
    disposeConfig()
    expect(subagents.getSnapshot()).toEqual([])
    expect(config.getSnapshot()).toEqual([])
  })

  it('offers Edit project directly below Show in folder and opens the configuration dialog for that project', async () => {
    const { ctx, contextMenus, menuRegistry } = await bench()
    expect(menuRegistry).toBeDefined()
    const dialog = faceOf(ctx, 'shell.overlay', 'session-panel.project-config') as ProjectConfigDialogInjected
    expect(dialog.hooks.request.getSnapshot()).toBeNull()
    // Neighbours around the contributed action: the reveal command is order 200 and the
    // destructive delete is order 300, so the edit command sits between them.
    contextMenus.register({
      id: 'test.reveal', target: 'workspace', order: 200,
      resolve: () => [{ id: 'reveal', label: '在文件夹显示' }],
    })
    contextMenus.register({
      id: 'test.delete', target: 'workspace', order: 300,
      resolve: () => [{ id: 'delete', label: '删除项目', separatorBefore: true }],
    })
    const target = { kind: 'workspace' as const, value: { workspaceId: 'ws-1' as WorkspaceId, path: '/work/ivi', displayTitle: 'ivi' } }
    const menu = contextMenus.resolve(target)
    await menu.ready
    const actions = menu.source.getSnapshot()
    expect(actions.map(action => action.id)).toEqual([
      'test.reveal/reveal',
      'session-panel.edit-project/edit',
      'test.delete/delete',
    ])
    expect(actions[1]).toMatchObject({ label: '编辑项目', icon: { key: 'session-panel.project-config' } })

    menu.select('session-panel.edit-project/edit')
    expect(dialog.hooks.request.getSnapshot()).toEqual({ workspaceId: 'ws-1' })
    dialog.close()
    expect(dialog.hooks.request.getSnapshot()).toBeNull()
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
    const { ctx, fiber, contextMenus } = await bench()
    await fiber.dispose()
    expect(ctx.slots.snapshot('factory:conversation.section.fold')).toHaveLength(0)
    expect(ctx.slots.snapshot('factory:conversation.section.details')).toHaveLength(0)
    expect(ctx.slots.entries('conversation.view')).toHaveLength(0)
    expect(ctx.slots.entries('conversation.environment.section')).toHaveLength(0)
    expect(ctx.slots.entries('shell.overlay')).toHaveLength(0)
    expect(ctx.slots.entries('contextMenu.icon')).toHaveLength(0)
    const menu = contextMenus.resolve({
      kind: 'workspace', value: { workspaceId: 'ws-1' as WorkspaceId, displayTitle: 'ivi' },
    })
    await menu.ready
    expect(menu.source.getSnapshot()).toEqual([])
    menu.dispose()
  })
})

describe('ui-session-panel node half', () => {
  it('contributes no host behavior', () => {
    expect(applyNode).not.toThrow()
  })
})
