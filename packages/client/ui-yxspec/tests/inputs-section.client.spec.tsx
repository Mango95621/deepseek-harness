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

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceSnapshot, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  YxspecAddInputRequest,
  YxspecDocumentListing,
  YxspecDocumentView,
  YxspecInputView,
  YxspecSetOwnInputRequest,
} from '@deepseek-ai/dsh-yxspec-api/types'
import { InputsSection } from '../src/client/InputsSection.tsx'
import type { InputsSectionProps } from '../src/client/slots.ts'
import { zh } from '../src/client/locales.ts'
import { standardProps } from './standard-props.ts'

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

/** One candidate document, as the host's enumeration reports it. */
function candidate(path: string): YxspecDocumentView {
  return { path, title: path, size: 10, rootIndex: 0 }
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

/** The workspace list before its first answer, from which no project resolves. */
const UNARRIVED_WORKSPACES: WorkspaceSnapshot = {
  items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'loading', phase: 'pending', error: null,
}
const useUnarrivedWorkspaces = bindSnapshotSelector({ getSnapshot: () => UNARRIVED_WORKSPACES, subscribe: () => () => {} })

/** Render the section with the roster, the candidates, and the writes scripted. */
function view(options: {
  inputs?: readonly YxspecInputView[]
  documents?: readonly string[]
  loadInputs?: InputsSectionProps['loadInputs']
  loadDocuments?: InputsSectionProps['loadDocuments']
  unarrived?: boolean
  addInput?: InputsSectionProps['addInput']
  removeInput?: InputsSectionProps['removeInput']
  setOwnInput?: (request: YxspecSetOwnInputRequest) => Promise<readonly YxspecInputView[]>
  registerInstance?: InputsSectionProps['registerInstance']
} = {}) {
  const roster = [...(options.inputs ?? [])]
  const addInput = options.addInput ?? ((request: YxspecAddInputRequest) => {
    const created = input({
      id: request.id, title: request.title, document: request.document,
      treeReady: false, stages: 0, completedStages: 0,
    })
    roster.push(created)
    return Promise.resolve([...roster])
  })
  const props: InputsSectionProps = {
    ...standardProps,
    sessionId: sid('s1'),
    loadInputs: options.loadInputs ?? (() => Promise.resolve([...roster])),
    loadDocuments: options.loadDocuments ?? (() => Promise.resolve({
      documents: (options.documents ?? ['project/specification/hicar.doc']).map(candidate),
      searched: ['/projects/ws-1/project'],
      truncated: false,
    })),
    addInput,
    removeInput: options.removeInput ?? (() => Promise.resolve([])),
    setOwnInput: options.setOwnInput ?? (() => Promise.resolve([])),
    registerInstance: options.registerInstance ?? (() => Promise.resolve()),
    t, useSessions,
    useWorkspaces: options.unarrived === true ? useUnarrivedWorkspaces : useWorkspaces,
    useProjection,
    // The section hands nothing to the composer, and the seat arrives from the page that draws it.
    showChat: () => {},
  }
  return render(<InputsSection {...props} />)
}

/** Let the reads the section holds settle, so the next assertion reads a quiescent page. */
async function settle(): Promise<void> {
  await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 0) }) })
}

/** Open the project's own row's edit form, which is the only control on that row. */
function openOwnForm(row: HTMLElement): void {
  fireEvent.click(within(row).getByRole('button', { name: zh['inputs.nameOwn'] }))
}

/** The own row, whether the host has recorded its flow yet or the section is still naming it. */
function ownRow(container: HTMLElement): HTMLElement {
  return container.querySelector('[data-yxspec-input="own"], [data-yxspec-own-input]') as HTMLElement
}

