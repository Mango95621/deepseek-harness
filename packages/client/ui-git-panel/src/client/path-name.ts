/**
 * File names for labels that have room for the name only.
 *
 * Kept apart from `rtl-path.ts` (display shaping) and `repo-list.ts` (list
 * semantics): the repository switcher's workspace hint and the file browser's
 * notice both name a workspace file that the host reports by absolute path, and
 * two copies of the split rule drift the moment one of them learns about a
 * separator the other does not.
 */

/** Last path segment, POSIX or Windows.
 * @param path - the path to take the segment from.
 * @returns the text after its last separator, or the whole path when it has none.
 */
export function baseName(path: string): string {
  const parts = path.split(/[\\/]/)
  /* v8 ignore next -- split always yields at least one element, so the index is never
   * undefined; the fallback only satisfies noUncheckedIndexedAccess. */
  return parts[parts.length - 1] ?? path
}
