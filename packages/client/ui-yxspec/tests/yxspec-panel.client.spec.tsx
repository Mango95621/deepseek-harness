// @vitest-environment jsdom
/**
 * The process section's own view: an unavailable-service notice, the loading placeholder,
 * and the stage rows with each stage's landing status.
 *
 * The section owns no process state — it reads once on mount and a stale read is corrected
 * by the next mount — so these specs drive it through its `load` seat rather than through a
 * subscription, and they pin the three things the section decides: which of the three shapes
 * it renders, how a stage's landing status becomes its tone, and how a frozen-step count is
 * appended to the step count. The project's build servers are another section's view, with
 * their own suite.
 */

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceSnapshot, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  YxspecItemView,
  YxspecMetadataRequestView,
  YxspecStatusValue,
  YxspecStageView,
} from '@deepseek-ai/dsh-yxspec-api/types'
import { StageMissing } from '../src/client/StageMissing.tsx'
import { YxspecSection } from '../src/client/YxspecPanel.tsx'
import type { YxspecSectionProps } from '../src/client/slots.ts'
import { zh } from '../src/client/locales.ts'

const t = makeTranslate(zh) as YxspecSectionProps['t']

afterEach(cleanup)

function stage(overrides: Partial<YxspecStageView> = {}): YxspecStageView {
  return {
    id: 'sys',
    title: 'System requirements',
    aspice: 'SYS.2',
    group: 'system',
    steps: [],
    ...overrides,
  }
}

function status(stages: readonly YxspecStageView[]): YxspecStatusValue {
  return {
    identity: { specId: 'ivi-hmi', projectName: 'ivi', customer: 'acme', productType: 'mpu' },
    root: '/work',
    stages: [...stages],
    domains: [],
    tracks: [],
  }
}

function step(id: string, frozen = false): YxspecStageView['steps'][number] {
  return { id, cell: `${id}.md`, title: id, frozen, consumes: [], produces: [], hasGateScript: false }
}

const sid = (id: string): SessionId => id as SessionId

/**
 * One Session row, complete so a new required field breaks this fixture at compile time.
 * @param id - the Session identity.
 * @param updatedAt - the row's update stamp, which the section follows to re-read.
 * @returns the row the catalogue holds.
 */
function summary(id: string, updatedAt: number): SessionSummary {
  return {
    id: sid(id), displayTitle: id, running: false, blank: false, updatedAt, retainedBy: { mainView: 1 },
  }
}

/** A ready catalogue naming one main-view session, which is the project the section resolves. */
function sessions(updatedAt: number): SessionListState {
  return { ids: [sid('s1')], byId: { [sid('s1')]: summary('s1', updatedAt) }, phase: 'ready', projectionsBySession: {} }
}

const SESSIONS: SessionListState = sessions(0)
const WORKSPACES: WorkspaceSnapshot = {
  items: [{
    workspaceId: 'ws-1' as WorkspaceView['workspaceId'], roots: ['/work'], path: '/work', title: 'ivi',
    sessionIds: [sid('s1')], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  }],
  archivedSessionIds: [],
  pinnedSessionIds: [],
  state: 'idle',
  phase: 'ready',
  error: null,
}

/**
 * Render the section with one loader outcome and one information-item answer.
 *
 * The catalogues are supplied because the section resolves the project for itself, the way the
 * skeleton's global and session standard props deliver them.
 */
function view(load: YxspecSectionProps['load'], options: {
  items?: readonly YxspecItemView[]
  documents?: readonly string[]
  loadItems?: YxspecSectionProps['loadItems']
  loadDocuments?: YxspecSectionProps['loadDocuments']
  adoptItem?: YxspecSectionProps['adoptItem']
  collectItem?: YxspecSectionProps['collectItem']
  unadoptItem?: YxspecSectionProps['unadoptItem']
  loadMetadataRequest?: YxspecSectionProps['loadMetadataRequest']
  conformMetadata?: YxspecSectionProps['conformMetadata']
  proposeStep?: YxspecSectionProps['proposeStep']
  showChat?: YxspecSectionProps['showChat']
  useSessions?: YxspecSectionProps['useSessions']
} = {}) {
  const loadItems = options.loadItems ?? (() => Promise.resolve([...(options.items ?? [])]))
  const write = (next: readonly YxspecItemView[]) => async () => [...next]
  const props = {
    sessionId: 's1', load, loadItems, t,
    // The documents a local adoption is chosen from, as the host enumerates them for the project.
    loadDocuments: options.loadDocuments ?? (() => Promise.resolve({
      documents: (options.documents ?? ['project/specification/sw-srs.docx'])
        .map(path => ({ path, title: path, size: 10, rootIndex: 0 })),
      searched: ['/work/project'],
      truncated: false,
    })),
    // The writes default to answering with the report they were handed, so a spec asserting on a
    // refreshed render says which report it expects rather than waiting for a second read.
    adoptItem: options.adoptItem ?? write(options.items ?? []),
    collectItem: options.collectItem ?? write(options.items ?? []),
    unadoptItem: options.unadoptItem ?? write(options.items ?? []),
    loadMetadataRequest: options.loadMetadataRequest ?? (async () => METADATA_REQUEST),
    conformMetadata: options.conformMetadata ?? write(options.items ?? []),
    proposeStep: options.proposeStep ?? (() => true),
    showChat: options.showChat ?? (() => {}),
    useWorkspaces: <S,>(select: (value: WorkspaceSnapshot) => S): S => select(WORKSPACES),
    useSessions: options.useSessions ?? (<S,>(select: (value: SessionListState) => S): S => select(SESSIONS)),
    useProjection: () => null,
  } as YxspecSectionProps
  return render(<YxspecSection {...props} />)
}

/** The loader that resolves the given value; never refuses. */
function resolving(value: YxspecStatusValue | undefined): YxspecSectionProps['load'] {
  return () => Promise.resolve(value)
}

