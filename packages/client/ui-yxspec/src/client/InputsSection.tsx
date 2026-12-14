/**
 * The input documents a project runs its process for, and the controls that add,
 * edit, and drop one: the Config page's inputs section.
 *
 * This is management, not a search. What it lists is the project's inputs — the
 * project's own flow first, because that is the one a delivery starts with, and
 * then the documents an operator added — and it never enumerates the files a
 * tree happens to hold: a specification that no one has given a process is not an
 * input yet, and offering every document the host can find would bury the roster
 * an operator is managing. The host's own enumeration appears only where a
 * document is being chosen — adding an input, and naming the document the
 * project's own flow runs against — because a path typed from memory names a file
 * the project may not hold at all.
 *
 * Adding one creates the tree that document's process runs in, seeded from the
 * project's own settings, and registers that tree as a project of its own so a
 * Session can be opened in it. Dropping one is offered only while its flow has
 * run nothing: an input whose first step has landed products is evidence, and
 * unlisting it is not a reason to destroy it. The project's own flow is never
 * droppable — it is the one that existed before any of this.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { Button, IconPlusOutlineRegular, PathLabel } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  YxspecDocumentListing,
  YxspecDocumentView,
  YxspecInputView,
} from '@deepseek-ai/dsh-yxspec-api/types'
import { DocumentChoices } from './DocumentChoices.tsx'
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
  const bare = document.slice(document.lastIndexOf('/') + 1).replace(/\.[^.]+$/, '')
  // An id is what addresses the input everywhere it is read, so it is derived rather than
  // asked for: a slug of the document's own name, which the operator can rename later.
  const id = bare.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'input'
  return { id, title: bare }
}

/**
 * The text one name field holds.
 * @param field - the field the control reading it renders beside.
 * @returns the name the operator typed.
 */
function typedName(field: RefObject<HTMLInputElement | null>): string {
  const element = field.current
  /* v8 ignore next -- the field and the control that reads it render together, so it is attached. */
  if (element === null) return ''
  return element.value
}

