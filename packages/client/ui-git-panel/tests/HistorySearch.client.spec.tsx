// @vitest-environment jsdom
/**
 * The history toolbar's scope picker plus its search box: the scope menu
 * offers the path scope only when the host says it can answer one, the label
 * text and the placeholder adapt to the scope and to a narrow toolbar, and
 * choosing a scope reports it.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { HistorySearch } from '../src/client/HistorySearch.tsx'
import { en } from '../src/client/locales.ts'
import type { GitKey } from '../src/client/locales.ts'
import type { PathSearchSupport } from '../src/client/overview-hooks.ts'
import { HISTORY_PATH_SEARCH_MAX_LENGTH } from '../src/client/types.ts'

afterEach(cleanup)

function t(key: GitKey): string {
  return en[key] ?? key
}

interface Props {
  readonly value?: string
  readonly scope?: 'message' | 'path'
  readonly support?: PathSearchSupport
  readonly labelNarrow?: boolean
  readonly narrow?: boolean
}

function renderSearch({ value = '', scope = 'message', support = 'supported', labelNarrow = false, narrow = false }: Props = {}): {
  readonly onChange: ReturnType<typeof vi.fn>
  readonly onScopeChange: ReturnType<typeof vi.fn>
  readonly container: HTMLElement
} {
  const onChange = vi.fn()
  const onScopeChange = vi.fn()
  const { container } = render(<HistorySearch
    value={value} scope={scope} support={support} labelNarrow={labelNarrow} narrow={narrow}
    onChange={onChange} onScopeChange={onScopeChange} t={t}
  />)
  return { onChange, onScopeChange, container }
}

it('starts on the message scope, with the full placeholder and label', () => {
  const { container } = renderSearch()
  const box = screen.getByRole('textbox')
  expect(box.getAttribute('placeholder')).toBe(en['overview.search'])
  expect(box.getAttribute('aria-label')).toBe(en['overview.search'])
  expect(box.hasAttribute('maxlength')).toBe(false)
  expect(box.getAttribute('title')).toBeNull()
  expect(container.querySelector('.gp-history-search')?.getAttribute('data-search-scope')).toBe('message')
  expect(screen.getByRole('button', { name: `${en['overview.searchScope']}: ${en['overview.searchMessage']}` })).toBeTruthy()
})

it('hides the scope label and shortens the placeholder in a narrow toolbar', () => {
  const { container } = renderSearch({ narrow: true, labelNarrow: true })
  expect(screen.getByRole('textbox').getAttribute('placeholder')).toBe(en['overview.searchShort'])
  expect(container.querySelector('.gp-select-trigger__label')).toBeNull()
})

it('switches to the path scope: folder icon, path placeholder and a length cap', () => {
  const { container } = renderSearch({ scope: 'path' })
  const box = screen.getByRole('textbox')
  expect(box.getAttribute('placeholder')).toBe(en['overview.searchPathHint'])
  expect(box.getAttribute('aria-label')).toBe(en['overview.searchPathHint'])
  expect(box.getAttribute('title')).toBe(en['overview.searchPathHelp'])
  expect(box.getAttribute('maxlength')).toBe(String(HISTORY_PATH_SEARCH_MAX_LENGTH))
  expect(container.querySelector('.gp-history-search')?.getAttribute('data-search-scope')).toBe('path')
})

it('shortens the path placeholder in a narrow toolbar', () => {
  renderSearch({ scope: 'path', narrow: true })
  expect(screen.getByRole('textbox').getAttribute('placeholder')).toBe(en['overview.searchPathShort'])
})

it('reports typed text', () => {
  const { onChange } = renderSearch()
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'fix' } })
  expect(onChange).toHaveBeenCalledWith('fix')
})

it('opens the scope menu and switches to the message scope', async () => {
  const { onScopeChange } = renderSearch({ scope: 'path' })
  const trigger = screen.getByRole('button', { name: `${en['overview.searchScope']}: ${en['overview.searchPath']}` })
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(trigger)
  expect(trigger.getAttribute('aria-expanded')).toBe('true')
  const item = await screen.findByRole('menuitem', { name: en['overview.searchMessage'] })
  fireEvent.click(item)
  expect(onScopeChange).toHaveBeenCalledWith('message')
  await waitFor(() => { expect(trigger.getAttribute('aria-expanded')).toBe('false') })
})

it('closes the scope menu again from the same trigger', async () => {
  renderSearch()
  const trigger = screen.getByRole('button', { name: new RegExp(en['overview.searchScope']) })
  fireEvent.click(trigger)
  await screen.findByRole('menuitem', { name: en['overview.searchMessage'] })
  fireEvent.click(trigger)
  await waitFor(() => { expect(trigger.getAttribute('aria-expanded')).toBe('false') })
})

it('dismisses the scope menu on Escape without choosing a scope', async () => {
  const { onScopeChange } = renderSearch()
  const trigger = screen.getByRole('button', { name: new RegExp(en['overview.searchScope']) })
  fireEvent.click(trigger)
  await screen.findByRole('menuitem', { name: en['overview.searchMessage'] })
  fireEvent.keyDown(document, { key: 'Escape' })
  await waitFor(() => { expect(trigger.getAttribute('aria-expanded')).toBe('false') })
  expect(onScopeChange).not.toHaveBeenCalled()
})

it('offers the path scope and reports it when the host supports it', async () => {
  const { onScopeChange } = renderSearch()
  fireEvent.click(screen.getByRole('button', { name: new RegExp(en['overview.searchScope']) }))
  const item = await screen.findByRole('menuitem', { name: new RegExp(en['overview.searchPath']) })
  expect(item.getAttribute('aria-disabled')).not.toBe('true')
  fireEvent.click(item)
  expect(onScopeChange).toHaveBeenCalledWith('path')
})

it('disables the path scope and shows the pending reason while the capability is unknown', async () => {
  const { onScopeChange } = renderSearch({ support: 'unknown' })
  fireEvent.click(screen.getByRole('button', { name: new RegExp(en['overview.searchScope']) }))
  const item = await screen.findByRole('menuitem', { name: new RegExp(en['overview.searchPath']) })
  expect(screen.getByText(en['overview.searchPathPending'])).toBeTruthy()
  fireEvent.click(item)
  // A row the host cannot serve reports nothing.
  expect(onScopeChange).not.toHaveBeenCalled()
})

it('explains the refusal when the host has no path search at all', async () => {
  const { onScopeChange } = renderSearch({ support: 'unsupported' })
  fireEvent.click(screen.getByRole('button', { name: new RegExp(en['overview.searchScope']) }))
  await screen.findByRole('menuitem', { name: new RegExp(en['overview.searchPath']) })
  expect(screen.getByText(en['overview.searchPathUnsupported'])).toBeTruthy()
  fireEvent.click(screen.getByRole('menuitem', { name: new RegExp(en['overview.searchPath']) }))
  expect(onScopeChange).not.toHaveBeenCalled()
})