describe('YxspecSection', () => {
  it('shows the loading placeholder until the first read answers', () => {
    const pending = view(resolving(undefined))
    expect(pending.container.querySelector('[data-yxspec-loading]')).toBeTruthy()
    expect(pending.container.querySelector('[data-yxspec-empty]')).toBeNull()
  })

  it('reports an unmounted service as unavailable rather than as an error', async () => {
    // A deployment without the host plugin resolves to `undefined`; the section must read as
    // a quiet notice, because a partially deployed host is not a broken one.
    const section = view(resolving(undefined))
    await vi.waitFor(() => { expect(section.container.querySelector('[data-yxspec-empty]')).toBeTruthy() })
    expect(screen.getByText(zh.empty)).toBeTruthy()
  })

  it('reports a refused read the same way as an absent service', async () => {
    const section = view(() => Promise.reject(new Error('gateway unreachable')))
    await vi.waitFor(() => { expect(section.container.querySelector('[data-yxspec-empty]')).toBeTruthy() })
    expect(screen.getByText(zh.empty)).toBeTruthy()
  })

  it('ignores an answer that lands after unmount', async () => {
    let settle: (value: YxspecStatusValue) => void = () => {}
    const section = view(() => new Promise<YxspecStatusValue>((resolve) => { settle = resolve }))
    const error = vi.spyOn(console, 'error')
    section.unmount()
    settle(status([]))
    await Promise.resolve()
    expect(error).not.toHaveBeenCalled()
    error.mockRestore()
  })

  it('ignores a refusal that lands after unmount', async () => {
    // The rejection arm carries the same guard as the resolution arm: a section torn down while
    // its read was in flight must not set state on a tree React has already released.
    let refuse: (reason: unknown) => void = () => {}
    const section = view(() => new Promise<YxspecStatusValue>((_resolve, reject) => { refuse = reject }))
    const error = vi.spyOn(console, 'error')
    section.unmount()
    refuse(new Error('gateway unreachable'))
    await Promise.resolve()
    expect(error).not.toHaveBeenCalled()
    error.mockRestore()
  })

  it('draws the declared identity and one row per stage', async () => {
    const section = view(resolving(status([
      stage({ id: 'a', aspice: 'SYS.2', title: 'System', steps: [step('one')] }),
      stage({ id: 'b', aspice: 'SWE.1', title: 'Software', steps: [] }),
    ])))
    // The loading placeholder is also a `.yxspec-panel`, so the wait keys on the identity
    // block that only the loaded shape draws.
    await vi.waitFor(() => { expect(section.container.querySelector('[data-yxspec-identity]')).toBeTruthy() })
    const identity = section.container.querySelector('[data-yxspec-identity]')
    expect(identity?.textContent).toContain(zh['identity.specId'])
    expect(identity?.textContent).toContain('ivi-hmi')
    expect(identity?.textContent).toContain('acme')
    expect(section.container.querySelectorAll('[data-yxspec-stage]')).toHaveLength(2)
    const drawn = section.container.querySelector('[data-yxspec-stage]')
    expect(drawn?.textContent).toContain('SYS.2')
    expect(drawn?.textContent).toContain('System')
  })

  it.each([
    ['landed', stage({ landed: true }), 'ok', zh['section.landed']],
    ['missing inputs', stage({ landed: false, missing: ['a', 'b'] }), 'missing', '缺 2 项'],
    // No override at all, not `landed: undefined`: an absent property is the shape a host sends
    // when it was not asked for this stage's status.
    ['not asked about', stage({}), 'unknown', zh['section.unknown']],
  ])('renders a stage %s as tone %s', async (_name, row, tone, label) => {
    const section = view(resolving(status([row])))
    await vi.waitFor(() => { expect(section.container.querySelector('[data-yxspec-stage]')).toBeTruthy() })
    const drawn = section.container.querySelector('[data-yxspec-stage]')
    expect(drawn?.getAttribute('data-tone')).toBe(tone)
    expect(drawn?.textContent).toContain(label)
  })

  it('counts a stage with no recorded missing inputs as zero', async () => {
    // `missing` is present only alongside `landed: false`; a host that omitted it still has
    // to render a count rather than "undefined missing".
    const section = view(resolving(status([stage({ landed: false })])))
    await vi.waitFor(() => { expect(section.container.querySelector('[data-yxspec-stage]')).toBeTruthy() })
    expect(section.container.querySelector('[data-yxspec-stage]')?.textContent).toContain('缺 0 项')
  })

  it.each([
    ['no frozen steps', [step('one'), step('two')], '2'],
    ['one frozen step', [step('one', true), step('two')], `2 · ${zh['step.frozen']}×1`],
    ['several frozen steps', [step('a', true), step('b', true), step('c')], `3 · ${zh['step.frozen']}×2`],
  ])('appends the freeze count for %s', async (_name, steps, text) => {
    const section = view(resolving(status([stage({ steps })])))
    await vi.waitFor(() => { expect(section.container.querySelector('[data-yxspec-stage]')).toBeTruthy() })
    expect(section.container.querySelector('[data-yxspec-stage-count]')?.textContent).toBe(text)
  })
})

