/**
 * Repository search model (issue #161): which rows a query keeps, where the
 * highlight lands, and what the grey line says when the match came from a
 * path the row does not print.
 *
 * The load-bearing properties: the query is a plain AND of whitespace terms
 * over the row's whole identity (name, workspace label, relative selector,
 * absolute root) with no fuzzy guessing; filtering keeps list order and
 * disabled rows; a term can never match across a field boundary; and a row
 * matched only through its absolute root shows a fragment of that root rather
 * than a grey line that gives no clue why it survived.
 */
import { expect, it } from 'vitest'

import type { RepoChoice } from '../src/client/repo-list.ts'
import type { GitRepoEntry } from '../src/types.ts'
import { repoChoices, repoChoicesWithBranch, repoSearchTokens, repoSearchMatch, filterRepoChoices, repoSearchHighlight, repoSearchDetail } from '../src/client/testkit.ts'

/** A scan entry; only the fields the search reads. */
function entry (path: string, name: string, kind: GitRepoEntry['kind']): GitRepoEntry {
  return { path, name, kind, root: `/w/${path}` }
}

/** The four rows every query case searches, in list order. */
function rows (): readonly [RepoChoice, RepoChoice, RepoChoice, RepoChoice] {
  const list = repoChoices([
    entry('', 'fixture-repo', 'workspace'),
    entry('site', 'site', 'nested'),
    entry('apps/web', 'web', 'nested'),
    { path: '../service-a', name: 'service-a', kind: 'external', root: '/service-a', label: 'API' },
  ])
  return [list[0]!, list[1]!, list[2]!, list[3]!]
}

it('the query splits on whitespace into lowercase terms', () => {
  expect(repoSearchTokens('  API   login ')).toEqual(['api', 'login'])
  expect(repoSearchTokens('   '), 'blank input means no filter').toEqual([])
  expect(repoSearchTokens('')).toEqual([])
  // A term keeps its punctuation: paths are full of dots and dashes.
  expect(repoSearchTokens('api-php-login')).toEqual(['api-php-login'])
  // A CJK input method inserts an ideographic space (U+3000), and a pasted
  // query may carry a no-break space: both separate terms like any space.
  expect(repoSearchTokens('仓库\u3000搜索')).toEqual(['仓库', '搜索'])
  expect(repoSearchTokens('a\u00a0b')).toEqual(['a', 'b'])
})

it('every term must land somewhere in the row', () => {
  const list = rows()
  const [workspace, site, web, external] = list
  expect(repoSearchMatch(site, repoSearchTokens('site'))).toBe(true)
  expect(repoSearchMatch(site, repoSearchTokens('SITE')), 'matching ignores case').toBe(true)
  expect(repoSearchMatch(web, repoSearchTokens('apps/web')), 'the relative selector is searchable').toBe(true)
  expect(repoSearchMatch(web, repoSearchTokens('web apps')), 'terms may land in different fields').toBe(true)
  expect(repoSearchMatch(web, repoSearchTokens('web missing')), 'one missing term drops the row').toBe(false)
  expect(repoSearchMatch(external, repoSearchTokens('api')), 'the workspace-file label is searchable').toBe(true)
  expect(repoSearchMatch(external, repoSearchTokens('service-a')), 'the basename is searchable even when the label hides it').toBe(true)
  expect(repoSearchMatch(workspace, repoSearchTokens('')), 'no terms match everything').toBe(true)
  // Fields join with newlines: `pe` + `site` must not fabricate `pesite`.
  const boundary = repoChoices([{ path: 'pe', name: 'site', kind: 'nested', root: '/x' }])[0]!
  expect(repoSearchMatch(boundary, repoSearchTokens('esit')), 'no matching across a field boundary').toBe(false)
})

it('a linked worktree answers to the branch its row is named for', () => {
  const wt = repoChoices([{
    path: '.agents/worktrees/fix-icode-review', name: 'fix-icode-review', kind: 'nested',
    role: 'linked', branch: 'fix/icode-review', root: '/r/.agents/worktrees/fix-icode-review',
  }])[0]!
  expect(repoSearchMatch(wt, repoSearchTokens('icode-review')), 'the slashed branch is what the label prints').toBe(true)
  expect(repoSearchMatch(wt, repoSearchTokens('fix/icode')), 'a branch fragment matches before the slash').toBe(true)
  // The directory name is still searchable even though the label now says the
  // branch: two names for one checkout, and the reader may remember either.
  expect(repoSearchMatch(wt, repoSearchTokens('fix-icode-review'))).toBe(true)
  // A term the label already shows needs no root fragment behind it.
  expect(repoSearchDetail(wt, repoSearchTokens('icode-review'))).toBe('.agents/worktrees/fix-icode-review')
})

it('a query follows the live branch the checked worktree is named for', () => {
  const own = repoChoices([{
    path: '', name: 'sidebar', kind: 'workspace', role: 'linked',
    branch: 'feat/old', root: '/r/wts/sidebar',
  }])[0]!
  const renamed = repoChoicesWithBranch([own], '/r/wts/sidebar', 'feat/next')[0]!
  expect(repoSearchMatch(renamed, repoSearchTokens('feat/next')), 'the row is findable by the branch it now prints').toBe(true)
  expect(repoSearchMatch(renamed, repoSearchTokens('feat/old')), 'and not by the branch the stale scan named').toBe(false)
  expect(repoSearchDetail(renamed, repoSearchTokens('feat/next')), 'the label already shows the match').toBe('')
})

