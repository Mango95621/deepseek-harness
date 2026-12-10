/**
 * What one stage still owes: the artifacts its steps declare and the
 * filesystem does not hold, and the way to start producing them.
 *
 * A card that says "7 missing" is a count, not an answer. The operator's
 * question is which documents, which step produces them, and what to do next,
 * so this dialog says all three: the artifacts grouped under the step that
 * declares them, the next step to run, and a control that hands the work to
 * the Session's own agent — with the request written into the composer rather
 * than sent, because the operator reads and sends it.
 *
 * The opening count is artifacts and the cards are steps, so both counts are
 * stated here: a stage whose missing artifacts all belong to one step opens
 * onto one card, and a card with no number would read as a missing item.
 */
import { useState, type ReactNode } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { YxspecStageView } from '@deepseek-ai/dsh-yxspec-api/types'
import type { YxspecSectionProps } from './slots.ts'
import css from './YxspecSection.module.css'

/**
 * The steps of one stage that still owe an artifact, each with the artifacts
 * it declares and the filesystem does not hold.
 * @param stage - the stage as the host reported it.
 * @returns one entry per unfinished step that produces something missing.
 */
function pendingSteps(stage: YxspecStageView): { readonly title: string; readonly missing: readonly string[] }[] {
  const missing = new Set(stage.missing ?? [])
  const steps: { title: string; missing: string[] }[] = []
  for (const step of stage.steps) {
    const owed = step.produces.filter(path => missing.has(path))
    if (owed.length > 0) steps.push({ title: step.title, missing: owed })
  }
  return steps
}

/**
 * Render the artifacts one stage still owes and the control that starts the
 * work, asking before it writes anything.
 * @param props.stage - the stage whose card was opened.
 * @param props.props - the section's slot props, carrying the bound translator.
 * @param props.onClose - close the dialog.
 * @param props.propose - write one request into the Session's composer.
 * @param props.showChat - select the Chat View the composer belongs to.
 * @returns the dialog.
 */
export function StageMissing({ stage, props, onClose, propose, showChat }: {
  readonly stage: YxspecStageView
  readonly props: YxspecSectionProps
  readonly onClose: () => void
  readonly propose: (prompt: string) => boolean
  readonly showChat: () => void
}): ReactNode {
  const [confirming, setConfirming] = useState<string | undefined>(undefined)
  const [outcome, setOutcome] = useState<string | undefined>(undefined)
  const steps = pendingSteps(stage)
  // The count that opened this dialog counts artifacts; the cards count steps. Both numbers
  // are shown so the two readings agree on screen instead of looking like a lost item.
  const owed = stage.missing?.length ?? 0

  /**
   * Hand one step to the agent: the request lands in the composer, never in a
   * sent turn, so an operator who disagrees with the words can edit them.
   */
  const start = (title: string, missing: readonly string[]): void => {
    const prompt = props.t('stage.prompt', {
      stage: `${stage.aspice} ${stage.title}`,
      title,
      missing: missing.join('、'),
    })
    const written = propose(prompt)
    setOutcome(written ? props.t('stage.proposed') : props.t('stage.proposeFailed'))
    if (written) showChat()
  }

  return (
    <Modal
      open
      title={props.t('stage.missingTitle')}
      description={`${stage.aspice} ${stage.title} · ${props.t('section.missing', { count: owed })}`}
      closeLabel={props.t('stage.close')}
      className={css.missingDialog as string}
      contentClassName={css.missingScroll as string}
      onClose={onClose}
    >
      <div className={css.missingBody} data-yxspec-missing="">
        {steps.length === 0 ? (
          <p className={css.missingNone}>{props.t('stage.missingNone')}</p>
        ) : (
          steps.map(step => (
            <section key={step.title} className={css.missingStep} data-yxspec-missing-step={step.title}>
              <h4 className={css.missingStepTitle}>
                {`${step.title} · ${props.t('section.missing', { count: step.missing.length })}`}
              </h4>
              <ul className={css.missingList}>
                {step.missing.map(path => <li key={path}>{path}</li>)}
              </ul>
              {confirming === step.title ? (
                <div className={css.missingActions} data-yxspec-missing-confirm="">
                  <span>{props.t('stage.confirm')}</span>
                  <Button size="sm" onClick={() => { start(step.title, step.missing) }}>
                    {props.t('stage.start')}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => { setConfirming(undefined) }}>
                    {props.t('item.cancel')}
                  </Button>
                </div>
              ) : (
                <div className={css.missingActions}>
                  <Button
                    size="sm"
                    variant="ghost"
                    data-yxspec-missing-generate=""
                    onClick={() => { setConfirming(step.title); setOutcome(undefined) }}
                  >
                    {props.t('stage.generate')}
                  </Button>
                </div>
              )}
            </section>
          ))
        )}
        {steps.length === 0 ? null : <p className={css.missingGuide}>{props.t('stage.missingGuide')}</p>}
        {outcome === undefined ? null : (
          <p className={css.missingOutcome} role="status" data-yxspec-missing-outcome="">{outcome}</p>
        )}
      </div>
    </Modal>
  )
}
