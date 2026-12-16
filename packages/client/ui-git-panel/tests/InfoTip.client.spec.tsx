// @vitest-environment jsdom
/**
 * The read-only information hint: the anchor shell keeps the explained
 * control's DOM identity, and the hint is a plain platform bubble either way.
 */
import { cleanup, render, screen } from '@testing-library/react'
import type { JSX } from 'react'
import { afterEach, expect, it } from 'vitest'
import { InfoTip } from '../src/client/info-tip.tsx'

afterEach(cleanup)

const CHILD = <button type="button">path/to/file.ts</button> as JSX.Element

it('wraps the control in the anchor shell and keeps it clickable', () => {
  const { container } = render(<InfoTip content="Two lines\nof detail" children={CHILD} />)
  const anchor = container.querySelector('.gp-info-tip-anchor')
  expect(anchor).not.toBeNull()
  expect(anchor?.querySelector('button')?.textContent).toBe('path/to/file.ts')
})

it('appends the owner class to the anchor shell when one is given', () => {
  const { container } = render(<InfoTip content="hint" className="gp-repo-row" children={CHILD} />)
  expect(container.querySelector('.gp-info-tip-anchor')?.className).toBe('gp-info-tip-anchor gp-repo-row')
})

it('accepts a resolver so the hint text is read when the bubble shows', () => {
  render(<InfoTip content={() => 'resolved at show time'} children={CHILD} />)
  expect(screen.getByRole('button', { name: 'path/to/file.ts' })).not.toBeNull()
})
