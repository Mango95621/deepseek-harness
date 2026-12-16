/**
 * Narrowing helpers for the host's `ok`/`error` result unions.
 *
 * Every suite asserts the outcome first (`expect(res.ok).toBe(true)`) and then
 * reads the payload; an unrelated expectation does not narrow a discriminated
 * union, so each of those reads needs the narrowing the assertion already
 * states. These helpers keep the one-line shape and fail loudly when the result
 * and the assertion disagree.
 */

/** The success member of an `ok`/`error` result union. */
export type Succeeded<R> = Extract<R, { readonly ok: true }>

/** The failure member of an `ok`/`error` result union. */
export type Failed<R> = Extract<R, { readonly ok: false }>

/**
 * Narrow a result to its success member.
 * @param result - the union member to read the success payload from.
 * @returns the same object, typed as the success member.
 * @throws when the result reports a failure.
 */
export function succeeded<R extends { readonly ok: boolean }> (result: R): Succeeded<R> {
  if (!result.ok) throw new Error('expected a successful result')
  return result as Succeeded<R>
}

/**
 * Narrow a result to its failure member.
 * @param result - the union member to read the failure payload from.
 * @returns the same object, typed as the failure member.
 * @throws when the result reports a success.
 */
export function failed<R extends { readonly ok: boolean }> (result: R): Failed<R> {
  if (result.ok) throw new Error('expected a failed result')
  return result as Failed<R>
}
