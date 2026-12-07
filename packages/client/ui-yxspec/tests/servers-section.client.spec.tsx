// @vitest-environment jsdom
/**
 * The build-server section's own view: one card per declaration the project holds, each with the
 * state its last test concluded, the destination it compiles at, and the control that tests it
 * again.
 *
 * The state is the host's — a test is a write on the declaration, and the section reads the list
 * back afterwards rather than holding an answer of its own — so these specs drive it through the
 * `loadServers`/`probeServer` seats and assert on what the next read answers.
 */

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceSnapshot, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { YxspecRemoteProbe, YxspecRemoteServerView } from '@deepseek-ai/dsh-yxspec-api/types'
import { ServersSection } from '../src/client/ServersSection.tsx'
import type { ServersSectionProps } from '../src/client/slots.ts'
import { zh } from '../src/client/locales.ts'

const t = makeTranslate(zh) as ServersSectionProps['t']

afterEach(cleanup)

/** One declared server, with whatever its last probe concluded. */
function server(overrides: Partial<YxspecRemoteServerView> = {}): YxspecRemoteServerView {
  return {
    serverId: 'build-1',
    title: 'Build farm',
    destination: 'ci@farm',
    projectDirectory: '/srv/aosp',
    transport: 'ssh',
    recipeIds: ['ninja-full'],
    declaredAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

const sid = (id: string): SessionId => id as SessionId

/** One Session row, complete so a new required field breaks this fixture at compile time. */
function summary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: sid(id), displayTitle: id, running: false, blank: false, updatedAt: 0, retainedBy: {}, ...overrides,
  }
}

