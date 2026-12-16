import { useState } from 'react'
import { queryAs, type GitPanelRemote } from './rpc.ts'
import type { GitQuery, GitQueryResult } from './types.ts'
import type { DiffBase } from './views/diff/diff-types.ts'
import { useVisibleRequest } from './use-visible-request.ts'
import type { QueryKey } from './query-key.ts'

type ImageState =
  | { readonly kind: 'idle' | 'loading' | 'failed' }
  | { readonly kind: 'ready'; readonly res: Extract<GitQueryResult, { kind: 'image-diff' }> }

/**
 * Image sides are a second query stage and must respect visibility too.
 * @param remote - the git panel remote; undefined while the panel has no connection.
 * @param sessionId - the session whose repository is being read.
 * @param path - the file whose two sides are compared.
 * @param base - the side the diff compares against.
 * @param commit - the commit holding the old side when `base` is `'commit'`.
 * @param rev - the revision holding the old side when `base` is `'rev'`.
 * @param visible - whether the image diff is on screen; a hidden one issues no request.
 * @returns the image query state for the current inputs; a state saved for other
 *   inputs reads as idle, and a rejected request or a reply the host refused reads as failed.
 */
export function useImageDiff(
  remote: GitPanelRemote | undefined,
  sessionId: string | undefined,
  path: string | undefined,
  base: DiffBase | undefined,
  commit: string | undefined,
  rev: string | undefined,
  visible: boolean,
): ImageState {
  const queryKey: QueryKey = [sessionId, path, base, commit, rev]
  const [saved, setSaved] = useState<{ queryKey: QueryKey; value: ImageState }>({ queryKey, value: { kind: 'idle' } })
  const matches = (key: QueryKey): boolean => key.length === queryKey.length && key.every((part, index) => part === queryKey[index])
  const target = visible && remote !== undefined && sessionId !== undefined && path !== undefined && base !== undefined
  useVisibleRequest(queryKey, target, async (isCurrent) => {
    /* v8 ignore next -- the gate handed to useVisibleRequest is this same conjunction, so it cannot fire */
    if (remote === undefined || sessionId === undefined || path === undefined || base === undefined) return
    setSaved(prev => matches(prev.queryKey) && prev.value.kind === 'ready' ? prev : { queryKey, value: { kind: 'loading' } })
    const query: GitQuery = base === 'commit' && commit !== undefined
      ? { kind: 'image-diff', path, base: 'commit', commit }
      : base === 'rev' && rev !== undefined
        ? { kind: 'image-diff', path, base: 'rev', rev }
        : base === 'staged' ? { kind: 'image-diff', path, base: 'staged' } : { kind: 'image-diff', path, base: 'worktree' }
    const res = await remote.query({ sessionId, query })
    if (!isCurrent()) return
    const image = queryAs(res, 'image-diff')
    setSaved({ queryKey, value: image !== null ? { kind: 'ready', res: image } : { kind: 'failed' } })
  }, () => setSaved({ queryKey, value: { kind: 'failed' } }))
  return matches(saved.queryKey) ? saved.value : { kind: 'idle' }
}
