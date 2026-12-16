/**
 * The right sidebar's Git page type: the optional-service lookups, what the pill
 * does with the sidebar, and the three-stage registration that must come apart
 * as one.
 *
 * The service is optional in both directions — a host may have no right sidebar
 * at all, and a host that has one may implement only the original `openTab` —
 * so every capability question is answered by what the face actually offers.
 * Registration failure has to leave no half-built page type behind: the `id`
 * stays taken for the session, so a type registered without its body would open
 * an empty pane and never be replaceable.
 */
import { describe, expect, it } from 'vitest'
import { Fragment } from 'react'
import {
  SIDEBAR_ID, SIDEBAR_KIND, closeSidebarIfOnlyGit, openSidebarTab, registerSidebarTab,
  sidebarController, sidebarOnlyGitOpen, sidebarRegistry,
} from '../src/client/sidebar.ts'
import { Panel } from '../src/client/Panel.tsx'
import { PluginIcon } from '../src/client/icons.tsx'
import { NS } from '../src/client/namespace.ts'
import type { ClientCtx } from '../src/client/rpc.ts'
import type { GitKey } from '../src/client/locales.ts'
import type { SidebarRightTabDefinition } from '../src/client/sidebar-types.ts'
import type { SidebarRightTabsFace } from '../src/client/sidebar.ts'

const t = (key: GitKey): string => String(key)

/** A client context whose only interesting part is the service store. */
function ctxWith (services: Record<string, unknown>, overrides: Partial<ClientCtx> = {}): ClientCtx {
  return {
    get: (key: string) => services[key],
    effect: () => {},
    on: () => () => {},
    inject: () => {},
    slots: { inject: () => undefined, register: () => undefined },
    locale: { register: () => undefined, bind: () => () => '' },
    ...overrides,
  }
}

/** A registry face that records nothing but accepts the type. */
const tabsFace = (): Record<string, unknown> => ({ register: () => () => {} })

/** A controller face with every capability the sidebar probes for. */
function controller (overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    openTab: () => {},
    openTabs: { getSnapshot: () => [] },
    isExpanded: () => true,
    toggleExpanded: () => {},
    ...overrides,
  }
}

describe('optional sidebar services', () => {
  it('reports no registry when the host has none', () => {
    expect(sidebarRegistry(ctxWith({}))).toBeUndefined()
  })

  it('rejects a registry face that cannot register', () => {
    expect(sidebarRegistry(ctxWith({ sidebarRightTabs: { register: 'yes' } }))).toBeUndefined()
  })

  it('accepts a registry face that can register', () => {
    const face = tabsFace()
    expect(sidebarRegistry(ctxWith({ sidebarRightTabs: face }))).toBe(face)
  })

  it('rejects a controller face that cannot open a tab', () => {
    expect(sidebarController(ctxWith({}))).toBeUndefined()
    expect(sidebarController(ctxWith({ sidebarRight: { openTab: 1 } }))).toBeUndefined()
  })

  it('accepts a controller face that can open a tab', () => {
    const face = { openTab: () => {} }
    expect(sidebarController(ctxWith({ sidebarRight: face }))).toBe(face)
  })
})

describe('openSidebarTab', () => {
  it('reports that nothing opened when the host has no sidebar', () => {
    expect(openSidebarTab(ctxWith({}))).toBe(false)
  })

  it('opens this page type and reports success', () => {
    const opened: string[] = []
    const ctx = ctxWith({ sidebarRight: controller({ openTab: (kind: string) => opened.push(kind) }) })
    expect(openSidebarTab(ctx)).toBe(true)
    expect(opened).toEqual([SIDEBAR_KIND])
  })

  it('reports failure when the controller refuses the open', () => {
    const ctx = ctxWith({ sidebarRight: controller({ openTab: () => { throw new Error('closed') } }) })
    expect(openSidebarTab(ctx)).toBe(false)
  })
})

