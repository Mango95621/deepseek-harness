// @vitest-environment jsdom
/**
 * useTagPush: pushing one tag to one configured destination.
 *
 * The row's menu entry, the chooser dialog and the focus restore all run through
 * this hook, so these cases pin its promises: a push starts only for the session,
 * checkout and selection the panel is actually showing, one configured
 * destination pushes straight away while several open the chooser (which lists
 * the live destinations and refuses one that is no longer offered), the request
 * carries the tag, the chosen destination and the expected root, a success
 * notifies with the tag and the destination while a refusal is reported through
 * the single wire-code map, a reply that arrives after the panel left the
 * checkout reports nothing, only one push runs at a time, and the chooser's
 * dismissal returns the focus to the row that opened it.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'

import { mount } from './hook-harness.ts'
import { menuTriggerFactory } from '../src/client/menu-bindings.ts'
import { MENU_KIND, type BranchTargetValue, type GitMenuValue } from '../src/client/menu-owners.ts'
import { selectRepo } from '../src/client/repo-select.ts'
import { useTagPush } from '../src/client/use-tag-push.ts'
import type { MenuTriggerHandlers } from '../src/client/menu-types.ts'
import type { OpT } from '../src/client/ops-modals.tsx'
import type { GitPanelRemote } from '../src/client/rpc.ts'
import type { GitActionRequest, GitActionResult, GitSnapshot } from '../src/types.ts'

const SID = 'tag-push-session'
const ROOT = '/repo'
const TAG = 'v1.0.0'

/** The panel's translate function; parameters stay visible in the assertion. */
const t: OpT = (key, params) => params === undefined ? key : `${key} ${JSON.stringify(params)}`

/** A complete snapshot, with the tag capabilities these cases exercise. */
function snapshot (overrides: Partial<GitSnapshot> = {}): GitSnapshot {
  return {
    root: ROOT,
    branch: 'main',
    head: 'aaaaaaa',
    unborn: false,
    dirty: false,
    staged: 0,
    modified: 0,
    untracked: 0,
    ahead: 0,
    behind: 0,
    hasUpstream: true,
    remote: null,
    pushRemotes: ['origin', 'upstream'],
    lastCommit: null,
    changes: [],
    stats: {
      fileCount: 0, staged: 0, modified: 0, untracked: 0, insertions: 0, deletions: 0,
      lastChangeAt: null, headCommittedAt: null, partial: false,
    },
    truncated: false,
    refreshIntervalMs: 30_000,
    showInputPill: true,
    defaultDiffView: 'unified',
    graphStyle: 'compact',
    fontDelta: 0,
    suggestEnabled: true,
    capabilities: { tagPush: true },
    checkedAt: 1,
    stateFingerprint: 'stable',
    ...overrides,
  }
}

/** The tag row the menu entry is raised from. */
function tagRow (overrides: Partial<BranchTargetValue> = {}): BranchTargetValue {
  return {
    sessionId: SID, owner: 'panel', repo: '', name: TAG,
    isCurrent: false, isRemote: false, isTag: true, checkoutRoot: ROOT,
    ...overrides,
  }
}

/** A remote face whose `run` the test settles by hand. */
function runRemote () {
  const calls: GitActionRequest[] = []
  const settles: { resolve: (result: GitActionResult) => void; reject: (error: unknown) => void }[] = []
  const run = (request: GitActionRequest): Promise<GitActionResult> => {
    calls.push(request)
    return new Promise<GitActionResult>((yes, no) => { settles.push({ resolve: yes, reject: no }) })
  }
  const unused = (): never => { throw new Error('unexpected remote call') }
  const remote: GitPanelRemote = {
    snapshot: unused, run, query: unused, suggest: unused, version: unused, openFile: unused, writeFile: unused,
  }
  return { remote, calls, settles }
}

/** Drive the hook with props the test can change between renders. */
function harness (options: { snapshot?: GitSnapshot | null; remote: GitPanelRemote; root?: string } = { remote: runRemote().remote }) {
  let current: GitSnapshot | null = options.snapshot === undefined ? snapshot() : options.snapshot
  let props = { remote: options.remote, root: options.root ?? ROOT }
  const driver = mount(() => useTagPush(props.remote, SID, props.root, () => current, t))
  return {
    driver,
    setSnapshot (next: GitSnapshot | null) { current = next },
    setRoot (root: string) { props = { ...props, root }; driver.rerender() },
  }
}