describe('YxspecSection process flow', () => {
  /** The stages of one flow, in the order the model declares them. */
  function flowStages(): YxspecStageView[] {
    return [
      stage({ id: 'ingest', aspice: 'ACQ.4', group: 'ingestion', title: '资料解析' }),
      stage({ id: 'prd', aspice: 'SYS.1', group: 'requirements', title: 'PRD 生成' }),
      stage({ id: 'sys-req', aspice: 'SYS.2', group: 'requirements', title: '系统需求分析' }),
      stage({ id: 'arch', aspice: 'SYS.3', group: 'design', title: '系统架构设计' }),
    ]
  }

  it('heads each group with its localized title and lays its stages out in declaration order', async () => {
    const section = view(resolving(status(flowStages())))
    await vi.waitFor(() => { expect(section.container.querySelector('[data-yxspec-group]')).toBeTruthy() })
    const groups = [...section.container.querySelectorAll<HTMLElement>('[data-yxspec-group]')]
    expect(groups.map(group => group.getAttribute('data-yxspec-group'))).toEqual(['ingestion', 'requirements', 'design'])
    expect(groups.map(group => group.querySelector('h3')?.textContent))
      .toEqual([zh['group.ingestion'], zh['group.requirements'], zh['group.design']])
    // One group holds the stages that declare it, in the order the model declares them.
    expect([...groups[1]!.querySelectorAll('[data-yxspec-step]')].map(item => item.getAttribute('data-yxspec-step')))
      .toEqual(['prd', 'sys-req'])
    expect(groups.flatMap(group => [...group.querySelectorAll('[data-yxspec-step]')]))
      .toHaveLength(flowStages().length)
  })

  it('points every stage at the next one, and the last of a group at nothing', async () => {
    const section = view(resolving(status(flowStages())))
    await vi.waitFor(() => { expect(section.container.querySelector('[data-yxspec-group]')).toBeTruthy() })
    const rows = [...section.container.querySelectorAll<HTMLElement>('ol')]
    expect(rows).toHaveLength(3)
    for (const row of rows) {
      const steps = [...row.children]
      expect(steps.every(item => item.querySelector('svg') !== null)).toBe(true)
    }
    // The connector is a sibling of the card inside the step, so a wrapped row
    // never begins with one.
    const first = section.container.querySelector('[data-yxspec-step]')!
    expect(first.children).toHaveLength(2)
    expect(first.lastElementChild?.getAttribute('aria-hidden')).toBe('true')
  })

  it('opens what a stage owes from its missing count, and hands one step to the composer', async () => {
    const proposed: string[] = []
    const shown: string[] = []
    const section = view(resolving(status([
      stage({
        id: 'prd', aspice: 'SYS.1', title: 'PRD 生成', landed: false, missing: ['project/specs/prd/prd-a.md', 'project/specs/prd/prd-b.md'],
        steps: [
          { ...step('draft'), title: '起草 PRD', produces: ['project/specs/prd/prd-a.md'] },
          { ...step('review'), title: '评审 PRD', produces: ['project/specs/prd/prd-b.md'] },
        ],
        completedSteps: 0,
      }),
    ])), {
      proposeStep: (prompt) => { proposed.push(prompt); return true },
      showChat: () => { shown.push('chat') },
    })
    await vi.waitFor(() => { expect(section.container.querySelector('[data-yxspec-stage]')).toBeTruthy() })

    // The count is the way in, not a dead label.
    const opener = section.container.querySelector('[data-yxspec-stage-missing]')!
    expect(opener.textContent).toBe(zh['section.missing'].replace('{count}', '2'))
    expect(opener.getAttribute('aria-label')).toBe(zh['stage.missingDetail'])
    fireEvent.click(opener)

    const dialog = await screen.findByRole('dialog', { name: zh['stage.missingTitle'] })
    expect(dialog.textContent).toContain('SYS.1 PRD 生成')
    // Every artifact is listed under the step that declares it.
    const steps = [...dialog.querySelectorAll('[data-yxspec-missing-step]')]
    expect(steps.map(node => node.getAttribute('data-yxspec-missing-step'))).toEqual(['起草 PRD', '评审 PRD'])
    expect(steps[0]?.textContent).toContain('project/specs/prd/prd-a.md')

    // Generating asks first; only the confirmation reaches the composer.
    fireEvent.click(steps[0]!.querySelector('[data-yxspec-missing-generate]')!)
    expect(proposed).toHaveLength(0)
    expect(dialog.textContent).toContain(zh['stage.confirm'])
    fireEvent.click(within(dialog).getByRole('button', { name: zh['stage.start'] }))
    expect(proposed).toHaveLength(1)
    expect(proposed[0]).toContain('SYS.1 PRD 生成')
    expect(proposed[0]).toContain('起草 PRD')
    expect(proposed[0]).toContain('project/specs/prd/prd-a.md')
    expect(shown).toEqual(['chat'])
    expect(dialog.textContent).toContain(zh['stage.proposed'])
  })

  it('states both counts when one step owes several artifacts, so one card is not a lost item', async () => {
    // The shape the Subagents page's own SWE.4 hits: two missing artifacts, one step that
    // declares both. The badge counts artifacts and the cards count steps, so the dialog says
    // the artifact total and each card says its own.
    const section = view(resolving(status([
      stage({
        id: 'swe4', aspice: 'SWE.4', title: '单元验证', landed: false,
        missing: ['project/tests/u-a.json', 'project/tests/u-b.md'],
        steps: [{ ...step('report'), title: '单测报告汇总', produces: ['project/tests/u-a.json', 'project/tests/u-b.md'] }],
        completedSteps: 0,
      }),
    ])))
    await vi.waitFor(() => { expect(section.container.querySelector('[data-yxspec-stage]')).toBeTruthy() })
    fireEvent.click(section.container.querySelector('[data-yxspec-stage-missing]')!)

    const dialog = await screen.findByRole('dialog', { name: zh['stage.missingTitle'] })
    expect(dialog.textContent).toContain(`SWE.4 单元验证 · ${zh['section.missing'].replace('{count}', '2')}`)
    const steps = [...dialog.querySelectorAll('[data-yxspec-missing-step]')]
    expect(steps).toHaveLength(1)
    expect(steps[0]?.querySelector('h4')?.textContent)
      .toBe(`单测报告汇总 · ${zh['section.missing'].replace('{count}', '2')}`)
    // Both artifacts are still listed under that one card.
    expect(steps[0]?.textContent).toContain('project/tests/u-a.json')
    expect(steps[0]?.textContent).toContain('project/tests/u-b.md')
  })

  it('says the conversation is not ready when the composer refuses the request', async () => {
    const shown: string[] = []
    const section = view(resolving(status([
      stage({ id: 'prd', landed: false, missing: ['a.md'], steps: [{ ...step('draft'), title: '起草', produces: ['a.md'] }], completedSteps: 0 }),
    ])), { proposeStep: () => false, showChat: () => { shown.push('chat') } })
    await vi.waitFor(() => { expect(section.container.querySelector('[data-yxspec-stage]')).toBeTruthy() })
    fireEvent.click(section.container.querySelector('[data-yxspec-stage-missing]')!)
    const dialog = await screen.findByRole('dialog', { name: zh['stage.missingTitle'] })
    fireEvent.click(dialog.querySelector('[data-yxspec-missing-generate]')!)
    fireEvent.click(within(dialog).getByRole('button', { name: zh['stage.start'] }))
    expect(dialog.textContent).toContain(zh['stage.proposeFailed'])
    // The View is only selected when there is a request to read there.
    expect(shown).toEqual([])
  })

  it('closes what a stage owes when the dialog is dismissed', async () => {
    const section = view(resolving(status([
      stage({ id: 'prd', landed: false, missing: ['a.md'], steps: [{ ...step('draft'), title: '起草', produces: ['a.md'] }], completedSteps: 0 }),
    ])))
    await vi.waitFor(() => { expect(section.container.querySelector('[data-yxspec-stage]')).toBeTruthy() })
    fireEvent.click(section.container.querySelector('[data-yxspec-stage-missing]')!)
    const dialog = await screen.findByRole('dialog', { name: zh['stage.missingTitle'] })
    fireEvent.click(within(dialog).getByRole('button', { name: zh['stage.close'] }))

    // No stage stands open, so the next card the operator presses opens its own list.
    expect(screen.queryByRole('dialog', { name: zh['stage.missingTitle'] })).toBeNull()
  })

  it('opens what a stage owes from its missing count only', async () => {
    // A landed stage keeps a plain verdict: nothing to explain, nothing to press.
    const section = view(resolving(status([
      stage({ id: 'ok', landed: true, missing: [], steps: [step('a')], completedSteps: 1 }),
    ])))
    await vi.waitFor(() => { expect(section.container.querySelector('[data-yxspec-stage]')).toBeTruthy() })
    expect(section.container.querySelectorAll('[data-yxspec-stage-missing]')).toHaveLength(0)
  })

  it('reads the process state again when the Session appends, so the cards follow the work', async () => {
    // A step the agent finishes moves nothing on screen until the host is asked again;
    // the Session's update stamp is what says it is worth asking.
    const catalogue = createSnapshotStore<SessionListState>(sessions(1))
    const reads: number[] = []
    const section = view(
      async () => {
        reads.push(1)
        return status([stage({ id: 'prd', landed: false, missing: ['a.md'] })])
      },
      { useSessions: bindSnapshotSelector(catalogue) },
    )
    await vi.waitFor(() => { expect(section.container.querySelector('[data-yxspec-stage]')).toBeTruthy() })
    expect(reads).toHaveLength(1)
    await act(async () => {
      catalogue.set(sessions(2))
    })
    await vi.waitFor(() => { expect(reads).toHaveLength(2) })
  })

  it('marks the stage the process stands at: the first one that is not finished', async () => {
    const section = view(resolving(status([
      stage({ id: 'done', group: 'requirements', landed: true, steps: [step('a')], completedSteps: 1 }),
      stage({ id: 'standing', group: 'design', landed: true, steps: [step('b'), step('c')], completedSteps: 1 }),
      stage({ id: 'later', group: 'verification', landed: false, missing: ['x'], steps: [step('d')], completedSteps: 0 }),
    ])))
    await vi.waitFor(() => { expect(section.container.querySelector('[data-yxspec-stage]')).toBeTruthy() })
    const marked = [...section.container.querySelectorAll('[data-yxspec-stage]')]
      .filter(card => card.hasAttribute('data-current'))
    expect(marked.map(card => card.getAttribute('data-yxspec-stage'))).toEqual(['standing'])
    expect(marked[0]?.textContent).toContain(zh['stage.current'])
    // The marker is a chip beside the code, and the verdict keeps the line's end.
    expect(marked[0]?.querySelector('[data-yxspec-stage-count]')).not.toBeNull()
  })

  it('marks no stage while every one of them is finished', async () => {
    const section = view(resolving(status([
      stage({ id: 'one', landed: true, steps: [step('a')], completedSteps: 1 }),
      stage({ id: 'two', landed: true, steps: [], completedSteps: 0 }),
    ])))
    await vi.waitFor(() => { expect(section.container.querySelector('[data-yxspec-stage]')).toBeTruthy() })
    expect(section.container.querySelectorAll('[data-current]')).toHaveLength(0)
  })

  it('marks no stage whose status nobody read', async () => {
    // An unread stage is neither finished nor in progress: the panel asks about
    // every stage it draws, so this state says the read failed, and a marker
    // there would claim to know where the work stands.
    const section = view(resolving(status([stage({ id: 'unread', steps: [step('a')] })])))
    await vi.waitFor(() => { expect(section.container.querySelector('[data-yxspec-stage]')).toBeTruthy() })
    expect(section.container.querySelectorAll('[data-current]')).toHaveLength(0)
  })

  it('heads a group the dictionaries do not know with its declared name', async () => {
    const section = view(resolving(status([stage({ id: 'custom', group: 'certification', title: 'Certification' })])))
    await vi.waitFor(() => { expect(section.container.querySelector('[data-yxspec-group]')).toBeTruthy() })
    expect(section.container.querySelector('[data-yxspec-group]')?.querySelector('h3')?.textContent).toBe('certification')
  })
})

