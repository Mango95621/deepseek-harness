/**
 * The browser's Git group and the shared clipboard report.
 *
 * The group is assembled from the capabilities the host declares, so an older
 * host gets no entry it cannot answer, and a directory row gets no revision
 * comparison — that pane renders one file's diff, and a directory answers with
 * a multi-file diff it cannot show.
 */
import { expect, it } from 'vitest'

import { copyText, directoryMenuActions, fileBorrowedActions, fileMenuActions } from '../src/client/testkit.ts'
import type { MenuEnv, MenuFacts } from '../src/client/menu-actions.ts'
import type { ContextMenusService } from '../src/client/menu-types.ts'
import type { TreeTargetValue } from '../src/client/menu-owners.ts'
import type { GitKey } from '../src/client/locales.ts'

const t = (key: GitKey): string => key

/** A clipboard supplier the panel supplies in the real wiring. */
function stubClipboard (result: boolean) {
  const writes: string[] = []
  return { writes, write: async (text: string): Promise<boolean> => { writes.push(text); return result } }
}

/** A `contextMenus` service that records the toasts it was asked to show. */
function noticeRecorder (): { notices: Array<{ text: string; success: boolean | undefined }>; service: ContextMenusService } {
  const notices: Array<{ text: string; success: boolean | undefined }> = []
  const service: ContextMenusService = {
    register: () => () => {},
    notify: (text, success) => { notices.push({ text, success }) },
    close: () => {},
    resolve: () => { throw new Error('the browser resolves no embedded occurrence') },
  }
  return { notices, service }
}

const FACTS = { isGit: true, revDiff: true, pathHistory: true }

/** One run a menu entry made, as these cases assert on it. */
interface Called {
  readonly id: string
  readonly path: string
}

/** One environment whose Git runs are recorded, so a click's effect is visible. */
function envWith (
  menus: ContextMenusService | undefined,
  facts: MenuFacts = FACTS,
  clipboard: ReturnType<typeof stubClipboard> = stubClipboard(true),
): { env: MenuEnv; called: Called[]; clipboard: ReturnType<typeof stubClipboard> } {
  const called: Called[] = []
  const env: MenuEnv = {
    t,
    menus,
    facts,
    writeClipboard: clipboard.write,
    callbacks: {
      compareRevision: value => called.push({ id: 'compare-revision', path: value.path }),
      compareRef: value => called.push({ id: 'compare-ref', path: value.path }),
      showHistory: value => called.push({ id: 'show-history', path: value.path }),
      quote: text => called.push({ id: 'quote-path', path: text }),
    },
  }
  return { env, called, clipboard }
}

function value (overrides: Partial<TreeTargetValue> = {}): TreeTargetValue {
  return { sessionId: 's', owner: 'o', repo: '', path: 'src/a.ts', root: '/work', ignored: false, ...overrides }
}

it('a capable checkout offers both revision comparisons before the history entry', () => {
  const { env, called } = envWith(undefined)
  const actions = fileMenuActions(value(), env, [])
  expect(actions.map(a => a.id)).toEqual(['compare-revision', 'compare-ref', 'show-history'])
  for (const action of actions) void action.run!()
  expect(called).toEqual([
    { id: 'compare-revision', path: 'src/a.ts' },
    { id: 'compare-ref', path: 'src/a.ts' },
    { id: 'show-history', path: 'src/a.ts' },
  ])
})

it('a directory row gets the history entry but no revision comparison', () => {
  const { env, called } = envWith(undefined)
  const actions = directoryMenuActions(value({ path: 'src/ui' }), env, [])
  expect(actions.map(a => a.id)).toEqual(['show-history'])
  void actions[0]!.run!()
  expect(called).toEqual([{ id: 'show-history', path: 'src/ui' }])
})

it('a host that declared only the path history offers nothing else', () => {
  const { env } = envWith(undefined, { isGit: true, revDiff: false, pathHistory: true })
  expect(fileMenuActions(value(), env, []).map(a => a.id)).toEqual(['show-history'])
})

it('a host that declared only the revision comparison offers nothing else', () => {
  const { env } = envWith(undefined, { isGit: true, revDiff: true, pathHistory: false })
  expect(fileMenuActions(value(), env, []).map(a => a.id)).toEqual(['compare-revision', 'compare-ref'])
})

it('a file row keeps the platform group first and the Git group after it', () => {
  // The two groups are separate contributions: the platform's entries arrive
  // through the borrowed (asynchronous) group, the Git entries from this panel's
  // own synchronous one, and the popup merges them in that order.
  const { env } = envWith(undefined)
  const platform = [{ id: 'open-in-app.file/float', label: 'Float' }]
  expect(fileBorrowedActions(value(), env, platform).map(a => a.id)).toEqual(['open-in-app.file/float'])
  expect(fileMenuActions(value(), env, platform).map(a => a.id)).toEqual([
    'open-in-app.file/float', 'compare-revision', 'compare-ref', 'show-history',
  ])
})

it('the clipboard write is reported through the platform toast, which outlives the popup', async () => {
  const ok = noticeRecorder()
  await copyText(envWith(ok.service).env, 'main')
  expect(ok.notices).toEqual([{ text: 'menu.copied', success: true }])

  const bad = noticeRecorder()
  const clipboard = stubClipboard(false)
  await copyText(envWith(bad.service, FACTS, clipboard).env, 'main')
  expect(clipboard.writes, 'the text is handed to the host helper either way').toEqual(['main'])
  expect(bad.notices).toEqual([{ text: 'menu.copyFailed', success: false }])
})

it('a copy with no menu service still writes and reports nothing', async () => {
  // The service can be withdrawn between registration and use; the write is what
  // the user asked for.
  const { env, clipboard } = envWith(undefined)
  await copyText(env, 'main')
  expect(clipboard.writes).toEqual(['main'])
})