/**
 * The props a row spreads onto its trigger element, with the panel's capture
 * recording the element as the opener — what the real menu binding does.
 */
function triggerProps (value: GitMenuValue): MenuTriggerHandlers {
  const factory = menuTriggerFactory(() => ({
    getTriggerProps: target => ({
      onContextMenu: () => { if (typeof target === 'function') target() },
    }),
  }))
  return factory.bind(MENU_KIND.branch, () => value)
}

/** A rendered trigger that reports a box, as a laid-out row does. */
function renderedTrigger (value: GitMenuValue) {
  const handlers = triggerProps(value)
  const view = render(<button type="button" onContextMenu={handlers.onContextMenu} />)
  const element = view.getByRole('button')
  // jsdom performs no layout, so a row that has a box says so itself.
  Object.defineProperty(element, 'getClientRects', { value: () => ({ length: 1 }) })
  fireEvent.contextMenu(element)
  return { view, element }
}

beforeEach(() => { selectRepo(SID, '') })
afterEach(() => { cleanup() })

describe('useTagPush refusals', () => {
  it('pushes nothing for a row belonging to another session', () => {
    const r = runRemote()
    const h = harness({ remote: r.remote })
    h.driver.value.pushTag(tagRow({ sessionId: 'other' }), TAG, ['origin'], () => {})
    expect(r.calls).toHaveLength(0)
    h.driver.unmount()
  })

  it('pushes nothing for a row of another checkout', () => {
    const r = runRemote()
    const h = harness({ remote: r.remote })
    h.driver.value.pushTag(tagRow({ checkoutRoot: '/elsewhere' }), TAG, ['origin'], () => {})
    expect(r.calls).toHaveLength(0)
    h.driver.unmount()
  })

  it('pushes nothing while the panel is showing another repository', () => {
    const r = runRemote()
    selectRepo(SID, 'nested')
    const h = harness({ remote: r.remote })
    h.driver.value.pushTag(tagRow(), TAG, ['origin'], () => {})
    expect(r.calls, 'the row belongs to a checkout the panel has left').toHaveLength(0)
    h.driver.unmount()
  })

  it('pushes nothing once the snapshot no longer resolves that checkout', () => {
    const r = runRemote()
    const h = harness({ remote: r.remote })
    h.setSnapshot(snapshot({ root: '/somewhere-else' }))
    h.driver.value.pushTag(tagRow(), TAG, ['origin'], () => {})
    expect(r.calls).toHaveLength(0)
    h.driver.unmount()
  })

  it('pushes nothing while the panel has no snapshot at all', () => {
    const r = runRemote()
    const h = harness({ snapshot: null, remote: r.remote })
    h.driver.value.pushTag(tagRow(), TAG, ['origin'], () => {})
    expect(r.calls).toHaveLength(0)
    h.driver.unmount()
  })
})

