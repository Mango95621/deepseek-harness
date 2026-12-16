/**
 * The version-read pipeline behind the commit dialog's file view / copy: one
 * target at a time, in-flight joins, last-answer cache, and a generation that
 * drops replies the view has moved past. Pure module, no renderer.
 */
import { expect, it } from 'vitest'

import {
  createVersionReads, fileVersionKey, fileVersionQuery, fileVersionStateOf,
} from '../src/client/hookkit.ts'
import type { FileVersionState, FileVersionTarget } from '../src/client/file-version.ts'

const READY: FileVersionState = { kind: 'ready', content: 'body\n', size: 5 }

/** A load the test settles by hand. */
function deferred (): { promise: Promise<FileVersionState>; resolve: (state: FileVersionState) => void } {
  let resolve!: (state: FileVersionState) => void
  const promise = new Promise<FileVersionState>((settle) => { resolve = settle })
  return { promise, resolve }
}

it('a target read joins the in-flight request instead of asking twice', async () => {
  const reads = createVersionReads()
  const gate = deferred()
  let loads = 0
  const published: FileVersionState[] = []
  const load = (): Promise<FileVersionState> => { loads++; return gate.promise }
  const a = reads.read('k', load, s => published.push(s))
  const b = reads.read('k', load, s => published.push(s))
  gate.resolve(READY)
  expect(await a).toEqual(READY)
  expect(await b).toEqual(READY)
  expect(loads, 'the second read reuses the first request').toBe(1)
  expect(published, 'one answer, one publish').toEqual([READY])
})

it('a settled answer is cached and re-published to the next caller', () => {
  const reads = createVersionReads()
  const noop = () => {}
  return reads.read('k', async () => READY, noop).then(() => {
    expect(reads.peek('k'), 'the body is cached for the open target').toEqual(READY)
    let loads = 0
    const published: FileVersionState[] = []
    return reads.read('k', () => { loads++; return Promise.resolve(READY) }, s => published.push(s)).then((state) => {
      expect(state).toEqual(READY)
      expect(loads, 'a cache hit never reaches the host').toBe(0)
      expect(published, 'the cached value is already on screen').toEqual([])
    })
  })
})

it('invalidate drops a reply that belongs to the previous target', async () => {
  const reads = createVersionReads()
  const gate = deferred()
  const published: FileVersionState[] = []
  const read = reads.read('old', () => gate.promise, s => published.push(s))
  reads.invalidate()
  gate.resolve(READY)
  expect(await read, 'the promise still settles for its caller').toEqual(READY)
  expect(published, 'a reply for the previous target neither paints nor is cached').toEqual([])
  expect(reads.peek('old')).toBe(null)
})

it('an error is not cached, so the next read retries', async () => {
  const reads = createVersionReads()
  let loads = 0
  const status = (): Promise<FileVersionState> => {
    loads++
    return Promise.resolve(loads === 1 ? { kind: 'error' } : READY)
  }
  expect(await reads.read('k', status, () => {})).toEqual({ kind: 'error' })
  expect(reads.peek('k'), 'a failed read leaves nothing to show').toBe(null)
  expect(await reads.read('k', status, () => {}), 'the retry reads again').toEqual(READY)
  expect(loads).toBe(2)
})

it('the cache holds one target: moving to another key starts a fresh read', async () => {
  const reads = createVersionReads()
  await reads.read('a', async () => READY, () => {})
  await reads.read('b', async () => ({ kind: 'absent' }), () => {})
  expect(reads.peek('a'), 'only the current target is kept').toBe(null)
  expect(reads.peek('b')).toEqual({ kind: 'absent' })
})

it('the key and request name every input of the read', () => {
  const commit: FileVersionTarget = { path: 'src/a.ts', base: 'commit', commit: 'abc123' }
  expect(fileVersionKey(commit)).toBe('commit\u0000abc123\u0000src/a.ts')
  expect(fileVersionKey({ path: 'a.ts', base: 'worktree' })).toBe('worktree\u0000\u0000a.ts')
  expect(fileVersionKey(null)).toBe(null)
  expect(fileVersionQuery(commit)).toEqual({ kind: 'file-version', path: 'src/a.ts', base: 'commit', commit: 'abc123' })
  expect(fileVersionQuery({ path: 'a.ts', base: 'staged' })).toEqual({ kind: 'file-version', path: 'a.ts', base: 'staged' })
})

it('a text reply without a body is an error, not an empty file', () => {
  expect(fileVersionStateOf({ kind: 'file-version', path: 'a.ts', variant: 'text', size: 9 })).toEqual({ kind: 'error' })
  expect(fileVersionStateOf({ kind: 'file-version', path: 'a.ts', variant: 'text', content: 'x\n', size: 2 })).toEqual({ kind: 'ready', content: 'x\n', size: 2 })
  expect(fileVersionStateOf({ kind: 'file-version', path: 'big.bin', variant: 'tooLarge', size: 11 * 1024 * 1024 })).toEqual({ kind: 'tooLarge', size: 11 * 1024 * 1024 })
  expect(fileVersionStateOf({ kind: 'file-version', path: 'gone', variant: 'absent' })).toEqual({ kind: 'absent' })
})
