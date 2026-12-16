/**
 * The repository-tagged remote face: a panel pointed at a nested repository
 * sends every repository-scoped request with that tag, and a host-scoped one —
 * the version lookup — without it. The file write is the last of the tagged
 * endpoints, and an older host rejects an unknown `repo` field, so each one has
 * to be checked rather than assumed.
 */
import { expect, it } from 'vitest'

import type { GitPanelRemote } from '../src/client/rpc.ts'
import type {
  GitActionResult, GitOpenFileResult, GitQueryResponse, GitSnapshotResult, GitSuggestResult,
  GitVersionInfo, GitWriteFileResult,
} from '../src/types.ts'
import { withRepo } from '../src/client/testkit.ts'

/** One request as the double recorded it: the tag the wrapper added. `check`
 * keeps the host-scoped version request assignable here — that endpoint is
 * recorded too, and carries no repository tag. */
interface RecordedRequest {
  readonly repo?: string
  readonly check?: boolean
}

/** One recorded call. */
interface RecordedCall {
  readonly kind: string
  readonly request: RecordedRequest
}

/** What every recorded call answers: a cancellation no test here reads. */
const CANCELLED = { ok: false as const, error: { code: 'cancelled' as const } }

/** A remote recording the request each endpoint received. */
function recordingRemote (): { calls: RecordedCall[]; remote: GitPanelRemote } {
  const calls: RecordedCall[] = []
  const answer = <R>(kind: string, value: R) => async (request: RecordedRequest): Promise<R> => {
    calls.push({ kind, request })
    return value
  }
  return {
    calls,
    remote: {
      snapshot: answer('snapshot', CANCELLED satisfies GitSnapshotResult),
      run: answer('run', CANCELLED satisfies GitActionResult),
      query: answer('query', CANCELLED satisfies GitQueryResponse),
      suggest: answer('suggest', CANCELLED satisfies GitSuggestResult),
      version: answer('version', CANCELLED satisfies GitVersionInfo | { ok: false; error: { code: string; message?: string } }),
      openFile: answer('openFile', CANCELLED satisfies GitOpenFileResult),
      writeFile: answer('writeFile', CANCELLED satisfies GitWriteFileResult),
    },
  }
}

it('a file write carries the session\'s repository like every other scoped request', async () => {
  const { calls, remote } = recordingRemote()
  await withRepo(remote, 'nested/api').writeFile({ sessionId: 's', path: 'a.ts', content: 'x', baseSha256: 'beef' })
  await withRepo(remote, 'nested/api').openFile({ sessionId: 's', path: 'a.ts' })
  expect(calls.map(c => c.kind)).toEqual(['writeFile', 'openFile'])
  expect(calls[0]!.request.repo).toBe('nested/api')
  expect(calls[1]!.request.repo).toBe('nested/api')
})
