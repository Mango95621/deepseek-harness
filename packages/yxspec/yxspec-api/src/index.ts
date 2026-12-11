/**
 * Host Remote owner for the YXSpec process surface. Exposes the ASPICE stage model, each
 * stage's landing status, and the document behind every information item to the desktop
 * client as the `yxspec` namespace, so the UI reads the same domain service the gate plugins
 * enforce against — one source of truth, not a second copy of the stage table in the front
 * end.
 *
 * The controller is a thin projection: it owns no rules, and the one write it carries is a
 * front door onto an operation the domain service already performs. Every value it returns
 * comes from `ctx.yxspec` and `ctx.yxspecArtifacts`, which are the seams the gate and freeze
 * plugins already consume.
 * @module @deepseek-ai/dsh-yxspec-api
 */

import { Context } from '@deepseek-ai/cordis'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { checkDocumentMetadata, conformanceSidecarPath } from '@deepseek-ai/dsh-yxspec/conformance'
import { resolveProjectConfigPath } from '@deepseek-ai/dsh-yxspec/project'
import type { YxspecArtifactLedger } from '@deepseek-ai/dsh-yxspec-artifact'
import type { YxspecService } from '@deepseek-ai/dsh-yxspec'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
// Type-only: pulls the `ctx.workspaceRegistry` service merge.
import type {} from '@deepseek-ai/dsh-workspace'
import { YxspecRemoteController } from './remote.ts'
import { readDocumentListing } from './documents.ts'
import type {
  YxspecAddInputRequest,
  YxspecDocumentListing,
  YxspecMetadataRequestView,
  YxspecDomainView,
  YxspecFindingView,
  YxspecInputStatusRequest,
  YxspecInputView,
  YxspecItemView,
  YxspecStageView,
  YxspecRemoveInputRequest,
  YxspecSetOwnInputRequest,
  YxspecStatusValue,
  YxspecStepView,
} from './types.ts'

export type * from './types.ts'

/**
 * The directories a newly created instance is given, so the process has the tree it writes into
 * before its first step runs. The set is the model's own skeleton: intaken material, the
 * documents a flow generates, its working tasks, its tests and their reports, and the
 * traceability it keeps beside them.
 */
/**
 * The id the project's own input carries: a sentinel no document-derived slug can produce, so a
 * project cannot shadow the flow it arrived with.
 */
export const OWN_INPUT_ID = '.'

const INSTANCE_DIRECTORIES = [
  'project/inputs/raw',
  'project/specification',
  'project/specs',
  'project/tasks',
  'project/tests/reports',
  'project/traceability',
] as const
export { YxspecRemoteController } from './remote.ts'

/**
 * Merge this owner's Remote failure vocabulary. Declaring the codes next to the throwing
 * code is the protocol's convention; a caller can then branch on `code` with `details`
 * already narrowed.
 */
declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** The YXSpec domain service (`ctx.yxspec`) is not mounted in this context. */
    'yxspec/service-unavailable': {}
    /** The YXSpec artifact ledger (`ctx.yxspecArtifacts`) is not mounted in this context. */
    'yxspec/ledger-unavailable': {}
    /** The domain service refused the recording; the message carries its reason. */
    'yxspec/record-refused': {}
    /** The named project is not one this deployment declared. */
    'yxspec/project-unknown': {}
    /** An input was named without an id or a title, so there is nothing to address it by. */
    'yxspec/input-invalid': {}
    /** The document an input was to be read from is not in the project. */
    /** No input of that id is declared in the project. */
    'yxspec/input-unknown': {}
    /** The input is declared but its tree carries no declaration to read yet. */
    'yxspec/input-not-started': {}
    'yxspec/document-missing': {}
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host owner of the `yxspec` Remote namespace. */
    yxspecController: YxspecController
  }
}

/**
 * Host service backing the generated `ctx.remote.yxspec` namespace. The client renders
 * process state; it does not advance it. Advancing a step is a tool call, which travels
 * through the gate — the same path an agent takes. Recording an adoption is the one write
 * here, and it is not a step: it says which document satisfies an item, and the gate then
 * holds the flow to that document.
 */
