/**
 * The Git tab's composer switch (issue #171; the contract lives in AGENTS.md's
 * UI 约束).
 *
 * The conversation composer belongs to the platform, not to a view: a view
 * cannot unmount it. What it can do is hide the scrollport's
 * `[data-composer-seat]` through a stylesheet — the same seam other DSH
 * plugins use for a full-height page. The switch is a document marker rather
 * than a panel attribute because it is a profile preference: it must apply
 * before the first Git snapshot and stay live while the panel remounts on
 * every tab switch.
 *
 * The stylesheet keeps the seat whenever it holds a blocking composer
 * (approval / user question / plan review): those are the only way to answer a
 * waiting agent, so they must never be hidden.
 */
import { readConfigValue, watchConfigValue } from './settings-mirror.ts'
import type { ClientCtx } from './rpc.ts'

/** Plugin config field; absent on hosts that predate issue #171. */
export const HIDE_COMPOSER_FIELD = 'hideComposer'

/** Marker on `<html>`; the stylesheet keys on `html[data-gp-hide-composer]`. */
export const HIDE_COMPOSER_ATTR = 'data-gp-hide-composer'

/**
 * Read the preference out of one resolved config value; only a literal `true`
 * opts in.
 * @param value - the raw `hideComposer` field, or undefined when the host has none.
 * @returns true only when `value` is literally `true`.
 */
export function hideComposerFromValue(value: unknown): boolean {
  return value === true
}

/**
 * The preference as the settings mirror currently holds it.
 * @param ctx - the client context whose settings mirror supplies the config value.
 * @returns the current preference; false while the mirror holds no config value.
 */
export function readHideComposerFromConfig(ctx: ClientCtx): boolean {
  return hideComposerFromValue(readConfigValue(ctx)?.[HIDE_COMPOSER_FIELD])
}

/**
 * Follow the preference; the first answer and every later change arrive here.
 * @param ctx - the client context whose settings mirror supplies the config value.
 * @param onChange - receives each preference value that differs from the one before it.
 * @returns a disposer that stops the watch and guarantees no further `onChange` call.
 */
export function watchHideComposer(ctx: ClientCtx, onChange: (hidden: boolean) => void): () => void {
  let current = readHideComposerFromConfig(ctx)
  let stopped = false
  const stop = watchConfigValue(ctx, (value) => {
    if (stopped) return
    const next = hideComposerFromValue(value?.[HIDE_COMPOSER_FIELD])
    if (next === current) return
    current = next
    onChange(next)
  })
  return () => {
    stopped = true
    stop()
  }
}

/**
 * Minimal document face: the unit test drives the marker without a DOM, and
 * a browser passes its real `document`.
 */
export interface HideComposerHost {
  readonly documentElement: {
    setAttribute(name: string, value: string): void
    removeAttribute(name: string): void
  }
}

/**
 * Put or clear the document marker.
 *
 * The attribute value is empty: presence is the signal, so no stale string can
 * be read as a different state.
 * @param host - the document face to mark; undefined leaves the document untouched.
 * @param hidden - true sets the marker, false removes it.
 */
export function applyHideComposerFlag(host: HideComposerHost | undefined, hidden: boolean): void {
  if (host === undefined) return
  if (hidden) host.documentElement.setAttribute(HIDE_COMPOSER_ATTR, '')
  else host.documentElement.removeAttribute(HIDE_COMPOSER_ATTR)
}

/**
 * Re-assert the marker from the mirror, leaving it untouched when the mirror
 * has no answer.
 *
 * A connection reset can hand back a mirror without a view. Clearing the
 * marker there would leave the composer visible until the preference actually
 * changes, because `watchHideComposer` dedupes on value and never reports the
 * same `true` again.
 * @param ctx - the client context whose settings mirror supplies the config value.
 * @param host - the document face to mark; undefined leaves the document untouched.
 */
export function resyncHideComposerFlag(ctx: ClientCtx, host: HideComposerHost | undefined): void {
  const value = readConfigValue(ctx)
  if (value === undefined) return
  applyHideComposerFlag(host, hideComposerFromValue(value[HIDE_COMPOSER_FIELD]))
}
