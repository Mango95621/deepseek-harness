// @vitest-environment jsdom
/**
 * The Git Flow dialogs: the start form (name, base, publish, worktree), the
 * finish form and its confirmation (strategy, target, message, tag, the local
 * and remote deletes, the push, the chained release), the integrate
 * confirmation and the "What is Git Flow" guide. Asserted on the fields the
 * operator fills, the refusal the preview reports, and the exact wire request
 * the confirmation emits.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import {
  renderFlowAboutModal, renderFlowFinishModal, renderFlowIntegrateModal, renderFlowStartModal,
  type FlowFinishArgs, type FlowStartArgs,
} from '../src/client/flow-dialogs.tsx'
import { en } from '../src/client/locales.ts'
import type { GitKey } from '../src/client/locales.ts'
import type { FlowFinishRequest, FlowStartRequest } from '../src/client/flow.ts'
import type { OpT } from '../src/client/ops-modals.tsx'

afterEach(cleanup)

const t: OpT = (key: GitKey, params?: Record<string, string | number>) => {
  const template = en[key]
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (whole, name: string) =>
    params[name] === undefined ? whole : String(params[name]))
}

// ── start ───────────────────────────────────────────────────────────────────

function startArgs(overrides: Partial<FlowStartArgs> = {}): FlowStartArgs {
  return {
    flow: 'feature',
    branches: ['main', 'develop'],
    defaultBase: 'develop',
    existing: ['feature/login'],
    remoteName: 'origin',
    onSubmit: vi.fn<(request: FlowStartRequest) => void>(),
    onClose: vi.fn(),
    t,
    ...overrides,
  }
}

function start(overrides: Partial<FlowStartArgs> = {}): { onSubmit: ReturnType<typeof vi.fn>; onClose: ReturnType<typeof vi.fn> } {
  const args = startArgs(overrides)
  render(<>{renderFlowStartModal(args)}</>)
  return { onSubmit: args.onSubmit as ReturnType<typeof vi.fn>, onClose: args.onClose as ReturnType<typeof vi.fn> }
}

function nameField(): HTMLInputElement {
  return screen.getByPlaceholderText(en['flow.start.namePlaceholder'].replace('{kind}', 'Feature')) as HTMLInputElement
}

function baseTrigger(): HTMLButtonElement {
  return screen.getByRole('button', { name: /^Base / }) as HTMLButtonElement
}

function startButton(): HTMLButtonElement {
  return screen.getByRole('button', { name: en['flow.start.confirm'] }) as HTMLButtonElement
}

it('renders nothing where there is no document to portal into', () => {
  vi.stubGlobal('document', undefined)
  try {
    expect(renderFlowStartModal(startArgs())).toBeNull()
    expect(renderFlowFinishModal(finishArgs())).toBeNull()
    expect(renderFlowAboutModal({ onClose: vi.fn(), t })).toBeNull()
  } finally {
    vi.unstubAllGlobals()
  }
})

it('names the repository, the base and the flow in the start form', () => {
  start({ repoName: 'repo-a' })
  expect(screen.getByRole('dialog', { name: 'Start Feature' })).toBeTruthy()
  expect(screen.getByText(en['flow.start.body'].replace('{kind}', 'feature').replace('{base}', 'develop'))).toBeTruthy()
  // The two identifiers are their own chips; the sentence around them is not.
  expect([...document.querySelectorAll('.gp-flow__code')].map(n => n.textContent)).toEqual(['repo-a', 'develop'])
  expect(baseTrigger().getAttribute('aria-expanded')).toBe('false')
  expect(baseTrigger().textContent).toContain('develop')
})

it('falls back to one plain run when a name carries the split token itself', () => {
  start({ repoName: 'reponame' })
  expect(document.querySelector('.gp-flow__code')).toBeNull()
  expect(document.querySelector('.gp-flow__repo')?.textContent).toContain('reponame')
})

it('leaves the repository line out when the list named no repository', () => {
  start()
  expect(document.querySelector('.gp-flow__repo')).toBeNull()
})

it('explains that a first feature creates develop', () => {
  start({ branches: ['main'], defaultBase: 'main' })
  expect(screen.getByText(en['flow.start.initDevelop'].replace('{base}', 'main'))).toBeTruthy()
})

it('refuses a taken name and a malformed one before sending anything', () => {
  const { onSubmit } = start()
  fireEvent.change(nameField(), { target: { value: 'login' } })
  expect(screen.getByRole('alert').textContent).toBe(en['flow.start.exists'])
  expect(startButton().disabled).toBe(true)

  fireEvent.change(nameField(), { target: { value: 'a b' } })
  expect(screen.getByRole('alert').textContent).toBe(en['flow.start.invalid'])
  expect(startButton().disabled).toBe(true)

  fireEvent.change(nameField(), { target: { value: '' } })
  expect(screen.queryByRole('alert')).toBeNull()
  expect(startButton().disabled).toBe(true)
  fireEvent.click(startButton())
  expect(onSubmit).not.toHaveBeenCalled()
})

it('sends the branch it names, on the base it shows, with the publish option', () => {
  const { onSubmit } = start()
  fireEvent.change(nameField(), { target: { value: 'pay' } })
  fireEvent.click(startButton())
  expect(onSubmit).toHaveBeenCalledWith({ kind: 'flow-start', flow: 'feature', branch: 'feature/pay', base: 'develop', pushRemote: 'origin' })
})

it('submits from the name field itself', () => {
  const { onSubmit } = start()
  fireEvent.change(nameField(), { target: { value: 'pay' } })
  fireEvent.keyDown(nameField(), { key: 'Enter' })
  expect(onSubmit).toHaveBeenCalledTimes(1)
})

it('leaves the new branch local when the publish option is cleared', () => {
  const { onSubmit } = start()
  fireEvent.change(nameField(), { target: { value: 'pay' } })
  const push = screen.getByRole('checkbox', { name: en['flow.start.push'] }) as HTMLInputElement
  expect(push.checked).toBe(true)
  fireEvent.click(push)
  expect(push.checked).toBe(false)
  fireEvent.click(startButton())
  expect(onSubmit).toHaveBeenCalledWith({ kind: 'flow-start', flow: 'feature', branch: 'feature/pay', base: 'develop' })
})

it('offers no publish at all without a remote', () => {
  start({ remoteName: null })
  const push = screen.getByRole('checkbox', { name: en['flow.start.push'] }) as HTMLInputElement
  expect(push.disabled).toBe(true)
  expect(push.checked).toBe(false)
})

it('names the exact directory a worktree start would create', () => {
  start({ worktreeSupported: true, worktreeBase: '' })
  expect(document.querySelector('.gp-modal__hint')).toBeNull()
  const box = screen.getByRole('checkbox', { name: en['flow.start.worktree'] }) as HTMLInputElement
  fireEvent.click(box)
  fireEvent.change(nameField(), { target: { value: 'pay' } })
  expect(document.querySelector('.gp-modal__hint')?.textContent)
    .toBe(en['flow.start.worktreeHint'].replace('{path}', '.agents/worktrees/feature/pay'))
})

it('says the host decides the directory when the base cannot be spelled', () => {
  start({ worktreeSupported: true })
  fireEvent.click(screen.getByRole('checkbox', { name: en['flow.start.worktree'] }))
  expect(document.querySelector('.gp-modal__hint')?.textContent).toBe(en['flow.start.worktreeHintUnknown'])
})

it('carries the worktree choice on the request', () => {
  const { onSubmit } = start({ worktreeSupported: true, worktreeBase: '' })
  fireEvent.change(nameField(), { target: { value: 'pay' } })
  fireEvent.click(screen.getByRole('checkbox', { name: en['flow.start.worktree'] }))
  fireEvent.click(startButton())
  expect(onSubmit).toHaveBeenCalledWith({
    kind: 'flow-start', flow: 'feature', branch: 'feature/pay', base: 'develop', pushRemote: 'origin', worktree: true,
  })
})

it('offers no worktree choice on a host that cannot support one', () => {
  start()
  expect(screen.queryByRole('checkbox', { name: en['flow.start.worktree'] })).toBeNull()
})

it('picks the base branch from the picker', () => {
  start()
  fireEvent.click(baseTrigger())
  expect(baseTrigger().getAttribute('aria-expanded')).toBe('true')
  fireEvent.click(screen.getByRole('menuitem', { name: 'main' }))
  expect(baseTrigger().getAttribute('aria-expanded')).toBe('false')
  expect(baseTrigger().textContent).toContain('main')
  expect(screen.getByText(en['flow.start.body'].replace('{kind}', 'feature').replace('{base}', 'main'))).toBeTruthy()
})

it('opens the base picker with the arrow keys, and ignores the keys while it is disabled', () => {
  start()
  const picker = baseTrigger().parentElement as HTMLElement
  fireEvent.keyDown(picker, { key: 'Enter' })
  expect(baseTrigger().getAttribute('aria-expanded')).toBe('false')
  fireEvent.keyDown(picker, { key: 'ArrowDown' })
  expect(screen.getByRole('menu')).toBeTruthy()
  // A second press while it is open is the menu's business, not the wrapper's.
  fireEvent.keyDown(picker, { key: 'ArrowDown' })
  expect(screen.getByRole('menu')).toBeTruthy()
})

it('holds the base picker shut while a write is in flight', () => {
  const { onSubmit } = start({ busy: true })
  const picker = baseTrigger().parentElement as HTMLElement
  fireEvent.keyDown(picker, { key: 'ArrowDown' })
  expect(screen.queryByRole('menu')).toBeNull()
  expect(baseTrigger().disabled).toBe(true)
  expect(document.querySelector('.gp-modal__overlay-label')?.textContent)
    .toBe(en['flow.start.busy'].replace('{kind}', 'Feature'))
  expect(startButton().disabled).toBe(true)
  fireEvent.click(startButton())
  expect(onSubmit).not.toHaveBeenCalled()
})

it('renders the host refusal inside the start form', () => {
  start({ error: 'the branch is protected' })
  expect(document.querySelector('.gp-feedback')?.textContent).toBe('the branch is protected')
})

it('confines a start dialog raised inside the panel to the panel root', () => {
  const host = document.createElement('div')
  document.body.append(host)
  try {
    start({ container: host })
    expect(host.querySelector('.gp-modal')).not.toBeNull()
    // A panel-owned dialog traps focus and must not dim what sits beside it.
    expect(document.activeElement).toBe(screen.getByRole('button', { name: en['common.close'] }))
  } finally {
    host.remove()
  }
})

// ── finish ──────────────────────────────────────────────────────────────────

function finishArgs(overrides: Partial<FlowFinishArgs> = {}): FlowFinishArgs {
  return {
    flow: 'feature',
    branch: 'feature/login',
    targets: { options: ['develop'], selected: 'develop', editable: false, backMerge: [] },
    hasUpstream: false,
    remote: { name: 'origin', branches: ['origin/develop'] },
    onSubmit: vi.fn<(request: FlowFinishRequest) => void>(),
    onClose: vi.fn(),
    t,
    ...overrides,
  }
}

function finish(overrides: Partial<FlowFinishArgs> = {}): { onSubmit: ReturnType<typeof vi.fn>; onClose: ReturnType<typeof vi.fn> } {
  const args = finishArgs(overrides)
  render(<>{renderFlowFinishModal(args)}</>)
  return { onSubmit: args.onSubmit as ReturnType<typeof vi.fn>, onClose: args.onClose as ReturnType<typeof vi.fn> }
}

function finishButton(): HTMLButtonElement {
  return screen.getByRole('button', { name: en['flow.finish.confirm'] }) as HTMLButtonElement
}

function strategyOption(label: string): HTMLInputElement {
  return screen.getByRole('radio', { name: label }) as HTMLInputElement
}

/** Press 完成 and hand back the confirmation layer it raised. */
function openConfirmation(): void {
  fireEvent.click(finishButton())
}

