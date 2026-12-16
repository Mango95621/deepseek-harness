/**
 * Word-level ranges around surrogate pairs. A pair's two UTF-16 units are
 * separate code units, so a common prefix or suffix that starts on the low half
 * would slice the character in two and render each half as a replacement glyph.
 * Both ends are therefore pulled back into the change before the ranges are
 * measured.
 */
import { expect, it } from 'vitest'

import { intraLineDiff } from '../src/client/testkit.ts'

it('a common suffix starting inside a surrogate pair is not common ground', () => {
  // Both lines end in the emoji's low half, but only one carries the high half:
  // counting that half as common would leave the left emphasis pointing at the
  // pair's first unit alone. The whole glyph is the change instead.
  expect(intraLineDiff('let a = 😀;', 'let a = \ude00;')).toEqual({ left: [8, 10], right: [8, 9] })
})

it('a common prefix ending inside a surrogate pair is pulled back too', () => {
  // Mirror image: the high half matches on both sides and the low half does
  // not, so the emphasis starts before the pair rather than inside it.
  const range = intraLineDiff('let a = 😀;', 'let a = \ud83d;')
  expect(range).not.toBeNull()
  expect(range!.left[0], 'the range starts at the pair, not after its first unit').toBe(8)
})

it('an unchanged emoji is left out of the emphasized range entirely', () => {
  // Identical tails are common ground: only the value before the emoji differs,
  // so the emoji itself is outside both ranges.
  expect(intraLineDiff('let a = 1 😀;', 'let a = 2 😀;')).toEqual({ left: [8, 9], right: [8, 9] })
})