describe('the missing-artifact dialog', () => {
  it('says no step declares a missing artifact when no listed step produces one', async () => {
    // The count opens the dialog and the cards answer it, so the two can disagree: a stage can owe
    // an artifact that none of its listed steps declares. The dialog says that rather than drawing
    // no cards at all.
    const section = view(resolving(status([
      stage({
        id: 'prd', aspice: 'SYS.1', title: 'PRD 生成', landed: false, missing: ['project/out/other.md'],
        steps: [{ ...step('draft'), title: '起草 PRD', produces: ['project/specs/prd/prd-a.md'] }],
        completedSteps: 0,
      }),
    ])))
    await vi.waitFor(() => { expect(section.container.querySelector('[data-yxspec-stage]')).toBeTruthy() })
    fireEvent.click(section.container.querySelector('[data-yxspec-stage-missing]')!)

    const dialog = await screen.findByRole('dialog', { name: zh['stage.missingTitle'] })
    expect(dialog.querySelectorAll('[data-yxspec-missing-step]')).toHaveLength(0)
    expect(dialog.textContent).toContain(zh['stage.missingNone'])
    // The artifact still counts in the line the dialog was opened from.
    expect(dialog.textContent).toContain(zh['section.missing'].replace('{count}', '1'))
    // The guide explains a card's Generate control, so there is nothing here for it to explain.
    expect(dialog.textContent).not.toContain(zh['stage.missingGuide'])
  })

  it('counts no missing artifact for a stage whose status was never asked for', async () => {
    // `missing` is present only alongside `landed: false`, so a stage read without its status has
    // none — and the dialog renders a count of zero rather than "undefined missing".
    render(
      <StageMissing
        stage={stage({
          id: 'prd', aspice: 'SYS.1', title: 'PRD 生成',
          steps: [{ ...step('draft'), title: '起草 PRD', produces: ['project/specs/prd/prd-a.md'] }],
        })}
        props={{ t } as YxspecSectionProps}
        onClose={() => {}}
        propose={() => false}
        showChat={() => {}}
      />,
    )

    const dialog = screen.getByRole('dialog', { name: zh['stage.missingTitle'] })
    expect(dialog.textContent).toContain(zh['section.missing'].replace('{count}', '0'))
    expect(dialog.textContent).toContain(zh['stage.missingNone'])
  })

  it('withdraws the confirmation without writing to the composer', async () => {
    const proposed: string[] = []
    const section = view(resolving(status([
      stage({
        id: 'prd', aspice: 'SYS.1', title: 'PRD 生成', landed: false, missing: ['project/specs/prd/prd-a.md'],
        steps: [{ ...step('draft'), title: '起草 PRD', produces: ['project/specs/prd/prd-a.md'] }],
        completedSteps: 0,
      }),
    ])), { proposeStep: (prompt) => { proposed.push(prompt); return true } })
    await vi.waitFor(() => { expect(section.container.querySelector('[data-yxspec-stage]')).toBeTruthy() })
    fireEvent.click(section.container.querySelector('[data-yxspec-stage-missing]')!)
    const dialog = await screen.findByRole('dialog', { name: zh['stage.missingTitle'] })

    fireEvent.click(dialog.querySelector('[data-yxspec-missing-generate]')!)
    fireEvent.click(within(dialog).getByRole('button', { name: zh['item.cancel'] }))

    // The card offers the step again rather than staying open on a question the operator dropped.
    expect(dialog.querySelector('[data-yxspec-missing-confirm]')).toBeNull()
    expect(dialog.querySelector('[data-yxspec-missing-generate]')).toBeTruthy()
    expect(proposed).toHaveLength(0)
  })
})

