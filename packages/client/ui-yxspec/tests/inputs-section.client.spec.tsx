// @vitest-environment jsdom
/**
 * The inputs section: the documents a project runs its process for, and the control that adds
 * one.
 *
 * Adding an input is not a filter over one flow — it creates the tree that document's process
 * runs in and registers that tree as a project of its own — so these specs drive it through the
 * seats that do each half and assert on both: the roster the host answers next, and the
 * registration the page asks for.
 */

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceSnapshot, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { YxspecInputView, YxspecSetOwnInputRequest } from '@deepseek-ai/dsh-yxspec-api/types'
import { InputsSection } from '../src/client/InputsSection.tsx'
import type { InputsSectionProps } from '../src/client/slots.ts'
import { zh } from '../src/client/locales.ts'

const t = makeTranslate(zh) as InputsSectionProps['t']
afterEach(cleanup)

const sid = (id: string): SessionId => id as SessionId

/** One input row, complete so a new required field breaks this fixture at compile time. */
function input(overrides: Partial<YxspecInputView> = {}): YxspecInputView {
  return {
    id: 'hicar', title: 'HiCar 规范', document: 'project/specification/hicar.doc', tree: '/projects/ws-1/specs/hicar',
    treeReady: true, stages: 2, completedStages: 1, complete: false, missing: [], ...overrides,
  }
}

/** The project's own flow as the host reports it: the input a delivery arrives with. */
function own(overrides: Partial<YxspecInputView> = {}): YxspecInputView {
  return input({ id: 'own', title: '本项目流程', own: true, ...overrides })
}

const SESSIONS: SessionListState = {
  ids: [sid('s1')],
  byId: { [sid('s1')]: { id: sid('s1'), displayTitle: 's1', running: false, blank: false, updatedAt: 0, retainedBy: { mainView: 1 } } as SessionSummary },
  phase: 'ready',
  projectionsBySession: {},
}
const WORKSPACES: WorkspaceSnapshot = {
  items: [{
    workspaceId: 'ws-1' as WorkspaceView['workspaceId'], roots: ['/projects/ws-1'], path: '/projects/ws-1',
    title: 'ivi', sessionIds: [sid('s1')], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  }],
  archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null,
}
const useSessions = bindSnapshotSelector({ getSnapshot: () => SESSIONS, subscribe: () => () => {} })
const useWorkspaces = bindSnapshotSelector({ getSnapshot: () => WORKSPACES, subscribe: () => () => {} })
const useProjection = (key: string): string | null | undefined => key === 'workingDirectory' ? '/projects/ws-1' : undefined

/** Render the section with the roster, the candidates, and the writes scripted. */
function view(options: {
  inputs?: readonly YxspecInputView[]
  documents?: readonly string[]
  addInput?: InputsSectionProps['addInput']
  removeInput?: InputsSectionProps['removeInput']
  setOwnInput?: (request: YxspecSetOwnInputRequest) => Promise<readonly YxspecInputView[]>
  registerInstance?: InputsSectionProps['registerInstance']
} = {}) {
  const roster = [...(options.inputs ?? [])]
  const addInput = options.addInput ?? ((request: { readonly id: string; readonly title: string; readonly document: string }) => {
    const created = input({
      id: request.id, title: request.title, document: request.document,
      treeReady: false, stages: 0, completedStages: 0,
    })
    roster.push(created)
    return Promise.resolve([...roster])
  })
  const props = {
    sessionId: 's1',
    loadInputs: () => Promise.resolve([...roster]),
    loadDocuments: () => Promise.resolve({
      documents: (options.documents ?? ['project/specification/hicar.doc']).map(path => ({ path, title: path, size: 10, rootIndex: 0 })),
      searched: ['/projects/ws-1/project'],
      truncated: false,
    }),
    addInput,
    removeInput: options.removeInput ?? (() => Promise.resolve([])),
    setOwnInput: options.setOwnInput ?? (() => Promise.resolve([])),
    registerInstance: options.registerInstance ?? (() => Promise.resolve()),
    t, useSessions, useWorkspaces, useProjection,
  } as unknown as InputsSectionProps
  return render(<InputsSection {...props} />)
}

