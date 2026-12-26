/**
 * The section pages: one card per registered section over the conversation's
 * scrollport. Each page is a Conversation View that draws the sections one
 * package registers into its own list, so a section keeps its title, its
 * actions, and its body wherever the page puts it and gains the width the
 * whole transcript column offers. A page with nothing to show — no section
 * registered, or every section rendering nothing — says so rather than
 * presenting an empty column. The project configuration dialog draws the same
 * cards for the project a Workspace row chose.
 */
import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import {
  IconLayersOutlineRegular, IconQueueOutlineRegular, Modal,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { EnvironmentViewProps, ProjectConfigDialogProps, SubagentsViewProps } from './slots.ts'
import css from './SectionPages.module.css'

/**
 * One section card: the title the page gives it, the trailing controls of that
 * section's actions slot, and the section's own body. A section whose body
 * renders nothing hides its card, title included, through the stylesheet's
 * `:has()` rules.
 */
function SectionCard({ id, label, actions, body }: {
  readonly id: string
  readonly label: string
  /** Trailing controls; a page whose section list declares no actions slot passes none. */
  readonly actions?: ReactNode
  readonly body: ReactNode
}): ReactNode {
  const titleId = `dsh-section-${id}`
  return (
    <section className={css.card} aria-labelledby={titleId} data-session-panel-section={id}>
      <div className={css.head}>
        <h2 id={titleId} className={css.title}>{label}</h2>
        {actions === undefined ? null : <div className={css.actions}>{actions}</div>}
      </div>
      <div className={css.body}>{body}</div>
    </section>
  )
}

/**
 * Whether one card is hidden, reading the same conditions the stylesheet's
 * `:has()` rules hide it by: the body renders into a slot outlet, so a card is
 * empty when that outlet holds nothing, or when its only child is an outlet
 * that holds nothing — the section's own body rendered an empty row list.
 * @param card - one rendered section card.
 * @returns true when the card shows no content.
 */
function cardIsEmpty(card: Element): boolean {
  const body = card.querySelector(`:scope > .${css.body}`)
  /* v8 ignore next -- the page always draws the body it just measured. */
  if (body === null) return true
  const outlets = [...body.querySelectorAll('[data-slot]')]
  // A slot renderer that wraps nothing leaves the body itself as the outlet.
  if (outlets.length === 0) return body.childNodes.length === 0
  return outlets.every((outlet) => {
    if (outlet.childNodes.length === 0) return true
    const only = outlet.childNodes.length === 1 ? outlet.firstElementChild : null
    return only !== null && only.matches('[data-slot]') && only.childNodes.length === 0
  })
}

/**
 * Whether a page shows nothing: it drew no card, or every card it drew is
 * empty. The measurement follows the rendered cards, because a section decides
 * its own emptiness at render time and the page cannot know it otherwise.
 * @param page - the page element.
 * @returns true when the page has nothing to show.
 */
function pageIsEmpty(page: Element): boolean {
  const cards = [...page.querySelectorAll('[data-session-panel-section]')]
  return cards.every(cardIsEmpty)
}

/**
 * Follow whether the page shows nothing, and re-measure when the cards'
 * contents change — a section that gains or loses its rows is the page gaining
 * or losing its content, and only the DOM records that.
 * @param page - the page element to measure.
 * @returns true while the page has nothing to show.
 */
function usePageEmpty(page: RefObject<HTMLElement | null>): boolean {
  const [empty, setEmpty] = useState(false)
  useLayoutEffect(() => {
    const element = page.current
    /* v8 ignore next -- the ref is attached before layout effects run. */
    if (element === null) return
    const measure = (): void => { setEmpty(pageIsEmpty(element)) }
    measure()
    if (typeof MutationObserver === 'undefined') return
    const observer = new MutationObserver(measure)
    observer.observe(element, { childList: true, subtree: true })
    return () => { observer.disconnect() }
  }, [page])
  return empty
}

/**
 * Open the page at the head of its scrollport. Every View renders into the one
 * Conversation scrollport, so it still holds the position the View before this
 * one left — the transcript's floor, most often. A page keeps no reading
 * position of its own, so it starts at its head whenever it is activated.
 * @param page - the page element, which renders inside the scrollport.
 * @param sessionId - the Session the page shows; another Session's page starts at its head too.
 */
function usePageHead(page: RefObject<HTMLElement | null>, sessionId: SessionId): void {
  useLayoutEffect(() => {
    const element = page.current
    /* v8 ignore next -- the ref is attached before layout effects run. */
    if (element === null) return
    const scroller = element.closest<HTMLElement>('[data-conversation-scroll]')
    if (scroller === null) return
    scroller.scrollTop = 0
  }, [page, sessionId])
}

/**
 * The placeholder a page with nothing to show draws: a glyph over the line
 * that states the page is empty, and under it the line that says what will
 * appear here, so an empty page tells the operator what it is waiting for.
 */
function PageEmpty({ icon, text, detail }: {
  readonly icon: ReactNode
  readonly text: string
  /** What the page shows once it has content; omitted for a page with no such fact to state. */
  readonly detail?: string
}): ReactNode {
  return (
    <div className={css.empty} data-section-page-empty="">
      <span className={css.emptyIcon} aria-hidden="true">{icon}</span>
      <p className={css.emptyText}>{text}</p>
      {detail === undefined ? null : <p className={css.emptyDetail}>{detail}</p>}
    </div>
  )
}

/**
 * Render every section of the Environment page as a card, in the order the
 * section roster gives.
 * @param props - the Session, the section roster, the child renderer, the View selection, and copy.
 * @returns the Environment page.
 */
export function EnvironmentView({ sessionId, useSections, renderSlot, openSessionView, t }: EnvironmentViewProps): ReactNode {
  const sections = useSections(entries => entries)
  const page = useRef<HTMLDivElement | null>(null)
  const empty = usePageEmpty(page)
  usePageHead(page, sessionId)
  // One owner value for every section: the way back to the composer, which
  // only the Chat View holds.
  const owner = { showChat: openSessionView }
  return (
    <div ref={page} className={css.page} data-environment-view="" aria-label={t('view.environment')}>
      {empty ? (
        <PageEmpty
          icon={<IconLayersOutlineRegular size={24} />}
          text={t('empty.environment')}
          detail={t('empty.environmentDetail')}
        />
      ) : null}
      {sections.map(section => (
        <SectionCard
          key={section.id}
          id={section.id}
          label={section.label}
          actions={renderSlot('conversation.environment.section.actions', {}, { entryKey: section.id })}
          body={renderSlot('conversation.environment.section', owner, { only: section.id })}
        />
      ))}
    </div>
  )
}

/**
 * Render every section of the Subagents page as a card, in the order the
 * section roster gives.
 * @param props - the Session, the section roster, the child renderer, the View selection, and copy.
 * @returns the Subagents page.
 */
export function SubagentsView({ sessionId, useSections, renderSlot, openSessionView, t }: SubagentsViewProps): ReactNode {
  const sections = useSections(entries => entries)
  const page = useRef<HTMLDivElement | null>(null)
  const empty = usePageEmpty(page)
  usePageHead(page, sessionId)
  const owner = { showChat: openSessionView }
  return (
    <div ref={page} className={css.page} data-subagents-view="" aria-label={t('view.subagents')}>
      {empty ? (
        <PageEmpty
          icon={<IconQueueOutlineRegular size={24} />}
          text={t('empty.subagents')}
          detail={t('empty.subagentsDetail')}
        />
      ) : null}
      {sections.map(section => (
        <SectionCard
          key={section.id}
          id={section.id}
          label={section.label}
          actions={renderSlot('conversation.subagents.section.actions', {}, { entryKey: section.id })}
          body={renderSlot('conversation.subagents.section', owner, { only: section.id })}
        />
      ))}
    </div>
  )
}

/** The body of the project configuration dialog: one card per registered section. */
function ProjectConfigBody({ workspaceId, useSections, renderSlot, t }: {
  readonly workspaceId: WorkspaceId
  readonly useSections: ProjectConfigDialogProps['useSections']
  readonly renderSlot: ProjectConfigDialogProps['renderSlot']
  readonly t: ProjectConfigDialogProps['t']
}): ReactNode {
  const sections = useSections(entries => entries)
  const page = useRef<HTMLDivElement | null>(null)
  const empty = usePageEmpty(page)
  const owner = { workspaceId }
  return (
    <div ref={page} className={css.page} data-config-dialog="">
      {empty ? (
        <div className={css.configEmpty} data-section-page-empty="">
          <p className={css.emptyText}>{t('empty.config')}</p>
          <p className={css.emptyDetail}>{t('empty.configDetail')}</p>
        </div>
      ) : null}
      {sections.map(section => (
        <SectionCard
          key={section.id}
          id={section.id}
          label={section.label}
          body={renderSlot('conversation.config.section', owner, { only: section.id })}
        />
      ))}
    </div>
  )
}

/**
 * Render the project configuration dialog opened from a project row's menu.
 * @param props - the dialog request, section roster, child renderer, close action, and copy.
 * @returns the modal for the requested project, or null while none is open.
 */
export function ProjectConfigDialog({
  useRequest, useSections, renderSlot, close, t,
}: ProjectConfigDialogProps): ReactNode {
  const request = useRequest(value => value)
  if (request === null) return null
  return (
    <Modal
      open
      onClose={close}
      title={t('project.edit')}
      closeLabel={t('project.close')}
      className={css.configDialog as string}
      bodyClassName={css.configBody as string}
    >
      <ProjectConfigBody
        key={request.workspaceId}
        workspaceId={request.workspaceId}
        useSections={useSections}
        renderSlot={renderSlot}
        t={t}
      />
    </Modal>
  )
}
