// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { contextMenuHook, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { FactoryComponentPropsOf } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { EnvironmentSection } from '../src/client/EnvironmentSection.tsx'
import { PanelDetails } from '../src/client/PanelDetails.tsx'
import { PanelFold } from '../src/client/PanelFold.tsx'
import { ProjectRow } from '../src/client/ProjectRow.tsx'
import { ConfigView, EnvironmentView, SubagentsView } from '../src/client/SectionPages.tsx'
import type {
  ConfigViewProps, EnvironmentSectionProps, EnvironmentViewProps, PanelDetailsProps, ProjectRowProps,
  SectionPageEntry, SubagentsViewProps,
} from '../src/client/slots.ts'
import { en, zh } from '../src/client/locales.ts'

const SID = 'session-1' as SessionId
const t = makeTranslate(zh) as EnvironmentViewProps['t']

function selectorOf<T>(value: T) {
  return <S,>(select: (current: T) => S): S => select(value)
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  })
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true, addEventListener() {}, removeEventListener() {} })))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

/** The lines of the page's empty-state placeholder: its statement and the guidance under it. */
function pageLines(view: { readonly container: HTMLElement }): string[] {
  const empty = view.container.querySelector('[data-section-page-empty]')
  return [...(empty?.querySelectorAll('p') ?? [])].map(line => line.textContent ?? '')
}

/**
 * A Conversation scrollport holding a position, for a page that renders inside it.
 * jsdom's own `scrollTop` ignores writes, so this records them.
 * @param top - the position the scrollport holds with the page unopened.
 * @returns the scrollport element, its current position, and a writer for it.
 */
function scrollportAt(top: number): {
  readonly element: HTMLDivElement
  readonly position: () => number
  readonly setPosition: (value: number) => void
} {
  const element = document.createElement('div')
  element.setAttribute('data-conversation-scroll', '')
  let position = top
  Object.defineProperty(element, 'scrollTop', {
    get: () => position,
    set: (value: number) => { position = value },
  })
  document.body.append(element)
  return { element, position: () => position, setPosition: (value) => { position = value } }
}

/** Whether a hovered anchor's tooltip shows before and at 500ms of hover. */
function tooltipAfterHover(anchor: Element): { readonly early: boolean; readonly at500: boolean } {
  vi.useFakeTimers()
  fireEvent.pointerEnter(anchor, { pointerType: 'mouse' })
  act(() => { vi.advanceTimersByTime(499) })
  const early = screen.queryByRole('tooltip', { hidden: true }) !== null
  act(() => { vi.advanceTimersByTime(1) })
  return { early, at500: screen.queryByRole('tooltip', { hidden: true }) !== null }
}