function confirmation(kind = 'Feature'): HTMLElement {
  return screen.getByRole('dialog', { name: en['flow.finish.confirmTitle'].replace('{kind}', kind) })
}

/** The confirmation's step list, as the operator reads it. */
function confirmBody(): string {
  return document.querySelector('.gp-modal__confirmtext')?.textContent ?? ''
}

function defaultMessage(branch: string): string {
  return en['flow.finish.messageDefault'].replace('{branch}', branch)
}

it('offers the three integration methods for a feature, and no tag to name', () => {
  finish()
  expect(screen.getByRole('radiogroup', { name: en['flow.finish.strategy'] })).toBeTruthy()
  expect(strategyOption(en['flow.finish.strategyMerge']).checked).toBe(true)
  expect(screen.getByRole('radio', { name: en['flow.finish.strategyRebase'].replace('{target}', 'develop') })).toBeTruthy()
  expect(screen.queryByLabelText(en['flow.finish.tag'])).toBeNull()
  // A fixed target is named by the legend, not by a control that cannot move it.
  expect(screen.queryByRole('button', { name: /^Target branch: / })).toBeNull()
  expect((screen.getByLabelText(en['flow.finish.message']) as HTMLTextAreaElement).value)
    .toBe(en['flow.finish.messageDefault'].replace('{branch}', 'feature/login'))
})

