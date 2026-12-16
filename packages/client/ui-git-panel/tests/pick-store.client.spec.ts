/**
 * The tab's pick record: a module reload (the platform's hot reload re-runs the
 * bundle) or a refresh must come back to the checkout and file root the user
 * chose, and only a definitive host answer may delete that record.
 *
 * Each `fresh()` loads the selection store under a new URL: a new module
 * instance with empty in-memory maps, exactly what a hot reload leaves behind.
 * The fake `sessionStorage` is the one thing both instances share.
 */
import { beforeEach, expect, it, vi } from 'vitest'

import * as record from '../src/client/pick-store.ts'
import { listVerdict, sampleVerdict } from '../src/client/repo-list.ts'
import type { GitRepoEntry } from '../src/types.ts'

class MemoryStorage {
  private readonly map = new Map<string, string>()
  getItem (key: string): string | null { return this.map.get(key) ?? null }
  setItem (key: string, value: string): void { this.map.set(key, String(value)) }
  removeItem (key: string): void { this.map.delete(key) }
  clear (): void { this.map.clear() }
}

/**
 * A new module URL is a new instance of the selection store with empty
 * in-memory maps — what a hot reload leaves behind — beside the pure record
 * codecs, which hold no state. The fake `sessionStorage` is shared.
 */
const fresh = async () => { vi.resetModules(); return { ...record, listVerdict, sampleVerdict, ...(await import('../src/client/repo-select.ts')) } }

/** Install `store` as the global. A data property defined outright, not an
 * assignment: a Node that ships Web Storage defines the global as a getter. */
function useStorage (store: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>): void {
  Object.defineProperty(globalThis, 'sessionStorage', { value: store, configurable: true, writable: true })
}

beforeEach(() => {
  useStorage(new MemoryStorage())
})

/** The raw stored records, for assertions on what the tab keeps. */
function stored() {
  const raw = globalThis.sessionStorage.getItem('dbGitPanel.picks')
  return raw === null ? {} : JSON.parse(raw).sessions
}

it('parsing treats anything malformed or of another version as nothing remembered', async () => {
  const { parsePicks, PICKS_VERSION } = await fresh()
  expect(parsePicks(null).size).toBe(0)
  expect(parsePicks('{not json').size).toBe(0)
  expect(parsePicks('[]').size).toBe(0)
  expect(parsePicks(JSON.stringify({ v: PICKS_VERSION + 1, sessions: { s: { repo: 'a', at: 1 } } })).size).toBe(0)
  const picks = parsePicks(JSON.stringify({
    v: PICKS_VERSION,
    sessions: {
      good: { repo: 'site', at: 5 },
      root: { rootPick: true, at: 5 },
      pin: { files: { mode: 'pin', path: 'api' }, follow: false, at: 5 },
      noAt: { repo: 'site' },
      emptyRepo: { repo: '', at: 5 },
      nul: { repo: 'a\0b', at: 5 },
      badFiles: { files: { mode: 'pin' }, at: 5 },
      [`${'k'.repeat(300)}`]: { repo: 'site', at: 5 },
    },
  }))
  expect([...picks.keys()].sort()).toEqual(['good', 'pin', 'root'])
  expect(picks.get('pin')).toEqual({ files: { mode: 'pin', path: 'api' }, follow: false, at: 5 })
})

it('serializing keeps the most recently written sessions up to the cap', async () => {
  const { parsePicks, serializePicks, PICKS_MAX } = await fresh()
  const picks = new Map()
  for (let i = 0; i < PICKS_MAX + 10; i++) picks.set(`s${i}`, { repo: 'r', at: i })
  const kept = parsePicks(serializePicks(picks))
  expect(kept.size).toBe(PICKS_MAX)
  expect(kept.has('s0'), 'the oldest go first').toBe(false)
  expect(kept.has(`s${PICKS_MAX + 9}`)).toBe(true)
})

it('a pick survives a module reload', async () => {
  const before = await fresh()
  before.selectRepo('hmr', 'nested/site')
  const after = await fresh()
  expect(after.selectedRepo('hmr')).toBe('nested/site')
  expect(after.hasRepoPick('hmr')).toBe(true)
  expect(after.selectedRepo('other'), 'another session has no record').toBe('')
})

