// @vitest-environment jsdom
/**
 * The Environment page's roster: one row per input document a project performs its process
 * against, and the process of the row an operator opens.
 *
 * A page that drew one process could only describe one document, so what these specs pin is the
 * pairing: a row's dialog reads that input's own tree, and starting work opens the Session its
 * instance is registered as — never the project's own root.
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { YxspecInputView, YxspecStatusValue } from '@deepseek-ai/dsh-yxspec-api/types'
import { ProcessList } from '../src/client/ProcessList.tsx'
import type { ProcessListProps } from '../src/client/slots.ts'
import { zh } from '../src/client/locales.ts'
import { standardProps } from './standard-props.ts'

const t = makeTranslate(zh) as ProcessListProps['t']
afterEach(cleanup)

const sid = (id: string): SessionId => id as SessionId

/** One input row, complete so a new required field breaks this fixture at compile time. */
function input(overrides: Partial<YxspecInputView> = {}): YxspecInputView {
  return {
    id: 'hicar', title: 'HiCar 规范', document: 'project/specification/hicar.doc',
    tree: '/projects/ws-1/specs/hicar', treeReady: true, stages: 2, completedStages: 1,
    complete: false, missing: [], ...overrides,
  }
}

/** The process state one input's tree answers with. */
function status(root: string): YxspecStatusValue {
  return {
    identity: { specId: 'a', projectName: 'b', customer: 'c', productType: 'd' },
    root,
    stages: [{
      id: 'swe-arch', title: '软件架构设计', aspice: 'SWE.2', group: 'design', landed: false,
      missing: [], completedSteps: 1,
      steps: [{
        id: 'mapping', cell: '01.md', title: '映射', frozen: false,
        consumes: [], produces: [], hasGateScript: false,
      }],
    }],
    domains: [], tracks: [],
  }
}

/**
 * The project's own process, with a stage the caller asked no landing status for.
 *
 * A stage the host reports without `missing` is one whose status nobody asked about, which is the
 * arm the own row's missing list leaves out rather than one it reads as empty.
 * @param root - the tree the process was read from.
 * @returns the state the own row is built from.
 */
function ownStatus(root: string): YxspecStatusValue {
  const base = status(root)
  return { ...base, stages: base.stages.map(({ id, title, aspice, group, steps }) => ({ id, title, aspice, group, steps })) }
}

const SESSIONS: SessionListState = {
  ids: [sid('s1')],
  byId: { [sid('s1')]: { id: sid('s1'), displayTitle: 's1', running: false, blank: false, updatedAt: 0, retainedBy: { mainView: 1 } } as never },
  phase: 'ready',
  projectionsBySession: {},
}
const WORKSPACES: WorkspaceSnapshot = {
  items: [{
    workspaceId: 'ws-1' as never, roots: ['/projects/ws-1'], path: '/projects/ws-1', title: 'ivi',
    sessionIds: [sid('s1')], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  }],
  archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null,
}
const useSessions = bindSnapshotSelector({ getSnapshot: () => SESSIONS, subscribe: () => () => {} })
const useWorkspaces = bindSnapshotSelector({ getSnapshot: () => WORKSPACES, subscribe: () => () => {} })
const useProjection = (key: string): string | null | undefined => key === 'workingDirectory' ? '/projects/ws-1' : undefined
// The catalogues of a deployment that places the Conversation in no project: the page then has
// no roster to read and no process to show. Held as values rather than composed per read, because
// a selector that answers a fresh object every time re-renders its reader forever.
const UNPLACED_SESSIONS: SessionListState = { ...SESSIONS, ids: [], byId: {} }
const UNPLACED_WORKSPACES: WorkspaceSnapshot = { ...WORKSPACES, items: [] }
const NO_SESSIONS = bindSnapshotSelector({ getSnapshot: () => UNPLACED_SESSIONS, subscribe: () => () => {} })
const NO_WORKSPACES = bindSnapshotSelector({ getSnapshot: () => UNPLACED_WORKSPACES, subscribe: () => () => {} })

/** Render the roster with its loaders and the panel's own seats scripted. */
function view(options: {
  inputs?: readonly YxspecInputView[]
  loadInputs?: ProcessListProps['loadInputs']
  load?: ProcessListProps['load']
  unplaced?: boolean
} = {}) {
  const startInstanceSession = vi.fn(() => Promise.resolve())
  const loadInputStatus = vi.fn((_workspaceId: string | undefined, id: string) => Promise.resolve(status(`/projects/ws-1/specs/${id}`)))
  const load = vi.fn(options.load ?? (() => Promise.resolve(status('/projects/ws-1'))))
  const loadInputs = vi.fn(options.loadInputs ?? (() => Promise.resolve([...(options.inputs ?? [input()])])))
  const props: ProcessListProps = {
    ...standardProps,
    sessionId: sid('s1'),
    loadInputs,
    loadDocuments: () => Promise.resolve({
      documents: [{ path: 'project/specification/hicar.doc', title: 'hicar', size: 10, rootIndex: 0 }],
      searched: ['/projects/ws-1/project'], truncated: false,
    }),
    loadInputStatus,
    startInstanceSession,
    load,
    loadItems: () => Promise.resolve([]),
    adoptItem: vi.fn(), collectItem: vi.fn(), unadoptItem: vi.fn(),
    loadMetadataRequest: vi.fn(), conformMetadata: vi.fn(),
    proposeStep: () => false, showChat: () => {},
    t,
    useSessions: options.unplaced === true ? NO_SESSIONS : useSessions,
    useWorkspaces: options.unplaced === true ? NO_WORKSPACES : useWorkspaces,
    useProjection: options.unplaced === true ? () => undefined : useProjection,
  } satisfies ProcessListProps
  return { section: render(<ProcessList {...props} />), startInstanceSession, loadInputStatus, load, loadInputs }
}

