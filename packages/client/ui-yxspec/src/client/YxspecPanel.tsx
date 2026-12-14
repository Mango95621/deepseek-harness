/**
 * YXSpec process section: the ASPICE stage list with each stage's artifact landing status, and the
 * information items with the document behind each. The items block is here because a stage whose
 * documents are unbound is what the operator is looking at when they have to say which document the
 * project already holds.
 */
import { useEffect, useState, type ReactNode } from 'react'
import { IconChevronDownOutlineRegular, IconChevronRightOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { YxspecStageView, YxspecStatusValue } from '@deepseek-ai/dsh-yxspec-api/types'
import { ItemBindings } from './ItemBindings.tsx'
import { StageMissing } from './StageMissing.tsx'
import css from './YxspecSection.module.css'
import { resolveConversationProjectId } from './project.ts'
import type {} from '@deepseek-ai/dsh-working-directory/types'
import type { YxspecSectionProps } from './slots.ts'
import type { YxspecKey } from './locales.ts'

/**
 * Dictionary keys of the stage groups the shipped model declares. A deployment
 * that declares another group keeps its own name as the heading, because the
 * model is configurable and an unknown group is not an error.
 */
const GROUP_KEYS: Record<string, YxspecKey | undefined> = {
  ingestion: 'group.ingestion',
  requirements: 'group.requirements',
  design: 'group.design',
  implementation: 'group.implementation',
  verification: 'group.verification',
}

/**
 * The heading of one stage group: its localized title, or the declared name
 * for a group the dictionaries do not know.
 * @param name - the group name the stage model declares.
 * @param props - the section's slot props, carrying the bound translator.
 * @returns the heading text.
 */
function groupTitle(name: string, props: YxspecSectionProps): string {
  const key = GROUP_KEYS[name]
  return key === undefined ? name : props.t(key)
}

/**
 * Whether one stage's work is finished: every step it declares is complete,
 * and the inputs it declares are all on disk. A stage nobody asked about is not
 * called finished — the panel asks, so an unread stage means the read failed.
 * @param stage - the stage as the host reported it.
 * @returns true when nothing about the stage is left to do.
 */
function stageComplete(stage: YxspecStageView): boolean {
  return stage.landed === true && stage.completedSteps === stage.steps.length
}

/**
 * The stage the process stands at: the first one in declaration order whose
 * status is known and whose work is unfinished. Everything before it is done
 * and everything after it waits, so one marker is enough to say where the work
 * is; a process whose every stage is finished has none, and a stage nobody
 * asked about is skipped rather than guessed at.
 * @param stages - the stages as the host reported them, in declaration order.
 * @returns the id of the current stage, or undefined when no stage is known to be unfinished.
 */
function currentStageId(stages: readonly YxspecStageView[]): string | undefined {
  return stages.find(stage => stage.landed !== undefined && !stageComplete(stage))?.id
}

/**
 * Group the stages the way the flow reads: in declaration order, one heading
 * per group, each stage under the group it declares.
 * @param stages - the stages as the host reported them.
 * @returns the groups in first-appearance order, each with its stages.
 */
function groupStages(stages: readonly YxspecStageView[]): { readonly name: string; readonly stages: readonly YxspecStageView[] }[] {
  const groups: { name: string; stages: YxspecStageView[] }[] = []
  for (const stage of stages) {
    const found = groups.find(group => group.name === stage.group)
    if (found === undefined) groups.push({ name: stage.group, stages: [stage] })
    else found.stages.push(stage)
  }
  return groups
}

/**
 * One stage card: the process it realizes, how far its work has run, and what is still missing.
 *
 * The position is drawn twice — as a bar and as the count — because the card is read at a glance
 * from the panel and a bar alone cannot say whether the stage stands at three steps or thirteen.
 * A stage the caller did not ask about carries neither: its card states what the model declares and
 * nothing about the filesystem.
 */
function StageCard({ stage, props, current, onMissing }: {
  readonly stage: YxspecStageView
  readonly props: YxspecSectionProps
  readonly current: boolean
  readonly onMissing: (stage: YxspecStageView) => void
}): ReactNode {
  const frozen = stage.steps.filter(step => step.frozen).length
  const state = stage.landed === undefined
    ? props.t('section.unknown')
    : stage.landed
      ? props.t('section.landed')
      : props.t('section.missing', { count: stage.missing?.length ?? 0 })
  const tone = stage.landed === undefined ? 'unknown' : stage.landed ? 'ok' : 'missing'
  const done = stage.completedSteps
  return (
    <div className={`${css.card} ${css.flowStage}`} data-tone={tone} data-yxspec-stage={stage.id} data-current={current ? '' : undefined}>
      <div className={css.head}>
        <span className={css.aspice}>{stage.aspice}</span>
        {current ? <span className={css.current}>{props.t('stage.current')}</span> : null}
        <span className={css.title} title={stage.title}>{stage.title}</span>
        {(stage.missing?.length ?? 0) === 0 ? (
          <span className={css.state}>{state}</span>
        ) : (
          // The count is the way in: what is missing, and how to produce it, is
          // the answer a card cannot carry.
          <button
            type="button"
            className={`${css.state} ${css.stateAction}`}
            aria-label={props.t('stage.missingDetail')}
            data-yxspec-stage-missing={stage.id}
            onClick={() => { onMissing(stage) }}
          >
            {state}
          </button>
        )}
      </div>
      <div className={css.meta}>
        <span data-yxspec-stage-count="">
          {stage.steps.length}
          {frozen > 0 ? ` · ${props.t('step.frozen')}×${frozen}` : ''}
        </span>
        {done === undefined ? null : (
          <>
            <span
              className={css.progress}
              role="progressbar"
              aria-label={props.t('stage.progress', { done, total: stage.steps.length })}
              aria-valuenow={done}
              aria-valuemin={0}
              aria-valuemax={stage.steps.length}
            >
              <span
                className={css.progressFill}
                style={{ width: `${stage.steps.length === 0 ? 0 : (done / stage.steps.length) * 100}%` }}
              />
            </span>
            <span className={css.metaEnd}>{done}/{stage.steps.length}</span>
          </>
        )}
      </div>
    </div>
  )
}

/**
 * Render the YXSpec process section. Loads once on mount; the section owns no process
 * state, so a stale read is corrected by the next mount rather than by a subscription —
 * deliberately, because a live subscription would add host→client traffic for a table that
 * changes only when an agent advances a step.
 * @param props - the slot props, carrying the bound translator and the loader.
 * @returns the section body.
 */
export function YxspecSection(props: YxspecSectionProps): ReactNode {
  const [state, setState] = useState<YxspecStatusValue | undefined>()
  const [unavailable, setUnavailable] = useState(false)
  // The stage whose missing artifacts are open in a dialog, if any.
  const [missingStage, setMissingStage] = useState<YxspecStageView | undefined>(undefined)
  const { load, loadItems, loadDocuments, adoptItem, collectItem, unadoptItem } = props
  const { sessionId } = props
  const { loadMetadataRequest, conformMetadata, proposeStep, showChat } = props
  const { useWorkspaces, useSessions, useProjection } = props
  // The project comes from the same catalogues the wizard resolves it from, rather than from a
  // prop the page owner would have to thread through every other section. It is the project the
  // Conversation belongs to, not the one this Session happens to be: a child conversation reads
  // its parent's process, and a Session working inside the project's tree resolves to it.
  const workspaces = useWorkspaces(whole => whole)
  const sessions = useSessions(whole => whole)
  const workingDirectory = useProjection('workingDirectory')
  const projectId = resolveConversationProjectId(workspaces, sessions, sessionId, workingDirectory)

  /*
   * The process state is read from the host, which answers from the filesystem — so the
   * read is only as fresh as its last call, and a step the Session just finished moves
   * nothing here until the next one. The Session's own update stamp is what says the
   * agent appended something: one turn that produced an artifact updates it, and the
   * cards follow the work rather than the page's age. It is a stamp, not the events
   * themselves, because what changed is on disk and the ledger reads it from there.
   */
  const sessionUpdatedAt = useSessions(snapshot => snapshot.byId[sessionId]?.updatedAt)
  useEffect(() => {
    let live = true
    void load(projectId, undefined).then(
      (value) => {
        if (!live) return
        if (value === undefined) setUnavailable(true)
        else {
          setState(value)
          setUnavailable(false)
        }
      },
      () => { if (live) setUnavailable(true) },
    )
    return () => { live = false }
  }, [load, projectId, sessionUpdatedAt])

  if (unavailable) {
    return (
      <div className={css.section} data-yxspec-empty="">
        <p className={css.groupTitle}>{props.t('empty')}</p>
      </div>
    )
  }
  if (state === undefined) return <div className={css.section} data-yxspec-loading="" />

  // One marker for the whole flow: the stage the process stands at.
  const current = currentStageId(state.stages)
  // The items name the process that asks for them; the stage list is where those
  // codes are spelled out.
  const stageTitles = new Map(state.stages.map(stage => [stage.aspice, stage.title]))

  return (
    <div className={css.section} data-yxspec-root="">
      <div className={css.identity} data-yxspec-identity="">
        <span>{props.t('identity.specId')} <span className={css.identityValue}>{state.identity.specId}</span></span>
        <span>{props.t('identity.customer')} <span className={css.identityValue}>{state.identity.customer}</span></span>
      </div>
      {groupStages(state.stages).map((group, index) => (
        <section key={group.name} className={css.flowGroup} data-yxspec-group={group.name}>
          {index === 0 ? null : (
            // The flow continues into the next group: a line and a chevron under
            // the row above, so the groups read as one process rather than as
            // separate lists that happen to share a page.
            <span className={css.flowLink} aria-hidden="true">
              <IconChevronDownOutlineRegular size={14} />
            </span>
          )}
          <h3 className={css.flowTitle}>
            {groupTitle(group.name, props)}
          </h3>
          <ol className={css.flowRow}>
            {group.stages.map(stage => (
              <li key={stage.id} className={css.flowStep} data-yxspec-step={stage.id}>
                <StageCard stage={stage} props={props} current={stage.id === current} onMissing={setMissingStage} />
                <span className={css.flowArrow} aria-hidden="true">
                  <IconChevronRightOutlineRegular size={16} />
                </span>
              </li>
            ))}
          </ol>
        </section>
      ))}
      <ItemBindings
        project={projectId}
        loadItems={loadItems}
        loadDocuments={loadDocuments}
        adoptItem={adoptItem}
        collectItem={collectItem}
        unadoptItem={unadoptItem}
        loadMetadataRequest={loadMetadataRequest}
        conformMetadata={conformMetadata}
        t={props.t}
        stageTitles={stageTitles}
      />
      {missingStage === undefined ? null : (
        <StageMissing
          stage={missingStage}
          props={props}
          propose={proposeStep}
          showChat={showChat}
          onClose={() => { setMissingStage(undefined) }}
        />
      )}
    </div>
  )
}
