import { createHash } from 'node:crypto'
import type { GitSnapshot } from '../types.ts'

/**
 * Hash the final wire state; sampling time and the digest itself are not state.
 * Object keys are sorted at every depth so key order cannot change the digest.
 * @param snapshot - the snapshot to fingerprint.
 * @returns the lowercase hex SHA-256 digest of the canonicalized state.
 */
export function snapshotFingerprint(snapshot: GitSnapshot): string {
  const { checkedAt: _checkedAt, stateFingerprint: _stateFingerprint, ...state } = snapshot
  const encoded = JSON.stringify(state, (_key, value: unknown) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
    // Object keys are unique, so the comparator has no equality case.
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1))
  })
  return createHash('sha256').update(encoded).digest('hex')
}
