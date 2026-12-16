// @vitest-environment jsdom
/**
 * The shared modal primitives: the single wire-code → copy map, the small-dialog
 * shell (backdrop, bar, body, footer, busy overlay, Escape/backdrop dismissal,
 * focus entry and restoration) and the confirm dialog built on it. Asserted on
 * the rendered dialog and on the callbacks a dismissal or confirmation fires.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import {
  opErrorText, renderAiHint, renderConfirmModal, renderModalFooter, renderModalShell,
  type ConfirmCbs, type OpT,
} from '../src/client/ops-modals.tsx'
import { en } from '../src/client/locales.ts'
import type { GitKey } from '../src/client/locales.ts'

afterEach(cleanup)

const t: OpT = (key: GitKey, params?: Record<string, string | number>) => {
  const template = en[key]
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (whole, name: string) =>
    params[name] === undefined ? whole : String(params[name]))
}

/**
 * Records the key and parameters a code maps to, so the assertion pins the
 * mapping itself rather than one dictionary's wording.
 */
function recorder(): { t: OpT; calls: { key: GitKey; params: Record<string, string | number> | undefined }[] } {
  const calls: { key: GitKey; params: Record<string, string | number> | undefined }[] = []
  return {
    calls,
    t: (key, params) => {
      calls.push({ key, params })
      if (params === undefined) return key
      return `${key}(${Object.entries(params).map(([name, value]) => `${name}=${String(value)}`).join(',')})`
    },
  }
}

/** Codes whose copy carries no dynamic part. */
const PLAIN_CODES: readonly (readonly [string, GitKey])[] = [
  ['empty-message', 'error.emptyMessage'],
  ['nothing-to-commit', 'error.nothingToCommit'],
  ['not-a-git-repo', 'error.notARepo'],
  ['invalid-repo', 'error.invalidRepo'],
  ['cwd-unavailable', 'error.noCwd'],
  ['local-changes-block', 'error.localChangesBlock'],
  ['not-ff', 'error.notFastForward'],
  ['push-rejected', 'error.pushRejected'],
  ['push-non-fast-forward', 'error.pushNonFastForward'],
  ['upstream-changed', 'error.upstreamChanged'],
  ['upstream-ahead', 'error.upstreamAhead'],
  ['auth-failed', 'error.authFailed'],
  ['conflict', 'error.conflict'],
  ['revert-conflict', 'error.revertConflict'],
  ['revert-stuck', 'error.revertStuck'],
  ['revert-merge', 'error.revertMerge'],
  ['index-busy', 'error.indexBusy'],
  ['not-found', 'error.notFound'],
  ['branch-in-use', 'error.branchInUse'],
  ['branch-checked-out', 'error.branchCheckedOut'],
  ['branch-unmerged', 'branchDelete.unmergedWarn'],
  ['branch-exists', 'error.branchExists'],
  ['tag-exists', 'error.tagExists'],
  ['tag-exists-remote', 'error.tagExistsRemote'],
  ['merge-conflict', 'error.mergeConflict'],
  ['merge-stuck', 'error.mergeStuck'],
  ['pick-conflict', 'error.pickConflict'],
  ['pick-stuck', 'error.pickStuck'],
  ['pick-empty', 'error.pickEmpty'],
  ['pick-merge', 'error.pickMerge'],
  ['nested-repo', 'error.nestedRepo'],
  ['nested-repo-partial', 'error.nestedRepoPartial'],
  ['status-lossy', 'error.statusLossy'],
  ['no-branch', 'error.noBranch'],
  ['has-upstream', 'error.hasUpstream'],
  ['upstream-missing', 'error.upstreamMissing'],
  ['flow-upstream-missing', 'error.flowUpstreamMissing'],
  ['no-upstream', 'error.noUpstream'],
  ['operation-in-progress', 'error.operationInProgress'],
  ['invalid-path', 'error.invalidPath'],
  ['not-editable', 'error.notEditable'],
  ['timeout', 'error.timeout'],
  ['cancelled', 'error.cancelled'],
]

it('maps every wire code with copy of its own', () => {
  for (const [code, key] of PLAIN_CODES) {
    const { t: record } = recorder()
    expect(opErrorText(code, undefined, record), code).toBe(key)
  }
})

