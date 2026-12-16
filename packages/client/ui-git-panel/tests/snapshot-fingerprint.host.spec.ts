import { expect, it } from 'vitest'

import { createHash } from 'node:crypto'
import { DEFAULT_CONFIG, snapshotForSession } from '../src/host/core.ts'
import { createFsDeps } from '../src/host/fs-deps.ts'
import type { SnapshotDeps } from '../src/host/core.ts'
import type { GitRunResult } from '../src/host/git.ts'
import { snapshotFingerprint } from '../src/host/snapshot-fingerprint.ts'
import type { GitSnapshot } from '../src/types.ts'
import { succeeded } from './result-helpers.ts'

const status = ' M a.txt\0M  b.txt\0'
const date = '2020-01-01T00:00:00Z'

/** Fixture repository the snapshot is sampled from; `config` overrides DEFAULT_CONFIG. */
interface FixtureOptions {
  readonly root?: string
  readonly statusExitCode?: number
  readonly statusLossy?: boolean
  readonly config?: Record<string, unknown>
}

async function fixture ({ root = '/fixture', statusExitCode = 0, statusLossy = false, config = {} }: FixtureOptions = {}) {
  const commands: string[][] = []
  const deps: SnapshotDeps = {
    run: { run: async (argv): Promise<GitRunResult> => {
      commands.push([...argv])
      let stdout = '', exitCode = 0, stdoutLossy = false
      if (argv[1] === 'rev-parse') {
        if (argv.includes('--show-toplevel')) stdout = root
        // The checkout-role probe: a primary checkout's git dir is its common
        // dir. (The linked case has its own test against real git.)
        else if (argv.includes('--git-common-dir')) stdout = '.git\n.git'
        else stdout = 'abc123'
      }
      else if (argv[1] === 'symbolic-ref') stdout = 'main'
      else if (argv[1] === 'status') { stdout = status; exitCode = statusExitCode; stdoutLossy = statusLossy }
      else if (argv[1] === 'rev-list') stdout = '1\t2'
      else if (argv[1] === 'log') stdout = `abcdef123456\x1fabc123\x1ffeat: sample\x1fTester\x1f${date}`
      else if (argv[1] === 'diff') stdout = argv.includes('--cached') ? '2\t1\tb.txt\n' : '3\t2\ta.txt\n'
      else if (argv[1] === 'remote') stdout = 'origin\thttps://github.com/owner/repo.git\t(fetch)\n'
      else expect.fail(`unexpected command: ${argv.join(' ')}`)
      return { stdout, exitCode, stdoutLossy, stderr: '', timedOut: false, cancelled: false }
    } },
    fs: {
      ...createFsDeps(),
      realpath: async (path: string): Promise<string> => path,
      stat: async () => ({ mtimeMs: 1234, size: 10, mode: 0o644, isDirectory: () => false, isFile: () => true }),
    },
    sessions: { liveCwd: () => root, persistedMeta: async () => undefined },
  }
  const result = await snapshotForSession(deps, { ...DEFAULT_CONFIG, ...config }, 's')
  expect(result.ok).toBe(true)
  return { snapshot: succeeded(result).value, commands }
}

/** The own enumerable properties of one snapshot node, as the digest walks it. */
function propertiesOf (node: object): Array<[string, unknown]> {
  return Object.entries(node).map(([key, value]): [string, unknown] => [key, value])
}

/** Read one own property of a snapshot node; the graph is walked by name. */
function readProperty (node: object, key: string): unknown {
  for (const [name, value] of propertiesOf(node)) if (name === key) return value
  return undefined
}

function different (value: unknown): unknown {
  if (value === null) return 'changed'
  if (typeof value === 'boolean') return !value
  if (typeof value === 'number') return value + 1
  if (typeof value === 'string') return value + '-changed'
  return null
}

function leaves (value: unknown, path: string[] = []): Array<{ path: string[]; value: unknown }> {
  if (value !== null && typeof value === 'object') return Object.entries(value).flatMap(([key, child]) => leaves(child, [...path, key]))
  return [{ path, value }]
}

/** Reverse every object's own key order in place, recursing through its values. */
function reverseKeys (value: object): void {
  if (Array.isArray(value)) {
    for (const child of value) if (child !== null && typeof child === 'object') reverseKeys(child)
    return
  }
  const entries = propertiesOf(value)
  for (const [key] of entries) Reflect.deleteProperty(value, key)
  for (const [key, child] of entries.reverse()) {
    if (child !== null && typeof child === 'object') reverseKeys(child)
    Reflect.set(value, key, child)
  }
}

