/**
 * The ref candidates behind the comparison picker.
 *
 * Two wiring mistakes this pins: the rev handed to the host must be the ref the
 * repository actually has (a short name cannot be prefixed back — a branch and
 * a tag that share a name spell as `heads/foo` / `tags/foo`, and a
 * remote-tracking HEAD spells as its remote), and a single-group list must not
 * carry a heading.
 */
import { expect, it } from 'vitest'

import {
  compareApplies, compareCandidates, compareRowHeight, compareRows, filterCandidates, moveCursor, pickedLabel,
  revealOffset, revisionCandidates, COMPARE_GROUPS, COMPARE_ROW_HEIGHTS,
} from '../src/client/testkit.ts'
import type { GitBranch, GitQueryResult } from '../src/types.ts'

type BranchesResult = Extract<GitQueryResult, { readonly kind: 'branches' }>
type TagsResult = Extract<GitQueryResult, { readonly kind: 'tags' }>

/** A `branches` reply: the fixture varies the lists and leaves HEAD detached. */
const branches = (local: readonly GitBranch[], remote: readonly GitBranch[] = []): BranchesResult =>
  ({ kind: 'branches', current: null, defaultBranch: null, local, remote })
const tagList = (tags: readonly GitBranch[]): TagsResult => ({ kind: 'tags', tags })
/** One ref row: `ref` absent models a host that predates the full ref name. */
const b = (name: string, ref?: string): GitBranch => (ref === undefined ? { name, shortHash: null } : { name, shortHash: null, ref })

it('the candidates carry the full ref the host reported', () => {
  const refs = compareCandidates(
    branches([b('main', 'refs/heads/main'), b('heads/same-name', 'refs/heads/same-name')], [b('origin/main', 'refs/remotes/origin/main')]),
    tagList([b('tags/same-name', 'refs/tags/same-name'), b('v1', 'refs/tags/v1')]),
  )
  expect(refs.map(r => r.rev), 'a disambiguated short name is never prefixed a second time').toEqual([
    'refs/heads/main',
    'refs/heads/same-name',
    'refs/remotes/origin/main',
    'refs/tags/same-name',
    'refs/tags/v1',
  ])
  expect(refs.map(r => r.label)).toEqual(['main', 'heads/same-name', 'origin/main', 'tags/same-name', 'v1'])
  expect(refs.map(r => r.group)).toEqual(['local', 'local', 'remote', 'tag', 'tag'])
})

it('a host without the ref field falls back to the prefixed name', () => {
  const refs = compareCandidates(branches([b('main')], [b('origin/main')]), tagList([b('v1')]))
  expect(refs.map(r => r.rev)).toEqual(['refs/heads/main', 'refs/remotes/origin/main', 'refs/tags/v1'])
})

it('a remote-tracking HEAD is not a comparison target, but a branch called …/HEAD is', () => {
  // `origin` is how git spells refs/remotes/origin/HEAD; it is not a ref. New
  // hosts drop that row themselves; this pins the client's own defence and the
  // case a `/HEAD` name suffix would have broken.
  const refs = compareCandidates(branches([], [
    b('origin'),
    b('origin/HEAD', 'refs/remotes/origin/HEAD'),
    b('origin/feature/HEAD', 'refs/remotes/origin/feature/HEAD'),
    b('origin/main', 'refs/remotes/origin/main'),
  ]), tagList([]))
  expect(refs.map(r => r.rev)).toEqual(['refs/remotes/origin/feature/HEAD', 'refs/remotes/origin/main'])
})

it('an old host without refs is still filtered by the name shape', () => {
  const refs = compareCandidates(branches([], [b('origin'), b('origin/main')]), tagList([]))
  expect(refs.map(r => r.rev)).toEqual(['refs/remotes/origin/main'])
})

it('a comparison applies only to the checkout that raised it', () => {
  const request = { sessionId: 's1', repo: '/w' }
  expect(compareApplies(request, 's1', '/w')).toBe(true)
  expect(compareApplies(request, 's1', '/other'), 'another checkout must not run it').toBe(false)
  expect(compareApplies(request, 's2', '/w'), 'nor another session').toBe(false)
  expect(compareApplies(null, 's1', '/w')).toBe(false)
  expect(compareApplies(request, undefined, '/w')).toBe(false)
})

it('the filter is a case-insensitive substring over the label', () => {
  const refs = compareCandidates(branches([b('Feature/Login')], [b('origin/main')]), tagList([b('v1')]))
  expect(filterCandidates(refs, 'FEAT').map(r => r.rev)).toEqual(['refs/heads/Feature/Login'])
  expect(filterCandidates(refs, '  ').length, 'a blank needle filters nothing').toEqual(refs.length)
  expect(filterCandidates(refs, 'zzz')).toEqual([])
})

it('a commit also matches on its short hash and author, a ref never on its hash', () => {
  const commits = revisionCandidates([
    { hash: 'a'.repeat(40), shortHash: 'abc1234', subject: 'fix: login', author: 'Alice', dateIso: '2026-01-01T00:00:00Z', refs: [], parents: [] },
    { hash: 'b'.repeat(40), shortHash: 'def5678', subject: 'feat: logout', author: 'Bob', dateIso: '2026-01-02T00:00:00Z', refs: [], parents: [] },
  ])
  expect(filterCandidates(commits, 'ABC1').map(r => r.shortHash), 'by hash').toEqual(['abc1234'])
  expect(filterCandidates(commits, 'bob').map(r => r.shortHash), 'by author').toEqual(['def5678'])
  expect(filterCandidates(commits, 'log').length, 'by subject').toEqual(2)
  // A ref's short hash is shown but not searched: typing a hash prefix into the
  // branch picker must not turn up every branch that happens to start with it.
  const refs = compareCandidates(branches([{ name: 'main', shortHash: 'abc1234' }]), tagList([]))
  expect(filterCandidates(refs, 'abc')).toEqual([])
})

