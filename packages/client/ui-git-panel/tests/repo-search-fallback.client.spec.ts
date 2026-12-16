/**
 * The grey line under a searched row.
 *
 * A row that matched must show where from. When the term is not on the line the
 * row already prints, the line becomes a fragment of the absolute root — unless
 * the term came from somewhere the fragment cannot show, or the root cannot be
 * cut safely; then the row keeps the detail it always prints rather than
 * pointing at text that does not carry the match.
 */
import { expect, it } from 'vitest'

import type { RepoChoice } from '../src/client/repo-list.ts'
import { repoDetail, repoSearchDetail, repoSearchTokens } from '../src/client/testkit.ts'

/** A row whose label is a workspace-file name, so the directory name is not on screen. */
const row = (overrides: Partial<RepoChoice> = {}): RepoChoice => ({
  path: 'apps/api', name: 'service-api', root: '/srv/checkouts/service', kind: 'repo', label: 'API', ...overrides,
})

it('the detail line is untouched while every term is already visible', () => {
  expect(repoSearchDetail(row(), [])).toBe('apps/api')
  expect(repoSearchDetail(row(), repoSearchTokens('api'))).toBe('apps/api')
})

it('a term that matched the directory name keeps the plain detail', () => {
  // The row leads with the workspace file's name and prints its selector; the
  // directory name matched without being shown anywhere, and the root does not
  // carry it either, so there is no fragment to point at.
  expect(repoSearchDetail(row(), repoSearchTokens('service-api'))).toBe('apps/api')
})

it('a term only the root carries becomes a fragment of that root', () => {
  // No label at all: the workspace file names this root by nothing else.
  const short: RepoChoice = { path: 'checkouts/service', name: 'service', root: '/srv/checkouts/one', kind: 'repo' }
  expect(repoSearchDetail(short, repoSearchTokens('one'))).toBe('/srv/checkouts/one')
  expect(repoDetail(short), 'the row\'s own line is unchanged').toBe('checkouts/service')

  // A root too long to print whole is cut to a window around the term.
  const long: RepoChoice = { path: 'checkouts/service', name: 'service', root: '/very/long/prefix/checkouts/one', kind: 'repo' }
  expect(repoSearchDetail(long, repoSearchTokens('one'))).toBe('…refix/checkouts/one')
})

it('a root whose lowercase changes its length keeps the plain detail', () => {
  // 'İ' lowercases to two code units, which would shift every index past it.
  const choice = row({ root: '/srv/İSTANBUL/checkouts/service' })
  expect(repoSearchDetail(choice, repoSearchTokens('istanbul'))).toBe('apps/api')
})