/** A copy of the snapshot carrying one extra wire field the current type does
 * not declare: the digest must fold in whatever the host added. */
function withExtra<T extends object> (snapshot: GitSnapshot, extra: T): GitSnapshot & T {
  return Object.assign({}, snapshot, extra)
}

/** A copy of the snapshot whose every object carries its keys in reverse order. */
function reversedKeys (snapshot: GitSnapshot): GitSnapshot {
  const copy = structuredClone(snapshot)
  reverseKeys(copy)
  return copy
}

it('the final snapshot exposes its deterministic SHA-256 business fingerprint without extra commands', async () => {
  const first = await fixture(), second = await fixture()
  expect(first.snapshot.stateFingerprint).toMatch(/^[0-9a-f]{64}$/)
  expect(first.snapshot.stateFingerprint).toBe(snapshotFingerprint(first.snapshot))
  expect(first.snapshot.stateFingerprint).toBe(second.snapshot.stateFingerprint)
  expect(first.commands).toEqual(second.commands)
  expect(first.commands.length, 'workspace resolution plus the existing nine snapshot commands').toBe(10)
})

it('fingerprint uses SHA-256 over recursively ordered business JSON', async () => {
  const { snapshot } = await fixture()
  const { checkedAt: _checkedAt, stateFingerprint: _stateFingerprint, ...business } = snapshot
  function sorted (value: unknown): unknown {
    if (Array.isArray(value)) return value.map(sorted)
    if (value === null || typeof value !== 'object') return value
    return Object.fromEntries(Object.keys(value).sort().map((key): [string, unknown] => [key, sorted(readProperty(value, key))]))
  }
  const expected = createHash('sha256').update(JSON.stringify(sorted(business))).digest('hex')
  expect(snapshotFingerprint(snapshot)).toBe(expected)
})

it('every emitted top-level business field changes the digest when changed', async () => {
  const { snapshot } = await fixture()
  const expected = snapshotFingerprint(snapshot)
  for (const [key, value] of propertiesOf(snapshot)) {
    if (key === 'checkedAt' || key === 'stateFingerprint') continue
    expect(snapshotFingerprint({ ...snapshot, [key]: different(value) }), key).not.toBe(expected)
  }
  expect(snapshotFingerprint(withExtra(snapshot, { futureWireField: 'included' })), 'future additive fields are included naturally').not.toBe(expected)
})

it('every emitted nested business leaf participates in the digest', async () => {
  const { snapshot } = await fixture()
  const expected = snapshotFingerprint(snapshot)
  for (const { path, value } of leaves(snapshot)) {
    if (path.length === 1 && (path[0] === 'checkedAt' || path[0] === 'stateFingerprint')) continue
    if (path.length === 1) continue
    const changed = structuredClone(snapshot)
    let parent: object = changed
    for (const key of path.slice(0, -1)) {
      const child = readProperty(parent, key)
      if (child === null || typeof child !== 'object') throw new Error(`expected an object at ${key}`)
      parent = child
    }
    const leaf = path.at(-1)
    if (leaf === undefined) throw new Error('a leaf path names at least one key')
    Reflect.set(parent, leaf, different(value))
    expect(snapshotFingerprint(changed), path.join('.')).not.toBe(expected)
  }
})

it('sampling time and an existing fingerprint do not affect the digest or mutate the snapshot', async () => {
  const { snapshot } = await fixture()
  const before = structuredClone(snapshot)
  const expected = snapshotFingerprint(snapshot)
  expect(snapshotFingerprint({ ...snapshot, checkedAt: snapshot.checkedAt + 100, stateFingerprint: 'old-digest' })).toBe(expected)
  const { stateFingerprint: _stateFingerprint, ...legacy } = snapshot
  expect(snapshotFingerprint(legacy)).toBe(expected)
  expect(snapshot).toEqual(before)
  expect(snapshotFingerprint(withExtra(snapshot, { extension: { checkedAt: 1 } })), 'only top-level sampling fields are excluded').not.toBe(snapshotFingerprint(withExtra(snapshot, { extension: { checkedAt: 2 } })))
})

