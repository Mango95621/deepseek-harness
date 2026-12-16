// @vitest-environment jsdom
/**
 * The file-properties dialog: the type row each preview variant derives, the
 * size/lines/dimension/timestamp groups that apply to it, the click-to-copy
 * path rows with their footer feedback, and the Git chips the panel snapshot
 * contributes.
 *
 * The image probe reads `naturalWidth`/`naturalHeight` from an Image the
 * dialog creates itself; jsdom never loads one, so the fake below answers the
 * load the way a decoded data URL would.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { FilePropsModal, type FilePropsInput } from '../src/client/FilePropsModal.tsx'
import { en } from '../src/client/locales.ts'
import type { OpT } from '../src/client/ops-modals.tsx'
import type { GitChange, GitSnapshot } from '../src/client/types.ts'

afterEach(cleanup)

const t: OpT = (key, params) => {
  const template = en[key]
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (whole, name: string) =>
    params[name] === undefined ? whole : String(params[name]))
}

/** The probe the dialog builds for an image variant. Answers the load on the
 * next microtask, or stays held so a test can answer it after the fact. */
const probes: FakeImage[] = []
let holdLoads = false

class FakeImage {
  onload: (() => void) | null = null
  naturalWidth = 320
  naturalHeight = 200
  set src(value: string) {
    if (value === '') return
    if (holdLoads) probes.push(this)
    else queueMicrotask(() => this.onload?.())
  }
}

beforeEach(() => {
  vi.stubGlobal('Image', FakeImage)
  probes.length = 0
  holdLoads = false
})

function change(path: string, status: GitChange['status'], overrides: Partial<GitChange> = {}): GitChange {
  return { path, status, staged: false, isDirectory: false, ...overrides }
}

function snapshot(changes: readonly GitChange[] = []): GitSnapshot {
  return {
    root: '/work/repo', checkedAt: 0, branch: 'main', head: 'a'.repeat(40), unborn: false, dirty: changes.length > 0,
    staged: 0, modified: 0, untracked: 0, ahead: 0, behind: 0, hasUpstream: true, remote: null,
    lastCommit: null, changes,
    stats: {
      fileCount: changes.length, staged: 0, modified: 0, untracked: 0,
      insertions: 0, deletions: 0, lastChangeAt: null, headCommittedAt: null, partial: false,
    },
    truncated: false, refreshIntervalMs: 30_000, showInputPill: true, defaultDiffView: 'unified',
    graphStyle: 'parallel', fontDelta: 0, suggestEnabled: true,
  }
}

function propsFor(input: Partial<FilePropsInput> & { path: string }, overrides: {
  readonly root?: string | null
  readonly snapshot?: GitSnapshot | null
  readonly onClose?: () => void
} = {}): JSX.Element {
  return <FilePropsModal
    input={{ kind: 'text', ignored: false, ...input }}
    root={overrides.root === undefined ? '/work/repo' : overrides.root}
    snapshot={overrides.snapshot === undefined ? null : overrides.snapshot}
    onClose={overrides.onClose ?? (() => {})}
    t={t}
  />
}

function draw(input: Partial<FilePropsInput> & { path: string }, overrides: Parameters<typeof propsFor>[1] = {}): void {
  render(propsFor(input, overrides))
}

/** The value cell of the row whose label is `label`. */
function value(label: string): string {
  const cell = [...document.querySelectorAll('.gp-props__row')]
    .find(row => row.querySelector('.gp-props__label')?.textContent === label)
  return cell?.querySelector('.gp-props__value')?.textContent ?? ''
}

const rowLabels = (): string[] =>
  [...document.querySelectorAll('.gp-props__label')].map(cell => cell.textContent ?? '')

it('names the file, its relative and absolute paths, and the type', () => {
  draw({ path: 'src/client/app.ts' })
  expect(screen.getByRole('dialog').getAttribute('aria-label')).toBe('File properties')
  expect(rowLabels()).toEqual(['Name', 'Type', 'Relative path', 'Absolute path'])
  expect(value('Name')).toBe('app.ts')
  expect(value('Type')).toBe('TypeScript (.ts)')
  expect(value('Relative path')).toBe('src/client/app.ts')
  expect(value('Absolute path')).toBe('/work/repo/src/client/app.ts')
})

it('keeps the absolute row out when no root resolved', () => {
  draw({ path: 'app.ts' }, { root: null })
  expect(rowLabels()).toEqual(['Name', 'Type', 'Relative path'])
})

it('trims a root that already ends in a slash', () => {
  draw({ path: 'app.ts' }, { root: '/work/repo/' })
  expect(value('Absolute path')).toBe('/work/repo/app.ts')
})

