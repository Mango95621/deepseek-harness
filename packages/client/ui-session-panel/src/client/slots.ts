/** Section page slot declarations and composed component props. */
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type {
  InjectFace, PropsLocale, PropsRenderFactories, PropsRenderSlots, PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots'
import type { RemoteHostFacts } from '@deepseek-ai/dsh-api-remotes/client'
import type { WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/types'
import type { StateDotState } from '@deepseek-ai/dsh-client-ui-primitives'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { NS } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /**
     * Sections of the Environment page. `id` addresses the section, `order`
     * sorts the sections ascending, and the required `label` is the section
     * title, which the page draws on the section's card. A section with
     * nothing to show renders nothing, and the page hides its card with it.
     */
    'conversation.environment.section': {
      kind: 'list'
      scope: 'session'
      owner: SectionOwnerProps
    }
    /** Trailing controls of one Environment section title, keyed by the section's `id`. */
    'conversation.environment.section.actions': { kind: 'keyed'; scope: 'session' }
    /**
     * Sections of the Subagents page, with the Environment page's addressing
     * and card rules.
     */
    'conversation.subagents.section': {
      kind: 'list'
      scope: 'session'
      owner: SectionOwnerProps
    }
    /** Trailing controls of one Subagents section title, keyed by the section's `id`. */
    'conversation.subagents.section.actions': { kind: 'keyed'; scope: 'session' }
    /**
     * Sections of the project configuration dialog, addressed by the project
     * the dialog edits and drawn with the section pages' card rules.
     */
    'conversation.config.section': {
      kind: 'list'
      scope: 'root'
      owner: ConfigSectionOwnerProps
    }
    /** Rows of the built-in Environment section in ascending `order`. */
    'conversation.environment.row': { kind: 'list'; scope: 'session' }
  }
  interface SlotFactoryMap {
    /**
     * The fold control of a section list. A list shows at most five rows of a
     * group and then this control as its last row, which shows the rest or
     * folds them again; a list folds only when that hides two rows or more,
     * since the control takes a row itself. The list keeps the fold state and
     * decides which rows show.
     */
    'conversation.section.fold': { scope: 'root'; props: PanelFoldProps }
    /**
     * The details of one section row, for the content of the row's HoverCard:
     * the row's full name, secondary lines such as its owner, its state, and
     * its measures. A row whose single line clips or leaves these out shows
     * them here.
     */
    'conversation.section.details': { scope: 'root'; props: PanelDetailsProps }
  }
}

/** What a section row's hover card says about the row. */
export interface PanelDetailsProps {
  /**
   * The full name of what the row shows; it wraps instead of clipping. Omit it
   * when the name can run long, such as a command, and the row's own view
   * shows it in full.
   */
  readonly title?: string | undefined
  /** Lines in secondary type under the title, such as the owner; each stops after six lines. */
  readonly lines?: readonly string[] | undefined
  /** The state, after its dot. */
  readonly status?: { readonly state: StateDotState; readonly label: string } | undefined
  /** Measures on one line, at most one of each kind. */
  readonly facts?: readonly PanelDetailsFact[] | undefined
}

/** One measure in a section row's hover card. */
export interface PanelDetailsFact {
  /** What the measure counts, which selects its icon: a database for `tokens`, a clock for `duration`. */
  readonly kind: 'tokens' | 'duration'
  /** The measure as the card shows it, such as "3.3M tok" or "6m 56s". */
  readonly label: string
}

/** Props of the fold control that ends a folded section list. */
export interface PanelFoldProps {
  /** Whether the list shows every row; the control then folds it again. */
  readonly expanded: boolean
  /** Visible text for the current state, such as "Show 14 more" or "Show less". */
  readonly label: string
  /** Accessible name for the current state; it starts with `label` and names what the list holds. */
  readonly name: string
  /** Show every row, or fold the list again. */
  readonly onToggle: () => void
}

/** One section a section page draws, projected from the section list's registrations. */
export interface SectionPageEntry {
  /** Registration id. */
  readonly id: string
  /** Localized title. */
  readonly label: string
}

/** One section list a page draws: the slot key whose registrations are its sections. */
export type SectionSlotKey =
    | 'conversation.environment.section'
    | 'conversation.subagents.section'
    | 'conversation.config.section'

/** Business face of a section page. */
export interface SectionPageInjected {
  /** The projected section roster; the renderer binds it as `useSections`. */
  readonly hooks: {
    readonly sections: ObservableSnapshot<readonly SectionPageEntry[]>
  }
}

/** Business face of the project row. */
export interface ProjectRowInjected {
  /** Host facts from the connection's ready frame; the renderer binds them as `useHost`. */
  readonly hooks: { readonly host: ObservableSnapshot<RemoteHostFacts> }
}

/** Values every project configuration section receives from the dialog that draws it. */
export interface ConfigSectionOwnerProps {
  /** The project whose configuration the dialog edits. */
  readonly workspaceId: WorkspaceId
}

/** One request to open the project configuration dialog. */
export interface ProjectConfigRequest {
  /** The project the operator chose from its row's context menu. */
  readonly workspaceId: WorkspaceId
}

/** Business face of the project configuration dialog. */
export interface ProjectConfigDialogInjected {
  /** The dialog request and the project configuration section roster. */
  readonly hooks: {
    readonly request: ObservableSnapshot<ProjectConfigRequest | null>
    readonly sections: ObservableSnapshot<readonly SectionPageEntry[]>
  }
  /** Close the dialog and clear its request. */
  readonly close: () => void
}

/** Values every section receives from the page that draws it. */
export interface SectionOwnerProps {
  /**
   * Select the Chat View of this Session, where the composer lives.
   *
   * A section that hands work to the Session's agent writes into the composer
   * (there is one composer per Session, and it belongs to the Chat View), so it
   * needs the way back to it. No other View is named: the View a section wants
   * it shown in is the one every Session starts in.
   */
  readonly showChat: () => void
}

/** Full props of the Environment page. */
export type EnvironmentViewProps =
  PropsRuntime<'conversation.view'>
  & PropsRenderSlots<'conversation.environment.section' | 'conversation.environment.section.actions'>
  & InjectFace<SectionPageInjected>
  & PropsLocale<typeof NS>

/** Full props of the Subagents page. */
export type SubagentsViewProps =
  PropsRuntime<'conversation.view'>
  & PropsRenderSlots<'conversation.subagents.section' | 'conversation.subagents.section.actions'>
  & InjectFace<SectionPageInjected>
  & PropsLocale<typeof NS>

/** Full props of the project configuration dialog. */
export type ProjectConfigDialogProps =
  PropsRuntime<'shell.overlay'>
  & PropsRenderSlots<'conversation.config.section'>
  & InjectFace<ProjectConfigDialogInjected>
  & PropsLocale<typeof NS>

/** Full props of the built-in Environment section. */
export type EnvironmentSectionProps =
  PropsRuntime<'conversation.environment.section'>
  & PropsRenderSlots<'conversation.environment.row'>

/** Full props of the project row. */
export type ProjectRowProps =
  PropsRuntime<'conversation.environment.row'>
  & PropsRenderFactories
  & InjectFace<ProjectRowInjected>
  & PropsLocale<typeof NS>
