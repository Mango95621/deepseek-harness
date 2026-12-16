/**
 * rtlPathText: the visible text of a path line that elides from the left.
 * An absolute path gets an invisible LRM (U+200E) prefix so the leading '/'
 * is anchored inside the rtl run and the ellipsis swallows it with the rest
 * of the head; anything without a leading '/' reaches the DOM unchanged.
 */
import { expect, it } from 'vitest'

import { rtlPathText } from '../src/client/testkit.ts'

const LRM = '\u200e'

it('rtlPathText prefixes an absolute path with an invisible LRM', () => {
  expect(rtlPathText('/Users/a')).toBe(LRM + '/Users/a')
  expect(rtlPathText('/Users/a').charCodeAt(0)).toBe(0x200e)
  expect(rtlPathText('/')).toBe(LRM + '/')
})

it('rtlPathText leaves paths without a leading slash unchanged', () => {
  expect(rtlPathText('Users/a')).toBe('Users/a')
  expect(rtlPathText('fixture-repo/site')).toBe('fixture-repo/site')
  expect(rtlPathText('')).toBe('')
})
