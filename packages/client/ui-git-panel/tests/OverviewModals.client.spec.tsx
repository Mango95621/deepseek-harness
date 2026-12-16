// @vitest-environment jsdom
/**
 * The overview's write-op dialogs: naming a tag at a commit, choosing the
 * remote a tag push goes to, and choosing a reset mode. The reset dialog's
 * `hard` mode is the one that discards work, so its acknowledgement gate (and
 * the two ways the gate is cleared — leaving the mode, and the loss list
 * growing under an open dialog) carry the weight here.
 *
 * Every dialog here is portaled to `document.body`, so the queries read the
 * page rather than the render container.
 */
import { createElement as h } from 'react'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { TagPushModal, renderResetModal, renderTagCreateModal } from '../src/client/overview-modals.tsx'
import type { OpT } from '../src/client/ops-modals.tsx'
import { en } from '../src/client/locales.ts'
import type { GitKey } from '../src/client/locales.ts'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const t: OpT = (key: GitKey, params?: Record<string, string | number>): string => {
  let s = en[key]
  for (const [name, value] of Object.entries(params ?? {})) s = s.replace(`{${name}}`, String(value))
  return s
}

const TARGET = { hash: 'a'.repeat(40), shortHash: 'aaaaaaa', subject: 'fix: thing' }
const page = (): HTMLElement => document.body
const q = (selector: string): HTMLElement | null => document.body.querySelector(selector)
const qa = (selector: string): HTMLElement[] => [...document.body.querySelectorAll(selector)] as HTMLElement[]

function tagCbs(overrides: Partial<Parameters<typeof renderTagCreateModal>[1]> = {}) {
  return { onClose: vi.fn(), onCreate: vi.fn(), error: null, compact: false, pushHint: false, t, ...overrides }
}

function resetCbs(overrides: Partial<Parameters<typeof renderResetModal>[1]> = {}) {
  return {
    from: 'main', dirty: false, lostFiles: [], lostTotal: 0, lostTruncated: false, lostAny: false,
    busy: false, error: null, onReset: vi.fn(), onClose: vi.fn(), t,
    ...overrides,
  }
}

const confirmButton = (): HTMLButtonElement =>
  q('.gp-modal__footer .gp-btn--primary, .gp-modal__footer .gp-btn--danger') as HTMLButtonElement

const resetModes = (): HTMLInputElement[] => qa('.gp-reset__mode input[type="radio"]') as HTMLInputElement[]

it('refuses to render a tag form where there is no document to portal into', () => {
  vi.stubGlobal('document', undefined)
  expect(renderTagCreateModal(TARGET, tagCbs())).toBeNull()
  expect(renderResetModal(TARGET, resetCbs())).toBeNull()
})

it('gates the tag form on a non-blank name', () => {
  const cb = tagCbs()
  render(renderTagCreateModal(TARGET, cb)!)
  const input = q('.gp-input') as HTMLInputElement
  expect(q('.gp-modal__path')?.textContent).toBe(en['tag.createTitle'])
  expect(q('.gp-modal__hash')?.textContent).toBe('aaaaaaa')
  expect(input.getAttribute('placeholder')).toBe(en['tag.namePlaceholder'])
  expect(confirmButton().disabled).toBe(true)
  fireEvent.change(input, { target: { value: '   ' } })
  expect(confirmButton().disabled).toBe(true)
  fireEvent.change(input, { target: { value: 'v1.0.0' } })
  expect(confirmButton().disabled).toBe(false)
  fireEvent.click(confirmButton())
  expect(cb.onCreate).toHaveBeenCalledWith('v1.0.0', '')
})

it('submits the tag form from the name field and drops a whitespace-only name', () => {
  const cb = tagCbs()
  render(renderTagCreateModal(TARGET, cb)!)
  const input = q('.gp-input') as HTMLInputElement
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(cb.onCreate).not.toHaveBeenCalled()
  fireEvent.change(input, { target: { value: ' v2 ' } })
  fireEvent.keyDown(input, { key: 'a' })
  expect(cb.onCreate).not.toHaveBeenCalled()
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(cb.onCreate).toHaveBeenCalledWith('v2', '')
})

it('reveals the message field only for an annotated tag and sends it with the create', () => {
  const cb = tagCbs({ pushHint: true })
  render(renderTagCreateModal(TARGET, cb)!)
  expect(q('textarea')).toBeNull()
  expect(page().textContent).toContain(en['tag.createPushHint'])
  fireEvent.click(q('input[type="checkbox"]')!)
  const area = q('textarea') as HTMLTextAreaElement
  expect(area.getAttribute('placeholder')).toBe(en['tag.messagePlaceholder'])
  fireEvent.change(area, { target: { value: 'release notes' } })
  fireEvent.change(q('.gp-input') as HTMLInputElement, { target: { value: 'v3' } })
  fireEvent.click(confirmButton())
  expect(cb.onCreate).toHaveBeenCalledWith('v3', 'release notes')
  // Unchecking the box drops the message with it.
  fireEvent.click(q('input[type="checkbox"]')!)
  expect(q('textarea')).toBeNull()
  fireEvent.click(confirmButton())
  expect(cb.onCreate).toHaveBeenLastCalledWith('v3', '')
})

