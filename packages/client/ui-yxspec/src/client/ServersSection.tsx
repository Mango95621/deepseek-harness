/**
 * The build servers a project declared, what each one's last connection test concluded, and the
 * tree it builds: the Config page's section.
 *
 * The section is where a declaration is kept an eye on and where it is corrected. The wizard makes
 * a project's first one and answers "is the machine that compiles reachable?"; this page keeps
 * answering that for as long as the project runs, and shows the two facts a server is chosen for —
 * the tree it compiles and where each recipe's products land — because those are what go stale
 * when a project moves or a build changes shape. Editing one re-declares the same record through
 * the same form the wizard fills in, so the two surfaces cannot describe one declaration
 * differently.
 *
 * Each card's state is the dot the wizard's step, the blank home's strip, and this card all read
 * from one place, and the test that refreshes it is offered here because a status only the wizard
 * could refresh would go stale exactly when a Session is the surface asking.
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { Button, IconQuestionOutlineRegular, Modal, PathLabel } from '@deepseek-ai/dsh-client-ui-primitives'
import type { YxspecRemoteServerView } from '@deepseek-ai/dsh-yxspec-api/types'
import { resolveConversationProjectId } from './project.ts'
import { ServerForm, draftOfDeclaration, toDraft, type ServerDraft } from './ServerForm.tsx'
import { ServerStateDot } from './ServerStateDot.tsx'
import type {} from '@deepseek-ai/dsh-working-directory/types'
import type { ServersSectionProps } from './slots.ts'
import css from './YxspecSection.module.css'

/** An error's message, for a value that may be anything. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Render the project's declared build servers, or nothing when it declared none. Reads once on
 * mount and re-reads after every test and every edit: the outcome is stored on the declaration by
 * the host, so the list is what the host last recorded rather than an answer the component keeps.
 * @param props - Session hooks, the server loader, prober, declaration write, browser, and copy.
 * @returns the server cards, or null with nothing to show.
 */
export function ServersSection(props: ServersSectionProps): ReactNode {
  const [servers, setServers] = useState<readonly YxspecRemoteServerView[]>([])
  // A refused test leaves its reason on the declaration; the card shows a control rather than the
  // words, so a long host message cannot reshape it.
  const [detail, setDetail] = useState<{ readonly title: string; readonly reason: string } | undefined>(undefined)
  const [probing, setProbing] = useState<string | undefined>(undefined)
  // The declaration being edited, as the form holds it, and whether its write is in flight.
  const [editing, setEditing] = useState<{ readonly serverId: string; readonly draft: ServerDraft } | undefined>(undefined)
  const [declaring, setDeclaring] = useState(false)
  // A refused write is the host's own words about the field at fault, and the form stays open over
  // them: the operator corrects that field rather than retyping the rest.
  const [failure, setFailure] = useState<string | undefined>(undefined)
  const { loadServers, probeServer, declareServer, browseServer, useWorkspaces, useSessions, useProjection, sessionId, t } = props
  // The project comes from the same two catalogues the wizard resolves it from, rather than from a
  // prop the page owner would have to thread through every other section — and it is the project
  // the Conversation belongs to, so every Session of one project reads the same declarations.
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
      // An absent build-server namespace is not a failure of this section: the project simply has
      // no servers to show.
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
      // A refused call leaves the stored state as it was; the card keeps saying what it last knew,
      // and the wizard is where a refusal is explained. The write below reports its own, because a
      // declaration that was not stored is not a status the operator can read off the card.
      void error
    } finally {
      setProbing(undefined)
      reload()
    }
  }

  /** Open one declaration in the form, as the host last reported it. */
  const edit = (server: YxspecRemoteServerView): void => {
    setFailure(undefined)
    setEditing({ serverId: server.serverId, draft: draftOfDeclaration(server) })
  }

  /**
   * Write the edited declaration back and re-read the list.
   *
   * A re-declaration under one id replaces that record — the same operation the wizard and the
   * tool perform — so the card reads the host's answer rather than assuming its own draft landed.
   */
  const submit = async (): Promise<void> => {
    if (projectId === undefined || editing === undefined) return
    setDeclaring(true)
    setFailure(undefined)
    try {
      await declareServer(projectId, toDraft(editing.draft))
      setEditing(undefined)
      reload()
    } catch (error) {
      setFailure(messageOf(error))
    } finally {
      setDeclaring(false)
    }
  }

  if (servers.length === 0) return null
  return (
    <div className={css.section} data-yxspec-root="">
      <ul className={css.flowRow} data-yxspec-servers="">
        {servers.map((server) => {
          const failure = server.lastProbeError
          const name = server.title || server.serverId
          const open = editing?.serverId === server.serverId
          return (
            <li
              key={server.serverId}
              className={`${css.card} ${css.flowCard} ${css.serverCard}${open ? ` ${css.serverEditing}` : ''}`}
              data-yxspec-server={server.serverId}
              data-yxspec-editing={open ? '' : undefined}
            >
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
              {/* What the server compiles, and where each recipe's products land: the two facts a
                  declaration is chosen for, and the two that change when a project moves. */}
              <div className={css.serverPaths}>
                <span className={css.serverPathLabel}>{t('server.field.projectDirectory')}</span>
                <PathLabel className={css.path} path={server.projectDirectory} />
              </div>
              <div className={css.serverPaths}>
                <span className={css.serverPathLabel}>{t('server.recipes')}</span>
                <ul className={css.serverRecipes}>
                  {server.recipes.map(recipe => (
                    <li key={recipe.id} className={css.serverRecipe}>
                      <span className={css.serverRecipeName}>{recipe.id}</span>
                      {recipe.outputDirectory === undefined
                        // The default is the host's rule, resolved per run, so the card states it
                        // rather than computing a path the declaration does not hold.
                        ? <span className={css.serverRecipeDefault} data-yxspec-recipe-default="">{t('server.output.default')}</span>
                        : <PathLabel className={css.path} path={recipe.outputDirectory} />}
                    </li>
                  ))}
                </ul>
              </div>
              {open ? null : (
                <div className={css.actions}>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={probing !== undefined}
                    onClick={() => { void test(server.serverId) }}
                  >
                    {t('server.probe')}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={probing !== undefined || projectId === undefined}
                    onClick={() => { edit(server) }}
                  >
                    {t('server.edit')}
                  </Button>
                </div>
              )}
              {!open || editing === undefined ? null : (
                <ServerForm
                  draft={editing.draft}
                  declaring={declaring}
                  onChange={(draft) => { setEditing({ serverId: server.serverId, draft }) }}
                  onCancel={() => { setFailure(undefined); setEditing(undefined) }}
                  onSubmit={() => { void submit() }}
                  browseServer={browseServer}
                  t={t}
                />
              )}
            </li>
          )
        })}
      </ul>
      {failure === undefined ? null : (
        <p className={css.failure} data-yxspec-server-failure="" role="alert">
          {t('server.failed', { message: failure })}
        </p>
      )}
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
