/**
 * The specification documents a project runs its process for, and where an
 * operator adds one: the Config page's inputs section.
 *
 * A delivery holds several documents a process is performed against — a
 * customer specification, a platform one, a package from another team — and each
 * owes the whole chain rather than a slice of a shared one. Adding one is
 * therefore not a filter over a single flow: it creates the tree that document's
 * process will run in, seeded from the project's own settings, and registers that
 * tree as a project of its own so a Session can be opened in it. The page shows
 * the roster the Environment page's list reads, because both answer the same
 * question about the same project.
 *
 * Candidates come from the host's own enumeration — the directories the process
 * says specifications live in, plus whatever the operator attached — rather than
 * from a path typed from memory, and the reason a search came back empty is shown
 * with it.
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { Button, PathLabel } from '@deepseek-ai/dsh-client-ui-primitives'
import type { YxspecDocumentListing, YxspecInputView } from '@deepseek-ai/dsh-yxspec-api/types'
import { resolveConversationProjectId } from './project.ts'
import type { InputsSectionProps } from './slots.ts'
import css from './YxspecSection.module.css'

/** The id and display name one chosen document is added under. */
function namedFrom(document: string): { readonly id: string; readonly title: string } {
  const base = document.split('/').at(-1) ?? document
  const bare = base.replace(/\.[^.]+$/, '')
  // An id is what addresses the input everywhere it is read, so it is derived rather than
  // asked for: a slug of the document's own name, which the operator can rename later.
  const id = bare.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'input'
  return { id, title: bare }
}

/**
 * Render the project's inputs and the control that adds one.
 * @param props - Session hooks, the roster and document loaders, the write actions, and copy.
 * @returns the rows and the add form, or null while no project resolves.
 */
export function InputsSection(props: InputsSectionProps): ReactNode {
  const {
    sessionId, useWorkspaces, useSessions, useProjection,
    loadInputs, loadDocuments, addInput, removeInput, registerInstance, t,
  } = props
  const workspaces = useWorkspaces(whole => whole)
  const sessions = useSessions(whole => whole)
  const workingDirectory = useProjection('workingDirectory')
  const projectId = resolveConversationProjectId(workspaces, sessions, sessionId, workingDirectory)

  const [inputs, setInputs] = useState<readonly YxspecInputView[]>([])
  const [listing, setListing] = useState<YxspecDocumentListing | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | undefined>(undefined)

  const reload = useCallback((): void => {
    if (projectId === undefined) { setInputs([]); setListing(undefined); return }
    void loadInputs(projectId).then(setInputs, () => { setInputs([]) })
    // The enumeration is read on mount rather than only when something is added: the documents a
    // project already holds are what an operator means by its inputs, and a page that showed only
    // declared ones would look empty to a project whose specifications are already there.
    void loadDocuments(projectId).then(setListing, () => { setListing(undefined) })
  }, [loadDocuments, loadInputs, projectId])
  useEffect(() => { reload() }, [reload])

  // A document that already has a process is one of the declared rows; the rest are the ones
  // this page can give one to.
  const available = (listing?.documents ?? []).filter(
    candidate => !inputs.some(declared => declared.document === candidate.path),
  )

  if (projectId === undefined) return null

  /** Add the chosen document: create its tree, record it, and register that tree as a project. */
  const add = (document: string): void => {
    const { id, title } = namedFrom(document)
    setBusy(true)
    setFailure(undefined)
    void addInput({ workspaceId: projectId, id, title, document }).then(async (views) => {
      setInputs(views)
      const created = views.find(view => view.id === id)
      // The instance is a project of its own, which is what a Session is opened in; the wizard
      // creates the project it is given the same way.
      if (created !== undefined) await registerInstance(created.title, created.tree)
      await loadDocuments(projectId).then(setListing, () => { setListing(undefined) })
    }, (error: unknown) => {
      setFailure(error instanceof Error ? error.message : String(error))
    }).finally(() => { setBusy(false) })
  }

  const drop = (id: string): void => {
    setBusy(true)
    setFailure(undefined)
    void removeInput({ workspaceId: projectId, id }).then(setInputs, (error: unknown) => {
      setFailure(error instanceof Error ? error.message : String(error))
    }).finally(() => { setBusy(false) })
  }

  return (
    <div className={css.inputsBody} data-yxspec-inputs="">
      {inputs.length === 0 ? null : (
        <ul className={css.inputsList}>
          {inputs.map(input => (
            <li key={input.id} className={css.inputsRow} data-yxspec-input={input.id}>
              <span className={css.inputsTitle}>{input.title}</span>
              <PathLabel path={input.document} />
              <span className={css.inputsProgress}>
                {input.treeReady
                  ? t('inputs.progress', { done: input.completedStages, total: input.stages })
                  : t('inputs.notStarted')}
              </span>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => { drop(input.id) }}>
                {t('inputs.remove')}
              </Button>
            </li>
          ))}
        </ul>
      )}
      {available.length === 0
        // Nothing found and nothing declared: the project has no specification document the host
        // can see, which is a state worth stating rather than an empty column.
        ? (inputs.length === 0 ? <p className={css.hint} data-yxspec-inputs-empty="">{t('inputs.none')}</p> : null)
        : (
          <div className={css.inputsCandidates} data-yxspec-input-available="">
            <p className={css.hint}>{t('inputs.available')}</p>
            {available.map(candidate => (
              <div key={candidate.path} className={css.inputsRow} data-yxspec-input-available-row={candidate.path}>
                <PathLabel path={candidate.path} />
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => { add(candidate.path) }}
                >
                  {t('inputs.startInstance')}
                </Button>
              </div>
            ))}
          </div>
        )}
      {failure === undefined ? null : <p className={css.inputsFailure} role="status">{failure}</p>}
    </div>
  )
}