export class YxspecController extends TypertRemoteService {
  /**
   * No `static inject`: the two seams are read per call through `ctx.get` so the namespace
   * is published on every deployment and a missing seam surfaces as the typed error below.
   * Declaring them here would instead hold the whole plugin pending — `ctx.yxspecController`
   * would be absent, the client's `yxspec` namespace would never appear, and the section
   * would vanish with no diagnostic rather than reporting what is missing.
   * @param ctx - Host context carrying the domain service and artifact ledger.
   */
  constructor(ctx: Context) {
    super(ctx, 'yxspecController', { namespace: 'yxspec' })
    // Second Remote owner of this package, mounted here because this module is the Loader
    // entry the deployment names. Its own data source (`ctx.yxspecRemote`) is optional, so
    // the child registers on every deployment and simply reports an empty list where no
    // remote plugin is mounted — see `./remote.ts`.
    ctx.plugin(YxspecRemoteController)
  }

  /**
   * The declared identity, stage model, and dual-track map in one call, plus each named
   * stage's landing status.
   * @param workspaceId - the declared project to read; omitted reads the deployment's own root.
   * @param landedStages - stage ids to compute status for; omitted means every stage.
   * @returns the projected process state.
   * @throws RemoteError when the project is not declared or the services are not mounted.
   */
  @Remote
  async status(workspaceId: string | undefined, landedStages?: string[]): Promise<YxspecStatusValue> {
    const services = await this.services(workspaceId)
    return await this.statusOf(services.yxspec, this.requireLedger(services), landedStages)
  }

  /**
   * The stage detail of one input's own tree.
   *
   * The list an operator picks from answers "which input, and how far along"; this answers the
   * second question in full, reading the input's tree through the same per-project seam the
   * roster uses rather than through a workspace registration, so an instance the operator has
   * just created reads correctly before anything else knows about it.
   * @param request - the project, the input's identity, and which stages to compute landing for.
   * @returns that input's process state, in the shape the page already renders.
   * @throws RemoteError when the project is unknown, the input is not declared, or its tree does not mount.
   */
  @Remote
  async inputStatus(request: YxspecInputStatusRequest): Promise<YxspecStatusValue> {
    const { yxspec } = await this.services(request.workspaceId)
    const projects = this.ctx.get('yxspecProjects')
    if (projects === undefined) {
      throw new RemoteError('yxspec/service-unavailable', 'ctx.yxspecProjects is not mounted', {})
    }
    const input = yxspec.inputs().find(entry => entry.id === request.id)
    if (input === undefined) {
      throw new RemoteError('yxspec/input-unknown', `no input "${request.id}" is declared`, {})
    }
    const tree = isAbsolute(input.tree) ? input.tree : resolve(yxspec.root, input.tree)
    try {
      const mounted = await projects.forTree(tree)
      return await this.statusOf(mounted.domain, mounted.artifacts, request.landedStages)
    } catch (error: unknown) {
      throw new RemoteError('yxspec/input-not-started', messageOf(error), {})
    }
  }

  /**
   * Project one domain service and its ledger into the page's process state.
   * @param yxspec - the domain service to read.
   * @param ledger - its artifact ledger.
   * @param landedStages - stage ids to compute landing for; omitted means every stage.
   * @returns the projected state.
   */
  private async statusOf(
    yxspec: YxspecService,
    ledger: YxspecArtifactLedger,
    landedStages?: string[],
  ): Promise<YxspecStatusValue> {
    const snapshot = await yxspec.snapshot()
    const wanted = landedStages ?? snapshot.stages.map(stage => stage.id)

    const stages: YxspecStageView[] = []
    for (const stage of snapshot.stages) {
      const steps: YxspecStepView[] = stage.steps.map(step => ({
        id: step.id,
        cell: step.cell,
        title: step.title,
        frozen: step.frozen,
        consumes: step.consumes.map(artifact => artifact.path),
        produces: step.produces.map(artifact => artifact.path),
        hasGateScript: step.gateScript !== undefined,
      }))
      const base = {
        id: stage.id,
        title: stage.title,
        aspice: stage.aspice,
        group: stage.group,
        steps,
      }
      if (!wanted.includes(stage.id)) {
        stages.push({ ...base })
        continue
      }
      // A stage is landed when every artifact its steps produce exists on disk, which is
      // the same reading `status()` completes the stage on. The ledger re-stats on every
      // query, so this reflects the filesystem now, not a cache.
      const declared = stage.steps.flatMap(step => step.produces.map(artifact => artifact.path))
      const missing = await ledger.missingOf(declared)
      // The position within the stage comes from the domain service's own completion rule rather
      // than a second reading of the artifact list: a step that produces nothing is complete when
      // the step after it is, and a caller counting products itself would report a stage standing
      // still at a review.
      let completedSteps = 0
      for (let at = 0; at < stage.steps.length; at++) {
        if (!await yxspec.stepComplete(stage, at, path => ledger.landed(path))) break
        completedSteps++
      }
      stages.push({ ...base, landed: missing.length === 0, missing, completedSteps })
    }

    const domains: YxspecDomainView[] = snapshot.domains.map(domain => ({
      domain: domain.domain,
      track: domain.track,
      hasEvidence: domain.evidence !== undefined,
    }))

    return {
      identity: {
        specId: snapshot.identity.specId,
        projectName: snapshot.identity.projectName,
        customer: snapshot.identity.customer,
        productType: snapshot.identity.productType,
      },
      root: yxspec.root,
      stages,
      domains,
      tracks: [...snapshot.tracks],
    }
  }

