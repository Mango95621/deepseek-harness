/**
 * The input documents a project runs its process for, and the controls that add
 * and drop one: the Config page's inputs section.
 *
 * This is management, not a search. What it lists is the project's inputs — the
 * project's own flow first, because that is the one a delivery starts with, and
 * then the documents an operator added — and it never enumerates the files a
 * tree happens to hold: a specification that no one has given a process is not an
 * input yet, and offering every document the host can find would bury the roster
 * an operator is managing.
 *
 * Adding one creates the tree that document's process runs in, seeded from the
 * project's own settings, and registers that tree as a project of its own so a
 * Session can be opened in it. Dropping one is offered only while its flow has
 * run nothing: an input whose first step has landed products is evidence, and
 * unlisting it is not a reason to destroy it. The project's own flow is never
 * droppable — it is the one that existed before any of this.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Button, IconPlusOutlineRegular, PathLabel } from '@deepseek-ai/dsh-client-ui-primitives'
import type { YxspecDocumentListing, YxspecInputView } from '@deepseek-ai/dsh-yxspec-api/types'
import { resolveConversationProjectId } from './project.ts'
import type { InputsSectionProps } from './slots.ts'
import css from './YxspecSection.module.css'

/** The display name one document path carries: its basename without the extension. */
function nameOf(document: string): string | undefined {
  const base = document.split('/').at(-1)
  if (base === undefined || base === '') return undefined
  return base.replace(/.[^.]+$/, '')
}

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
 * Whether one input may be dropped: only while its flow has landed nothing.
 * @param input - the input to judge.
 * @returns true when nothing of its process has run.
 */
function unrun(input: YxspecInputView): boolean {
  return input.completedStages === 0
}

/**
 * Render the project's inputs, with the controls that add one and drop an unrun one.
 * @param props - Session hooks, the roster loader, the document candidates, the writes, and copy.
 * @returns the roster and its controls, or null while no project resolves.
 */