it('shows the failure inside the open tag form and always offers the AI hint', () => {
  render(renderTagCreateModal(TARGET, tagCbs({ error: 'tag exists' }))!)
  expect(q('.gp-feedback')?.textContent).toBe('tag exists')
  expect(page().textContent).toContain(en['ops.aiHint'])
  expect(q('.gp-modal__footer')?.textContent).toContain(en['common.cancel'])
})

it('preselects origin for a tag push and moves focus onto the chosen radio', async () => {
  render(h(TagPushModal, {
    name: 'v1', remotes: ['upstream', 'origin'], available: ['upstream', 'origin'], busy: false, error: null,
    onConfirm: vi.fn(), onClose: vi.fn(), restoreFocus: vi.fn(), t,
  }))
  expect(q('.gp-modal__confirmtext')?.textContent).toBe(en['tag.pushBody'].replace('{name}', 'v1'))
  expect(q('.gp-upstream__option--on')?.textContent).toBe('origin')
  await waitFor(() => { expect(document.activeElement?.parentElement?.textContent).toBe('origin') })
})

it('falls back to the first remote and locks destinations that are gone', () => {
  const onConfirm = vi.fn()
  render(h(TagPushModal, {
    name: 'v1', remotes: ['upstream'], available: [], busy: false, error: null,
    onConfirm, onClose: vi.fn(), restoreFocus: vi.fn(), t,
  }))
  expect((q('input[type="radio"]') as HTMLInputElement).disabled).toBe(true)
  expect(confirmButton().disabled).toBe(true)
  expect(q('.gp-feedback')?.textContent).toBe(en['tag.pushRemoteChanged'])
  fireEvent.click(confirmButton())
  expect(onConfirm).not.toHaveBeenCalled()
})

it('has nothing to preselect when the snapshot carries no push destination', () => {
  render(h(TagPushModal, {
    name: 'v1', remotes: [], available: [], busy: false, error: null,
    onConfirm: vi.fn(), onClose: vi.fn(), restoreFocus: vi.fn(), t,
  }))
  expect(qa('.gp-upstream__option')).toEqual([])
  expect(confirmButton().disabled).toBe(true)
  expect(q('.gp-feedback')?.textContent).toBe(en['tag.pushRemoteChanged'])
})

it('confirms the destination the operator picked', () => {
  const onConfirm = vi.fn()
  render(h(TagPushModal, {
    name: 'v1', remotes: ['origin', 'backup'], available: ['origin', 'backup'], busy: false, error: null,
    onConfirm, onClose: vi.fn(), restoreFocus: vi.fn(), t,
  }))
  fireEvent.click(qa('input[type="radio"]')[1]!)
  fireEvent.click(confirmButton())
  expect(onConfirm).toHaveBeenCalledWith('backup')
})

it('keeps the tag push shut down while the write runs', () => {
  render(h(TagPushModal, {
    name: 'v1', remotes: ['origin'], available: ['origin'], busy: true, error: null,
    onConfirm: vi.fn(), onClose: vi.fn(), restoreFocus: vi.fn(), t,
  }))
  expect(confirmButton().disabled).toBe(true)
  expect((q('input[type="radio"]') as HTMLInputElement).disabled).toBe(true)
  expect(q('.gp-modal__overlay-label')?.textContent).toBe(en['status.pushing'])
})

it('opens the reset dialog on mixed and runs that mode without an acknowledgement', () => {
  const cb = resetCbs()
  render(renderResetModal(TARGET, cb)!)
  expect(q('.gp-modal__path')?.textContent).toBe(en['reset.title'])
  expect(q('.gp-modal__confirmtext')?.textContent)
    .toBe(en['reset.body'].replace('{from}', 'main').replace('{to}', 'aaaaaaa'))
  expect(qa('.gp-reset__mode').map(m => m.textContent)).toEqual([
    `${en['reset.modeMixed']}${en['reset.mixedHint']}`,
    `${en['reset.modeSoft']}${en['reset.softHint']}`,
    `${en['reset.modeHard']}${en['reset.hardHint']}`,
  ])
  expect(q('.gp-reset__mode--on')?.textContent).toContain(en['reset.modeMixed'])
  expect(q('.gp-modal__check')).toBeNull()
  fireEvent.click(confirmButton())
  expect(cb.onReset).toHaveBeenCalledWith('mixed')
})

