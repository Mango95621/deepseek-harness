// @vitest-environment jsdom
/**
 * The two shared diff-toolbar controls. Asserted on what the reader sees and
 * presses: the accessible name, the pressed/disabled state, and the mode the
 * press asks for. Expansion is meaningless for a one-sided view, so the toggle
 * says so by staying disabled rather than disappearing.
 */
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { JSX } from 'react'
import { renderDiffExpand, renderDiffModes } from '../src/client/diff-controls.tsx'
import { en, type GitKey } from '../src/client/locales.ts'
import type { DiffMode } from '../src/client/DiffView.tsx'

afterEach(cleanup)

const t = (key: GitKey, params?: Record<string, string | number>): string => {
  const raw = en[key]
  return params === undefined ? raw : raw.replace(/\{(\w+)\}/gu, (_, name: string) => String(params[name]))
}

function expand(mode: DiffMode, expanded: boolean, style?: JSX.IntrinsicElements['button']['style']) {
  const onToggleExpand = vi.fn()
  const view = render(renderDiffExpand({ mode, expanded, onToggleExpand, t, ...(style === undefined ? {} : { style }) }))
  return { ...view, onToggleExpand }
}

describe('renderDiffExpand', () => {
  it('offers expansion on a whole-file view and presses off while collapsed', () => {
    const { getByRole, onToggleExpand } = expand('unified', false)
    const button = getByRole('button', { name: en['diff.expandAll'] })
    expect(button.getAttribute('aria-pressed')).toBe('false')
    expect((button as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(button)
    expect(onToggleExpand).toHaveBeenCalledTimes(1)
  })

  it('rewords and presses on once the whole file is expanded', () => {
    const { getByRole } = expand('split', true)
    const button = getByRole('button', { name: en['diff.collapse'] })
    expect(button.getAttribute('aria-pressed')).toBe('true')
  })

  it('disables the toggle on a one-sided view, where expansion means nothing', () => {
    const { getByRole } = expand('before', false)
    expect((getByRole('button', { name: en['diff.expandAll'] }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('carries the caller placement so the control keeps the right edge when there are no stats', () => {
    const { getByRole } = expand('unified', false, { marginLeft: 'auto' })
    expect(getByRole('button', { name: en['diff.expandAll'] }).style.marginLeft).toBe('auto')
  })
})

describe('renderDiffModes', () => {
  const modes = (mode: DiffMode, options: readonly DiffMode[] = ['unified', 'split', 'before', 'after'], onMode = vi.fn()) => {
    const view = render(renderDiffModes({ mode, modes: options, onMode, t }))
    return { ...view, onMode }
  }

  it('names the group so the three switches read as one control', () => {
    const { getByRole } = modes('unified')
    expect(getByRole('group', { name: en['diff.viewMode'] })).toBeTruthy()
  })

  it('asks for the split view, then returns to unified once split is up', () => {
    const collapsed = modes('unified')
    fireEvent.click(collapsed.getByRole('button', { name: en['diff.toSplit'] }))
    expect(collapsed.onMode).toHaveBeenCalledWith('split')
    cleanup()
    const split = modes('split')
    const pressed = split.getByRole('button', { name: en['diff.toUnified'] })
    expect(pressed.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(pressed)
    expect(split.onMode).toHaveBeenCalledWith('unified')
  })

  it('shows each side switch unpressed until its own side is up, then returns to unified', () => {
    const unified = modes('unified')
    const before = unified.getByRole('button', { name: en['diff.before'] })
    expect(before.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(before)
    expect(unified.onMode).toHaveBeenCalledWith('before')
    cleanup()
    const after = modes('after')
    const pressed = after.getByRole('button', { name: en['diff.backToUnified'] })
    expect(pressed.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(pressed)
    expect(after.onMode).toHaveBeenCalledWith('unified')
  })

  it('omits a switch whose view is not offered', () => {
    const { queryByRole, getByRole } = modes('unified', ['unified', 'before'])
    expect(queryByRole('button', { name: en['diff.toSplit'] })).toBeNull()
    expect(queryByRole('button', { name: en['diff.after'] })).toBeNull()
    expect(getByRole('button', { name: en['diff.before'] })).toBeTruthy()
  })
})
