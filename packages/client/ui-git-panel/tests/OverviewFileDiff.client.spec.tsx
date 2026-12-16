// @vitest-environment jsdom
/**
 * The commit file-diff overlay: a portaled card around the changes pane's
 * DiffView, with the shared toolbar controls plus the read-only file view and
 * its copy action. The dialog is diff-only unless a version control is handed
 * down, so both faces are pinned here: the toolbar's effect on the diff, and
 * the copy control's wording for every terminal version state.
 */
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { renderFileDiffModal, type FileDiffModalCbs } from '../src/client/overview-filediff.tsx'
import type { GitPanelRemote } from '../src/client/rpc.ts'
import type { FileVersionState } from '../src/client/file-version.ts'
import { en } from '../src/client/locales.ts'
import type { GitKey } from '../src/client/locales.ts'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const t = (key: GitKey, params?: Record<string, string | number>): string => {
  let s = en[key]
  for (const [name, value] of Object.entries(params ?? {})) s = s.replace(`{${name}}`, String(value))
  return s
}

const DIFF = [
  'diff --git a/src/app.ts b/src/app.ts',
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -1,3 +1,3 @@',
  ' const a = 1',
  '-const b = 2',
  '+const b = 3',
  ' export {}',
  '',
].join('\n')

const COMMIT_TARGET = { path: 'src/app.ts', hash: 'a'.repeat(40), shortHash: 'aaaaaaa' }
const REV_TARGET = { path: 'src/app.ts', rev: 'HEAD~2', label: 'HEAD~2' }

/** Every endpoint stubbed: the dialog only ever reaches `query`. */
function remoteStub(): GitPanelRemote {
  return {
    snapshot: vi.fn(), run: vi.fn(), query: vi.fn(), suggest: vi.fn(),
    version: vi.fn(), openFile: vi.fn(), writeFile: vi.fn(),
  }
}

function cbs(overrides: Partial<FileDiffModalCbs> = {}): FileDiffModalCbs {
  return {
    visible: true, data: { text: DIFF, newLines: 3 }, error: false,
    mode: 'unified', onMode: vi.fn(), expanded: false, dataExpanded: false, onExpand: vi.fn(),
    onClose: vi.fn(), pathFeedback: 'idle', onCopyPath: vi.fn(), remote: remoteStub(), sessionId: 's',
    compact: false, t,
    ...overrides,
  }
}

function version(state: FileVersionState, overrides: Record<string, unknown> = {}) {
  return {
    state, view: 'diff' as const, onView: vi.fn(), copy: vi.fn(), busy: false,
    feedback: 'idle' as const, failure: null, ...overrides,
  }
}

const q = (selector: string): HTMLElement | null => document.body.querySelector(selector)
const qa = (selector: string): HTMLElement[] => [...document.body.querySelectorAll(selector)] as HTMLElement[]
const mode = (name: string): HTMLButtonElement => q(`[data-diff-mode="${name}"]`) as HTMLButtonElement

it('draws nothing without a target or a document to portal into', () => {
  expect(renderFileDiffModal(null, cbs())).toBeNull()
  vi.stubGlobal('document', undefined)
  expect(renderFileDiffModal(COMMIT_TARGET, cbs())).toBeNull()
})

it('headers a commit diff with the file path, the short hash and its line counts', () => {
  render(renderFileDiffModal(COMMIT_TARGET, cbs())!)
  expect(q('.gp-modal__hash')?.textContent).toBe('aaaaaaa')
  expect(q('.gp-modal__path')?.getAttribute('aria-label')).toBe(`${en['files.copyPath']} src/app.ts`)
  expect(q('.gp-modal__dir')?.textContent).toBe('src/')
  expect(q('.gp-modal__name')?.textContent).toBe('app.ts')
  expect(q('.gp-modal__sum')?.textContent).toBe('+1−1')
})

it('headers a revision comparison with its label and leaves the path copy to the caller', () => {
  const onCopyPath = vi.fn()
  render(renderFileDiffModal(REV_TARGET, cbs({ onCopyPath }))!)
  expect(q('.gp-modal__hash')?.textContent).toBe('HEAD~2')
  fireEvent.click(q('.gp-modal__path')!)
  expect(onCopyPath).toHaveBeenCalledTimes(1)
})

it('shows the copy confirmation on the path control and drops the summary for an empty diff', () => {
  render(renderFileDiffModal(COMMIT_TARGET, cbs({ pathFeedback: 'copied', data: { text: '', newLines: 0 } }))!)
  expect(q('.gp-modal__path--copied')).not.toBeNull()
  expect(q('.gp-modal__sum')).toBeNull()
})

it('dismisses from the backdrop but not from a press inside the dialog', () => {
  const onClose = vi.fn()
  render(renderFileDiffModal(COMMIT_TARGET, cbs({ onClose }))!)
  fireEvent.click(q('.gp-modal')!)
  expect(onClose).not.toHaveBeenCalled()
  fireEvent.click(q('.gp-modal-backdrop')!)
  expect(onClose).toHaveBeenCalledTimes(1)
  fireEvent.click(q('.gp-modal__close')!)
  expect(onClose).toHaveBeenCalledTimes(2)
})

