/**
 * `commitModeFor` / `rememberCommitMode`: the split commit button's tab scope
 * (issue #152). The mode is a workflow preference that must survive tab
 * switches inside one DSH session, a page refresh and a module reload, stay
 * independent between sessions, and never outlive the tab (it is not written to
 * the plugin config).
 *
 * Each `fresh()` imports the testkit under a new URL, which is a new bundle
 * instance with an empty in-memory map: exactly what a hot reload leaves
 * behind. The fake `sessionStorage` is the one thing both instances share.
 */
import { beforeEach, expect, it, vi } from 'vitest'

class MemoryStorage {
  private readonly map = new Map<string, string>()
  getItem (key: string): string | null { return this.map.get(key) ?? null }
  setItem (key: string, value: string): void { this.map.set(key, String(value)) }
  removeItem (key: string): void { this.map.delete(key) }
  clear (): void { this.map.clear() }
}

/**
 * A cleared module registry makes the next import a new instance with an empty
 * in-memory map — what a hot reload leaves behind. Only that reload is asserted
 * here; the counter keeps each call a distinct import.
 */
const fresh = async () => { vi.resetModules(); return import('../src/client/commit-mode.ts') }

/** Install `store` as the global. A data property defined outright, not an
 * assignment: a Node that ships Web Storage defines the global as a getter. */
function useStorage (store: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>): void {
  Object.defineProperty(globalThis, 'sessionStorage', { value: store, configurable: true, writable: true })
}

beforeEach(() => {
  useStorage(new MemoryStorage())
})

/** The raw stored choices, for assertions on what the tab keeps. */
function stored() {
  const raw = globalThis.sessionStorage.getItem('dbGitPanel.commit-mode')
  return raw === null ? null : JSON.parse(raw).sessions
}

it('parsing treats anything malformed, of another version or unknown as nothing remembered', async () => {
  const { parseCommitModes, COMMIT_MODE_VERSION } = await fresh()
  expect(parseCommitModes(null).size).toBe(0)
  expect(parseCommitModes('{not json').size).toBe(0)
  expect(parseCommitModes('[]').size).toBe(0)
  expect(parseCommitModes(JSON.stringify({ v: COMMIT_MODE_VERSION + 1, sessions: { s: 'commit-push' } })).size).toBe(0)
  const modes = parseCommitModes(JSON.stringify({
    v: COMMIT_MODE_VERSION,
    sessions: {
      good: 'commit-push',
      plain: 'commit',
      other: 'push',
      nul: 'commit-push\0',
      ['k'.repeat(300)]: 'commit-push',
    },
  }))
  expect([...modes.keys()], 'only the one non-default action survives').toEqual(['good'])
  expect(modes.get('good')).toBe('commit-push')
})

it('serializing keeps the most recently written sessions up to the cap', async () => {
  const { parseCommitModes, serializeCommitModes, COMMIT_MODE_MAX } = await fresh()
  const modes = new Map()
  for (let i = 0; i < COMMIT_MODE_MAX + 10; i++) modes.set(`s${i}`, 'commit-push')
  const kept = parseCommitModes(serializeCommitModes(modes))
  expect(kept.size).toBe(COMMIT_MODE_MAX)
  expect(kept.has('s0'), 'the oldest go first').toBe(false)
  expect(kept.has(`s${COMMIT_MODE_MAX + 9}`)).toBe(true)
})

it('a session starts on plain commit and writes nothing', async () => {
  const kit = await fresh()
  expect(kit.commitModeFor('session-default')).toBe('commit')
  expect(stored(), 'the default is the absence of an entry').toBe(null)
})

it('a chosen mode survives a module reload for that session only', async () => {
  const before = await fresh()
  before.rememberCommitMode('session-a', 'commit-push')
  expect(stored()['session-a']).toBe('commit-push')
  const after = await fresh()
  expect(after.commitModeFor('session-a'), 'the tab remembers across a reload').toBe('commit-push')
  expect(after.commitModeFor('session-b'), 'another conversation keeps its own choice').toBe('commit')
})

it('choosing plain commit again drops the stored choice', async () => {
  const kit = await fresh()
  kit.rememberCommitMode('session-c', 'commit-push')
  kit.rememberCommitMode('session-c', 'commit')
  expect(stored(), 'nothing is left in the tab').toBe(null)
  expect((await fresh()).commitModeFor('session-c')).toBe('commit')
})

it('the choice is idempotent', async () => {
  const kit = await fresh()
  kit.rememberCommitMode('session-d', 'commit-push')
  kit.rememberCommitMode('session-d', 'commit-push')
  expect(stored()).toEqual({ 'session-d': 'commit-push' })
  expect((await fresh()).commitModeFor('session-d')).toBe('commit-push')
})

it('a rewrite moves the session to the newest slot, so a stale one is evicted first', async () => {
  const { COMMIT_MODE_MAX } = await fresh()
  const kit = await fresh()
  for (let i = 0; i < COMMIT_MODE_MAX; i++) kit.rememberCommitMode(`s${i}`, 'commit-push')
  kit.rememberCommitMode('s0', 'commit-push')
  kit.rememberCommitMode('extra', 'commit-push')
  expect(stored().s0, 'the rewritten session is the newest, not the oldest').toBe('commit-push')
  expect(stored().s1, 'the untouched oldest goes instead').toBe(undefined)
  expect(Object.keys(stored()).length).toBe(COMMIT_MODE_MAX)
})

it('a store that throws degrades to memory', async () => {
  useStorage({
    getItem() { throw new Error('blocked') },
    setItem() { throw new Error('quota') },
    removeItem() { throw new Error('blocked') },
  })
  const kit = await fresh()
  kit.rememberCommitMode('blocked', 'commit-push')
  expect(kit.commitModeFor('blocked'), 'the click still holds for this module load').toBe('commit-push')
  kit.rememberCommitMode('blocked', 'commit')
  expect(kit.commitModeFor('blocked')).toBe('commit')
  expect((await fresh()).commitModeFor('blocked'), 'nothing was written for the next load').toBe('commit')
})

it('a global whose very read throws degrades to memory', async () => {
  // Where storage is blocked outright, touching `sessionStorage` throws.
  Object.defineProperty(globalThis, 'sessionStorage', {
    get() { throw new Error('SecurityError') },
    configurable: true,
  })
  const kit = await fresh()
  kit.rememberCommitMode('denied', 'commit-push')
  expect(kit.commitModeFor('denied')).toBe('commit-push')
})
