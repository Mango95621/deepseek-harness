/**
 * Slot-owner contract for the YXSpec process section, the project-settings sections
 * (repositories and build servers), and the onboarding wizard frame.
 *
 * The environment section reuses the section pages' `conversation.environment.section` slot,
 * and the project configuration sections reuse the dialog's `conversation.config.section`
 * slot, whose owner names the project being edited; this module only names the sections'
 * own registration values. The wizard layer rides
 * `conversation.hero.frame`, whose owner share is the conversation package's — nothing is
 * added to it, because the wizard resolves its own project from the standard `useSessions`
 * kit rather than from a prop the owner would have to thread through.
 * @module @deepseek-ai/dsh-client-ui-yxspec/slots
 */

import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/types'
import type {
  YxspecItemView,
  YxspecMetadataRequestView,
  YxspecRemoteProbe,
  YxspecAddInputRequest,
  YxspecDocumentListing,
  YxspecInputView,
  YxspecRemoveInputRequest,
  YxspecSetOwnInputRequest,
  YxspecRemoteServerDraft,
  YxspecRemoteServerView,
  YxspecStatusValue,
} from '@deepseek-ai/dsh-yxspec-api/types'
import type { NS } from './locales.ts'
import type { BrowseServer } from './ServerForm.tsx'

/** The values the section's registration injects. */
export interface YxspecSectionInjected {
  /**
   * Read the current process state. Resolves to `undefined` when the host's `yxspec`
   * namespace is not mounted, which the section renders as an unavailable-service notice
   * rather than an error.
   * @param workspaceId - the project to read; omitted asks the deployment for its own root.
   * @param landedStages - stage ids to compute landing status for; omitted means all.
   * @returns the projected state, or `undefined` when the service is absent or refused.
   */
  readonly load: (workspaceId: string | undefined, landedStages?: string[]) => Promise<YxspecStatusValue | undefined>
  /**
   * Read the document behind every information item the model places.
   *
   * A separate call from {@link load} because the two answer different questions: the stage list
   * says how far the flow has run, and this says which documents satisfy the standard's items and
   * which are still unbound. The refusal half of the standard lives here — a document the project
   * adopted is reported rather than blocked.
   * @param workspaceId - the project to read; omitted asks the deployment for its own root.
   * @returns one entry per placed item; empty when the namespace or its ledger is absent.
   */
  readonly loadItems: (workspaceId: string | undefined) => Promise<YxspecItemView[]>
  /**
   * Open the Session one input's process is worked in.
   *
   * An instance is a project of its own, so this is the surface's own "show me this project's
   * work" action — resolved through the project the input's tree is registered as, and created
   * on the spot when the page has not registered it yet.
   * @param input - the input whose process is to be worked.
   * @returns when the Session has been selected.
   */
  readonly startInstanceSession: (input: YxspecInputView) => Promise<void>
  /**
   * Read the input documents this project performs its process against.
   *
   * The Environment page's roster: one row per input, each opening the process of the tree that
   * document runs in.
   * @param workspaceId - the project whose roster to read.
   * @returns one entry per declared or recorded input; empty when the project declared none.
   */
  readonly loadInputs: (workspaceId: string) => Promise<readonly YxspecInputView[]>
  /**
   * Read the specification candidates the host enumerates for one project.
   *
   * The documents a local adoption is chosen from: the host's own enumeration is where a document
   * the project already holds is found, so an operator binds one by recognising it among the
   * project's own rather than by typing a path from memory.
   * @param workspaceId - the project whose candidates to list.
   * @returns the candidates, or undefined when the host refused.
   */
  readonly loadDocuments: (workspaceId: string) => Promise<YxspecDocumentListing | undefined>
  /**
   * Read one input's own process state, in the shape the panel renders.
   *
   * The panel is handed this instead of {@link load} when it opens inside a row's dialog, so the
   * stage detail belongs to that input's tree rather than to the project's own root.
   * @param workspaceId - the project the input belongs to.
   * @param id - the input's identity within that project.
   * @param landedStages - stage ids to compute landing for; omitted means every stage.
   * @returns the projected state, or `undefined` when the service is absent or refused.
   */
  readonly loadInputStatus: (
    workspaceId: string | undefined,
    id: string,
    landedStages?: string[],
  ) => Promise<YxspecStatusValue | undefined>
  /**
   * Bind one information item to a document the workspace already holds.
   *
   * A refused binding throws: the form has to tell the operator what the host rejected — an item
   * the standard does not define, a path outside the workspace, one that names no file — and an
   * empty answer would be indistinguishable from a write that never happened.
   * @param workspaceId - the project the adoption belongs to.
   * @param item - the information item's name.
   * @param path - the document's workspace-relative path.
   * @returns the refreshed item report, which is what the section renders next.
   */
  readonly adoptItem: (workspaceId: string | undefined, item: string, path: string) => Promise<YxspecItemView[]>
  /** Collect an item's document from a URL, with {@link adoptItem}'s refusal contract. */
  readonly collectItem: (workspaceId: string | undefined, item: string, url: string) => Promise<YxspecItemView[]>
  /**
   * Withdraw the adoption recorded through the host for one item.
   *
   * A declaration in the project's own file is not affected: that statement belongs to the
   * project, which is why the section offers this control only for a recorded adoption.
   * @param item - the information item's name.
   * @returns the refreshed item report.
   */
  readonly unadoptItem: (workspaceId: string | undefined, item: string) => Promise<YxspecItemView[]>
  /**
   * Ask what an adopted document's metadata needs to meet the standard.
   *
   * The offer the standard makes for a document a project already held: it is reported rather
   * than blocked, and this is what a report becomes when the operator takes it up.
   * @param item - the information item whose document to bring to standard.
   * @returns the derived fields and the ones the operator has to state.
   */
  readonly loadMetadataRequest: (workspaceId: string | undefined, item: string) => Promise<YxspecMetadataRequestView>
  /**
   * Write the metadata the operator answered for one adopted document.
   *
   * A migration that would leave the document short of the standard throws with the domain
   * service's own words — which name the fields still missing — so the form reports it in place
   * and the document keeps the metadata it had.
   * @param item - the information item whose document to migrate.
   * @param values - what the operator stated, keyed by the standard's field names.
   * @returns the refreshed item report.
   */
  readonly conformMetadata: (workspaceId: string | undefined, item: string, values: Record<string, string>) => Promise<YxspecItemView[]>
  /**
   * Write one request into the Session's composer without sending it.
   *
   * The artifact a stage owes is produced by the Session's own agent, so the
   * section hands the request to the composer rather than to a model call of
   * its own; the operator reads it, edits it if the words are wrong, and sends.
   * @param prompt - the request text, sent verbatim once the operator sends it.
   * @returns whether the composer accepted it; false when the Session is not
   * retained, has a pending submission, or the Client holds no such Session.
   */
  readonly proposeStep: (prompt: string) => boolean
}