describe('InputsSection', () => {
  it('lists the project\'s inputs with the progress each one\'s own tree reached', async () => {
    const section = view({ inputs: [input(), input({ id: 'platform', title: '平台规范', completedStages: 0, treeReady: false })] })
    await screen.findByText('HiCar 规范')
    expect(screen.getByText(zh['inputs.progress'].replace('{done}', '1').replace('{total}', '2'))).toBeTruthy()
    expect(screen.getByText(zh['inputs.notStarted'])).toBeTruthy()
    expect(section.container.querySelectorAll('[data-yxspec-input]')).toHaveLength(2)
  })

  it('offers removal only for an input whose flow has run nothing', async () => {
    const removed: string[] = []
    const section = view({
      inputs: [input(), input({ id: 'unrun', title: '未跑', completedStages: 0 })],
      removeInput: (request) => { removed.push(request.id); return Promise.resolve([]) },
    })
    await screen.findByText('HiCar 规范')
    // The one that has run is evidence, so its row says so instead of offering a control.
    expect(section.container.querySelector('[data-yxspec-input="hicar"]')?.textContent).toContain(zh['inputs.ran'])
    const buttons = screen.getAllByRole('button', { name: zh['inputs.remove'] })
    expect(buttons).toHaveLength(1)
    fireEvent.click(buttons[0]!)
    await vi.waitFor(() => { expect(removed).toEqual(['unrun']) })
  })

  it('adds the chosen candidate, and registers the tree it created as a project', async () => {
    const registered: { title: string; tree: string }[] = []
    const section = view({ registerInstance: (title, tree) => { registered.push({ title, tree }); return Promise.resolve() } })
    // The candidates are a choice the add control opens; the section lists the project's inputs,
    // not every document the host can find, so nothing is offered before it is asked for.
    expect(section.container.querySelectorAll('[data-yxspec-document]')).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: zh['inputs.add'] }))
    fireEvent.click(await screen.findByText('hicar.doc'))
    fireEvent.click(screen.getByRole('button', { name: zh['inputs.create'] }))

    // The row is the roster the host answered, named by what the operator typed — the field is
    // prefilled with the file's name, and the name is what the row shows.
    await vi.waitFor(() => { expect(section.container.querySelector('[data-yxspec-input="hicar"]')).not.toBeNull() })
    expect(section.container.querySelector('[data-yxspec-input="hicar"]')?.textContent).toContain('hicar')
    expect(registered).toEqual([{ title: 'hicar', tree: '/projects/ws-1/specs/hicar' }])
  })

  it('keeps a refused addition visible instead of emptying the list', async () => {
    const addInput = vi.fn(() => Promise.reject(new Error('no document at project/specification/ghost.doc')))
    view({ addInput, documents: ['project/specification/ghost.doc'] })
    fireEvent.click(screen.getByRole('button', { name: zh['inputs.add'] }))
    fireEvent.click(await screen.findByText('ghost.doc'))
    fireEvent.click(screen.getByRole('button', { name: zh['inputs.create'] }))
    await screen.findByText(/ghost\.doc/)
    expect(screen.getByRole('status').textContent).toContain('ghost.doc')
  })

  it('drops an unrun input from the roster when the host accepts the removal', async () => {
    const removeInput = vi.fn(() => Promise.resolve([] as YxspecInputView[]))
    const section = view({ inputs: [input({ completedStages: 0 })], removeInput })
    await screen.findByText('HiCar 规范')
    fireEvent.click(screen.getByRole('button', { name: zh['inputs.remove'] }))
    await vi.waitFor(() => { expect(section.container.querySelectorAll('[data-yxspec-input]')).toHaveLength(0) })
    expect(removeInput).toHaveBeenCalledWith({ workspaceId: 'ws-1', id: 'hicar' })
  })

  it('runs the project\'s own flow against a document chosen from the project', async () => {
    const written: YxspecSetOwnInputRequest[] = []
    const section = view({
      inputs: [own({ document: 'project/specification/hicar.doc' })],
      documents: ['project/specification/hicar.doc', 'project/specification/platform.doc'],
      setOwnInput: (request) => {
        written.push(request)
        return Promise.resolve([own({ title: request.title, document: request.document ?? '' })])
      },
    })
    await screen.findByText('本项目流程')
    fireEvent.click(screen.getByRole('button', { name: zh['inputs.nameOwn'] }))

    // The form says what the list is for and offers it as a choice: one row per document, with
    // the one the flow runs against standing out among them. The path is picked here, not typed
    // from memory.
    const rows = await screen.findAllByText('platform.doc')
    expect(screen.getByText(zh['inputs.pickDocument'])).toBeTruthy()
    expect(rows).toHaveLength(1)
    expect(section.container.querySelectorAll('[data-yxspec-document]')).toHaveLength(2)
    expect(section.container.querySelector('[data-yxspec-document="project/specification/hicar.doc"]')?.getAttribute('aria-pressed')).toBe('true')
    expect(screen.getAllByRole('textbox')).toHaveLength(1)

    fireEvent.click(rows[0]!)
    fireEvent.click(screen.getByRole('button', { name: zh['inputs.save'] }))

    // One write carries the name and the document, and the row shows what the host recorded.
    await vi.waitFor(() => {
      expect(written).toEqual([{
        workspaceId: 'ws-1', title: '本项目流程', document: 'project/specification/platform.doc',
      }])
    })
    await vi.waitFor(() => {
      expect(section.container.querySelector('[data-yxspec-input="own"]')?.textContent).toContain('platform.doc')
    })
  })

  it('keeps the document a flow already runs against when the project lists none', async () => {
    const written: YxspecSetOwnInputRequest[] = []
    const section = view({
      inputs: [own({ document: 'project/specification/hicar.doc' })],
      documents: [],
      setOwnInput: (request) => {
        written.push(request)
        return Promise.resolve([own({ title: request.title, document: request.document ?? '' })])
      },
    })
    await screen.findByText('本项目流程')
    fireEvent.click(screen.getByRole('button', { name: zh['inputs.nameOwn'] }))
    const row = section.container.querySelector('[data-yxspec-input="own"]') as HTMLElement
    await within(row).findByText(zh['inputs.noCandidates'])

    // A picker with nothing to pick from does not lose the document the flow already runs
    // against: renaming the flow leaves that document where it was.
    fireEvent.click(within(row).getByRole('button', { name: zh['inputs.save'] }))
    await vi.waitFor(() => {
      expect(written).toEqual([{
        workspaceId: 'ws-1', title: '本项目流程', document: 'project/specification/hicar.doc',
      }])
    })
  })
})