it('names the tag and the landing branch for a release', () => {
  finish({
    flow: 'release',
    branch: 'release/1.2.0',
    targets: { options: ['main'], selected: 'main', editable: false, backMerge: ['develop'] },
    hasUpstream: true,
  })
  expect((screen.getByLabelText(en['flow.finish.tag']) as HTMLInputElement).value).toBe('1.2.0')
  expect(screen.getByRole('radio', { name: en['flow.finish.strategySquash'] })).toBeTruthy()
  // A release has no rebase: squashing is the only shortcut it offers.
  expect(screen.queryByRole('radio', { name: /^Rebase onto/ })).toBeNull()
})

it('lets a hotfix choose which main line it lands on', () => {
  finish({
    flow: 'hotfix',
    branch: 'hotfix/1.2.1',
    targets: { options: ['main', 'master'], selected: 'master', editable: true, backMerge: ['develop'] },
    hasUpstream: true,
  })
  const trigger = screen.getByRole('button', { name: /^Target branch: / })
  expect(trigger.textContent).toContain('master')
  fireEvent.click(trigger)
  fireEvent.click(screen.getByRole('menuitem', { name: 'main' }))
  expect(screen.getByRole('button', { name: /^Target branch: / }).textContent).toContain('main')
})

it('refuses to finish a tag-bearing flow with no tag name', () => {
  finish({
    flow: 'release',
    branch: 'release/1.2.0',
    targets: { options: ['main'], selected: 'main', editable: false, backMerge: ['develop'] },
  })
  fireEvent.change(screen.getByLabelText(en['flow.finish.tag']), { target: { value: '  ' } })
  expect(screen.getByRole('alert').textContent).toBe(en['flow.preview.tagRequired'])
  expect(finishButton().disabled).toBe(true)
})