it('object insertion order is ignored recursively while array order is preserved', async () => {
  const { snapshot } = await fixture()
  expect(snapshotFingerprint(reversedKeys(snapshot))).toBe(snapshotFingerprint(snapshot))
  expect(snapshotFingerprint({ ...snapshot, changes: [...snapshot.changes].reverse() })).not.toBe(snapshotFingerprint(snapshot))
})

it('undefined object fields and non-finite array values follow JSON wire semantics', async () => {
  const { snapshot } = await fixture()
  expect(snapshotFingerprint(withExtra(snapshot, { extension: undefined }))).toBe(snapshotFingerprint(snapshot))
  expect(snapshotFingerprint(withExtra(snapshot, { extension: { value: undefined } })))
    .toBe(snapshotFingerprint(withExtra(snapshot, { extension: {} })))
  const oddNumbers = snapshotFingerprint(withExtra(snapshot, { extension: [undefined, NaN, Infinity, -Infinity] }))
  expect(oddNumbers).toBe(snapshotFingerprint(withExtra(snapshot, { extension: [null, null, null, null] })))
  expect(snapshotFingerprint(withExtra(snapshot, { extension: null }))).not.toBe(snapshotFingerprint(snapshot))
})

it('equal status stdout with lossy or failed delivery fingerprints the changed final state', async () => {
  const regular = await fixture()
  const lossy = await fixture({ statusLossy: true })
  const failed = await fixture({ statusExitCode: 1 })
  // A clipped read keeps the stream's tail, so the first NUL field is a
  // fragment: parsing it as XY would invent a change on a real path. The
  // surviving whole records are kept.
  expect(lossy.snapshot.changes.map(c => c.path), 'the leading fragment record is dropped').toEqual(['b.txt'])
  expect(regular.snapshot.changes.map(c => c.path)).toEqual(['a.txt', 'b.txt'])
  expect(regular.snapshot.truncated).toBe(false)
  expect(regular.snapshot.truncatedReason).toBe(undefined)
  expect(lossy.snapshot.truncated).toBe(true)
  expect(lossy.snapshot.truncatedReason).toBe('lossy')
  expect(failed.snapshot.dirty).toBe(false)
  expect(failed.snapshot.changes).toEqual([])
  expect(lossy.snapshot.stateFingerprint).not.toBe(regular.snapshot.stateFingerprint)
  expect(failed.snapshot.stateFingerprint).not.toBe(regular.snapshot.stateFingerprint)
  // A clipped expanded stream triggers the collapsed fallback; here that read is
  // clipped too, so the final state keeps the lossy list and says why.
  expect(lossy.commands).toEqual([...regular.commands, ['git', 'status', '--porcelain=v1', '-z', '--untracked-files=normal']])
  expect(failed.commands).toEqual(regular.commands)
})

it('maxChanges truncation affects the digest while full counts remain accurate', async () => {
  const full = await fixture()
  const capped = await fixture({ config: { maxChanges: 1 } })
  expect(capped.snapshot.changes.length).toBe(1)
  expect(capped.snapshot.truncated).toBe(true)
  expect(capped.snapshot.staged).toBe(full.snapshot.staged)
  expect(capped.snapshot.modified).toBe(full.snapshot.modified)
  expect(capped.snapshot.stats.fileCount).toBe(full.snapshot.stats.fileCount)
  expect(capped.snapshot.stateFingerprint).not.toBe(full.snapshot.stateFingerprint)
  expect(capped.commands).toEqual(full.commands)
})

it('root and each wire configuration preference affect the final snapshot digest', async () => {
  const { snapshot } = await fixture()
  expect((await fixture({ root: '/another-root' })).snapshot.stateFingerprint).not.toBe(snapshot.stateFingerprint)
  const preferences = new Map<keyof GitSnapshot, string | number | boolean>([
    ['refreshIntervalMs', 1000],
    ['markerStyle', 'off'],
    ['defaultDiffView', 'split'],
    ['graphStyle', 'compact'],
    ['suggestEnabled', false],
    ['detectCheckouts', false],
    ['followSessionCheckout', false],
    ['filesFollowRepo', true],
    ['collapseReposOnPick', true],
  ])
  for (const [key, value] of preferences) {
    const changed = await fixture({ config: { [key]: value } })
    expect(changed.snapshot[key]).toBe(value)
    expect(changed.snapshot.stateFingerprint, key).not.toBe(snapshot.stateFingerprint)
  }
})