describe('useTagPush destinations', () => {
  it('pushes straight to the only configured destination', async () => {
    const r = runRemote()
    const h = harness({ remote: r.remote })
    const notified: [string, boolean][] = []
    h.driver.value.pushTag(tagRow(), TAG, ['origin'], (text, success) => notified.push([text, success]))
    expect(r.calls).toHaveLength(1)
    expect(r.calls[0]).toEqual({ sessionId: SID, action: { kind: 'tag-push', name: TAG, remote: 'origin', expectedRoot: ROOT } })
    expect(h.driver.value.dialog, 'one destination needs no chooser').toBe(null)
    h.driver.rerender()
    expect(h.driver.value.busy, 'the panel is busy for as long as the write runs').toBe(true)
    r.settles[0]!.resolve({ ok: true, kind: 'tag-pushed' })
    await h.driver.settle()
    expect(h.driver.value.busy).toBe(false)
    expect(notified).toHaveLength(1)
    expect(notified[0]![1]).toBe(true)
    expect(notified[0]![0]).toContain('tag.pushDone')
    expect(notified[0]![0]).toContain(TAG)
    expect(notified[0]![0]).toContain('origin')
    h.driver.unmount()
  })

  it('opens the chooser when several destinations are configured', () => {
    const r = runRemote()
    const h = harness({ remote: r.remote })
    h.driver.value.pushTag(tagRow(), TAG, ['origin', 'upstream'], () => {})
    h.driver.rerender()
    expect(r.calls, 'nothing is pushed until a destination is chosen').toHaveLength(0)
    const dialog = h.driver.value.dialog
    expect(dialog?.name).toBe(TAG)
    expect(dialog?.remotes).toEqual(['origin', 'upstream'])
    expect(dialog?.available, 'the destinations come from the live snapshot').toEqual(['origin', 'upstream'])
    expect(dialog?.busy).toBe(false)
    expect(dialog?.error).toBe(null)
    h.driver.unmount()
  })

  it('offers no destination once the tag capability is gone', () => {
    const r = runRemote()
    const h = harness({ snapshot: snapshot({ capabilities: {} }), remote: r.remote })
    h.driver.value.pushTag(tagRow(), TAG, ['origin', 'upstream'], () => {})
    h.driver.rerender()
    expect(h.driver.value.dialog?.available).toEqual([])
    expect(h.driver.value.dialog?.onConfirm).toBeTypeOf('function')
    h.driver.unmount()
  })

  it('pushes nothing when the snapshot does not offer the tag capability', () => {
    const r = runRemote()
    const h = harness({ snapshot: snapshot({ capabilities: {} }), remote: r.remote })
    h.driver.value.pushTag(tagRow(), TAG, ['origin'], () => {})
    expect(r.calls).toHaveLength(0)
    h.driver.unmount()
  })

  it('ignores a destination the snapshot does not offer', async () => {
    const r = runRemote()
    const h = harness({ remote: r.remote })
    h.driver.value.pushTag(tagRow(), TAG, ['origin', 'upstream'], () => {})
    h.driver.rerender()
    const dialog = h.driver.value.dialog
    if (dialog === null) throw new Error('the chooser did not open')
    dialog.onConfirm('somewhere-else')
    await h.driver.settle()
    expect(r.calls, 'only an offered destination is pushed').toHaveLength(0)
    expect(h.driver.value.dialog?.error).toBe(null)
    h.driver.unmount()
  })
})