describe('InputsSection', () => {
  it('lists the project\'s inputs with the progress each one\'s own tree reached', async () => {
    const section = view({ inputs: [input(), input({ id: 'platform', title: '平台规范', completedStages: 0, treeReady: false })] })
    await screen.findByText('HiCar 规范')
    expect(screen.getByText(zh['inputs.progress'].replace('{done}', '1').replace('{total}', '2'))).toBeTruthy()
    expect(screen.getByText(zh['inputs.notStarted'])).toBeTruthy()
    expect(section.container.querySelectorAll('[data-yxspec-input]')).toHaveLength(2)
  })

  it('shows no document path for an input whose record names none', async () => {
    const section = view({ inputs: [input({ document: '' }), input({ id: 'platform', title: '平台规范' })] })
    await screen.findByText('HiCar 规范')
    expect(section.container.querySelector('[data-yxspec-input="hicar"] [data-path-label]')).toBeNull()
    expect(section.container.querySelector('[data-yxspec-input="platform"] [data-path-label]')).not.toBeNull()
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

  it('renders nothing, and reads nothing, while the workspace list has not answered', () => {
    const loadInputs = vi.fn(() => Promise.resolve([] as readonly YxspecInputView[]))
    const section = view({ loadInputs, unarrived: true })
    expect(section.container.querySelector('[data-yxspec-inputs]')).toBeNull()
    expect(loadInputs).not.toHaveBeenCalled()
  })

  it('keeps its controls, and lists nothing, when the host refuses the roster read', async () => {
    const loadInputs = vi.fn(() => Promise.reject(new Error('the ledger is unreadable')))
    const section = view({ loadInputs })
    await settle()
    expect(loadInputs).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: zh['inputs.add'] })).toBeTruthy()
    expect(section.container.querySelectorAll('[data-yxspec-input]')).toHaveLength(0)
    expect(screen.queryByRole('status')).toBeNull()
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

  it('adds the chosen document under its own file name when the operator clears the name field', async () => {
    const requests: YxspecAddInputRequest[] = []
    const registerInstance = vi.fn(() => Promise.resolve())
    const section = view({
      addInput: (request) => { requests.push(request); return Promise.resolve([]) },
      registerInstance,
    })
    fireEvent.click(screen.getByRole('button', { name: zh['inputs.add'] }))
    fireEvent.click(await screen.findByText('hicar.doc'))
    fireEvent.change(screen.getByRole('textbox', { name: zh['inputs.name'] }), { target: { value: '  ' } })
    fireEvent.click(screen.getByRole('button', { name: zh['inputs.create'] }))

    await vi.waitFor(() => {
      expect(requests).toEqual([{
        workspaceId: 'ws-1', id: 'hicar', title: 'hicar', document: 'project/specification/hicar.doc',
      }])
    })
    // A roster that does not carry the created input names no tree to register.
    expect(registerInstance).not.toHaveBeenCalled()
    await vi.waitFor(() => { expect(section.container.querySelector('[data-yxspec-input-confirm]')).toBeNull() })
  })

  it('addresses an input whose document name carries no usable id under a fallback one', async () => {
    const requests: YxspecAddInputRequest[] = []
    const section = view({
      documents: ['project/specification/---.doc'],
      addInput: (request) => { requests.push(request); return Promise.resolve([]) },
    })
    fireEvent.click(screen.getByRole('button', { name: zh['inputs.add'] }))
    fireEvent.click(await screen.findByText('---.doc'))
    fireEvent.click(screen.getByRole('button', { name: zh['inputs.create'] }))

    await vi.waitFor(() => {
      expect(requests).toEqual([{
        workspaceId: 'ws-1', id: 'input', title: '---', document: 'project/specification/---.doc',
      }])
    })
    expect(section.container.querySelectorAll('[data-yxspec-input]')).toHaveLength(0)
  })

  it('returns to the candidates when the confirm is cancelled', async () => {
    const section = view()
    fireEvent.click(screen.getByRole('button', { name: zh['inputs.add'] }))
    fireEvent.click(await screen.findByText('hicar.doc'))
    fireEvent.click(screen.getByRole('button', { name: zh['item.cancel'] }))

    await vi.waitFor(() => { expect(section.container.querySelector('[data-yxspec-input-confirm]')).toBeNull() })
    expect(screen.queryByRole('button', { name: zh['inputs.create'] })).toBeNull()
    expect(section.container.querySelectorAll('[data-yxspec-document]')).toHaveLength(1)
    expect(section.container.querySelectorAll('[data-yxspec-input]')).toHaveLength(0)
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

  it('reports a refused addition the host answered without an Error', async () => {
    const addInput = vi.fn(() => Promise.reject('the host refused the document'))
    view({ addInput, documents: ['project/specification/ghost.doc'] })
    fireEvent.click(screen.getByRole('button', { name: zh['inputs.add'] }))
    fireEvent.click(await screen.findByText('ghost.doc'))
    fireEvent.click(screen.getByRole('button', { name: zh['inputs.create'] }))
    await vi.waitFor(() => { expect(screen.getByRole('status').textContent).toBe('the host refused the document') })
  })

  it('drops an unrun input from the roster when the host accepts the removal', async () => {
    const removeInput = vi.fn(() => Promise.resolve([] as YxspecInputView[]))
    const section = view({ inputs: [input({ completedStages: 0 })], removeInput })
    await screen.findByText('HiCar 规范')
    fireEvent.click(screen.getByRole('button', { name: zh['inputs.remove'] }))
    await vi.waitFor(() => { expect(section.container.querySelectorAll('[data-yxspec-input]')).toHaveLength(0) })
    expect(removeInput).toHaveBeenCalledWith({ workspaceId: 'ws-1', id: 'hicar' })
  })

  it('keeps the row and reports a refused removal', async () => {
    const section = view({
      inputs: [input({ completedStages: 0 })],
      removeInput: () => Promise.reject(new Error('the ledger is read-only')),
    })
    await screen.findByText('HiCar 规范')
    fireEvent.click(screen.getByRole('button', { name: zh['inputs.remove'] }))
    await vi.waitFor(() => { expect(screen.getByRole('status').textContent).toBe('the ledger is read-only') })
    expect(section.container.querySelector('[data-yxspec-input="hicar"]')).not.toBeNull()
  })

  it('reports a refused removal the host answered without an Error', async () => {
    view({ inputs: [input({ completedStages: 0 })], removeInput: () => Promise.reject('the host refused') })
    await screen.findByText('HiCar 规范')
    fireEvent.click(screen.getByRole('button', { name: zh['inputs.remove'] }))
    await vi.waitFor(() => { expect(screen.getByRole('status').textContent).toBe('the host refused') })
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

  it('names the project\'s own flow from the document it runs against, and reopens on the recorded name', async () => {
    const written: YxspecSetOwnInputRequest[] = []
    const section = view({
      inputs: [input()],
      documents: ['project/specification/hicar.doc', 'project/specification/platform.doc'],
      setOwnInput: (request) => { written.push(request); return Promise.resolve([]) },
    })
    await screen.findByText('HiCar 规范')
    const row = ownRow(section.container)
    expect(within(row).getByText(zh['inputs.own'])).toBeTruthy()
    expect(within(row).getByText(zh['inputs.kept'])).toBeTruthy()
    openOwnForm(row)

    // The name field starts at the first document's own name, and the picked document is the one
    // the flow already runs against.
    const field = within(row).getByRole('textbox', { name: zh['inputs.name'] }) as HTMLInputElement
    expect(field.value).toBe('hicar')
    expect(within(row).getByRole('button', { name: 'project/specification/hicar.doc' }).getAttribute('aria-pressed')).toBe('true')

    fireEvent.change(field, { target: { value: '我的流程' } })
    fireEvent.click(within(row).getByRole('button', { name: zh['inputs.save'] }))
    await vi.waitFor(() => {
      expect(written).toEqual([{
        workspaceId: 'ws-1', title: '我的流程', document: 'project/specification/hicar.doc',
      }])
    })

    // The row carries the recorded name, and the form reopens on it rather than on the document's.
    await vi.waitFor(() => { expect(within(row).getByText('我的流程')).toBeTruthy() })
    openOwnForm(row)
    expect((within(row).getByRole('textbox', { name: zh['inputs.name'] }) as HTMLInputElement).value).toBe('我的流程')
  })

  it('leaves the own flow unnamed, and reports nothing, when the host refuses the document listing', async () => {
    const section = view({
      inputs: [input()],
      loadDocuments: () => Promise.reject(new Error('the listing was refused')),
    })
    await screen.findByText('HiCar 规范')
    await settle()
    const row = ownRow(section.container)
    openOwnForm(row)
    await within(row).findByText(zh['inputs.noCandidates'])

    // A refused listing is not a failure of the section, and leaves no document behind the flow.
    expect((within(row).getByRole('textbox', { name: zh['inputs.name'] }) as HTMLInputElement).value).toBe('')
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('names the own flow with no document when the host lists none', async () => {
    const written: YxspecSetOwnInputRequest[] = []
    const section = view({
      inputs: [input()],
      loadDocuments: () => Promise.resolve(undefined),
      setOwnInput: (request) => { written.push(request); return Promise.resolve([]) },
    })
    await screen.findByText('HiCar 规范')
    const row = ownRow(section.container)
    openOwnForm(row)
    await within(row).findByText(zh['inputs.noCandidates'])

    // Nothing listed a document, so the write carries the name alone and the field starts empty.
    const field = within(row).getByRole('textbox', { name: zh['inputs.name'] }) as HTMLInputElement
    expect(field.value).toBe('')
    fireEvent.change(field, { target: { value: '我的流程' } })
    fireEvent.click(within(row).getByRole('button', { name: zh['inputs.save'] }))
    await vi.waitFor(() => { expect(written).toEqual([{ workspaceId: 'ws-1', title: '我的流程' }]) })
  })

  it('closes the own-flow form on an empty name without writing', async () => {
    const setOwnInput = vi.fn(() => Promise.resolve([] as readonly YxspecInputView[]))
    const section = view({ inputs: [own()], setOwnInput })
    await screen.findByText('本项目流程')
    const row = ownRow(section.container)
    openOwnForm(row)
    fireEvent.change(within(row).getByRole('textbox', { name: zh['inputs.name'] }), { target: { value: '   ' } })
    fireEvent.click(within(row).getByRole('button', { name: zh['inputs.save'] }))

    await vi.waitFor(() => { expect(within(row).queryByRole('textbox')).toBeNull() })
    expect(setOwnInput).not.toHaveBeenCalled()
    expect(within(row).getByRole('button', { name: zh['inputs.nameOwn'] })).toBeTruthy()
  })

  it('writes the name the own-flow field holds when Enter is pressed', async () => {
    const written: YxspecSetOwnInputRequest[] = []
    const section = view({
      inputs: [own()],
      setOwnInput: (request) => { written.push(request); return Promise.resolve([own({ title: request.title })]) },
    })
    await screen.findByText('本项目流程')
    const row = ownRow(section.container)
    openOwnForm(row)
    const field = within(row).getByRole('textbox', { name: zh['inputs.name'] })
    fireEvent.change(field, { target: { value: '我的流程' } })

    // Another key leaves the write to the save control.
    fireEvent.keyDown(field, { key: 'a' })
    expect(written).toEqual([])

    fireEvent.keyDown(field, { key: 'Enter' })
    await vi.waitFor(() => {
      expect(written).toEqual([{
        workspaceId: 'ws-1', title: '我的流程', document: 'project/specification/hicar.doc',
      }])
    })
  })

  it('reports a refused own-flow write with the host\'s own words', async () => {
    const setOwnInput = vi.fn(() => Promise.reject(new Error('the flow name is taken')))
    const section = view({ inputs: [own()], setOwnInput })
    await screen.findByText('本项目流程')
    const row = ownRow(section.container)
    openOwnForm(row)
    fireEvent.click(within(row).getByRole('button', { name: zh['inputs.save'] }))

    await vi.waitFor(() => { expect(screen.getByRole('status').textContent).toBe('the flow name is taken') })
    // The form stays open on the name that was not written.
    expect(within(row).getByRole('textbox', { name: zh['inputs.name'] })).toBeTruthy()
    expect(section.container.querySelector('[data-yxspec-input="own"]')).not.toBeNull()
  })

  it('reports a refused own-flow write the host answered without an Error', async () => {
    const section = view({ inputs: [own()], setOwnInput: () => Promise.reject('the host refused the name') })
    await screen.findByText('本项目流程')
    const row = ownRow(section.container)
    openOwnForm(row)
    fireEvent.click(within(row).getByRole('button', { name: zh['inputs.save'] }))
    await vi.waitFor(() => { expect(screen.getByRole('status').textContent).toBe('the host refused the name') })
  })

  it('keeps the candidates a document was chosen from when the re-read is refused', async () => {
    const listing: YxspecDocumentListing = {
      documents: [candidate('project/specification/hicar.doc')], searched: ['/projects/ws-1/project'], truncated: false,
    }
    let reads = 0
    const section = view({
      loadDocuments: () => { reads += 1; return reads === 1 ? Promise.resolve(listing) : Promise.reject(new Error('refused')) },
    })
    fireEvent.click(screen.getByRole('button', { name: zh['inputs.add'] }))
    await screen.findByText('hicar.doc')
    await vi.waitFor(() => { expect(reads).toBe(2) })
    await settle()

    // The last answer still describes the project, so the choice stays where the failure struck.
    expect(section.container.querySelectorAll('[data-yxspec-document]')).toHaveLength(1)
    expect(screen.queryByRole('status')).toBeNull()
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