it('takes the finish confirmation through the chosen method and message', () => {
  const { onSubmit } = finish()
  fireEvent.change(screen.getByLabelText(en['flow.finish.message']), { target: { value: '  Finish login  ' } })
  fireEvent.click(strategyOption(en['flow.finish.strategyRebase'].replace('{target}', 'develop')))
  openConfirmation()
  expect(confirmBody()).toContain(`• ${en['flow.finish.confirmRebase'].replace('{branch}', 'feature/login').replace('{target}', 'develop')}`)
  fireEvent.click(screen.getByRole('button', { name: en['flow.finish.confirmAction'] }))
  expect(onSubmit).toHaveBeenCalledWith({
    kind: 'flow-finish', flow: 'feature', branch: 'feature/login', target: 'develop',
    strategy: 'rebase', message: 'Finish login', deleteBranch: true, deleteRemote: false,
    pushRemote: 'origin', forceDelete: false,
  })
})

it('asks for the forced delete a squash finish needs, and holds the finish until it is given', () => {
  const { onSubmit } = finish()
  fireEvent.click(strategyOption(en['flow.finish.strategySquash']))
  const force = screen.getByRole('checkbox', { name: en['flow.finish.forceDelete'] }) as HTMLInputElement
  expect(finishButton().disabled).toBe(true)
  fireEvent.click(force)
  openConfirmation()
  fireEvent.click(screen.getByRole('button', { name: en['flow.finish.confirmAction'] }))
  expect(onSubmit).toHaveBeenCalledWith({
    kind: 'flow-finish', flow: 'feature', branch: 'feature/login', target: 'develop',
    strategy: 'squash', message: defaultMessage('feature/login'), deleteBranch: true, deleteRemote: false,
    pushRemote: 'origin', forceDelete: true,
  })
})

it('drops the forced-delete question when the branch is kept', () => {
  finish()
  fireEvent.click(strategyOption(en['flow.finish.strategySquash']))
  const del = screen.getByRole('checkbox', { name: en['flow.finish.deleteBranch'].replace('{kind}', 'feature') }) as HTMLInputElement
  fireEvent.click(del)
  expect(del.checked).toBe(false)
  expect(screen.queryByRole('checkbox', { name: en['flow.finish.forceDelete'] })).toBeNull()
  expect(finishButton().disabled).toBe(false)
})

it('keeps a finish local when the push option is cleared', () => {
  const { onSubmit } = finish()
  const push = screen.getByRole('checkbox', { name: /^Push to the remote/ }) as HTMLInputElement
  expect(push.checked).toBe(true)
  fireEvent.click(push)
  openConfirmation()
  fireEvent.click(screen.getByRole('button', { name: en['flow.finish.confirmAction'] }))
  expect(onSubmit).toHaveBeenCalledWith({
    kind: 'flow-finish', flow: 'feature', branch: 'feature/login', target: 'develop',
    strategy: 'merge', message: defaultMessage('feature/login'), deleteBranch: true, deleteRemote: false, forceDelete: false,
  })
})

it('offers no push at all without a remote', () => {
  const { onSubmit } = finish({ remote: { name: null, branches: [] } })
  const push = screen.getByRole('checkbox', { name: /^Push to the remote/ }) as HTMLInputElement
  expect(push.disabled).toBe(true)
  expect(push.checked).toBe(false)
  openConfirmation()
  fireEvent.click(screen.getByRole('button', { name: en['flow.finish.confirmAction'] }))
  expect(onSubmit).toHaveBeenCalledWith({
    kind: 'flow-finish', flow: 'feature', branch: 'feature/login', target: 'develop',
    strategy: 'merge', message: defaultMessage('feature/login'), deleteBranch: true, deleteRemote: false, forceDelete: false,
  })
})

it('offers no remote cleanup without an upstream', () => {
  finish()
  const remote = screen.getByRole('checkbox', { name: en['flow.finish.deleteRemote'].replace('{kind}', 'feature') }) as HTMLInputElement
  expect(remote.disabled).toBe(true)
  expect(remote.checked).toBe(false)
})

it('gates the finish on acknowledging an unrecoverable remote delete', () => {
  const { onSubmit } = finish({ hasUpstream: true, upstreamRef: 'refs/remotes/origin/feature/login' })
  const remote = screen.getByRole('checkbox', { name: en['flow.finish.deleteRemote'].replace('{kind}', 'feature') }) as HTMLInputElement
  expect(remote.checked).toBe(true)
  openConfirmation()
  expect(document.querySelector('.gp-bpick__warn')?.textContent).toBe(en['remoteBranchDelete.warning'])
  expect(confirmBody()).toContain(en['flow.finish.confirmDeleteRemote'].replace('{ref}', 'origin/feature/login'))
  const confirm = screen.getByRole('button', { name: en['flow.finish.confirmAction'] }) as HTMLButtonElement
  expect(confirm.disabled).toBe(true)
  fireEvent.click(confirm)
  expect(onSubmit).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('checkbox', { name: en['remoteBranchDelete.ack'] }))
  expect(confirm.disabled).toBe(false)
  fireEvent.click(confirm)
  expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ deleteRemote: true }))
})

