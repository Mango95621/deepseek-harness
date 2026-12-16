// @vitest-environment jsdom
/**
 * The scope guard itself. In the shipped layout the platform menu will not
 * deliver a row it has rendered disabled, so the "host cannot answer a path
 * search" refusal is exercised by handing the selection straight to the
 * component — the case a stale or externally-driven menu would produce.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { en } from '../src/client/locales.ts'
import type { GitKey } from '../src/client/locales.ts'
import type { PathSearchSupport } from '../src/client/overview-hooks.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  // Stand-in that always activates the chosen row, disabled or not.
  Menu: ({ items = [], onSelect, anchor }: {
    readonly items?: readonly { readonly id: string; readonly label?: unknown }[]
    readonly onSelect?: (id: string) => void
    readonly anchor?: ReactNode
  }) => (
    <>
      {anchor}
      {items.map(item => (
        <button key={item.id} type="button" onClick={() => onSelect?.(item.id)}>{item.id}</button>
      ))}
    </>
  ),
}))

const { HistorySearch } = await import('../src/client/HistorySearch.tsx')

afterEach(cleanup)

function t(key: GitKey): string {
  return en[key] ?? key
}

function renderFor(support: PathSearchSupport): ReturnType<typeof vi.fn> {
  const onScopeChange = vi.fn()
  render(<HistorySearch
    value="" scope="message" support={support} labelNarrow={false} narrow={false}
    onChange={() => {}} onScopeChange={onScopeChange} t={t}
  />)
  return onScopeChange
}

it('refuses a path scope the host cannot serve', () => {
  const onScopeChange = renderFor('unsupported')
  const trigger = screen.getByRole('button', { name: new RegExp(en['overview.searchScope']) })
  fireEvent.click(trigger)
  expect(trigger.getAttribute('aria-expanded')).toBe('true')
  fireEvent.click(screen.getByRole('button', { name: 'path' }))
  expect(onScopeChange).not.toHaveBeenCalled()
  // The menu still closes: declining the scope is not the same as staying open.
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
})

it('refuses a path scope whose capability the host has not reported yet', () => {
  const onScopeChange = renderFor('unknown')
  fireEvent.click(screen.getByRole('button', { name: new RegExp(en['overview.searchScope']) }))
  fireEvent.click(screen.getByRole('button', { name: 'path' }))
  expect(onScopeChange).not.toHaveBeenCalled()
})

it('accepts a path scope once the host is known to support one', () => {
  const onScopeChange = renderFor('supported')
  fireEvent.click(screen.getByRole('button', { name: new RegExp(en['overview.searchScope']) }))
  fireEvent.click(screen.getByRole('button', { name: 'path' }))
  expect(onScopeChange).toHaveBeenCalledWith('path')
})
