/**
 * Which project a blank home is about.
 *
 * The onboarding gate rides `conversation.hero.frame`, whose owner share belongs to the
 * conversation package and carries no project — a HOC layer that demanded one would force
 * every other layer's props to depend on this package's needs. The gate therefore resolves
 * the project itself, from the same two catalogues every other client surface reads.
 *
 * A blank home has no session and so no working directory to go by, which leaves the
 * catalogues:
 *
 * 1. the workspace owning the current main-view session, when there is one;
 * 2. otherwise the single registered project — with exactly one there is nothing to
 *    disambiguate;
 * 3. otherwise nothing.
 *
 * The third case is a real answer rather than a failure. A deployment holding two projects
 * and no selection genuinely does not know which one the operator is looking at, and the
 * wizard says so instead of gating the wrong project's specification. The rule is pure so
 * the gate and its tests agree on it without either owning a Context.
 *
 * There is a fourth input the gate adds on top: the project a walk of the wizard itself
 * created. Step 1 is where a project comes into existence, so for one moment the catalogues
 * cannot name it — and because a project with no roots has no path for `create` to match on,
 * every reload would otherwise create a second one. {@link resolveOnboardingProject} layers
 * that record over the catalogue rule without weakening it.
 * @module @deepseek-ai/dsh-client-ui-yxspec/project
 */

import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId, WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'

/**
 * Resolve which project the blank home belongs to.
 *
 * Every read is defensive because the catalogues arrive independently: a workspace list
 * still pending, a session row whose summary has not landed, and a project whose sessions
 * have not been accounted yet all have to answer "not known" rather than throw.
 *
 * The answer is the branded identity the host hands out rather than a bare string: the gate
 * threads it into commands that address a project, and re-branding it at each call site would
 * be a cast this rule can simply not need.
 * @param workspaces - the Workspace Controller snapshot.
 * @param sessions - the Session list snapshot.
 * @returns the project id, or undefined while it cannot be determined.
 */
export function resolveProjectId(
  workspaces: WorkspaceSnapshot,
  sessions: SessionListState,
): WorkspaceId | undefined {
  if (workspaces.phase !== 'ready') return undefined
  // `retainedBy.mainView` counts the main-view bindings; more than zero names the session the
  // operator is actually looking at, as opposed to one merely listed in the sidebar.
  const current = sessions.ids.find(id => (sessions.byId[id]?.retainedBy.mainView ?? 0) > 0)
  if (current !== undefined) {
    const owning = workspaces.items.find(workspace => workspace.sessionIds.includes(current))
    if (owning !== undefined) return owning.workspaceId
  }
  return workspaces.items.length === 1 ? workspaces.items[0]?.workspaceId : undefined
}

/**
 * Whether a directory is a project root or lies below it.
 *
 * Both separators count: a path the Host reports on one platform is compared
 * with the paths a project's records hold, and a trailing separator names the
 * same directory as its absence.
 * @param root - the registered project root.
 * @param directory - the directory to place.
 * @returns whether the directory belongs to that root's tree.
 */
function covers(root: string, directory: string): boolean {
  const normalize = (path: string): string => path.replaceAll('\\', '/').replace(/\/+$/u, '')
  const normalizedRoot = normalize(root)
  const normalizedDirectory = normalize(directory)
  return normalizedDirectory === normalizedRoot || normalizedDirectory.startsWith(`${normalizedRoot}/`)
}

/**
 * Resolve the project a conversation belongs to, whichever of its Sessions is current.
 *
 * The pages that read a project's own state — its processes, its declared servers,
 * its repositories — read it on every Session of that project, so a child
 * conversation opened from a member's row shows its parent's project rather than
 * nothing. Which project that is is decided in this order, because each answer is
 * weaker than the one before it:
 *
 * 1. the Session's own membership in a project's listed sessions;
 * 2. the nearest ancestor Session that is a member, which is what places a child
 *    conversation whose own row the projects do not list;
 * 3. the project whose root contains the Session's working directory, which is the
 *    same rule the Host applies when a tool call names a directory: a Session works
 *    inside its project's tree, so the tree it works in names the project;
 * 4. the single registered project, through {@link resolveProjectId}, since one
 *    project leaves nothing to disambiguate.
 *
 * A directory that lies under several roots resolves to the longest of them: a
 * project may be declared inside another's tree, and the inner one is the project
 * the work belongs to.
 * @param workspaces - the Workspace Controller snapshot.
 * @param sessions - the Session list snapshot.
 * @param sessionId - the Session whose project to resolve.
 * @param workingDirectory - the Session's current directory, when one is known.
 * @returns the project id, or undefined while it cannot be determined.
 */