describe('EnvironmentView', () => {
  const SECTIONS: readonly SectionPageEntry[] = [
    { id: 'environment', label: '环境' },
    { id: 'change-requests', label: '变更请求' },
  ]

  /** View props whose section bodies render one paragraph each, and whose actions render for one section only. */
  function viewProps(sections: readonly SectionPageEntry[] = SECTIONS) {
    interface Rendered {
      readonly slot: string
      readonly opts: { only?: string; entryKey?: string } | undefined
      readonly owner: object
    }
    const rendered: Rendered[] = []
    const renderSlot = ((key: string, owner: object, opts?: { only?: string; entryKey?: string }): ReactNode => {
      rendered.push({ slot: key, opts, owner })
      if (key === 'conversation.environment.section.actions') {
        return opts?.entryKey === 'change-requests' ? <button type="button">刷新</button> : null
      }
      return <p>{`${opts?.only ?? ''} body`}</p>
    }) as EnvironmentViewProps['renderSlot']
    const openSessionView = vi.fn<() => void>()
    return {
      props: { sessionId: SID, useSections: selectorOf(sections), renderSlot, openSessionView, t } as EnvironmentViewProps,
      rendered,
      openSessionView,
    }
  }

  it('hands every section the way back to the View holding the composer', () => {
    const { props, openSessionView, rendered } = viewProps()
    render(<EnvironmentView {...props} />)
    const owner = rendered.find(entry => entry.slot === 'conversation.environment.section')?.owner as { showChat: () => void } | undefined
    expect(owner?.showChat).toBe(openSessionView)
    // The section names no View: the shell's own capability is what it gets.
    owner!.showChat()
    expect(openSessionView).toHaveBeenCalled()
  })

  it('gives every section a card in roster order, titled and labelled by the section id', () => {
    const { props } = viewProps()
    const view = render(<EnvironmentView {...props} />)
    const page = view.container.querySelector('[data-environment-view]') as HTMLElement
    expect(page.getAttribute('aria-label')).toBe('ASPICE4.0')
    const cards = [...page.querySelectorAll('[data-session-panel-section]')]
    expect(cards.map(card => card.getAttribute('data-session-panel-section'))).toEqual(['environment', 'change-requests'])
    expect([...page.querySelectorAll('h2')].map(heading => heading.textContent)).toEqual(['环境', '变更请求'])
    expect(cards.map(card => card.querySelector('h2')?.id)).toEqual(cards.map(card => card.getAttribute('aria-labelledby')))
    expect(screen.getByText('environment body')).toBeTruthy()
    expect(screen.getByText('change-requests body')).toBeTruthy()
  })

  it('renders each section body alone and each section\'s trailing actions under that section\'s key', () => {
    const { props, rendered } = viewProps()
    render(<EnvironmentView {...props} />)
    expect(rendered.map(({ slot, opts }) => ({ slot, opts }))).toEqual([
      { slot: 'conversation.environment.section.actions', opts: { entryKey: 'environment' } },
      { slot: 'conversation.environment.section', opts: { only: 'environment' } },
      { slot: 'conversation.environment.section.actions', opts: { entryKey: 'change-requests' } },
      { slot: 'conversation.environment.section', opts: { only: 'change-requests' } },
    ])
    expect(screen.getByRole('button', { name: '刷新' })).toBeTruthy()
  })

  it('renders no card while no section is registered, and says the page has nothing to show', () => {
    const { props } = viewProps([])
    const view = render(<EnvironmentView {...props} />)
    expect(view.container.querySelectorAll('[data-session-panel-section]')).toHaveLength(0)
    expect(pageLines(view)).toEqual(['暂无内容', '与当前会话相关的信息会出现在这里。'])
  })

  it('says the page has nothing to show until a section renders something, then stops saying it', async () => {
    // The section decides its own emptiness at render time, so the page follows the rendered
    // bodies: an empty one hides its card, and a filled one makes the page a page again.
    let body: ReactNode = null
    const renderSlot = ((key: string, _owner: object, _opts?: { only?: string }): ReactNode =>
      key.endsWith('.actions') ? null : body) as EnvironmentViewProps['renderSlot']
    const props = {
      sessionId: SID, useSections: selectorOf([{ id: 'environment', label: '环境' }]), renderSlot,
      openSessionView: vi.fn<() => void>(), t,
    } as EnvironmentViewProps
    const view = render(<EnvironmentView {...props} />)
    expect(view.container.querySelector('[data-section-page-empty]')).not.toBeNull()
    body = <p>rows</p>
    view.rerender(<EnvironmentView {...props} />)
    await vi.waitFor(() => { expect(view.container.querySelector('[data-section-page-empty]')).toBeNull() })
    expect(screen.getByText('rows')).toBeTruthy()
  })

  it('opens at the head of the Conversation scrollport, and again when it shows another Session', () => {
    const { props } = viewProps()
    const scrollport = scrollportAt(240)
    const view = render(<EnvironmentView {...props} />, { container: scrollport.element })
    expect(scrollport.position()).toBe(0)
    scrollport.setPosition(180)
    view.rerender(<EnvironmentView {...props} sessionId={'session-2' as SessionId} />)
    expect(scrollport.position()).toBe(0)
  })
})

