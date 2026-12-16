
import { expect, it } from 'vitest'
import { CommitShowReader, COMMIT_SHOW_CONCURRENCY, COMMIT_PREVIEW_CONCURRENCY, COMMIT_PREVIEW_QUEUE_LIMIT, COMMIT_SHOW_CACHE_LIMIT } from '../src/client/testkit.ts'

/** One read the stand-in loader holds open for the test to resolve or reject. */
interface PendingRead {
  hash: string
  signal: AbortSignal
  resolve: (value: string | null) => void
  reject: (reason?: unknown) => void
}

function controlled(): { reader: CommitShowReader<string>; calls: PendingRead[] } {
  const calls: PendingRead[] = []
  const reader = new CommitShowReader<string>((hash, signal) =>
    new Promise<string | null>((resolve, reject) => { calls.push({ hash, signal, resolve, reject }) }))
  return { reader, calls }
}
const turn = async () => { await Promise.resolve(); await Promise.resolve() }

it('show-read budgets remain explicit rather than following a weakened implementation', () => {
  expect({
    active: COMMIT_SHOW_CONCURRENCY, previews: COMMIT_PREVIEW_CONCURRENCY,
    queued: COMMIT_PREVIEW_QUEUE_LIMIT, cached: COMMIT_SHOW_CACHE_LIMIT,
  }).toEqual({ active: 3, previews: 2, queued: 8, cached: 50 })
})

it('show reader bounds active previews and queued demand under an 80-hash burst', async () => {
  const { reader, calls } = controlled()
  let dropped = 0
  const reads = Array.from({ length: 80 }, (_, i) => reader.read('p' + i, 'preview').then((body) => { if (body === null) dropped++; return body }))
  await turn()
  expect(calls.length).toBe(COMMIT_PREVIEW_CONCURRENCY)
  expect(dropped).toBe(80 - COMMIT_PREVIEW_CONCURRENCY - COMMIT_PREVIEW_QUEUE_LIMIT)
  reader.dispose()
  expect((await Promise.all(reads)).every(body => body === null)).toBe(true)
  expect(calls.every(call => call.signal.aborted)).toBe(true)
})

it('selection has a reserved slot and takes precedence over queued previews', async () => {
  const { reader, calls } = controlled()
  reader.read('p0', 'preview'); reader.read('p1', 'preview')
  reader.read('queued-preview', 'preview')
  reader.read('selected', 'selection')
  expect(calls.length).toBe(COMMIT_SHOW_CONCURRENCY)
  expect(calls[2]!.hash).toBe('selected')
  reader.read('next-selection', 'selection')
  calls[0]!.resolve('p0')
  await turn()
  expect(calls[3]!.hash).toBe('next-selection')
  reader.dispose()
})

it('active startup lanes cannot be freed by selection joining a preview', () => {
  const { reader, calls } = controlled()
  reader.read('p0', 'preview'); reader.read('p1', 'preview')
  reader.read('p0', 'selection'); reader.read('p1', 'selection')
  reader.read('p2', 'preview')
  expect(calls.length).toBe(COMMIT_PREVIEW_CONCURRENCY)
  reader.read('current', 'selection')
  expect(calls.at(-1)!.hash).toBe('current')
  expect(calls.length).toBe(COMMIT_SHOW_CONCURRENCY)
  reader.dispose()
})

it('aborting one preview consumer preserves the shared selection flight', async () => {
  const { reader, calls } = controlled()
  const preview = new AbortController()
  const transient = reader.read('shared', 'preview', preview.signal)
  const selected = reader.read('shared', 'selection')
  preview.abort()
  expect(await transient).toBe(null)
  expect(calls.length).toBe(1)
  expect(calls[0]!.signal.aborted).toBe(false)
  calls[0]!.resolve('shared body')
  expect(await selected).toBe('shared body')
  expect(reader.peek('shared')).toBe('shared body')
  reader.dispose()
})