it('reads a rejected name and a rejected index as one malformed-input refusal', () => {
  // `git branch` and file-browser indices share the copy: both are the panel's
  // own bad argument, not a repository condition.
  for (const code of ['invalid-name', 'invalid-index']) {
    const { t: record } = recorder()
    expect(opErrorText(code, 'whatever git said', record)).toBe('error.invalidName')
  }
})

it('carries the host detail into the partial-result and policy refusals', () => {
  const cases: readonly (readonly [string, GitKey, string])[] = [
    ['push-partial', 'error.pushPartial', 'detail'],
    ['push-tag-rejected', 'error.pushTagRejected', 'detail'],
    ['write-denied', 'error.writeDenied', 'reason'],
    ['write-failed', 'error.writeFailed', 'reason'],
    ['flow-partial', 'error.flowPartial', 'reason'],
    ['stash-switch-failed', 'error.stashSwitchFailed', 'reason'],
    ['flow-checkout-conflict', 'error.flowCheckoutConflict', 'reason'],
    ['flow-worktree-unreachable', 'error.flowWorktreeUnreachable', 'reason'],
  ]
  for (const [code, key, param] of cases) {
    const withDetail = recorder()
    expect(opErrorText(code, 'git said no', withDetail.t), code).toBe(`${key}(${param}=git said no)`)
    expect(withDetail.calls).toEqual([{ key, params: { [param]: 'git said no' } }])
    // A host that reported no message still renders the copy, with an empty slot.
    const bare = recorder()
    expect(opErrorText(code, undefined, bare.t), code).toBe(`${key}(${param}=)`)
  }
})

it('shows the repository\'s own message for an unclassified failure, and generic copy without one', () => {
  const { t: record } = recorder()
  expect(opErrorText('git-error', 'remote: permission denied', record)).toBe('remote: permission denied')
  const bare = recorder()
  expect(opErrorText('git-error', undefined, bare.t)).toBe('error.generic')
})

it('renders the shared AI hint as its own body line', () => {
  const { container } = render(<div>{renderAiHint(t)}</div>)
  expect(container.querySelector('.gp-modal__hint')?.textContent).toBe(en['ops.aiHint'])
})

it('sizes the footer button by whether the operation is destructive', () => {
  const danger = renderModalFooter({ onClose: vi.fn(), onConfirm: vi.fn(), confirmLabel: 'Delete', confirmDisabled: false, danger: true, t })
  expect((danger.props as { children: { props: { className: string } }[] }).children[1]!.props.className).toBe('gp-btn gp-btn--danger')
  cleanup()
  render(renderModalFooter({ onClose: vi.fn(), onConfirm: vi.fn(), confirmLabel: 'Save', confirmDisabled: true, danger: false, t }))
  expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', true)
  expect(screen.getByRole('button', { name: 'Cancel' })).toHaveProperty('disabled', false)
})

function confirm(overrides: Partial<ConfirmCbs> = {}): { onConfirm: ReturnType<typeof vi.fn>; onClose: ReturnType<typeof vi.fn> } {
  const onConfirm = vi.fn()
  const onClose = vi.fn()
  render(<>{renderConfirmModal({ title: 'Delete tag v1', body: 'This removes the tag.', confirmLabel: 'Delete', danger: true, error: null, onConfirm, onClose, t, ...overrides })}</>)
  return { onConfirm, onClose }
}

function frame(): HTMLElement {
  return screen.getByRole('dialog', { name: 'Delete tag v1' })
}

function backdrop(): HTMLElement {
  return document.querySelector('.gp-modal-backdrop') as HTMLElement
}

it('renders the title, body, hint and footer of a confirmation', () => {
  confirm()
  expect(screen.getByText('This removes the tag.')).toBeTruthy()
  expect(screen.getByText(en['ops.aiHint'])).toBeTruthy()
  expect(frame().querySelector('.gp-modal__path')?.textContent).toBe('Delete tag v1')
  expect(document.querySelector('.gp-feedback')).toBeNull()
})

it('renders an extra highlighted line and the operation error when given', () => {
  confirm({ extra: <div className="gp-modal__extra">2 staged rows are unaffected</div>, error: 'the tag is gone' })
  expect(screen.getByText('2 staged rows are unaffected')).toBeTruthy()
  expect(document.querySelector('.gp-feedback')?.textContent).toBe('the tag is gone')
})