/** The class of a roster row: a row whose edit form is open adds that form's own wrapping. */
function rowClass(editing: boolean): string | undefined {
  return editing ? `${css.inputsRow} ${css.inputsEditing}` : css.inputsRow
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
  // Whether the add control has opened the candidates. The project's documents are read once, for
  // the two places that choose among them, but they are listed only where a choice is being made:
  // a roster with every document the host can find under it is the roster an operator loses.
  const [adding, setAdding] = useState(false)
  const nameRef = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | undefined>(undefined)
  const documents = listing?.documents ?? []

  const reload = useCallback((): void => {
    if (projectId === undefined) { setInputs([]); return }
    void loadInputs(projectId).then(setInputs, () => { setInputs([]) })
    // One read serves both places a document is chosen: the add control's candidates, and the
    // document the project's own flow runs against until the operator names another.
    void loadDocuments(projectId).then(
      (listing) => {
        if (listing === undefined) return
        setListing(listing)
        const first = listing.documents.at(0)?.path ?? ''
        setOwnName(nameOf(first))
        setOwnDocument(first)
      },
      // A refused read leaves the section claiming nothing: another project's document is not
      // this one's, and a form that still held it would write it back as if it had been chosen.
      () => { setOwnName(undefined); setOwnDocument('') },
    )
  }, [loadDocuments, loadInputs, projectId])
  useEffect(() => { reload() }, [reload])

  /** Read the documents the project holds now, so a choice is made from what is there. */
  const browse = useCallback((): void => {
    /* v8 ignore next -- the candidates are re-read from a rendered control, and the section
     * renders none until a project resolves. */
    if (projectId === undefined) return
    // A refused read leaves the listing as it was: the last answer still describes the project,
    // and clearing it would take away the choice along with the failure.
    void loadDocuments(projectId).then(setListing, () => undefined)
  }, [loadDocuments, projectId])

  if (projectId === undefined) return null

  /**
   * Open one row's edit form, on the document that row runs against as it stands.
   * @param document - the document the flow runs against before the edit.
   */
  const edit = (document: string): void => {
    setOwnDocument(document)
    setNaming(true)
    // Read again where the choice is being made: a document added to the project since this page
    // was mounted is exactly the one an operator opens the form to pick.
    browse()
  }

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
      setAdding(false)
      // The tree just created can hold documents of its own, so the candidates are read again
      // rather than kept from before the write.
      browse()
    }, (error: unknown) => {
      setFailure(error instanceof Error ? error.message : String(error))
    }).finally(() => { setBusy(false) })
  }

  /** Record the name the operator typed for the project's own flow, and the document it runs against. */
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
            never drops — it is what existed before any of the others. Until the host records it,
            this row is where it is named; once it is, the roster's own entry carries it like any
            other input. */}
        {own === undefined ? (
          <li className={rowClass(naming)} data-yxspec-own-input="">
            {naming
              ? (
                <OwnFlowForm
                  title={ownTitle ?? ownName ?? ''}
                  document={ownDocument}
                  documents={documents}
                  busy={busy}
                  onPick={setOwnDocument}
                  onSave={saveOwnName}
                  t={t}
                />
              )
              : (
                <>
                  <span className={css.inputsTitle}>{ownTitle ?? t('inputs.own')}</span>
                  <span className={css.inputsProgress}>{t('inputs.kept')}</span>
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => { edit(ownDocument) }}>
                    {t('inputs.nameOwn')}
                  </Button>
                </>
              )}
          </li>
        ) : null}
        {inputs.map(input => (
          <li
            key={input.id}
            className={rowClass(input.own === true && naming)}
            data-yxspec-input={input.id}
          >
            <span className={css.inputsText}>
              <span className={css.inputsTitle}>{input.title}</span>
              {input.document === '' ? null : <PathLabel path={input.document} />}
            </span>
            <span className={css.inputsProgress}>
              {input.treeReady
                ? t('inputs.progress', { done: input.completedStages, total: input.stages })
                : t('inputs.notStarted')}
            </span>
            {/* The project's own flow is edited where it is shown: the name it is listed under,
                and the document the project holds that it runs against. An input whose flow has
                landed something is evidence, not a row to clear away. */}
            {input.own === true
              ? (naming
                ? (
                  <OwnFlowForm
                    title={input.title}
                    document={ownDocument}
                    documents={documents}
                    busy={busy}
                    onPick={setOwnDocument}
                    onSave={saveOwnName}
                    t={t}
                  />
                )
                : (
                  <Button size="sm" disabled={busy} onClick={() => { edit(input.document) }}>
                    {t('inputs.nameOwn')}
                  </Button>
                ))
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
            <Button size="sm" variant="ghost" onClick={() => { setAdding(true); browse() }}>
              <IconPlusOutlineRegular size={14} />
              {t('inputs.add')}
            </Button>
            {adding && listing !== undefined
              ? (
                <DocumentChoices
                  caption={t('inputs.available')}
                  documents={documents}
                  chosen={undefined}
                  onPick={setChosen}
                  t={t}
                />
              )
              : null}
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
            <Button size="sm" disabled={busy} onClick={() => { add(chosen, typedName(nameRef)) }}>{t('inputs.create')}</Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setChosen(undefined) }}>
              {t('item.cancel')}
            </Button>
          </div>
        )}
      {failure === undefined ? null : <p className={css.inputsFailure} role="status">{failure}</p>}
    </div>
  )
}

/**
 * The form that names a project's own flow and picks the document it runs against.
 *
 * The two are one write, because a flow is recognised by the name its operator gave it and
 * performed against the document chosen here. The name field starts at the name the row already
 * carries, and the document is picked from the project's own documents rather than typed: a row
 * that addresses a path from memory can name a file the project does not hold.
 * @param props - the name to start from, the document the flow runs against, the candidates, the busy seat, the handlers, and copy.
 * @returns the name field with its save control, and the documents to choose from.
 */
function OwnFlowForm({ title, document, documents, busy, onPick, onSave, t }: {
  readonly title: string
  readonly document: string
  readonly documents: readonly YxspecDocumentView[]
  readonly busy: boolean
  readonly onPick: (path: string) => void
  readonly onSave: (typed: string, picked: string) => void
  readonly t: InputsSectionProps['t']
}): ReactNode {
  const nameRef = useRef<HTMLInputElement>(null)
  /** Write the name the field holds with the document the rows below stand on. */
  const save = (): void => { onSave(typedName(nameRef), document) }
  return (
    <>
      <div className={css.inputsEditRow}>
        <input
          className={css.inputsName}
          aria-label={t('inputs.name')}
          data-yxspec-own-name=""
          defaultValue={title}
          onKeyDown={(event) => { if (event.key === 'Enter') save() }}
          ref={nameRef}
        />
        <Button size="sm" disabled={busy} onClick={save}>
          {t('inputs.save')}
        </Button>
      </div>
      <DocumentChoices
        caption={t('inputs.pickDocument')}
        documents={documents}
        chosen={document}
        disabled={busy}
        onPick={onPick}
        t={t}
      />
    </>
  )
}
