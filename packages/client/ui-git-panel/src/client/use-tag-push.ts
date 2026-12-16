import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { GitPanelRemote } from './rpc.ts'
import type { GitSnapshot } from './types.ts'
import type { OverviewMenuCommands } from './overview-menu.ts'
import { opErrorText, type OpT } from './ops-modals.tsx'
import { tagPushRemotes } from './push-policy.ts'
import { selectedRepo } from './repo-select.ts'
import { menuOpenerOf } from './menu-bindings.ts'

/** The destination chooser's inputs, which `TagPushModal` renders with its translator. */
interface TagPushDialog {
  /** Tag being pushed. */
  readonly name: string
  /** Destinations captured when the menu resolved. */
  readonly remotes: readonly string[]
  /** Destinations still configured for the checkout, which the modal offers. */
  readonly available: readonly string[]
  /** True while the push is in flight. */
  readonly busy: boolean
  /** Failure text; a new attempt clears it. */
  readonly error: string | null
  /** Push to the chosen destination. */
  readonly onConfirm: (destination: string) => void
  /** Dismiss the chooser; ignored while a push is in flight. */
  readonly onClose: () => void
  /** Return focus to the menu entry that opened it, when that row is still live. */
  readonly restoreFocus: () => void
}

/** What the overview tab reads from the hook. */
interface TagPushState {
  /** True while a push of the current checkout is in flight. */
  readonly busy: boolean
  /** The overview menu's tag-push entry point. */
  readonly pushTag: OverviewMenuCommands['pushTag']
  /** The open destination chooser, or null when none is open. */
  readonly dialog: TagPushDialog | null
}

/** The write receipt is independent of sampling. Regular pushes of one tag do
 * not change the work tree; native tracking mappings still follow normal refresh.
 * @param remote - panel remote the push is sent through.
 * @param sessionId - session whose checkout the tag belongs to.
 * @param root - work-tree root of the selected checkout.
 * @param currentSnapshot - reads the live snapshot; a read that no longer
 *   matches `root` is treated as a moved checkout and drops the result.
 * @param t - operation translator used for the error text and the success notice.
 * @returns the in-flight flag, the menu's tag-push entry point, and the
 *   chooser's state while one is open.
 */
export function useTagPush(
  remote: GitPanelRemote,
  sessionId: string,
  root: string,
  currentSnapshot: () => GitSnapshot | null,
  t: OpT,
): TagPushState {
  const scope = useMemo(() => ({ remote, sessionId, root }), [remote, sessionId, root])
  const scopeRef = useRef<typeof scope | null>(null)
  useLayoutEffect(() => {
    scopeRef.current = scope
    return () => { scopeRef.current = null }
  }, [scope])

  const [dialog, setDialog] = useState<{
    scope: typeof scope
    repo: string
    name: string
    remotes: readonly string[]
    opener: HTMLElement | null
    notify: (text: string, success: boolean) => void
  } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busyScope, setBusyScope] = useState<typeof scope | null>(null)
  const inFlight = useRef<typeof scope | null>(null)
  const restoreOnClose = useRef<typeof dialog>(null)
  const busy = busyScope === scope
  const currentDialog = dialog?.scope === scope ? dialog : null

  const checkout = (repo: string): GitSnapshot | null => {
    if (scopeRef.current !== scope || selectedRepo(sessionId) !== repo) return null
    const snapshot = currentSnapshot()
    return snapshot?.root === root ? snapshot : null
  }
  const close = (target: NonNullable<typeof dialog>): void => {
    restoreOnClose.current = target
    setDialog(null)
  }
  const run = async (target: NonNullable<typeof dialog>, destination: string, inDialog: boolean): Promise<void> => {
    if (inFlight.current === scope || !target.remotes.includes(destination)
      || !tagPushRemotes(checkout(target.repo))?.includes(destination)) return
    inFlight.current = scope
    setBusyScope(scope)
    setError(null)
    const reportError = (message: string): void => {
      if (checkout(target.repo) === null) return
      if (inDialog) setError(message)
      else target.notify(message, false)
    }
    try {
      const result = await remote.run({ sessionId, action: { kind: 'tag-push', name: target.name, remote: destination, expectedRoot: root } })
      if (checkout(target.repo) === null) return
      if (!result.ok) reportError(opErrorText(result.error.code, result.error.message, t))
      else {
        // Both tag-pushed and the legacy snapshot-bearing success are done;
        // neither should replace the controller's snapshot.
        if (inDialog) close(target)
        target.notify(t('tag.pushDone', { name: target.name, remote: destination }), true)
      }
    } catch (cause) {
      reportError(cause instanceof Error ? cause.message : t('error.generic'))
    } finally {
      if (inFlight.current === scope) inFlight.current = null
      if (scopeRef.current === scope) setBusyScope(null)
    }
  }
  const pushTag: OverviewMenuCommands['pushTag'] = (row, name, remotes, notify) => {
    if (inFlight.current === scope || currentDialog !== null || row.checkoutRoot !== root
      || row.sessionId !== sessionId || checkout(row.repo) === null) return
    const target = { scope, repo: row.repo, name, remotes, notify, opener: menuOpenerOf(row) }
    const [firstRemote] = remotes
    if (remotes.length === 1 && firstRemote !== undefined) void run(target, firstRemote, false)
    else { setError(null); setDialog(target) }
  }
  return {
    busy,
    pushTag,
    dialog: currentDialog === null ? null : {
      name: currentDialog.name,
      remotes: currentDialog.remotes,
      available: tagPushRemotes(checkout(currentDialog.repo)) ?? [],
      busy,
      error,
      onConfirm: (destination: string): void => { void run(currentDialog, destination, true) },
      onClose: (): void => { if (inFlight.current !== scope) close(currentDialog) },
      restoreFocus: (): void => {
        // Unmounting due to a checkout/session switch is not a dialog dismissal.
        if (restoreOnClose.current !== currentDialog) return
        restoreOnClose.current = null
        const { opener, repo } = currentDialog
        if (opener?.isConnected === true && opener.getClientRects().length > 0 && checkout(repo) !== null) {
          opener.focus({ preventScroll: true })
        }
      },
    },
  }
}
