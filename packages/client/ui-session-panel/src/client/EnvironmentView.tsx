/**
 * The Environment View: one card per registered section over the conversation's
 * scrollport. It is the page the floating Session panel's sections moved into,
 * so a section keeps its title, its actions, and its body and gains the width
 * the whole transcript column offers.
 */
import type { ReactNode } from 'react'
import type { EnvironmentViewProps } from './slots.ts'
import css from './EnvironmentView.module.css'

/**
 * Render every section as a card, in the order the section roster gives. A
 * section whose body renders nothing hides its card, title included, through
 * the same rule the panel used.
 * @param props - the section roster, the child renderer, the View selection, and copy.
 * @returns the Environment page.
 */
export function EnvironmentView({ useSections, renderSlot, openSessionView, t }: EnvironmentViewProps): ReactNode {
  const sections = useSections(entries => entries)
  // One owner value for every section: the way back to the composer, which
  // only the Chat View holds.
  const owner = { showChat: openSessionView }
  return (
    <div className={css.page} data-environment-view="" aria-label={t('view.environment')}>
      {sections.map((section) => {
        const titleId = `dsh-environment-section-${section.id}`
        return (
          <section key={section.id} className={css.card} aria-labelledby={titleId} data-session-panel-section={section.id}>
            <div className={css.head}>
              <h2 id={titleId} className={css.title}>{section.label}</h2>
              <div className={css.actions}>
                {renderSlot('conversation.environment.section.actions', {}, { entryKey: section.id })}
              </div>
            </div>
            <div className={css.body}>
              {renderSlot('conversation.environment.section', owner, { only: section.id })}
            </div>
          </section>
        )
      })}
    </div>
  )
}