it('offers every diff mode and reports the one the reader picks', () => {
  const onMode = vi.fn()
  render(renderFileDiffModal(COMMIT_TARGET, cbs({ onMode }))!)
  expect(qa('[data-diff-mode]').map(b => b.getAttribute('data-diff-mode'))).toEqual(['split', 'before', 'after'])
  expect(mode('split').getAttribute('aria-pressed')).toBe('false')
  fireEvent.click(mode('split'))
  expect(onMode).toHaveBeenCalledWith('split')
  cleanup()
  render(renderFileDiffModal(COMMIT_TARGET, cbs({ mode: 'split', onMode }))!)
  expect(mode('split').getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(mode('split'))
  expect(onMode).toHaveBeenLastCalledWith('unified')
  fireEvent.click(mode('before'))
  expect(onMode).toHaveBeenLastCalledWith('before')
})

it('expands the context, and collapses it again when the state says so', () => {
  const onExpand = vi.fn()
  render(renderFileDiffModal(COMMIT_TARGET, cbs({ onExpand }))!)
  const expand = q('.gp-diff__expand') as HTMLButtonElement
  expect(expand.getAttribute('aria-label')).toBe(en['diff.expandAll'])
  expect(expand.getAttribute('aria-pressed')).toBe('false')
  fireEvent.click(expand)
  expect(onExpand).toHaveBeenCalledWith(true)
  cleanup()
  render(renderFileDiffModal(COMMIT_TARGET, cbs({ expanded: true, mode: 'before', onExpand }))!)
  const collapsed = q('.gp-diff__expand') as HTMLButtonElement
  expect(collapsed.getAttribute('aria-label')).toBe(en['diff.collapse'])
  expect(collapsed.disabled, 'a single-side view has no context to expand').toBe(true)
})

it('keeps the controls out of the header when the dialog is diff-only', () => {
  render(renderFileDiffModal(COMMIT_TARGET, cbs())!)
  expect(q('.gp-modal__copy')).toBeNull()
  expect(q('.gp-modal__view')).toBeNull()
})

it('splits the toolbar across two rows on a compact panel and folds split into unified', () => {
  const onMode = vi.fn()
  render(renderFileDiffModal(COMMIT_TARGET, cbs({ compact: true, mode: 'split', onMode }))!)
  expect(qa('.gp-modal__bar-row')).toHaveLength(2)
  expect(qa('[data-diff-mode]').map(b => b.getAttribute('data-diff-mode'))).toEqual(['before', 'after'])
  // The preference is untouched; the view renders unified and says so nowhere.
  expect(mode('split')).toBeNull()
})

it('shows a loader while the diff is read and the failure when it could not be', () => {
  const { rerender } = render(renderFileDiffModal(COMMIT_TARGET, cbs({ data: null }))!)
  expect(q('.gp-empty')?.textContent).toBe(en['common.loading'])
  rerender(renderFileDiffModal(COMMIT_TARGET, cbs({ data: null, error: true }))!)
  expect(q('.gp-empty')?.textContent).toBe(en['overview.diffFailed'])
})

it('offers the post-change copy only for a text diff', () => {
  const versionCopy = vi.fn()
  render(renderFileDiffModal(COMMIT_TARGET, cbs({ version: version({ kind: 'ready', content: 'a\n', size: 2 }, { copy: versionCopy }) }))!)
  const copy = q('.gp-modal__copy') as HTMLButtonElement
  expect(copy.getAttribute('aria-label')).toBe(en['diff.copyAfter'])
  expect(copy.getAttribute('aria-busy')).toBe('false')
  fireEvent.click(copy)
  expect(versionCopy).toHaveBeenCalledTimes(1)
  cleanup()
  const binary = 'Binary files a/x.png and b/x.png differ\n'
  render(renderFileDiffModal(COMMIT_TARGET, cbs({ data: { text: binary, newLines: 0 }, version: version({ kind: 'ready', content: '', size: 0 }) }))!)
  expect(q('.gp-modal__copy')).toBeNull()
})

it('reports the copy outcome and the write in flight on the copy control', () => {
  const copy = vi.fn()
  render(renderFileDiffModal(COMMIT_TARGET, cbs({
    version: version({ kind: 'ready', content: 'a\n', size: 2 }, { copy, busy: true, feedback: 'copied' }),
  }))!)
  const button = q('.gp-modal__copy') as HTMLButtonElement
  expect(button.disabled).toBe(true)
  expect(button.getAttribute('aria-busy')).toBe('true')
  expect(button.getAttribute('aria-label')).toBe(en['diff.copyAfterDone'])
  expect(button.className).toContain('gp-modal__copy--copied')
  expect(q('.gp-modal__copy .gp-copy-live')?.textContent).toBe(en['diff.copyAfterDone'])
})

it('names why a version cannot be copied and leaves the control disabled', () => {
  const states: Array<[FileVersionState, string]> = [
    [{ kind: 'tooLarge', size: 2048 }, en['diff.versionTooLarge'].replace('{size}', '2.0 KB')],
    [{ kind: 'binary' }, en['diff.versionBinary']],
    [{ kind: 'absent' }, en['diff.versionAbsent']],
  ]
  for (const [state, label] of states) {
    render(renderFileDiffModal(COMMIT_TARGET, cbs({ version: version(state) }))!)
    const button = q('.gp-modal__copy') as HTMLButtonElement
    expect(button.disabled, JSON.stringify(state)).toBe(true)
    expect(button.getAttribute('aria-label'), JSON.stringify(state)).toBe(label)
    expect(q('.gp-modal__copy .gp-copy-live')?.textContent).toBe(label)
    cleanup()
  }
})

it('falls back to the byte limit when a too-large read reports no size', () => {
  render(renderFileDiffModal(COMMIT_TARGET, cbs({ version: version({ kind: 'tooLarge' }) }))!)
  expect(q('.gp-modal__copy')?.getAttribute('aria-label'))
    .toBe(en['diff.versionTooLarge'].replace('{size}', '10.0 MB'))
})

it('reports a clipboard failure, or the reason the control declined', () => {
  render(renderFileDiffModal(COMMIT_TARGET, cbs({
    version: version({ kind: 'ready', content: 'a\n', size: 2 }, { feedback: 'error' }),
  }))!)
  const button = q('.gp-modal__copy') as HTMLButtonElement
  expect(button.className).toContain('gp-modal__copy--error')
  expect(button.disabled).toBe(false)
  expect(q('.gp-modal__copy .gp-copy-live')?.textContent).toBe(en['files.contentCopyFailed'])
  cleanup()
  render(renderFileDiffModal(COMMIT_TARGET, cbs({
    version: version({ kind: 'error' }, { failure: 'diff.versionAbsent' }),
  }))!)
  expect(q('.gp-modal__copy')?.getAttribute('aria-label')).toBe(en['diff.copyAfter'])
  expect(q('.gp-modal__copy .gp-copy-live')?.textContent).toBe(en['diff.versionAbsent'])
})

it('switches to the read-only file view and back, reporting the change', () => {
  const onView = vi.fn()
  const onMode = vi.fn()
  const onExpand = vi.fn()
  render(renderFileDiffModal(COMMIT_TARGET, cbs({
    onMode, onExpand, version: version({ kind: 'ready', content: 'const a = 1\n', size: 12 }, { view: 'file', onView }),
  }))!)
  expect(q('.gp-modal__view')?.getAttribute('aria-label')).toBe(en['diff.backToDiff'])
  expect(q('.gp-modal__file')).not.toBeNull()
  expect(q('.gp-diff')).toBeNull()
  fireEvent.click(q('.gp-modal__view')!)
  expect(onView).toHaveBeenCalledWith('diff')
  // The diff controls stay usable from the file view and return there.
  fireEvent.click(mode('before'))
  expect(onView).toHaveBeenLastCalledWith('diff')
  expect(onMode).toHaveBeenCalledWith('before')
  fireEvent.click(q('.gp-diff__expand')!)
  expect(onExpand).toHaveBeenCalledWith(true)
})

it('hands the diff its line-comment target when the panel has a composer', () => {
  const add = vi.fn(() => true)
  render(renderFileDiffModal(COMMIT_TARGET, cbs({
    review: { source: { kind: 'commit', hash: COMMIT_TARGET.hash }, repository: '/repo', add, nextIndex: () => 1 },
  }))!)
  const gutters = qa('.gp-diff-no--pick')
  expect(gutters.length).toBeGreaterThan(0)
  fireEvent.click(gutters[0]!)
  expect(q('.gp-diff-no--sel')).not.toBeNull()
  expect(q('.gp-review')).not.toBeNull()
})

it('labels the view control with the view it switches to', () => {
  render(renderFileDiffModal(COMMIT_TARGET, cbs({ version: version({ kind: 'ready', content: 'x', size: 1 }) }))!)
  const view = q('.gp-modal__view') as HTMLButtonElement
  expect(view.getAttribute('aria-label')).toBe(en['diff.fileView'])
  fireEvent.click(view)
  expect(q('.gp-modal__file')).toBeNull()
})

it('shows the file view loader and every terminal state in it', () => {
  const cases: Array<[FileVersionState, string]> = [
    [{ kind: 'idle' }, en['common.loading']],
    [{ kind: 'loading' }, en['common.loading']],
    [{ kind: 'binary' }, en['diff.versionBinary']],
    [{ kind: 'error' }, en['files.loadFailed']],
  ]
  for (const [state, text] of cases) {
    render(renderFileDiffModal(COMMIT_TARGET, cbs({ version: version(state, { view: 'file' }) }))!)
    expect(q('.gp-empty')?.textContent, JSON.stringify(state)).toBe(text)
    cleanup()
  }
})

it('drops the summary and the copy control together for a truncated empty answer', () => {
  render(renderFileDiffModal(COMMIT_TARGET, cbs({
    data: { text: '', newLines: 0, truncated: true },
    version: version({ kind: 'ready', content: 'x', size: 1 }),
  }))!)
  expect(q('.gp-modal__sum')).toBeNull()
  expect(q('.gp-modal__copy')).toBeNull()
})