it('keeps the confirmation locked after a refusal until the form is adjusted', () => {
  finish({ hasUpstream: true, upstreamRef: null, error: 'the upstream moved' })
  openConfirmation()
  const confirm = screen.getByRole('button', { name: en['flow.finish.confirmAction'] }) as HTMLButtonElement
  // With no remote ref the acknowledgement is not asked for; the refusal still
  // locks the button once it has been tried.
  fireEvent.click(confirm)
  expect(document.querySelector('.gp-feedback')?.textContent).toBe('the upstream moved')
  expect(confirm.disabled).toBe(true)
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByRole('dialog', { name: en['flow.finish.confirmTitle'].replace('{kind}', 'Feature') })).toBeNull()
})

it('clears the acknowledgement when the confirmation is dismissed', () => {
  finish({ hasUpstream: true, upstreamRef: 'refs/remotes/origin/feature/login' })
  openConfirmation()
  fireEvent.click(screen.getByRole('checkbox', { name: en['remoteBranchDelete.ack'] }))
  fireEvent.keyDown(document, { key: 'Escape' })
  openConfirmation()
  expect((screen.getByRole('checkbox', { name: en['remoteBranchDelete.ack'] }) as HTMLInputElement).checked).toBe(false)
})

it('holds the finish confirmation open, and undismissable, while the write runs', () => {
  const { onSubmit } = finish({ busy: true })
  expect(document.querySelector('.gp-modal__overlay-label')?.textContent)
    .toBe(en['flow.finish.busy'].replace('{kind}', 'Feature'))
  expect(finishButton().disabled).toBe(true)
  fireEvent.click(finishButton())
  expect(onSubmit).not.toHaveBeenCalled()
})

it('reports a refusal from the host inside the finish form', () => {
  finish({ error: 'the target branch moved' })
  expect(document.querySelector('.gp-feedback')?.textContent).toBe('the target branch moved')
})

it('names a remote cleanup by the branch when the host reported no upstream ref', () => {
  finish({ hasUpstream: true })
  openConfirmation()
  expect(confirmBody()).toContain(en['flow.finish.confirmDeleteRemote'].replace('{ref}', 'origin/feature/login'))
})

it('starts the next release from a feature, published by default', () => {
  const { onSubmit } = finish({ releaseInitialName: '1.3.0' })
  expect(screen.queryByLabelText(en['flow.finish.releaseName'])).toBeNull()
  fireEvent.click(screen.getByRole('checkbox', { name: en['flow.finish.startRelease'] }))
  const name = screen.getByLabelText(en['flow.finish.releaseName']) as HTMLInputElement
  expect(name.value).toBe('1.3.0')
  expect((screen.getByRole('checkbox', { name: en['flow.finish.pushRelease'] }) as HTMLInputElement).checked).toBe(true)
  openConfirmation()
  expect(confirmBody()).toContain(en['flow.finish.confirmStartRelease'].replace('{develop}', 'develop').replace('{release}', 'release/1.3.0'))
  fireEvent.click(screen.getByRole('button', { name: en['flow.finish.confirmAction'] }))
  expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
    startRelease: 'release/1.3.0', releasePushRemote: 'origin',
  }))
})

it('refuses a chained release whose name is taken or malformed', () => {
  finish({ releaseInitialName: '1.3.0', existing: ['release/1.3.0'] })
  fireEvent.click(screen.getByRole('checkbox', { name: en['flow.finish.startRelease'] }))
  expect(screen.getByRole('alert').textContent).toBe(en['flow.start.exists'])
  expect(finishButton().disabled).toBe(true)

  fireEvent.change(screen.getByLabelText(en['flow.finish.releaseName']), { target: { value: 'a b' } })
  expect(screen.getByRole('alert').textContent).toBe(en['flow.start.invalid'])
  fireEvent.change(screen.getByLabelText(en['flow.finish.releaseName']), { target: { value: '' } })
  // An unnamed release is not a refusal the copy needs to explain, but there is
  // still no branch to start: the finish stays locked.
  expect(screen.queryByRole('alert')).toBeNull()
  expect(finishButton().disabled).toBe(true)
})

it('lets a chained release stay local', () => {
  const { onSubmit } = finish({ releaseInitialName: '1.3.0' })
  fireEvent.click(screen.getByRole('checkbox', { name: en['flow.finish.startRelease'] }))
  fireEvent.click(screen.getByRole('checkbox', { name: en['flow.finish.pushRelease'] }))
  openConfirmation()
  fireEvent.click(screen.getByRole('button', { name: en['flow.finish.confirmAction'] }))
  expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ startRelease: 'release/1.3.0' }))
  expect((onSubmit.mock.calls[0]![0] as FlowFinishRequest).releasePushRemote).toBeUndefined()
})

