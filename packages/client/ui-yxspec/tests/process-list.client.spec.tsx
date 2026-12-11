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

/** Render the roster with its loaders and the panel's own seats scripted. */
function view(options: { inputs?: readonly YxspecInputView[] } = {}) {
  const startInstanceSession = vi.fn(() => Promise.resolve())
  const loadInputStatus = vi.fn((_workspaceId: string | undefined, id: string) => Promise.resolve(status(`/projects/ws-1/specs/${id}`)))
  const props = {
    sessionId: 's1',
    loadInputs: () => Promise.resolve([...(options.inputs ?? [input()])]),
    loadDocuments: () => Promise.resolve({
      documents: [{ path: 'project/specification/hicar.doc', title: 'hicar', size: 10 }],
      searched: ['/projects/ws-1/project'], truncated: false,
    }),
    loadInputStatus,
    startInstanceSession,
    load: () => Promise.resolve(status('/projects/ws-1')),
    loadItems: () => Promise.resolve([]),
    adoptItem: vi.fn(), collectItem: vi.fn(), unadoptItem: vi.fn(),
    loadMetadataRequest: vi.fn(), conformMetadata: vi.fn(),
    proposeStep: () => false, showChat: () => {},
    t, useSessions, useWorkspaces, useProjection,
  } as unknown as ProcessListProps
  return { section: render(<ProcessList {...props} />), startInstanceSession, loadInputStatus }
}

describe('ProcessList', () => {
  it('lists the inputs with the progress each one\'s tree reached', async () => {
    const { section } = view({ inputs: [input(), input({ id: 'platform', title: '平台规范', treeReady: false })] })
    await screen.findByText('HiCar 规范')
    expect(screen.getByText(zh['inputs.progress'].replace('{done}', '1').replace('{total}', '2'))).toBeTruthy()
    expect(screen.getByText(zh['inputs.notStarted'])).toBeTruthy()
    // The project's own tree is the first row, always: its products are the ones an existing
    // run landed, and a roster of declared inputs alone would hide them.
    expect(section.container.querySelectorAll('[data-yxspec-process-row]')).toHaveLength(3)
    expect(section.container.querySelector('[data-yxspec-process-row]')?.textContent).toContain('hicar')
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
    await vi.waitFor(() => { expect(loadInputStatus).toHaveBeenCalledWith('ws-1', 'platform', undefined) })
  })

  it('starts work on the opened input, which is the Session its instance is registered as', async () => {
    const { startInstanceSession } = view()
    fireEvent.click(await screen.findByText('HiCar 规范'))
    await screen.findByRole('dialog', { name: 'HiCar 规范' })
    fireEvent.click(screen.getByRole('button', { name: zh['process.start'] }))
    expect(startInstanceSession).toHaveBeenCalledWith(expect.objectContaining({ id: 'hicar', tree: '/projects/ws-1/specs/hicar' }))
  })
})