it('a deliberate root pick survives as intent', async () => {
  const before = await fresh()
  before.selectRepo('root', 'site')
  before.selectRepo('root', '')
  const after = await fresh()
  expect(after.selectedRepo('root')).toBe('')
  expect(after.hasRepoPick('root'), 'the files-only auto-pick must not override it').toBe(true)
})

it('a repair holds for this load only unless the host was definitive', async () => {
  const first = await fresh()
  first.selectRepo('repair', 'site')
  first.clearRepoPick('repair')
  expect(first.selectedRepo('repair'), 'the fallback is immediate').toBe('')
  expect(first.selectedRepo('repair'), 'and the record is not read back in the same load').toBe('')
  const second = await fresh()
  expect(second.selectedRepo('repair'), 'the next load tries the pick again').toBe('site')
  second.clearRepoPick('repair', { forget: true })
  const third = await fresh()
  expect(third.selectedRepo('repair'), 'a definitive refusal deletes the record').toBe('')
  expect(third.hasRepoPick('repair')).toBe(false)
})

it('the file-root pick is restored with the repository pick, in one record', async () => {
  const before = await fresh()
  before.selectRepo('files', 'site')
  before.pickFilesRoot('files', 'api')
  before.selectRepo('files', 'web')
  const after = await fresh()
  expect(after.selectedRepo('files'), 'a repository write keeps the files part').toBe('web')
  expect(after.pinnedFilesRoot('files'), 'and a files write keeps the repository part').toBe('api')
  after.resumeFilesRootFollow('files')
  const again = await fresh()
  expect(again.filesRootPick('files', false), 'the follow opt-in is remembered too').toBe(null)
  again.pickFilesRoot('files', '')
  const last = await fresh()
  expect(last.filesRootPick('files', true), 'and so is the project root').toBe('')
})

it('a forgotten pin leaves the repository pick in place', async () => {
  const before = await fresh()
  before.selectRepo('pin', 'site')
  before.pickFilesRoot('pin', 'api')
  before.clearFilesRootPin('pin')
  expect((await fresh()).pinnedFilesRoot('pin'), 'a list repair holds for this load only').toBe('api')
  before.clearFilesRootPin('pin', { forget: true })
  const after = await fresh()
  expect(after.pinnedFilesRoot('pin')).toBe(undefined)
  expect(after.selectedRepo('pin')).toBe('site')
})

it('a restored file root made under another follow setting is dropped', async () => {
  const before = await fresh()
  before.syncFilesFollowConfig(false, 100)
  before.pickFilesRoot('flip', 'api')
  before.pickFilesRoot('same', 'api')
  const after = await fresh()
  expect(after.pinnedFilesRoot('flip'), 'unknown until a sample says otherwise').toBe('api')
  expect(after.syncFilesFollowConfig(true, 200), 'the setting flipped while nothing watched').toBe(true)
  expect(after.pinnedFilesRoot('flip')).toBe(undefined)
  expect(after.pinnedFilesRoot('same'), 'every restored pick of the old setting goes').toBe(undefined)
  expect((await fresh()).pinnedFilesRoot('flip'), 'and the record forgets it').toBe(undefined)

  const kept = await fresh()
  kept.syncFilesFollowConfig(true, 300)
  kept.pickFilesRoot('stay', 'api')
  const next = await fresh()
  next.pinnedFilesRoot('stay') // the first lookup reads the record in
  expect(next.syncFilesFollowConfig(true, 400), 'the same setting confirms the pick').toBe(false)
  expect(next.pinnedFilesRoot('stay')).toBe('api')
})

it('a config flip clears every stored file root but no repository pick', async () => {
  const before = await fresh()
  before.syncFilesFollowConfig(false, 100)
  before.selectRepo('cfg', 'site')
  before.pickFilesRoot('cfg', 'api')
  expect(before.syncFilesFollowConfig(true, 200)).toBe(true)
  const after = await fresh()
  expect(after.pinnedFilesRoot('cfg')).toBe(undefined)
  expect(after.selectedRepo('cfg')).toBe('site')
})

