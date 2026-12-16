/**
 * Pure invariants of the config form's model cascade: which selection survives
 * a provider / model switch. A model survives a provider switch only when the
 * new provider advertises the same id; an effort survives only when the model
 * it lands on still advertises it. Sending an effort a model does not expose
 * is the one hard error this guards (the adapter would receive an id outside
 * its table), so every cascade step drops stale halves the same way.
 */
import type { SuggestCatalogGroup } from './types.ts'

/** The current model kept across a provider switch, or '' when unknown to it.
 * @param catalog - providers and models the host offers.
 * @param nextProvider - provider being switched to.
 * @param currentModel - model selected before the switch.
 * @returns `currentModel` when the new provider advertises it, else ''.
 */
export function modelForProvider(
  catalog: readonly SuggestCatalogGroup[],
  nextProvider: string,
  currentModel: string,
): string {
  if (nextProvider === '') return ''
  const group = catalog.find(g => g.id === nextProvider)
  return group?.models.some(m => m.id === currentModel) === true ? currentModel : ''
}

/** The current effort kept across a cascade step, or '' when the model does
 * not advertise it — including a model without any efforts entry at all.
 * @param catalog - providers and models the host offers.
 * @param providerId - provider the model belongs to.
 * @param modelId - model the effort would be applied to.
 * @param currentEffort - effort selected before the switch.
 * @returns `currentEffort` when that model advertises it, else ''.
 */
export function effortForModel(
  catalog: readonly SuggestCatalogGroup[],
  providerId: string,
  modelId: string,
  currentEffort: string,
): string {
  if (modelId === '') return ''
  const group = catalog.find(g => g.id === providerId)
  const efforts = group?.models.find(m => m.id === modelId)?.reasoning?.efforts
  return efforts !== undefined && efforts.some(e => e.id === currentEffort) ? currentEffort : ''
}