it('a multi-group list puts one counted heading above each group', () => {
  const refs = compareCandidates(branches([b('main'), b('dev')], [b('origin/main')]), tagList([b('v1')]))
  const rows = compareRows(refs)
  expect(rows.map(r => (r.kind === 'heading' ? `#${r.title}:${r.count}` : r.ref.label))).toEqual([
    '#overview.local:2', 'main', 'dev', '#overview.remote:1', 'origin/main', '#overview.tags:1', 'v1',
  ])
  // The cursor counts pickable rows only, so it can never sit on a heading.
  expect(rows.filter(r => r.kind === 'ref').map(r => r.index)).toEqual([0, 1, 2, 3])
})

it('a single-group list carries no heading', () => {
  // The revisions picker is the case: every row is a commit, and a lone
  //「提交」above a list of commits names nothing the title does not.
  const rows = compareRows(revisionCandidates([
    { hash: 'a'.repeat(40), shortHash: 'aaaaaaa', subject: 'one', author: 'A', dateIso: '', refs: [], parents: [] },
    { hash: 'b'.repeat(40), shortHash: 'bbbbbbb', subject: 'two', author: 'A', dateIso: '', refs: [], parents: [] },
  ]))
  expect(rows.map(r => r.kind)).toEqual(['ref', 'ref'])
  const one = compareCandidates(branches([b('main')]), tagList([]))
  expect(compareRows(one).map(r => r.kind), 'even a single row').toEqual(['ref'])
})

it('an empty list has no rows and no groups to draw', () => {
  expect(compareRows([])).toEqual([])
  expect(COMPARE_GROUPS, 'the display order is pinned').toEqual(['local', 'remote', 'tag'])
})

it('the checked-out branch is marked and every ref carries its short hash', () => {
  const refs = compareCandidates(
    { kind: 'branches', current: 'dev', defaultBranch: null, local: [{ name: 'main', shortHash: '1111111' }, { name: 'dev', shortHash: '2222222' }], remote: [{ name: 'origin/main', shortHash: '3333333' }] },
    tagList([{ name: 'v1', shortHash: '4444444' }]),
  )
  expect(refs.map(r => [r.label, r.current === true, r.shortHash])).toEqual([
    ['main', false, '1111111'], ['dev', true, '2222222'], ['origin/main', false, '3333333'], ['v1', false, '4444444'],
  ])
})

it('row heights follow the row kind', () => {
  const [ref] = compareRows(compareCandidates(branches([b('main')]), tagList([])))
  const [commit] = compareRows(revisionCandidates([{ hash: 'a'.repeat(40), shortHash: 'aaaaaaa', subject: 's', author: 'A', dateIso: '', refs: [], parents: [] }]))
  const heading = compareRows(compareCandidates(branches([b('main')]), tagList([b('v1')])))[0]!
  expect(compareRowHeight(heading)).toBe(COMPARE_ROW_HEIGHTS.heading)
  expect(compareRowHeight(ref!)).toBe(COMPARE_ROW_HEIGHTS.ref)
  expect(compareRowHeight(commit!), 'a commit row has a second line').toBe(COMPARE_ROW_HEIGHTS.commit)
  expect(COMPARE_ROW_HEIGHTS.commit > COMPARE_ROW_HEIGHTS.ref).toBeTruthy()
})

it('the keyboard cursor clamps at both ends and has no position in an empty list', () => {
  expect(moveCursor(0, 1, 3)).toBe(1)
  expect(moveCursor(2, 1, 3), 'stops at the last row').toBe(2)
  expect(moveCursor(0, -1, 3), 'stops at the first row').toBe(0)
  expect(moveCursor(-1, 1, 3), 'no cursor yet: down lands on the first row').toBe(0)
  expect(moveCursor(-1, -1, 3), 'no cursor yet: up lands on the last row').toBe(2)
  expect(moveCursor(0, 1, 0)).toBe(-1)
})

it('revealing a row scrolls only as far as needed, and not at all when visible', () => {
  const tops = [0, 30, 60, 90, 120]
  expect(revealOffset(tops, 1, 0, 60), 'already in view').toBe(null)
  expect(revealOffset(tops, 3, 0, 60), 'below: its bottom meets the viewport bottom').toBe(60)
  expect(revealOffset(tops, 0, 45, 60), 'above: its top meets the viewport top').toBe(0)
  expect(revealOffset(tops, 9, 0, 60), 'an unknown row is ignored').toBe(null)
  expect(revealOffset(tops, 1, 0, 0), 'an unmeasured viewport is ignored').toBe(null)
})

it('a revision row is the commit; the overlay names it by short hash', () => {
  const [row] = revisionCandidates([{ hash: 'f'.repeat(40), shortHash: 'fffffff', subject: 'fix: x', author: 'Ann', dateIso: '2026-01-03T00:00:00Z', refs: [], parents: [] }])
  expect(row!.rev).toBe('f'.repeat(40))
  expect(row!.label, 'the subject is the row title').toBe('fix: x')
  expect(row!.group).toBe('commit')
  expect(row!.author).toBe('Ann')
  expect(row!.dateIso).toBe('2026-01-03T00:00:00Z')
  expect(pickedLabel(row!), 'the subject is too long for the overlay bar').toBe('fffffff')
  const [ref] = compareCandidates(branches([b('main')]), tagList([]))
  expect(pickedLabel(ref!)).toBe('main')
})