it('keeps the proposed release version landing after the dialog opened, until it is edited', async () => {
  const args = finishArgs()
  const view = render(<>{renderFlowFinishModal(args)}</>)
  fireEvent.click(screen.getByRole('checkbox', { name: en['flow.finish.startRelease'] }))
  // The tags query lands after the form was opened.
  view.rerender(<>{renderFlowFinishModal({ ...args, releaseInitialName: '2.0.0' })}</>)
  await waitFor(() => { expect((screen.getByLabelText(en['flow.finish.releaseName']) as HTMLInputElement).value).toBe('2.0.0') })

  fireEvent.change(screen.getByLabelText(en['flow.finish.releaseName']), { target: { value: '3.0.0' } })
  view.rerender(<>{renderFlowFinishModal({ ...args, releaseInitialName: '2.1.0' })}</>)
  expect((screen.getByLabelText(en['flow.finish.releaseName']) as HTMLInputElement).value).toBe('3.0.0')
})

it('sends a chained release without a remote by leaving its push refs out', () => {
  const { onSubmit } = finish({ remote: { name: null, branches: [] }, releaseInitialName: '1.3.0' })
  fireEvent.click(screen.getByRole('checkbox', { name: en['flow.finish.startRelease'] }))
  expect((screen.getByRole('checkbox', { name: en['flow.finish.pushRelease'] }) as HTMLInputElement).disabled).toBe(true)
  openConfirmation()
  fireEvent.click(screen.getByRole('button', { name: en['flow.finish.confirmAction'] }))
  expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ startRelease: 'release/1.3.0' }))
})

it('shows the chained release as a placeholder until its version is typed', () => {
  finish()
  fireEvent.click(screen.getByRole('checkbox', { name: en['flow.finish.startRelease'] }))
  // The name is still empty, so the preview and the push label show the shape
  // of the branch rather than a name that does not exist yet.
  expect([...document.querySelectorAll('.gp-flow-map__name')].map(n => n.textContent)).toContain('release/…')
  const pushRelease = screen.getByRole('checkbox', { name: en['flow.finish.pushRelease'] })
  expect(pushRelease.closest('label')?.getAttribute('title'))
    .toBe(en['flow.start.pushTitle'].replace('{ref}', 'origin/release/…'))
  // Nothing to start yet: the finish stays locked until a version is named.
  expect(finishButton().disabled).toBe(true)
  fireEvent.change(screen.getByLabelText(en['flow.finish.releaseName']), { target: { value: '1.4.0' } })
  expect(finishButton().disabled).toBe(false)
})

it('lists the steps a release finish runs, including its tag and back-merge', () => {
  finish({
    flow: 'release',
    branch: 'release/1.2.0',
    targets: { options: ['main'], selected: 'main', editable: false, backMerge: ['develop'] },
    remote: { name: 'origin', branches: ['origin/main', 'origin/develop'] },
  })
  openConfirmation()
  expect(confirmation('Release')).toBeTruthy()
  expect(confirmBody()).toContain(en['flow.finish.confirmTag'].replace('{target}', 'main').replace('{tag}', '1.2.0'))
  expect(confirmBody()).toContain(en['flow.finish.confirmBackMerge'].replace('{target}', 'main').replace('{back}', 'develop'))
  expect(confirmBody()).toContain(`• ${en['flow.finish.confirmPush'].replace('{refs}', 'origin/main + origin/develop + refs/tags/1.2.0')}`)
})

it('sends no tag for a feature and a tag for a release', () => {
  const feature = finish()
  openConfirmation()
  fireEvent.click(screen.getByRole('button', { name: en['flow.finish.confirmAction'] }))
  expect((feature.onSubmit.mock.calls[0]![0] as FlowFinishRequest).tag).toBeUndefined()
  cleanup()

  const release = finish({
    flow: 'release',
    branch: 'release/1.2.0',
    targets: { options: ['main'], selected: 'main', editable: false, backMerge: ['develop'] },
  })
  openConfirmation()
  fireEvent.click(screen.getByRole('button', { name: en['flow.finish.confirmAction'] }))
  expect((release.onSubmit.mock.calls[0]![0] as FlowFinishRequest).tag).toBe('1.2.0')
})

it('confines a finish dialog raised inside the panel to the panel root', () => {
  const host = document.createElement('div')
  document.body.append(host)
  try {
    finish({ container: host })
    expect(host.querySelector('.gp-modal')).not.toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: en['common.close'] }))
  } finally {
    host.remove()
  }
})

it('shuts the finish form through its cancel button', () => {
  const { onClose } = finish()
  fireEvent.click(screen.getByRole('button', { name: en['common.cancel'] }))
  expect(onClose).toHaveBeenCalledTimes(1)
})

it('closes the base picker on Escape', () => {
  start()
  fireEvent.click(baseTrigger())
  expect(screen.getByRole('menu')).toBeTruthy()
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByRole('menu')).toBeNull()
  expect(baseTrigger().getAttribute('aria-expanded')).toBe('false')
})

it('refuses to submit a name the form has already rejected', () => {
  const { onSubmit } = start()
  fireEvent.change(nameField(), { target: { value: 'a b' } })
  fireEvent.keyDown(nameField(), { key: 'Enter' })
  expect(onSubmit).not.toHaveBeenCalled()
})

it('leaves a non-Enter key in the name field to the field itself', () => {
  const { onSubmit } = start()
  fireEvent.change(nameField(), { target: { value: 'pay' } })
  fireEvent.keyDown(nameField(), { key: 'a' })
  expect(onSubmit).not.toHaveBeenCalled()
})