describe('SubagentsView', () => {
  it('draws its own section list on its own page, with the actions of each section under its own key', () => {
    const rendered: { slot: string; opts: { only?: string; entryKey?: string } | undefined }[] = []
    const renderSlot = ((key: string, _owner: object, opts?: { only?: string; entryKey?: string }): ReactNode => {
      rendered.push({ slot: key, opts })
      return key.endsWith('.actions') ? <button type="button">1 进行中</button> : <p>{`${opts?.only ?? ''} body`}</p>
    }) as SubagentsViewProps['renderSlot']
    const sections: readonly SectionPageEntry[] = [{ id: 'subagents', label: '子智能体' }]
    const props = {
      sessionId: SID, useSections: selectorOf(sections), renderSlot, openSessionView: vi.fn(), t,
    } as SubagentsViewProps
    const view = render(<SubagentsView {...props} />)
    const page = view.container.querySelector('[data-subagents-view]') as HTMLElement
    expect(page.getAttribute('aria-label')).toBe('子智能体')
    expect([...page.querySelectorAll('h2')].map(heading => heading.textContent)).toEqual(['子智能体'])
    expect(rendered.map(({ slot, opts }) => ({ slot, opts })).slice(0, 2)).toEqual([
      { slot: 'conversation.subagents.section.actions', opts: { entryKey: 'subagents' } },
      { slot: 'conversation.subagents.section', opts: { only: 'subagents' } },
    ])
    // The progress control reads in the head, at the title's end, and the list below it.
    expect(screen.getByRole('button', { name: '1 进行中' })).toBeTruthy()
    expect(screen.getByText('subagents body')).toBeTruthy()
    expect(page.querySelector('[data-section-page-empty]')).toBeNull()
  })

  it('says no subagents yet while the section that lists them shows nothing', () => {
    const renderSlot = ((): ReactNode => null) as SubagentsViewProps['renderSlot']
    const sections: readonly SectionPageEntry[] = [{ id: 'subagents', label: '子智能体' }]
    const props = {
      sessionId: SID, useSections: selectorOf(sections), renderSlot, openSessionView: vi.fn(), t,
    } as SubagentsViewProps
    const view = render(<SubagentsView {...props} />)
    // The statement and the line under it: an empty page says what it is waiting for.
    expect(pageLines(view)).toEqual(['暂无子智能体', '智能体委派工作时，子智能体会出现在这里。'])
  })

  it('lists the subagents from the head of the Conversation scrollport, and again when it shows another Session', () => {
    const renderSlot = ((): ReactNode => null) as SubagentsViewProps['renderSlot']
    const props = {
      sessionId: SID, useSections: selectorOf([{ id: 'subagents', label: '子智能体' }]), renderSlot,
      openSessionView: vi.fn<() => void>(), t,
    } as SubagentsViewProps
    const scrollport = scrollportAt(300)
    const view = render(<SubagentsView {...props} />, { container: scrollport.element })
    expect(scrollport.position()).toBe(0)
    scrollport.setPosition(240)
    view.rerender(<SubagentsView {...props} sessionId={'session-2' as SessionId} />)
    expect(scrollport.position()).toBe(0)
  })
})

