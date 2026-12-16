import type { GitRemote, GitSnapshot } from './types.ts'
import type { GitKey } from './locales.ts'

/** Separately pushing a tag needs a configured destination, not a branch.
 * @param snapshot - current Git state.
 * @returns the remotes a standalone tag push may target, or undefined when the
 * host reports no tag-push capability.
 */
export function tagPushRemotes(snapshot: GitSnapshot | null): readonly string[] | undefined {
  return snapshot?.capabilities?.tagPush === true ? snapshot.pushRemotes : undefined
}

/** Keep existing accessible names; append the scope only to the explanatory copy.
 * @param snapshot - current Git state.
 * @param text - explanatory copy for the push control.
 * @param t - locale lookup for this package's Git keys.
 * @returns `text` with the follow-tags hint appended, or `text` unchanged when
 * the host reports no tag-push capability.
 */
export function withFollowTagsHint(snapshot: GitSnapshot, text: string, t: (key: GitKey) => string): string {
  return snapshot.capabilities?.tagPush === true ? `${text}\n${t('status.followTagsHint')}` : text
}

/**
 * Why this branch cannot fast-forward an ordinary push, or null when nothing
 * but its own ahead count stands in the way. This is the one place the
 * preconditions live: `canPush` derives the control's answer from it, and the
 * commit-and-push chain asks it of the fresh post-commit snapshot. Being level
 * with the upstream is not a blocker here — `canPush` adds the ahead count the
 * control needs, while a commit about to land does not have one yet.
 */
export type PushBlockReason = 'detached' | 'unborn' | 'no-upstream' | 'behind'

/**
 * The reason `snapshot` cannot take a plain `git push`, by the first
 * precondition it fails.
 * @param snapshot - current Git state.
 * @returns the blocking reason, or null when only the branch's own ahead count
 * remains.
 */
export function pushBlockedReason(snapshot: GitSnapshot): PushBlockReason | null {
  if (snapshot.branch === null) return 'detached'
  if (snapshot.unborn === true) return 'unborn'
  if (snapshot.remote === null || snapshot.hasUpstream !== true) return 'no-upstream'
  if (snapshot.behind > 0) return 'behind'
  return null
}

/** Offer only ordinary pushes from a branch strictly ahead of its upstream.
 * @param snapshot - current Git state.
 * @returns whether a plain push would fast-forward the upstream.
 */
export function canPush(snapshot: GitSnapshot): boolean {
  return pushBlockedReason(snapshot) === null && snapshot.ahead > 0
}

/**
 * Offer the merge-based sync when the branch is diverged: fetch the upstream,
 * merge it into HEAD, then push the ordinary way. The merge is additive (a
 * merge commit, never a rewrite), and the push it enables is a fast-forward
 * because the upstream tip is now an ancestor. Gated on the host capability:
 * a host that predates the action must not be sent one it would reject.
 * @param snapshot - current Git state.
 * @returns whether the branch has diverged from its upstream on a host that
 * supports the fetch-merge-push sync.
 */
export function canSync(snapshot: GitSnapshot): boolean {
  return snapshot.capabilities?.syncMerge === true
    && snapshot.hasUpstream === true
    && snapshot.branch !== null
    && snapshot.ahead > 0 && snapshot.behind > 0
}

/**
 * The remotes that can be attached as upstream: every remote whose same-named
 * branch points at HEAD. A host that predates the list sends nothing, which
 * reads as "no candidate" — the panel then keeps offering `publish`.
 * @param snapshot - current Git state.
 * @returns the remotes whose same-named branch points at HEAD; empty when the
 * host sends no candidate list.
 */
export function upstreamCandidates(snapshot: GitSnapshot): readonly GitRemote[] {
  return snapshot.remoteCandidates ?? []
}

/**
 * Offer attaching the upstream when at least one remote already carries a
 * same-named branch at HEAD: the only missing piece is the local tracking
 * config, so `push -u` would push nothing. The client always asks which remote
 * to attach (origin preselected); the host re-checks the chosen ref before
 * writing the config.
 * @param snapshot - current Git state.
 * @returns whether the branch can be given an upstream without pushing.
 */
export function canSetUpstream(snapshot: GitSnapshot): boolean {
  return snapshot.hasUpstream !== true
    && snapshot.branch !== null
    && snapshot.unborn !== true
    && snapshot.head !== null && snapshot.head !== ''
    && upstreamCandidates(snapshot).length > 0
}

/**
 * Offer publishing when the current branch exists only locally: it has no
 * upstream yet, HEAD is on a branch (not detached), there is at least one
 * commit to send (an unborn branch has nothing to push), and a remote exists to
 * create the branch on. A same-named remote branch at HEAD is not published —
 * it is merely attached (`canSetUpstream`), so the two states never overlap.
 * Creating a same-named branch on the remote cannot overwrite anything, so this
 * needs no ahead/behind reconciliation.
 * @param snapshot - current Git state.
 * @returns whether the branch can be created on a remote and published.
 */
export function canPublish(snapshot: GitSnapshot): boolean {
  return snapshot.hasUpstream !== true
    && upstreamCandidates(snapshot).length === 0
    && snapshot.branch !== null
    && snapshot.unborn !== true
    && snapshot.head !== null && snapshot.head !== ''
    && snapshot.remote !== null
}

/** The remote write the sync controls offer for this snapshot; null = none. */
export type PushIntent = 'sync' | 'push' | 'set-upstream' | 'publish'

/** One source for every push-shaped control, so a branch that cannot be pushed
 * can still be attached or published (and no two states can ever both show).
 * @param snapshot - current Git state.
 * @returns the remote write to offer, or null when this branch offers none.
 */
export function pushIntent(snapshot: GitSnapshot): PushIntent | null {
  if (canSync(snapshot)) return 'sync'
  if (canPush(snapshot)) return 'push'
  if (canSetUpstream(snapshot)) return 'set-upstream'
  if (canPublish(snapshot)) return 'publish'
  return null
}