/** The values the build-server section's registration injects. */
export interface ServersSectionInjected {
  /**
   * Read the build servers the section's project declared, with whatever each one's last probe
   * concluded.
   *
   * A separate call from {@link YxspecSectionInjected.load}: the servers live in the
   * `yxspecRemote` namespace, which a deployment may not mount, and a section that lost its whole
   * server list to a missing build-server plugin would report a failure rather than the project's
   * own declarations.
   * @param workspaceId - the project whose declarations to read.
   * @returns the declarations; empty when the project declared none or the namespace is absent.
   */
  readonly loadServers: (workspaceId: string) => Promise<YxspecRemoteServerView[]>
  /**
   * Test one declared build server and report what the host answered.
   *
   * The outcome is stored on the declaration by the service, so the section re-reads its list
   * afterwards rather than keeping an answer of its own — the same reason the wizard does.
   * @param workspaceId - the project that declared the server.
   * @param serverId - the declaration to test.
   * @returns what the probe concluded; an unreachable host is reported, not thrown.
   */
  readonly probeServer: (workspaceId: string, serverId: string) => Promise<YxspecRemoteProbe>
  /**
   * Declare or replace one build server from the card that shows it.
   *
   * The same write the wizard and the `remote_server_declare` tool perform, so one declaration has
   * one path in and one set of rules: a re-declaration under an id replaces that record.
   * @param workspaceId - the project the declaration belongs to.
   * @param draft - the declaration the operator submitted.
   * @returns the stored declaration, as the card renders it.
   */
  readonly declareServer: (workspaceId: string, draft: YxspecRemoteServerDraft) => Promise<YxspecRemoteServerView>
  /**
   * Read one directory on a build server, which is what the declaration form browses with.
   * @param request - the destination to reach and the directory to list.
   * @returns the listing, with `error` set when it could not be produced.
   */
  readonly browseServer: BrowseServer
}

