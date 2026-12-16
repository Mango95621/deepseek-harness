/**
 * The mounted Git panel's root element, published to the panes below it.
 *
 * A dialog raised from inside the panel can render into this element instead of
 * `document.body`: its backdrop then covers the panel only, not the whole
 * browser window. That is what "keep it in the Git panel" means for the Git
 * Flow dialogs — opening them must not dim the conversation or the editor
 * beside the panel.
 *
 * The value is the `.gp-panel` node itself (positioned, so an absolute overlay
 * fills it); null before mount or outside a panel, where callers fall back to
 * the viewport-level portal.
 */
import { createContext, useContext } from 'react'

/** Root element of the enclosing Git panel, or null where no panel is mounted. */
export const PanelRootContext = createContext<HTMLElement | null>(null)

/**
 * The Git panel this component renders inside.
 * @returns the panel's root element, or null for a caller outside any panel,
 *   which must fall back to the viewport-level portal.
 */
export function usePanelRoot(): HTMLElement | null {
  return useContext(PanelRootContext)
}
