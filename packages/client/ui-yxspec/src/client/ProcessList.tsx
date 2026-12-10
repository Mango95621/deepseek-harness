/**
 * The input documents a project performs its process against, one row each, and
 * the process of the one an operator opens: the Environment page's section.
 *
 * A page that drew one process could only ever describe one document, and a
 * delivery holds several — each owing the whole chain in a tree of its own. So
 * the page lists the project's inputs with the progress each one's tree reached,
 * and the stage detail moves into the dialog a row opens, read for that input
 * through the same per-project seam the roster uses. The panel itself is the one
 * this page always drew, handed the input's own loader: the page's job changed,
 * not the process's presentation.
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { YxspecInputView } from '@deepseek-ai/dsh-yxspec-api/types'
import { resolveConversationProjectId } from './project.ts'
import { YxspecSection } from './YxspecPanel.tsx'
import type { ProcessListProps } from './slots.ts'
import css from './YxspecSection.module.css'

/**
 * Render the project's inputs, and the process of the row an operator opens.
 * @param props - Session hooks, the roster and input-detail loaders, the panel's own seats, and copy.
 * @returns the roster, with the opened input's process in a dialog.
 */
export function ProcessList(props: ProcessListProps): ReactNode {
  const { sessionId, useWorkspaces, useSessions, useProjection, loadInputs, loadInputStatus, startInstanceSession, t } = props
  const workspaces = useWorkspaces(whole => whole)
  const sessions = useSessions(whole => whole)
  const workingDirectory = useProjection('workingDirectory')
  const projectId = resolveConversationProjectId(workspaces, sessions, sessionId, workingDirectory)
  const [inputs, setInputs] = useState<readonly YxspecInputView[]>([])
  const [opened, setOpened] = useState<YxspecInputView | undefined>(undefined)

  const reload = useCallback((): void => {
    if (projectId === undefined) { setInputs([]); return }
    void loadInputs(projectId).then(setInputs, () => { setInputs([]) })
  }, [loadInputs, projectId])
  useEffect(() => { reload() }, [reload])

  if (projectId === undefined) return null
  // The panel reads the input's own tree rather than the project's, which is what makes the
  // dialog the process of the row that opened it.
  const load = (workspaceId: string | undefined, landedStages?: string[]): ReturnType<ProcessListProps['load']> =>
    opened === undefined
      ? props.load(workspaceId, landedStages)
      : loadInputStatus(workspaceId, opened.id, landedStages)

  return (
    <div className={css.inputsBody} data-yxspec-process-list="">
      {inputs.length === 0
        ? <p className={css.hint} data-yxspec-process-empty="">{t('inputs.none')}</p>
        : (
          <ul className={css.inputsList}>
            {inputs.map(input => (
              <li key={input.id}>
                <button
                  type="button"
                  className={css.processRow}
                  data-yxspec-process-row={input.id}
                  onClick={() => { setOpened(input) }}
                >
                  <span className={css.inputsTitle}>{input.title}</span>
                  <span className={css.inputsProgress}>
                    {input.treeReady
                      ? t('inputs.progress', { done: input.completedStages, total: input.stages })
                      : t('inputs.notStarted')}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      {opened === undefined ? null : (
        <Modal
          open
          title={t('process.title', { title: opened.title })}
          description={opened.document}
          closeLabel={t('process.close')}
          className={css.processDialog as string}
          contentClassName={css.missingScroll as string}
          onClose={() => { setOpened(undefined) }}
        >
          <YxspecSection {...props} load={load} />
          <div className={css.inputsActions}>
            <Button
              size="sm"
              data-yxspec-process-start=""
              onClick={() => { void startInstanceSession(opened) }}
            >
              {t('process.start')}
            </Button>
          </div>
        </Modal>
      )}
    </div>
  )
}
