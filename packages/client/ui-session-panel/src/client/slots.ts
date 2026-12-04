/** Environment View slot declarations and composed component props. */
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type {
  InjectFace, PropsLocale, PropsRenderFactories, PropsRenderSlots, PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots'
import type { RemoteHostFacts } from '@deepseek-ai/dsh-api-remotes/client'
import type { StateDotState } from '@deepseek-ai/dsh-client-ui-primitives'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { NS } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /**
     * Sections of the Environment View. `id` addresses the section, `order`
     * sorts the sections ascending, and the required `label` is the section
     * title, which the view draws on the section's card. A section with
     * nothing to show renders nothing, and the view hides its card with it.
     */
    'conversation.environment.section': {
      kind: 'list'
      scope: 'session'
      owner: EnvironmentSectionOwnerProps
    }
    /** Trailing controls of one section title, keyed by the section's `id`. */
    'conversation.environment.section.actions': { kind: 'keyed'; scope: 'session' }
    /** Rows of the built-in Environment section in ascending `order`. */
    'conversation.environment.row': { kind: 'list'; scope: 'session' }
  }
  interface SlotFactoryMap {
    /**
     * The fold control of a panel list. A list shows at most five rows of a
     * group and then this control as its last row, which shows the rest or
     * folds them again; a list folds only when that hides two rows or more,
     * since the control takes a row itself. The list keeps the fold state and
     * decides which rows show.
     */
    'conversation.environment.fold': { scope: 'root'; props: PanelFoldProps }
    /**
     * The details of one panel row, for the content of the row's HoverCard: the
     * row's full name, secondary lines such as its owner, its state, and its
     * measures. A row whose single line clips or leaves these out shows them
     * here.
     */
    'conversation.environment.details': { scope: 'root'; props: PanelDetailsProps }
  }
}

/** What a panel row's hover card says about the row. */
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

/** One measure in a panel row's hover card. */
export interface PanelDetailsFact {
  /** What the measure counts, which selects its icon: a database for `tokens`, a clock for `duration`. */
  readonly kind: 'tokens' | 'duration'
  /** The measure as the card shows it, such as "3.3M tok" or "6m 56s". */
  readonly label: string
}

/** Props of the fold control that ends a folded panel list. */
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

/** One section the Environment View draws, projected from the section list's registrations. */
export interface SessionPanelSectionEntry {
  /** Registration id. */
  readonly id: string
  /** Localized title. */
  readonly label: string
}

/** Business face of the Environment View. */
export interface EnvironmentViewInjected {
  /** The projected section roster; the renderer binds it as `useSections`. */
  readonly hooks: {
    readonly sections: ObservableSnapshot<readonly SessionPanelSectionEntry[]>
  }
}

/** Business face of the project row. */
export interface ProjectRowInjected {
  /** Host facts from the connection's ready frame; the renderer binds them as `useHost`. */
  readonly hooks: { readonly host: ObservableSnapshot<RemoteHostFacts> }
}

/** Values every section receives from the Environment View. */
export interface EnvironmentSectionOwnerProps {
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

/** Full props of the Environment View. */
export type EnvironmentViewProps =
  PropsRuntime<'conversation.view'>
  & PropsRenderSlots<'conversation.environment.section' | 'conversation.environment.section.actions'>
  & InjectFace<EnvironmentViewInjected>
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
