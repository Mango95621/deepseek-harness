/**
 * A minimal synchronous React-hooks runtime for unit-testing the OverviewTab
 * data hooks without a full renderer (react-test-renderer + node:test hangs on
 * the scheduler). Supports useState / useRef / useMemo / useCallback / useEffect
 * with dependency arrays, a manual `rerender`, and `flushEffects`. Deterministic
 * and exits cleanly — enough to drive fetch timing, generation guards, and the
 * detail LRU. Optional autoRender schedules renders only after changed state,
 * letting subscription tests distinguish listener updates from manual settle.
 * Not React; real browser tests cover the production renderer.
 */
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const React = require('react')

/** One hook slot: a state cell, a ref, a memo entry, or an effect entry. */
interface Slot {
  value?: unknown
  setter?: (next: unknown) => void
  current?: unknown
  deps?: unknown[] | undefined
  effect?: () => unknown
  cleanup?: unknown
}

/** The driver a mounted hook exposes to its test. */
export interface HookDriver<T> {
  readonly value: T
  rerender: () => void
  settle: () => Promise<void>
  unmount: () => void
}

function shallowEqualDeps (a: unknown[] | undefined, b: unknown[] | undefined): boolean {
  if (a === undefined || b === undefined) return false
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false
  return true
}

/** Mount `hook` (a zero-arg thunk closing over props) and return a driver. */
export function mount<T> (hook: () => T, options: { autoRender?: boolean } = {}): HookDriver<T> {
  const slots: Slot[] = []
  let index = 0
  const pendingEffects: { i: number; effect: () => unknown }[] = []
  let renderScheduled = false
  let active = true

  const dispatcher: Record<string, (...args: never[]) => unknown> = {
    useState (initial: unknown) {
      const i = index++
      if (slots[i] === undefined) {
        const setter = (next: unknown) => {
          const cur = slots[i]!.value
          const val = typeof next === 'function' ? (next as (c: unknown) => unknown)(cur) : next
          if (!Object.is(val, cur)) {
            slots[i]!.value = val
            if (options.autoRender && !renderScheduled) {
              renderScheduled = true
              queueMicrotask(() => {
                renderScheduled = false
                if (!active) return
                render()
                runEffects()
              })
            }
          }
        }
        slots[i] = { value: typeof initial === 'function' ? (initial as () => unknown)() : initial, setter }
      }
      return [slots[i]!.value, slots[i]!.setter]
    },
    useRef (initial: unknown) {
      const i = index++
      if (slots[i] === undefined) slots[i] = { current: initial }
      return slots[i]
    },
    useMemo (factory: () => unknown, deps: unknown[] | undefined) {
      const i = index++
      if (slots[i] === undefined || !shallowEqualDeps(slots[i]!.deps, deps)) {
        slots[i] = { value: factory(), deps }
      }
      return slots[i]!.value
    },
    useCallback (fn: unknown, deps: unknown[] | undefined) {
      return (dispatcher.useMemo as (f: () => unknown, d: unknown[] | undefined) => unknown)(() => fn, deps)
    },
    useSyncExternalStore (subscribe: (check: () => void) => () => void, getSnapshot: () => unknown) {
      const [, changed] = (dispatcher.useState as (i: number) => [unknown, (n: (v: number) => number) => void])(0)
      const baseline = getSnapshot()
      ;(dispatcher.useEffect as (e: () => unknown, d: unknown[]) => void)(() => {
        let current = baseline
        const check = () => {
          const next = getSnapshot()
          if (Object.is(current, next)) return
          current = next
          changed(n => n + 1)
        }
        const stop = subscribe(check)
        check()
        return stop
      }, [subscribe, getSnapshot])
      return baseline
    },
    useEffect (effect: () => unknown, deps: unknown[] | undefined) {
      const i = index++
      const prev = slots[i]
      if (prev === undefined || !shallowEqualDeps(prev.deps, deps)) {
        pendingEffects.push({ i, effect })
      }
      if (prev === undefined) slots[i] = { deps, cleanup: undefined }
      else slots[i] = { ...prev, deps }
    },
    // A single-hook driver has no child tree. Real layout/passive ordering and
    // StrictMode parent/child replay are covered in the development browser lane.
    useLayoutEffect (effect: () => unknown, deps: unknown[] | undefined) {
      (dispatcher.useEffect as (e: () => unknown, d: unknown[] | undefined) => void)(effect, deps)
    },
  }

  let lastValue: T
  function render (): T {
    index = 0
    // Test-only dispatcher shim; fail closed if either supported layout changes.
    const legacy = React.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED
    const secret = legacy?.ReactCurrentDispatcher ?? React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
    const key = legacy ? 'current' : 'H'
    if (!secret || !(key in secret)) throw new Error(`unsupported hook harness React ${React.version}`)
    const prevDispatcher = secret[key]
    secret[key] = dispatcher
    try { lastValue = hook() } finally { secret[key] = prevDispatcher }
    return lastValue
  }

  function runEffects (): void {
    const batch = pendingEffects.splice(0)
    for (const { i, effect } of batch) {
      const slot = slots[i]!
      if (slot.cleanup !== undefined) { try { (slot.cleanup as () => void)() } catch (_error) { /* ignore */ } }
      const cleanup = effect()
      slot.cleanup = typeof cleanup === 'function' ? cleanup : undefined
    }
  }

  render()
  runEffects()

  return {
    get value () { return lastValue },
    /** Re-render (props may have changed externally), then run new effects. */
    rerender () { render(); runEffects() },
    /** Await queued async work (scripted remote), then re-render + effects. */
    async settle () {
      await new Promise(r => setTimeout(r, 0))
      for (let i = 0; i < 8; i++) { render(); runEffects(); await Promise.resolve() }
    },
    unmount () {
      if (!active) return
      active = false
      for (const s of slots) if (s && typeof s.cleanup === 'function') { try { (s.cleanup as () => void)() } catch (_error) { /* ignore */ } }
    },
  }
}
