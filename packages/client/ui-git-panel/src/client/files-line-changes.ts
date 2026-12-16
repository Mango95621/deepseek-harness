import type { FileLineChange, GitQueryResult, GitSnapshot } from './types.ts'

/** Line changes the host attributed to one file, together with the root and
 * head they were computed against. */
export interface FileLineChanges {
  /** The checkout the changes belong to. */
  readonly root: string
  /** The head the host computed the changes at, or null when it named none. */
  readonly head: string | null
  readonly changes: readonly FileLineChange[]
}

/** Whether the editor can mark line changes for the file on screen, and why it
 * cannot when it cannot. */
export type FileLineComparison =
  | ({ readonly kind: 'available' } & FileLineChanges)
  | { readonly kind: 'unavailable'; readonly root: string; readonly attemptedHead: GitSnapshot['head'] | undefined }
  | { readonly kind: 'saved'; readonly root: string }

/** The root and head one file-content reply was read at. */
export type FileHead = { readonly root: string; readonly head: GitSnapshot['head'] }

/** Keep the last sample when the controller samples another checkout or the
 * browser rehydrates before its root resolves; never transfer it across roots.
 * @param previous - the head remembered so far.
 * @param root - the root the new sample belongs to, or null when it is unknown.
 * @param head - the head the new sample reported, or undefined when the read
 * has not resolved a head yet.
 * @returns the head to remember.
 */
export function rememberFileHead(previous: FileHead | undefined, root: string | null, head: GitSnapshot['head'] | undefined): FileHead | undefined {
  if (root === null) return previous
  if (head !== undefined) return { root, head }
  return previous?.root === root ? previous : undefined
}

/** Coordinates are meaningful only for the exact content and root in this reply.
 * @param path - the file the editor is showing.
 * @param reply - the file-content reply to read.
 * @returns the line changes when the reply is for that path and carries a root,
 * head and changes; undefined otherwise.
 */
export function fileLineChanges(path: string, reply: Extract<GitQueryResult, { kind: 'file-content' }>): FileLineChanges | undefined {
  if (reply.path !== path || reply.root === undefined || reply.content === undefined
    || reply.lineChangesHead === undefined || reply.lineChanges === undefined) return undefined
  return { root: reply.root, head: reply.lineChangesHead, changes: reply.lineChanges }
}

/** Snapshot heads are abbreviated; a change in abbreviation alone isn't a new base.
 * @param responseHead - the head the file-content reply reported.
 * @param sampledHead - the head of the current snapshot.
 * @returns true when the reply's coordinates are still against that head.
 */
export function matchesLineChangesHead(responseHead: FileLineChanges['head'], sampledHead: GitSnapshot['head']): boolean {
  return responseHead === null || sampledHead === null ? responseHead === sampledHead : sampledHead !== '' && responseHead.startsWith(sampledHead)
}

/** Index one file's line changes for the renderer, dropping entries whose
 * coordinates fall outside the buffer.
 * @param changes - the host's line changes for the file.
 * @param lines - the number of lines the buffer has.
 * @returns the changed rows by line number, and the deleted runs keyed by the
 * line they follow.
 */
export function indexLineChanges(changes: readonly FileLineChange[], lines: number): {
  readonly rows: ReadonlyMap<number, 'added' | 'modified'>
  readonly gaps: ReadonlyMap<number, number>
} {
  const rows = new Map<number, 'added' | 'modified'>()
  const gaps = new Map<number, number>()
  for (const change of changes) {
    if (!Number.isSafeInteger(change.count) || change.count <= 0) continue
    if (change.kind === 'deleted') {
      if (Number.isSafeInteger(change.after) && change.after >= 0 && change.after <= lines) gaps.set(change.after, change.count)
    } else {
      const end = change.start + change.count - 1
      if (!Number.isSafeInteger(change.start) || change.start < 1 || end > lines) continue
      for (let line = change.start; line <= end; line++) rows.set(line, change.kind)
    }
  }
  return { rows, gaps }
}