describe('ConfigView', () => {
  it('draws its own section list and renders no trailing-actions container, since that list declares none', () => {
    interface Rendered {
      readonly slot: string
      readonly owner: object
      readonly opts: { only?: string } | undefined
    }
    const rendered: Rendered[] = []
    const renderSlot = ((key: string, owner: object, opts?: { only?: string }): ReactNode => {
      rendered.push({ slot: key, owner, opts })
      return <p>{`${opts?.only ?? ''} body`}</p>
    }) as ConfigViewProps['renderSlot']
    const sections: readonly SectionPageEntry[] = [{ id: 'servers', label: '编译服务器' }]
    const openSessionView = vi.fn<() => void>()
    const props = {
      sessionId: SID, useSections: selectorOf(sections), renderSlot, openSessionView, t,
    } as ConfigViewProps
    const view = render(<ConfigView {...props} />)
    const page = view.container.querySelector('[data-config-view]') as HTMLElement
    expect(page.getAttribute('aria-label')).toBe('配置')
    expect(rendered).toEqual([
      { slot: 'conversation.config.section', owner: { showChat: openSessionView }, opts: { only: 'servers' } },
    ])
    expect(screen.getByText('servers body')).toBeTruthy()
    const card = page.querySelector('[data-session-panel-section]') as HTMLElement
    expect([...(card.firstElementChild as HTMLElement).children].map(child => child.tagName)).toEqual(['H2'])
  })

  it('says nothing is configured yet while the section that lists the settings shows nothing', () => {
    const renderSlot = ((): ReactNode => null) as ConfigViewProps['renderSlot']
    const sections: readonly SectionPageEntry[] = [{ id: 'servers', label: '编译服务器' }]
    const props = {
      sessionId: SID, useSections: selectorOf(sections), renderSlot, openSessionView: vi.fn(), t,
    } as ConfigViewProps
    const view = render(<ConfigView {...props} />)
    expect(pageLines(view)).toEqual(['暂无配置项', '项目跨越的代码库目录与它声明的编译服务器会出现在这里。'])
  })

  it('opens at the head of the Conversation scrollport, and again when it shows another Session', () => {
    const renderSlot = ((): ReactNode => null) as ConfigViewProps['renderSlot']
    const props = {
      sessionId: SID, useSections: selectorOf([{ id: 'servers', label: '编译服务器' }]), renderSlot,
      openSessionView: vi.fn<() => void>(), t,
    } as ConfigViewProps
    const scrollport = scrollportAt(120)
    const view = render(<ConfigView {...props} />, { container: scrollport.element })
    expect(scrollport.position()).toBe(0)
    scrollport.setPosition(90)
    view.rerender(<ConfigView {...props} sessionId={'session-2' as SessionId} />)
    expect(scrollport.position()).toBe(0)
  })
})

describe('EnvironmentSection', () => {
  it('renders its rows straight into the section body', () => {
    const renderSlot = vi.fn(() => <span>row</span>)
    render(<>{EnvironmentSection({ renderSlot } as Pick<EnvironmentSectionProps, 'renderSlot'> as EnvironmentSectionProps)}</>)
    expect(renderSlot).toHaveBeenCalledWith('conversation.environment.row', {})
    expect(screen.getByText('row')).toBeTruthy()
  })
})