describe('useTagPush chooser outcomes', () => {
  it('closes the chooser and notifies on a successful push', async () => {
    const r = runRemote()
    const h = harness({ remote: r.remote })
    const notified: [string, boolean][] = []
    h.driver.value.pushTag(tagRow(), TAG, ['origin', 'upstream'], (text, success) => notified.push([text, success]))
    h.driver.rerender()
    h.driver.value.dialog?.onConfirm('upstream')
    expect(r.calls[0]?.action).toEqual({ kind: 'tag-push', name: TAG, remote: 'upstream', expectedRoot: ROOT })
    h.driver.rerender()
    expect(h.driver.value.busy, 'the chooser reports the push it started').toBe(true)
    r.settles[0]!.resolve({ ok: true, kind: 'tag-pushed' })
    await h.driver.settle()
    expect(h.driver.value.dialog, 'the chooser is done').toBe(null)
    expect(h.driver.value.busy).toBe(false)
    expect(notified[0]?.[1]).toBe(true)
    expect(notified[0]?.[0]).toContain('upstream')
    h.driver.unmount()
  })

  it('keeps the chooser open with the refusal when the push fails', async () => {
    const r = runRemote()
    const h = harness({ remote: r.remote })
    const notified: [string, boolean][] = []
    h.driver.value.pushTag(tagRow(), TAG, ['origin', 'upstream'], (text, success) => notified.push([text, success]))
    h.driver.rerender()
    h.driver.value.dialog?.onConfirm('origin')
    r.settles[0]!.resolve({ ok: false, error: { code: 'tag-exists-remote', message: 'remote has another object' } })
    await h.driver.settle()
    expect(h.driver.value.dialog, 'the dialog stays for a retry').not.toBe(null)
    expect(h.driver.value.dialog?.error, 'the wire code reaches the user through the one map').toBe('error.tagExistsRemote')
    expect(h.driver.value.dialog?.busy).toBe(false)
    expect(notified, 'a dialog failure is shown in the dialog, not as a toast').toHaveLength(0)
    h.driver.unmount()
  })

  it('reports a refusal from the direct path as a notification', async () => {
    const r = runRemote()
    const h = harness({ remote: r.remote })
    const notified: [string, boolean][] = []
    h.driver.value.pushTag(tagRow(), TAG, ['origin'], (text, success) => notified.push([text, success]))
    r.settles[0]!.resolve({ ok: false, error: { code: 'auth-failed' } })
    await h.driver.settle()
    expect(notified).toEqual([['error.authFailed', false]])
    h.driver.unmount()
  })

  it('reports a thrown failure with its message', async () => {
    const r = runRemote()
    const h = harness({ remote: r.remote })
    const notified: [string, boolean][] = []
    h.driver.value.pushTag(tagRow(), TAG, ['origin'], (text, success) => notified.push([text, success]))
    r.settles[0]!.reject(new Error('connection reset'))
    await h.driver.settle()
    expect(notified).toEqual([['connection reset', false]])
    h.driver.unmount()
  })

  it('falls back to the generic text when the rejection carries no error', async () => {
    const r = runRemote()
    const h = harness({ remote: r.remote })
    const notified: [string, boolean][] = []
    h.driver.value.pushTag(tagRow(), TAG, ['origin'], (text, success) => notified.push([text, success]))
    r.settles[0]!.reject('not an error')
    await h.driver.settle()
    expect(notified).toEqual([['error.generic', false]])
    h.driver.unmount()
  })

  it('shows a thrown failure inside the chooser', async () => {
    const r = runRemote()
    const h = harness({ remote: r.remote })
    h.driver.value.pushTag(tagRow(), TAG, ['origin', 'upstream'], () => {})
    h.driver.rerender()
    h.driver.value.dialog?.onConfirm('origin')
    r.settles[0]!.reject(new Error('connection reset'))
    await h.driver.settle()
    expect(h.driver.value.dialog?.error).toBe('connection reset')
    h.driver.unmount()
  })

  it('reports nothing when the panel left the checkout before the reply landed', async () => {
    const r = runRemote()
    const h = harness({ remote: r.remote })
    const notified: [string, boolean][] = []
    h.driver.value.pushTag(tagRow(), TAG, ['origin'], (text, success) => notified.push([text, success]))
    selectRepo(SID, 'elsewhere')
    r.settles[0]!.resolve({ ok: true, kind: 'tag-pushed' })
    await h.driver.settle()
    expect(notified, 'a reply for a checkout the user left is not news').toHaveLength(0)
    h.driver.unmount()
  })

  it('reports nothing when the snapshot moved to another checkout mid-push', async () => {
    const r = runRemote()
    const h = harness({ remote: r.remote })
    const notified: [string, boolean][] = []
    h.driver.value.pushTag(tagRow(), TAG, ['origin'], (text, success) => notified.push([text, success]))
    h.setSnapshot(snapshot({ root: '/elsewhere' }))
    r.settles[0]!.reject(new Error('connection reset'))
    await h.driver.settle()
    expect(notified).toHaveLength(0)
    h.driver.unmount()
  })
})

