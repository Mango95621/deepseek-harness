// @vitest-environment jsdom
/**
 * The shared dropdown trigger: the a11y state it publishes, the per-row
 * disabled/writable gate, and the two ways a caller styles the chip.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { selectTrigger } from '../src/client/select-trigger.tsx'

afterEach(cleanup)

it('announces itself as a collapsed menu button carrying the label', () => {
  render(selectTrigger(false, 'main', () => {}))
  const btn = screen.getByRole('button', { name: 'main' })
  expect(btn.getAttribute('aria-haspopup')).toBe('menu')
  expect(btn.getAttribute('aria-expanded')).toBe('false')
  expect(btn.getAttribute('title')).toBe('main')
  expect(btn.textContent).toContain('main')
})

it('tracks the caller-owned open state and toggles on click', () => {
  const toggle = vi.fn()
  render(selectTrigger(true, 'main', toggle))
  const btn = screen.getByRole('button')
  expect(btn.getAttribute('aria-expanded')).toBe('true')
  fireEvent.click(btn)
  expect(toggle).toHaveBeenCalledTimes(1)
})

it('disables the trigger for a busy or unwritable row', () => {
  render(selectTrigger(false, 'main', () => {}, { disabled: true, ariaLabel: 'Author' }))
  const btn = screen.getByRole('button', { name: 'Author' })
  expect(btn.hasAttribute('disabled')).toBe(true)
})

it('keeps the shared base class and appends an extra one when given', () => {
  const { container: plain } = render(selectTrigger(false, 'a', () => {}))
  expect(plain.querySelector('button')?.className).toBe('gp-select-trigger')
  cleanup()
  const { container: styled } = render(selectTrigger(false, 'a', () => {}, { extraClass: 'gp-chip' }))
  expect(styled.querySelector('button')?.className).toBe('gp-select-trigger gp-chip')
})

it('carries the id the caller points a label at', () => {
  render(selectTrigger(false, 'a', () => {}, { id: 'since-filter' }))
  expect(screen.getByRole('button').id).toBe('since-filter')
})
