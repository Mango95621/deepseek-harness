/**
 * The documents the host enumerated for a project, as the rows an operator picks one from.
 *
 * Two surfaces ask this of the same list: the project configuration dialog's inputs section, where a flow is given
 * the document it runs against, and the process panel's items, where an information item is bound
 * to a document the project already holds. Both are the operator's act rather than the model's,
 * and both are answered from the host's own enumeration — the operator recognises the document
 * they mean among the project's documents rather than remembering its path, and a path typed from
 * memory addresses a file the project may not hold at all.
 *
 * Every row carries the same selection mark, so the list reads as a choice rather than as a
 * statement of what the project holds, and the caption says which choice it is: the caller owns
 * that sentence because the two surfaces ask different questions of the same list. A project
 * holding none says so where the choice would be, rather than opening onto nothing — under a
 * caption, because which list came up empty is what tells the operator where to look.
 */
import type { ReactNode } from 'react'
import { PathLabel } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { YxspecDocumentView } from '@deepseek-ai/dsh-yxspec-api/types'
import type { NS } from './locales.ts'
import css from './YxspecSection.module.css'

/**
 * Render one project's documents as rows, each marked as one of a set to choose from.
 * @param props - the sentence naming the choice, the candidates, the chosen path, the two in-flight seats, the pick handler, and copy.
 * @returns the caption with the document rows, or the line that says why there are none.
 */
export function DocumentChoices({
  caption, documents, chosen, loading = false, disabled = false, onPick, t,
}: {
  readonly caption: string
  readonly documents: readonly YxspecDocumentView[]
  readonly chosen: string | undefined
  /** Whether the enumeration is still in flight: an empty list and an unread one are not the same answer. */
  readonly loading?: boolean
  readonly disabled?: boolean
  readonly onPick: (path: string) => void
  readonly t: PropsLocale<typeof NS>['t']
}): ReactNode {
  return (
    <div className={css.documents} data-yxspec-documents="">
      <span className={css.documentsCaption}>{caption}</span>
      {loading
        ? <p className={css.hint} role="status">{t('inputs.loading')}</p>
        : documents.length === 0
          ? <p className={css.hint}>{t('inputs.noCandidates')}</p>
          : (
            <div className={css.documentsList}>
              {documents.map(candidate => (
                // The root index is part of the identity: a project spans several repositories, so
                // the same relative path can name two documents and only the root tells them apart.
                <button
                  key={`${candidate.rootIndex}:${candidate.path}`}
                  type="button"
                  className={css.documentChoice}
                  aria-pressed={candidate.path === chosen}
                  disabled={disabled}
                  data-yxspec-document={candidate.path}
                  onClick={() => { onPick(candidate.path) }}
                >
                  <PathLabel path={candidate.path} />
                </button>
              ))}
            </div>
          )}
    </div>
  )
}