/** One information item with the document behind it, as the host reports it. */
function item(overrides: Partial<YxspecItemView> = {}): YxspecItemView {
  return {
    item: '软件需求规格书',
    process: 'SWE.1',
    path: 'project/specs/sw-srs/sw-srs-a.md',
    landed: false,
    findings: [],
    ...overrides,
  }
}

/** What the host answers when a spec asks what an adopted document's metadata needs. */
const METADATA_REQUEST: YxspecMetadataRequestView = {
  item: '软件需求规格书',
  path: 'project/legacy/sw-srs.md',
  sidecar: 'project/legacy/sw-srs.meta.json',
  derived: [
    { name: 'doc_name', value: '软件需求规格书' },
    { name: 'process', value: 'SWE.1' },
  ],
  fields: [
    { name: 'doc_id', detail: '缺少必填字段 doc_id。' },
    { name: 'status', detail: '状态「signed」不在 draft / in_review 之内。', value: 'signed', choices: ['draft', 'baselined'] },
  ],
}

/**
 * Wait for the items block to draw and hand back its rows.
 * @param container - the rendered section.
 * @returns the item rows.
 */
async function itemRows(container: HTMLElement): Promise<HTMLElement[]> {
  await vi.waitFor(() => { expect(container.querySelector('[data-yxspec-item]')).toBeTruthy() })
  return [...container.querySelectorAll<HTMLElement>('[data-yxspec-item]')]
}

