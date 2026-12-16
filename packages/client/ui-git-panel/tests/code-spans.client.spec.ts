import { expect, it } from 'vitest'

import { splitHighlightSpans } from '../src/client/testkit.ts'

it('word emphasis splits syntax tokens at both boundaries without losing text or style', () => {
  const blue = { color: 'var(--shiki-blue)' }
  const red = { color: 'var(--shiki-red)' }
  const result = splitHighlightSpans([
    { text: 'const', style: blue }, { text: ' user', style: red }, { text: 'Name', style: blue },
  ], [7, 12])
  expect(result.map(part => part.map(s => s.text).join(''))).toEqual(['const u', 'serNa', 'me'])
  expect(result[1].map(s => s.style)).toEqual([red, blue])
})

it('word emphasis uses UTF-16 offsets and leaves untrusted text intact', () => {
  const source = '😀<script>alert(1)</script>'
  const spans = [{ text: '😀<script>', style: { color: 'red' } }, { text: 'alert(1)</script>', style: { color: 'blue' } }]
  const sections = splitHighlightSpans(spans, [2, 10])
  expect(sections.flat().map(span => span.text).join('')).toBe(source)
  expect(sections.map(part => part.map(span => span.text).join(''))).toEqual(['😀', '<script>', 'alert(1)</script>'])
})

it('word emphasis handles zero-width ranges and full-line changes', () => {
  const spans = [{ text: 'abc', style: { color: 'blue' } }]
  expect(splitHighlightSpans(spans, [1, 1]).map(part => part.map(s => s.text).join(''))).toEqual(['a', '', 'bc'])
  expect(splitHighlightSpans(spans, [0, 3]).map(part => part.map(s => s.text).join(''))).toEqual(['', 'abc', ''])
})