it('replacing a queued selection retains its preview consumer', async () => {
  const { reader, calls } = controlled()
  reader.read('p0', 'preview'); reader.read('p1', 'preview'); reader.read('s0', 'selection')
  const preview = reader.read('shared-queued', 'preview')
  const superseded = reader.read('shared-queued', 'selection')
  reader.read('latest', 'selection')
  expect(await superseded).toBe(null)
  calls[2]!.resolve('s0'); await turn()
  expect(calls[3]!.hash).toBe('latest')
  calls[0]!.resolve('p0'); await turn()
  expect(calls[4]!.hash).toBe('shared-queued')
  calls[4]!.resolve('kept preview')
  expect(await preview).toBe('kept preview')
  reader.dispose()
})

it('queued preview cancellation never starts a remote read and active reads remain reusable', async () => {
  const { reader, calls } = controlled()
  const a = reader.read('a', 'preview'), b = reader.read('b', 'preview')
  const signal = new AbortController()
  const queued = reader.read('never-start', 'preview', signal.signal)
  signal.abort()
  expect(await queued).toBe(null)
  reader.cancelPreviews()
  expect(await Promise.all([a, b])).toEqual([null, null])
  calls[0]!.resolve('cached-a'); calls[1]!.resolve('cached-b'); await turn()
  expect(await reader.read('a', 'selection')).toBe('cached-a')
  expect(calls.length).toBe(2)
  reader.dispose()
})

it('show cache is bounded and hits refresh actual LRU recency', async () => {
  let reads = 0
  const reader = new CommitShowReader<string>(async (hash) => { reads++; return hash })
  for (let i = 0; i < COMMIT_SHOW_CACHE_LIMIT; i++) await reader.read('p' + i, 'preview')
  expect(reader.peek('p0')).toBe('p0')
  await reader.read('extra', 'selection')
  expect(reader.peek('p0')).toBe('p0')
  expect(reader.peek('p1')).toBe(undefined)
  expect(reads).toBe(COMMIT_SHOW_CACHE_LIMIT + 1)
  reader.dispose()
})

it('disposed readers reject stale work and cannot cache a late reply', async () => {
  const { reader, calls } = controlled()
  const pending = reader.read('same', 'selection')
  reader.dispose()
  expect(await pending).toBe(null)
  calls[0]!.resolve('late'); await turn()
  expect(reader.peek('same')).toBe(undefined)
  expect(await reader.read('other', 'selection')).toBe(null)
  expect(calls.length).toBe(1)
})

it('selection cancellation reapplies the preview queue cap after demotion', async () => {
  const { reader, calls } = controlled()
  reader.read('a', 'preview'); reader.read('b', 'preview'); reader.read('s', 'selection')
  const kept = reader.read('demoted', 'preview')
  const selection = new AbortController()
  const cancelled = reader.read('demoted', 'selection', selection.signal)
  const queued = Array.from({ length: COMMIT_PREVIEW_QUEUE_LIMIT }, (_, i) => reader.read('q' + i, 'preview'))
  selection.abort()
  expect(await cancelled).toBe(null)
  expect(await kept, 'demotion cannot grow the preview queue to nine').toBe(null)
  expect(calls.length).toBe(COMMIT_SHOW_CONCURRENCY)
  reader.dispose()
  await Promise.all(queued)
})

it('pre-abort, synchronous throw and rejection all settle without leaking slots', async () => {
  let count = 0
  const reader = new CommitShowReader(() => { count++; if (count === 1) throw new Error('sync'); return Promise.reject(new Error('async')) })
  const signal = new AbortController(); signal.abort()
  expect(await reader.read('pre-abort', 'preview', signal.signal)).toBe(null)
  expect(count).toBe(0)
  expect(await reader.read('sync', 'preview')).toBe(null)
  expect(await reader.read('async', 'selection')).toBe(null)
  expect(await reader.read('again', 'preview')).toBe(null)
  expect(count).toBe(3)
  reader.dispose()
})

it('disposal during the loader safely rejects reentrant work', async () => {
  let reentrant: Promise<string | null> | undefined
  let calls = 0
  const reader = new CommitShowReader(() => {
    calls++
    reader.dispose()
    reentrant = reader.read('other', 'selection')
    return Promise.resolve('late')
  })
  expect(await reader.read('first', 'preview')).toBe(null)
  expect(await reentrant).toBe(null)
  expect(calls).toBe(1)
  expect(reader.peek('first')).toBe(undefined)
})