it('a store that throws degrades to memory', async () => {
  useStorage({
    getItem() { throw new Error('blocked') },
    setItem() { throw new Error('quota') },
    removeItem() { throw new Error('blocked') },
  })
  const kit = await fresh()
  kit.selectRepo('blocked', 'site')
  expect(kit.selectedRepo('blocked')).toBe('site')
  kit.clearRepoPick('blocked', { forget: true })
  expect(kit.selectedRepo('blocked')).toBe('')
})

it('a global whose very read throws degrades to memory', async () => {
  // Where storage is blocked outright, touching `sessionStorage` throws.
  Object.defineProperty(globalThis, 'sessionStorage', {
    get() { throw new Error('SecurityError') },
    configurable: true,
  })
  const kit = await fresh()
  kit.selectRepo('denied', 'site')
  kit.pickFilesRoot('denied', 'api')
  expect(kit.selectedRepo('denied')).toBe('site')
  expect(kit.pinnedFilesRoot('denied')).toBe('api')
})

it('a selector longer than any path is not read back', async () => {
  const { parsePicks, PICKS_VERSION } = await fresh()
  const longest = 'p'.repeat(4096)
  const picks = parsePicks(JSON.stringify({
    v: PICKS_VERSION,
    sessions: {
      fits: { repo: longest, at: 1 },
      over: { repo: longest + 'p', at: 1 },
      pinOver: { files: { mode: 'pin', path: longest + 'p' }, at: 1 },
    },
  }))
  expect(picks.get('fits')?.repo).toBe(longest)
  expect(picks.has('over')).toBe(false)
  expect(picks.has('pinOver')).toBe(false)
})

it('only a changed record takes a new eviction time, and a repair keeps the old one', async () => {
  const { PICKS_VERSION } = await fresh()
  globalThis.sessionStorage.setItem('dbGitPanel.picks', JSON.stringify({
    v: PICKS_VERSION,
    sessions: {
      a: { repo: 'x', files: { mode: 'pin', path: 'p' }, follow: false, at: 10 },
      b: { repo: 'y', at: 20 },
    },
  }))
  const kit = await fresh()
  kit.syncFilesFollowConfig(false, 1)
  kit.selectRepo('b', 'y')
  expect(stored().b.at, 'the same pick again is no write').toBe(20)
  expect(kit.syncFilesFollowConfig(true, 2), 'a config flip').toBe(true)
  expect(stored().a, 'the files part goes, the time stays').toEqual({ repo: 'x', at: 10 })
  expect(stored().b.at).toBe(20)
  kit.selectRepo('b', 'z')
  expect(stored().b.at, 'a new pick is the newest').not.toBe(20)
})

it('a file root picked before any sample is bound to the first setting seen', async () => {
  // A files-only session never gets a ready sample, so its pick is made with
  // the follow config unknown. The first sample stamps it, so a flip seen by a
  // later load still retires it.
  const before = await fresh()
  before.pickFilesRoot('unstamped', 'api')
  expect(stored().unstamped.follow, 'nothing to record yet').toBe(undefined)
  before.syncFilesFollowConfig(true, 100)
  expect(stored().unstamped.follow, 'the first sample binds it').toBe(true)
  const after = await fresh()
  expect(after.pinnedFilesRoot('unstamped')).toBe('api')
  expect(after.syncFilesFollowConfig(false, 200), 'the setting flipped while nothing watched').toBe(true)
  expect(after.pinnedFilesRoot('unstamped')).toBe(undefined)

  // A record without the value, read where the setting is already known, is
  // bound on the spot.
  const { PICKS_VERSION } = after
  globalThis.sessionStorage.setItem('dbGitPanel.picks', JSON.stringify({
    v: PICKS_VERSION,
    sessions: { legacy: { files: { mode: 'pin', path: 'p' }, at: 5 } },
  }))
  const known = await fresh()
  known.syncFilesFollowConfig(true, 300)
  expect(known.pinnedFilesRoot('legacy')).toBe('p')
  expect(stored().legacy.follow).toBe(true)
})