it('confirms, cancels and closes through the shell controls', () => {
  const { onConfirm, onClose } = confirm()
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
  expect(onConfirm).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: en['common.cancel'] }))
  expect(onClose).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: en['common.close'] }))
  expect(onClose).toHaveBeenCalledTimes(2)
})

it('closes on Escape and on a press outside the frame, but not on one inside it', () => {
  const { onClose } = confirm()
  fireEvent.click(frame())
  expect(onClose).not.toHaveBeenCalled()
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(onClose).toHaveBeenCalledTimes(1)
  fireEvent.click(backdrop())
  expect(onClose).toHaveBeenCalledTimes(2)
})

it('leaves a keystroke another handler already claimed alone', () => {
  const { onClose } = confirm()
  const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  event.preventDefault()
  document.dispatchEvent(event)
  expect(onClose).not.toHaveBeenCalled()
})

it('holds the dialog open while an operation runs, under a labeled overlay', () => {
  const { onConfirm, onClose } = confirm({ confirmBusy: true, busyLabel: 'Deleting…', error: null })
  expect(document.querySelector('.gp-modal__overlay-label')?.textContent).toBe('Deleting…')
  expect(screen.getByRole('button', { name: 'Delete' })).toHaveProperty('disabled', true)
  expect(screen.getByRole('button', { name: en['common.close'] })).toHaveProperty('disabled', true)
  fireEvent.keyDown(document, { key: 'Escape' })
  fireEvent.click(backdrop())
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
  expect(onClose).not.toHaveBeenCalled()
  expect(onConfirm).not.toHaveBeenCalled()
})

it('disables the confirm button while busy even without a label to show', () => {
  confirm({ confirmBusy: true })
  expect(document.querySelector('.gp-modal__overlay')).toBeNull()
  expect(screen.getByRole('button', { name: 'Delete' })).toHaveProperty('disabled', true)
})

it('gates the confirm button on a caller condition without making the dialog modal', () => {
  const { onClose } = confirm({ confirmDisabled: true })
  expect(screen.getByRole('button', { name: 'Delete' })).toHaveProperty('disabled', true)
  // An acknowledgement checkbox has not been ticked: the dialog stays dismissible.
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(onClose).toHaveBeenCalledTimes(1)
})

it('renders nothing where there is no document to portal into', () => {
  // Server rendering: the shell is a browser surface and declines to exist.
  vi.stubGlobal('document', undefined)
  try {
    expect(renderModalShell({
      onClose: vi.fn(), title: 'Delete tag v1', body: [], footer: null, portalKey: 'confirm-modal', t,
    })).toBeNull()
  } finally {
    vi.unstubAllGlobals()
  }
})

function shell(overrides: Partial<Parameters<typeof renderModalShell>[0]> = {}): void {
  render(<>{renderModalShell({
    onClose: vi.fn(), title: 'Delete tag v1', body: [<div key="b">body</div>], footer: null, portalKey: 'confirm-modal', t, ...overrides,
  })}</>)
}

it('draws the optional bar icon, short hash and frame variant', () => {
  shell({ icon: <span data-testid="glyph" />, hash: 'abc1234', variant: 'gp-modal--reset' })
  expect(screen.getByTestId('glyph')).toBeTruthy()
  expect(document.querySelector('.gp-modal__hash')?.textContent).toBe('abc1234')
  expect(document.querySelector('.gp-modal')?.className).toContain('gp-modal--reset')
})

it('drops body entries that render nothing and a footer it was not given', () => {
  shell({ body: [null, <div key="kept">kept</div>] })
  expect(frame().querySelector('.gp-modal__form')?.textContent).toBe('kept')
  expect(document.querySelector('.gp-modal__footer')).toBeNull()
})

it('renders a caller overlay only when no busy label claims the slot', () => {
  shell({ overlay: <div className="caller-overlay">working</div> })
  expect(document.querySelector('.caller-overlay')).not.toBeNull()
  cleanup()
  shell({ overlay: <div className="caller-overlay">working</div>, busy: true, busyLabel: 'Resetting…' })
  expect(document.querySelector('.caller-overlay')).toBeNull()
  expect(document.querySelector('.gp-modal__overlay-label')?.textContent).toBe('Resetting…')
})