describe('YxspecSection information items', () => {
  it('groups the items under the process that asks for them, spelled out when a stage declares it', async () => {
    const section = view(resolving(status([
      stage({ id: 'swe1', aspice: 'SWE.1', title: '软件需求分析' }),
      stage({ id: 'sup1', aspice: 'SUP.1', title: '质量保证' }),
    ])), {
      items: [
        item({ process: 'SWE.1' }),
        item({ item: '软件需求分析结果', process: 'SUP.1', path: 'project/specs/sw-srs/analysis.md' }),
        // A process the model does not declare keeps its own code as the heading.
        item({ item: '未声明过程的产品', process: 'MAN.3', path: 'project/specs/man/plan.md' }),
        item({ item: '软件需求属性与非功能需求表', process: 'SWE.1', path: 'project/specs/sw-srs/attributes.md' }),
      ],
    })
    await itemRows(section.container)
    const groups = [...section.container.querySelectorAll<HTMLElement>('[data-yxspec-item-group]')]
    expect(groups.map(group => group.getAttribute('data-yxspec-item-group'))).toEqual(['SWE.1', 'SUP.1', 'MAN.3'])
    expect(groups.map(group => group.querySelector('h4')?.textContent))
      .toEqual(['SWE.1 软件需求分析', 'SUP.1 质量保证', 'MAN.3'])
    // Items of one process share their group, in the host's order.
    expect([...groups[0]!.querySelectorAll('[data-yxspec-item]')].map(card => card.getAttribute('data-yxspec-item')))
      .toEqual(['软件需求规格书', '软件需求属性与非功能需求表'])
    expect(section.container.querySelectorAll('[data-yxspec-item]')).toHaveLength(4)
  })

  it('draws the items as steps of the flow, each pointing at the next', async () => {
    const section = view(resolving(status([])), {
      items: [item(), item({ item: '软件需求属性与非功能需求表', path: 'project/specs/sw-srs/attributes.md' })],
    })
    await itemRows(section.container)
    const block = section.container.querySelector('[data-yxspec-items]')
    expect(block?.querySelector('h3')?.textContent).toBe(zh['section.items'])
    const steps = [...block!.querySelectorAll<HTMLElement>('[data-yxspec-step]')]
    expect(steps.map(step => step.getAttribute('data-yxspec-step'))).toEqual(['软件需求规格书', '软件需求属性与非功能需求表'])
    // Each step holds its card and one connector, and the card keeps the item's own hook.
    for (const step of steps) {
      expect(step.tagName).toBe('LI')
      expect(step.children).toHaveLength(2)
      expect(step.firstElementChild?.getAttribute('data-yxspec-item')).not.toBeNull()
      const arrow = step.lastElementChild
      expect(arrow?.getAttribute('aria-hidden')).toBe('true')
      expect(arrow?.querySelector('svg')).not.toBeNull()
    }
  })

  it('draws one row per item, with the document behind it and whether it landed', async () => {
    const section = view(resolving(status([])), {
      items: [
        item({ landed: true }),
        item({ item: '软件需求属性与非功能需求表', path: 'project/specs/sw-srs/attributes.md' }),
      ],
    })
    const rows = await itemRows(section.container)
    expect(rows).toHaveLength(2)
    expect(rows[0]?.textContent).toContain('软件需求规格书')
    expect(rows[0]?.textContent).toContain('SWE.1')
    expect(rows[0]?.innerHTML).toContain('project/specs/sw-srs/sw-srs-a.md')
    expect(rows[0]?.textContent).toContain(zh['item.landed'])
    // The tone is the binding's: an item whose document is absent is the one to act on, and the
    // path it names is the one a collection would land at.
    expect(rows[1]?.getAttribute('data-tone')).toBe('missing')
    expect(rows[1]?.textContent).toContain(zh['item.absent'])
  })

  it('renders no block at all when the model places no item', () => {
    const section = view(resolving(status([])), { items: [] })
    expect(section.container.querySelector('[data-yxspec-items]')).toBeNull()
  })

  it.each([
    ['local', 'local', zh['item.adopted.local'], 1],
    ['url', 'url', zh['item.adopted.url'], 1],
    // A declaration lives in the project's own file, so this surface offers no control for it: a
    // withdrawal button would promise an edit the panel cannot make.
    ['declared', 'declared', zh['item.adopted.declared'], 0],
  ] as const)('states an adoption from %s, with a withdrawal only for a recorded one', async (_name, adoption, label, controls) => {
    const section = view(resolving(status([])), { items: [item({ adoption, landed: true })] })
    const [row] = await itemRows(section.container)
    expect(row?.textContent).toContain(label)
    expect(row?.querySelectorAll('button')).toHaveLength(controls)
  })

  it('binds a document the operator picks from the project, and renders the report the host answers with', async () => {
    const adoptItem = vi.fn(async () => [item({ adoption: 'local', landed: true })])
    const section = view(resolving(status([])), { items: [item()], adoptItem })
    const [row] = await itemRows(section.container)
    fireEvent.click(screen.getByText(zh['item.bind']))

    // The control opens the project's own documents, under the sentence that says what the
    // choice is for: the document is recognised among them rather than typed from memory.
    expect(screen.getByText(zh['item.pickDocument'])).toBeTruthy()
    // The card takes the row for itself while the choice is open: a path is what tells two
    // documents apart, and the row's own cell is narrower than one.
    expect(section.container.querySelector('[data-yxspec-step="软件需求规格书"][data-yxspec-editing]')).not.toBeNull()
    fireEvent.click(await screen.findByText('sw-srs.docx'))

    await vi.waitFor(() => {
      expect(row?.textContent).toContain(zh['item.adopted.local'])
    })
    expect(adoptItem).toHaveBeenCalledWith('ws-1', '软件需求规格书', 'project/specification/sw-srs.docx')
    // Picking is the write, so the list closes with it: the row behind it now states the binding
    // and gives the width back to the group.
    expect(section.container.querySelector('[data-yxspec-documents]')).toBeNull()
    expect(section.container.querySelector('[data-yxspec-editing]')).toBeNull()
  })

  it('says the project holds no document when the enumeration comes back empty', async () => {
    const adoptItem = vi.fn(async () => [item()])
    const section = view(resolving(status([])), { items: [item()], documents: [], adoptItem })
    await itemRows(section.container)
    fireEvent.click(screen.getByText(zh['item.bind']))

    expect(await screen.findByText(zh['inputs.noCandidates'])).toBeTruthy()
    expect(section.container.querySelectorAll('[data-yxspec-document]')).toHaveLength(0)
  })

  it('collects a document from a URL, and renders the report the host answers with', async () => {
    const collectItem = vi.fn(async () => [item({ adoption: 'url', landed: true })])
    const section = view(resolving(status([])), { items: [item()], collectItem })
    const [row] = await itemRows(section.container)
    fireEvent.click(screen.getByText(zh['item.collect']))
    fireEvent.change(screen.getByLabelText(zh['item.urlLabel']), {
      target: { value: 'https://example.test/srs.md' },
    })
    fireEvent.click(screen.getByText(zh['item.confirm']))

    await vi.waitFor(() => {
      expect(row?.textContent).toContain(zh['item.adopted.url'])
    })
    expect(collectItem).toHaveBeenCalledWith('ws-1', '软件需求规格书', 'https://example.test/srs.md')
  })

  it('withdraws a recorded adoption', async () => {
    const unadoptItem = vi.fn(async () => [item()])
    const section = view(resolving(status([])), {
      items: [item({ adoption: 'local', landed: true })],
      unadoptItem,
    })
    const [row] = await itemRows(section.container)
    fireEvent.click(screen.getByText(zh['item.unbind']))

    await vi.waitFor(() => { expect(row?.textContent).not.toContain(zh['item.adopted.local']) })
    expect(unadoptItem).toHaveBeenCalledWith('ws-1', '软件需求规格书')
  })

  it('keeps the documents open and reports the host’s own words when a write is refused', async () => {
    const adoptItem = vi.fn(async (): Promise<YxspecItemView[]> => {
      throw new Error('yxspec: 工作区中没有可采纳的文件「project/specification/sw-srs.docx」。')
    })
    const section = view(resolving(status([])), { items: [item()], adoptItem })
    await itemRows(section.container)
    fireEvent.click(screen.getByText(zh['item.bind']))
    fireEvent.click(await screen.findByText('sw-srs.docx'))

    await vi.waitFor(() => {
      expect(screen.getByRole('alert').textContent)
        .toBe('操作未完成：yxspec: 工作区中没有可采纳的文件「project/specification/sw-srs.docx」。')
    })
    // Nothing was recorded, so nothing about the binding changed, and the documents stay open to
    // be chosen from again.
    expect(section.container.textContent).not.toContain(zh['item.adopted.local'])
    expect(screen.getByText('sw-srs.docx')).toBeTruthy()
  })

  it('reports a refused enumeration in place, leaving a row with nothing to choose from', async () => {
    const adoptItem = vi.fn(async () => [item()])
    const section = view(resolving(status([])), {
      items: [item()],
      adoptItem,
      loadDocuments: () => Promise.reject(new Error('the workspace registry is not mounted')),
    })
    await itemRows(section.container)
    fireEvent.click(screen.getByText(zh['item.bind']))

    // The host's own words are the operator's only clue about why the list is short of what the
    // project holds, so the failure is reported where the list would be rather than swallowed.
    await vi.waitFor(() => {
      expect(screen.getByRole('alert').textContent)
        .toBe('操作未完成：the workspace registry is not mounted')
    })
    expect(screen.getByText(zh['inputs.noCandidates'])).toBeTruthy()
    expect(adoptItem).not.toHaveBeenCalled()
  })

  it('closes the collected URL form without calling the host', async () => {
    const collectItem = vi.fn(async () => [item()])
    const section = view(resolving(status([])), { items: [item()], collectItem })
    await itemRows(section.container)
    fireEvent.click(screen.getByText(zh['item.collect']))
    fireEvent.click(screen.getByText(zh['item.cancel']))
    expect(section.container.querySelector('[data-yxspec-entry]')).toBeNull()
    expect(collectItem).not.toHaveBeenCalled()
  })

  it('closes the documents without calling the host when the control becomes the way out', async () => {
    const adoptItem = vi.fn(async () => [item()])
    const section = view(resolving(status([])), { items: [item()], adoptItem })
    await itemRows(section.container)
    fireEvent.click(screen.getByText(zh['item.bind']))
    await screen.findByText('sw-srs.docx')

    // While the list is open the control says what pressing it now does, so the way out of a
    // list the operator opened to read needs no second guess.
    expect(screen.queryByText(zh['item.bind'])).toBeNull()
    fireEvent.click(screen.getByText(zh['item.cancel']))

    expect(section.container.querySelector('[data-yxspec-documents]')).toBeNull()
    expect(screen.getByText(zh['item.bind'])).toBeTruthy()
    expect(adoptItem).not.toHaveBeenCalled()
  })

  it('does not call the host for a blank collected URL', async () => {
    // The confirm button is disabled while the field is empty, which a submitted form can still
    // reach — an implicit submission from the field, or a caller driving the form directly.
    const collectItem = vi.fn(async () => [item()])
    const section = view(resolving(status([])), { items: [item()], collectItem })
    await itemRows(section.container)
    fireEvent.click(screen.getByText(zh['item.collect']))
    fireEvent.submit(section.container.querySelector('[data-yxspec-entry]') as HTMLFormElement)
    expect(collectItem).not.toHaveBeenCalled()
  })

  it.each([
    ['refuses the read', () => Promise.reject(new Error('the ledger is not mounted'))],
  ])('renders no items when the read %s', async (_name, loadItems) => {
    const section = view(resolving(status([])), { loadItems })
    await vi.waitFor(() => {
      expect(section.container.querySelector('[data-yxspec-identity]')).toBeTruthy()
    })
    expect(section.container.querySelector('[data-yxspec-items]')).toBeNull()
  })

  it.each([
    ['lands', (settle: (value: YxspecItemView[]) => void) => { settle([item()]) }],
    ['is refused', (_settle: (value: YxspecItemView[]) => void, refuse: (reason: unknown) => void) => { refuse(new Error('the ledger is not mounted')) }],
  ])('ignores an item read that %s after unmount', async (_name, answer) => {
    // The read is a round trip, so the section can be torn down while it is in flight; setting
    // state on a released tree would be an error React reports.
    const asked = vi.fn()
    let settle: (value: YxspecItemView[]) => void = () => {}
    let refuse: (reason: unknown) => void = () => {}
    const section = view(resolving(status([])), {
      loadItems: () => {
        asked()
        return new Promise<YxspecItemView[]>((resolve, reject) => { settle = resolve; refuse = reject })
      },
    })
    // Settled only once the read is in flight: an effect that had not run yet would leave this
    // spec asserting on a promise nobody holds.
    await vi.waitFor(() => { expect(asked).toHaveBeenCalled() })
    const error = vi.spyOn(console, 'error')
    section.unmount()
    answer(settle, refuse)
    await Promise.resolve()
    await Promise.resolve()
    expect(error).not.toHaveBeenCalled()
    error.mockRestore()
  })

  it('reports what an adopted document departs from the standard on, without blocking', async () => {
    const section = view(resolving(status([])), {
      items: [item({
        adoption: 'local',
        landed: true,
        findings: [{ rule: 'status', detail: '文档为 signed，标准要求 baselined' }],
      })],
    })
    const [row] = await itemRows(section.container)
    const findings = row?.querySelector('[data-yxspec-findings]')
    expect(findings?.textContent).toContain(zh['item.findings'])
    expect(findings?.textContent).toContain('status：文档为 signed，标准要求 baselined')
    // Reported, not refused: the withdrawal control is still there and the row keeps its tone.
    expect(row?.querySelector('button')).toBeTruthy()
    expect(row?.getAttribute('data-tone')).toBe('ok')
  })

  it('offers the migration only on a row that departs from the standard', async () => {
    const conforming = view(resolving(status([])), {
      items: [item({ adoption: 'local', landed: true })],
    })
    const [clean] = await itemRows(conforming.container)
    expect(clean?.querySelector('[data-yxspec-conform]')).toBeNull()
    expect(clean?.textContent).not.toContain(zh['item.conform'])

    const departing = view(resolving(status([])), {
      items: [item({ adoption: 'local', landed: true, findings: [{ rule: 'doc_id', detail: '缺少必填字段 doc_id。' }] })],
    })
    const [dirty] = await itemRows(departing.container)
    expect(dirty?.textContent).toContain(zh['item.conform'])
  })

  it('asks the host what the metadata needs, and writes the answers', async () => {
    const conformMetadata = vi.fn(async () => [item({ adoption: 'local', landed: true })])
    const section = view(resolving(status([])), {
      items: [item({ adoption: 'local', landed: true, findings: [{ rule: 'doc_id', detail: '缺少必填字段 doc_id。' }] })],
      conformMetadata,
    })
    const [row] = await itemRows(section.container)
    fireEvent.click(screen.getByText(zh['item.conform']))

    // The form is the host's request: the fields the item determines are stated, and the ones the
    // document does not satisfy are inputs, each with what the standard allows under it.
    await vi.waitFor(() => { expect(section.container.querySelector('[data-yxspec-conform]')).toBeTruthy() })
    const form = section.container.querySelector('[data-yxspec-conform]')
    expect(form?.querySelector('[data-yxspec-derived]')?.textContent)
      .toBe(`${zh['item.conform.derived']}doc_name=软件需求规格书 · process=SWE.1`)
    expect(screen.getByLabelText('doc_id')).toBeTruthy()
    expect(form?.textContent).toContain('draft / baselined')

    fireEvent.change(screen.getByLabelText('doc_id'), { target: { value: 'SWE1-SRS-001' } })
    fireEvent.change(screen.getByLabelText('status'), { target: { value: 'baselined' } })
    fireEvent.click(screen.getByText(zh['item.confirm']))

    await vi.waitFor(() => { expect(row?.querySelector('[data-yxspec-findings]')).toBeNull() })
    // The status field starts from what the document holds, and the answers are what the host is
    // asked to write.
    expect(conformMetadata).toHaveBeenCalledWith('ws-1', '软件需求规格书', { doc_id: 'SWE1-SRS-001', status: 'baselined' })
  })

  it('reports a refused metadata offer in place, with no form', async () => {
    const section = view(resolving(status([])), {
      items: [item({ adoption: 'local', landed: true, findings: [{ rule: 'doc_id', detail: '缺少必填字段 doc_id。' }] })],
      loadMetadataRequest: async () => { throw new Error('yxspec: 信息项「软件需求规格书」没有被采纳，没有可迁移的元数据。') },
    })
    await itemRows(section.container)
    fireEvent.click(screen.getByText(zh['item.conform']))
    await vi.waitFor(() => {
      expect(screen.getByRole('alert').textContent)
        .toBe('操作未完成：yxspec: 信息项「软件需求规格书」没有被采纳，没有可迁移的元数据。')
    })
    expect(section.container.querySelector('[data-yxspec-conform]')).toBeNull()
  })

  it('closes the migration form without calling the host', async () => {
    const conformMetadata = vi.fn(async () => [item()])
    const section = view(resolving(status([])), {
      items: [item({ adoption: 'local', landed: true, findings: [{ rule: 'doc_id', detail: '缺少必填字段 doc_id。' }] })],
      conformMetadata,
    })
    await itemRows(section.container)
    fireEvent.click(screen.getByText(zh['item.conform']))
    await vi.waitFor(() => { expect(section.container.querySelector('[data-yxspec-conform]')).toBeTruthy() })
    fireEvent.click(screen.getByText(zh['item.cancel']))
    expect(section.container.querySelector('[data-yxspec-conform]')).toBeNull()
    expect(conformMetadata).not.toHaveBeenCalled()
  })

  it('keeps the answers already given when the host states the offer again, and draws a field it adds as empty', async () => {
    // Replacing the offer does not remount the form, so the answers already standing survive it
    // and a field the new offer adds has no answer to draw.
    const offered: YxspecMetadataRequestView[] = [
      METADATA_REQUEST,
      { ...METADATA_REQUEST, fields: [...METADATA_REQUEST.fields, { name: 'reviewer', detail: '缺少必填字段 reviewer。' }] },
    ]
    const section = view(resolving(status([])), {
      items: [item({ adoption: 'local', landed: true, findings: [{ rule: 'doc_id', detail: '缺少必填字段 doc_id。' }] })],
      loadMetadataRequest: async () => offered.shift() ?? METADATA_REQUEST,
    })
    await itemRows(section.container)
    fireEvent.click(screen.getByText(zh['item.conform']))
    await vi.waitFor(() => { expect(screen.getByLabelText('doc_id')).toBeTruthy() })
    fireEvent.change(screen.getByLabelText('doc_id'), { target: { value: 'SWE1-SRS-001' } })

    fireEvent.click(screen.getByText(zh['item.conform']))
    await vi.waitFor(() => { expect(screen.getByLabelText('reviewer')).toBeTruthy() })
    expect((screen.getByLabelText('doc_id') as HTMLInputElement).value).toBe('SWE1-SRS-001')
    expect((screen.getByLabelText('reviewer') as HTMLInputElement).value).toBe('')
  })
})

