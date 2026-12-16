// @vitest-environment jsdom
/**
 * The local and remote branch-delete confirmations. Both gate the destructive
 * button behind a fresh acknowledgement, and both throw that acknowledgement
 * away when the target — or, for the local dialog, the revealed force step —
 * changes: an ack given for one branch must never authorise deleting another.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { JSX } from 'react'
import { renderBranchDeleteConfirm, renderRemoteBranchDeleteConfirm } from '../src/client/branch-delete.tsx'
import type { OpT } from '../src/client/ops-modals.tsx'
import { en } from '../src/client/locales.ts'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const t: OpT = (key, params) => {
  let text = en[key]
  for (const [name, value] of Object.entries(params ?? {})) text = text.replaceAll(`{${name}}`, String(value))
  return text
}

const ackBox = (): HTMLInputElement => screen.getByRole('checkbox')
const confirmButton = (label: string): HTMLButtonElement => screen.getByRole('button', { name: label })

function openLocal(props: Partial<Parameters<typeof renderBranchDeleteConfirm>[1]> = {}) {
  const onConfirm = vi.fn()
  const onClose = vi.fn()
  const element = (over: Partial<Parameters<typeof renderBranchDeleteConfirm>[1]> = {}, name = 'topic'): JSX.Element => {
    const cb = { needsForce: false, busy: false, error: null, onConfirm, onClose, t, ...props, ...over }
    return renderBranchDeleteConfirm({ name }, cb) as JSX.Element
  }
  const view = render(element())
  return {
    onConfirm,
    onClose,
    element,
    rerender: (over: Partial<Parameters<typeof renderBranchDeleteConfirm>[1]> = {}, name = 'topic') => view.rerender(element(over, name)),
  }
}

it('states which local branch is deleted and that the remote is untouched', () => {
  openLocal()
  expect(screen.getByRole('dialog', { name: en['branchDelete.title'] })).not.toBeNull()
  expect(screen.getByText(en['branchDelete.body'].replace('{name}', 'topic'))).not.toBeNull()
  expect(screen.getByText(en['branchDelete.safeNote'])).not.toBeNull()
  expect(screen.queryByRole('checkbox'), 'the safe stage needs no acknowledgement').toBeNull()
})

it('deletes without force from the safe stage', () => {
  const { onConfirm } = openLocal()
  fireEvent.click(confirmButton(en['branchDelete.confirm']))
  expect(onConfirm).toHaveBeenCalledWith(false)
})

it('unlocks force delete only after the unmerged-commit acknowledgement', () => {
  const { onConfirm } = openLocal({ needsForce: true })
  expect(screen.getByText(en['branchDelete.unmergedWarn'])).not.toBeNull()
  const force = confirmButton(en['branchDelete.force'])
  expect(force.disabled, 'an unacknowledged force delete is refused').toBe(true)
  fireEvent.click(ackBox())
  expect(force.disabled).toBe(false)
  fireEvent.click(force)
  expect(onConfirm).toHaveBeenCalledWith(true)
})

it('re-locks force delete when the acknowledgement is taken back', () => {
  openLocal({ needsForce: true })
  fireEvent.click(ackBox())
  expect(confirmButton(en['branchDelete.force']).disabled).toBe(false)
  fireEvent.click(ackBox())
  expect(ackBox().checked).toBe(false)
  expect(confirmButton(en['branchDelete.force']).disabled).toBe(true)
})

it('discards an acknowledgement when a different branch becomes the target', () => {
  const { rerender } = openLocal({ needsForce: true })
  fireEvent.click(ackBox())
  expect(confirmButton(en['branchDelete.force']).disabled).toBe(false)
  rerender({}, 'other')
  expect(screen.getByText(en['branchDelete.body'].replace('{name}', 'other'))).not.toBeNull()
  expect(ackBox().checked).toBe(false)
})

it('discards an acknowledgement when the force step is revealed again', () => {
  const { rerender } = openLocal({ needsForce: true })
  fireEvent.click(ackBox())
  expect(confirmButton(en['branchDelete.force']).disabled).toBe(false)
  rerender({ needsForce: false })
  expect(screen.getByText(en['branchDelete.safeNote'])).not.toBeNull()
  rerender({ needsForce: true })
  expect(ackBox().checked, 'the earlier acknowledgement does not carry over').toBe(false)
  expect(confirmButton(en['branchDelete.force']).disabled).toBe(true)
})

it('keeps the dialog dismissible but locked while the delete runs', () => {
  const { onConfirm } = openLocal({ busy: true })
  expect(confirmButton(en['branchDelete.confirm']).disabled).toBe(true)
  expect(screen.getByText(en['branchDelete.busy'])).not.toBeNull()
  expect(screen.getByText(en['ops.aiHint'])).not.toBeNull()
  expect(onConfirm).not.toHaveBeenCalled()
})

it('shows why the delete was refused', () => {
  openLocal({ error: en['error.branchCheckedOut'] })
  expect(screen.getByText(en['error.branchCheckedOut'])).not.toBeNull()
})

it('cancels a local delete', () => {
  const { onConfirm, onClose } = openLocal()
  fireEvent.click(screen.getByRole('button', { name: en['common.cancel'] }))
  expect(onClose).toHaveBeenCalledTimes(1)
  expect(onConfirm).not.toHaveBeenCalled()
})

it('renders no local dialog without a DOM', () => {
  vi.stubGlobal('document', undefined)
  expect(renderBranchDeleteConfirm({ name: 'topic' }, { needsForce: false, busy: false, error: null, onConfirm: vi.fn(), onClose: vi.fn(), t })).toBeNull()
})

function openRemote(props: Partial<Parameters<typeof renderRemoteBranchDeleteConfirm>[1]> = {}) {
  const onConfirm = vi.fn()
  const onClose = vi.fn()
  const element = (label = 'origin/topic'): JSX.Element =>
    renderRemoteBranchDeleteConfirm({ label }, { busy: false, error: null, onConfirm, onClose, t, ...props }) as JSX.Element
  const view = render(element())
  return { onConfirm, onClose, element, rerender: (label = 'origin/topic') => view.rerender(element(label)) }
}

it('warns that a remote delete is immediate and irreversible from the panel', () => {
  openRemote()
  expect(screen.getByRole('dialog', { name: en['remoteBranchDelete.title'] })).not.toBeNull()
  expect(screen.getByText(en['remoteBranchDelete.body'].replace('{name}', 'origin/topic'))).not.toBeNull()
  expect(screen.getByText(en['remoteBranchDelete.warning'])).not.toBeNull()
})

it('refuses the remote delete until it is acknowledged', () => {
  const { onConfirm } = openRemote()
  const button = confirmButton(en['remoteBranchDelete.confirm'])
  expect(button.disabled, 'no safe stage exists on a server').toBe(true)
  expect(onConfirm).not.toHaveBeenCalled()
  fireEvent.click(ackBox())
  expect(button.disabled).toBe(false)
  fireEvent.click(button)
  expect(onConfirm).toHaveBeenCalledTimes(1)
})

it('discards the acknowledgement when a different remote branch becomes the target', () => {
  const { rerender } = openRemote()
  fireEvent.click(ackBox())
  expect(confirmButton(en['remoteBranchDelete.confirm']).disabled).toBe(false)
  rerender('origin/other')
  expect(screen.getByText(en['remoteBranchDelete.body'].replace('{name}', 'origin/other'))).not.toBeNull()
  expect(ackBox().checked).toBe(false)
  expect(confirmButton(en['remoteBranchDelete.confirm']).disabled).toBe(true)
})

it('keeps the acknowledgement through an unrelated rerender and reports progress', () => {
  const { onConfirm, onClose, rerender } = openRemote()
  fireEvent.click(ackBox())
  rerender()
  expect(ackBox().checked).toBe(true)
  fireEvent.click(confirmButton(en['remoteBranchDelete.confirm']))
  expect(onConfirm).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: en['common.cancel'] }))
  expect(onClose).toHaveBeenCalledTimes(1)
})

it('locks the remote delete and shows the failure while it runs', () => {
  openRemote({ busy: true, error: en['error.notFound'] })
  fireEvent.click(ackBox())
  expect(confirmButton(en['remoteBranchDelete.confirm']).disabled).toBe(true)
  expect(screen.getByText(en['remoteBranchDelete.busy'])).not.toBeNull()
  expect(screen.getByText(en['error.notFound'])).not.toBeNull()
})

it('renders no remote dialog without a DOM', () => {
  vi.stubGlobal('document', undefined)
  expect(renderRemoteBranchDeleteConfirm({ label: 'origin/topic' }, { busy: false, error: null, onConfirm: vi.fn(), onClose: vi.fn(), t })).toBeNull()
})