  /**
   * Candidate specification documents for one project, for the onboarding wizard's first
   * step, together with the directories the host enumerated to find them. A bounded
   * enumeration of the project's declared input and design directories; an unknown project,
   * an absent directory, or an unmounted registry all yield an empty listing rather than an
   * error, because "this project has no inputs yet" is a state the wizard renders and not a
   * failure.
   *
   * The search report travels with the candidates rather than in a second call: a client that
   * asked twice could be answered by two different filesystem states, and the report is
   * exactly what makes the empty case legible.
   *
   * `extraDirectories` is how the operator widens the search beyond the project's own layout.
   * It is a parameter rather than host state, and this controller stays read-only: where the
   * operator looks is a property of one operator's search, not of the project, and storing it
   * here would make an unvalidated write path into durable state to answer a question the
   * caller already holds. The client persists its own additions per project and passes them
   * back on each call; the host validates and walks them exactly as it walks the project's own
   * directories.
   * @param workspaceId - the project whose candidate documents to list.
   * @param extraDirectories - absolute directories to search in addition to the project's own;
   *   omitted or empty means the project's layout decides the search.
   * @returns the candidates, the absolute directories searched, and whether the ceiling
   *   truncated the listing.
   */
  @Remote
  async documents(
    workspaceId: string,
    extraDirectories?: string[],
  ): Promise<YxspecDocumentListing> {
    // Optional seam: a deployment that mounts no registry still lists (nothing) rather than
    // raising, which is why this is read through `ctx.get` and not as a property.
    return await readDocumentListing(
      this.ctx.get('workspaceRegistry'),
      workspaceId,
      extraDirectories ?? [],
    )
  }

  /**
   * The input documents one project runs its process for, each with the progress its own tree
   * has reached.
   *
   * A project performs its process against what it was given, and a delivery holds several of
   * those, so the list is the project's roster of running processes rather than one flow: every
   * entry reads its own tree through the same per-project seam the tool guards use, which is
   * what makes one input's products, frozen confirmations, and progress independent of another's.
   * An input whose tree carries no declaration yet is reported as not started instead of
   * failing the list.
   * @param workspaceId - the declared project to read; omitted reads the deployment's own root.
   * @returns one view per declared input, in declaration order.
   * @throws RemoteError when the project is not declared or its own services are not mounted.
   */
  @Remote
  async inputs(workspaceId?: string): Promise<YxspecInputView[]> {
    const { yxspec } = await this.services(workspaceId)
    const projects = this.ctx.get('yxspecProjects')
    const views: YxspecInputView[] = []
    for (const input of yxspec.inputs()) {
      const tree = isAbsolute(input.tree) ? input.tree : resolve(yxspec.root, input.tree)
      const base = {
        id: input.id, title: input.title, document: input.document, tree,
        ...input.id === OWN_INPUT_ID ? { own: true } : {},
      }
      // A tree counts as started once it carries its own declaration; a declared-but-uncreated
      // input is reported as not started rather than mounted over a directory that is not one.
      if (projects === undefined || resolveProjectConfigPath(tree) === undefined) {
        views.push({ ...base, treeReady: false, stages: 0, completedStages: 0, complete: false, missing: [] })
        continue
      }
      let mounted
      try {
        mounted = await projects.forTree(tree)
      } catch (error: unknown) {
        // A tree that is not there yet is "not started", not a broken list.
        console.error(`[yxspec] input "${input.id}" tree ${tree} did not mount:`, messageOf(error))
        views.push({ ...base, treeReady: false, stages: 0, completedStages: 0, complete: false, missing: [] })
        continue
      }
      const stages = mounted.domain.stages()
      let completedStages = 0
      let currentStage: string | undefined
      let currentStep: string | undefined
      const missing: string[] = []
      for (const stage of stages) {
        const status = await mounted.domain.status(stage.id, path => mounted.artifacts.landed(path))
        const owed = await mounted.artifacts.missingOf(stage.steps.flatMap(step => step.produces.map(a => a.path)))
        if (status.complete) { completedStages++; continue }
        currentStage ??= stage.id
        currentStep ??= status.currentStep
        missing.push(...owed)
      }
      views.push({
        ...base,
        treeReady: true,
        stages: stages.length,
        completedStages,
        complete: stages.length > 0 && completedStages === stages.length,
        ...currentStage === undefined ? {} : { currentStage },
        ...currentStep === undefined ? {} : { currentStep },
        missing: [...new Set(missing)],
      })
    }
    return views
  }

