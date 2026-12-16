import { expect, it } from 'vitest'

import { EventEmitter } from 'node:events'

/**
 * Record every warning, error and uncaught exception for a page's lifetime.
 *
 * The upstream unit spec imported this from the repository's browser e2e lane
 * (`test/e2e/page-errors.mjs`), which is not part of this package's port.
 */
function watchPageErrors (page: EventEmitter, errors: string[]): void {
  page.on('console', (message: { type: () => string; text: () => string }) => {
    const type = message.type()
    if (type === 'error' || type === 'warning') errors.push(`${type}: ${message.text()}`)
  })
  page.on('pageerror', (error: Error) => errors.push(`pageerror: ${error.message}`))
}

it('browser console guard records warnings, errors and page exceptions without text filtering', () => {
  const page = new EventEmitter()
  const errors: string[] = []
  watchPageErrors(page, errors)
  const message = (type: string, text: string) => ({ type: () => type, text: () => text })
  page.emit('console', message('log', 'diagnostic'))
  page.emit('console', message('info', 'informational'))
  page.emit('console', message('warning', 'chunk load failed: unexpected warning'))
  page.emit('console', message('error', 'render failed'))
  page.emit('pageerror', new Error('uncaught failure'))
  expect(errors).toEqual([
    'warning: chunk load failed: unexpected warning',
    'error: render failed',
    'pageerror: uncaught failure',
  ])
  // The upstream case pinned node's ERR_ASSERTION; vitest's own AssertionError
  // is the equivalent failure of a clean-console equality assertion.
  expect(() => expect(errors).toEqual([]), 'warnings must fail a clean-console assertion')
    .toThrow(expect.objectContaining({ name: 'AssertionError' }))
})

it('browser console guard keeps independent pages isolated', () => {
  const left = new EventEmitter()
  const right = new EventEmitter()
  const leftErrors: string[] = []
  const rightErrors: string[] = []
  watchPageErrors(left, leftErrors)
  watchPageErrors(right, rightErrors)
  left.emit('console', { type: () => 'warning', text: () => 'left only' })
  expect(leftErrors).toEqual(['warning: left only'])
  expect(rightErrors).toEqual([])
})
