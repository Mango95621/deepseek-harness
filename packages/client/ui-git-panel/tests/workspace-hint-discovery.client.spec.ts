/**
 * The discovery answers that are not a plain file name: an `ambiguous` cwd
 * (more than one workspace file, so the host refused to guess one) and an
 * `available` hint whose count the host did not send. Both are reported for
 * what they are — the panel must not name a file it was not given, and must not
 * offer "enable" for a workspace file that does not exist.
 */
import { expect, it } from 'vitest'

import { workspaceHintMessage } from '../src/client/testkit.ts'
import type { GitRepoList } from '../src/types.ts'

type WorkspaceHint = NonNullable<GitRepoList['codeWorkspace']>

function hint(state: WorkspaceHint): ReturnType<typeof workspaceHintMessage> {
  return workspaceHintMessage(state)
}

it('an ambiguous workspace file warns without naming one, and offers no action', () => {
  expect(hint({ state: 'ambiguous' })).toEqual({ key: 'repos.workspaceAmbiguous', warn: true, action: null })
  // Naming one of the candidates would be the guess the host refused to make,
  // so a host that sends both a state and a file still gets the same message.
  expect(hint({ state: 'ambiguous', file: '/w/a.code-workspace' }))
    .toEqual({ key: 'repos.workspaceAmbiguous', warn: true, action: null })
})

it('an available hint the host sent no count for falls back to what it did send', () => {
  // Neither count nor name: there is no file to name and none to promise.
  expect(hint({ state: 'available' })).toEqual({
    key: 'repos.workspaceAvailable',
    params: { file: '' },
    warn: false,
    action: null,
  })
  // A named file with no count is exactly the one workspace file: enabling it
  // is the host's own resolution, so the entry is offered.
  expect(hint({ state: 'available', file: '/w/a.code-workspace' })).toEqual({
    key: 'repos.workspaceAvailable',
    params: { file: 'a.code-workspace' },
    warn: false,
    action: 'enable',
  })
})

it('a count of one enables; a count above one is only news', () => {
  expect(hint({ state: 'available', file: '/w/a.code-workspace', count: 1 })).toEqual({
    key: 'repos.workspaceAvailable',
    params: { file: 'a.code-workspace' },
    warn: false,
    action: 'enable',
  })
  expect(hint({ state: 'available', file: '/w/a.code-workspace', count: 3 })).toEqual({
    key: 'repos.workspaceMany',
    params: { n: 3 },
    warn: false,
    action: null,
  })
  // An explicit zero is not "one unnamed file": there is nothing to enable.
  expect(hint({ state: 'available', count: 0 })).toEqual({
    key: 'repos.workspaceAvailable',
    params: { file: '' },
    warn: false,
    action: null,
  })
})