describe('sidebarOnlyGitOpen', () => {
  const ctxFor = (face: Record<string, unknown>): ClientCtx => ctxWith({ sidebarRight: face })

  it('is false without a controller or a session', () => {
    expect(sidebarOnlyGitOpen(ctxWith({}), 's1')).toBe(false)
    expect(sidebarOnlyGitOpen(ctxFor(controller()), undefined)).toBe(false)
  })

  it('is false when the host cannot report or toggle the column', () => {
    const noGeometry = { openTab: () => {}, openTabs: { getSnapshot: () => [] } }
    expect(sidebarOnlyGitOpen(ctxFor(noGeometry), 's1')).toBe(false)
  })

  it('is false when the host publishes no inventory', () => {
    const noInventory = { openTab: () => {}, isExpanded: () => true, toggleExpanded: () => {} }
    expect(sidebarOnlyGitOpen(ctxFor(noInventory), 's1')).toBe(false)
    expect(sidebarOnlyGitOpen(ctxFor(controller({ openTabs: {} })), 's1')).toBe(false)
  })

  it('is false while the column is collapsed', () => {
    expect(sidebarOnlyGitOpen(ctxFor(controller({ isExpanded: () => false })), 's1')).toBe(false)
  })

  it('is false when the inventory is not a list', () => {
    const face = controller({ openTabs: { getSnapshot: () => null } })
    expect(sidebarOnlyGitOpen(ctxFor(face), 's1')).toBe(false)
  })

  it('is false when this session has no tab open', () => {
    const face = controller({ openTabs: { getSnapshot: () => [{ sessionId: 'other', kind: SIDEBAR_KIND }] } })
    expect(sidebarOnlyGitOpen(ctxFor(face), 's1')).toBe(false)
  })

  it('is false when another page type is open beside this one', () => {
    const face = controller({ openTabs: { getSnapshot: () => [{ sessionId: 's1', kind: SIDEBAR_KIND }, { sessionId: 's1', kind: 'files' }] } })
    expect(sidebarOnlyGitOpen(ctxFor(face), 's1')).toBe(false)
  })

  it('is true when this session holds only Git pages, whatever other sessions show', () => {
    const face = controller({ openTabs: { getSnapshot: () => [{ sessionId: 's1', kind: SIDEBAR_KIND }, { sessionId: 's2', kind: 'files' }] } })
    expect(sidebarOnlyGitOpen(ctxFor(face), 's1')).toBe(true)
  })

  it('is false when the host throws while answering', () => {
    const face = controller({ isExpanded: () => { throw new Error('gone') } })
    expect(sidebarOnlyGitOpen(ctxFor(face), 's1')).toBe(false)
  })
})

describe('closeSidebarIfOnlyGit', () => {
  it('leaves anything but a lone Git page to the caller', () => {
    const toggled: number[] = []
    const face = controller({ openTabs: { getSnapshot: () => [{ sessionId: 's1', kind: 'files' }] }, toggleExpanded: () => toggled.push(1) })
    expect(closeSidebarIfOnlyGit(ctxWith({ sidebarRight: face }), 's1')).toBe(false)
    expect(toggled).toEqual([])
  })

  it('collapses the column when its only page is this one', () => {
    const toggled: number[] = []
    const face = controller({ openTabs: { getSnapshot: () => [{ sessionId: 's1', kind: SIDEBAR_KIND }] }, toggleExpanded: () => toggled.push(1) })
    expect(closeSidebarIfOnlyGit(ctxWith({ sidebarRight: face }), 's1')).toBe(true)
    expect(toggled).toEqual([1])
  })

  it('gives up when the controller it resolves no longer collapses columns', () => {
    // The controller is resolved again for the collapse; a host that swaps the
    // face between the two reads must not be collapsed through a stale one.
    const capable = controller({ openTabs: { getSnapshot: () => [{ sessionId: 's1', kind: SIDEBAR_KIND }] } })
    const crippled = controller({ toggleExpanded: undefined })
    let nth = 0
    const ctx = ctxWith({ sidebarRight: capable }, { get: () => (nth++ === 0 ? capable : crippled) })
    expect(closeSidebarIfOnlyGit(ctx, 's1')).toBe(false)
  })

  it('reports failure when collapsing throws', () => {
    const face = controller({ openTabs: { getSnapshot: () => [{ sessionId: 's1', kind: SIDEBAR_KIND }] }, toggleExpanded: () => { throw new Error('pinned') } })
    expect(closeSidebarIfOnlyGit(ctxWith({ sidebarRight: face }), 's1')).toBe(false)
  })
})

