/**
 * YXSpec process section: the ASPICE stage list with each stage's artifact landing status, the
 * information items with the document behind each, and the build servers the project declared with
 * what their last connection test concluded.
 *
 * The server list is here because the question it answers is asked from here: an operator looking at
 * a stalled stage wants to know whether the machine that compiles it is reachable, and the wizard
 * that declared the server is no longer on screen once the project is running. The items block is
 * here for the same reason from the other side: a stage whose documents are unbound is what the
 * operator is looking at when they have to say which document the project already holds.
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import {
  Button, IconChevronDownOutlineRegular, IconChevronRightOutlineRegular, IconQuestionOutlineRegular, Modal, PathLabel,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { YxspecRemoteServerView, YxspecStageView, YxspecStatusValue } from '@deepseek-ai/dsh-yxspec-api/types'
import { ItemBindings } from './ItemBindings.tsx'
import { StageMissing } from './StageMissing.tsx'
import css from './YxspecSection.module.css'
import { resolveProjectId } from './project.ts'
import { ServerStateDot } from './ServerStateDot.tsx'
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
  const [servers, setServers] = useState<readonly YxspecRemoteServerView[]>([])
  // A refused test leaves its reason on the declaration; the card shows a
  // control rather than the words, so a long host message cannot reshape it.
  const [serverDetail, setServerDetail] = useState<{ readonly title: string; readonly reason: string } | undefined>(undefined)
  // The stage whose missing artifacts are open in a dialog, if any.
  const [missingStage, setMissingStage] = useState<YxspecStageView | undefined>(undefined)
  const [probing, setProbing] = useState<string | undefined>(undefined)
  const { load, loadServers, probeServer, loadItems, adoptItem, collectItem, unadoptItem } = props
  const { sessionId } = props
  const { loadMetadataRequest, conformMetadata, proposeStep, showChat } = props
  const { useWorkspaces, useSessions } = props
  // The project comes from the same two catalogues the wizard resolves it from, rather than from a
  // prop the panel owner would have to thread through every other section.
  const workspaces = useWorkspaces(whole => whole)
  const sessions = useSessions(whole => whole)
  const projectId = resolveProjectId(workspaces, sessions)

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

  const reloadServers = useCallback((): void => {
    if (projectId === undefined) {
      setServers([])
      return
    }
    void loadServers(projectId).then(
      (value) => { setServers(value) },
      // An absent build-server namespace is not a failure of this section: it renders its process
      // state and simply has no servers to show.
      () => { setServers([]) },
    )
  }, [loadServers, projectId])

  useEffect(() => { reloadServers() }, [reloadServers])

  /*
   * A test is a write on the declaration (the host stores its outcome), so the section re-reads its
   * list afterwards rather than holding an answer: the status line then describes what the host
   * recorded, which is the same thing a reloaded panel shows.
   */
  const test = async (serverId: string): Promise<void> => {
    /* v8 ignore next -- the control renders only for a resolved project, so this guard is a second
     * line of defence rather than a live path. */
    if (projectId === undefined) return
    setProbing(serverId)
    try {
      await probeServer(projectId, serverId)
    } catch {
      // A refused call leaves the stored state as it was; the row keeps saying what it last knew,
      // and the wizard is where a refusal is explained. Silence here is deliberate: this section
      // owns no notice surface, and inventing one would be a second place to read the same fact.
    } finally {
      setProbing(undefined)
      reloadServers()
    }
  }

  /*
   * One block, two readings. The process read and the build-server read are independent — the
   * servers live in a namespace a deployment may not mount — so neither may hide the other: an
   * operator whose process service is missing still needs to know whether the machine that
   * compiles is reachable, and one with no build-server plugin still needs the stage list.
   *
   * A server card carries no tone of its own: the state it shows is the dot, and a second verdict
   * drawn from the same record would be a second answer to the same question. The card is as wide
   * as an information item's, because both carry a destination and a control rather than a count.
   */
  const serversBlock = servers.length === 0
    ? null
    : (
      <section className={css.flowGroup} data-yxspec-servers="">
        <h3 className={css.flowTitle}>{props.t('section.servers')}</h3>
        <ul className={css.flowRow}>
          {servers.map((server) => {
            const failure = server.lastProbeError
            const name = server.title || server.serverId
            return (
              <li key={server.serverId} className={`${css.card} ${css.flowCard} ${css.serverCard}`} data-yxspec-server={server.serverId}>
                <div className={css.head}>
                  <span className={css.title} title={server.destination}>{name}</span>
                  {/* The state reads at the card's top-right corner, beside the name it belongs to. */}
                  <ServerStateDot server={server} t={props.t} className={css.state} words={false} />
                  {failure === undefined ? null : (
                    <button
                      type="button"
                      className={css.info}
                      aria-label={props.t('server.detail')}
                      data-yxspec-server-detail=""
                      onClick={() => { setServerDetail({ title: name, reason: failure }) }}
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
                    {props.t('server.probe')}
                  </Button>
                </div>
              </li>
            )
          })}
        </ul>
      </section>
    )
  if (unavailable) {
    return (
      <div className={css.section} data-yxspec-empty="">
        <p className={css.groupTitle}>{props.t('empty')}</p>
        {serversBlock}
      </div>
    )
  }
  if (state === undefined) {
    return <div className={css.section} data-yxspec-loading="">{serversBlock}</div>
  }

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
        adoptItem={adoptItem}
        collectItem={collectItem}
        unadoptItem={unadoptItem}
        loadMetadataRequest={loadMetadataRequest}
        conformMetadata={conformMetadata}
        t={props.t}
        stageTitles={stageTitles}
      />
      {serversBlock}
      {missingStage === undefined ? null : (
        <StageMissing
          stage={missingStage}
          props={props}
          propose={proposeStep}
          showChat={showChat}
          onClose={() => { setMissingStage(undefined) }}
        />
      )}
      {serverDetail === undefined ? null : (
        <Modal
          open
          tone="warning"
          title={props.t('server.detailTitle')}
          description={serverDetail.title}
          closeLabel={props.t('server.detailClose')}
          className={css.detailDialog as string}
          contentClassName={css.missingScroll as string}
          onClose={() => { setServerDetail(undefined) }}
        >
          <p className={css.detailReason} data-yxspec-server-reason="">{serverDetail.reason}</p>
        </Modal>
      )}
    </div>
  )
}