describe('ProjectRow', () => {
  function rowProps(over: {
    workingDirectory?: string | null
    workspacePath?: string
    cwd?: string
    home?: string
  }, open = vi.fn()) {
    const renderFactorySlot = vi.fn((_name: string, input: { label: string }) => <button type="button">{input.label}</button>)
    const props = {
      sessionId: SID,
      useProjection: (key: string) => key === 'workingDirectory' ? over.workingDirectory : undefined,
      useWorkspaces: selectorOf({
        items: over.workspacePath === undefined ? [] : [{ path: over.workspacePath, sessionIds: [SID] }],
      }),
      useSessions: selectorOf({ byId: over.cwd === undefined ? {} : { [SID]: { cwd: over.cwd } } }),
      useHost: selectorOf({ home: over.home, isLoopback: true }),
      useContextMenu: contextMenuHook(open),
      renderFactorySlot,
      t,
    } as ProjectRowProps
    return { props, renderFactorySlot, open }
  }

  function folderOf(container: HTMLElement): { name: string | null; parent: string | null } {
    const folder = container.querySelector('[data-session-panel-project] [tabindex="0"]') as HTMLElement
    const [name, parent] = [...folder.children]
    return { name: name?.textContent ?? null, parent: parent?.textContent ?? null }
  }

  it('shows the working directory as its name and parent folder, with the label and full path in the tooltip', () => {
    const { props, renderFactorySlot } = rowProps({
      workingDirectory: '/Users/me/projects/app/.worktrees/fix',
      cwd: '/Users/me/projects/app',
      workspacePath: '/Users/me/projects/app',
      home: '/Users/me',
    })
    const view = render(<ProjectRow {...props} />)
    expect(folderOf(view.container)).toEqual({ name: 'fix', parent: '~/projects/app/.worktrees' })
    fireEvent.keyDown(document.body, { key: 'Tab' })
    fireEvent.focus(view.container.querySelector('[data-session-panel-project] [tabindex="0"]') as HTMLElement)
    expect(screen.getByRole('tooltip', { hidden: true }).textContent).toBe('工作目录\n~/projects/app/.worktrees/fix')
    fireEvent.blur(view.container.querySelector('[data-session-panel-project] [tabindex="0"]') as HTMLElement)
    expect(tooltipAfterHover(view.container.querySelector('[data-session-panel-project] [tabindex="0"]') as HTMLElement))
      .toEqual({ early: false, at500: true })
    expect(renderFactorySlot).toHaveBeenCalledWith('contextMenu.button', expect.objectContaining({
      target: { kind: 'directory', value: { sessionId: SID, path: '/Users/me/projects/app/.worktrees/fix' } },
      label: '工作目录操作',
    }))
    expect(renderFactorySlot.mock.calls[0]?.[1]).not.toHaveProperty('size')
    expect(screen.getByRole('button', { name: '工作目录操作' })).toBeTruthy()
  })

  it('marks its parts for the panel\'s row rules: icon and folder in the body, then the More button as the row menu', () => {
    const view = render(<ProjectRow {...rowProps({ cwd: '/srv/app' }).props} />)
    const row = view.container.querySelector('[data-session-panel-row]') as HTMLElement
    expect(row.hasAttribute('data-session-panel-project')).toBe(true)
    expect([...row.children].map(part => part.getAttribute('data-row-part'))).toEqual(['body', 'menu'])
    const [body, menu] = [...row.children] as [HTMLElement, HTMLElement]
    expect(body.tagName).toBe('SPAN')
    expect([...body.children].map(part => part.getAttribute('data-row-part'))).toEqual(['icon', 'content'])
    expect(body.children[0]?.getAttribute('aria-hidden')).toBe('true')
    expect(body.children[1]?.textContent).toBe('app/srv')
    expect(menu.querySelector('button')?.textContent).toBe('工作目录操作')
  })

  it('falls back to the directory the Session was created in and opens the directory menu on right-click', () => {
    const { props, open } = rowProps({ cwd: '/srv/app', workspacePath: '/srv' })
    const view = render(<ProjectRow {...props} />)
    expect(folderOf(view.container)).toEqual({ name: 'app', parent: '/srv' })
    fireEvent.contextMenu(view.container.querySelector('[data-session-panel-project]') as HTMLElement)
    expect(open).toHaveBeenCalledWith({ kind: 'directory', value: { sessionId: SID, path: '/srv/app' } }, expect.anything())
  })

  it('falls back to the listing Workspace when no directory is recorded, keeping a root parent and omitting an absent one', () => {
    const atRoot = render(<ProjectRow {...rowProps({ workingDirectory: null, workspacePath: '/srv' }).props} />)
    expect(folderOf(atRoot.container)).toEqual({ name: 'srv', parent: '/' })
    atRoot.unmount()
    const atHome = render(<ProjectRow {...rowProps({ workingDirectory: '/Users/me', home: '/Users/me' }).props} />)
    expect(folderOf(atHome.container)).toEqual({ name: '~', parent: null })
  })

  it('renders nothing before the Session directory is known', () => {
    const { props } = rowProps({})
    const view = render(<ProjectRow {...props} />)
    expect(view.container.innerHTML).toBe('')
  })
})

