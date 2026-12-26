// @vitest-environment jsdom
/**
 * The repositories section's own view: one row per directory the project spans — the first
 * marked as primary, since it is the session working directory — and the controls that add a
 * directory through the picker and drop one through the Workspace Controller.
 *
 * The rows are the project's own `roots`, read from the workspace snapshot the dialog names,
 * so these specs drive the snapshot and assert that a control writes to the project rather than
 * to a local draft.
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { WorkspaceSnapshot, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { RepositoriesSection } from '../src/client/RepositoriesSection.tsx'
import type { RepositoriesSectionProps } from '../src/client/slots.ts'
import { zh } from '../src/client/locales.ts'

const t = makeTranslate(zh) as RepositoriesSectionProps['t']

afterEach(cleanup)

/** One project row with the directories it spans. */
function project(id: string, roots: readonly string[], title = id): WorkspaceView {
  return {
    workspaceId: id as WorkspaceView['workspaceId'], roots, path: roots[0] ?? null, title,
    sessionIds: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

/** A ready Workspace catalogue over the given projects. */
function workspaceSnapshot(projects: readonly WorkspaceView[]): WorkspaceSnapshot {
  return {
    items: projects, archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null,
  }
}

/**
 * Render the section over one project's roots, with the commands it writes through.
 * @param roots - the directories the project spans.
 * @param overrides - command overrides and the optional Workspace list, so a spec can stage a
 *   refusal or another project.
 */
function view(roots: readonly string[], overrides: {
  addRepository?: RepositoriesSectionProps['addRepository']
  removeRepository?: RepositoriesSectionProps['removeRepository']
  pickDirectory?: RepositoriesSectionProps['pickDirectory']
  workspaces?: WorkspaceSnapshot
  workspaceId?: string
} = {}) {
  const added: { workspaceId: string; path: string }[] = []
  const removed: { workspaceId: string; path: string }[] = []
  const catalog = overrides.workspaces ?? workspaceSnapshot([project('ws-1', roots, 'ivi')])
  const props = {
    workspaceId: overrides.workspaceId ?? 'ws-1',
    useWorkspaces: bindSnapshotSelector({ getSnapshot: () => catalog, subscribe: () => () => {} }),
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
    // The row parts are the page's own, so the modal lays the rows out like every other section's.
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
    const cancelled = view(['/work/ivi'], { pickDirectory: async () => undefined })
    fireEvent.click(within(cancelled.view.container).getByRole('button', { name: zh['repositories.add'] }))
    await waitFor(() => { expect(cancelled.added).toEqual([]) })

    const duplicate = view(['/work/ivi'], { pickDirectory: async () => '/work/ivi' })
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
    const { view: rendered } = view(['/work/ivi'], {
      removeRepository: async () => { throw new Error('workspace: no such root') },
    })
    fireEvent.click(within(rendered.container.querySelector('[data-yxspec-repository="/work/ivi"]') as HTMLElement)
      .getByRole('button', { name: zh['repositories.remove'].replace('{path}', '/work/ivi') }))
    await waitFor(() => { expect(rendered.container.querySelector('[data-yxspec-repositories-failure]')?.textContent).toBe('workspace: no such root') })
  })

  it('reports a refused addition in place, keeping the directories the project already spans', async () => {
    const { view: rendered } = view(['/work/ivi'], {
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

  it('reads the project the dialog names when the catalogue holds several', () => {
    const workspaces = workspaceSnapshot([
      project('ws-1', ['/work/ivi'], 'ivi'),
      project('ws-2', ['/work/other'], 'other'),
    ])
    const { view: rendered } = view([], { workspaces, workspaceId: 'ws-2' })
    expect(rowPaths(rendered.container)).toEqual(['/work/other'])
  })

  it('shows no roots and keeps the add control when the catalogue does not list the project', () => {
    const { view: rendered } = view([], { workspaces: workspaceSnapshot([]), workspaceId: 'ws-gone' })
    expect(rowPaths(rendered.container)).toEqual([])
    expect(rendered.container.querySelector('[data-yxspec-repositories]')?.textContent).toContain(zh['repositories.empty'])
    expect(screen.getByRole('button', { name: zh['repositories.add'] })).toBeTruthy()
  })
})