it('every file-root change the store makes is broadcast', async () => {
  // Two mounted panels share the store; a repair one of them applies has to
  // reach the other one's render, not only the caller's.
  const kit = await fresh()
  let heard = 0
  const stop = kit.subscribeRepoSelection(() => { heard += 1 })
  const at = () => kit.filesRootVersion()
  let version = at()
  const changes: readonly (readonly [string, () => void])[] = [
    ['a pick', () => kit.pickFilesRoot('b', 'api')],
    ['a repair', () => kit.clearFilesRootPin('b')],
    ['the follow row', () => kit.resumeFilesRootFollow('b')],
    ['a config flip', () => { kit.syncFilesFollowConfig(false, 1); kit.syncFilesFollowConfig(true, 2) }],
  ]
  for (const [label, act] of changes) {
    const was = heard
    act()
    expect(heard > was, label + ' notifies').toBeTruthy()
    expect(at() > version, label + ' moves the version').toBeTruthy()
    version = at()
  }
  stop()

  // A restored pick the first sample retires is a change the second panel has
  // to see as well: its own sync call comes back false (same sample).
  const restored = await fresh()
  restored.syncFilesFollowConfig(false, 1)
  restored.pickFilesRoot('r', 'api')
  const reloaded = await fresh()
  reloaded.pinnedFilesRoot('r')
  let told = 0
  const off = reloaded.subscribeRepoSelection(() => { told += 1 })
  expect(reloaded.syncFilesFollowConfig(true, 5)).toBe(true)
  expect(told > 0, 'the drop is broadcast').toBe(true)
  expect(reloaded.syncFilesFollowConfig(true, 5), 'the other panel reads the same sample').toBe(false)
  off()
})

it('the list keeps, drops or forgets a remembered selector', async () => {
  const { listVerdict } = await fresh()
  const repos: GitRepoEntry[] = [
    { path: '', root: '/w', name: 'w', kind: 'workspace' },
    { path: 'ok', root: '/w/ok', name: 'ok', kind: 'nested' },
    { path: 'gone', root: '/w/gone', name: 'gone', kind: 'nested', disabled: 'stale' },
    { path: 'copy', root: '/w/copy', name: 'copy', kind: 'nested', disabled: 'uncertified' },
  ]
  expect(listVerdict(repos, 'ok')).toBe('keep')
  expect(listVerdict(repos, 'gone'), 'git says the directory is gone').toBe('forget')
  expect(listVerdict(repos, 'copy')).toBe('drop')
  expect(listVerdict(repos, 'missing'), 'a missing row may be one the ceiling cut').toBe('drop')
})

it('a failed sample forgets the pick only on a refusal git answered', async () => {
  const { sampleVerdict } = await fresh()
  expect(sampleVerdict({ code: 'invalid-repo' })).toBe('forget')
  expect(sampleVerdict({ code: 'invalid-repo', unverified: true }), 'an unanswered probe falls back for this load but keeps the record').toBe('drop')
  // The controller's failure carries the host's detail line beside the code.
  const unavailable: { readonly code: string; readonly detail: string } = { code: 'git-unavailable', detail: 'x' }
  expect(sampleVerdict(unavailable)).toBe('drop')
  expect(sampleVerdict({ code: 'timeout' })).toBe('keep')
  expect(sampleVerdict({ code: 'transport' })).toBe('keep')
})

it('a pick made with persist: false holds in memory only', async () => {
  // The store half of the files-only auto-pick (the panel side is pinned by the
  // repo-pick-persist e2e): a convenience pick must not become intent, so the
  // record stays empty and the next load derives the pick again.
  const before = await fresh()
  before.selectRepo('auto', 'site', { persist: false })
  expect(before.selectedRepo('auto'), 'the pick holds in memory').toBe('site')
  expect(before.hasRepoPick('auto'), 'this module load knows about it').toBe(true)
  const after = await fresh()
  expect(after.selectedRepo('auto'), 'nothing was written for the next load').toBe('')
  expect(after.hasRepoPick('auto')).toBe(false)
})

it('a followed selection never rewrites the stored manual pick', async () => {
  const first = await fresh()
  first.selectRepo('follow', 'site')
  first.followRepo('follow', 'web')
  expect(first.selectedRepo('follow')).toBe('web')
  expect(first.hasRepoPick('follow'), 'the automatic selection is not intent').toBe(false)
  first.clearRepoPick('follow', { forget: true })
  const second = await fresh()
  expect(second.selectedRepo('follow'), 'the earlier manual pick survives the automatic repair').toBe('site')
  expect(second.hasRepoPick('follow')).toBe(true)
})
