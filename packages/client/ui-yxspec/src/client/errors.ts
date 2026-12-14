/**
 * The one place a rejection becomes the sentence an operator reads.
 *
 * Every surface in this package reports a refused write with the host's own words, and the value a
 * rejected promise carries is typed `unknown`: the reason has to be readable whichever way the
 * host raised it, and one module owning that keeps five sections from each deciding differently.
 * @module @deepseek-ai/dsh-client-ui-yxspec/errors
 */

/**
 * An error's message.
 * @param error - the value a rejection carried.
 * @returns the message of an `Error`, or the value's own text otherwise.
 */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
