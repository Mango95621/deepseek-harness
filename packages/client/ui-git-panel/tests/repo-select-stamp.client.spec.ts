/**
 * Stamping the follow setting a session's file-root pick belongs to.
 *
 * The stamp rewrites the records it touches, so it must leave a record whose
 * content is not about file roots alone: another tab can rewrite the same
 * session between the pick and the first sample, and that record is not this
 * module's to change.
 */
import { expect, it } from 'vitest'

import { pickFilesRoot, syncFilesFollowConfig } from '../src/client/testkit.ts'
import { PICKS_KEY, PICKS_VERSION } from '../src/client/pick-store.ts'

/** The tab store both the codec and the selection module read. */
class MemoryStorage {
  private readonly map: Map<string, string>
  constructor () { this.map = new Map() }
  getItem (key: string): string | null { return this.map.get(key) ?? null }
  setItem (key: string, value: string): void { this.map.set(key, String(value)) }
  removeItem (key: string): void { this.map.delete(key) }
}

/** The stored records, as written. */
function stored () {
  const raw = globalThis.sessionStorage.getItem(PICKS_KEY)
  return raw === null ? {} : JSON.parse(raw).sessions
}

it('a record that carries no file root is not rewritten by the stamp', () => {
  Object.defineProperty(globalThis, 'sessionStorage', { value: new MemoryStorage(), configurable: true, writable: true })
  // Picked before any sample read the follow setting, so the session is pending
  // its first stamp.
  pickFilesRoot('contended', 'src')
  expect(stored().contended.files).toEqual({ mode: 'pin', path: 'src' })

  // Another tab rewrites the same session's record without the file root.
  globalThis.sessionStorage.setItem(PICKS_KEY, JSON.stringify({
    v: PICKS_VERSION,
    sessions: { contended: { repo: 'site', at: 9 } },
  }))

  expect(syncFilesFollowConfig(true, 1)).toBe(false)
  expect(stored().contended, 'a repository pick is not a file root to stamp').toEqual({ repo: 'site', at: 9 })
})