describe('PanelFold', () => {
  type FoldProps = FactoryComponentPropsOf<'conversation.section.fold'>

  /** Render the control with the props a list passes; the renderer's standard seats are left out, as the control reads none. */
  function fold(expanded: boolean) {
    const onToggle = vi.fn<() => void>()
    const props = {
      expanded, onToggle,
      label: expanded ? 'Show less' : 'Show 14 more',
      name: expanded ? 'Show less (subagents)' : 'Show 14 more (subagents)',
    } as Pick<FoldProps, 'expanded' | 'label' | 'name' | 'onToggle'> as FoldProps
    const view = render(<PanelFold {...props} />)
    return { onToggle, row: view.container.firstElementChild as HTMLElement }
  }

  it('is a panel row whose body is the button, with a down chevron in the icon part while rows are held back', () => {
    const { row, onToggle } = fold(false)
    expect(row.getAttribute('data-session-panel-row')).toBe('fold')
    expect([...row.children].map(part => `${part.tagName}:${part.getAttribute('data-row-part') ?? ''}`)).toEqual(['BUTTON:body'])
    const button = screen.getByRole('button', { name: 'Show 14 more (subagents)' })
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect([...button.children].map(part => part.getAttribute('data-row-part'))).toEqual(['icon', 'content'])
    expect(button.children[0]?.getAttribute('aria-hidden')).toBe('true')
    expect(button.querySelector('svg')?.getAttribute('data-icon')).toBe('dsw-icon-chevron-down-outline-regular')
    expect(button.children[1]?.textContent).toBe('Show 14 more')
    fireEvent.click(button)
    expect(onToggle).toHaveBeenCalledOnce()
  })

  it('points the chevron up and reports expanded once the list shows every row', () => {
    const { row } = fold(true)
    const button = screen.getByRole('button', { name: 'Show less (subagents)' })
    expect(button.getAttribute('aria-expanded')).toBe('true')
    expect(row.querySelector('svg')?.getAttribute('data-icon')).toBe('dsw-icon-chevron-up-outline-regular')
    expect(row.querySelector('[data-row-part="content"]')?.textContent).toBe('Show less')
  })
})

describe('PanelDetails', () => {
  /** Render the details with the props a row passes; the renderer's standard seats are left out, as the details read none. */
  function details(input: PanelDetailsProps): HTMLElement {
    const view = render(<PanelDetails {...input as FactoryComponentPropsOf<'conversation.section.details'>} />)
    return view.container.querySelector('[data-session-panel-details]') as HTMLElement
  }

  it('stacks the title, lines, state, and measures in order, each measure after the icon of its kind', () => {
    const root = details({
      title: 'Survey open-source harnesses',
      lines: ['Owner: open-source-arch'],
      status: { state: 'done', label: 'Completed' },
      facts: [{ kind: 'tokens', label: '3.3M tok' }, { kind: 'duration', label: '6m 56s' }],
    })
    expect([...root.children].map(child => child.textContent))
      .toEqual(['Survey open-source harnesses', 'Owner: open-source-arch', 'Completed', '3.3M tok6m 56s'])
    expect(root.children[2]?.querySelector('[data-state="done"]')).not.toBeNull()
    const facts = [...(root.children[3] as HTMLElement).children]
    expect(facts.map(fact => [fact.getAttribute('data-fact'), fact.querySelector('svg')?.getAttribute('data-icon')])).toEqual([
      ['tokens', 'dsw-icon-database-outline-regular'],
      ['duration', 'dsw-icon-clock-outline-regular'],
    ])
    expect(facts.every(fact => fact.firstElementChild?.getAttribute('aria-hidden') === 'true')).toBe(true)
  })

  it('renders only the title when nothing else is given', () => {
    expect(details({ title: 'sleep 30' }).children).toHaveLength(1)
  })

  it('starts with the lines when the title is omitted', () => {
    const root = details({ lines: ['bash'], status: { state: 'ongoing', label: 'running' } })
    expect([...root.children].map(child => child.textContent)).toEqual(['bash', 'running'])
  })
})

describe('dictionaries', () => {
  it('keeps the English dictionary key-identical to the Chinese source of truth', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
  })
})