  /**
   * Add one input document to a project, creating the tree its process will run in.
   *
   * The instance is a tree, so creating one is creating files: the skeleton a process writes
   * into, a declaration seeded from the project's own (the same caliber, bindings, and
   * adoptions, and no inputs of its own), and the document copied in beside them, which is why
   * an instance is self-contained rather than pointing back at a file the operator may later
   * move. Nothing about the project's existing instance changes, so an input added later runs
   * the whole chain without touching what an earlier one landed.
   *
   * Making the tree a project of its own — the workspace registration a Session is opened in —
   * is the client's step, exactly as it is for the project the onboarding wizard creates.
   * @param request - the project, the input's identity, and the document it is read from.
   * @returns the project's inputs, including the new one, in the order `inputs` reports them.
   * @throws RemoteError when the project is unknown, the document is not there, or the id is unusable.
   */
  @Remote
  async addInput(request: YxspecAddInputRequest): Promise<YxspecInputView[]> {
    const { yxspec } = await this.services(request.workspaceId)
    const id = request.id.trim()
    const title = request.title.trim()
    if (id === '' || title === '') {
      throw new RemoteError('yxspec/input-invalid', 'an input needs a non-empty id and title', {})
    }
    const source = join(yxspec.root, ...request.document.split('/'))
    const staged = await readFile(source).catch(() => undefined)
    if (staged === undefined) {
      throw new RemoteError('yxspec/document-missing', `no document at ${request.document}`, {})
    }
    const tree = resolve(yxspec.root, request.tree ?? `specs/${id}`)
    const declaration = resolveProjectConfigPath(yxspec.root)
    const seed = declaration === undefined
      ? { schema: 'yxspec-config/v1' }
      : await readFile(declaration, 'utf8').then(text => JSON.parse(text) as Record<string, unknown>).catch(() => ({ schema: 'yxspec-config/v1' }))
    // An instance performs the process; it owns no inputs of its own.
    seed.inputs = []
    for (const directory of INSTANCE_DIRECTORIES) {
      await mkdir(join(tree, ...directory.split('/')), { recursive: true })
    }
    await writeFile(join(tree, 'yxspec.json'), `${JSON.stringify(seed, null, 2)}\n`, 'utf8')
    const relative = `project/specification/${request.document.split('/').at(-1) ?? `${id}.doc`}`
    await writeFile(join(tree, ...relative.split('/')), staged)
    await yxspec.recordInput({ id, title, document: relative, tree })
    return await this.inputs(request.workspaceId)
  }

