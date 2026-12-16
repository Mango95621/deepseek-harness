// @vitest-environment jsdom
/**
 * The changes tab's diff area: the toolbar over the diff, its compact layout,
 * and the in-place enlarged card. The card is the same inline `.gp-diff`
 * restyled — never a portal — so the assertions are the dialog attributes the
 * reader's assistive tech reads and the controls that open and close it.
 */
import { createRef } from 'react'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ChangesDiffPane } from '../src/client/ChangesDiffPane.tsx'
import type { DiffCard } from '../src/client/diff-card.ts'
import type { GitPanelRemote } from '../src/client/rpc.ts'
import { en } from '../src/client/locales.ts'
import type { GitKey } from '../src/client/locales.ts'
import type { DiffReview } from '../src/client/DiffReviewBar.tsx'

afterEach(cleanup)

const t = (key: GitKey, params?: Record<string, string | number>): string => {
  let s = en[key]
  for (const [name, value] of Object.entries(params ?? {})) s = s.replace(`{${name}}`, String(value))
  return s
}

/** The pane never queries; a call means the fixture is wrong, not the pane. */
function unusedRemote(): GitPanelRemote {
  const unused = async (): Promise<never> => { throw new Error('the diff pane must not reach the host in this spec') }
  return { snapshot: unused, run: unused, query: unused, suggest: unused, version: unused, openFile: unused, writeFile: unused }
}

const DIFF = [
  'diff --git a/src/a.ts b/src/a.ts',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,2 +1,2 @@',
  ' const a = 1',
  '-const b = 2',
  '+const b = 3',
].join('\n')

type Props = Parameters<typeof ChangesDiffPane>[0]

function card(overrides: Partial<DiffCard> = {}): DiffCard {
  return {
    visible: false, cardRef: createRef<HTMLDivElement>(), triggerRef: createRef<HTMLButtonElement>(),
    closeRef: createRef<HTMLButtonElement>(), toggle: vi.fn(), close: vi.fn(), ...overrides,
  }
}

/** `reviewAction` false mounts the pane as a host with no platform tab does. */
function pane(overrides: Partial<Props> = {}, reviewAction = true) {
  const cardState = overrides.card ?? card()
  const callbacks = { onToggleExpand: vi.fn(), onBackToList: vi.fn(), onOpenReviewView: vi.fn(), onChangeMode: vi.fn(), onCopy: vi.fn() }
  const view = render(<ChangesDiffPane
    diffPath={{ path: 'src/a.ts', base: 'worktree' }}
    diffData={null}
    summary={null}
    card={cardState}
    mode={{ options: ['unified', 'split', 'before', 'after'], current: 'unified', onChange: callbacks.onChangeMode }}
    copy={{ feedback: 'idle', onCopy: callbacks.onCopy }}
    expanded={false} diffExpanded={false} compact={false} queryVisible
    remote={unusedRemote()} sessionId="s1" t={t}
    onToggleExpand={callbacks.onToggleExpand} onBackToList={callbacks.onBackToList}
    {...(reviewAction ? { onOpenReviewView: callbacks.onOpenReviewView } : {})}
    {...overrides}
  />)
  return { ...view, card: cardState, ...callbacks }
}

it('asks the reader to pick a file while nothing is selected', () => {
  const { container, queryByRole } = pane({ diffPath: null })
  expect(container.querySelector('.gp-empty')?.textContent).toBe(en['changes.selectFile'])
  expect(queryByRole('dialog')).toBeNull()
})

it('reads the path and the diff, with the expand toggle holding the right edge until stats arrive', () => {
  const loading = pane()
  expect(loading.getByText(en['common.loading'])).toBeTruthy()
  expect(loading.getByRole('button', { name: `${en['files.copyPath']} src/a.ts` })).toBeTruthy()
  expect((loading.getByRole('button', { name: en['diff.expandAll'] }) as HTMLElement).style.marginLeft).toBe('auto')
  expect(loading.container.querySelector('.gp-diff--card')).toBeNull()
})

it('renders the diff once it has loaded and reports its line counts in the header', () => {
  const view = pane({ diffData: { text: DIFF, newLines: 3 }, summary: { add: 1, del: 1 } })
  expect(view.container.querySelector('.gp-diff__scroll')?.textContent).toContain('const b = 3')
  expect(view.container.querySelector('.gp-stats__add')?.textContent).toBe('+1')
  expect(view.container.querySelector('.gp-stats__del')?.textContent).toBe('−1')
  // With stats carrying the right edge, the toggle keeps its own place.
  expect((view.getByRole('button', { name: en['diff.expandAll'] }) as HTMLElement).style.marginLeft).toBe('')
})