describe('registerSidebarTab', () => {
  it('returns nothing when the host has no right sidebar', () => {
    expect(registerSidebarTab(ctxWith({}), t)).toBeUndefined()
  })

  it('returns nothing when the registry refuses the type', () => {
    const ctx = ctxWith({ sidebarRightTabs: { register: () => { throw new Error('taken') } } })
    expect(registerSidebarTab(ctx, t)).toBeUndefined()
  })

  it('registers the type, its body seat and its title seat under one id', () => {
    const defined: SidebarRightTabDefinition[] = []
    const seats: string[] = []
    const keys: unknown[] = []
    const tabs: SidebarRightTabsFace = { register: (definition) => { defined.push(definition); return () => {} } }
    const ctx = ctxWith({ sidebarRightTabs: tabs }, {
      slots: {
        inject: (_name, provider) => provider(),
        register: (registration) => { seats.push(String(registration.name)); keys.push(registration.key); return () => {} },
      },
    })
    registerSidebarTab(ctx, t)
    expect(defined).toHaveLength(1)
    expect(defined[0]?.id).toBe(SIDEBAR_ID)
    expect(defined[0]?.kind).toBe(SIDEBAR_KIND)
    expect(defined[0]?.priority).toBe('extension')
    expect(defined[0]?.keepMounted).toBe(true)
    expect(defined[0]?.title(SIDEBAR_ID)).toBe(t('panel.tab'))
    // The body and the chip are keyed by the same identity as the type itself.
    expect(seats).toEqual(['sidebar.right.pane.tab', 'sidebar.right.pane.tab.title'])
    expect(keys).toEqual([SIDEBAR_ID, SIDEBAR_ID])
  })

  it('publishes a guide entry in the extension band', () => {
    const defined: SidebarRightTabDefinition[] = []
    const tabs: SidebarRightTabsFace = { register: (definition) => { defined.push(definition); return () => {} } }
    registerSidebarTab(ctxWith({ sidebarRightTabs: tabs }), t)
    const guide = defined[0]?.guide ?? []
    expect(guide).toHaveLength(1)
    expect(guide[0]?.id).toBe('git-panel')
    expect(guide[0]?.order).toBe(30)
    expect(guide[0]?.icon).toBe(PluginIcon)
    expect(guide[0]?.title()).toBe(t('panel.tab'))
    expect(guide[0]?.description?.()).toBe(t('sidebar.guideDescription'))
  })

  it('rolls the whole registration back, newest seat first', () => {
    const released: string[] = []
    const ctx = ctxWith({ sidebarRightTabs: { register: () => () => released.push('type') } }, {
      slots: {
        inject: (_name, provider) => provider(),
        register: registration => () => released.push(String(registration.name)),
      },
    })
    const rollback = registerSidebarTab(ctx, t)
    expect(rollback).toBeTypeOf('function')
    rollback?.()
    expect(released).toEqual(['sidebar.right.pane.tab.title', 'sidebar.right.pane.tab', 'type'])
  })

  it('repeats the same newest-first order when the disposer runs again', () => {
    // The seats' disposers are idempotent and the registry's disposer may be
    // called more than once; reversing the array in place would silently swap
    // the order from the second call on.
    const released: string[] = []
    const ctx = ctxWith({ sidebarRightTabs: { register: () => () => released.push('type') } }, {
      slots: {
        inject: (_name, provider) => provider(),
        register: registration => () => released.push(String(registration.name)),
      },
    })
    const rollback = registerSidebarTab(ctx, t)
    rollback?.()
    rollback?.()
    expect(released).toEqual([
      'sidebar.right.pane.tab.title', 'sidebar.right.pane.tab', 'type',
      'sidebar.right.pane.tab.title', 'sidebar.right.pane.tab', 'type',
    ])
  })

  it('rolls back the type when a seat cannot be declared', () => {
    const released: string[] = []
    const ctx = ctxWith({ sidebarRightTabs: { register: () => () => released.push('type') } }, {
      slots: {
        inject: (name) => { if (name === 'sidebar.right.pane.tab.title') throw new Error('seat missing'); return () => released.push(name) },
        register: () => undefined,
      },
    })
    expect(registerSidebarTab(ctx, t)).toBeUndefined()
    expect(released).toContain('type')
  })

  it('keeps releasing after a seat disposer throws', () => {
    const released: string[] = []
    const ctx = ctxWith({ sidebarRightTabs: { register: () => () => released.push('type') } }, {
      slots: {
        inject: (_name, provider) => provider(),
        register: (registration) => {
          const name = String(registration.name)
          return () => { released.push(name); if (name === 'sidebar.right.pane.tab.title') throw new Error('already released') }
        },
      },
    })
    registerSidebarTab(ctx, t)?.()
    expect(released).toEqual(['sidebar.right.pane.tab.title', 'sidebar.right.pane.tab', 'type'])
  })

  it('tolerates a seat declaration that hands back no disposer', () => {
    const released: string[] = []
    const ctx = ctxWith({ sidebarRightTabs: { register: () => () => released.push('type') } }, {
      slots: { inject: () => {}, register: () => undefined },
    })
    const rollback = registerSidebarTab(ctx, t)
    rollback?.()
    expect(released).toEqual(['type'])
  })
})