it('switches between the safe reset modes', () => {
  const cb = resetCbs()
  render(renderResetModal(TARGET, cb)!)
  fireEvent.click(resetModes()[1]!)
  expect(q('.gp-reset__mode--on')?.textContent).toContain(en['reset.modeSoft'])
  fireEvent.click(confirmButton())
  expect(cb.onReset).toHaveBeenCalledWith('soft')
})

it('states that a hard reset orphans commits and gates it behind an acknowledgement', () => {
  const cb = resetCbs({ lostAny: true })
  render(renderResetModal(TARGET, cb)!)
  fireEvent.click(resetModes()[2]!)
  expect(qa('.gp-reset__mode')[2]!.className).toContain('gp-reset__mode--danger')
  expect(q('.gp-reset__dirtywarn')?.textContent).toBe(en['reset.hardOrphan'])
  expect(confirmButton().className).toContain('gp-btn--danger')
  expect(q('.gp-reset__ack')?.textContent).toBe(en['reset.hardAck'])
  expect(confirmButton().disabled).toBe(true)
  // Leaving the mode clears a stale acknowledgement.
  fireEvent.click(resetModes()[0]!)
  expect(q('.gp-reset__ack')).toBeNull()
  fireEvent.click(resetModes()[2]!)
  expect(confirmButton().disabled).toBe(true)
  fireEvent.click(q('.gp-reset__ack input')!)
  expect(confirmButton().disabled).toBe(false)
  fireEvent.click(confirmButton())
  expect(cb.onReset).toHaveBeenCalledWith('hard')
})

it('words the acknowledgement for a clean tree and clears it when the loss list grows', () => {
  const { rerender } = render(renderResetModal(TARGET, resetCbs())!)
  fireEvent.click(resetModes()[2]!)
  expect(q('.gp-reset__ack')?.textContent).toBe(en['reset.hardAckClean'])
  fireEvent.click(q('.gp-reset__ack input')!)
  expect(confirmButton().disabled).toBe(false)
  rerender(renderResetModal(TARGET, resetCbs({ lostAny: true, lostFiles: ['b.txt'], lostTotal: 1 }))!)
  expect(confirmButton().disabled, 'the acknowledgement was given for the empty set').toBe(true)
})

it('lists the discarded files, marks a clipped list, and warns about dirty work', () => {
  render(renderResetModal(TARGET, resetCbs({
    dirty: true, lostAny: true, lostFiles: ['a.txt', 'b/c.txt'], lostTotal: 9, lostTruncated: true,
  }))!)
  fireEvent.click(resetModes()[2]!)
  expect(q('.gp-reset__warn')?.textContent).toBe(en['reset.hardWarn'])
  const items = qa('.gp-reset__lostlist li')
  expect(items.map(li => li.textContent)).toEqual(['a.txt', 'b/c.txt', en['reset.lostMore']])
  expect(items[1]?.getAttribute('title')).toBe('b/c.txt')
  const warns = qa('.gp-reset__dirtywarn').map(el => el.textContent)
  expect(warns).toEqual([en['reset.hardOrphan'], en['ops.dirtyWarn']])
})

it('lists a clipped loss list even when nothing tracked was counted', () => {
  render(renderResetModal(TARGET, resetCbs({ lostFiles: [], lostTotal: 0, lostTruncated: true }))!)
  fireEvent.click(resetModes()[2]!)
  // The list itself is the evidence: a truncated snapshot can keep only untracked entries.
  expect(q('.gp-reset__lostmore')?.textContent).toBe(en['reset.lostMore'])
})

it('does not list a loss the hard reset cannot cause on a clean tree', () => {
  render(renderResetModal(TARGET, resetCbs())!)
  fireEvent.click(resetModes()[2]!)
  expect(q('.gp-reset__lost')).toBeNull()
  // Only the orphaned-commit effect is stated; there is no uncommitted work at risk.
  expect(qa('.gp-reset__dirtywarn').map(el => el.textContent)).toEqual([en['reset.hardOrphan']])
})

it('shows a reset refusal and locks the dialog while the write runs', () => {
  const cb = resetCbs({ error: 'not-fast-forward', busy: true })
  render(renderResetModal(TARGET, cb)!)
  expect(q('.gp-feedback')?.textContent).toBe('not-fast-forward')
  expect(confirmButton().disabled).toBe(true)
  fireEvent.click(confirmButton())
  expect(cb.onReset).not.toHaveBeenCalled()
  // Mid-flight the dialog keeps hold of itself: it cannot be dismissed under its own error line.
  expect((q('.gp-modal__close') as HTMLButtonElement).disabled).toBe(true)
})
