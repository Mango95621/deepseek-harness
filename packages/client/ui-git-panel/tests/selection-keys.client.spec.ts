/**
 * Change-list selection keys: the single codec for `path:s` (index side) /
 * `path:w` (working tree), plus the batch-discard split and batch-stage targets
 * defined on it.
 *
 * The evidence has two independent halves, because an embedded copy of the old
 * spelling can only ever lock the corpus it is handed:
 *
 *   1. Legacy agreement — the codec is checked against the two inline spellings
 *      it replaced, over a large deterministic corpus (not a hand-picked list),
 *      so a mutation that keeps the old spelling but changes behaviour on some
 *      key shape is caught.
 *   2. Structural invariants — properties the codec must satisfy regardless of
 *      how it is implemented. `sideOf(key) === null ⟺ pathOfKey(key) === key`
 *      is the drift detector for the side alphabet itself: adding a side to one
 *      function without the other fails here.
 */
import { expect, it } from 'vitest'

import { changeKey, sideOf, pathOfKey, commitTargets, pickDiscardTargets, pickStageTargets, groupPickState, toggleGroupKeys } from '../src/client/testkit.ts'
import type { ChangeSide } from '../src/client/selection-keys.ts'
import type { GitChange } from '../src/types.ts'

/** A change row as the group helpers take it: the path and which side it is on. */
type GroupRow = Pick<GitChange, 'path' | 'staged'>

// The two spellings that used to live at the call sites, kept verbatim so the
// refactor stays pinned to the behaviour it replaced. They are a lock on the
// historical contract, not a specification: the invariants below carry the
// evidence that does not depend on them.
const LEGACY_STRIP = (k: string): string => k.replace(/:[sw]$/, '')
const LEGACY_SIDE = (k: string): ChangeSide | null => (k.endsWith(':w') ? 'w' : k.endsWith(':s') ? 's' : null)

// Awkward shapes where a path itself ends in, or contains, a side-looking
// segment — the cases where "strip the last two characters" and "strip a side
// suffix" could diverge.
const BOUNDARY_KEYS = [
  'a.txt:w', 'a.txt:s', 'dup.txt:s', 'dup.txt:w', 'newdir:w',
  'x:w:w', 'x:s:w', 'a::w', 'dir/w:q:w', 'nested/x:s:w',
  'a:b.txt:w', 'a:b.txt:s', 'dir with space/f.txt:w', 'f.txt:s',
  'bare.txt', 'odd:x', 's', 'w', ':w', ':s', 'a.txt:q', 'a.txt:w:w',
  '', ':', '::s', 'a.txt:', 'a.txt:S', 'a.txt:W',
  // `.git` is barred from the file browser, so its keys must survive the codec
  // like any other path — never special-cased into a strip or a side.
  '.git/config:w', '.git/w:s', 'a/.git/HEAD:w', '.git:s', '.git:w',
]

// Longer than any hand-written case: a mutation that strips conditionally on
// length would survive a short-only corpus.
const LONG_KEYS = [
  `${'a'.repeat(25)}:w`, `${'a'.repeat(25)}:s`, `${'a'.repeat(200)}:s`,
  `${'deeply/'.repeat(30)}file.txt:w`, `${'x'.repeat(64)}:s:w`, `${'b'.repeat(39)}:q`,
]

