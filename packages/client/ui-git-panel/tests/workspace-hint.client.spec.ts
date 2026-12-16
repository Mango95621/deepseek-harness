/**
 * The workspace-file hint's wording.
 *
 * `repo-list` reports *which* check refused an unusable workspace file; the two
 * places that render it (the switcher's hint row and the browser's notice bar)
 * go through this one mapping, so they cannot drift apart. The load-bearing
 * properties: every reason maps to its own message — one sentence for all six
 * would only say that something is wrong — an older host that sends no reason
 * keeps the generic text instead of guessing, and every key the mapping can
 * return exists in the dictionary.
 */
import { expect, it } from 'vitest'

import { DICTIONARIES, workspaceHintMessage, workspaceInvalidKey } from '../src/client/testkit.ts'
import type { GitKey } from '../src/client/locales.ts'
import type { GitRepoList, WorkspaceInvalidReason } from '../src/types.ts'

/** One recognition state of the workspace file, as `repo-list` reports it. */
type WorkspaceHint = NonNullable<GitRepoList['codeWorkspace']>

/** A reason a newer host may send that this build does not know; the mapping
 * must fall back to the generic message rather than invent text. */
const FUTURE_REASON = 'encoding' as WorkspaceInvalidReason

const REASONS: readonly WorkspaceInvalidReason[] = ['name', 'link', 'not-file', 'size', 'read', 'parse']

/** The plugin's own dictionary: the wording assertions read the source language. */
const ZH: Record<GitKey, string> = DICTIONARIES.zh!

it('every reason has its own message', () => {
  const keys = REASONS.map(reason => workspaceInvalidKey(reason))
  expect(keys).toEqual([
    'repos.workspaceInvalidName',
    'repos.workspaceInvalidLink',
    'repos.workspaceInvalidNotFile',
    'repos.workspaceInvalidSize',
    'repos.workspaceInvalidRead',
    'repos.workspaceInvalidParse',
  ])
  expect(new Set(keys).size, 'no two reasons share a message').toBe(REASONS.length)
})

it('an older host without a reason keeps the generic message', () => {
  // `invalid` alone does not say whether the setting or the file is at fault,
  // so naming one of them would be a guess the host never made.
  expect(workspaceInvalidKey(undefined)).toBe('repos.workspaceInvalid')
})

it('a reason this build does not know falls back instead of inventing text', () => {
  // A newer host may add a check; the panel then says the honest generic thing.
  expect(workspaceInvalidKey(FUTURE_REASON)).toBe('repos.workspaceInvalid')
})

it('every message the mapping returns is in the dictionary', () => {
  for (const reason of [...REASONS, undefined, FUTURE_REASON]) {
    const key = workspaceInvalidKey(reason)
    expect(key in ZH, `${String(reason)}: ${key} must exist`).toBeTruthy()
  }
})

it('the file-naming messages take a {file} placeholder, the setting one does not', () => {
  // The setting value is not a path this build can name: there is no file to
  // substitute, so that message must not promise one.
  expect(ZH['repos.workspaceInvalidName'].includes('{file}')).toBe(false)
  const fileKeys: readonly GitKey[] = [
    'repos.workspaceInvalidLink',
    'repos.workspaceInvalidNotFile',
    'repos.workspaceInvalidSize',
    'repos.workspaceInvalidRead',
    'repos.workspaceInvalidParse',
  ]
  for (const key of fileKeys) {
    expect(ZH[key].includes('{file}'), `${key} names the file`).toBeTruthy()
  }
})

it('partial takes priority over the empty root count and offers read-only retry', () => {
  for (const roots of [0, 1, undefined]) {
    // An absent count and a zero one read the same to a partial hint.
    const hint: WorkspaceHint = { state: 'applied', partial: true, ...(roots === undefined ? {} : { roots }) }
    expect(workspaceHintMessage(hint)).toEqual({
      key: 'repos.workspacePartial', warn: true, action: 'retry',
    })
  }
  expect(workspaceHintMessage({ state: 'applied', roots: 0 })).toEqual({
    key: 'repos.workspaceEmpty', warn: true, action: null,
  })
  expect(workspaceHintMessage({ state: 'applied', roots: 1 })).toBe(null)
  expect(workspaceHintMessage({ state: 'applied' }), 'an old host without a count makes no empty claim').toBe(null)
  expect(workspaceHintMessage(undefined)).toBe(null)
  // The state arrives as wire text, so a newer host's unknown one is a string here.
  const futureState: string = 'future'
  expect(workspaceHintMessage({ state: futureState } as WorkspaceHint), 'unknown states make no claim').toBe(null)
})

it('the shared message retains known invalid and enable states', () => {
  expect(workspaceHintMessage({ state: 'invalid', reason: 'parse', file: '/w/lab.code-workspace' })).toEqual({
    key: 'repos.workspaceInvalidParse', params: { file: 'lab.code-workspace' }, warn: true, action: null,
  })
  expect(workspaceHintMessage({ state: 'available', file: '/w/lab.code-workspace' })!.action).toBe('enable')
  expect(workspaceHintMessage({ state: 'available', count: 2 })!.action).toBe(null)
  expect(workspaceHintMessage({ state: 'applied', partial: true }, true)!.key).toBe('repos.workspaceEnableFailed')
  for (const dictionary of Object.values(DICTIONARIES)) {
    expect(dictionary['repos.workspacePartial']).toBeTruthy()
    expect(dictionary['repos.workspaceRetry']).toBeTruthy()
  }
})

it('an unanswered worktree family offers retry without a workspace file', () => {
  const hints: readonly (WorkspaceHint | undefined)[] = [undefined, { state: 'applied', roots: 0 }, { state: 'applied', roots: 1 }, { state: 'applied', roots: 0, partial: true }]
  for (const hint of hints) {
    expect(workspaceHintMessage(hint, false, true)).toEqual({
      key: 'repos.worktreesFailed', warn: true, action: 'retry',
    })
  }
  expect(workspaceHintMessage(undefined, false, false), 'a healthy or older host makes no failure claim').toBe(null)
  for (const dictionary of Object.values(DICTIONARIES)) expect(dictionary['repos.worktreesFailed']).toBeTruthy()
})

it('worktree recovery restores the workspace-specific message, including a refused enable', () => {
  const hints: readonly WorkspaceHint[] = [
    { state: 'available', file: '/w/lab.code-workspace' },
    { state: 'missing', file: '/w/lab.code-workspace' },
    { state: 'invalid', reason: 'parse', file: '/w/lab.code-workspace' },
    { state: 'applied', roots: 0, partial: true },
  ]
  for (const hint of hints) {
    for (const enableFailed of [false, true]) {
      expect(workspaceHintMessage(hint, enableFailed, true)).toEqual({
        key: 'repos.worktreesFailed', warn: true, action: 'retry',
      })
      expect(workspaceHintMessage(hint, enableFailed, false)).toEqual(workspaceHintMessage(hint, enableFailed))
    }
  }
})
