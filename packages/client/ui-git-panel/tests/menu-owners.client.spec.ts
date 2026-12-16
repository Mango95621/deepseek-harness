/**
 * Menu ownership: contributions resolve actions against the panel instance that
 * raised the gesture, and an unmounted owner contributes nothing.
 */
import { expect, it } from 'vitest'

import { MENU_KINDS, registerMenuOwner, menuOwner, disposeMenuOwners } from '../src/client/testkit.ts'
import { registerGitMenus, MENU_CONTRIBUTION_IDS, MENU_KIND } from '../src/client/testkit.ts'
import type { GitMenuValue, MenuKind, MenuOwner } from '../src/client/menu-owners.ts'
import type { ContextMenusService, MenuAction, MenuContribution, MenuSource } from '../src/client/menu-types.ts'

function reset() {
  disposeMenuOwners()
}

/** A recorded contribution: every family the plugin registers targets a MENU_KIND. */
interface RecordedContribution {
  readonly id: string
  readonly target: MenuKind
  readonly order: number
  /** Absent for the borrowed groups; the panel's own groups follow the snapshot. */
  observe?(value: GitMenuValue): readonly MenuSource[]
  resolve(value: GitMenuValue, signal: AbortSignal): readonly MenuAction[] | Promise<readonly MenuAction[]>
}

function isMenuKind (target: string): target is MenuKind {
  return Object.hasOwn(MENU_CONTRIBUTION_IDS, target)
}

/**
 * Whether `value` is a contribution for a declared family. A contribution
 * declares the target value shape its family carries, so the registry hands one
 * over with that type still open; a recording stub recovers the family's own
 * value type here.
 */
function isRecordedContribution (value: unknown): value is RecordedContribution {
  if (typeof value !== 'object' || value === null) return false
  return 'id' in value && 'target' in value && 'order' in value && 'resolve' in value
}

/** A `contextMenus` service stand-in that records the contributions it is handed. */
function menusStub (registered: RecordedContribution[]): ContextMenusService {
  return {
    register<Value> (contribution: MenuContribution<Value>): () => void {
      const target = contribution.target
      if (!isMenuKind(target)) throw new Error(`unexpected menu family: ${target}`)
      if (!isRecordedContribution(contribution)) throw new Error('the registry hands over a contribution')
      registered.push({ ...contribution, target })
      return () => {}
    },
    resolve () { throw new Error('the panel registers no embedded occurrence') },
    notify () {},
    close () {},
  }
}

/** The one recorded contribution for a target family. */
function contributionFor (registered: readonly RecordedContribution[], target: MenuKind): RecordedContribution {
  const found = registered.find(c => c.target === target)
  if (found === undefined) throw new Error(`no contribution registered for ${target}`)
  return found
}

/** The owner registered for an id; the mount under test is expected to exist. */
function ownerOf (id: string): MenuOwner {
  const owner = menuOwner(id)
  if (owner === undefined) throw new Error(`no menu owner registered as ${id}`)
  return owner
}

/** A captured browser target for one panel instance; these families read `owner` alone. */
const targetOf = (owner: string): GitMenuValue => ({ sessionId: 's', owner, repo: '', path: 'a.ts', root: null, ignored: false })

it('registerMenuOwner publishes and disposes one owner', () => {
  reset()
  const owner = { observe: () => [], own: () => [], borrowed: async () => [] }
  const dispose = registerMenuOwner('p1', owner)
  expect(menuOwner('p1')).toBe(owner)
  dispose()
  expect(menuOwner('p1')).toBe(undefined)
})

it('a stale dispose (owner replaced) does not remove the replacement', () => {
  reset()
  const first = { observe: () => [], own: () => [], borrowed: async () => [] }
  const second = { observe: () => [], own: () => [], borrowed: async () => [] }
  const disposeFirst = registerMenuOwner('p1', first)
  registerMenuOwner('p1', second)
  disposeFirst()
  expect(menuOwner('p1'), 'the second mount keeps its registration').toBe(second)
})

it('two owners never answer for each other', () => {
  reset()
  registerMenuOwner('a', { observe: () => [], own: () => [{ id: 'a', label: 'A' }], borrowed: async () => [] })
  registerMenuOwner('b', { observe: () => [], own: () => [{ id: 'b', label: 'B' }], borrowed: async () => [] })
  const a = ownerOf('a')
  const b = ownerOf('b')
  expect(a.own('gitPanel.file', targetOf('a'))).toEqual([{ id: 'a', label: 'A' }])
  expect(b.own('gitPanel.file', targetOf('b'))).toEqual([{ id: 'b', label: 'B' }])
})

