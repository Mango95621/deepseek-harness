/**
 * The panel-mount preference, read from the settings mirror.
 *
 * The preference lives in the host's config, so reading it means reading the
 * settings mirror's resolved value for this plugin's namespace (`settings-mirror.ts`
 * owns that read; the mount is a client preference like the composer switch, so
 * both take the same path). A mirror that has not answered yet reports no
 * value, and the caller keeps the default until the answer arrives.
 */
import { normalizePlacement } from './placement.ts'
import { readConfigValue, watchConfigValue } from './settings-mirror.ts'
import type { ClientCtx } from './rpc.ts'
import type { GitPanelPlacement } from './types.ts'

/** Read the preference out of a resolved config value. */
function placementOf(value: Record<string, unknown> | undefined): GitPanelPlacement {
  return normalizePlacement(value?.placement, 'all')
}

/**
 * The preference as the mirror currently holds it (default `all`).
 * @param ctx - the client context whose settings mirror is read.
 * @returns the resolved placement, or `all` while the mirror has no answer.
 */
export function readPlacementFromConfig(ctx: ClientCtx): GitPanelPlacement {
  return placementOf(readConfigValue(ctx))
}

/**
 * Follow the preference.
 *
 * The first read is attempted immediately (the mirror may already hold an
 * answer); the read is also triggered if it does not, and every later change
 * is reported once. A change arriving from outside the config form (a profile
 * switch, another window) is what makes the panel remount without waiting for
 * the next snapshot.
 *
 * @param ctx - the client context.
 * @param onChange - called with the new preference whenever it changes.
 * @returns a function that stops following.
 */
export function watchPlacement(ctx: ClientCtx, onChange: (next: GitPanelPlacement) => void): () => void {
  let current = readPlacementFromConfig(ctx)
  // `watchConfigValue`'s own stop unsubscribes and stops reporting, so this
  // needs no second flag: nothing can reach the callback after the stop.
  return watchConfigValue(ctx, (value) => {
    const next = placementOf(value)
    if (next === current) return
    current = next
    onChange(next)
  })
}