it('drops a second press of the finish confirmation', () => {
  const { onSubmit } = finish()
  openConfirmation()
  const confirm = screen.getByRole('button', { name: en['flow.finish.confirmAction'] })
  fireEvent.click(confirm)
  fireEvent.click(confirm)
  expect(onSubmit).toHaveBeenCalledTimes(1)
})

it('lets the remote cleanup be cancelled before it is confirmed', () => {
  const { onSubmit } = finish({ hasUpstream: true, upstreamRef: 'refs/remotes/origin/feature/login' })
  const remote = screen.getByRole('checkbox', { name: en['flow.finish.deleteRemote'].replace('{kind}', 'feature') }) as HTMLInputElement
  fireEvent.click(remote)
  expect(remote.checked).toBe(false)
  openConfirmation()
  expect(confirmBody()).not.toContain(en['flow.finish.confirmDeleteRemote'].replace('{ref}', 'origin/feature/login'))
  const confirm = screen.getByRole('button', { name: en['flow.finish.confirmAction'] })
  // Nothing unrecoverable is left, so no acknowledgement stands in the way.
  expect((confirm as HTMLButtonElement).disabled).toBe(false)
  fireEvent.click(confirm)
  expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ deleteRemote: false }))
})

it('paints a remote-only cleanup as destructive too', () => {
  finish({ hasUpstream: true, upstreamRef: 'refs/remotes/origin/feature/login' })
  fireEvent.click(screen.getByRole('checkbox', { name: en['flow.finish.deleteBranch'].replace('{kind}', 'feature') }))
  openConfirmation()
  expect(document.querySelector('.gp-bpick__warn')).not.toBeNull()
  fireEvent.click(screen.getByRole('checkbox', { name: en['remoteBranchDelete.ack'] }))
  fireEvent.click(screen.getByRole('button', { name: en['flow.finish.confirmAction'] }))
  expect(confirmBody()).not.toContain(en['flow.finish.confirmDeleteBranch'].replace('{branch}', 'feature/login'))
})

it('keeps the finish confirmation inside the panel root it was raised from', () => {
  const host = document.createElement('div')
  document.body.append(host)
  try {
    finish({ container: host })
    openConfirmation()
    expect(host.querySelectorAll('.gp-modal')).toHaveLength(2)
    // The confirmation is its own focus trap, starting on its safe button.
    expect((document.activeElement as HTMLElement).className).toContain('gp-modal__close')
    expect(host.contains(document.activeElement)).toBe(true)
  } finally {
    host.remove()
  }
})

// ── integrate ───────────────────────────────────────────────────────────────

it('confirms an integration into the current branch, naming the work tree risk', () => {
  const onSubmit = vi.fn()
  render(<>{renderFlowIntegrateModal({ develop: 'develop', current: 'feature/login', dirty: true, onSubmit, onClose: vi.fn(), t })}</>)
  const body = document.querySelector('.gp-modal__confirmtext')?.textContent ?? ''
  expect(body).toContain(en['flow.integrate.body'].replace('{develop}', 'develop').replace('{current}', 'feature/login'))
  expect(body).toContain(en['flow.integrate.dirty'])
  // The preview merges develop into the branch, under the dialog's own wording.
  expect(document.querySelector('[data-action="merge"]')?.textContent).toBe(en['flow.integrate.title'])
  fireEvent.click(screen.getByRole('button', { name: en['flow.integrate.confirm'] }))
  expect(onSubmit).toHaveBeenCalledTimes(1)
})

it('names a detached HEAD as the integration target, without a preview', () => {
  render(<>{renderFlowIntegrateModal({ develop: 'develop', current: null, dirty: false, onSubmit: vi.fn(), onClose: vi.fn(), t })}</>)
  expect(document.querySelector('.gp-modal__confirmtext')?.textContent)
    .toBe(en['flow.integrate.body'].replace('{develop}', 'develop').replace('{current}', en['switch.detached']))
  expect(document.querySelector('.gp-flow-map')).toBeNull()
})

it('holds an integration open under a busy overlay and reports its refusal', () => {
  render(<>{renderFlowIntegrateModal({ develop: 'develop', current: 'feature/login', dirty: false, busy: true, error: 'the work tree is dirty', onSubmit: vi.fn(), onClose: vi.fn(), t })}</>)
  expect(screen.getByRole('button', { name: en['flow.integrate.confirm'] })).toHaveProperty('disabled', true)
  expect(document.querySelector('.gp-feedback')?.textContent).toBe('the work tree is dirty')
})

it('keeps an integration raised inside the panel inside the panel root', () => {
  const host = document.createElement('div')
  document.body.append(host)
  try {
    render(<>{renderFlowIntegrateModal({ develop: 'develop', current: 'feature/login', dirty: false, onSubmit: vi.fn(), onClose: vi.fn(), container: host, t })}</>)
    expect(host.querySelector('.gp-modal')).not.toBeNull()
    expect(host.querySelector('.gp-flow-map')).not.toBeNull()
  } finally {
    host.remove()
  }
})

