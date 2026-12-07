/**
 * The build servers a project declared, with what each one's last connection
 * test concluded: the Config page's section.
 *
 * The section is where a declaration is kept an eye on rather than where it is
 * made — the wizard declares one, and this page answers "is the machine that
 * compiles reachable?" for as long as the project runs. Each card's state is
 * the dot the wizard's step, the blank home's strip, and this card all read
 * from one place, so no surface owns a second opinion about what a probe
 * concluded; the test that refreshes it is offered here because a status only
 * the wizard could refresh would go stale exactly when a Session is the
 * surface asking.
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { Button, IconQuestionOutlineRegular, Modal, PathLabel } from '@deepseek-ai/dsh-client-ui-primitives'
import type { YxspecRemoteServerView } from '@deepseek-ai/dsh-yxspec-api/types'
import { resolveConversationProjectId } from './project.ts'
import { ServerStateDot } from './ServerStateDot.tsx'
import type {} from '@deepseek-ai/dsh-working-directory/types'
import type { ServersSectionProps } from './slots.ts'
import css from './YxspecSection.module.css'

/**
 * Render the project's declared build servers, or nothing when it declared
 * none. Reads once on mount and re-reads after every test: the outcome is
 * stored on the declaration by the host, so the list is what the host last
 * recorded rather than an answer the component keeps.
 * @param props - Session hooks, the server loader and prober, and copy.
 * @returns the server cards, or null with nothing to show.
 */
export function ServersSection(props: ServersSectionProps): ReactNode {
  const [servers, setServers] = useState<readonly YxspecRemoteServerView[]>([])
  // A refused test leaves its reason on the declaration; the card shows a
  // control rather than the words, so a long host message cannot reshape it.
  const [detail, setDetail] = useState<{ readonly title: string; readonly reason: string } | undefined>(undefined)
  const [probing, setProbing] = useState<string | undefined>(undefined)
  const { loadServers, probeServer, useWorkspaces, useSessions, useProjection, sessionId, t } = props
  // The project comes from the same two catalogues the wizard resolves it from,
  // rather than from a prop the page owner would have to thread through every
  // other section — and it is the project the Conversation belongs to, so every
  // Session of one project reads the same declarations.
  const workspaces = useWorkspaces(whole => whole)
  const sessions = useSessions(whole => whole)
  const workingDirectory = useProjection('workingDirectory')
  const projectId = resolveConversationProjectId(workspaces, sessions, sessionId, workingDirectory)

  const reload = useCallback((): void => {
    if (projectId === undefined) {
      setServers([])
      return
    }
    void loadServers(projectId).then(
      (value) => { setServers(value) },
      // An absent build-server namespace is not a failure of this section: the
      // project simply has no servers to show.
      () => { setServers([]) },
    )
  }, [loadServers, projectId])

  useEffect(() => { reload() }, [reload])

  const test = async (serverId: string): Promise<void> => {
    /* v8 ignore next -- the control renders only for a resolved project, so this guard is a second
     * line of defence rather than a live path. */
    if (projectId === undefined) return
    setProbing(serverId)
    try {
      await probeServer(projectId, serverId)
    } catch (error) {
      // A refused call leaves the stored state as it was; the card keeps saying
      // what it last knew, and the wizard is where a refusal is explained.
      // Silence here is deliberate: this section owns no notice surface, and
      // inventing one would be a second place to read the same fact.
      void error
    } finally {
      setProbing(undefined)
      reload()
    }
  }

  if (servers.length === 0) return null
  return (
    <div className={css.section} data-yxspec-root="">
      <ul className={css.flowRow} data-yxspec-servers="">
        {servers.map((server) => {
          const failure = server.lastProbeError
          const name = server.title || server.serverId
          return (
            <li key={server.serverId} className={`${css.card} ${css.flowCard} ${css.serverCard}`} data-yxspec-server={server.serverId}>
              <div className={css.head}>
                <span className={css.title} title={server.destination}>{name}</span>
                {/* The state reads at the card's top-right corner, beside the name it belongs to. */}
                <ServerStateDot server={server} t={t} className={css.state} words={false} />
                {failure === undefined ? null : (
                  <button
                    type="button"
                    className={css.info}
                    aria-label={t('server.detail')}
                    data-yxspec-server-detail=""
                    onClick={() => { setDetail({ title: name, reason: failure }) }}
                  >
                    <IconQuestionOutlineRegular size={14} />
                  </button>
                )}
              </div>
              <PathLabel className={css.path} path={server.destination} />
              <div className={css.actions}>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={probing !== undefined}
                  onClick={() => { void test(server.serverId) }}
                >
                  {t('server.probe')}
                </Button>
              </div>
            </li>
          )
        })}
      </ul>
      {detail === undefined ? null : (
        <Modal
          open
          tone="warning"
          title={t('server.detailTitle')}
          description={detail.title}
          closeLabel={t('server.detailClose')}
          className={css.detailDialog as string}
          contentClassName={css.missingScroll as string}
          onClose={() => { setDetail(undefined) }}
        >
          <p className={css.detailReason} data-yxspec-server-reason="">{detail.reason}</p>
        </Modal>
      )}
    </div>
  )
}