  /**
   * Name the project's own flow and the document it runs against.
   *
   * The project's own tree is its first input, and it is the one nobody declares: the process a
   * delivery arrives with. Its name is the operator's — a flow is recognised by what it is run
   * against, and deriving one from a file name is a guess the operator should not have to correct.
   * Recorded like any other input, with the project's own tree as its instance.
   * @param request - the project, the name the operator typed, and the document it runs against.
   * @returns the project's inputs, with the own entry among them.
   * @throws RemoteError when the project is unknown or its services are not mounted.
   */
  @Remote
  async setOwnInput(request: YxspecSetOwnInputRequest): Promise<YxspecInputView[]> {
    const { yxspec } = await this.services(request.workspaceId)
    const title = request.title.trim()
    if (title === '') throw new RemoteError('yxspec/input-invalid', 'an input needs a non-empty title', {})
    try {
      await yxspec.recordInput({ id: OWN_INPUT_ID, title, document: request.document ?? '', tree: '.' })
    } catch (error: unknown) {
      throw new RemoteError('yxspec/record-refused', messageOf(error), {})
    }
    return await this.inputs(request.workspaceId)
  }

  /**
   * Drop one input from a project.
   *
   * Only the statement goes: the instance's tree, its declaration, and every product in it stay
   * where they are, because an input that was run is evidence and unlisting it is not a reason
   * to destroy it.
   * @param request - the project and the input's identity.
   * @returns the project's remaining inputs.
   * @throws RemoteError when the project is unknown.
   */
  @Remote
  async removeInput(request: YxspecRemoveInputRequest): Promise<YxspecInputView[]> {
    const { yxspec } = await this.services(request.workspaceId)
    await yxspec.forgetInput(request.id)
    return await this.inputs(request.workspaceId)
  }

  /**
   * Every workspace-relative path the domain model declares, so a client can render the
   * artifact tree without hardcoding the layout.
   * @param workspaceId - the declared project to read; omitted reads the deployment's own root.
   * @returns the declared artifact paths, de-duplicated and sorted.
   * @throws RemoteError when the project is not declared or the domain service is not mounted.
   */
  @Remote
  async declaredArtifacts(workspaceId?: string): Promise<string[]> {
    const { yxspec } = await this.services(workspaceId)
    const out = new Set<string>()
    for (const stage of yxspec.stages()) {
      for (const step of stage.steps) {
        for (const artifact of [...step.consumes, ...step.produces]) {
          out.add(artifact.path.replace(/\\/g, '/'))
        }
      }
    }
    return [...out].sort()
  }

  /**
   * The declared artifact paths belonging to one stage. A client rendering a stage detail
   * view calls this instead of filtering {@link declaredArtifacts}.
   * @param workspaceId - the declared project to read; omitted reads the deployment's own root.
   * @param stageId - the stage whose declared artifacts to return.
   * @returns the stage's declared artifact paths, de-duplicated and sorted; empty when the
   *   stage id is unknown.
   * @throws RemoteError when the project is not declared or the domain service is not mounted.
   */
  @Remote
  async declaredArtifactsOf(workspaceId: string | undefined, stageId: string): Promise<string[]> {
    const { yxspec } = await this.services(workspaceId)
    const stage = yxspec.stage(stageId)
    if (stage === undefined) return []
    const out = new Set<string>()
    for (const step of stage.steps) {
      for (const artifact of [...step.consumes, ...step.produces]) {
        out.add(artifact.path.replace(/\\/g, '/'))
      }
    }
    return [...out].sort()
  }

  /**
   * Resolve the process services that read one project.
   *
   * A deployment mounts the domain service once, at a root its own configuration
   * names; a Client asks about a project, and the two are the same thing only when
   * the deployment serves exactly that one. `ctx.yxspecProjects` owns that
   * resolution, the same one the tool guards and the step driver use, so a caller
   * asking about a project and a tool acting in it cannot read different trees.
   * @param workspaceId - the declared project whose tree to read, if the caller named one.
   * @returns the domain service and artifact ledger that read that project.
   * @throws RemoteError when the named project is not declared, or the services are absent.
   */
  private async services(workspaceId?: string): Promise<{ yxspec: YxspecService; artifacts: YxspecArtifactLedger | undefined }> {
    // The ledger is optional even here: a read of the stage model alone reads it as absent
    // and reports the seam by name, rather than losing the answer it can give.
    if (workspaceId === undefined) return { yxspec: this.domain(), artifacts: this.ctx.get('yxspecArtifacts') }
    const projects = this.ctx.get('yxspecProjects')
    if (projects === undefined) {
      throw new RemoteError('yxspec/service-unavailable', 'ctx.yxspecProjects is not mounted', {})
    }
    try {
      const scoped = await projects.forWorkspace(workspaceId)
      return { yxspec: scoped.domain, artifacts: scoped.artifacts }
    } catch (error: unknown) {
      throw new RemoteError('yxspec/project-unknown', messageOf(error), {})
    }
  }

