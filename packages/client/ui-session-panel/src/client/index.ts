/**
 * Environment View plugin, browser half: the Conversation View that draws the
 * sections other plugins register. It lays out the rows they mark, offers the
 * fold control their lists end with and the details their rows show on hover,
 * and ships the Environment section with the working folder row.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { RemoteHostFacts } from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-connection/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { EnvironmentSection } from './EnvironmentSection.tsx'
import { EnvironmentView } from './EnvironmentView.tsx'
import { PanelDetails } from './PanelDetails.tsx'
import { PanelFold } from './PanelFold.tsx'
import { ProjectRow } from './ProjectRow.tsx'
import { sectionSource } from './sections.ts'
import type { EnvironmentViewInjected, ProjectRowInjected } from './slots.ts'
import { de, en, es, fr, ja, NS, pt, ru, zh, type SessionPanelKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Environment View copy. */
    sessionPanel: SessionPanelKey
  }
}

export type {
  EnvironmentSectionProps, EnvironmentViewInjected, EnvironmentViewProps, PanelDetailsFact, PanelDetailsProps,
  PanelFoldProps, ProjectRowInjected, ProjectRowProps, SessionPanelSectionEntry,
} from './slots.ts'

/** Required services: the slot registry, dictionaries, and the Host facts of the Remote carrier. */
export const inject = ['slots', 'locale', 'remote']

/**
 * Client plugin body: register the dictionaries, the fold control and row
 * details Factories, the Environment View, and the Environment section with
 * its project row.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-session-panel: dictionaries')
  const t = ctx.locale.bind(NS)
  const sections = sectionSource(ctx)
  const host: ObservableSnapshot<RemoteHostFacts> = {
    getSnapshot: () => ctx.remote.$host,
    subscribe: listener => ctx.on('connection/reset', listener),
  }

  ctx.slots.registerFactory({ name: 'conversation.session.panel.fold', scope: 'root' }, PanelFold)
  ctx.slots.registerFactory({ name: 'conversation.session.panel.details', scope: 'root' }, PanelDetails)

  ctx.slots.inject('conversation.view', () => ctx.slots.register({
    name: 'conversation.view',
    id: 'environment',
    // After the transcript's own Views: the Environment View is where the
    // process and host facts beside the work live, not the work itself.
    order: 20,
    locale: NS,
    label: () => t('view.environment'),
    children: {
      'conversation.session.panel.section': { kind: 'list', scope: 'session' },
      'conversation.session.panel.section.actions': { kind: 'keyed', scope: 'session' },
    },
    inject: (): EnvironmentViewInjected => ({ hooks: { sections } }),
  }, EnvironmentView))

  ctx.slots.inject('conversation.session.panel.section', () => ctx.slots.register({
    name: 'conversation.session.panel.section',
    id: 'environment',
    order: 0,
    label: () => t('section.environment'),
    children: {
      'conversation.session.panel.environment.row': { kind: 'list', scope: 'session' },
    },
  }, EnvironmentSection))

  ctx.slots.inject('conversation.session.panel.environment.row', () => ctx.slots.register({
    name: 'conversation.session.panel.environment.row',
    id: 'project',
    order: 0,
    locale: NS,
    inject: (): ProjectRowInjected => ({ hooks: { host } }),
  }, ProjectRow))
}
