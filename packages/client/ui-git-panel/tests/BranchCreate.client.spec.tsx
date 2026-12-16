// @vitest-environment jsdom
/**
 * The "create branch" dialog: naming gate, Enter submission, the busy lock that
 * keeps the dialog (and its error line) reachable, and the no-DOM bail-out.
 * Copy is asserted through the real `en` dictionary, so a key whose text moved
 * fails here rather than silently rendering a placeholder.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { JSX } from 'react'
import { renderBranchCreateModal } from '../src/client/branch-create.tsx'
import type { OpT } from '../src/client/ops-modals.tsx'
import { en } from '../src/client/locales.ts'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const t: OpT = (key, params) => {
  let text = en[key]
  for (const [name, value] of Object.entries(params ?? {})) text = text.replaceAll(`{${name}}`, String(value))
  return text
}

function open(props: Partial<Parameters<typeof renderBranchCreateModal>[1]> = {}): {
  onClose: ReturnType<typeof vi.fn>
  onCreate: ReturnType<typeof vi.fn>
} {
  const onClose = vi.fn()
  const onCreate = vi.fn()
  render(renderBranchCreateModal({ label: 'main' }, { busy: false, error: null, onCreate, onClose, t, ...props }) as JSX.Element)
  return { onClose, onCreate }
}

const nameBox = (): HTMLInputElement => screen.getByPlaceholderText(en['branchCreate.placeholder'])
const confirm = (): HTMLButtonElement => screen.getByRole('button', { name: en['branchCreate.confirm'] })

it('names the start point in the bar, the body and the create button', () => {
  open()
  expect(screen.getByRole('dialog', { name: en['branchCreate.title'] })).not.toBeNull()
  expect(screen.getByText('main')).not.toBeNull()
  expect(screen.getByText(en['branchCreate.body'].replace('{start}', 'main'))).not.toBeNull()
  expect(screen.getByText(en['ops.aiHint'])).not.toBeNull()
})

it('keeps create locked until a non-blank name is typed', () => {
  const { onCreate } = open()
  expect(confirm().disabled, 'nothing typed yet').toBe(true)
  fireEvent.change(nameBox(), { target: { value: '   ' } })
  expect(confirm().disabled, 'whitespace is not a name').toBe(true)
  fireEvent.change(nameBox(), { target: { value: ' feature/x ' } })
  expect(confirm().disabled).toBe(false)
  fireEvent.click(confirm())
  expect(onCreate).toHaveBeenCalledWith('feature/x')
})

it('submits on Enter from the name field', () => {
  const { onCreate } = open()
  fireEvent.change(nameBox(), { target: { value: 'topic' } })
  fireEvent.keyDown(nameBox(), { key: 'Enter' })
  expect(onCreate).toHaveBeenCalledWith('topic')
  expect(onCreate, 'a non-Enter key does not create').toHaveBeenCalledTimes(1)
  fireEvent.keyDown(nameBox(), { key: 'a' })
  expect(onCreate).toHaveBeenCalledTimes(1)
})

it('shows the failure line so a refused name is not mistaken for success', () => {
  open({ error: en['error.branchExists'] })
  expect(screen.getByText(en['error.branchExists'])).not.toBeNull()
})

it('locks the dialog while the create is in flight', () => {
  const { onCreate } = open({ busy: true })
  expect(confirm().disabled).toBe(true)
  fireEvent.change(nameBox(), { target: { value: 'topic' } })
  fireEvent.keyDown(nameBox(), { key: 'Enter' })
  expect(onCreate, 'a busy dialog ignores a second submission').not.toHaveBeenCalled()
  expect(screen.getByRole('button', { name: en['common.close'] }).hasAttribute('disabled')).toBe(true)
})

it('closes through cancel, the close button and a backdrop click', () => {
  const { onClose } = open()
  fireEvent.click(screen.getByRole('button', { name: en['common.cancel'] }))
  expect(onClose).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: en['common.close'] }))
  expect(onClose).toHaveBeenCalledTimes(2)
  fireEvent.click(document.querySelector('.gp-modal-backdrop')!)
  expect(onClose).toHaveBeenCalledTimes(3)
})

it('renders nothing when there is no DOM to portal into', () => {
  vi.stubGlobal('document', undefined)
  expect(renderBranchCreateModal({ label: 'main' }, { busy: false, error: null, onCreate: vi.fn(), onClose: vi.fn(), t })).toBeNull()
})