it('registerGitMenus contributes one own entry per kind, plus the borrowed groups', () => {
  reset()
  const registered: RecordedContribution[] = []
  const menus = menusStub(registered)
  const release = registerGitMenus(menus)
  const own = registered.filter(c => c.id === MENU_CONTRIBUTION_IDS[c.target])
  expect(own.map(c => c.target), 'every declared kind has its own contribution').toEqual(MENU_KINDS.slice())
  for (const contribution of own) expect(contribution.order).toBe(100)
  // The families that borrow the platform's entries carry a second, async
  // contribution so a slow platform cannot take the plugin's group down.
  const borrowed = registered.filter(c => c.id !== MENU_CONTRIBUTION_IDS[c.target])
  expect(borrowed.map(c => c.target).sort()).toEqual(['gitPanel.change', 'gitPanel.directory', 'gitPanel.file', 'gitPanel.image', 'gitPanel.repos'])
  for (const contribution of borrowed) {
    expect(contribution.id < MENU_CONTRIBUTION_IDS[contribution.target], 'the borrowed group sorts first').toBeTruthy()
    expect(contribution.order).toBe(100)
    expect(contribution.observe, 'the borrowed group does not follow the snapshot').toBe(undefined)
  }
  release()
})

it('the own groups follow the panel snapshot, the borrowed ones do not', () => {
  reset()
  const registered: RecordedContribution[] = []
  registerGitMenus(menusStub(registered))
  const own = registered.filter(c => c.id === MENU_CONTRIBUTION_IDS[c.target])
  expect(own.filter(c => c.observe === undefined), 'a tree row can gain or lose its Git group when the root turns into a checkout').toEqual([])
  const borrowed = registered.filter(c => c.id !== MENU_CONTRIBUTION_IDS[c.target])
  expect(borrowed.filter(c => c.observe !== undefined), 'the borrowed group has no snapshot input to follow').toEqual([])
})

it('resolve walks the captured owner id back to its panel', async () => {
  reset()
  const asked: { kind?: MenuKind; value?: GitMenuValue } = {}
  const owner: MenuOwner = {
    observe: () => [],
    own: (kind: MenuKind, value: GitMenuValue) => { asked.kind = kind; asked.value = value; return [{ id: 'x', label: 'X' }] },
    borrowed: async () => [],
  }
  registerMenuOwner('panel-7', owner)
  const registered: RecordedContribution[] = []
  registerGitMenus(menusStub(registered))
  const file = contributionFor(registered, MENU_KIND.file)
  const value: GitMenuValue = { sessionId: 's', owner: 'panel-7', repo: '', path: 'a.ts', root: '/w', ignored: false }
  const actions = await file.resolve(value, new AbortController().signal)
  expect(actions).toEqual([{ id: 'x', label: 'X' }])
  expect(asked.kind).toBe('gitPanel.file')
  expect(asked.value).toBe(value)
})

it('an unmounted owner resolves to no actions (no surviving copy answers)', async () => {
  reset()
  registerMenuOwner('gone', { observe: () => [], own: () => [{ id: 'x', label: 'X' }], borrowed: async () => [] })
  const registered: RecordedContribution[] = []
  registerGitMenus(menusStub(registered))
  const file = contributionFor(registered, MENU_KIND.file)
  const value: GitMenuValue = { sessionId: 's', owner: 'other-panel', repo: '', path: 'a.ts', root: '/w', ignored: false }
  expect(await file.resolve(value, new AbortController().signal)).toEqual([])
})

it('observe follows the captured owner, not every panel', () => {
  reset()
  const source: MenuSource = { subscribe: () => () => {} }
  const sources = [source]
  registerMenuOwner('with', { observe: () => sources, own: () => [], borrowed: async () => [] })
  registerMenuOwner('without', { observe: () => [], own: () => [], borrowed: async () => [] })
  const registered: RecordedContribution[] = []
  registerGitMenus(menusStub(registered))
  // A tree row no longer re-resolves on a poll, so the observed family here is
  // the branch list (its entries disable while a write is in flight).
  const observed = contributionFor(registered, MENU_KIND.branch)
  const follow = observed.observe
  if (follow === undefined) throw new Error('the branch family follows the panel snapshot')
  expect(follow(targetOf('with'))).toEqual(sources)
  expect(follow(targetOf('without'))).toEqual([])
  expect(follow(targetOf('unmounted'))).toEqual([])
})