/** One project row, complete for the same reason. */
function project(id: string, sessionIds: readonly string[], title: string): WorkspaceView {
  return {
    workspaceId: id as WorkspaceView['workspaceId'], roots: [`/projects/${id}`], path: `/projects/${id}`,
    title, sessionIds: sessionIds.map(sid), createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

/** A ready catalogue naming one main-view session, which is the project the section resolves. */
const SESSIONS: SessionListState = {
  ids: [sid('s1')],
  byId: { [sid('s1')]: summary('s1', { retainedBy: { mainView: 1 } }) },
  phase: 'ready',
  projectionsBySession: {},
}
const WORKSPACES: WorkspaceSnapshot = {
  items: [project('ws-1', ['s1'], 'ivi')],
  archivedSessionIds: [],
  pinnedSessionIds: [],
  state: 'idle',
  phase: 'ready',
  error: null,
}

/** The two catalogue hooks the section resolves its project through. */
const useSessions = bindSnapshotSelector({ getSnapshot: () => SESSIONS, subscribe: () => () => {} })
const useWorkspaces = bindSnapshotSelector({ getSnapshot: () => WORKSPACES, subscribe: () => () => {} })

/** The working-directory projection seat; this project's Session is one the project lists. */
const useProjection = (key: string): string | null | undefined => key === 'workingDirectory' ? '/projects/ws-1' : undefined

/**
 * Render the section with one list answer and one probe answer.
 *
 * The catalogues are supplied because the section resolves the project for itself, the way the
 * skeleton's global and session standard props deliver them.
 */
function view(options: {
  servers?: readonly YxspecRemoteServerView[]
  loadServers?: ServersSectionProps['loadServers']
  probeServer?: ServersSectionProps['probeServer']
  probing?: (workspaceId: string, serverId: string) => void
} = {}) {
  const loadServers = options.loadServers ?? (() => Promise.resolve([...(options.servers ?? [])]))
  const probeServer = options.probeServer ?? (async (workspaceId: string, serverId: string) => {
    options.probing?.(workspaceId, serverId)
    return { serverId, reachable: true, platform: 'Linux' } satisfies YxspecRemoteProbe
  })
  const props = {
    sessionId: 's1', loadServers, probeServer, t, useSessions, useWorkspaces, useProjection, showChat: () => {},
  } as ServersSectionProps
  return render(<ServersSection {...props} />)
}

describe('ServersSection', () => {
  it('lists the declared servers with what their last probe concluded', async () => {
    const section = view({
      servers: [
        server({ lastProbeAt: '2026-02-03T04:05:06.000Z', lastPlatform: 'Linux' }),
        server({ serverId: 'build-2', title: 'Spare', lastProbeAt: '2026-02-03T04:05:06.000Z', lastProbeError: 'Connection refused' }),
        server({ serverId: 'build-3', title: 'Untested' }),
      ],
    })

    // The three states, in the order an operator reads them: reachable, failed with the host's own
    // words, and never tried. Each is a dot — green, red, grey — and the failure is the one that
    // also shows the line behind it.
    await vi.waitFor(() => { expect(screen.getByText('Build farm')).toBeTruthy() })
    const rows = [...section.container.querySelectorAll('[data-yxspec-server]')]
    expect(rows.map(row => row.querySelector('[data-state]')?.getAttribute('data-state')))
      .toEqual(['done', 'error', 'idle'])
    expect(screen.getByText(zh['server.reachableOn'].replace('{platform}', 'Linux'))).toBeTruthy()
    expect(screen.getByText(zh['server.unreachable'].replace('{error}', 'Connection refused'))).toBeTruthy()
    expect(screen.getByText(zh['server.neverProbed'])).toBeTruthy()
    expect(rows).toHaveLength(3)
  })

  it('keeps a failed test’s reason out of the card and behind a question mark', async () => {
    const reason = 'subprocess-local: Windows Job runner exited with exit code 3221225794 before proving its managed range empty'
    const section = view({ servers: [server({ lastProbeError: reason, lastProbeAt: '2026-02-03T04:05:06.000Z' })] })
    await vi.waitFor(() => { expect(section.container.querySelector('[data-yxspec-server]')).toBeTruthy() })
    // The card shows a control, not the message: a host failure the size of a
    // paragraph would otherwise decide the card's shape. The words stay for
    // assistive technology, which reads them from the dot's hidden label.
    const card = section.container.querySelector('[data-yxspec-server]')!
    const carriers = [...card.querySelectorAll('*')]
      .filter(node => node.children.length === 0 && node.textContent?.includes(reason))
    expect(carriers).not.toHaveLength(0)
    expect(carriers.every(node => [...node.classList].some(name => name.includes('visuallyHidden')))).toBe(true)
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(card.querySelector('[data-yxspec-server-detail]')!)
    const dialog = await screen.findByRole('dialog', { name: zh['server.detailTitle'] })
    expect(dialog.textContent).toContain(reason)
    fireEvent.click(within(dialog).getByRole('button', { name: zh['server.detailClose'] }))
    await vi.waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
  })

  it('offers no failure control while a test concluded or was never run', async () => {
    const section = view({
      servers: [server({ lastProbeAt: '2026-02-03T04:05:06.000Z', lastPlatform: 'Linux' }), server({ serverId: 'build-3' })],
    })
    await vi.waitFor(() => { expect(section.container.querySelector('[data-yxspec-server]')).toBeTruthy() })
    expect(section.container.querySelectorAll('[data-yxspec-server-detail]')).toHaveLength(0)
  })

  it('draws each declared server as one card of its list, with its destination and its test control', async () => {
    const section = view({ servers: [server({ title: 'Build farm' })] })
    await vi.waitFor(() => { expect(section.container.querySelector('[data-yxspec-server]')).toBeTruthy() })
    const list = section.container.querySelector('[data-yxspec-servers]')
    // The page's own card carries the title; the list is the cards themselves.
    expect(list?.tagName).toBe('UL')
    const card = section.container.querySelector('[data-yxspec-server]')!
    expect(card.tagName).toBe('LI')
    expect([...card.classList].some(name => name.includes('flowCard'))).toBe(true)
    expect(card.querySelector('[data-state]')).not.toBeNull()
    // The destination is the card's own line, not a tooltip only.
    expect(card.textContent).toContain('ci@farm')
    // The state shares the first line with the name — it is that line's end — and
    // the test control is the card's last element, in the action row.
    const head = card.querySelector('[data-state]')!.parentElement!.parentElement
    expect(head?.textContent).toContain('Build farm')
    expect(head?.textContent).toContain(zh['server.neverProbed'])
    const actions = card.lastElementChild
    expect([...actions!.querySelectorAll('button')].map(button => button.textContent)).toEqual([zh['server.probe']])
  })

  it('reports a connection whose probe named no platform as connected all the same', async () => {
    // The platform is a detail of a success rather than a state of its own: a host that answered
    // without one is reachable, and the row must not read as untested for the missing detail.
    const section = view({ servers: [server({ lastProbeAt: '2026-02-03T04:05:06.000Z' })] })

    await vi.waitFor(() => { expect(screen.getByText('Build farm')).toBeTruthy() })
    expect(section.container.querySelector('[data-yxspec-server] [data-state]')?.getAttribute('data-state')).toBe('done')
    expect(screen.getByText(zh['server.reachable'])).toBeTruthy()
  })

  it('renders nothing for a project that declared none', async () => {
    const section = view()
    await vi.waitFor(() => { expect(section.container.innerHTML).toBe('') })
  })

  it('reads a refusal to list servers as having none, not as a broken page', async () => {
    // The build-server namespace is optional: a deployment without it shows no servers rather
    // than a failure the project does not have.
    const section = view({ loadServers: () => Promise.reject(new Error('no namespace')) })
    await vi.waitFor(() => { expect(section.container.innerHTML).toBe('') })
  })

  it('tests one server on demand and re-reads the list afterwards', async () => {
    const asked: { workspaceId: string; serverId: string }[] = []
    let reads = 0
    view({
      servers: [server()],
      loadServers: () => { reads += 1; return Promise.resolve([server()]) },
      probing: (workspaceId, serverId) => { asked.push({ workspaceId, serverId }) },
    })
    await vi.waitFor(() => { expect(screen.getByText('Build farm')).toBeTruthy() })

    fireEvent.click(screen.getByRole('button', { name: zh['server.probe'] }))

    // The write lives on the declaration, so the answer is read back rather than held: two reads,
    // one the mount and one after the probe.
    await vi.waitFor(() => { expect(asked).toEqual([{ workspaceId: 'ws-1', serverId: 'build-1' }]) })
    expect(reads).toBe(2)
  })

  it('keeps the last recorded state when the test itself is refused', async () => {
    const section = view({
      servers: [server({ lastProbeAt: '2026-02-03T04:05:06.000Z', lastPlatform: 'Linux' })],
      probeServer: () => Promise.reject(new Error('the build-server namespace is not mounted')),
    })
    await vi.waitFor(() => { expect(screen.getByText('Build farm')).toBeTruthy() })

    fireEvent.click(screen.getByRole('button', { name: zh['server.probe'] }))

    // A refused call is not a verdict about the host, and this section owns no notice surface.
    await vi.waitFor(() => {
      expect(section.container.querySelectorAll('[data-yxspec-server]')).toHaveLength(1)
    })
    expect(screen.getByText(zh['server.reachableOn'].replace('{platform}', 'Linux'))).toBeTruthy()
  })
})
