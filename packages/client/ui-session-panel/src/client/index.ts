/**
 * Section pages plugin, browser half: the Conversation Views that draw the
 * sections other plugins register, and the project configuration dialog the
 * project row's menu opens. It lays out the rows they mark, offers the fold
 * control their lists end with and the details their rows show on hover,
 * ships the Environment section with the working folder row, and contributes
 * the Edit project command that opens the configuration dialog.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import { IconSlidersTwoOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { RemoteHostFacts } from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-connection/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { EnvironmentSection } from './EnvironmentSection.tsx'
import { PanelDetails } from './PanelDetails.tsx'
import { PanelFold } from './PanelFold.tsx'
import { ProjectRow } from './ProjectRow.tsx'
import { EnvironmentView, ProjectConfigDialog, SubagentsView } from './SectionPages.tsx'
import { sectionSource } from './sections.ts'
import type {
  ProjectConfigDialogInjected, ProjectConfigRequest, ProjectRowInjected, SectionPageInjected,
} from './slots.ts'
import { de, en, es, fr, ja, NS, pt, ru, zh, type SessionPanelKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Section page copy. */
    sessionPanel: SessionPanelKey
  }
}

export type {
  ConfigSectionOwnerProps, EnvironmentSectionProps, EnvironmentViewProps, PanelDetailsFact, PanelDetailsProps,
  PanelFoldProps, ProjectConfigDialogInjected, ProjectConfigDialogProps, ProjectConfigRequest,
  ProjectRowInjected, ProjectRowProps, SectionPageEntry, SectionPageInjected, SectionSlotKey, SubagentsViewProps,
} from './slots.ts'

/** Required services: the slot registry, dictionaries, context menus, and the Host facts of the Remote carrier. */
export const inject = ['contextMenus', 'slots', 'locale', 'remote']

/**
 * Client plugin body: register the dictionaries, the fold control and row
 * details Factories, the Environment and Subagents Views, the project
 * configuration dialog with its Edit project command, and the Environment
 * section with its project row.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-session-panel: dictionaries')
  const t = ctx.locale.bind(NS)
  const host: ObservableSnapshot<RemoteHostFacts> = {
    getSnapshot: () => ctx.remote.$host,
    subscribe: listener => ctx.on('connection/reset', listener),
  }

  ctx.slots.registerFactory({ name: 'conversation.section.fold', scope: 'root' }, PanelFold)
  ctx.slots.registerFactory({ name: 'conversation.section.details', scope: 'root' }, PanelDetails)

  // The project configuration dialog and the menu command that opens it. The request
  // carries the project the operator chose, so sections read exactly that project rather
  // than resolving one from the Session behind the conversation.
  const projectConfigRequest = createSnapshotStore<ProjectConfigRequest | null>(null)
  const projectConfigSections = sectionSource(ctx, 'conversation.config.section')
  ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({
    name: 'contextMenu.icon',
    key: 'session-panel.project-config',
  }, IconSlidersTwoOutlineRegular))
  ctx.effect(() => ctx.contextMenus.register({
    id: 'session-panel.edit-project',
    target: 'workspace',
    // After Show in folder and before the destructive delete entry.
    order: 250,
    resolve: ({ workspaceId }) => [{
      id: 'edit',
      label: t('project.edit'),
      icon: { key: 'session-panel.project-config' },
      run: () => { projectConfigRequest.set({ workspaceId }) },
    }],
  }), 'ui-session-panel: edit project action')

  // One page per section list: every page draws the same cards, and what
  // separates them is which sections register into which list.
  ctx.slots.inject('conversation.view', () => ctx.slots.register({
    name: 'conversation.view',
    id: 'environment',
    // After the transcript's own Views: the Environment page is where the
    // process and host facts beside the work live, not the work itself.
    order: 20,
    locale: NS,
    label: () => t('view.environment'),
    children: {
      'conversation.environment.section': { kind: 'list', scope: 'session' },
      'conversation.environment.section.actions': { kind: 'keyed', scope: 'session' },
    },
    inject: (): SectionPageInjected => ({ hooks: { sections: sectionSource(ctx, 'conversation.environment.section') } }),
  }, EnvironmentView))

  ctx.slots.inject('conversation.view', () => ctx.slots.register({
    name: 'conversation.view',
    // After the Environment page: the page holds one Session's delegation, and
    // the Environment page is what the operator reads first.
    id: 'subagents',
    order: 30,
    locale: NS,
    label: () => t('view.subagents'),
    children: {
      'conversation.subagents.section': { kind: 'list', scope: 'session' },
      'conversation.subagents.section.actions': { kind: 'keyed', scope: 'session' },
    },
    inject: (): SectionPageInjected => ({ hooks: { sections: sectionSource(ctx, 'conversation.subagents.section') } }),
  }, SubagentsView))

  ctx.slots.inject('conversation.environment.section', () => ctx.slots.register({
    name: 'conversation.environment.section',
    id: 'environment',
    order: 0,
    label: () => t('section.environment'),
    children: {
      'conversation.environment.row': { kind: 'list', scope: 'session' },
    },
  }, EnvironmentSection))

  ctx.slots.inject('conversation.environment.row', () => ctx.slots.register({
    name: 'conversation.environment.row',
    id: 'project',
    order: 0,
    locale: NS,
    inject: (): ProjectRowInjected => ({ hooks: { host } }),
  }, ProjectRow))

  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'session-panel.project-config',
    locale: NS,
    children: {
      'conversation.config.section': { kind: 'list', scope: 'root' },
    },
    inject: (): ProjectConfigDialogInjected => ({
      hooks: { request: projectConfigRequest, sections: projectConfigSections },
      close: () => { projectConfigRequest.set(null) },
    }),
  }, ProjectConfigDialog))
}