describe('ProcessList', () => {
  it('lists the inputs with the progress each one\'s tree reached', async () => {
    const { section } = view({ inputs: [input({ own: true }), input({ id: 'platform', title: '平台规范', treeReady: false })] })
    await screen.findByText('HiCar 规范')
    expect(screen.getByText(zh['inputs.progress'].replace('{done}', '1').replace('{total}', '2'))).toBeTruthy()
    expect(screen.getByText(zh['inputs.notStarted'])).toBeTruthy()
    // The page draws the roster as the host reports it, with the project's own flow marked in
    // it: no row is added beside the entries, so no input appears twice.
    expect(section.container.querySelectorAll('[data-yxspec-process-row]')).toHaveLength(2)
  })

  it('says the project performs no process yet rather than showing an empty column', async () => {
    view({ inputs: [] })
    await screen.findByText(zh['inputs.none'])
  })

  it('opens the process of the row that was clicked, read from that input\'s own tree', async () => {
    const { loadInputStatus } = view({ inputs: [input({ id: 'platform', title: '平台规范' })] })
    fireEvent.click(await screen.findByText('平台规范'))
    const dialog = await screen.findByRole('dialog', { name: '平台规范' })
    expect(dialog.textContent).toContain('project/specification/hicar.doc')
    // The scroll region is the body, so the title and the document path above it stay put: a
    // class on the content column would carry both away as the operator reads down the stages.
    const scroll = screen.getByText('project/specification/hicar.doc').nextElementSibling
    expect(scroll?.className).toContain('missingScroll')
    expect(scroll?.contains(screen.getByText('project/specification/hicar.doc'))).toBe(false)
    await vi.waitFor(() => { expect(loadInputStatus).toHaveBeenCalledWith('ws-1', 'platform', undefined) })
  })

  it('starts work on the opened input, which is the Session its instance is registered as', async () => {
    const { startInstanceSession } = view()
    fireEvent.click(await screen.findByText('HiCar 规范'))
    await screen.findByRole('dialog', { name: 'HiCar 规范' })
    fireEvent.click(screen.getByRole('button', { name: zh['process.start'] }))
    expect(startInstanceSession).toHaveBeenCalledWith(expect.objectContaining({ id: 'hicar', tree: '/projects/ws-1/specs/hicar' }))
  })

  it('reads the project\'s own tree for the row that stands for it, not an input\'s', async () => {
    // The roster holds no own entry here, so the row above the host's inputs is the project's own
    // tree — and its dialog asks the project's loader, which is what makes the panel that process.
    const { load, loadInputStatus } = view({ load: () => Promise.resolve(ownStatus('/projects/ws-1')) })
    fireEvent.click(await screen.findByText(zh['inputs.own']))

    await screen.findByRole('dialog', { name: zh['inputs.own'] })
    // A second read of the project: the mount's, and the dialog's own for the same tree.
    await vi.waitFor(() => { expect(load).toHaveBeenCalledTimes(2) })
    expect(loadInputStatus).not.toHaveBeenCalled()
  })

  it('closes the dialog and leaves the roster where it was', async () => {
    const section = view()
    fireEvent.click(await screen.findByText('HiCar 规范'))
    await screen.findByRole('dialog', { name: 'HiCar 规范' })
    fireEvent.click(screen.getByRole('button', { name: zh['process.close'] }))

    await vi.waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
    expect(section.section.container.querySelectorAll('[data-yxspec-process-row]')).toHaveLength(2)
  })

  it('shows no row when the project places the conversation in nothing', async () => {
    const { section, load, loadInputs } = view({ unplaced: true })
    expect(section.container.innerHTML).toBe('')
    // No project means no roster to read and no process to ask for.
    expect(load).not.toHaveBeenCalled()
    expect(loadInputs).not.toHaveBeenCalled()
  })

  it('says the project performs no process when both reads are refused', async () => {
    // An absent process service is a state these surfaces render, not a failure: the page keeps
    // its own line rather than showing a roster it could not read.
    view({
      loadInputs: () => Promise.reject(new Error('the process namespace is not mounted')),
      load: () => Promise.reject(new Error('the process namespace is not mounted')),
    })
    await screen.findByText(zh['inputs.none'])
  })
})
