/**
 * One-shot "reveal this row" request for a virtualized list's Find navigation.
 *
 * The mount window has to follow the scroll container. Snapping it onto the
 * active match on every render drags it back to a row the reader scrolled away
 * from, leaving the viewport inside a spacer band — a blank pane (issue #201).
 * A reveal is therefore a request, not a derived state: it lives for the frames
 * that mount and centre the match, then clears itself so later scrolling is
 * never pulled back.
 *
 * The caller memoizes a request by exact match and view, not merely row. Its
 * identity distinguishes new hits on the same row from viewport-only renders.
 */
import { useLayoutEffect, useState, type RefObject } from 'react'

/**
 * Follow one reveal request and report the row the window should centre on.
 *
 * The request is honoured once: after the match has been scrolled into view the
 * hook stops reporting it, so later scrolling is not pulled back to it.
 * @param request - the pending reveal request, or null when none is pending.
 * @param visible - whether the list holding the row is showing; hiding pauses an unfinished request without replaying it on return.
 * @param markRef - ref to the element marking the target row, scrolled into view when it has layout.
 * @returns the row to centre on while the request is pending, or null when none is.
 */
export function useRevealRow(
  request: { readonly row: number } | null,
  visible: boolean,
  markRef: RefObject<HTMLElement | null>,
): number | null {
  const [finished, setFinished] = useState<typeof request>(null)
  // Use only this render's target. Hiding pauses an unfinished request but
  // showing the view again does not replay an already finished jump.
  const pending = visible && request !== finished ? request : null
  useLayoutEffect(() => {
    if (pending === null) return
    let cancelled = false
    let release: number | undefined
    const id = requestAnimationFrame(() => {
      if (cancelled) return
      const mark = markRef.current
      if (mark !== null && mark.getClientRects().length > 0) {
        mark.scrollIntoView({ block: 'center', inline: 'nearest' })
      }
      // Give the scroll event one frame to update the viewport tracker before
      // releasing the temporary match window.
      release = requestAnimationFrame(() => { if (!cancelled) setFinished(pending) })
    })
    return () => {
      cancelled = true
      cancelAnimationFrame(id)
      if (release !== undefined) cancelAnimationFrame(release)
    }
  }, [pending, markRef])
  return pending?.row ?? null
}