it('the absolute root is searchable', () => {
  const hub = repoChoices([
    { path: '', name: 'passport', kind: 'workspace', root: '/Users/x/workspace/baidu/passport' },
    { path: 'login', name: 'login', kind: 'nested', root: '/Users/x/workspace/baidu/passport/login' },
  ])
  expect(repoSearchMatch(hub[1]!, repoSearchTokens('passport')), 'a parent directory counts').toBe(true)
  expect(repoSearchMatch(hub[1]!, repoSearchTokens('workspace baidu'))).toBe(true)
})

it('filtering keeps list order and disabled rows', () => {
  const list = repoChoices([
    entry('', 'fixture-repo', 'workspace'),
    { ...entry('gone', 'gone', 'nested'), disabled: 'stale' },
    entry('site', 'site', 'nested'),
    entry('apps/web', 'web', 'nested'),
  ])
  const all = filterRepoChoices(list, [])
  expect(all, 'no terms leaves the list untouched').toBe(list)
  const matched = filterRepoChoices(list, repoSearchTokens('e'))
  expect(matched.map(r => r.path), 'order is the list\'s, and a disabled row stays visible').toEqual(['', 'gone', 'site', 'apps/web'])
  const narrow = filterRepoChoices(list, repoSearchTokens('site'))
  expect(narrow.map(r => r.path), 'a term only some rows carry narrows the list').toEqual(['site'])
  expect(filterRepoChoices(list, repoSearchTokens('nothing-here')).length).toBe(0)
})

it('highlight marks every covered run and joins back to the line', () => {
  const segments = repoSearchHighlight('api-php-login', repoSearchTokens('api login'))
  expect(segments.map(s => [s.text, s.hit])).toEqual([
    ['api', true], ['-php-', false], ['login', true],
  ])
  expect(segments.map(s => s.text).join(''), 'the runs reconstruct the line').toBe('api-php-login')
  // Overlapping terms merge into one run instead of splitting mid-word.
  const merged = repoSearchHighlight('login', repoSearchTokens('log login'))
  expect(merged).toEqual([{ text: 'login', hit: true }])
  expect(repoSearchHighlight('site', []), 'no terms means no marks').toEqual([{ text: 'site', hit: false }])
  expect(repoSearchHighlight('', repoSearchTokens('x'))).toEqual([{ text: '', hit: false }])
  // A length-changing lowercase would shift the ranges; matching still works,
  // highlighting stands down rather than marking the wrong characters.
  expect(repoSearchHighlight('İstanbul', repoSearchTokens('stan'))).toEqual([{ text: 'İstanbul', hit: false }])
})

it('a hidden term swaps the grey line for a root fragment', () => {
  const hub = repoChoices([
    { path: '', name: 'fixture-repo', kind: 'workspace', root: '/Users/x/workspace/baidu/passport' },
    { path: 'apps/web', name: 'web', kind: 'nested', root: '/Users/x/workspace/baidu/passport/apps/web' },
  ])
  // Terms already visible keep the row's own detail line.
  expect(repoSearchDetail(hub[1]!, repoSearchTokens('apps/web'))).toBe('apps/web')
  expect(repoSearchDetail(hub[1]!, repoSearchTokens('web'))).toBe('apps/web')
  // `passport` lives only in the absolute root: the line swaps to a fragment
  // that carries it, so the row says where the match came from.
  const fragment = repoSearchDetail(hub[1]!, repoSearchTokens('passport'))
  expect(fragment.includes('passport'), 'the fragment names the matched directory: ' + fragment).toBeTruthy()
  expect(fragment.startsWith('…') || fragment.startsWith('/'), 'a cut fragment is marked').toBeTruthy()
  expect(repoSearchDetail(hub[1]!, []), 'no terms means the ordinary detail').toBe('apps/web')
  // The workspace row prints no path at all; a root-only match still speaks.
  const wsFragment = repoSearchDetail(hub[0]!, repoSearchTokens('passport'))
  expect(wsFragment.includes('passport'), 'the workspace row shows its root fragment too: ' + wsFragment).toBeTruthy()
})

it('a root fragment keeps the matched term whole', () => {
  const row = repoChoices([
    { path: 'x', name: 'x', kind: 'nested', root: '/deep/nested/directory/with/a/very/long/name/that/keeps/going/x' },
  ])[0]!
  const fragment = repoSearchDetail(row, repoSearchTokens('keeps'))
  expect(fragment.includes('keeps'), 'the term survives the cut: ' + fragment).toBeTruthy()
  expect(fragment.length < row!.root.length, 'the fragment is shorter than the full root').toBeTruthy()
})

it('a root fragment never cuts a surrogate pair in half', () => {
  // The window is computed in UTF-16 units; an emoji sitting on either edge
  // would otherwise print half a pair as a replacement character.
  const lone = (text: string): boolean => /(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF]))|(?:(?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/.test(text)
  const lead = repoChoices([{ path: 'x', name: 'x', kind: 'nested', root: '😀' + 'y'.repeat(15) + 'needle' }])[0]!
  const head = repoSearchDetail(lead, repoSearchTokens('needle'))
  expect(head, 'the window widens to keep the pair whole: ' + head).toBe('😀' + 'y'.repeat(15) + 'needle')
  expect(lone(head), 'no lone surrogate: ' + head).toBe(false)
  const tail = repoChoices([{ path: 'x', name: 'x', kind: 'nested', root: 'needle' + 'x'.repeat(23) + '😀' + 'tail' }])[0]!
  const cut = repoSearchDetail(tail, repoSearchTokens('needle'))
  expect(lone(cut), 'no lone surrogate at the tail: ' + cut).toBe(false)
  expect(cut.endsWith('…'), 'the cut is still stated').toBeTruthy()
})
