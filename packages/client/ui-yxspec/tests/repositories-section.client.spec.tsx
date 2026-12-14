// @vitest-environment jsdom
/**
 * The repositories section's own view: one row per directory the project spans — the first
 * marked as primary, since it is the session working directory — and the controls that add a
 * directory through the picker and drop one through the Workspace Controller.
 *
 * The rows are the project's own `roots`, read from the workspace snapshot, so these specs
 * drive both catalogues and assert that a control writes to the project rather than to a local
 * draft.
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceSnapshot, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { RepositoriesSection } from '../src/client/RepositoriesSection.tsx'
import type { RepositoriesSectionProps } from '../src/client/slots.ts'
import { zh } from '../src/client/locales.ts'

const t = makeTranslate(zh) as RepositoriesSectionProps['t']

afterEach(cleanup)

const sid = (id: string): SessionId => id as SessionId

/** One Session row, complete so a new required field breaks this fixture at compile time. */
function summary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: sid(id), displayTitle: id, running: false, blank: false, updatedAt: 0, retainedBy: {}, ...overrides,
  }
}

/** One project row with the directories it spans. */
function project(roots: readonly string[], sessionIds: readonly string[]): WorkspaceView {
  return {
    workspaceId: 'ws-1' as WorkspaceView['workspaceId'], roots, path: roots[0] ?? null, title: 'ivi',
    sessionIds: sessionIds.map(sid), createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

/** The catalogues the section resolves its project through, over one project and its sessions. */
function catalogues(roots: readonly string[], rows: readonly SessionSummary[]): {
  readonly workspaces: WorkspaceSnapshot
  readonly sessions: SessionListState
} {
  return {
    workspaces: {
      items: [project(roots, rows.filter(row => row.origin !== 'subagent').map(row => row.id))],
      archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null,
    },
    sessions: {
      ids: rows.map(row => row.id), byId: Object.fromEntries(rows.map(row => [row.id, row])),
      phase: 'ready', projectionsBySession: {},
    },
  }
}

/**
 * Render the section over the catalogues, with the commands it writes through.
 * @param roots - the directories the project spans.
 * @param rows - the Session list rows; the section resolves its project from them.
 * @param overrides - command overrides, so a spec can stage a refusal.
 */
function view(roots: readonly string[], rows: readonly SessionSummary[] = [summary('s1')], overrides: {
  addRepository?: RepositoriesSectionProps['addRepository']
  removeRepository?: RepositoriesSectionProps['removeRepository']
  pickDirectory?: RepositoriesSectionProps['pickDirectory']
  workingDirectory?: string | null
} = {}) {
  const catalog = catalogues(roots, rows)
  const added: { workspaceId: string; path: string }[] = []
  const removed: { workspaceId: string; path: string }[] = []
  const props = {
    sessionId: sid('s1'),
    useWorkspaces: bindSnapshotSelector({ getSnapshot: () => catalog.workspaces, subscribe: () => () => {} }),
    useSessions: bindSnapshotSelector({ getSnapshot: () => catalog.sessions, subscribe: () => () => {} }),
    useProjection: (key: string) => key === 'workingDirectory' ? overrides.workingDirectory ?? null : undefined,
    addRepository: overrides.addRepository ?? (async (workspaceId, path) => { added.push({ workspaceId, path }) }),
    removeRepository: overrides.removeRepository ?? (async (workspaceId, path) => { removed.push({ workspaceId, path }) }),
    pickDirectory: overrides.pickDirectory ?? (async () => '/work/second'),
    t,
  } as RepositoriesSectionProps
  return { view: render(<RepositoriesSection {...props} />), added, removed }
}

/** The path each rendered row carries. */
function rowPaths(container: HTMLElement): string[] {
  return [...container.querySelectorAll('[data-yxspec-repository]')]
    .map(row => row.getAttribute('data-yxspec-repository') ?? '')
}

describe('RepositoriesSection', () => {
  it('lists the project directories, marking the first as the primary root', () => {
    const { view: rendered } = view(['/work/ivi', '/work/libs'])
    const rows = [...rendered.container.querySelectorAll('[data-yxspec-repository]')]
    expect(rowPaths(rendered.container)).toEqual(['/work/ivi', '/work/libs'])
    expect(rows[0]?.textContent).toContain('/work/ivi')
    expect(rows[0]?.textContent).toContain(zh['repositories.primary'])
    expect(rows[1]?.textContent).not.toContain(zh['repositories.primary'])
    // The row parts are the page's own, so the page lays the rows out like every other section's.
    expect([...rows[0]!.children].map(part => part.getAttribute('data-row-part'))).toEqual(['body', 'trailing', 'menu'])
  })

  it('adds a directory the project does not hold yet, through the picker and the controller', async () => {
    const { view: rendered, added } = view(['/work/ivi'])
    fireEvent.click(screen.getByRole('button', { name: zh['repositories.add'] }))
    await waitFor(() => { expect(added).toEqual([{ workspaceId: 'ws-1', path: '/work/second' }]) })
    expect(rendered.container.querySelectorAll('[data-yxspec-repository]')).toHaveLength(1)
  })

  it('leaves the list alone when the pick is cancelled or names a directory the project already spans', async () => {
    // Neither is a failure and neither is a choice: a cancelled pick, and a directory the
    // project holds, both leave the list as the host has it without a write.
    const cancelled = view(['/work/ivi'], [summary('s1')], { pickDirectory: async () => undefined })
    fireEvent.click(within(cancelled.view.container).getByRole('button', { name: zh['repositories.add'] }))
    await waitFor(() => { expect(cancelled.added).toEqual([]) })

    const duplicate = view(['/work/ivi'], [summary('s1')], { pickDirectory: async () => '/work/ivi' })
    fireEvent.click(within(duplicate.view.container).getByRole('button', { name: zh['repositories.add'] }))
    await waitFor(() => { expect(duplicate.added).toEqual([]) })
  })

  it('drops one directory through the controller, leaving the others', async () => {
    const { view: rendered, removed } = view(['/work/ivi', '/work/libs'])
    const second = rendered.container.querySelector('[data-yxspec-repository="/work/libs"]') as HTMLElement
    fireEvent.click(within(second).getByRole('button', { name: zh['repositories.remove'].replace('{path}', '/work/libs') }))
    await waitFor(() => { expect(removed).toEqual([{ workspaceId: 'ws-1', path: '/work/libs' }]) })
    expect(rowPaths(rendered.container)).toEqual(['/work/ivi', '/work/libs'])
  })

  it('reports a refused write in place, with the host’s own words', async () => {
    const { view: rendered } = view(['/work/ivi'], [summary('s1')], {
      removeRepository: async () => { throw new Error('workspace: no such root') },
    })
    fireEvent.click(within(rendered.container.querySelector('[data-yxspec-repository="/work/ivi"]') as HTMLElement)
      .getByRole('button', { name: zh['repositories.remove'].replace('{path}', '/work/ivi') }))
    await waitFor(() => { expect(rendered.container.querySelector('[data-yxspec-repositories-failure]')?.textContent).toBe('workspace: no such root') })
  })

  it('reports a refused addition in place, keeping the directories the project already spans', async () => {
    const { view: rendered } = view(['/work/ivi'], [summary('s1')], {
      addRepository: async () => { throw new Error('workspace: the directory is not there') },
    })
    fireEvent.click(screen.getByRole('button', { name: zh['repositories.add'] }))

    await waitFor(() => {
      expect(rendered.container.querySelector('[data-yxspec-repositories-failure]')?.textContent)
        .toBe('workspace: the directory is not there')
    })
    // Nothing landed, so the rows are what the project held before the attempt.
    expect(rowPaths(rendered.container)).toEqual(['/work/ivi'])
  })

  it('keeps the add control for a project that spans no directory yet', () => {
    // Adding the first directory is what this section is for, so an empty list is a state it
    // acts on rather than one that hides the card.
    const { view: rendered } = view([])
    expect(rendered.container.querySelector('[data-yxspec-repository]')).toBeNull()
    expect(rendered.container.querySelector('[data-yxspec-repositories]')?.textContent).toContain(zh['repositories.empty'])
    expect(screen.getByRole('button', { name: zh['repositories.add'] })).toBeTruthy()
  })

  it('reads the project of a child conversation, which no project row lists', () => {
    const { view: rendered } = view(['/work/ivi'], [summary('root'), summary('child', { parentId: sid('root'), origin: 'subagent' })])
    expect(rowPaths(rendered.container)).toEqual(['/work/ivi'])
  })

  it('renders nothing when no project resolves', () => {
    // Two projects and a Session no row places: the section has nothing to act on, and the page
    // says the project has no settings rather than showing another project's rows.
    const catalog = catalogues(['/work/ivi'], [])
    const other = { ...catalog.workspaces.items[0]!, workspaceId: 'ws-2' as WorkspaceView['workspaceId'], roots: ['/work/other'], title: 'other' }
    const workspaces: WorkspaceSnapshot = { ...catalog.workspaces, items: [...catalog.workspaces.items, other] }
    const sessions: SessionListState = {
      ...catalog.sessions, ids: [sid('free')], byId: { [sid('free')]: summary('free') },
    }
    const props = {
      sessionId: sid('free'),
      useWorkspaces: bindSnapshotSelector({ getSnapshot: () => workspaces, subscribe: () => () => {} }),
      useSessions: bindSnapshotSelector({ getSnapshot: () => sessions, subscribe: () => () => {} }),
      useProjection: () => null,
      addRepository: async () => {}, removeRepository: async () => {}, pickDirectory: async () => undefined, t,
    } as RepositoriesSectionProps
    const rendered = render(<RepositoriesSection {...props} />)
    expect(rendered.container.innerHTML).toBe('')
  })
})
