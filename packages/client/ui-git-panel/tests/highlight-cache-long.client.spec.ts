/**
 * The one fragment the cache refuses to keep. The entry cap bounds how many
 * fragments are held, not how large they are, and a minified line can be
 * hundreds of kilobytes: keeping a few of those would pin the whole diff's
 * worth of memory for the sake of avoiding one re-tokenization.
 */
import { expect, it } from 'vitest'

import { memoizeHighlighter } from '../src/client/testkit.ts'
import { HL_CACHE_MAX_CHARS } from '../src/client/highlight-cache.ts'

it('a fragment over the size cap is highlighted every time and never kept', () => {
  const calls: string[] = []
  const cached = memoizeHighlighter((code) => { calls.push(code); return [[{ text: code, style: {} }]] })
  const long = 'x'.repeat(HL_CACHE_MAX_CHARS + 1)
  const atCap = 'y'.repeat(HL_CACHE_MAX_CHARS)

  // The oversized fragment still gets an answer — it is simply not remembered.
  expect(cached(long)).toEqual([[{ text: long, style: {} }]])
  cached(long)
  cached(long)
  expect(calls.filter(code => code === long), 'tokenized once per call').toHaveLength(3)

  // Exactly at the cap it is cached like any other fragment, so the boundary is
  // the first fragment strictly over it.
  cached(atCap)
  cached(atCap)
  expect(calls.filter(code => code === atCap), 'the cap itself is cacheable').toHaveLength(1)

  // An oversized fragment does not clear the cache either: the entries already
  // held stay usable.
  cached(long)
  cached(atCap)
  expect(calls.filter(code => code === atCap), 'the held fragment is still a hit').toHaveLength(1)
})
