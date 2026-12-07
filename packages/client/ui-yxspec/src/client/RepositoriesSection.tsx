/**
 * The repositories a project spans — the directories the onboarding wizard chose, and the
 * ones an operator adds or drops from here — as the Config page's section.
 *
 * The rows are the project's own `roots`, not a local draft: every control is a durable write
 * to the project through the Workspace Controller, and the rendered list is what the host
 * answered. A draft would have to be reconciled with the host on each revisit, and the case
 * that reconciliation gets wrong is the one that matters, because the same roots are edited
 * from the project surfaces outside this page.
 *
 * The section is the project's, not the conversation's: any Session of the project — a root
 * conversation and every child of it — reads the same roots from the same project row, which
 * is why it resolves the project through {@link resolveConversationProjectId} rather than
 * through the Session it happens to be rendered in. It renders for a project with no roots
 * too: adding the first directory is what this section is for, so an empty list is a state it
 * acts on rather than one that hides the card.
 */
import { useCallback, useState, type ReactNode } from 'react'
import { Button, IconFolderOpenRegular, IconPlusOutlineRegular, IconTrashOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { resolveConversationProjectId } from './project.ts'
import type {} from '@deepseek-ai/dsh-working-directory/types'
import type { RepositoriesSectionProps } from './slots.ts'
import css from './RepositoriesSection.module.css'

/**
 * An error's message, for the refusal a write can arrive with.
 * @param error - the thrown value.
 * @returns the message the operator is shown.
 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Render the project's repository directories with the controls that add and drop one.
 * @param props - Session hooks, the repository commands, the directory picker, and copy.
 * @returns the rows and the add control, or null when no project resolves.
 */
export function RepositoriesSection(props: RepositoriesSectionProps): ReactNode {
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | undefined>(undefined)
  const { useWorkspaces, useSessions, useProjection, sessionId, addRepository, removeRepository, pickDirectory, t } = props
  const workspaces = useWorkspaces(whole => whole)
  const sessions = useSessions(whole => whole)
  const workingDirectory = useProjection('workingDirectory')
  // The project the conversation belongs to, not the one this Session happens to be: a child
  // conversation reads its parent's project, and a Session working inside the project's tree
  // resolves to it even when no catalogue row lists it.
  const projectId = resolveConversationProjectId(workspaces, sessions, sessionId, workingDirectory)
  const roots = workspaces.items.find(item => item.workspaceId === projectId)?.roots ?? []

  const add = useCallback(async (): Promise<void> => {
    /* v8 ignore next -- the control renders only for a resolved project, so this guard is a second
     * line of defence rather than a live path. */
    if (projectId === undefined) return
    setBusy(true)
    setFailure(undefined)
    try {
      const picked = await pickDirectory()
      // A cancelled pick is not a failure and not a choice: it leaves the list as it was,
      // without a host round trip, and so does a directory the project already spans.
      if (picked !== undefined && !roots.includes(picked)) await addRepository(projectId, picked)
    } catch (error) {
      setFailure(messageOf(error))
    } finally {
      setBusy(false)
    }
  }, [addRepository, pickDirectory, projectId, roots])

  const drop = useCallback(async (path: string): Promise<void> => {
    /* v8 ignore next -- same guard as `add`: the control only exists on a resolved project. */
    if (projectId === undefined) return
    setBusy(true)
    setFailure(undefined)
    try {
      await removeRepository(projectId, path)
    } catch (error) {
      setFailure(messageOf(error))
    } finally {
      setBusy(false)
    }
  }, [projectId, removeRepository])

  if (projectId === undefined) return null
  return (
    <div className={css.section} data-yxspec-repositories="">
      {roots.length === 0
        ? <p className={css.empty}>{t('repositories.empty')}</p>
        : (
          <ul className={css.list}>
            {roots.map((root, index) => (
              <li key={root} data-session-panel-row="" data-yxspec-repository={root}>
                <span data-row-part="body">
                  <span data-row-part="icon" aria-hidden="true"><IconFolderOpenRegular size={16} /></span>
                  <span data-row-part="content" title={root}>{root}</span>
                </span>
                {index === 0 ? <span data-row-part="trailing">{t('repositories.primary')}</span> : null}
                <span data-row-part="menu">
                  <button
                    type="button"
                    aria-label={t('repositories.remove', { path: root })}
                    disabled={busy}
                    onClick={() => { void drop(root) }}
                  >
                    <IconTrashOutlineRegular size={16} />
                  </button>
                </span>
              </li>
            ))}
          </ul>
        )}
      {failure === undefined ? null : <p className={css.failure} data-yxspec-repositories-failure="">{failure}</p>}
      <div className={css.add}>
        <Button
          variant="outline"
          icon={<IconPlusOutlineRegular size={14} />}
          disabled={busy}
          onClick={() => { void add() }}
        >
          {t('repositories.add')}
        </Button>
      </div>
    </div>
  )
}