/** Deterministic PRNG (mulberry32) so the corpus is large and identical on every run. */
function makeRandom(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const ALPHABET = [...'abzs wq.-/', ':', '中', '🙂', '\t', '\n', '\u0000', 'S', 'W', 'u']
const LOOKALIKE_SIDES = [':q', ':u', ':x', ':S', ':W', ':0']
const pick = <T>(random: () => number, list: readonly T[]): T => list[Math.floor(random() * list.length) % list.length]!

/** A key of an arbitrary shape: random body, then a real side, a lookalike, or nothing. */
function randomKey(random: () => number): string {
  let body = ''
  const len = Math.floor(random() * 40)
  for (let i = 0; i < len; i++) body += pick(random, ALPHABET)
  const roll = random()
  if (roll < 0.5) return body + pick(random, [':s', ':w'])
  if (roll < 0.65) return body + pick(random, LOOKALIKE_SIDES)
  return body
}

const CORPUS_SEED = 20261017
const CORPUS_SIZE = 25000
const CORPUS = (() => {
  const out = [...BOUNDARY_KEYS, ...LONG_KEYS]
  const random = makeRandom(CORPUS_SEED)
  for (let i = 0; i < CORPUS_SIZE; i++) out.push(randomKey(random))
  return out
})()

// Every single-character suffix the format could plausibly grow, probed on
// several bodies: a side recognised by `sideOf` but not dropped by `pathOfKey`
// (or the reverse) fails the agreement test below.
const PROBE_BODIES = ['', 'a.txt', 'dir/b', 'x:s', 'a:b.txt', 'w'.repeat(30)]
const PROBE_SUFFIXES = [...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', '']

it('changeKey builds the legacy path+side spelling', () => {
  const changes = [
    { path: 'a.txt', staged: true }, { path: 'a.txt', staged: false },
    { path: 'dir/b.txt', staged: true }, { path: 'x:w', staged: false },
    { path: '', staged: true }, { path: '', staged: false },
    { path: `${'long/'.repeat(20)}f.txt`, staged: true },
  ]
  for (const c of changes) {
    expect(changeKey(c)).toBe(c.path + (c.staged ? ':s' : ':w'))
  }
})

it('pathOfKey is equivalent to the legacy strip across the corpus', () => {
  for (const k of CORPUS) expect(pathOfKey(k), `pathOfKey(${JSON.stringify(k)})`).toBe(LEGACY_STRIP(k))
})

it('sideOf is equivalent to the legacy endsWith probe across the corpus', () => {
  for (const k of CORPUS) expect(sideOf(k), `sideOf(${JSON.stringify(k)})`).toBe(LEGACY_SIDE(k))
})

it('sideOf and pathOfKey agree about which keys carry a side', () => {
  const keys = [...CORPUS]
  for (const body of PROBE_BODIES) {
    for (const suffix of PROBE_SUFFIXES) keys.push(suffix === '' ? body : `${body}:${suffix}`)
  }
  for (const key of keys) {
    if (sideOf(key) === null) {
      expect(pathOfKey(key), `no side detected, so ${JSON.stringify(key)} must be left alone`).toBe(key)
    } else {
      expect(pathOfKey(key), `a side was detected, so two characters must be dropped from ${JSON.stringify(key)}`).toBe(key.slice(0, -2))
    }
  }
})

it('a key that carries a side loses exactly the two suffix characters', () => {
  for (const key of CORPUS) {
    if (sideOf(key) === null) continue
    expect(pathOfKey(key).length, `length of ${JSON.stringify(key)}`).toBe(key.length - 2)
  }
})

it('pathOfKey strips the side suffix on long keys too', () => {
  for (const n of [1, 22, 23, 24, 25, 40, 200, 4096]) {
    const long = 'a'.repeat(n)
    expect(pathOfKey(`${long}:w`)).toBe(long)
    expect(pathOfKey(`${long}:s`)).toBe(long)
    expect(sideOf(`${long}:w`)).toBe('w')
    expect(sideOf(`${long}:s`)).toBe('s')
  }
})

it('changeKey round-trips through pathOfKey and sideOf on generated paths', () => {
  const random = makeRandom(0x5eed)
  const paths = ['a.txt', 'dir/w:q', 'nested/x:s', 'a:b.txt', 'x:w', '', '中/文🙂.txt', 'tab\tname', 'line\nname', 'slash/']
  for (let i = 0; i < 2000; i++) paths.push(randomKey(random).replace(/:[sw]$/, ''))
  for (const path of paths) {
    for (const staged of [true, false]) {
      const key = changeKey({ path, staged })
      expect(pathOfKey(key), `round-trip of ${JSON.stringify(path)} (staged=${staged})`).toBe(path)
      expect(sideOf(key), `side of ${JSON.stringify(path)} (staged=${staged})`).toBe(staged ? 's' : 'w')
    }
  }
})

it('every key changeKey produces carries a readable side', () => {
  const random = makeRandom(0xc0dec)
  for (let i = 0; i < 2000; i++) {
    const path = randomKey(random).replace(/:[sw]$/, '')
    const side = sideOf(changeKey({ path, staged: i % 2 === 0 }))
    expect(side === 's' || side === 'w', `changeKey(${JSON.stringify(path)}) must be readable back`).toBeTruthy()
  }
})

it('pathOfKey only strips the trailing side suffix', () => {
  expect(pathOfKey('x:w:w')).toBe('x:w')
  expect(pathOfKey('a::w')).toBe('a:')
  expect(pathOfKey('dir/w:q:w')).toBe('dir/w:q')
  expect(pathOfKey('nested/x:s:w')).toBe('nested/x:s')
  expect(pathOfKey('a.txt')).toBe('a.txt')
  expect(pathOfKey('')).toBe('')
})

it('pickDiscardTargets matches the legacy split on generated selections', () => {
  const random = makeRandom(0xbadc0de)
  for (let round = 0; round < 40; round++) {
    const keys: string[] = []
    const n = Math.floor(random() * 80)
    for (let i = 0; i < n; i++) keys.push(randomKey(random))
    const worktree = new Set<string>()
    const staged = new Set<string>()
    for (const key of keys) {
      const side = LEGACY_SIDE(key)
      if (side === null) continue
      if (side === 'w') worktree.add(LEGACY_STRIP(key)); else staged.add(LEGACY_STRIP(key))
    }
    const actual = pickDiscardTargets(keys)
    expect(actual).toEqual({
      paths: [...worktree].sort(),
      stagedOnly: [...staged].filter(p => !worktree.has(p)).sort(),
    })
    expect(actual.paths, 'paths must stay sorted').toEqual([...actual.paths].sort())
    expect(actual.stagedOnly, 'stagedOnly must stay sorted').toEqual([...actual.stagedOnly].sort())
    for (const path of actual.paths) expect(!actual.stagedOnly.includes(path), `${JSON.stringify(path)} cannot be on both sides`).toBeTruthy()
  }
})

it('pickDiscardTargets keeps working-tree paths, sorted', () => {
  expect(pickDiscardTargets(['b.txt:w', 'a.txt:w'])).toEqual({ paths: ['a.txt', 'b.txt'], stagedOnly: [] })
})

it('pickDiscardTargets dedupes a path picked on both sides', () => {
  expect(pickDiscardTargets(['a.txt:w', 'a.txt:s'])).toEqual({ paths: ['a.txt'], stagedOnly: [] })
})

it('pickDiscardTargets reports staged-only picks apart from the discard set', () => {
  expect(pickDiscardTargets(['c.txt:s', 'b.txt:w', 'a.txt:s'])).toEqual({ paths: ['b.txt'], stagedOnly: ['a.txt', 'c.txt'] })
})

it('pickDiscardTargets is empty for an empty selection', () => {
  expect(pickDiscardTargets([])).toEqual({ paths: [], stagedOnly: [] })
})

it('pickDiscardTargets ignores keys with no known side', () => {
  expect(pickDiscardTargets(['bare.txt', 'odd:x'])).toEqual({ paths: [], stagedOnly: [] })
})

it('pickDiscardTargets only strips the trailing side suffix', () => {
  expect(pickDiscardTargets(['a:b.txt:w'])).toEqual({ paths: ['a:b.txt'], stagedOnly: [] })
})

// Batch stage (issue #82): the checked rows' working-tree paths, deduped and
// sorted. An index-side pick is already staged, so it never adds a path.
it('pickStageTargets keeps working-tree paths, sorted', () => {
  expect(pickStageTargets(['b.txt:w', 'a.txt:w'])).toEqual(['a.txt', 'b.txt'])
})

it('pickStageTargets ignores index-side picks, but keeps a worktree pick of the same path', () => {
  expect(pickStageTargets(['a.txt:s', 'b.txt:s'])).toEqual([])
  expect(pickStageTargets(['a.txt:w', 'a.txt:s'])).toEqual(['a.txt'])
})

it('pickStageTargets is empty for an empty selection and ignores keys with no known side', () => {
  expect(pickStageTargets([])).toEqual([])
  expect(pickStageTargets(['bare.txt', 'odd:x'])).toEqual([])
})

it('pickStageTargets only strips the trailing side suffix', () => {
  expect(pickStageTargets(['a:b.txt:w', ':w'])).toEqual(['', 'a:b.txt'])
})

// Group select-all (issue #60): the head checkbox's tri-state and its toggle.
// A group is a list of rows (path+staged pairs); the same path on both sides
// is two independent rows, exactly like the change list renders it.
const G_MIXED = [
  { path: 'a.txt', staged: true }, { path: 'a.txt', staged: false },
  { path: 'b.txt', staged: false }, { path: 'c.txt', staged: false },
]
const keysOf = (changes: readonly GroupRow[]): string[] => changes.map(changeKey)

it('groupPickState is none for an empty group or an empty selection', () => {
  expect(groupPickState(new Set(), [])).toBe('none')
  expect(groupPickState(new Set(['a.txt:w']), [])).toBe('none')
  expect(groupPickState(new Set(), G_MIXED)).toBe('none')
})

it('groupPickState is all only when every row of the group is picked', () => {
  const all = new Set(keysOf(G_MIXED))
  expect(groupPickState(all, G_MIXED)).toBe('all')
  // A pick of the same path on the other side is not this group's row.
  expect(groupPickState(new Set(['a.txt:w', 'b.txt:w', 'c.txt:w']), [{ path: 'a.txt', staged: true }, { path: 'b.txt', staged: true }])).toBe('none')
})

it('groupPickState is partial when some but not all rows are picked', () => {
  expect(groupPickState(new Set(['a.txt:s']), G_MIXED)).toBe('partial')
  expect(groupPickState(new Set(['a.txt:s', 'a.txt:w', 'b.txt:w']), G_MIXED)).toBe('partial')
})

it('toggleGroupKeys picks every row of the group when not all are picked', () => {
  const next = toggleGroupKeys(new Set(['z.txt:w']), G_MIXED)
  expect([...next].sort()).toEqual(['a.txt:s', 'a.txt:w', 'b.txt:w', 'c.txt:w', 'z.txt:w'].sort())
})

it('toggleGroupKeys clears just the group when every row is already picked', () => {
  const picked = new Set([...keysOf(G_MIXED), 'z.txt:w'])
  const next = toggleGroupKeys(picked, G_MIXED)
  expect([...next], 'picks outside the group survive the toggle').toEqual(['z.txt:w'])
})

it('toggleGroupKeys round-trips all→none on the group alone', () => {
  const once = toggleGroupKeys(new Set(), G_MIXED)
  expect(groupPickState(once, G_MIXED)).toBe('all')
  const twice = toggleGroupKeys(once, G_MIXED)
  expect(twice.size).toBe(0)
})

it('toggleGroupKeys is empty-safe', () => {
  const next = toggleGroupKeys(new Set(['z.txt:w']), [])
  expect([...next], 'an empty group changes nothing').toEqual(['z.txt:w'])
})

it('commitTargets keeps a working-tree pick and hands it to the host', () => {
  const targets = commitTargets(['a.txt:w', 'b.txt:w'])
  expect(targets.paths).toEqual(['a.txt', 'b.txt'])
  expect(targets.indexOnly, 'staging the file again is what a working-tree pick asks for').toEqual([])
})

it('commitTargets commits an index-only pick without re-staging it', () => {
  const targets = commitTargets(['a.txt:s'])
  expect(targets.paths).toEqual(['a.txt'])
  expect(targets.indexOnly, 'a partial git add -p must survive the commit').toEqual(['a.txt'])
})

it('commitTargets treats a path picked on both sides as a working-tree pick', () => {
  const targets = commitTargets(['a.txt:s', 'a.txt:w'])
  expect(targets.paths, 'one path, not two').toEqual(['a.txt'])
  expect(targets.indexOnly, 'both sides means the whole file').toEqual([])
})

it('commitTargets is undefined for an empty selection (commit everything staged)', () => {
  expect(commitTargets([]).paths).toBe(undefined)
  expect(commitTargets([]).indexOnly).toEqual([])
  expect(commitTargets(['junk', 'a.txt:w']).paths, 'keys without a known side are ignored').toEqual(['a.txt'])
})
