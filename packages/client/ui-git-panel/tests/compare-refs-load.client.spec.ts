/**
 * Reading the comparison candidates from the host: the two queries a compare
 * dialog asks for, and what the label says once a candidate is picked.
 *
 * The branches and tags queries are independent, so the loader joins them and
 * reports "nothing to compare" when either side failed — a picker filled from
 * half an answer would offer a ref the panel then cannot diff against. The
 * label is the one piece of a candidate the comparison bar shows, and a commit
 * without an abbreviated object still has to name itself.
 */
import { describe, expect, it } from 'vitest'
import { compareApplies, loadCompareCandidates, pickedLabel } from '../src/client/compare-refs.ts'
import type { GitPanelRemote } from '../src/client/rpc.ts'
import type { GitBranch, GitQueryRequest, GitQueryResponse } from '../src/client/types.ts'

const branchesReply = (local: readonly GitBranch[], remote: readonly GitBranch[], current: string | null = null): GitQueryResponse =>
  ({ ok: true, value: { kind: 'branches', current, defaultBranch: null, local, remote } })

const tagsReply = (tags: readonly GitBranch[]): GitQueryResponse => ({ ok: true, value: { kind: 'tags', tags } })

/** A remote that answers the two list queries from a script and refuses the rest. */
function remoteOf (answer: (request: GitQueryRequest) => GitQueryResponse): { remote: GitPanelRemote; asked: GitQueryRequest[] } {
  const asked: GitQueryRequest[] = []
  const unused = (): never => { throw new Error('the candidate loader only queries') }
  return {
    asked,
    remote: {
      snapshot: unused, run: unused, suggest: unused, version: unused, openFile: unused, writeFile: unused,
      query: (request) => { asked.push(request); return Promise.resolve(answer(request)) },
    },
  }
}

describe('loadCompareCandidates', () => {
  it('joins the branch and tag lists into one candidate set', async () => {
    const { remote, asked } = remoteOf(request => request.query.kind === 'branches'
      ? branchesReply([{ name: 'main', shortHash: '1111111' }], [{ name: 'origin/main', shortHash: '2222222' }], 'main')
      : tagsReply([{ name: 'v1.0.0', shortHash: '3333333' }]))

    const candidates = await loadCompareCandidates(remote, 's1')
    expect(asked).toEqual([
      { sessionId: 's1', query: { kind: 'branches' } },
      { sessionId: 's1', query: { kind: 'tags' } },
    ])
    expect(candidates?.map(ref => [ref.group, ref.label])).toEqual([['local', 'main'], ['remote', 'origin/main'], ['tag', 'v1.0.0']])
    expect(candidates?.[0]?.current).toBe(true)
  })

  it('reports no candidates when the branch list failed', async () => {
    const { remote } = remoteOf(request => request.query.kind === 'branches'
      ? { ok: false, error: { code: 'git-unavailable' } }
      : tagsReply([]))
    await expect(loadCompareCandidates(remote, 's1')).resolves.toBeNull()
  })

  it('reports no candidates when the tag list failed', async () => {
    const { remote, asked } = remoteOf(request => request.query.kind === 'tags'
      ? { ok: false, error: { code: 'git-error', message: 'tags are unreadable' } }
      : branchesReply([{ name: 'main', shortHash: '1111111' }], []))
    await expect(loadCompareCandidates(remote, 's1')).resolves.toBeNull()
    // Both queries still went out together: the failure of one is not a reason
    // to leave the other unanswered.
    expect(asked).toHaveLength(2)
  })
})

describe('pickedLabel', () => {
  it('names a ref by its label and a commit by its abbreviated object', () => {
    expect(pickedLabel({ rev: 'refs/heads/main', label: 'main', group: 'local', shortHash: 'abc1234' })).toBe('main')
    expect(pickedLabel({ rev: 'a1b2c3d4e5f6', label: 'fix the thing', group: 'commit', shortHash: 'a1b2c3d' })).toBe('a1b2c3d')
  })

  it('falls back to the revision itself for a commit with no abbreviated object', () => {
    expect(pickedLabel({ rev: 'a1b2c3d4e5f6', label: 'fix the thing', group: 'commit' })).toBe('a1b2c3d')
    expect(pickedLabel({ rev: 'a1b2c3d4e5f6', label: 'fix the thing', group: 'commit', shortHash: null })).toBe('a1b2c3d')
  })
})

describe('compareApplies', () => {
  it('applies only to the checkout and session the request was made for', () => {
    const request = { sessionId: 's1', repo: '' }
    expect(compareApplies(request, 's1', '')).toBe(true)
    expect(compareApplies(request, 's2', '')).toBe(false)
    expect(compareApplies(request, 's1', 'nested')).toBe(false)
    expect(compareApplies(null, 's1', '')).toBe(false)
    expect(compareApplies(request, undefined, '')).toBe(false)
  })
})
