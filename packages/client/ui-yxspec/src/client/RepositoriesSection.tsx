/**
 * The repositories a project spans — the directories the onboarding wizard chose, and the
 * ones an operator adds or drops from here — as a section of the project configuration
 * dialog.
 *
 * The rows are the project's own `roots`, not a local draft: every control is a durable write
 * to the project through the Workspace Controller, and the rendered list is what the host
 * answered. A draft would have to be reconciled with the host on each revisit, and the case
 * that reconciliation gets wrong is the one that matters, because the same roots are edited
 * from the project surfaces outside this page.
 *
 * The section reads the project the dialog was opened for rather than resolving one from a
 * Session: every Session of one project reads the same roots, and the project row's menu
 * names exactly the project being edited. It renders for a project with no roots too:
 * adding the first directory is what this section is for, so an empty list is a state it
 * acts on rather than one that hides the card.
 */
import { useCallback, useState, type ReactNode } from 'react'
import { Button, IconFolderOpenRegular, IconPlusOutlineRegular, IconTrashOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { messageOf } from './errors.ts'
import type { RepositoriesSectionProps } from './slots.ts'
import css from './RepositoriesSection.module.css'

/**
 * Render the project's repository directories with the controls that add and drop one.
 * @param props - the project to edit, workspace hooks, repository commands, the directory picker, and copy.
 * @returns the rows and the add control.
 */
export function RepositoriesSection(props: RepositoriesSectionProps): ReactNode {
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | undefined>(undefined)
  const { workspaceId, useWorkspaces, addRepository, removeRepository, pickDirectory, t } = props
  const workspaces = useWorkspaces(whole => whole)
  const roots = workspaces.items.find(item => item.workspaceId === workspaceId)?.roots ?? []

  const add = useCallback(async (): Promise<void> => {
    setBusy(true)
    setFailure(undefined)
    try {
      const picked = await pickDirectory()
      // A cancelled pick is not a failure and not a choice: it leaves the list as it was,
      // without a host round trip, and so does a directory the project already spans.
      if (picked !== undefined && !roots.includes(picked)) await addRepository(workspaceId, picked)
    } catch (error) {
      setFailure(messageOf(error))
    } finally {
      setBusy(false)
    }
  }, [addRepository, pickDirectory, workspaceId, roots])

  const drop = useCallback(async (path: string): Promise<void> => {
    setBusy(true)
    setFailure(undefined)
    try {
      await removeRepository(workspaceId, path)
    } catch (error) {
      setFailure(messageOf(error))
    } finally {
      setBusy(false)
    }
  }, [workspaceId, removeRepository])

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
