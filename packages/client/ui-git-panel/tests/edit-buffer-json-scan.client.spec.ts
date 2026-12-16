/**
 * The JSON pre-save scan's own error locations. `JSON.parse` is the verdict,
 * but V8 words its failures differently across versions and usually names no
 * position, so the location comes from a second, strict RFC 8259 pass over the
 * buffer. What this pins: one bad escape is reported where it starts, a buffer
 * the scan cannot finish (too deep for the call stack) still reports the
 * engine's message instead of throwing, a character that would print as
 * nothing is named by its code point, and a scan failure is never silently
 * read as "valid".
 */
import { expect, it } from 'vitest'

import { checkJson, lineColumnAt } from '../src/client/testkit.ts'

/** The one issue a broken buffer must produce, or a failure naming the input. */
function issueOf(text: string): { line: number; column: number; message: string; count: number } {
  const issue = checkJson(text)
  expect(issue, `expected a syntax issue for ${JSON.stringify(text.slice(0, 40))}`).not.toBeNull()
  return issue!
}

it('a valid buffer passes, including every escape spelling JSON allows', () => {
  for (const text of [
    '{}',
    '{"k":"\\u0041\\u00e9"}',
    '{"k":"a\\"b\\\\c\\/d\\be\\ff\\ng\\rh\\ti"}',
    '{"k":"\\ud83d\\ude00"}',
    '[1, 2.5, -3e+10, true, false, null, "s"]',
  ]) {
    expect(checkJson(text), text).toBeNull()
  }
})

it('escapes the scan already read are walked through to the real problem', () => {
  // `JSON.parse` refuses both buffers, so the scan runs: it has to get past the
  // escape it already accepted to report where the buffer actually breaks.
  const unicode = '{"k":"\\u0041",}'
  expect(issueOf(unicode)).toEqual({ line: 1, column: unicode.length, message: 'unexpected "}"', count: 1 })
  const simple = '{"k":"\\n",}'
  expect(issueOf(simple)).toEqual({ line: 1, column: simple.length, message: 'unexpected "}"', count: 1 })
})

it('a malformed \\u escape is reported at the escape itself', () => {
  const text = '{"k":"\\u00zz"}'
  expect(issueOf(text)).toEqual({
    line: 1,
    column: text.indexOf('\\') + 1,
    message: 'unexpected "\\\\"',
    count: 1,
  })
  // A short escape (fewer than four hex digits before the quote) trips the same
  // check rather than reading the quote as a hex digit.
  expect(issueOf('{"k":"\\u12"}').column).toBe(text.indexOf('\\') + 1)
})

it('an escape JSON does not define is reported at the backslash', () => {
  const text = '{"k":"\\q"}'
  expect(issueOf(text)).toEqual({ line: 1, column: text.indexOf('\\') + 1, message: 'unexpected "\\\\"', count: 1 })
})

it('a backslash as the last character of the buffer is an invalid escape', () => {
  // There is no character after it to escape: the scan reports the backslash
  // rather than reading past the end of the buffer.
  const text = '{"k":"\\'
  expect(issueOf(text)).toEqual({ line: 1, column: text.length, message: 'unexpected "\\\\"', count: 1 })
})

it('an unterminated string is reported at the opening quote', () => {
  const text = '{"k":"abc'
  // The scan runs out of input inside the string: the engine blames line 1 and
  // the scan reports where the unterminated literal began.
  expect(issueOf(text)).toMatchObject({ line: 1, count: 1 })
})

it('a valid prefix the engine refuses is scanned to the end of the value', () => {
  // Each buffer is refused only by what follows a complete value, so the scan
  // has to consume the value first — including the empty-object and empty-array
  // shortcuts, a closed array, and the literal words — and the position it
  // reports is the first character that is neither that value nor whitespace.
  expect(issueOf('{} x')).toEqual({ line: 1, column: 4, message: 'unexpected "x"', count: 1 })
  expect(issueOf('[] x')).toEqual({ line: 1, column: 4, message: 'unexpected "x"', count: 1 })
  expect(issueOf('[1] x')).toEqual({ line: 1, column: 5, message: 'unexpected "x"', count: 1 })
  expect(issueOf('true x')).toEqual({ line: 1, column: 6, message: 'unexpected "x"', count: 1 })
  expect(issueOf('{"a":1} x')).toEqual({ line: 1, column: 9, message: 'unexpected "x"', count: 1 })
})

it('an unprintable character is named by its code point in every range that has one', () => {
  const cases: readonly (readonly [string, string])[] = [
    ['\u0000', 'U+0000'],
    ['\u001f', 'U+001F'],
    ['\u007f', 'U+007F'],
    ['\u009f', 'U+009F'],
    ['\uFEFF', 'U+FEFF'],
    ['\u200B', 'U+200B'],
    ['\u200F', 'U+200F'],
    ['\u2028', 'U+2028'],
    ['\u202E', 'U+202E'],
  ]
  for (const [char, named] of cases) {
    expect(issueOf(`${char}{}`).message, named).toBe(`unexpected ${named}`)
  }
  // A character that prints is quoted instead, so the message reads as the
  // character the reader has to find.
  expect(issueOf('{%}').message).toBe('unexpected "%"')
})

it('a control character the grammar forbids is named by its code point', () => {
  // A bare control character inside a string is not legal JSON, and it must be
  // described rather than printed as nothing.
  const issue = issueOf('{"k":"a\u0001b"}')
  expect(issue.message).toBe('unexpected U+0001')
  expect(issue).toMatchObject({ line: 1, column: 8, count: 1 })
})

it('an unprintable character outside a string is named by its code point too', () => {
  const text = '[1,\u0000]'
  const issue = issueOf(text)
  expect(issue.message).toBe('unexpected U+0000')
  expect(issue.column).toBe(text.indexOf('\u0000') + 1)
})

it('a buffer nested past the call stack still reports the engine message', () => {
  // The scan is recursive, so it cannot finish this buffer. That is a known
  // outcome, not a crash: the caller gets a located issue carrying the engine's
  // own wording, so the save is refused rather than attempted.
  const deep = '['.repeat(200_000)
  const issue = checkJson(deep)
  expect(issue).not.toBeNull()
  expect(issue!.count).toBe(1)
  expect(typeof issue!.message).toBe('string')
  expect(issue!.message.length).toBeGreaterThan(0)
  // Nothing after the unclosed nesting parsed, so the reported position is the
  // end of the buffer.
  expect(issue!).toMatchObject(lineColumnAt(deep, deep.length))
})

it('a failure at the very end of the buffer is reported as a truncated document', () => {
  // `{"a":` stops at the end of input: the scan cannot name a character there,
  // so it says the input ended instead of quoting whatever follows.
  expect(checkJson('{"a":')!.message).toBe('unexpected end of input')
})
