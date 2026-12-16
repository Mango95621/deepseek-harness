/** Standard slot projection → the session's shared checkout lifecycle. */
import type { UseProjection } from './follow-checkout.ts'
import { useCheckouts } from './registry.ts'

const NO_PROJECTION: UseProjection = () => undefined

/**
 * The session's checkout state, with the working directory taken from the
 * caller's slot projection when one is passed.
 * @param sessionId - the session to follow, or undefined when there is none.
 * @param active - whether a surface is visible; nothing is read while it is not.
 * @param useProjection - the caller's slot projection, which supplies the session's working directory.
 * @param discover - whether checkout discovery may run for this surface.
 * @returns the shared checkout state for the session.
 */
export function useSessionCheckouts(
  sessionId: string | undefined, active: boolean, useProjection?: UseProjection, discover = true,
): ReturnType<typeof useCheckouts> {
  const useWorkingDirectory = useProjection ?? NO_PROJECTION
  const projected = useWorkingDirectory('workingDirectory')
  const directory = typeof projected === 'string' && projected !== '' ? projected : null
  return useCheckouts(sessionId, active, directory, discover)
}
