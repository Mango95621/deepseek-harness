/**
 * canCopyContent: eligibility of the file browser's "copy file content"
 * button. Locks the three product rules — text documents only (binary, image,
 * over-cap, error, and loading previews excluded), strictly under the shared
 * 10 MiB copy envelope, with the stat size preferred and the loaded body's
 * UTF-8 length as the fallback.
 */
import { expect, it } from 'vitest'

import { canCopyContent } from '../src/client/testkit.ts'
import { FILE_COPY_MAX_BYTES } from '../src/types.ts'

it('copy content applies only to a loaded text preview', () => {
  expect(canCopyContent({ kind: 'text', size: 24, content: 'const x = 1\n' })).toBe(true)
  expect(canCopyContent({ kind: 'binary', size: 5 }), 'binary bodies never copy').toBe(false)
  expect(canCopyContent({ kind: 'image', size: 64 }), 'a content-less image never copies').toBe(false)
  expect(canCopyContent({ kind: 'image', size: 120, content: '<svg/>\n' }), 'an SVG copies its markup').toBe(true)
  // Reachable only when the profile cap is set above the envelope; the host
  // then serves the picture and the envelope still decides the clipboard.
  expect(canCopyContent({ kind: 'image', size: FILE_COPY_MAX_BYTES, content: '<svg/>' }), 'the envelope still gates an SVG').toBe(false)
  expect(canCopyContent({ kind: 'tooLarge', size: FILE_COPY_MAX_BYTES + 1 }), 'unreadable bodies never copy').toBe(false)
  expect(canCopyContent({ kind: 'error' })).toBe(false)
  expect(canCopyContent({ kind: 'loading' })).toBe(false)
  expect(canCopyContent({ kind: 'idle' })).toBe(false)
})

it('copy content enforces the envelope strictly below 10 MiB', () => {
  expect(canCopyContent({ kind: 'text', size: FILE_COPY_MAX_BYTES - 1, content: 'x' })).toBe(true)
  // An SVG past the image cap arrives as a text preview, so 4–10 MiB of markup
  // stays copyable — the point of serving it as source instead of tooLarge.
  expect(canCopyContent({ kind: 'text', size: FILE_COPY_MAX_BYTES - 1, content: '<svg/>' }), 'an over-cap SVG served as source is copyable').toBe(true)
  expect(canCopyContent({ kind: 'text', size: FILE_COPY_MAX_BYTES, content: 'x' }), 'the envelope itself is not copyable').toBe(false)
  expect(canCopyContent({ kind: 'text', size: FILE_COPY_MAX_BYTES + 1, content: 'x' })).toBe(false)
})

it('copy content falls back to the body byte length without a stat size', () => {
  expect(canCopyContent({ kind: 'text', content: 'const x = 1\n' })).toBe(true)
  expect(canCopyContent({ kind: 'text', content: undefined }), 'an empty body is still a text file').toBe(true)
  expect(canCopyContent({ kind: 'text', content: 'a'.repeat(FILE_COPY_MAX_BYTES) }), 'an oversized body stays out of the clipboard').toBe(false)
  // Byte vs character counting: '€' is 3 UTF-8 bytes, so half an envelope of
  // characters is under the limit as characters but over it as bytes — a
  // char-counting regression would wrongly report true here.
  expect(canCopyContent({ kind: 'text', content: '€'.repeat(FILE_COPY_MAX_BYTES / 2) }), 'multibyte bodies count UTF-8 bytes, not characters').toBe(false)
  expect(canCopyContent({ kind: 'text', content: '€'.repeat(1000) }), 'a small multibyte body still copies').toBe(true)
})