  /** Resolve the domain service or fail with an actionable diagnostic. */
  private domain() {
    // `ctx.get` rather than a property read: the property read is gated on `inject`, so a
    // deployment that omitted the row would get cordis's own "cannot get property without
    // inject" instead of the code this method exists to report.
    const yxspec = this.ctx.get('yxspec')
    if (yxspec === undefined) {
      throw new RemoteError('yxspec/service-unavailable', 'ctx.yxspec is not mounted', {})
    }
    return yxspec
  }

  /**
   * Every information item this project's model covers, with the document behind it.
   *
   * This is what a client cannot derive for itself: the standard's rules live in the host,
   * and reading a document's sidecar is a filesystem walk the browser has no path to. The
   * report is the whole of what an operator needs to decide whether to bring a document to
   * standard, which is the answer the standard gives for one a project already held —
   * report and offer, rather than block.
   * @param workspaceId - the project to read; omitted reads the deployment's own root.
   * @returns one entry per item the model places, in stage order.
   * @throws RemoteError when the project is not declared, or the domain service or its ledger is not mounted.
   */
  @Remote
  async informationItems(workspaceId?: string): Promise<YxspecItemView[]> {
    const services = await this.services(workspaceId)
    const { yxspec } = services
    const ledger = this.requireLedger(services)
    const out: YxspecItemView[] = []
    const seen = new Set<string>()
    for (const stage of yxspec.stages()) {
      for (const step of stage.steps) {
        for (const artifact of [...step.consumes, ...step.produces]) {
          const item = artifact.item
          // One item can be declared by several steps; the first placement is the binding.
          if (item === undefined || seen.has(item)) continue
          seen.add(item)
          const adoption = yxspec.adoptionOf(item)
          out.push({
            item,
            process: stage.aspice,
            path: artifact.path,
            ...adoption === undefined ? {} : { adoption: adoption.source },
            landed: await ledger.landed(artifact.path),
            findings: await this.findingsFor(artifact.path),
          })
        }
      }
    }
    return out
  }

  /**
   * Record an adoption: bind one information item to a document the project already holds,
   * so the gate and the step driver read the document the project keeps instead of the path
   * this flow would have generated.
   *
   * This is the namespace's one write, and it is not a step: adoption is what a project that
   * arrives holding its documents does instead of regenerating one it maintains, and the
   * operator — not the model — is who knows which document satisfies the item. The recording
   * itself belongs to the domain service, which validates the item and the document and holds
   * the record durably; this method is a front door onto that one operation, exactly as
   * `declareServer` is for a build-server declaration.
   * @param workspaceId - the project the adoption belongs to; omitted reads the deployment's own root.
   * @param item - the information item's name, as the standard gives it.
   * @param path - the document's workspace-relative path.
   * @returns the refreshed item report, so a client renders the new binding without a second
   *   round trip that could read a different filesystem state.
   * @throws RemoteError when the domain service is not mounted, or it refused the recording.
   */
  @Remote
  async adopt(workspaceId: string | undefined, item: string, path: string): Promise<YxspecItemView[]> {
    try {
      await (await this.services(workspaceId)).yxspec.recordAdoption(item, path)
    } catch (error) {
      throw new RemoteError('yxspec/record-refused', messageOf(error), {})
    }
    return await this.informationItems(workspaceId)
  }

  /**
   * Collect an item's document from a URL and record the adoption.
   *
   * The retrieval happens on the host, not in the browser and not as a model tool call: the
   * operator names a URL, the host fetches it, and the document lands at the path this flow
   * declares for the item. Nothing is stored until a complete document is in place, so a URL
   * that answers with an error page, a truncated body, or nothing at all leaves the flow
   * exactly as it was.
   * @param workspaceId - the project the collection belongs to; omitted reads the deployment's own root.
   * @param item - the information item's name, as the standard gives it.
   * @param url - the URL to collect the document from.
   * @returns the refreshed item report.
   * @throws RemoteError when the domain service is not mounted, or it refused the collection.
   */
  @Remote
  async collect(workspaceId: string | undefined, item: string, url: string): Promise<YxspecItemView[]> {
    try {
      await (await this.services(workspaceId)).yxspec.collectAdoption(item, url)
    } catch (error) {
      throw new RemoteError('yxspec/record-refused', messageOf(error), {})
    }
    return await this.informationItems(workspaceId)
  }

