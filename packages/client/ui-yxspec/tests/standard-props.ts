/**
 * The framework seats a section fixture in this package does not consume.
 *
 * A section reads the Session, workspace, and projection hooks it needs and nothing else, while the
 * conversation scope hands it the whole standard kit. Composing the rest here is what lets a spec
 * build the real props type instead of asserting one into existence, and it keeps the fixture in
 * step with the merged interface: a hook another package adds to the scope stops this object from
 * compiling until it is listed.
 */
import type { GlobalStandardProps, SessionStandardProps } from '@deepseek-ai/dsh-client-ui-slots'

/**
 * A seat this fixture does not supply. A spec that reaches one has found a dependency its section
 * does not declare, which is a real composition's business rather than this fixture's.
 * @returns nothing; the call throws.
 */
const unused = (): never => { throw new Error('this section fixture does not consume that framework seat') }

/** The standard props of a conversation-scoped section, minus the session the spec names. */
export const standardProps: GlobalStandardProps & Omit<SessionStandardProps, 'sessionId'> = {
  useSession: unused,
  useProjection: unused,
  useAccess: unused,
  useRemoteAccess: unused,
  useSessionAccess: unused,
  useWorkspaceAccess: unused,
  useConversation: unused,
  useInput: unused,
  useChat: unused,
  useTrajectory: unused,
  usePanelInfo: unused,
  useSessions: unused,
  useSessionStatus: unused,
  useSessionRetainInfo: unused,
  useResource: unused,
  useWorkspaces: unused,
  useContextMenu: unused,
  inputActions: {
    insertQuote: () => false,
    captureInsertion: unused,
    insertText: unused,
    setDraft: unused,
    persistDraft: unused,
    addAttachments: unused,
    removeAttachment: unused,
    pruneAttachments: unused,
    submit: unused,
  },
}