it('marks a panel-owned dialog as contained instead of dimming the whole page', () => {
  shell({ contained: true })
  expect(backdrop().className).toContain('gp-modal-backdrop--contained')
})

it('portals a dialog into the element it was given', () => {
  const host = document.createElement('div')
  host.className = 'gp-host'
  document.body.append(host)
  try {
    shell({ container: host })
    expect(host.querySelector('.gp-modal')).not.toBeNull()
  } finally {
    host.remove()
  }
})

it('starts a form dialog in its first field', () => {
  shell({ body: [<input key="f" defaultValue="" />, <input key="g" />] })
  expect(document.activeElement).toBe(frame().querySelector('input'))
})

it('starts a form dialog with no field on its safe button', () => {
  shell({ body: [<div key="b">body</div>], footer: renderModalFooter({ onClose: vi.fn(), onConfirm: vi.fn(), confirmLabel: 'Reset', confirmDisabled: false, danger: true, t }) })
  expect(document.activeElement).toBe(screen.getByRole('button', { name: en['common.cancel'] }))
})

it('leaves focus alone when the dialog has nothing to focus', () => {
  document.body.tabIndex = -1
  document.body.focus()
  shell({ body: [<div key="b">body</div>] })
  expect(document.activeElement).toBe(document.body)
  document.body.removeAttribute('tabindex')
})

it('starts a focus-trapping dialog on its close button and returns focus to the opener', () => {
  const opener = document.createElement('button')
  opener.textContent = 'Delete tag'
  document.body.append(opener)
  opener.focus()
  try {
    const { unmount } = render(<>{renderModalShell({
      onClose: vi.fn(), title: 'Delete tag', body: [<div key="b">body</div>], footer: null, portalKey: 'confirm-modal', trapFocus: true, t,
    })}</>)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: en['common.close'] }))
    unmount()
    expect(document.activeElement).toBe(opener)
  } finally {
    opener.remove()
  }
})

it('lets a caller override where focus returns, and declines it when asked to', () => {
  const restoreFocus = vi.fn()
  const { unmount } = render(<>{renderModalShell({
    onClose: vi.fn(), title: 'Reset', body: [<div key="b">body</div>], footer: null, portalKey: 'confirm-modal', restoreFocus, t,
  })}</>)
  unmount()
  expect(restoreFocus).toHaveBeenCalledTimes(1)
})

it('returns focus to the named control rather than the element that had it', () => {
  const kept = document.createElement('button')
  kept.textContent = 'kept'
  document.body.append(kept)
  const restoreFocusRef = { current: kept }
  try {
    const { unmount } = render(<>{renderModalShell({
      onClose: vi.fn(), title: 'Reset', body: [<div key="b">body</div>], footer: null, portalKey: 'confirm-modal', restoreFocusRef, t,
    })}</>)
    unmount()
    expect(document.activeElement).toBe(kept)
  } finally {
    kept.remove()
  }
})

it('passes a caller container, focus trap, restore hook and containment through to the shell', () => {
  const host = document.createElement('div')
  document.body.append(host)
  const restoreFocus = vi.fn()
  try {
    confirm({ container: host, trapFocus: true, restoreFocus, contained: true })
    expect(host.querySelector('.gp-modal')).not.toBeNull()
    expect(host.querySelector('.gp-modal-backdrop--contained')).not.toBeNull()
    // A focus-trapping confirmation starts on its safe button, not its danger one.
    expect(document.activeElement).toBe(screen.getByRole('button', { name: en['common.close'] }))
    cleanup()
    expect(restoreFocus).toHaveBeenCalledTimes(1)
  } finally {
    host.remove()
  }
})

it('yields Escape to a dialog stacked above, and keeps it for the top one', () => {
  const below = vi.fn()
  const above = vi.fn()
  render(<>{renderModalShell({ onClose: below, title: 'Below', body: [], footer: null, portalKey: 'below', t })}</>)
  render(<>{renderModalShell({ onClose: above, title: 'Above', body: [], footer: null, portalKey: 'above', t })}</>)
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(above).toHaveBeenCalledTimes(1)
  expect(below).not.toHaveBeenCalled()
})