it('reads a root-level file name as the whole path', () => {
  draw({ path: 'README' })
  expect(value('Name')).toBe('README')
})

it.each([
  [{ path: 'logo.png', kind: 'image' as const }, 'PNG image (.png)'],
  [{ path: 'photo.jpeg', kind: 'image' as const }, 'JPEG image (.jpeg)'],
  [{ path: 'big.png', kind: 'tooLarge' as const }, 'PNG image (.png)'],
  [{ path: 'blob.bin', kind: 'binary' as const }, 'Binary file'],
  [{ path: 'notes.md', kind: 'text' as const }, 'Markdown (.md)'],
  [{ path: 'data.code-workspace', kind: 'text' as const }, 'JSON (.code-workspace)'],
  [{ path: 'LICENSE', kind: 'text' as const }, 'Text file'],
  [{ path: 'mystery.qqq', kind: 'text' as const }, 'Text file (.qqq)'],
  [{ path: 'mystery.qqq', kind: 'tooLarge' as const }, 'Too large to read (.qqq)'],
])('labels the type row %#', (input, expected) => {
  draw(input)
  expect(value('Type')).toBe(expected)
})

it('falls back to the language of a path whose extension names no image', () => {
  draw({ path: 'notes.txt', kind: 'image' })
  expect(value('Type')).toBe('Text file (.txt)')
})

it('reports a rounded size with the exact byte count above 1 KiB', () => {
  draw({ path: 'a.ts', size: 2048 })
  expect(rowLabels()).toContain('Size')
  expect(value('Size')).toBe('2.0 KB(2,048 bytes)')
})

it('states a sub-KiB size exactly, without repeating it', () => {
  draw({ path: 'a.ts', size: 900 })
  expect(value('Size')).toBe('900 B')
})

it('groups the line count under the stats heading only for text', () => {
  draw({ path: 'a.ts', kind: 'text', lines: 42, size: 10 })
  expect(value('Lines')).toBe('42')
  expect([...document.querySelectorAll('.gp-props__group-title')].map(cell => cell.textContent))
    .toEqual(['Size & stats'])
  cleanup()
  draw({ path: 'photo.png', kind: 'image', lines: 7, size: 10 })
  expect(rowLabels()).not.toContain('Lines')
})

it('reports the decoded dimensions of an image once the probe answers', async () => {
  await act(async () => { draw({ path: 'photo.png', kind: 'image', dataUrl: 'data:image/png;base64,AA' }) })
  expect(value('Dimensions')).toBe('320 × 200')
})

it('probes no image for the other variants, nor for an image without a body', async () => {
  await act(async () => { draw({ path: 'a.ts', kind: 'text', dataUrl: 'data:image/png;base64,AA' }) })
  expect(rowLabels()).not.toContain('Dimensions')
  cleanup()
  await act(async () => { draw({ path: 'photo.png', kind: 'image' }) })
  expect(rowLabels()).not.toContain('Dimensions')
})

it('drops the probe result once the dialog is gone', async () => {
  await act(async () => { draw({ path: 'photo.png', kind: 'image', dataUrl: 'data:image/png;base64,AA' }) })
  cleanup()
  expect(document.querySelector('.gp-props__row')).toBeNull()
})

it('ignores a probe whose file was replaced before it answered', async () => {
  holdLoads = true
  const view = render(propsFor({ path: 'photo.png', kind: 'image', dataUrl: 'data:image/png;base64,AA' }))
  view.rerender(propsFor({ path: 'photo.png', kind: 'image', dataUrl: 'data:image/png;base64,BB' }))
  const stale = probes[0]!, fresh = probes[1]!
  expect(probes).toHaveLength(2)
  stale.naturalWidth = 999
  stale.naturalHeight = 999
  await act(async () => { stale.onload?.() })
  expect(rowLabels()).not.toContain('Dimensions')
  await act(async () => { fresh.onload?.() })
  expect(value('Dimensions')).toBe('320 × 200')
})

it('reports the modification time under its own heading', () => {
  draw({ path: 'a.ts', mtimeMs: Date.parse('2024-03-04T05:06:07Z') })
  expect([...document.querySelectorAll('.gp-props__group-title')].map(cell => cell.textContent))
    .toEqual(['Timestamps'])
  const row = [...document.querySelectorAll('.gp-props__row')]
    .find(candidate => candidate.querySelector('.gp-props__label')?.textContent === 'Modified')
  const cell = row?.querySelector('.gp-props__value span')
  // The face is the absolute local time; the relative age rides the hover title.
  expect(cell?.textContent).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
  expect(cell?.getAttribute('title')).toMatch(/ago|now/i)
})