describe('the registered sidebar body', () => {
  function registeredBody (): (props: Record<string, unknown>) => unknown {
    let body: ((props: Record<string, unknown>) => unknown) | undefined
    const ctx = ctxWith({ sidebarRightTabs: { register: () => () => {} } }, {
      slots: {
        inject: (_name, provider) => provider(),
        register: (registration, component) => {
          if (registration.name === 'sidebar.right.pane.tab') body = component as (props: Record<string, unknown>) => unknown
          return () => {}
        },
      },
    })
    registerSidebarTab(ctx, t)
    if (body === undefined) throw new Error('the body seat was never registered')
    return body
  }

  function elementOf (
    body: (props: Record<string, unknown>) => unknown,
    props: Record<string, unknown>,
  ): { type: unknown; props: Record<string, unknown> } {
    return body(props) as { type: unknown; props: Record<string, unknown> }
  }

  it('renders the panel from the tab record it is given', () => {
    const body = registeredBody()
    const el = elementOf(body, {
      sessionId: 's1',
      useTabInfo: () => ({ tab: { visible: true } }),
      useProjection: () => undefined,
      useContextMenu: () => undefined,
    })
    expect(el.type).toBe(Panel)
    expect(el.props.sessionId).toBe('s1')
    expect(el.props.host).toBe('sidebar')
    expect(el.props.visible).toBe(true)
    expect(el.props.t).toBe(t)
  })

  it('treats an absent tab visibility as visible', () => {
    const body = registeredBody()
    // A body mounted before its tab record commits cannot ask for the record.
    const el = elementOf(body, { sessionId: 's1', useTabInfo: () => { throw new Error('not committed') } })
    expect(el.props.visible).toBeUndefined()
    expect('visible' in el.props).toBe(false)
  })

  it('forwards the platform hooks only when the seat supplies them', () => {
    const body = registeredBody()
    const useProjection = (): unknown => undefined
    const useContextMenu = (): unknown => undefined
    const withBoth = elementOf(body, { sessionId: 's1', useTabInfo: () => ({ tab: { visible: false } }), useProjection, useContextMenu })
    expect(withBoth.props.visible).toBe(false)
    expect(withBoth.props.useProjection).toBe(useProjection)
    expect(withBoth.props.useContextMenu).toBe(useContextMenu)

    const withNeither = elementOf(body, { sessionId: 's1', useTabInfo: () => ({ tab: { visible: true } }) })
    expect('useProjection' in withNeither.props).toBe(false)
    expect('useContextMenu' in withNeither.props).toBe(false)
  })

  it('gives the type a chip title led by the app glyph', () => {
    let title: (() => { type: unknown; props: { children: Array<{ type: unknown; props: Record<string, unknown> }> } }) | undefined
    const defined: SidebarRightTabDefinition[] = []
    const tabs: SidebarRightTabsFace = { register: (definition) => { defined.push(definition); return () => {} } }
    const ctx = ctxWith({ sidebarRightTabs: tabs }, {
      slots: {
        inject: (_name, provider) => provider(),
        register: (registration, component) => {
          if (registration.name === 'sidebar.right.pane.tab.title') title = component as typeof title
          return () => {}
        },
      },
    })
    registerSidebarTab(ctx, t)
    if (title === undefined) throw new Error('the title seat was never registered')
    const chip = title()
    expect(chip.type).toBe(Fragment)
    const [icon, label] = chip.props.children
    if (icon === undefined || label === undefined) throw new Error('the chip leads with a glyph and a label')
    expect(icon.type).toBe(PluginIcon)
    expect(icon.props.size).toBe(16)
    expect(label.props.children).toBe(t('panel.tab'))
    expect(defined[0]?.guide?.[0]?.description?.()).toBe(t('sidebar.guideDescription'))
  })

  it('declares its dictionaries under the plugin namespace', () => {
    const seats: Array<Record<string, unknown>> = []
    const ctx = ctxWith({ sidebarRightTabs: { register: () => () => {} } }, {
      slots: {
        inject: (_name, provider) => provider(),
        register: (registration) => { seats.push(registration); return () => {} },
      },
    })
    registerSidebarTab(ctx, t)
    expect(seats[0]?.locale).toBe(NS)
  })
})
