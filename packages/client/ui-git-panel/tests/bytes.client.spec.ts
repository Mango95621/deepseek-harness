/**
 * formatBytes: 1024-based human size for the file-properties dialog. Whole
 * bytes below 1 KiB keep their exact value (no false precision); larger sizes
 * show one decimal, stepping up when the exact value passes the unit or the
 * one-decimal display would round to 1024.0 (except at the TB ceiling).
 */
import { expect, it } from 'vitest'

import { formatBytes } from '../src/client/testkit.ts'

it('formatBytes keeps sub-KiB values as exact bytes', () => {
  expect(formatBytes(0)).toBe('0 B')
  expect(formatBytes(1)).toBe('1 B')
  expect(formatBytes(1023)).toBe('1023 B')
})

it('formatBytes steps up units at 1024 boundaries', () => {
  expect(formatBytes(1024)).toBe('1.0 KB')
  expect(formatBytes(1536)).toBe('1.5 KB')
  expect(formatBytes(1024 * 1024)).toBe('1.0 MB')
  expect(formatBytes(1024 * 1024 * 1024)).toBe('1.0 GB')
  expect(formatBytes(1024 * 1024 * 1024 * 1024)).toBe('1.0 TB')
})

it('formatBytes never displays a rounded 1024.0 below the TB ceiling', () => {
  // A value one byte under a unit boundary rounds to 1024.0 at one decimal,
  // so it steps up instead of reading "1024.0 KB"/"1024.0 MB".
  expect(formatBytes(1024 * 1024 - 1)).toBe('1.0 MB')
  expect(formatBytes(1024 * 1024 * 1024 - 1)).toBe('1.0 GB')
})

it('formatBytes stops at TB and rejects invalid input', () => {
  // Beyond TB it stays at TB rather than inventing a PB unit the UI never shows.
  expect(formatBytes(1024 * 1024 * 1024 * 1024 * 1024)).toBe('1024.0 TB')
  expect(formatBytes(-1)).toBe('')
  expect(formatBytes(NaN)).toBe('')
  expect(formatBytes(Infinity)).toBe('')
})