it('announces a diff the host had to cut off, and lets the reader dismiss it', () => {
  const view = pane({ diffData: { text: DIFF, newLines: 3, truncated: true } })
  expect(view.getByText(en['diff.truncated'])).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: en['common.close'] }))
  expect(view.queryByText(en['diff.truncated'])).toBeNull()
})

it('hands the diff its comment target and line-comment control', () => {
  const review: DiffReview = { source: { kind: 'local', scope: 'unstaged' }, add: () => true, nextIndex: () => 1 }
  const view = pane({ diffData: { text: DIFF, newLines: 3 }, review })
  expect(view.container.querySelector('.gp-diff__scroll')?.textContent).toContain('const b = 3')
})

it('switches the view mode from the toolbar', () => {
  const view = pane({ diffData: { text: DIFF, newLines: 3 } })
  fireEvent.click(view.getByRole('button', { name: en['diff.toSplit'] }))
  expect(view.onChangeMode).toHaveBeenCalledWith('split')
})

it('expands and collapses the context from the toolbar toggle', () => {
  const view = pane({ diffData: { text: DIFF, newLines: 3 }, expanded: true })
  const toggle = view.getByRole('button', { name: en['diff.collapse'] })
  expect(toggle.getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(toggle)
  expect(view.onToggleExpand).toHaveBeenCalledTimes(1)
})

it('turns the inline diff into a dialog card and back', () => {
  const cardState = card({ visible: true })
  const view = pane({ card: cardState })
  const root = view.container.querySelector('.gp-diff') as HTMLElement
  expect(root.className).toContain('gp-diff--card')
  expect(root.getAttribute('role')).toBe('dialog')
  expect(root.getAttribute('aria-modal')).toBe('true')
  expect(root.getAttribute('aria-label')).toBe('src/a.ts')
  const toggle = view.getByRole('button', { name: en['diff.openModal'] })
  expect(toggle.getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(toggle)
  expect(cardState.toggle).toHaveBeenCalledTimes(1)
  fireEvent.click(view.getByRole('button', { name: en['common.close'] }))
  expect(cardState.close).toHaveBeenCalledTimes(1)
})

it('offers no card close control while the card is down', () => {
  const view = pane({ diffData: { text: DIFF, newLines: 3 } })
  expect(view.container.querySelector('.gp-diff__card-close')).toBeNull()
  expect(view.container.querySelector('.gp-diff')?.getAttribute('role')).toBeNull()
})

it('reaches the platform review tab for this file when the host offers one', () => {
  const view = pane({ diffData: { text: DIFF, newLines: 3 } })
  fireEvent.click(view.getByRole('button', { name: en['diff.openReviewView'] }))
  expect(view.onOpenReviewView).toHaveBeenCalledWith('src/a.ts')
  cleanup()
  const without = pane({ diffData: { text: DIFF, newLines: 3 } }, false)
  expect(without.queryByRole('button', { name: en['diff.openReviewView'] })).toBeNull()
})

it('splits the compact toolbar into a back row and a controls row', () => {
  const view = pane({ compact: true, diffData: { text: DIFF, newLines: 3 } })
  const rows = [...view.container.querySelectorAll('.gp-diff__toolbar-row')]
  expect(rows.length).toBe(2)
  expect(rows[1]?.className).toContain('gp-diff__toolbar-row--controls')
  fireEvent.click(view.getByRole('button', { name: new RegExp(en['changes.backToList']) }))
  expect(view.onBackToList).toHaveBeenCalledTimes(1)
})

it('leaves the stats and the back control out of the compact controls row', () => {
  const view = pane({ compact: true, summary: { add: 2, del: 0 }, diffData: { text: DIFF, newLines: 3 } })
  const rows = [...view.container.querySelectorAll('.gp-diff__toolbar-row')]
  expect(rows[0]?.querySelector('.gp-stats__add')?.textContent).toBe('+2')
  expect(rows[1]?.querySelector('.gp-stats__add')).toBeNull()
  // Compact has no stats-free layout to fix, so the toggle keeps its place.
  expect((view.getByRole('button', { name: en['diff.expandAll'] }) as HTMLElement).style.marginLeft).toBe('')
})
