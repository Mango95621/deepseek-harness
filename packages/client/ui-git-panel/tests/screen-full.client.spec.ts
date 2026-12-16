/**
 * Full-screen request failure classification: every way the toggle can fail
 * maps to the notice key that names its reason, so the control is never dead
 * and silent. A Permissions-Policy lockout surfaces as a TypeError from the
 * request; everything else falls back to the generic refusal.
 */
import { expect, it } from 'vitest'

import { screenFailKeyOf, SCREEN_TIMEOUT_MS } from '../src/client/testkit.ts'

it('a TypeError is a Permissions-Policy lockout', () => {
  expect(screenFailKeyOf(new TypeError('permissions policy'))).toBe('files.screenFullBlocked')
})

it('a plain rejection falls back to the generic refusal', () => {
  expect(screenFailKeyOf(new Error('denied'))).toBe('files.screenFullRefused')
})

it('a non-Error rejection value still resolves to a notice key', () => {
  expect(screenFailKeyOf('denied')).toBe('files.screenFullRefused')
  expect(screenFailKeyOf(undefined)).toBe('files.screenFullRefused')
  expect(screenFailKeyOf(null)).toBe('files.screenFullRefused')
})

it('every failure maps to a screenFull* notice key', () => {
  for (const err of [new TypeError('x'), new Error('y'), new DOMException('z', 'NotAllowedError'), undefined]) {
    expect(screenFailKeyOf(err)).toMatch(/^files\.screenFull/)
  }
})

it('the watchdog tolerance is positive and finite', () => {
  expect(Number.isFinite(SCREEN_TIMEOUT_MS) && SCREEN_TIMEOUT_MS > 0).toBeTruthy()
})
