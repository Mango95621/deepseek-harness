// @vitest-environment jsdom
/**
 * The documented fallback for a shell that does not export the platform
 * `Tooltip`: the anchor keeps its `title`, and a resolver label is read at
 * hint time. The primitive is stubbed to `undefined` because every real
 * primitives release in this repo exports it.
 */
import { cleanup, render, screen } from '@testing-library/react'
import type { JSX } from 'react'
import { afterEach, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Tooltip: undefined,
}))

const { PlatformTip } = await import('../src/client/platform-tip.tsx')

afterEach(cleanup)

const ANCHOR = <button type="button">Push</button> as JSX.Element

it('falls back to the native title for a plain string label', async () => {
  render(<PlatformTip label="Force push" children={ANCHOR} />)
  expect(screen.getByRole('button', { name: 'Push' }).getAttribute('title')).toBe('Force push')
})

it('reads a resolver label at hint time in the fallback too', async () => {
  let read = 0
  render(<PlatformTip label={() => { read += 1; return `read ${read}` }} children={ANCHOR} />)
  expect(screen.getByRole('button', { name: 'Push' }).getAttribute('title')).toBe('read 1')
})

it('omits the title entirely while the hint is suppressed', async () => {
  render(<PlatformTip disabled label="Hidden" children={ANCHOR} />)
  expect(screen.getByRole('button', { name: 'Push' }).getAttribute('title')).toBeNull()
})
