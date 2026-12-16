
import { expect, it } from 'vitest'
import { fileLineChanges, indexLineChanges, matchesLineChangesHead, rememberFileHead } from '../src/client/testkit.ts'
import type { FileLineChange, GitQueryResult } from '../src/types.ts'

it('only the requested source reply can provide its root and comparison', () => {
  const reply: Extract<GitQueryResult, { kind: 'file-content' }> = {
    kind: 'file-content', variant: 'text', path: 'file.txt', root: '/checkout', content: '', lineChanges: [], lineChangesHead: null,
  }
  expect(fileLineChanges('file.txt', reply)).toEqual({ root: '/checkout', head: null, changes: [] })
  expect(fileLineChanges('other.txt', reply)).toBe(undefined)
  for (const key of ['root', 'content', 'lineChanges', 'lineChangesHead']) {
    expect(fileLineChanges('file.txt', { ...reply, [key]: undefined }), `a missing ${key} cannot prove a comparison`).toBe(undefined)
  }
})

it('HEAD matching accepts abbreviated snapshots and distinguishes unborn and changed HEADs', () => {
  const oid = 'b3ce3ea74c94c6d4f87efc2e6da08771ba076128'
  expect(matchesLineChangesHead(oid, oid.slice(0, 7))).toBe(true)
  expect(matchesLineChangesHead(oid, oid.slice(0, 12))).toBe(true)
  expect(matchesLineChangesHead(oid, '')).toBe(false)
  expect(matchesLineChangesHead(oid, '6a8f9b2')).toBe(false)
  expect(matchesLineChangesHead(oid, null)).toBe(false)
  expect(matchesLineChangesHead(null, oid.slice(0, 7))).toBe(false)
  expect(matchesLineChangesHead(null, null)).toBe(true)
})

it('a restored preview remembers the newest confirmed HEAD even before its root resolves', () => {
  const parked = rememberFileHead({ root: '/a', head: 'a100001' }, '/a', 'a200002')
  if (parked === undefined) throw new Error('a sampled head keeps the file head it sampled')
  expect(rememberFileHead(parked, null, undefined)).toEqual({ root: '/a', head: 'a200002' })
  expect(rememberFileHead(parked, '/a', undefined)).toBe(parked)
  expect(matchesLineChangesHead('a100001' + '0'.repeat(33), parked.head)).toBe(false)
  expect(rememberFileHead(parked, '/b', undefined)).toBe(undefined)
  expect(rememberFileHead(parked, '/b', null)).toEqual({ root: '/b', head: null })
})

it('logical rows and gaps use one-based coordinates without fabricating lines', () => {
  const changes: readonly FileLineChange[] = [
    { kind: 'added', start: 1, count: 2 }, { kind: 'modified', start: 3, count: 1 },
    { kind: 'deleted', after: 0, count: 2 }, { kind: 'deleted', after: 2, count: 1 }, { kind: 'deleted', after: 3, count: 5 },
    { kind: 'deleted', after: 4, count: 1 }, { kind: 'deleted', after: 1, count: 0 },
    { kind: 'modified', start: 0, count: 4 }, { kind: 'added', start: 3, count: Number.MAX_SAFE_INTEGER },
  ]
  expect(indexLineChanges(changes, 3)).toEqual({
    rows: new Map([[1, 'added'], [2, 'added'], [3, 'modified']]), gaps: new Map([[0, 2], [2, 1], [3, 5]]),
  })
  expect(indexLineChanges(changes, 0)).toEqual({ rows: new Map(), gaps: new Map([[0, 2]]) })
})
