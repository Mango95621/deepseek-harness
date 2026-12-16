// @vitest-environment jsdom
/**
 * The shared click-to-copy path control: which sliver of the path renders as
 * the directory, where the separator lives, how the confirmation replaces the
 * directory slot, and that a click never hands the event to `onCopy`.
 */
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { JSX } from 'react'
import { pathCopyButton } from '../src/client/path-copy-button.tsx'
import { en } from '../src/client/locales.ts'
import type { CopyFeedback } from '../src/client/copy-feedback.ts'

afterEach(cleanup)

const t = (key: keyof typeof en, params?: Record<string, string | number>): string => {
  const raw = en[key]
  if (params === undefined) return raw
  return raw.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? ''))
}

function draw(overrides: {
  readonly path?: string
  readonly feedback?: CopyFeedback
  readonly onCopy?: () => void
  readonly rootClass?: string
  readonly dirClass?: string
  readonly sepClass?: string
  readonly nameClass?: string
  readonly extraClass?: string
  readonly disabled?: boolean
  readonly separator?: 'split' | 'attached'
  readonly elementKey?: string
  readonly checkSize?: number
} = {}): JSX.Element {
  return pathCopyButton({
    path: overrides.path ?? 'src/client/app.ts',
    feedback: overrides.feedback ?? 'idle',
    onCopy: overrides.onCopy ?? (() => {}),
    t,
    rootClass: overrides.rootClass ?? 'gp-files__path',
    dirClass: overrides.dirClass ?? 'gp-files__path-dir',
    ...(overrides.sepClass === undefined ? {} : { sepClass: overrides.sepClass }),
    nameClass: overrides.nameClass ?? 'gp-files__path-name',
    ...(overrides.extraClass === undefined ? {} : { extraClass: overrides.extraClass }),
    ...(overrides.disabled === undefined ? {} : { disabled: overrides.disabled }),
    ...(overrides.separator === undefined ? {} : { separator: overrides.separator }),
    ...(overrides.elementKey === undefined ? {} : { elementKey: overrides.elementKey }),
    ...(overrides.checkSize === undefined ? {} : { checkSize: overrides.checkSize }),
  })
}

it('splits a nested path into a directory element, its own separator and the name', () => {
  const { container } = render(draw())
  const button = container.querySelector('button')
  expect(button?.className).toBe('gp-files__path')
  const parts = [...button!.children].map(child => [child.tagName, child.textContent])
  expect(parts).toEqual([['SPAN', 'src/client'], ['SPAN', '/'], ['SPAN', 'app.ts'], ['SPAN', '']])
  expect(button?.querySelector('span')?.className).toBe('gp-files__path-dir')
})

it('takes a caller-supplied separator class and extra root classes', () => {
  const { container } = render(draw({ sepClass: 'gp-own-sep', extraClass: 'gp-modal__path-btn' }))
  const button = container.querySelector('button')
  expect(button?.className).toBe('gp-files__path gp-modal__path-btn')
  expect(button?.children[1]!.className).toBe('gp-own-sep')
})

it('folds the separator into the directory span in attached shape', () => {
  const { container } = render(draw({ separator: 'attached' }))
  const parts = [...container.querySelector('button')!.children].map(child => child.textContent)
  expect(parts).toEqual(['src/client/', 'app.ts', ''])
})

it('marks a root-level file and drops the directory slot entirely', () => {
  const { container } = render(draw({ path: 'README.md' }))
  const button = container.querySelector('button')!
  const names = [...button.querySelectorAll('span')]
  expect(names.map(span => span.textContent)).toEqual(['README.md', ''])
  expect(names[0]!.className).toBe('gp-files__path-name gp-files__path-name--root')
})

it('keeps the attached separator off a root-level file', () => {
  const { container } = render(draw({ path: 'README.md', separator: 'attached' }))
  expect(container.querySelector('button')!.textContent).toBe('README.md')
})

it('names the action and the path on the accessible label', () => {
  const { container } = render(draw())
  expect(container.querySelector('button')?.getAttribute('aria-label')).toBe('Copy relative path src/client/app.ts')
})

it('swaps the directory slot for a check mark once the write succeeded', () => {
  const { container } = render(draw({ feedback: 'copied', checkSize: 13 }))
  const button = container.querySelector('button')!
  expect(button.className).toBe('gp-files__path gp-files__path--copied')
  expect(button.getAttribute('aria-label')).toBe('Path copied src/client/app.ts')
  const svg = button.querySelector('svg')
  expect(svg).not.toBeNull()
  expect(svg?.getAttribute('width')).toBe('13')
  // The directory and its separator are gone; the name stays.
  expect(button.textContent).toBe('app.tsPath copied')
})

it('only recolours on failure, keeping the path visible', () => {
  const { container } = render(draw({ feedback: 'error' }))
  const button = container.querySelector('button')!
  expect(button.className).toBe('gp-files__path gp-files__path--error')
  expect(button.getAttribute('aria-label')).toBe('Copy failed src/client/app.ts')
  // The failure keeps dir/name in place; only the live region adds the phrase.
  const parts = [...button.children].map(child => [child.tagName, child.textContent])
  expect(parts).toEqual([['SPAN', 'src/client'], ['SPAN', '/'], ['SPAN', 'app.ts'], ['SPAN', 'Copy failed']])
})

it('announces the outcome only while feedback is live', () => {
  const live = (feedback: CopyFeedback): string =>
    render(draw({ feedback })).container.querySelector('.gp-copy-live')?.textContent ?? ''
  expect([live('idle'), live('copied'), live('error')]).toEqual(['', 'Path copied', 'Copy failed'])
})

it('reports the click without forwarding the event object', () => {
  const onCopy = vi.fn()
  const { container } = render(draw({ onCopy }))
  fireEvent.click(container.querySelector('button')!)
  expect(onCopy).toHaveBeenCalledTimes(1)
  expect(onCopy).toHaveBeenCalledWith()
})

it('disables the button and marks the anchor while a disabled control is expected', () => {
  const onCopy = vi.fn()
  const { container } = render(draw({ disabled: true, onCopy }))
  const button = container.querySelector('button') as HTMLButtonElement
  expect(button.disabled).toBe(true)
  const anchor = container.querySelector('.gp-info-tip-anchor')
  expect(anchor?.className).toBe('gp-info-tip-anchor gp-files__path-tip gp-info-tip-anchor--disabled')
})

it('places the element key on the tip anchor when a caller renders the control in an array', () => {
  const { container } = render(<ul>{[draw({ elementKey: 'path' })]}</ul>)
  expect(container.querySelector('.gp-info-tip-anchor')).not.toBeNull()
})

it('treats an empty path as nothing to explain', () => {
  const onCopy = vi.fn()
  const { container } = render(draw({ path: '', disabled: true, onCopy }))
  const button = container.querySelector('button') as HTMLButtonElement
  expect(button.disabled).toBe(true)
  // No directory, and the empty name is still a real element rather than a text node.
  const names = [...button.querySelectorAll('span')]
  expect(names.map(span => span.textContent)).toEqual(['', ''])
  expect(names[0]!.className).toBe('gp-files__path-name gp-files__path-name--root')
})