/** The values the repositories section's registration injects. */
export interface RepositoriesSectionInjected {
  /**
   * Append one directory to a project's repositories.
   *
   * A refused write throws with the host's own words, which the section reports in place: a
   * directory the operator cannot add has to be answered where they asked for it, and an
   * empty answer would be indistinguishable from a write that never happened.
   * @param workspaceId - the project the directory is added to.
   * @param path - the absolute directory to append.
   * @returns when the project holds the new root.
   */
  readonly addRepository: (workspaceId: WorkspaceId, path: string) => Promise<void>
  /**
   * Drop one directory from a project's repositories.
   *
   * Removing the first root moves the session working directory to the next one, because the
   * first root is that directory; the section does not hide that from the operator, and the
   * project's own rows show where the work now runs.
   * @param workspaceId - the project the directory is dropped from.
   * @param path - the absolute directory to drop.
   * @returns when the project no longer holds that root.
   */
  readonly removeRepository: (workspaceId: WorkspaceId, path: string) => Promise<void>
  /**
   * Ask the operator for a directory, through the picker this deployment mounts.
   * @returns the chosen absolute directory, or undefined when the operator cancelled.
   */
  readonly pickDirectory: () => Promise<string | undefined>
}

/** Full props of the repositories section. */
export type RepositoriesSectionProps =
  PropsRuntime<'conversation.config.section'>
  & PropsLocale<typeof NS>
  & InjectFace<RepositoriesSectionInjected>

/** Full props of the build-server section. */
export type ServersSectionProps =
  PropsRuntime<'conversation.config.section'>
  & PropsLocale<typeof NS>
  & Pick<ServersSectionInjected, 'loadServers' | 'probeServer' | 'declareServer' | 'browseServer'>

/** The values the inputs section's registration injects. */
export interface InputsSectionInjected {
  /**
   * Read the input documents this project runs its process for, with each one's progress.
   * @param workspaceId - the project whose roster to read.
   * @returns one entry per declared or recorded input; empty when the project declared none.
   */
  readonly loadInputs: (workspaceId: string) => Promise<readonly YxspecInputView[]>
  /**
   * Read the specification candidates the host enumerates for one project.
   *
   * The operator chooses from what the host found rather than typing a path from memory, and the
   * search report travels with the candidates so an empty listing says why it is empty.
   * @param workspaceId - the project whose candidates to list.
   * @param extraDirectories - absolute directories the operator attached; omitted means the
   *   project's own layout decides the search.
   * @returns the candidates and the directories searched, or `undefined` when the host refused.
   */
  readonly loadDocuments: (
    workspaceId: string,
    extraDirectories?: readonly string[],
  ) => Promise<YxspecDocumentListing | undefined>
  /**
   * Create one input's tree, record it, and return the refreshed roster.
   *
   * A refused addition throws: the operator has to read which document was missing or which id
   * was unusable, and an empty answer would be indistinguishable from a write that never happened.
   * @param request - the project, and the input's identity and document.
   * @returns the project's inputs, including the new one.
   */
  readonly addInput: (request: YxspecAddInputRequest) => Promise<readonly YxspecInputView[]>
  /**
   * Drop one input's statement, leaving its tree and every product in it where they are.
   * @param request - the project and the input's identity.
   * @returns the project's remaining inputs.
   */
  readonly removeInput: (request: YxspecRemoveInputRequest) => Promise<readonly YxspecInputView[]>
  /**
   * Name the project's own flow, and the document it runs against when one is named.
   *
   * A flow is recognised by the name its operator gave it: deriving one from a file name is a
   * guess the operator would have to correct, so the name is typed once and remembered.
   * @param request - the project, the typed name, and the document it runs against.
   * @returns the project's inputs, with the own entry carrying the name.
   */
  readonly setOwnInput: (request: YxspecSetOwnInputRequest) => Promise<readonly YxspecInputView[]>
  /**
   * Read the specification candidates the host enumerates for one project.
  /**
   * Make a created instance a project of its own, so a Session can be opened in it.
   *
   * The registration is the client's step because creating a project is: the onboarding wizard
   * registers the project it creates the same way, and the instance's tree is the root.
   * @param title - the display name the project is grouped under.
   * @param tree - absolute path of the instance tree.
   * @returns when the host has recorded the project.
   */
  readonly registerInstance: (title: string, tree: string) => Promise<void>
}

/** Full props of the inputs section. */
export type InputsSectionProps =
  PropsRuntime<'conversation.config.section'>
  & PropsLocale<typeof NS>
  & InjectFace<InputsSectionInjected>

/** Full props of the Environment page's inputs roster, whose rows open the process panel. */
export type ProcessListProps =
  YxspecSectionProps
  & Pick<YxspecSectionInjected, 'loadInputs' | 'loadInputStatus' | 'startInstanceSession'>

/** Full props of the YXSpec process section. */
export type YxspecSectionProps =
  PropsRuntime<'conversation.environment.section'>
  & PropsLocale<typeof NS>
  & Pick<
    YxspecSectionInjected,
    | 'load'
    | 'loadItems'
    | 'loadDocuments'
    | 'adoptItem'
    | 'collectItem'
    | 'unadoptItem'
    | 'loadMetadataRequest'
    | 'conformMetadata'
    | 'proposeStep'
  >