export function InputsSection(props: InputsSectionProps): ReactNode {
  const {
    sessionId, useWorkspaces, useSessions, useProjection,
    loadInputs, loadDocuments, addInput, removeInput, setOwnInput, registerInstance, t,
  } = props
  const workspaces = useWorkspaces(whole => whole)
  const sessions = useSessions(whole => whole)
  const workingDirectory = useProjection('workingDirectory')
  const projectId = resolveConversationProjectId(workspaces, sessions, sessionId, workingDirectory)

  const [inputs, setInputs] = useState<readonly YxspecInputView[]>([])
  // The project's own flow is named after the document it runs against, not after the project:
  // an input is what an operator recognises a process by, and "this project's flow" beside
  // three named ones is exactly the confusion naming exists to prevent.
  const [ownName, setOwnName] = useState<string | undefined>(undefined)
  const [ownDocument, setOwnDocument] = useState('')
  const [listing, setListing] = useState<YxspecDocumentListing | undefined>(undefined)
  const [chosen, setChosen] = useState<string | undefined>(undefined)
  const [ownTitle, setOwnTitle] = useState<string | undefined>(undefined)
  const own = inputs.find(entry => entry.own === true)
  const [naming, setNaming] = useState(false)
  const ownNameRef = useRef<HTMLInputElement>(null)
  const nameRef = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | undefined>(undefined)

  const reload = useCallback((): void => {
    if (projectId === undefined) { setInputs([]); return }
    void loadInputs(projectId).then(setInputs, () => { setInputs([]) })
    void loadDocuments(projectId).then(
      (listing) => {
        if (listing === undefined) return
        const first = listing.documents.at(0)?.path ?? ''
        setOwnName(nameOf(first))
        setOwnDocument(first)
      },
      () => { setOwnName(undefined) },
    )
  }, [loadDocuments, loadInputs, projectId])
  useEffect(() => { reload() }, [reload])

  const browse = useCallback((): void => {
    if (projectId === undefined) return
    void loadDocuments(projectId).then(setListing, () => { setListing(undefined) })
  }, [loadDocuments, projectId])

  if (projectId === undefined) return null

  /** Give one document a process of its own: create its tree, record it, register that tree. */
  const add = (document: string, typed: string): void => {
    const { id } = namedFrom(document)
    // The file's name is where the field starts, never the answer: the operator names the input,
    // and the name is what every page shows it by.
    const title = typed.trim() === '' ? namedFrom(document).title : typed.trim()
    setBusy(true)
    setFailure(undefined)
    void addInput({ workspaceId: projectId, id, title, document }).then(async (views) => {
      setInputs(views)
      const created = views.find(view => view.id === id)
      // The instance is a project of its own, which is what a Session is opened in; the wizard
      // creates the project it is given the same way.
      if (created !== undefined) await registerInstance(created.title, created.tree)
      setChosen(undefined)
      setListing(undefined)
    }, (error: unknown) => {
      setFailure(error instanceof Error ? error.message : String(error))
    }).finally(() => { setBusy(false) })
  }

  /** Record the name the operator typed for the project's own flow. */
  const saveOwnName = (typed: string, picked: string): void => {
    const title = typed.trim()
    if (title === '') { setNaming(false); return }
    setBusy(true)
    setFailure(undefined)
    void setOwnInput({
      workspaceId: projectId,
      title,
      ...(picked === '' ? {} : { document: picked }),
    }).then((views) => {
      setInputs(views)
      setOwnTitle(title)
      setNaming(false)
    }, (error: unknown) => {
      setFailure(error instanceof Error ? error.message : String(error))
    }).finally(() => { setBusy(false) })
  }

  const drop = (id: string): void => {
    setNaming(false)
    setBusy(true)
    setFailure(undefined)
    void removeInput({ workspaceId: projectId, id }).then(setInputs, (error: unknown) => {
      setFailure(error instanceof Error ? error.message : String(error))
    }).finally(() => { setBusy(false) })
  }

  return (
    <div className={css.inputsBody} data-yxspec-inputs="">
      <ul className={css.inputsList}>
        {/* The project's own flow: the input a delivery starts with, and the one an operator
            never drops — it is what existed before any of the others. Its name is the
            operator's, typed once and remembered; until it is named, this row is where they do
            it, and once it is, the roster's own entry carries it like any other input. */}
        {own === undefined ? (
          <li className={css.inputsRow} data-yxspec-own-input="">
            {naming
              ? (
                <>
                  <input
                    className={css.inputsName}
                    aria-label={t('inputs.nameOwn')}
                    defaultValue={ownTitle ?? ownName ?? ''}
                    data-yxspec-own-name=""
                    onKeyDown={(event) => { if (event.key === 'Enter') saveOwnName(event.currentTarget.value, ownDocument) }}
                    ref={ownNameRef}
                  />
                  <Button size="sm" disabled={busy} onClick={() => { saveOwnName(ownNameRef.current?.value ?? '', ownDocument) }}>
                    {t('inputs.save')}
                  </Button>
                  {listing === undefined ? null : listing.documents.map(candidate => (
                    <button
                      key={candidate.path}
                      type="button"
                      className={css.inputsCandidate}
                      data-yxspec-own-document={candidate.path}
                      onClick={() => { setOwnDocument(candidate.path) }}
                    >
                      <PathLabel path={candidate.path} />
                    </button>
                  ))}
                  {ownDocument === '' ? null : <PathLabel path={ownDocument} />}
                </>
              )
              : (
                <>
                  <span className={css.inputsTitle}>{ownTitle ?? t('inputs.own')}</span>
                  <span className={css.inputsProgress}>{t('inputs.kept')}</span>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => { setNaming(true) }}
                  >
                    {t('inputs.nameOwn')}
                  </Button>
                </>
              )}
          </li>
        ) : null}
        {inputs.map(input => (
          <li key={input.id} className={css.inputsRow} data-yxspec-input={input.id}>
            <span className={css.inputsText}>
              <span className={css.inputsTitle}>{input.title}</span>
              {input.document === '' ? null : <PathLabel path={input.document} />}
            </span>
            <span className={css.inputsProgress}>
              {input.treeReady
                ? t('inputs.progress', { done: input.completedStages, total: input.stages })
                : t('inputs.notStarted')}
            </span>
            {/* An input whose flow has landed something is evidence, not a row to clear away. */}
            {input.own === true
              ? (naming
                ? (
                  <>
                    <input
                      className={css.inputsName}
                      aria-label={t('inputs.documentPath')}
                      placeholder={t('inputs.documentPath')}
                      value={ownDocument}
                      onChange={(event) => { setOwnDocument(event.currentTarget.value) }}
                    />
                    <input
                      className={css.inputsName}
                      aria-label={t('inputs.nameOwn')}
                      defaultValue={input.title}
                      ref={ownNameRef}
                    />
                    <Button size="sm" disabled={busy} onClick={() => { saveOwnName(ownNameRef.current?.value ?? input.title, ownDocument) }}>
                      {t('inputs.save')}
                    </Button>
                  </>
                )
                : (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => { setOwnDocument(input.document); setNaming(true) }}
                  >
                    {t('inputs.nameOwn')}
                  </Button>
                )
              )
              : unrun(input)
                ? (
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => { drop(input.id) }}>
                    {t('inputs.remove')}
                  </Button>
                )
                : <span className={css.inputsProgress}>{t('inputs.ran')}</span>}
          </li>
        ))}
      </ul>
      {chosen === undefined
        ? (
          <div className={css.inputsActions}>
            <Button size="sm" variant="ghost" onClick={browse}>
              <IconPlusOutlineRegular size={14} />
              {t('inputs.add')}
            </Button>
            {listing === undefined ? null : (
              <div className={css.inputsCandidates} data-yxspec-input-candidates="">
                {listing.documents.length === 0
                  ? <p className={css.hint}>{t('inputs.noCandidates')}</p>
                  : listing.documents.map(candidate => (
                    <button
                      key={candidate.path}
                      type="button"
                      className={css.inputsCandidate}
                      data-yxspec-input-candidate={candidate.path}
                      onClick={() => { setChosen(candidate.path) }}
                    >
                      <PathLabel path={candidate.path} />
                    </button>
                  ))}
              </div>
            )}
          </div>
        )
        : (
          <div className={css.inputsConfirm} data-yxspec-input-confirm="">
            <span>{t('inputs.confirm', { document: chosen })}</span>
            <input
              className={css.inputsName}
              aria-label={t('inputs.name')}
              defaultValue={namedFrom(chosen).title}
              data-yxspec-input-name=""
              ref={nameRef}
            />
            <Button size="sm" disabled={busy} onClick={() => { add(chosen, nameRef.current?.value ?? '') }}>{t('inputs.create')}</Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setChosen(undefined) }}>
              {t('item.cancel')}
            </Button>
          </div>
        )}
      {failure === undefined ? null : <p className={css.inputsFailure} role="status">{failure}</p>}
    </div>
  )
}
