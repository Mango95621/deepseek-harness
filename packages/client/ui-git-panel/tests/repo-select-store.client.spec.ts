/**
 * Restoring a session's picks from the tab store.
 *
 * A record is read once per module load, and the follow setting it was made
 * under decides whether it still applies. The setting only ever moves forward,
 * so the case that needs no sample at all comes first: stamping a session whose
 * record the store no longer holds must not invent one.
 */
import { beforeEach, expect, it } from 'vitest'

import { knownFilesFollowConfig, filesRootPick, pickFilesRoot, pinnedFilesRoot, syncFilesFollowConfig } from '../src/client/testkit.ts'
import { PICKS_KEY, PICKS_VERSION } from '../src/client/pick-store.ts'

/** The tab store both the codec and the selection module read. */
class MemoryStorage {
  private readonly map: Map<string, string>
  constructor () { this.map = new Map() }
  getItem (key: string): string | null { return this.map.get(key) ?? null }
  setItem (key: string, value: string): void { this.map.set(key, String(value)) }
  removeItem (key: string): void { this.map.delete(key) }
}

beforeEach(() => {
  Object.defineProperty(globalThis, 'sessionStorage', { value: new MemoryStorage(), configurable: true, writable: true })
})

/** The stored records, as written. */
function stored () {
  const raw = globalThis.sessionStorage.getItem(PICKS_KEY)
  return raw === null ? {} : JSON.parse(raw).sessions
}

it('a lost record is stamped from memory rather than invented again', () => {
  // No sample has been read yet, so this pick belongs to no known setting.
  pickFilesRoot('lost', 'src')
  expect(stored().lost.files).toEqual({ mode: 'pin', path: 'src' })
  globalThis.sessionStorage.removeItem(PICKS_KEY)

  expect(syncFilesFollowConfig(true, 1), 'nothing was dropped, only stamped').toBe(false)
  expect(stored(), 'a session the store no longer holds gets no record back').toEqual({})
  expect(pinnedFilesRoot('lost'), 'the pin itself is still held in memory').toBe('src')
  expect(filesRootPick('lost', false)).toBe('src')
})

it('a record made under the setting now in force is restored as it stands', () => {
  // A sample newer than any read so far, so the setting it names is the one in
  // force whichever value the previous case left behind.
  syncFilesFollowConfig(true, 1000)
  const inForce = knownFilesFollowConfig()
  globalThis.sessionStorage.setItem(PICKS_KEY, JSON.stringify({
    v: PICKS_VERSION,
    sessions: { kept: { files: { mode: 'pin', path: 'api' }, follow: inForce, at: 5 } },
  }))
  expect(pinnedFilesRoot('kept')).toBe('api')
  expect(filesRootPick('kept', true), 'an explicit pick outranks the config default').toBe('api')
})
