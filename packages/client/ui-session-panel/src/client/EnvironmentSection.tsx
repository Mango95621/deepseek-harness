/** Built-in Environment section: one shared title over the rows other plugins register. */
import type { ReactNode } from 'react'
import type { EnvironmentSectionProps } from './slots.ts'

/**
 * Render the Environment rows straight into the section body, so a section
 * without rows renders nothing and the view hides its card.
 * @param props - the child renderer.
 * @returns the row outlet.
 */
export function EnvironmentSection({ renderSlot }: EnvironmentSectionProps): ReactNode {
  return renderSlot('conversation.session.panel.environment.row', {})
}
