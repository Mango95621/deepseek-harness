/**
 * Highlight-cache tests: the diff view re-renders rows constantly (window moves,
 * ancestor renders), so the same line must never be tokenized twice.
 */
import { expect, it } from 'vitest'

import type { CodeHighlighter } from '@deepseek-ai/dsh-client-ui-primitives'

import { memoizeHighlighter, HL_CACHE_MAX } from '../src/client/testkit.ts'

/** A stand-in highlighter that counts calls and echoes the fragment. */
function counting (): { hl: CodeHighlighter; calls: string[] } {
  const calls: string[] = []
  const hl: CodeHighlighter = (code) => { calls.push(code); return [[{ text: code, style: {} }]] }
  return { hl, calls }
}

it('memoizeHighlighter tokenizes each distinct fragment once', () => {
  const { hl, calls } = counting()
  const cached = memoizeHighlighter(hl)
  expect(cached('const a = 1')).toBe(cached('const a = 1'))
  cached('const a = 1')
  cached('const b = 2')
  cached('const a = 1')
  expect(calls).toEqual(['const a = 1', 'const b = 2'])
})

it('memoizeHighlighter caches an undefined result (grammar not loaded yet)', () => {
  let n = 0
  const cached = memoizeHighlighter(() => { n++; return undefined })
  expect(cached('x')).toBe(undefined)
  expect(cached('x')).toBe(undefined)
  expect(n).toBe(1)
})

it('memoizeHighlighter passes the exact value through', () => {
  const spans = [[{ text: 'a', style: { color: 'var(--shiki-keyword)' } }]]
  const cached = memoizeHighlighter(() => spans)
  expect(cached('a')).toBe(spans)
})

it('memoizeHighlighter drops the cache at the cap instead of growing without bound', () => {
  const { hl, calls } = counting()
  const cached = memoizeHighlighter(hl)
  for (let i = 0; i < HL_CACHE_MAX; i++) cached(`line ${i}`)
  expect(calls.length).toBe(HL_CACHE_MAX)
  // Still a hit at exactly the cap: nothing is evicted until a new fragment
  // arrives.
  cached('line 0')
  expect(calls.length, 'a hit at the cap does not re-tokenize').toBe(HL_CACHE_MAX)
  // One past the cap clears the cache, so previously cached fragments are
  // tokenized again rather than the map growing without bound.
  cached('one more')
  expect(calls.length).toBe(HL_CACHE_MAX + 1)
  cached('line 0')
  expect(calls.length, 'the dropped fragment is tokenized again').toBe(HL_CACHE_MAX + 2)
})

it('each memoized highlighter has its own cache (a language switch starts fresh)', () => {
  const first = counting()
  const second = counting()
  const a = memoizeHighlighter(first.hl)
  const b = memoizeHighlighter(second.hl)
  a('x')
  a('x')
  b('x')
  expect(first.calls.length).toBe(1)
  expect(second.calls.length).toBe(1)
})