  /**
   * What bringing one adopted document's metadata to the standard needs.
   *
   * The standard's answer for an adopted document that departs from it is to report and offer,
   * and this is the offer's first half: the fields the information item determines, which the
   * host will write, and the fields only the project can state, which the form asks for.
   * @param workspaceId - the project the item belongs to; omitted reads the deployment's own root.
   * @param item - the information item whose document to bring to standard.
   * @returns the request the client renders as a form.
   * @throws RemoteError when the domain service is not mounted, or it refused the request.
   */
  @Remote
  async metadataRequest(workspaceId: string | undefined, item: string): Promise<YxspecMetadataRequestView> {
    try {
      return await (await this.services(workspaceId)).yxspec.metadataRequestOf(item)
    } catch (error) {
      throw new RemoteError('yxspec/record-refused', messageOf(error), {})
    }
  }

  /**
   * Write the metadata an adopted document needs to meet the standard.
   *
   * A migration that would leave the document short of the standard is refused with the fields
   * still missing, so a half-conforming sidecar is never written; the refused answer carries the
   * domain service's own words for the form to show.
   * @param workspaceId - the project the document belongs to; omitted reads the deployment's own root.
   * @param item - the information item whose document to migrate.
   * @param values - what the operator stated for the fields the request named.
   * @returns the refreshed item report.
   * @throws RemoteError when the domain service is not mounted, or it refused the migration.
   */
  @Remote
  async conformMetadata(workspaceId: string | undefined, item: string, values: Record<string, string>): Promise<YxspecItemView[]> {
    try {
      await (await this.services(workspaceId)).yxspec.migrateMetadata(item, values)
    } catch (error) {
      throw new RemoteError('yxspec/record-refused', messageOf(error), {})
    }
    return await this.informationItems(workspaceId)
  }

  /**
   * Withdraw the adoption recorded for one item.
   *
   * Only what the host recorded is withdrawn. A declaration in the project's own file stays:
   * that statement belongs to the project, and the operator who wants it gone edits the file.
   * @param workspaceId - the project the withdrawal belongs to; omitted reads the deployment's own root.
   * @param item - the information item's name.
   * @returns the refreshed item report.
   * @throws RemoteError when the domain service is not mounted, or it refused the withdrawal.
   */
  @Remote
  async unadopt(workspaceId: string | undefined, item: string): Promise<YxspecItemView[]> {
    try {
      await (await this.services(workspaceId)).yxspec.forgetAdoption(item)
    } catch (error) {
      throw new RemoteError('yxspec/record-refused', messageOf(error), {})
    }
    return await this.informationItems(workspaceId)
  }

  /**
   * What one document's metadata departs from the standard on.
   * @param path - the document's workspace-relative path.
   * @returns the findings; empty when the document conforms or carries no sidecar.
   */
  private async findingsFor(path: string): Promise<YxspecFindingView[]> {
    const sidecar = conformanceSidecarPath(path)
    if (sidecar === undefined) return []
    let text: string
    try {
      text = await readFile(resolve(this.domain().root, sidecar), 'utf8')
    } catch {
      // A document the flow has written no sidecar for is not a finding; the report says
      // what it can read, and a client tells "conforms" from "not checked" by `landed`.
      return []
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return [{ rule: 'metadata', detail: '侧车文件不是合法 JSON。' }]
    }
    return checkDocumentMetadata(parsed).map(finding => ({ rule: finding.rule, detail: finding.detail }))
  }

  /** Resolve the ledger one project's services carry, or fail with an actionable diagnostic. */
  private requireLedger(services: { artifacts: YxspecArtifactLedger | undefined }) {
    if (services.artifacts === undefined) throw new RemoteError('yxspec/ledger-unavailable', 'ctx.yxspecArtifacts is not mounted', {})
    return services.artifacts
  }
}

/** An error's message, for a value that may be anything. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export default YxspecController