describe('useTagPush single flight and dismissal', () => {
  it('runs one push at a time', async () => {
    const r = runRemote()
    const h = harness({ remote: r.remote })
    const first: [string, boolean][] = []
    const second: [string, boolean][] = []
    h.driver.value.pushTag(tagRow(), TAG, ['origin'], (text, success) => first.push([text, success]))
    h.driver.value.pushTag(tagRow(), TAG, ['origin'], (text, success) => second.push([text, success]))
    expect(r.calls).toHaveLength(1)
    r.settles[0]!.resolve({ ok: true, kind: 'tag-pushed' })
    await h.driver.settle()
    expect(second, 'the second request was refused, not queued').toHaveLength(0)
    expect(first).toHaveLength(1)
    h.driver.unmount()
  })

  it('refuses a second row while the chooser is open', () => {
    const r = runRemote()
    const h = harness({ remote: r.remote })
    h.driver.value.pushTag(tagRow(), TAG, ['origin', 'upstream'], () => {})
    h.driver.rerender()
    h.driver.value.pushTag(tagRow({ name: 'v2.0.0' }), 'v2.0.0', ['origin', 'upstream'], () => {})
    h.driver.rerender()
    expect(h.driver.value.dialog?.name).toBe(TAG)
    h.driver.unmount()
  })

  it('pushes again once the previous one settled', async () => {
    const r = runRemote()
    const h = harness({ remote: r.remote })
    h.driver.value.pushTag(tagRow(), TAG, ['origin'], () => {})
    r.settles[0]!.resolve({ ok: true, kind: 'tag-pushed' })
    await h.driver.settle()
    h.driver.value.pushTag(tagRow(), TAG, ['origin'], () => {})
    expect(r.calls, 'the in-flight slot was released').toHaveLength(2)
    r.settles[1]!.resolve({ ok: true, kind: 'tag-pushed' })
    await h.driver.settle()
    h.driver.unmount()
  })

  it('dismisses the chooser when it is idle', () => {
    const r = runRemote()
    const h = harness({ remote: r.remote })
    h.driver.value.pushTag(tagRow(), TAG, ['origin', 'upstream'], () => {})
    h.driver.rerender()
    h.driver.value.dialog?.onClose()
    h.driver.rerender()
    expect(h.driver.value.dialog).toBe(null)
    h.driver.unmount()
  })

  it('keeps the chooser while its push is in flight', async () => {
    const r = runRemote()
    const h = harness({ remote: r.remote })
    h.driver.value.pushTag(tagRow(), TAG, ['origin', 'upstream'], () => {})
    h.driver.rerender()
    h.driver.value.dialog?.onConfirm('origin')
    h.driver.rerender()
    h.driver.value.dialog?.onClose()
    h.driver.rerender()
    expect(h.driver.value.dialog, 'a dismissal mid-push would hide a write in progress').not.toBe(null)
    r.settles[0]!.resolve({ ok: true, kind: 'tag-pushed' })
    await h.driver.settle()
    h.driver.unmount()
  })

  it('lets the checkout the panel moved to push while an earlier write is in flight', async () => {
    const r = runRemote()
    const h = harness({ remote: r.remote })
    h.driver.value.pushTag(tagRow(), TAG, ['origin'], () => {})
    h.setRoot('/other-checkout')
    h.setSnapshot(snapshot({ root: '/other-checkout' }))
    h.driver.value.pushTag(tagRow({ checkoutRoot: '/other-checkout' }), TAG, ['origin'], () => {})
    expect(r.calls, 'the first write belongs to a checkout the panel left').toHaveLength(2)
    r.settles[0]!.resolve({ ok: true, kind: 'tag-pushed' })
    await h.driver.settle()
    h.driver.rerender()
    expect(h.driver.value.busy, 'the first write settling must not clear the second one').toBe(true)
    r.settles[1]!.resolve({ ok: true, kind: 'tag-pushed' })
    await h.driver.settle()
    h.driver.rerender()
    expect(h.driver.value.busy).toBe(false)
    h.driver.unmount()
  })

  it('drops the chooser when the panel follows another checkout', () => {
    const r = runRemote()
    const h = harness({ remote: r.remote })
    h.driver.value.pushTag(tagRow(), TAG, ['origin', 'upstream'], () => {})
    h.driver.rerender()
    h.setRoot('/other-checkout')
    expect(h.driver.value.dialog, 'the chooser belongs to the checkout it was opened for').toBe(null)
    h.driver.unmount()
  })

  it('stops reporting an in-flight push once the panel follows another checkout', async () => {
    const r = runRemote()
    const h = harness({ remote: r.remote })
    const notified: [string, boolean][] = []
    h.driver.value.pushTag(tagRow(), TAG, ['origin'], (text, success) => notified.push([text, success]))
    h.driver.rerender()
    expect(h.driver.value.busy).toBe(true)
    h.setRoot('/other-checkout')
    expect(h.driver.value.busy, 'the checkout the panel moved to has no push of its own').toBe(false)
    r.settles[0]!.resolve({ ok: true, kind: 'tag-pushed' })
    await h.driver.settle()
    expect(notified, 'a write for a checkout the panel left is not this panel\'s news').toHaveLength(0)
    h.driver.unmount()
  })
})

