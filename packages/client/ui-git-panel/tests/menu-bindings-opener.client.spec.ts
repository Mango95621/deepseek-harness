// @vitest-environment jsdom
/**
 * The branch-row trigger: the platform evaluates a thunk target at gesture
 * time, and a tag row needs the element the gesture landed on so the popup can
 * point at it. The opener is kept beside the captured value (a WeakMap), never
 * inside it — the value must stay JSON-serializable for the platform — and the
 * capture only counts while a gesture is running.
 */
import { expect, it } from 'vitest'

import { menuTriggerFactory } from '../src/client/testkit.ts'
import { menuOpenerOf } from '../src/client/menu-bindings.ts'
import type { MenuTriggerFactory } from '../src/client/menu-bindings.ts'
import type { MenuBindings, MenuTrigger, MenuTriggerHandlers } from '../src/client/menu-types.ts'

/** A stand-in for the row element the gesture landed on. */
function row (tag: string): HTMLElement {
  return document.createElement(tag)
}

/**
 * The gesture this face delivers: React builds a synthetic event around a real
 * dispatch, while this face stands in for the platform and hands the row the
 * slice it reads — the element the gesture landed on.
 */
interface Gesture {
  readonly currentTarget: HTMLElement
}

/** The row handlers this face forwards, and the props it hands back. */
interface GestureHandlers {
  readonly tabIndex?: number | undefined
  readonly onContextMenu?: ((event: Gesture) => void) | undefined
  readonly onKeyDown?: ((event: Gesture) => void) | undefined
}

/** The factory as this face views it: the real bind, with the props it returns
 * read through {@link GestureHandlers} rather than React's synthetic event. */
interface FaceFactory {
  bind: (...args: Parameters<MenuTriggerFactory['bind']>) => GestureHandlers
}

/**
 * Whether trigger props drive this face's gesture: the platform always supplies
 * both handlers, and this face hands them the slice a row reads (the gesture's
 * element) rather than React's synthetic event, which only a real dispatch
 * builds.
 * @param props - the trigger props the real factory returned.
 * @returns whether both handlers are present.
 */
function drivesGesture (props: MenuTriggerHandlers): props is GestureHandlers {
  return typeof props.onContextMenu === 'function' && typeof props.onKeyDown === 'function'
}

/**
 * A platform face that evaluates the target the way the popup does — inside the
 * gesture — and forwards the row's own handlers, which is what `getTriggerProps`
 * promises. `targets` keeps the thunks the factory handed over, so a case can
 * evaluate one outside a gesture too.
 */
function platform (): { targets: Array<MenuTrigger | (() => MenuTrigger) | undefined>; factory: FaceFactory } {
  const targets: Array<MenuTrigger | (() => MenuTrigger) | undefined> = []
  const bindings: MenuBindings = {
    getTriggerProps (target, handlers) {
      targets.push(target)
      return {
        tabIndex: 0,
        onContextMenu: (event) => {
          const captured = typeof target === 'function' ? target() : target
          handlers?.onContextMenu?.(event)
          return captured
        },
        onKeyDown: (event) => {
          const captured = typeof target === 'function' ? target() : target
          handlers?.onKeyDown?.(event)
          return captured
        },
      }
    },
  }
  const factory = menuTriggerFactory(() => bindings)
  return {
    targets,
    factory: {
      bind: (...args) => {
        const props = factory.bind(...args)
        if (!drivesGesture(props)) throw new Error('the platform face must supply both handlers')
        return props
      },
    },
  }
}

/** The captured branch-tag value these cases bind; the map keys on its identity. */
const TAG = { sessionId: 's', owner: 'o', repo: '', name: 'v1', isTag: true, isCurrent: false, isRemote: false }
const BRANCH = { ...TAG, isTag: false, name: 'main' }

it('a tag row keeps the element its context-menu gesture landed on', () => {
  const { factory } = platform()
  const element = row('button')
  factory.bind('gitPanel.branch', () => TAG).onContextMenu!({ currentTarget: element })
  expect(menuOpenerOf(TAG)).toBe(element)
})

it('a tag row reached by keyboard keeps that element too', () => {
  const { factory } = platform()
  const element = row('div')
  factory.bind('gitPanel.branch', () => TAG).onKeyDown!({ currentTarget: element })
  expect(menuOpenerOf(TAG)).toBe(element)
})

it('the row\'s own handler still runs after the opener was captured', () => {
  const { factory } = platform()
  const element = row('button')
  const calls: string[] = []
  const props = factory.bind('gitPanel.branch', () => TAG, { onKeyDown: () => calls.push('row') })
  props.onKeyDown!({ currentTarget: element })
  expect(calls).toEqual(['row'])
  expect(menuOpenerOf(TAG)).toBe(element)
})

it('a value captured outside a gesture records no opener', () => {
  // The platform asks for the target again when it re-resolves an open popup;
  // there is no element to attribute the capture to then. Its own value, so a
  // capture another case made cannot answer for it.
  const unclicked = { ...TAG, name: 'never-clicked' }
  const { factory, targets } = platform()
  factory.bind('gitPanel.branch', () => unclicked)
  const deferred = targets[0]
  expect(typeof deferred, 'the platform must be able to defer the capture').toBe('function')
  if (typeof deferred !== 'function') throw new Error('the platform must be able to defer the capture')
  expect(deferred()).toEqual({ kind: 'gitPanel.branch', value: unclicked })
  expect(menuOpenerOf(unclicked), 'no gesture ever ran').toBe(null)
})

it('a plain branch row records no opener even when a gesture runs', () => {
  const { factory } = platform()
  factory.bind('gitPanel.branch', () => BRANCH).onContextMenu!({ currentTarget: row('button') })
  expect(menuOpenerOf(BRANCH)).toBe(null)
})

it('a branch row bound by value reaches the platform as that value', () => {
  const { factory, targets } = platform()
  const handlers = { tabIndex: -1 }
  expect(factory.bind('gitPanel.branch', BRANCH, handlers).tabIndex).toBe(0)
  expect(targets[0]).toEqual({ kind: 'gitPanel.branch', value: BRANCH })
})

it('a row handler that throws does not take the captured opener with it', () => {
  const { factory } = platform()
  const element = row('button')
  const props = factory.bind('gitPanel.branch', () => TAG, {
    onContextMenu: () => { throw new Error('row refused the gesture') },
  })
  expect(() => props.onContextMenu!({ currentTarget: element })).toThrow(/refused/)
  expect(menuOpenerOf(TAG)).toBe(element)
})

it('a later gesture re-attributes the same captured value', () => {
  const { factory } = platform()
  const props = factory.bind('gitPanel.branch', () => TAG)
  props.onContextMenu!({ currentTarget: row('button') })
  const second = row('a')
  props.onContextMenu!({ currentTarget: second })
  expect(menuOpenerOf(TAG), 'the newest gesture owns the popup').toBe(second)
})

it('an unbound value has no opener', () => {
  expect(menuOpenerOf({ ...TAG, name: 'never-bound' })).toBe(null)
})
