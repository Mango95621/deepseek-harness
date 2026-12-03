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
 * @param props - the section roster, the child renderer, and copy.
 * @returns the Environment page.
 */
export function EnvironmentView({ useSections, renderSlot, t }: EnvironmentViewProps): ReactNode {
  const sections = useSections(entries => entries)
  return (
    <div className={css.page} data-environment-view="" aria-label={t('view.environment')}>
      {sections.map((section) => {
        const titleId = `dsh-environment-section-${section.id}`
        return (
          <section key={section.id} className={css.card} aria-labelledby={titleId} data-session-panel-section={section.id}>
            <div className={css.head}>
              <h2 id={titleId} className={css.title}>{section.label}</h2>
              <div className={css.actions}>
                {renderSlot('conversation.session.panel.section.actions', {}, { entryKey: section.id })}
              </div>
            </div>
            <div className={css.body}>
              {renderSlot('conversation.session.panel.section', {}, { only: section.id })}
            </div>
          </section>
        )
      })}
    </div>
  )
}