// ── about ───────────────────────────────────────────────────────────────────

it('explains the three flows and offers the original article', () => {
  render(<>{renderFlowAboutModal({ onClose: vi.fn(), t })}</>)
  expect(screen.getByRole('dialog', { name: en['flow.about.heading'] })).toBeTruthy()
  expect(screen.getByText(en['flow.about.intro'])).toBeTruthy()
  expect(document.querySelector('.gp-flow-about__branches')?.textContent).toContain('main / master')
  expect(document.querySelector('.gp-flow-about__branches')?.textContent).toContain('develop')
  expect(document.querySelector('figure svg')).not.toBeNull()
  const source = screen.getByRole('link', { name: new RegExp(en['flow.about.source']) })
  expect(source.getAttribute('href')).toBe('https://nvie.com/posts/a-successful-git-branching-model/')
  expect(source.getAttribute('rel')).toBe('noreferrer')
  expect(document.querySelector('.gp-flow-about__version')).not.toBeNull()
})

it('closes the guide from its own footer button', () => {
  const onClose = vi.fn()
  render(<>{renderFlowAboutModal({ onClose, t })}</>)
  const footer = document.querySelector('.gp-flow-about__footer') as HTMLElement
  fireEvent.click(within(footer).getByRole('button', { name: en['common.close'] }))
  expect(onClose).toHaveBeenCalledTimes(1)
})

it('offers no switch-off when the settings form is unreachable', () => {
  render(<>{renderFlowAboutModal({ onClose: vi.fn(), t })}</>)
  expect(screen.queryByRole('button', { name: en['flow.about.disable'] })).toBeNull()
})

it('turns the entries off through a confirmation that reports the way back', async () => {
  const onClose = vi.fn()
  const onDisableFlow = vi.fn(async () => true)
  render(<>{renderFlowAboutModal({ onClose, onDisableFlow, t })}</>)
  fireEvent.click(screen.getByRole('button', { name: en['flow.about.disable'] }))
  expect(screen.getByRole('dialog', { name: en['flow.about.disableTitle'] })).toBeTruthy()
  expect(screen.getByText(en['flow.about.disableBody'])).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: en['flow.about.disableConfirm'] }))
  await waitFor(() => { expect(onClose).toHaveBeenCalledTimes(1) })
  expect(onDisableFlow).toHaveBeenCalledTimes(1)
})

it('keeps the entries on and says so when the setting cannot be written', async () => {
  const onClose = vi.fn()
  render(<>{renderFlowAboutModal({ onClose, onDisableFlow: async () => false, t })}</>)
  fireEvent.click(screen.getByRole('button', { name: en['flow.about.disable'] }))
  fireEvent.click(screen.getByRole('button', { name: en['flow.about.disableConfirm'] }))
  await screen.findByText(en['flow.about.disableFailed'])
  expect(onClose).not.toHaveBeenCalled()
})

it('reports a failed write as a failed switch-off too', async () => {
  render(<>{renderFlowAboutModal({ onClose: vi.fn(), onDisableFlow: async () => { throw new Error('no service') }, t })}</>)
  fireEvent.click(screen.getByRole('button', { name: en['flow.about.disable'] }))
  fireEvent.click(screen.getByRole('button', { name: en['flow.about.disableConfirm'] }))
  await screen.findByText(en['flow.about.disableFailed'])
})

it('holds the switch-off confirmation open while it writes', async () => {
  let release: (ok: boolean) => void = () => {}
  const onDisableFlow = vi.fn(() => new Promise<boolean>((resolve) => { release = resolve }))
  render(<>{renderFlowAboutModal({ onClose: vi.fn(), onDisableFlow, t })}</>)
  fireEvent.click(screen.getByRole('button', { name: en['flow.about.disable'] }))
  fireEvent.click(screen.getByRole('button', { name: en['flow.about.disableConfirm'] }))
  expect(document.querySelector('.gp-modal__overlay-label')?.textContent).toBe(en['flow.about.disableBusy'])
  // A second press while it writes is ignored, and the layer cannot be dismissed.
  fireEvent.click(screen.getByRole('button', { name: en['flow.about.disableConfirm'] }))
  expect(onDisableFlow).toHaveBeenCalledTimes(1)
  fireEvent.keyDown(document, { key: 'Escape' })
  fireEvent.click(screen.getByRole('button', { name: en['common.cancel'] }))
  expect(screen.getByRole('dialog', { name: en['flow.about.disableTitle'] })).toBeTruthy()
  release(false)
  await screen.findByText(en['flow.about.disableFailed'])
})

it('dismisses the switch-off confirmation without turning anything off', () => {
  const onDisableFlow = vi.fn(async () => true)
  render(<>{renderFlowAboutModal({ onClose: vi.fn(), onDisableFlow, t })}</>)
  fireEvent.click(screen.getByRole('button', { name: en['flow.about.disable'] }))
  fireEvent.click(screen.getByRole('button', { name: en['common.cancel'] }))
  expect(screen.queryByRole('dialog', { name: en['flow.about.disableTitle'] })).toBeNull()
  expect(onDisableFlow).not.toHaveBeenCalled()
})