describe('useTagPush focus restore', () => {
  it('returns the focus to the row that opened the chooser', async () => {
    const r = runRemote()
    const row = tagRow()
    const trigger = renderedTrigger(row)
    const h = harness({ remote: r.remote })
    h.driver.value.pushTag(row, TAG, ['origin', 'upstream'], () => {})
    h.driver.rerender()
    const dialog = h.driver.value.dialog
    if (dialog === null) throw new Error('the chooser did not open')
    dialog.onConfirm('origin')
    r.settles[0]!.resolve({ ok: true, kind: 'tag-pushed' })
    await h.driver.settle()
    expect(h.driver.value.dialog).toBe(null)
    dialog.restoreFocus()
    expect(document.activeElement, 'the dialog hands the focus back to its row').toBe(trigger.element)
    trigger.view.unmount()
    h.driver.unmount()
  })

  it('leaves the focus alone when the row reports no box', async () => {
    const r = runRemote()
    const row = tagRow({ name: 'v2.0.0' })
    const handlers = triggerProps(row)
    const view = render(<button type="button" onContextMenu={handlers.onContextMenu} />)
    // jsdom performs no layout, so this row reports no box at all.
    fireEvent.contextMenu(view.getByRole('button'))
    const h = harness({ remote: r.remote })
    h.driver.value.pushTag(row, 'v2.0.0', ['origin', 'upstream'], () => {})
    h.driver.rerender()
    const dialog = h.driver.value.dialog
    if (dialog === null) throw new Error('the chooser did not open')
    dialog.onConfirm('origin')
    r.settles[0]!.resolve({ ok: true, kind: 'tag-pushed' })
    await h.driver.settle()
    dialog.restoreFocus()
    expect(document.activeElement).not.toBe(view.getByRole('button'))
    view.unmount()
    h.driver.unmount()
  })

  it('leaves the focus alone when the row is gone from the document', async () => {
    const r = runRemote()
    const row = tagRow({ name: 'v3.0.0' })
    const trigger = renderedTrigger(row)
    const h = harness({ remote: r.remote })
    h.driver.value.pushTag(row, 'v3.0.0', ['origin', 'upstream'], () => {})
    h.driver.rerender()
    const dialog = h.driver.value.dialog
    if (dialog === null) throw new Error('the chooser did not open')
    dialog.onConfirm('origin')
    r.settles[0]!.resolve({ ok: true, kind: 'tag-pushed' })
    await h.driver.settle()
    trigger.view.unmount()
    dialog.restoreFocus()
    expect(document.activeElement).not.toBe(trigger.element)
    h.driver.unmount()
  })

  it('leaves the focus alone when the panel moved to another checkout', async () => {
    const r = runRemote()
    const row = tagRow({ name: 'v4.0.0' })
    const trigger = renderedTrigger(row)
    const h = harness({ remote: r.remote })
    h.driver.value.pushTag(row, 'v4.0.0', ['origin', 'upstream'], () => {})
    h.driver.rerender()
    const dialog = h.driver.value.dialog
    if (dialog === null) throw new Error('the chooser did not open')
    dialog.onConfirm('origin')
    r.settles[0]!.resolve({ ok: true, kind: 'tag-pushed' })
    await h.driver.settle()
    selectRepo(SID, 'elsewhere')
    dialog.restoreFocus()
    expect(document.activeElement).not.toBe(trigger.element)
    trigger.view.unmount()
    h.driver.unmount()
  })

  it('leaves the focus alone when the chooser was never dismissed by a push', async () => {
    const r = runRemote()
    const row = tagRow({ name: 'v5.0.0' })
    const trigger = renderedTrigger(row)
    const h = harness({ remote: r.remote })
    h.driver.value.pushTag(row, 'v5.0.0', ['origin', 'upstream'], () => {})
    h.driver.rerender()
    const dialog = h.driver.value.dialog
    if (dialog === null) throw new Error('the chooser did not open')
    // A dismissal the hook never recorded (the dialog was dropped by a state
    // change) must not move the focus.
    dialog.restoreFocus()
    expect(document.activeElement).not.toBe(trigger.element)
    trigger.view.unmount()
    h.driver.unmount()
  })
})
