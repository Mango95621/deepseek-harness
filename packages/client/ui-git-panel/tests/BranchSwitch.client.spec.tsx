// @vitest-environment jsdom
/**
 * The branch-switch confirmation: the from → to body, the dirty-work-tree
 * choice between a direct checkout and stashing first, and the confirm label
 * following that choice. The confirm reply carries the mode, not just a yes.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { JSX } from 'react'
import { renderBranchSwitchConfirm } from '../src/client/branch-switch.tsx'
import type { BranchOption } from '../src/client/branch-options.ts'
import type { OpT } from '../src/client/ops-modals.tsx'
import { en } from '../src/client/locales.ts'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const t: OpT = (key, params) => {
  let text = en[key]
  for (const [name, value] of Object.entries(params ?? {})) text = text.replaceAll(`{${name}}`, String(value))
  return text
}

const LOCAL: BranchOption = { key: 'local:topic', group: 'local', label: 'topic', name: 'topic', reused: false, shortHash: null }
const REMOTE: BranchOption = { ...LOCAL, key: 'remote:origin/topic', group: 'remote', label: 'origin/topic', createFrom: 'origin/topic', reused: false }

function open(target: BranchOption, props: Partial<Parameters<typeof renderBranchSwitchConfirm>[1]> = {}) {
  const onConfirm = vi.fn()
  const onClose = vi.fn()
  render(renderBranchSwitchConfirm(target, { from: 'main', dirty: 0, busy: false, error: null, onConfirm, onClose, t, ...props }) as JSX.Element)
  return { onConfirm, onClose }
}

const confirmButton = (): HTMLButtonElement => screen.getByRole('button', { name: en['switch.confirm'] })

it('names the branch switched from and the one switched to', () => {
  open(LOCAL)
  expect(screen.getByText(en['switch.body'].replace('{from}', 'main').replace('{to}', 'topic'))).not.toBeNull()
  expect(screen.getByRole('dialog', { name: en['switch.confirmTitle'] })).not.toBeNull()
})

it('reads a detached HEAD as the source when no branch is checked out', () => {
  open(LOCAL, { from: null })
  expect(screen.getByText(en['switch.body'].replace('{from}', en['switch.detached']).replace('{to}', 'topic'))).not.toBeNull()
})

it('explains that a missing local branch is created from the remote ref', () => {
  open(REMOTE)
  const note = en['switch.trackingNote'].replace('{name}', 'topic').replace('{ref}', 'origin/topic')
  expect(screen.getByText(note)).not.toBeNull()
})

it('hides the stash choice on a clean work tree and confirms a direct switch', () => {
  const { onConfirm } = open(LOCAL)
  expect(screen.queryByText(en['switch.modeDirect']), 'no uncommitted files, nothing to stash').toBeNull()
  expect(screen.getByRole('button', { name: en['switch.confirm'] })).not.toBeNull()
  fireEvent.click(confirmButton())
  expect(onConfirm).toHaveBeenCalledWith(false)
})

it('offers stashing a dirty work tree and reports the stashed mode', () => {
  const { onConfirm } = open(LOCAL, { dirty: 3 })
  expect(screen.getByText(en['switch.dirtyWarn'].replace('{count}', '3'))).not.toBeNull()
  const modes = screen.getAllByRole('radio')
  expect(modes).toHaveLength(2)
  expect((modes[0] as HTMLInputElement).checked, 'the plain checkout is the default').toBe(true)
  fireEvent.click(modes[1]!)
  expect((modes[1] as HTMLInputElement).checked).toBe(true)
  const stashLabel = en['switch.modeStash'].replace('{count}', '3')
  expect(screen.getByText(stashLabel)).not.toBeNull()
  fireEvent.click(screen.getByRole('button', { name: en['switch.confirmStash'] }))
  expect(onConfirm).toHaveBeenCalledWith(true)
})

it('switches back to the direct mode after picking stash', () => {
  const { onConfirm } = open(LOCAL, { dirty: 1 })
  const modes = screen.getAllByRole('radio')
  fireEvent.click(modes[1]!)
  fireEvent.click(modes[0]!)
  expect((modes[0] as HTMLInputElement).checked).toBe(true)
  fireEvent.click(confirmButton())
  expect(onConfirm).toHaveBeenCalledWith(false)
})

it('locks the confirm button and shows the failure while a switch is in flight', () => {
  open(LOCAL, { busy: true, error: en['error.localChangesBlock'] })
  expect(confirmButton().disabled).toBe(true)
  expect(screen.getByText(en['error.localChangesBlock'])).not.toBeNull()
  expect(screen.getByText(en['switch.switching'])).not.toBeNull()
})

it('cancels without switching', () => {
  const { onConfirm, onClose } = open(LOCAL)
  fireEvent.click(screen.getByRole('button', { name: en['common.cancel'] }))
  expect(onClose).toHaveBeenCalledTimes(1)
  expect(onConfirm).not.toHaveBeenCalled()
})

it('renders nothing when there is no DOM to portal into', () => {
  vi.stubGlobal('document', undefined)
  const element = renderBranchSwitchConfirm(LOCAL, { from: 'main', dirty: 0, busy: false, error: null, onConfirm: vi.fn(), onClose: vi.fn(), t })
  expect(element).toBeNull()
})
