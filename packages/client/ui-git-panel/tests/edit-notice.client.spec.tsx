// @vitest-environment jsdom
/**
 * The edit mode's notice bar: one alert per failure kind, the ways forward it
 * offers, and the copy button whose face and live region follow the last write.
 * Also the standing detached-draft note.
 */
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { JSX } from 'react'
import { renderDetachedNote, renderEditNotice, type EditNotice, type EditNoticeActions } from '../src/client/edit-notice.tsx'
import { en } from '../src/client/locales.ts'

afterEach(cleanup)

const t = (key: keyof typeof en, params?: Record<string, string | number>): string => {
  const raw = en[key]
  if (params === undefined) return raw
  return raw.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? ''))
}

function draw(notice: EditNotice | null, overrides: Partial<EditNoticeActions> = {}): JSX.Element | null {
  return renderEditNotice(notice, {
    t,
    retryChunk: () => {},
    saveAnyway: () => {},
    copy: () => {},
    copyFeedback: 'idle',
    reload: () => {},
    overwrite: () => {},
    ...overrides,
  })
}

const buttons = (container: HTMLElement): HTMLButtonElement[] => [...container.querySelectorAll('button')]

/** The notice's button at `index`; every case renders the ones it asserts on. */
function button (container: HTMLElement, index = 0): HTMLButtonElement {
  const found = buttons(container)[index]
  if (found === undefined) throw new Error(`the notice renders no button at ${index}`)
  return found
}

it('renders nothing without a notice', () => {
  expect(draw(null)).toBeNull()
})

it('reports a failed editor chunk and offers a retry', () => {
  const retryChunk = vi.fn()
  const { container, getByRole } = render(draw({ kind: 'chunk-failed' }, { retryChunk }) as JSX.Element)
  expect(getByRole('alert').textContent).toContain('The editor failed to load.')
  const retry = button(container)
  expect(retry.textContent).toBe('Retry')
  fireEvent.click(retry)
  expect(retryChunk).toHaveBeenCalledTimes(1)
})

it('names the syntax problem with its position and language', () => {
  const { container } = render(draw({
    kind: 'syntax', language: 'yaml', issue: { line: 4, column: 7, message: 'unexpected end', count: 1 },
  }) as JSX.Element)
  expect(container.querySelector('.gp-notice__text')?.textContent)
    .toBe('YAML syntax error at line 4, column 7: unexpected end')
  expect(button(container).textContent).toBe('Save anyway')
})

it('omits the position when the parser could not locate the problem', () => {
  const { container } = render(draw({
    kind: 'syntax', language: 'json', issue: { line: 0, column: 0, message: 'bad', count: 1 },
  }) as JSX.Element)
  expect(container.querySelector('.gp-notice__text')?.textContent).toBe('JSON syntax error: bad')
})

it('appends the total once the parser found more than one problem', () => {
  const { container } = render(draw({
    kind: 'syntax', language: 'xml', issue: { line: 2, column: 1, message: 'mismatch', count: 3 },
  }) as JSX.Element)
  expect(container.querySelector('.gp-notice__text')?.textContent)
    .toBe('XML syntax error at line 2, column 1: mismatch (3 problems in total)')
})

it('offers copy, reload and an overwrite carrying the newer hash', () => {
  const copy = vi.fn()
  const reload = vi.fn()
  const overwrite = vi.fn()
  const { container, getByRole } = render(draw({ kind: 'conflict', currentSha256: 'deadbeef' }, { copy, reload, overwrite }) as JSX.Element)
  expect(getByRole('alert').textContent).toContain('The file changed while you were editing it')
  const copyBtn = button(container, 0), reloadBtn = button(container, 1), overwriteBtn = button(container, 2)
  expect([copyBtn.textContent, reloadBtn.textContent, overwriteBtn.textContent])
    .toEqual(['Copy my text', 'Load latest version', 'Overwrite anyway'])
  fireEvent.click(copyBtn)
  fireEvent.click(reloadBtn)
  fireEvent.click(overwriteBtn)
  expect(copy).toHaveBeenCalledTimes(1)
  expect(reload).toHaveBeenCalledTimes(1)
  expect(overwrite).toHaveBeenCalledExactlyOnceWith('deadbeef')
})

it.each([
  ['gone', 'The file no longer exists, so it cannot be saved.'],
  ['disabled', 'Editing is turned off in the plugin settings.'],
])('offers only the draft copy for a %s notice', (kind, text) => {
  const { container } = render(draw({ kind } as EditNotice) as JSX.Element)
  expect(container.querySelector('.gp-notice__text')?.textContent).toBe(text)
  expect(buttons(container).map(button => button.textContent)).toEqual(['Copy my text'])
})

it('explains an unresolvable root instead of blaming the file', () => {
  const { container } = render(draw({ kind: 'root-unavailable' }) as JSX.Element)
  expect(container.querySelector('.gp-notice__text')?.textContent)
    .toBe('The selected repository cannot be resolved: the directory is gone, or it is not the root of a Git repository')
})

it('carries the reason a save failed', () => {
  const { container } = render(draw({ kind: 'error', text: 'disk is full' }) as JSX.Element)
  expect(container.querySelector('.gp-notice__text')?.textContent).toBe('Save failed: disk is full')
})

it.each([
  ['copied', 'Content copied'],
  ['error', 'Copy failed'],
  ['idle', 'Copy my text'],
] as const)('faces the copy button %s', (copyFeedback, label) => {
  const { container } = render(draw({ kind: 'gone' }, { copyFeedback }) as JSX.Element)
  expect(button(container).textContent).toBe(label)
})

it('echoes the copy outcome to a live region only while it is live', () => {
  const live = (copyFeedback: 'idle' | 'copied' | 'error'): string =>
    render(draw({ kind: 'gone' }, { copyFeedback })).container.querySelector('.gp-copy-live')?.textContent ?? ''
  expect([live('idle'), live('copied'), live('error')]).toEqual(['', 'Content copied', 'Copy failed'])
})

it('shows a close control only when the caller can dismiss the notice', () => {
  const close = vi.fn()
  const bare = render(draw({ kind: 'gone' }) as JSX.Element)
  expect(bare.container.querySelector('.gp-notice__close')).toBeNull()
  cleanup()
  const { container } = render(draw({ kind: 'gone' }, { close }) as JSX.Element)
  const closeBtn = container.querySelector('.gp-notice__close') as HTMLButtonElement
  expect(closeBtn.getAttribute('aria-label')).toBe('Close')
  expect(closeBtn.getAttribute('title')).toBe('Close')
  fireEvent.click(closeBtn)
  expect(close).toHaveBeenCalledTimes(1)
})

it('spells the detached draft file against the root it was read under', () => {
  const { container } = render(renderDetachedNote('/srv/repo', 'src/app.ts', t))
  expect(container.querySelector('.gp-notice__text')?.textContent)
    .toBe('The browse root changed: this draft still belongs to /srv/repo/src/app.ts, and saving writes back to that file.')
})

it('falls back to the relative path when the root never resolved', () => {
  const { container } = render(renderDetachedNote(null, 'src/app.ts', t))
  expect(container.querySelector('.gp-notice__text')?.textContent)
    .toBe('The browse root changed: this draft still belongs to src/app.ts, and saving writes back to that file.')
})
