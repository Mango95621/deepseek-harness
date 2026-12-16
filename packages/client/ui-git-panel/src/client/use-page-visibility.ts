import { useEffect, useState } from 'react'
import { pageVisibility } from './visibility.ts'

/**
 * Subscribe a component to the platform page-visibility source, so hidden
 * panes re-render when the tab comes back.
 * @returns true while the document is not hidden; starts from the current
 *   state rather than a fixed default.
 */
export function usePageVisibility(): boolean {
  const [visible, setVisible] = useState(() => pageVisibility.isVisible())
  useEffect(() => {
    const sync = (): void => setVisible(pageVisibility.isVisible())
    const unsubscribe = pageVisibility.subscribe(sync)
    sync()
    return unsubscribe
  }, [])
  return visible
}