export function resolveConversationProjectId(
  workspaces: WorkspaceSnapshot,
  sessions: SessionListState,
  sessionId: SessionId,
  workingDirectory: string | null | undefined,
): WorkspaceId | undefined {
  if (workspaces.phase !== 'ready') return undefined
  const owning = (id: SessionId): WorkspaceId | undefined =>
    workspaces.items.find(workspace => workspace.sessionIds.includes(id))?.workspaceId
  const own = owning(sessionId)
  if (own !== undefined) return own
  // A cycle cannot come from the Host's lineage, and the walk is cheap insurance
  // against one arriving through a stale or hand-written row.
  const visited = new Set<SessionId>([sessionId])
  let cursor = sessions.byId[sessionId]?.parentId
  while (cursor !== undefined && !visited.has(cursor)) {
    visited.add(cursor)
    const ancestor = owning(cursor)
    if (ancestor !== undefined) return ancestor
    cursor = sessions.byId[cursor]?.parentId
  }
  const directory = workingDirectory ?? sessions.byId[sessionId]?.cwd
  if (directory !== undefined && directory !== null) {
    const roots = workspaces.items
      .flatMap(workspace => workspace.roots.map(root => ({ workspaceId: workspace.workspaceId, root })))
      .filter(candidate => covers(candidate.root, directory))
      .sort((left, right) => right.root.length - left.root.length)
    if (roots[0] !== undefined) return roots[0].workspaceId
  }
  return resolveProjectId(workspaces, sessions)
}

/**
 * Resolve the project the wizard gates, preferring the one this walk created.
 *
 * The recorded target wins whenever it is still registered, because it is the more specific
 * claim: it is written by step 1 when the wizard creates a project, and it names exactly the
 * project this walk is onboarding. The catalogue rule below it is the discovery fallback for
 * a home the wizard has not created anything in yet — a pre-existing project to adopt, or the
 * single-project case.
 *
 * The two together cover what neither does alone. Before step 1 runs there is no target, and
 * the catalogues answer. Immediately after, the catalogues still describe the world before the
 * create — and a project created over no directory has no path for the host's idempotent
 * create to match on, so the wizard could neither see its own project nor find it again on
 * reload. The target closes both gaps.
 *
 * The target still has to be *in* the catalogue to be returned. A record outliving its project
 * — deleted from another surface, or a stale browser store — must not gate a project that is
 * not there; falling through to the catalogue rule is the recoverable answer.
 * @param workspaces - the Workspace Controller snapshot.
 * @param sessions - the Session list snapshot.
 * @param target - the project a recorded walk of the wizard created, when there is one.
 * @returns the project id, or undefined while it cannot be determined.
 */
export function resolveOnboardingProject(
  workspaces: WorkspaceSnapshot,
  sessions: SessionListState,
  target: WorkspaceId | undefined,
): WorkspaceId | undefined {
  // The same arrival guard the catalogue rule applies, and it has to come first: a half-arrived
  // list cannot confirm the recorded target is still registered any more than it can name one,
  // and a wizard opened over an unconfirmed id would gate the wrong project — or none.
  if (workspaces.phase !== 'ready') return undefined
  if (target !== undefined && workspaces.items.some(item => item.workspaceId === target)) return target
  return resolveProjectId(workspaces, sessions)
}

/**
 * Whether the walk recorded a project this host no longer holds.
 *
 * The record is per browser and the projects are per host, so a target that names nothing is
 * an ordinary state: the app was opened against another host, or the project was deleted since.
 * The walk then starts a new project, which is the right answer — but not a silent one, because
 * the operator is looking at a form that creates rather than at the project they thought they
 * were returning to.
 * @param workspaces - the Workspace Controller snapshot.
 * @param target - the project the walk recorded, if it recorded one.
 * @returns true when the recorded project is not registered here.
 */
export function onboardingTargetLost(
  workspaces: WorkspaceSnapshot,
  target: WorkspaceId | undefined,
): boolean {
  if (workspaces.phase !== 'ready' || target === undefined) return false
  return !workspaces.items.some(item => item.workspaceId === target)
}
