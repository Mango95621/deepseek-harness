/**
 * Write one volatile Git-panel config field from outside the detail-page form
 * (the wide-layout font stepper). The settings form and this helper share a
 * single write contract so the double resync cannot drift between the two.
 */
import { resyncAll } from './registry.ts'
import type { ConfigFormsFace, SettingsNamespaceView } from './rpc.ts'

/** Volatile fields the panel writes outside the detail-page form (font stepper,
 * flow toggle, workspace switch); the form itself writes everything the host
 * declares, so this is an allow-list for this module, not the schema's set. */
export type VolatileField =
  | 'markerStyle'
  | 'flowEnabled'
  | 'placement'
  | 'defaultDiffView'
  | 'changesView'
  | 'graphStyle'
  | 'fontDelta'
  | 'suggestEnabled'
  | 'suggestLanguage'
  | 'suggestMaxBytes'
  | 'suggestMaxOutputTokens'
  | 'suggestTimeoutMs'
  | 'suggestProvider'
  | 'suggestModel'
  | 'suggestReasoningEffort'
  | 'codeWorkspace'

/**
 * Fields whose presence in a namespace's schema marks it as ours. Any one of
 * them identifies the namespace, so dropping one field cannot break the
 * discovery for the others.
 */
// `showInputPill` is listed for a host from before #165, whose schema still
// declares it; `markerStyle` is the field every host from #165 on declares.
const NAMESPACE_MARKERS = ['markerStyle', 'showInputPill', 'placement'] as const

/** The settings namespace whose schema declares one of our fields (ours).
 * @param namespaces - namespaces the settings host published.
 * @returns the namespace id of the first match, or undefined when the host
 *   declares none of our fields.
 */
export function findNamespace(namespaces: readonly SettingsNamespaceView[]): string | undefined {
  for (const row of namespaces) {
    const dict = (row.schema as { dict?: Record<string, unknown> } | undefined)?.dict
    if (dict !== undefined) {
      for (const marker of NAMESPACE_MARKERS) {
        if (marker in dict) return row.ns
      }
    }
    // The dict check above is an exact key match, safe for any name. The
    // substring fallback below only accepts a unique field name: `placement`
    // is a common settings word, and another plugin's description mentioning
    // it would bind this form to that plugin's namespace — then read its
    // values and write ours into it.
    const serialized = JSON.stringify(row.schema)
    if (serialized.includes('markerStyle') || serialized.includes('showInputPill')) return row.ns
  }
  return undefined
}

/**
 * Whether a namespace's schema declares `field`.
 *
 * The settings host publishes the *volatile* projection of the plugin schema
 * (`volatileForm`), so this answers "can the form write that field on this
 * host?" — a non-volatile field of ours is absent even though the host reads
 * it. `markerStyle` and the pre-#165 `showInputPill` are exactly that pair:
 * which one is present says which half is running.
 * @param schema - the namespace schema the host published.
 * @param field - field name to look for.
 * @returns true when that schema declares the field, so the form can write it
 *   on this host.
 */
export function namespaceDeclares(schema: unknown, field: string): boolean {
  const dict = (schema as { dict?: Record<string, unknown> } | undefined)?.dict
  if (dict !== undefined && field in dict) return true
  return JSON.stringify(schema ?? null).includes(`"${field}"`)
}

/**
 * Set one field through the settings form, then resync so the pill/tab-dot
 * reflect it without waiting for the next poll.
 *
 * The second pull covers the settings service handing the new value on to the
 * panel host: the write is accepted here first, and the host's next snapshot can
 * still read the previous value for a moment. It is not about a sample already
 * in flight — `resync()` bumps the request generation, so that reply is dropped
 * rather than published with stale values.
 */
export function resyncAfterWrite(): void {
  resyncAll()
  setTimeout(() => { resyncAll() }, 1000)
}

/**
 * Write one field through the settings form, refreshing the panel when it is
 * accepted.
 * @param forms - the settings form face resolved from the plugin context.
 * @param field - the volatile field to set.
 * @param value - value to write; the settings service validates it.
 * @returns true when the write was accepted; false when no namespace of ours is
 *   published, or when the service refused the value.
 */
export async function applyVolatileField(
  forms: ConfigFormsFace,
  field: VolatileField,
  value: unknown,
): Promise<boolean> {
  const mirror = forms.describe()
  await mirror.ensure()
  const view = mirror.getSnapshot().view
  if (view === undefined) return false
  const ns = findNamespace(view.namespaces)
  if (ns === undefined) return false
  const ok = await forms.get(ns).set(field, value)
  if (ok) resyncAfterWrite()
  return ok
}

/** Panel-side convenience: resolve `configForms` from the Cordis context.
 * @param ctx - Cordis context the panel runs in.
 * @param field - the volatile field to set.
 * @param value - value to write.
 * @returns true on an accepted write; false when the context has no
 *   `configForms` service, or when the write threw.
 */
export async function writePanelConfigField(
  ctx: { get(key: string): unknown },
  field: VolatileField,
  value: unknown,
): Promise<boolean> {
  const forms = ctx.get('configForms') as ConfigFormsFace | undefined
  if (forms === undefined) return false
  try {
    return await applyVolatileField(forms, field, value)
  } catch {
    return false
  }
}

/** True when the settings form is reachable (the panel hides the stepper otherwise).
 * @param ctx - Cordis context the panel runs in.
 * @returns whether a `configForms` service is registered.
 */
export function hasConfigForms(ctx: { get(key: string): unknown }): boolean {
  return ctx.get('configForms') !== undefined
}