it('leaves both optional groups out for a preview that reports no stats', () => {
  draw({ path: 'a.ts' })
  expect(document.querySelectorAll('.gp-props__group-title')).toHaveLength(0)
  expect([...document.querySelectorAll('.gp-props__group')]).toHaveLength(1)
})

it('copies either path row and reports the outcome in the footer', async () => {
  const writeText = vi.fn(async () => {})
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
  draw({ path: 'src/app.ts' })
  const buttons = [...document.querySelectorAll<HTMLButtonElement>('.gp-props__copy')]
  expect(buttons.map(button => button.getAttribute('aria-label'))).toEqual(['Click to copy', 'Click to copy'])
  await act(async () => { fireEvent.click(buttons[1]!) })
  expect(writeText).toHaveBeenCalledExactlyOnceWith('/work/repo/src/app.ts')
  expect(document.querySelector('.gp-props__copied')?.textContent).toBe('Path copied')
})

it('reports a refused clipboard write', async () => {
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: vi.fn(async () => { throw new Error('denied') }) } })
  draw({ path: 'src/app.ts' })
  await act(async () => { fireEvent.click(document.querySelector('.gp-props__copy') as HTMLButtonElement) })
  expect(document.querySelector('.gp-props__copied--err')?.textContent).toBe('Copy failed')
})

it('leaves the footer quiet before any copy', () => {
  draw({ path: 'a.ts' })
  expect(document.querySelector('.gp-props__copied')).toBeNull()
  expect(document.querySelector('.gp-props__footer-chips')).toBeNull()
})

it('chips a file the panel snapshot never mentions as tracked', () => {
  draw({ path: 'a.ts' }, { snapshot: snapshot() })
  const chips = [...document.querySelectorAll('.gp-props__badge')]
  expect(chips.map(chip => chip.textContent)).toEqual(['Tracked'])
})

it('chips an ignored file with the ignored note alone', () => {
  draw({ path: 'a.ts', ignored: true }, { snapshot: snapshot() })
  expect([...document.querySelectorAll('.gp-props__badge')].map(chip => chip.textContent))
    .toEqual(['Ignored by Git'])
})

it('chips an untracked file once, through the tracked-state chip', () => {
  draw({ path: 'a.ts' }, { snapshot: snapshot([change('a.ts', 'untracked')]) })
  expect([...document.querySelectorAll('.gp-props__badge')].map(chip => chip.textContent))
    .toEqual(['Untracked'])
})

it('chips the staged side once and lists each working-tree status after it', () => {
  draw({ path: 'a.ts' }, {
    snapshot: snapshot([
      change('a.ts', 'modified', { staged: true }),
      change('a.ts', 'modified'),
      change('b.ts', 'deleted'),
    ]),
  })
  expect([...document.querySelectorAll('.gp-props__badge')].map(chip => chip.textContent))
    .toEqual(['Tracked', 'Staged', 'Modified'])
})

it('chips a staged untracked file as untracked plus staged', () => {
  draw({ path: 'a.ts' }, {
    snapshot: snapshot([change('a.ts', 'untracked', { staged: true })]),
  })
  expect([...document.querySelectorAll('.gp-props__badge')].map(chip => chip.textContent))
    .toEqual(['Untracked', 'Staged'])
})

it.each([
  ['deleted', 'Deleted'],
  ['renamed', 'Renamed'],
  ['conflicted', 'Conflicted'],
  ['typechange', 'Type changed'],
  ['added', 'Added'],
] as const)('names the working-tree chip for a %s change', (status, label) => {
  draw({ path: 'a.ts' }, { snapshot: snapshot([change('a.ts', status)]) })
  expect([...document.querySelectorAll('.gp-props__badge')].map(chip => chip.textContent)).toEqual(['Tracked', label])
})

it('ignores changes for other paths and for directories', () => {
  draw({ path: 'a.ts' }, {
    snapshot: snapshot([
      change('b.ts', 'modified'),
      change('a.ts', 'modified', { isDirectory: true }),
    ]),
  })
  expect([...document.querySelectorAll('.gp-props__badge')].map(chip => chip.textContent)).toEqual(['Tracked'])
})

it('closes on the dialog close control', () => {
  const onClose = vi.fn()
  draw({ path: 'a.ts' }, { onClose })
  fireEvent.click(screen.getByTitle('Close'))
  expect(onClose).toHaveBeenCalledTimes(1)
})

it('closes on a backdrop press', () => {
  const onClose = vi.fn()
  draw({ path: 'a.ts' }, { onClose })
  fireEvent.click(document.querySelector('.gp-modal-backdrop') as HTMLElement)
  expect(onClose).toHaveBeenCalledTimes(1)
})