describe('YxspecSection stage progress', () => {
  it('draws how far a stage has run, as a bar and as the count', async () => {
    const section = view(resolving(status([
      stage({ id: 'a', aspice: 'SYS.2', title: 'System', steps: [step('one'), step('two')], completedSteps: 1, landed: false, missing: ['x'] }),
    ])))
    await vi.waitFor(() => { expect(section.container.querySelector('[data-yxspec-stage]')).toBeTruthy() })
    const bar = section.container.querySelector('[role="progressbar"]')
    expect(bar?.getAttribute('aria-valuenow')).toBe('1')
    expect(bar?.getAttribute('aria-valuemax')).toBe('2')
    expect(bar?.getAttribute('aria-label')).toBe(zh['stage.progress'].replace('{done}', '1').replace('{total}', '2'))
    expect(section.container.querySelector('[data-yxspec-stage-count]')?.parentElement?.textContent).toContain('1/2')
  })

  it('draws no progress for a stage the caller did not ask about', async () => {
    // The status of a stage nobody asked about is unknown, and a bar at zero would claim it is
    // untouched rather than that it was never read.
    const section = view(resolving(status([stage({ steps: [step('one')] })])))
    await vi.waitFor(() => { expect(section.container.querySelector('[data-yxspec-stage]')).toBeTruthy() })
    expect(section.container.querySelector('[role="progressbar"]')).toBeNull()
    expect(section.container.querySelector('[data-yxspec-stage-count]')?.parentElement?.textContent)
      .not.toContain('/1')
  })
})
