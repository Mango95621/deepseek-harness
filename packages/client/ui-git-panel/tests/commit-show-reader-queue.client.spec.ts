/**
 * The show reader's queue housekeeping: which consumer a new selection drops,
 * what cancelling previews leaves behind, and what an in-flight read resolves to
 * once the reader is disposed.
 *
 * Three lanes share one budget — at most `COMMIT_SHOW_CONCURRENCY` loads run at
 * once, previews among them capped at `COMMIT_PREVIEW_CONCURRENCY` — so the
 * interesting behavior is what happens to whoever is waiting when the budget
 * runs out, when the user selects something else, and when the surface goes
 * away.
 */
import { describe, expect, it } from 'vitest'
import {
  COMMIT_PREVIEW_CONCURRENCY, COMMIT_SHOW_CONCURRENCY, CommitShowReader,
} from '../src/client/commit-show-reader.ts'

/** A load that never settles until the test says so, recording what it started. */
interface Gate {
  readonly started: string[]
  readonly settle: (hash: string, value: string | null) => void
  readonly load: (hash: string) => Promise<string | null>
}

function gatedLoad (): Gate {
  const resolvers = new Map<string, (value: string | null) => void>()
  const started: string[] = []
  return {
    started,
    settle: (hash, value) => {
      const resolve = resolvers.get(hash)
      if (resolve === undefined) throw new Error(`nothing is reading ${hash}`)
      resolve(value)
    },
    load: (hash) => {
      started.push(hash)
      return new Promise<string | null>((resolve) => { resolvers.set(hash, resolve) })
    },
  }
}

describe('CommitShowReader queue budget', () => {
  it('drops the superseded queued selection when a newer one arrives', async () => {
    const gate = gatedLoad()
    const reader = new CommitShowReader<string>(gate.load)
    const running = ['a', 'b', 'c'].map(hash => reader.read(hash, 'selection'))
    expect(gate.started).toEqual(['a', 'b', 'c'])

    // The fourth selection only queues: the budget is full.
    const stale = reader.read('d', 'selection')
    expect(gate.started).toEqual(['a', 'b', 'c'])

    // Selecting again retires the queued intent instead of running it later.
    const live = reader.read('e', 'selection')
    await expect(stale).resolves.toBeNull()
    expect(gate.started).toEqual(['a', 'b', 'c'])

    for (const hash of ['a', 'b', 'c']) gate.settle(hash, hash)
    await expect(Promise.all(running)).resolves.toEqual(['a', 'b', 'c'])
    // The freed slots go to the live selection, never to the retired one.
    expect(gate.started).toEqual(['a', 'b', 'c', 'e'])
    gate.settle('e', 'e')
    await expect(live).resolves.toBe('e')
    reader.dispose()
  })

  it('cancels queued previews and leaves selections waiting', async () => {
    const gate = gatedLoad()
    const reader = new CommitShowReader<string>(gate.load)
    // Two previews fill the preview lane, a selection takes the last slot.
    const first = reader.read('p1', 'preview')
    const second = reader.read('p2', 'preview')
    const selected = reader.read('s1', 'selection')
    expect(gate.started).toEqual(['p1', 'p2', 's1'])
    expect(COMMIT_PREVIEW_CONCURRENCY).toBeLessThan(COMMIT_SHOW_CONCURRENCY)

    // A preview waiting for a slot, and a selection waiting behind it.
    const queuedPreview = reader.read('p3', 'preview')
    const queuedSelection = reader.read('s2', 'selection')
    expect(gate.started).toEqual(['p1', 'p2', 's1'])

    reader.cancelPreviews()
    await expect(first).resolves.toBeNull()
    await expect(second).resolves.toBeNull()
    await expect(queuedPreview).resolves.toBeNull()

    // The selections are untouched by a preview cancellation.
    let selectionSettled = false
    void queuedSelection.then(() => { selectionSettled = true })
    void selected.then(() => { selectionSettled = true })
    await Promise.resolve()
    expect(selectionSettled).toBe(false)

    gate.settle('s1', 's1')
    await expect(selected).resolves.toBe('s1')
    expect(gate.started).toEqual(['p1', 'p2', 's1', 's2'])
    gate.settle('s2', 's2')
    await expect(queuedSelection).resolves.toBe('s2')
    reader.dispose()
  })
})

describe('CommitShowReader disposal', () => {
  it('is idempotent and settles everything it still owes', async () => {
    const gate = gatedLoad()
    const reader = new CommitShowReader<string>(gate.load)
    const inflight = reader.read('h', 'selection')
    reader.dispose()
    expect(() => reader.dispose()).not.toThrow()

    // The read may still settle after the reader is gone; the consumer must not
    // be handed a value the disposed reader no longer vouches for.
    gate.settle('h', 'late')
    await expect(inflight).resolves.toBeNull()
  })

  it('refuses new reads and answers from nothing once disposed', async () => {
    const gate = gatedLoad()
    const reader = new CommitShowReader<string>(gate.load)
    reader.dispose()
    await expect(reader.read('h', 'selection')).resolves.toBeNull()
    expect(reader.peek('h')).toBeUndefined()
    expect(gate.started).toEqual([])
  })
})
