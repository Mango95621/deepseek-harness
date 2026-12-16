/**
 * Repository list model: which rows exist, what each row says, and how
 * they group.
 *
 * The load-bearing properties: an empty scan yields no tab at all (an older
 * host must keep the three-pane panel), a cwd that owns no checkout still gets
 * no synthetic "workspace root" row — only what the scan found — labels never
 * repeat a basename that already is the path, and the roots the panel switches
 * between (the session's own checkout, the root an absolute pick anchored the
 * list at, and the roots the configuration declares) split from the checkouts
 * under them only when both are present — a lone section must not render a
 * header that restates the block title. The browse-root dropdown
 * (filesRootRows) is the one deliberate exception: it synthesises the project
 * root as its first row, because the browser can be rooted there even when the
 * cwd owns no checkout.
 */
import { expect, it } from 'vitest'

import { autoPickRepo, repoListIncomplete, repoProbeFailed, repoChoices, repoChoicesWithBranch, repoRowName, repoLabel, repoDetail, repoBranchChip, repoGroupOf, repoGroups, repoGroupTitle, repoDisabledKey, repoRowTip, filesRootRows, filesRootGroups, gitRepoForFilesRoot } from '../src/client/testkit.ts'
import { en } from '../src/client/locales.ts'
import type { RepoChoice, RepoTipLine } from '../src/client/repo-list.ts'
import type { GitQueryResult, GitRepoEntry, GitRepoList } from '../src/types.ts'

/** One repo-list reply as the client's setup discovers it. */
type RepoListReply = Extract<GitQueryResult, { kind: 'repo-list' }>

/** A scan entry; only the fields the list reads. */
function entry (path: string, name: string, kind: GitRepoEntry['kind']): GitRepoEntry {
  return { path, name, kind, root: `/w/${path}` }
}

/** The same row as the list models it: the scan's `nested` entry is a
 * repository of its own, which is the kind every choice it produces carries. */
function choiceOf (path: string, name: string, kind: RepoChoice['kind'] = 'repo'): RepoChoice {
  return { path, name, kind, root: `/w/${path}` }
}

it('an empty scan yields no rows, so the panel keeps its three tabs', () => {
  expect(repoChoices([])).toEqual([])
})

it('a checkout that owns the cwd is listed as-is', () => {
  const rows = repoChoices([entry('', 'workspace', 'workspace'), entry('site', 'site', 'nested')])
  expect(rows.map(r => r.path)).toEqual(['', 'site'])
  expect(rows.map(r => r.kind)).toEqual(['workspace', 'repo'])
})

it('a cwd with no checkout of its own lists only the scanned repositories', () => {
  const rows = repoChoices([entry('alpha', 'alpha', 'nested')])
  expect(rows.map(r => r.path), 'no synthetic root row').toEqual(['alpha'])
  expect(rows.map(r => r.kind)).toEqual(['repo'])
})

it('a linked worktree row keeps its wire fields and becomes the worktree kind', () => {
  const rows = repoChoices([
    { path: '', name: 'repo', kind: 'workspace', root: '/r', role: 'main', branch: 'main' },
    { path: '.agents/worktrees/feat/x', name: 'x', kind: 'nested', root: '/x', role: 'linked', branch: 'feat/x', locked: true },
    { path: 'site', name: 'site', kind: 'nested', root: '/s', role: 'repo' },
  ])
  expect(rows.map(r => r.kind)).toEqual(['workspace', 'worktree', 'repo'])
  expect(rows[0]!.role).toBe('main')
  expect(rows[1]!.branch).toBe('feat/x')
  expect(rows[1]!.locked).toBe(true)
  // An older host sends none of the new fields: the row still lands in the
  // repository group instead of crashing or inventing a branch.
  const legacy = repoChoices([entry('', 'workspace', 'workspace'), entry('site', 'site', 'nested')])
  expect(legacy[1]!.kind).toBe('repo')
  expect(legacy[1]!.branch).toBe(undefined)
  expect(legacy[1]!.disabled).toBe(undefined)
})

it('a workspace-file root is external, joins the roots, and keeps its label', () => {
  const rows = repoChoices([
    { path: '', name: 'hub', kind: 'workspace', root: '/hub' },
    { path: 'inner', name: 'inner', kind: 'nested', root: '/hub/inner', role: 'repo' },
    { path: '../service-a', name: 'service-a', kind: 'external', root: '/service-a', role: 'repo', label: 'API', certifiedBy: 'code-workspace' },
    { path: '../service-b', name: 'service-b', kind: 'external', root: '/service-b', role: 'repo', certifiedBy: 'code-workspace' },
  ])
  expect(rows.map(r => r.kind)).toEqual(['workspace', 'repo', 'external', 'external'])
  expect(repoLabel(rows[2]!), 'folders[].name wins over the basename/path pair').toBe('API')
  expect(repoLabel(rows[3]!), 'without a label the path disambiguates').toBe('service-b (../service-b)')
  const groups = repoGroups(rows)
  expect(groups.map(g => g.key)).toEqual(['roots', 'checkouts'])
  expect(groups[0]!.items.map(r => r.path), 'a folder the workspace file names is a root like a project root').toEqual(['', '../service-a', '../service-b'])
  expect(groups[1]!.items.map(r => r.path), 'the scan found this one inside the session root').toEqual(['inner'])
})

it('a root is a root whichever door certified it, and whichever one anchored the list', () => {
  // The section decides where a row sits, so it must not depend on which root
  // the list happens to be anchored at: a project root stays where it is when
  // picking it re-anchors the list, and its row then carries no provenance
  // (ADR-0048, item 9). Every row the host admits as `repoRoot` is a declared
  // root, which is what that row is.
  const session: RepoChoice = { path: '', name: 'hub', kind: 'workspace', root: '/hub' }
  const project: RepoChoice = { path: 'D:\\work\\app', name: 'app', kind: 'external', root: 'D:\\work\\app', certifiedBy: 'project' }
  const workspaceFile: RepoChoice = { path: '../api', name: 'api', kind: 'external', root: '/api', certifiedBy: 'code-workspace' }
  const anchored: RepoChoice = { path: 'D:\\work\\app', name: 'app', kind: 'workspace', root: 'D:\\work\\app' }
  const nested: RepoChoice = { path: 'D:\\work\\app\\site', name: 'site', kind: 'repo', root: 'D:\\work\\app\\site' }
  const linked: RepoChoice = { path: 'site/.agents/worktrees/x', name: 'x', kind: 'worktree', root: '/hub/site/.agents/worktrees/x', branch: 'feat/x' }
  const plainExternal: RepoChoice = { path: '../old', name: 'old', kind: 'external', root: '/old' }

  expect(repoGroupOf(session), "the session's own checkout is the root its list is computed from").toBe('roots')
  expect(repoGroupOf(project)).toBe('roots')
  expect(repoGroupOf(workspaceFile), 'the workspace file declares its folders the way a project declares its roots').toBe('roots')
  expect(repoGroupOf(anchored), 'and the anchored root keeps its section when it stops carrying the tag').toBe('roots')
  expect(repoGroupOf(nested), 'a repository inside a root is not a root').toBe('checkouts')
  expect(repoGroupOf(linked), 'nor is a checkout of one').toBe('checkouts')
  expect(repoGroupOf(plainExternal), 'a host older than the provenance field leaves its roots where they were').toBe('checkouts')
})

it('the two surfaces name a section the same way', () => {
  const t = (key: keyof typeof en): string => en[key]
  expect(repoGroupTitle('roots', t)).toBe(en['repos.group.roots'])
  expect(repoGroupTitle('checkouts', t)).toBe(en['repos.group.checkouts'])
})

it('a family row groups with the repository it belongs to, not with this checkout', () => {
  // A nested repository can hold flow worktrees, and an external root can too.
  // Both arrive as `nested` rows with an anchor; grouping them by wire kind
  // would put them under "this checkout's worktrees" while their repository sits
  // under "other repositories" (ADR-0035).
  const rows = repoChoices([
    { path: '', name: 'hub', kind: 'workspace', root: '/hub' },
    { path: 'lib-a', name: 'lib-a', kind: 'nested', root: '/hub/lib-a', role: 'repo' },
    { path: 'lib-a/.agents/worktrees/feature/x', name: 'feature/x', kind: 'nested', root: '/hub/lib-a/.agents/worktrees/feature/x', role: 'linked', branch: 'feature/x', anchorPath: 'lib-a' },
    { path: '../proj', name: 'proj', kind: 'external', root: '/proj', role: 'repo' },
    { path: '../proj/.agents/worktrees/feature/y', name: 'feature/y', kind: 'nested', root: '/proj/.agents/worktrees/feature/y', role: 'linked', branch: 'feature/y', anchorPath: '../proj' },
  ])
  expect(rows.map(r => r.kind)).toEqual(['workspace', 'repo', 'repo', 'external', 'external'])
  const groups = repoGroups(rows)
  expect(groups.map(g => g.key)).toEqual(['roots', 'checkouts'])
  expect(groups[1]!.items.map(r => r.path), 'each family stays next to its repository').toEqual(['lib-a', 'lib-a/.agents/worktrees/feature/x', '../proj', '../proj/.agents/worktrees/feature/y'])
  // A row whose anchor is this checkout is still its own worktree.
  const own = repoChoices([
    { path: '', name: 'repo', kind: 'workspace', root: '/r', role: 'main' },
    { path: '.agents/worktrees/feat/z', name: 'z', kind: 'nested', root: '/r/.agents/worktrees/feat/z', role: 'linked', anchorPath: '' },
  ])
  expect(own.map(r => r.kind)).toEqual(['workspace', 'worktree'])
})

it('labels drop the path when it is the basename and keep it otherwise', () => {
  expect(repoLabel(choiceOf('site', 'site'))).toBe('site')
  expect(repoLabel(choiceOf('apps/web', 'web'))).toBe('web (apps/web)')
  expect(repoLabel(choiceOf('', 'workspace', 'workspace'))).toBe('workspace')
})

it('a row addressed by its absolute root is labelled by its basename', () => {
  // The absolute path is on the detail line already; printing it in the label
  // too would push the name out of a column that has room for the name alone.
  expect(repoLabel({ ...choiceOf('\\\\10.10.30.6\\work\\app', 'app'), root: '\\\\10.10.30.6\\work\\app' })).toBe('app')
  expect(repoLabel({ ...choiceOf('D:\\work\\app', 'app'), root: 'D:\\work\\app' })).toBe('app')
  // The configuration's own name still wins, as it does for every other row.
  expect(repoLabel({ ...choiceOf('D:\\work\\app', 'app'), root: 'D:\\work\\app', label: 'baseline' }), 'the project title names its primary root').toBe('baseline')
  const project: RepoChoice = { path: 'D:\\work\\app', name: 'app', kind: 'external', root: 'D:\\work\\app', certifiedBy: 'project' }
  expect(filesRootRows('/w', [project], null).map(row => row.selector), 'and the browser menu offers the same row').toEqual(['', 'D:\\work\\app'])
})

it('the detail line is the relative path, on every row but the workspace itself', () => {
  expect(repoDetail(choiceOf('apps/web', 'web'))).toBe('apps/web')
  expect(repoDetail(choiceOf('alpha', 'alpha')), 'a first-level directory states its path beside its name').toBe('alpha')
  expect(repoDetail(choiceOf('', 'workspace', 'workspace'))).toBe('')
})

it('a linked worktree leads with its branch and states its whole path beneath', () => {
  const wt: RepoChoice = { path: '.agents/worktrees/review/pr-85', name: 'pr-85', kind: 'worktree', root: '/r', role: 'linked', branch: 'review/pr-85' }
  expect(repoLabel(wt), 'the branch is what the reader looks for; the directory is the same name flattened').toBe('review/pr-85')
  expect(repoDetail(wt), 'and the branch cannot reconstruct where the checkout lives').toBe('.agents/worktrees/review/pr-85')
  expect(repoBranchChip(repoLabel(wt), wt.branch), 'so the chip has nothing left to say').toBe(null)
  // A session that moved into a linked worktree lists its own cwd as
  // `kind: 'workspace'` with `role: 'linked'`: same branch name, no path.
  const own: RepoChoice = { path: '', name: 'fix-icode-review', kind: 'workspace', root: '/r/.agents/worktrees/fix-icode-review', role: 'linked', branch: 'fix/icode-review' }
  expect(repoLabel(own), 'the checkout in use is named by its branch too').toBe('fix/icode-review')
  expect(repoDetail(own), 'the workspace row states no path').toBe('')
})

it('a worktree with no branch keeps its directory, and the main checkout its repository name', () => {
  const base: RepoChoice = { path: '.agents/worktrees/a', name: 'a', kind: 'worktree', root: '/a' }
  expect(repoLabel({ ...base, role: 'linked', branch: null }), 'a detached HEAD has no branch to print').toBe('a')
  expect(repoLabel({ ...base, role: 'linked' }), 'an unreported branch keeps the directory').toBe('a')
  expect(repoLabel({ ...base, role: 'linked', branch: '' }), 'an empty branch claims nothing').toBe('a')
  expect(repoLabel({ ...base, role: 'main', branch: 'main' }), 'the main checkout is the repository, not a branch of it').toBe('a')
  expect(repoLabel({ ...base, role: 'linked', branch: 'feat/a', label: 'Sidebar' }), "the workspace file's name still wins").toBe('Sidebar')
})

it('a live branch renames the checkout it was sampled in, and only that one', () => {
  const choices = repoChoices([
    { path: '', root: '/r/.agents/worktrees/feat/a', name: 'a', kind: 'workspace', role: 'linked', branch: 'feat/a' },
    { path: 'wts/b', root: '/r/.agents/worktrees/feat/b', name: 'b', kind: 'nested', role: 'linked', branch: 'feat/b' },
    { path: 'site', root: '/r/site', name: 'site', kind: 'nested', role: 'repo' },
  ])
  const live = repoChoicesWithBranch(choices, '/r/.agents/worktrees/feat/a', 'feat/next')
  // The three places that name the checked row read the same field: the row
  // label, the chip's dedupe and the collapsed head's label.
  expect(live[0]!.branch, 'the checked row takes the live HEAD').toBe('feat/next')
  expect(repoRowName(live[0]!)).toBe('feat/next')
  expect(repoLabel(live[0]!), 'the collapsed head reads the same label').toBe('feat/next')
  expect(repoBranchChip(repoLabel(live[0]!), live[0]!.branch), 'and the chip has nothing stale to add').toBe(null)
  expect(live[1], 'another checkout keeps the branch its scan reported').toBe(choices[1])
  expect(live[2], 'a repository nobody sampled is untouched').toBe(choices[2])
  // Roots, not request tags, identify a checkout: the matched row is the one
  // whose absolute root the sample was taken in.
  const other = repoChoicesWithBranch(choices, '/r/.agents/worktrees/feat/b', 'feat/moved')
  expect(other[0], 'the first checkout keeps its scan value').toBe(choices[0])
  expect(other[1]!.branch).toBe('feat/moved')
})

it('a live detached HEAD drops the branch name; no sample changes nothing', () => {
  const own = repoChoices([{
    path: '', name: 'sidebar', kind: 'workspace', role: 'linked', branch: 'feat/sidebar', root: '/r/wt',
  }])[0]!
  const detached = repoChoicesWithBranch([own], '/r/wt', null)
  expect(detached[0]!.branch, 'detached is a state, not an absence').toBe(null)
  expect(repoRowName(detached[0]!), 'with no branch the directory names the row').toBe('sidebar')
  expect(repoBranchChip(repoLabel(detached[0]!), detached[0]!.branch), 'a detached HEAD never prints a branch name where the row renders it').toBe(null)
  // A switch in flight has no live sample; an older host reports no branch:
  // neither may rewrite a row.
  const rows = [own]
  expect(repoChoicesWithBranch(rows, null, 'feat/next'), 'no live sample returns the list as-is').toBe(rows)
  expect(repoChoicesWithBranch(rows, '/r/wt', undefined), 'an unreported branch claims nothing').toBe(rows)
  expect(repoChoicesWithBranch(rows, '', 'feat/next'), 'an unknown checkout root is no anchor').toBe(rows)
})

it('the branch chip claims only a branch the label does not already state', () => {
  expect(repoBranchChip('feat-issue161-repo-search', 'feat-issue161-repo-search'), 'a directory that is its own branch prints the name once').toBe(null)
  expect(repoBranchChip('sidebar', 'feat/sidebar'), 'a branch the name cannot guess still earns the chip').toBe('feat/sidebar')
  expect(repoBranchChip('fixture-repo', 'main'), 'so does a workspace checkout whose HEAD differs from its name').toBe('main')
  expect(repoBranchChip('anything', undefined), 'an unknown branch claims nothing').toBe(null)
  expect(repoBranchChip('anything', null), 'a detached HEAD is stated by its own chip, never this one').toBe(null)
})

it('sections split the roots from the checkouts under them; a single one stays alone', () => {
  const session: RepoChoice = { path: '', name: 'repo', kind: 'workspace', root: '/r' }
  const project: RepoChoice = { path: '../app', name: 'app', kind: 'external', root: '/a', certifiedBy: 'project' }
  const wt: RepoChoice = { path: 'wts/a', name: 'a', kind: 'worktree', root: '/w/a', branch: 'a' }
  const nested: RepoChoice = { path: 'site', name: 'site', kind: 'repo', root: '/s' }

  const one = repoGroups([session, project, nested])
  expect(one.map(g => g.key), 'the roots lead, what they carry follows').toEqual(['roots', 'checkouts'])
  expect(one.map(g => g.items.length)).toEqual([2, 1])
  expect(one[1]!.selectable).toBe(1)

  const rootsOnly = repoGroups([session, project])
  expect(rootsOnly.length, 'roots alone earn no header').toBe(1)
  expect(rootsOnly[0]!.key).toBe('roots')

  const checkoutsOnly = repoGroups([wt, nested])
  expect(checkoutsOnly.length, 'so does a root that carries nothing to separate').toBe(1)
  expect(checkoutsOnly[0]!.key).toBe('checkouts')
  expect(repoGroups([]).length).toBe(0)
})

it('disabled rows count in the section but not as selectable', () => {
  const rows: RepoChoice[] = [
    { path: '', name: 'repo', kind: 'workspace', root: '/r' },
    { path: 'wt/out', name: 'out', kind: 'worktree', root: '/o', disabled: 'outside' },
    { path: 'wt/gone', name: 'gone', kind: 'worktree', root: '/g', disabled: 'stale' },
    { path: '../copy', name: 'copy', kind: 'worktree', root: '/c', disabled: 'uncertified' },
  ]
  const groups = repoGroups(rows)
  expect(groups[1]!.items.length).toBe(3)
  expect(groups[1]!.selectable, 'the count badge must show both numbers').toBe(0)
  expect(repoDisabledKey(rows[1]!)).toBe('repos.disabled.outside')
  expect(repoDisabledKey(rows[2]!)).toBe('repos.disabled.stale')
  // A record this repository does not own states that, not "outside the cwd":
  // the row is outside precisely because the certification check failed.
  expect(repoDisabledKey(rows[3]!)).toBe('repos.disabled.uncertified')
  expect(repoDisabledKey(rows[0]!), 'an ordinary row carries no reason').toBe(null)
})

it('the main checkout of a worktree session reads as family, not as a foreign repo', () => {
  // A session that moved into a linked worktree gets the main work tree as a
  // row with `role: 'main'`. It belongs to the same family, so it is labelled
  // by name with the relative path beneath — a `repo` kind would name it by
  // path like an unrelated repository instead.
  const choices = repoChoices([
    { path: '', root: '/r/.agents/worktrees/x', name: 'x', kind: 'workspace', role: 'linked', branch: 'feat/x' },
    { path: '../../../..', root: '/r', name: 'r', kind: 'nested', role: 'main', branch: 'main' },
  ])
  expect(choices.map(c => c.kind)).toEqual(['workspace', 'worktree'])
  const groups = repoGroups(choices)
  expect(groups.map(g => g.key), 'the session checkout is the root; the main work tree is a checkout of that family').toEqual(['roots', 'checkouts'])
  expect(groups[1]!.selectable, 'the main checkout outside the cwd is selectable').toBe(1)
  expect(repoLabel(choices[1]!), 'the name leads').toBe('r')
  expect(repoDetail(choices[1]!), 'and the relative path is the detail line').toBe('../../../..')
  expect(repoDisabledKey(choices[1]!), 'no reason to show').toBe(null)
})

it('the browse-root menu leads with the project root, then every checkout', () => {
  const rows = filesRootRows('/r', [
    { path: '', name: 'repo', kind: 'workspace', root: '/r' },
    { path: 'wts/a', name: 'a', kind: 'worktree', root: '/a', role: 'linked', branch: 'feat/a' },
    { path: 'site', name: 'site', kind: 'repo', root: '/s' },
  ], null)
  expect(rows.map(r => r.selector), 'the workspace row collapses into the project root').toEqual(['', 'wts/a', 'site'])
  expect(rows[0]!.kind).toBe('project')
  expect(rows[0]!.root).toBe('/r')
  expect(rows[0]!.active, 'following marks no root row — the follow row is the caller\'s').toBe(false)
  expect(rows[1]!.name, 'the branch names the root here too').toBe('feat/a')
  expect(rows[1]!.path, 'the grey line repeats the switcher\'s detail rule').toBe('wts/a')
  expect(rows[2]!.path, 'a first-level repository keeps its own path').toBe('site')
  expect(rows.map(r => r.section), 'and each row carries the section the switcher would put it in').toEqual(['roots', 'checkouts', 'checkouts'])
})

it('the browse-root menu splits its rows into the switcher\'s sections', () => {
  const rows = filesRootRows('/hub', [
    { path: '', name: 'hub', kind: 'workspace', root: '/hub' },
    { path: 'site', name: 'site', kind: 'repo', root: '/hub/site', role: 'repo' },
    { path: '..\\other', name: 'other', kind: 'external', root: 'C:\\other', role: 'repo', certifiedBy: 'project' },
  ], null)
  const groups = filesRootGroups(rows)
  expect(groups.map(g => g.key)).toEqual(['roots', 'checkouts'])
  expect(groups[0]!.rows.map(r => r.selector), 'the synthesised project row is a root').toEqual(['', '..\\other'])
  expect(groups[1]!.rows.map(r => r.selector)).toEqual(['site'])
  expect(filesRootGroups(rows.slice(1, 2)), 'checkouts alone carry no section header').toEqual([{ key: 'checkouts', rows: [rows[1]] }])
  expect(filesRootGroups([rows[0]!, rows[2]!]), 'nor do roots alone').toEqual([{ key: 'roots', rows: [rows[0], rows[2]] }])
  expect(filesRootGroups([]), 'and an empty menu has nothing to head').toEqual([])
})

it('the browse-root menu names an external root the way the switcher does', () => {
  // `folders[].name` is the name the user sees in their editor; two menus must
  // not show two different names for one root.
  const rows = filesRootRows('/hub', [
    { path: '', name: 'hub', kind: 'workspace', root: '/hub' },
    { path: '../service-a', name: 'service-a', kind: 'external', root: '/service-a', role: 'repo', label: 'API' },
    { path: '../service-b', name: 'service-b', kind: 'external', root: '/service-b', role: 'repo' },
  ], null)
  expect(rows[1]!.name, 'the workspace file\'s label wins here too').toBe('API')
  expect(rows[1]!.path, 'the selector stays on the grey line').toBe('../service-a')
  expect(rows[2]!.name, 'without a label the basename leads').toBe('service-b')
})

it('the browse-root menu marks the manual pick and keeps disabled rows listed', () => {
  const rows = filesRootRows('/p', [
    { path: '', name: 'p', kind: 'workspace', root: '/p' },
    { path: 'site', name: 'site', kind: 'repo', root: '/s' },
    { path: 'gone', name: 'gone', kind: 'repo', root: '/g', disabled: 'stale' },
  ], 'site')
  expect(rows[0]!.active, 'the project root is not the pick').toBe(false)
  expect(rows[1]!.active, 'the picked checkout is marked').toBe(true)
  expect(rows[2]!.disabled, 'disabled entries stay visible and marked').toBe('stale')
  expect(rows[2]!.active).toBe(false)

  const project = filesRootRows('/p', [], '')
  expect(project.length, 'a workspace without checkouts still offers the project root').toBe(1)
  expect(project[0]!.active, "'' is the project-root pick itself").toBe(true)
  expect(project[0]!.root).toBe('/p')
})

it('a browse-root pick that lands on a checkout drags Git along', () => {
  const entries = [
    { path: '', name: 'p', kind: 'workspace', root: '/p' },
    { path: 'site', name: 'site', kind: 'nested', root: '/p/site' },
    { path: 'gone', name: 'gone', kind: 'nested', root: '/p/gone', disabled: 'stale' },
  ]
  expect(gitRepoForFilesRoot('site', entries), 'a checkout root switches Git to it').toBe('site')
  expect(gitRepoForFilesRoot('', entries), 'a project root that is a checkout switches Git back to it').toBe('')
  expect(gitRepoForFilesRoot(null, entries), 'the follow row moves the browser, not Git').toBe(null)
  expect(gitRepoForFilesRoot('gone', entries), 'a disabled row cannot be switched to').toBe(null)
  expect(gitRepoForFilesRoot('elsewhere', entries), 'a root the list does not offer is no checkout').toBe(null)
  const nonGit = entries.slice(1)
  expect(gitRepoForFilesRoot('', nonGit), 'a project root that is no repository leaves Git where it is').toBe(null)
  expect(gitRepoForFilesRoot('site', nonGit)).toBe('site')
})

const tipText = (lines: readonly RepoTipLine[]): string => lines.map(line => line.text).join('\n')
const tipKinds = (lines: readonly RepoTipLine[]): readonly string[] => lines.map(line => line.kind)

it('the row hover tip stacks branch over absolute root, one per line', () => {
  const ws: RepoChoice = { path: '', name: 'fixture-repo', kind: 'workspace', root: '/r/wts/a', branch: 'main' }
  const lines = repoRowTip(ws, 'main', { detached: 'HEAD is detached', disabled: null })
  expect(tipText(lines)).toBe('main\n/r/wts/a')
  expect(tipKinds(lines), 'the path line is last so the renderer can rule above it').toEqual(['branch', 'path'])
  // A worktree's label *is* the branch; restating it on the tip is the same
  // duplication the chip refuses.
  const wt = repoChoices([{ path: 'wts/a', name: 'a', kind: 'nested', role: 'linked', branch: 'feat/x', root: '/r/wts/a' }])[0]!
  expect(tipText(repoRowTip(wt, 'feat/x', { detached: 'HEAD is detached', disabled: null })), 'the label already prints the branch').toBe('/r/wts/a')
})

it('the hover tip leads with the disabled reason when the row cannot be chosen', () => {
  const gone = repoChoices([{ path: 'gone', name: 'gone', kind: 'nested', root: '/r/gone', disabled: 'stale' }])[0]!
  const lines = repoRowTip(gone, 'old', { detached: 'HEAD is detached', disabled: 'directory is gone' })
  expect(tipText(lines), 'reason, then branch, then path').toBe('directory is gone\nold\n/r/gone')
  expect(tipKinds(lines), 'the reason keeps its own kind: it earns no branch icon').toEqual(['reason', 'branch', 'path'])
})

it('the hover tip states a detached HEAD as its own line and skips an unknown branch', () => {
  const entry: GitRepoEntry = { path: 'site', name: 'site', kind: 'nested', root: '/r/site' }
  const detached = repoChoices([{ ...entry, branch: null }])[0]!
  const lines = repoRowTip(detached, null, { detached: 'HEAD is detached', disabled: null })
  expect(tipText(lines)).toBe('HEAD is detached\n/r/site')
  expect(tipKinds(lines), 'a detached HEAD is still the branch line').toEqual(['branch', 'path'])
  const unsampled = repoChoices([entry])[0]!
  expect(tipText(repoRowTip(unsampled, undefined, { detached: 'HEAD is detached', disabled: null })), 'a foreign row nobody sampled claims no branch').toBe('/r/site')
  expect(tipText(repoRowTip(unsampled, '', { detached: 'HEAD is detached', disabled: null })), 'an empty branch is not a claim either').toBe('/r/site')
})

it('the hover tip falls back to the label when the checkout reports no root', () => {
  const ws: RepoChoice = { path: '', name: 'ws', root: '', kind: 'workspace' }
  const lines = repoRowTip(ws, 'main', { detached: 'HEAD is detached', disabled: null })
  expect(tipText(lines)).toBe('main\nws')
  expect(tipKinds(lines), 'the label sits on the path line').toEqual(['branch', 'path'])
})

// A files-only session opens its first sub-repository on its own. The rows are
// only evidence while the list is the current successful read: a scan in
// flight still shows the previous rows, and the one attempt per session is not
// repeated, so a pick made from stale rows would strand the session at its
// project root.
it('the automatic first pick reads a ready list and spends one attempt', () => {
  const rows = repoChoices([entry('', 'workspace', 'workspace'), entry('site', 'site', 'nested'), entry('api', 'api', 'nested')])
  expect(autoPickRepo(rows, true, false), 'the first selectable sub-repository').toBe('site')
  expect(autoPickRepo(rows, false, false), 'rows of a scan in flight are not evidence').toBe(null)
  expect(autoPickRepo(rows, true, true), 'a spent attempt is not retried from the same rows').toBe(null)
  expect(autoPickRepo(repoChoices([entry('', 'workspace', 'workspace')]), true, false), 'a root with no sub-repository has nothing to open').toBe(null)
})

it('the automatic first pick skips rows it cannot choose', () => {
  const rows = repoChoices([
    entry('', 'workspace', 'workspace'),
    { ...entry('gone', 'gone', 'nested'), disabled: 'stale' },
    entry('site', 'site', 'nested'),
  ])
  expect(autoPickRepo(rows, true, false), 'a stale row is not a landing spot').toBe('site')
})

it('one incomplete-list predicate guards partial workspace discovery and failed worktrees', () => {
  const rows = repoChoices([entry('site', 'site', 'nested')])
  const states: ReadonlyArray<GitRepoList['codeWorkspace']> = [undefined, { state: 'applied', roots: 0 }, { state: 'applied', roots: 1 }]
  for (const codeWorkspace of states) {
    const complete: RepoListReply = {
      kind: 'repo-list', repos: [], cwd: '/w', ...(codeWorkspace === undefined ? {} : { codeWorkspace }),
    }
    expect(repoListIncomplete(complete), 'old hosts and complete empty lists are authoritative').toBe(false)
    const failed: RepoListReply = { ...complete, worktrees: 'failed' }
    expect(repoListIncomplete(failed)).toBe(true)
  }
  const rootCounts: ReadonlyArray<number | undefined> = [0, 1, undefined]
  for (const roots of rootCounts) {
    const partial: RepoListReply = {
      kind: 'repo-list', repos: [], cwd: '/w', worktrees: 'ok',
      codeWorkspace: { state: 'applied', ...(roots === undefined ? {} : { roots }), partial: true },
    }
    expect(repoListIncomplete(partial), 'partial is independent of root count').toBe(true)
    expect(autoPickRepo(rows, !repoListIncomplete(partial), false), 'unanswered folders cannot trigger an automatic selection').toBe(null)
  }
  expect(repoListIncomplete(null)).toBe(false)
  expect(repoListIncomplete(undefined)).toBe(false)
})

it('a truncated list keeps picks but does not read as a failed probe', () => {
  const failed: GitRepoList = { cwd: '/w', repos: [], worktrees: 'failed' }
  const truncated: GitRepoList = { cwd: '/w', repos: [], worktrees: 'ok', worktreesTruncated: true }
  const rootsTruncated: GitRepoList = { cwd: '/w', repos: [], worktrees: 'ok', rootsTruncated: true }
  const partial: GitRepoList = { cwd: '/w', repos: [], codeWorkspace: { state: 'applied', roots: 1, partial: true } }
  const complete: GitRepoList = { cwd: '/w', repos: [] }
  // "There may be more rows" is one answer for the pick repair: a remembered
  // selector missing here is not proof it is gone. The project's configured
  // roots have their own ceiling and it means the same thing.
  for (const list of [failed, truncated, rootsTruncated, partial]) {
    expect(repoListIncomplete(list), JSON.stringify(list)).toBe(true)
  }
  expect(repoListIncomplete(complete)).toBe(false)
  // Following the session's checkout and the first-mount auto-pick ask a
  // different question: did the probe fail? A list cut at its row ceiling still
  // names the rows it carries, so it must not silently switch those off.
  expect(repoProbeFailed(failed)).toBe(true)
  expect(repoProbeFailed(partial)).toBe(true)
  expect(repoProbeFailed(truncated)).toBe(false)
  expect(repoProbeFailed(rootsTruncated), 'a ceiling is not a failed probe either').toBe(false)
  expect(repoProbeFailed(complete)).toBe(false)
  expect(repoListIncomplete(null)).toBe(false)
  expect(repoProbeFailed(undefined)).toBe(false)
})

it('carries the configuration that certified an external row, for display', () => {
  const rows = repoChoices([
    { path: '../api', name: 'api', kind: 'external', root: '/w/api', certifiedBy: 'project' },
    { path: '../ui', name: 'ui', kind: 'external', root: '/w/ui', certifiedBy: 'code-workspace' },
    // An older host sends no provenance: the row stays a plain external root.
    { path: '../old', name: 'old', kind: 'external', root: '/w/old' },
  ])
  expect(rows.map(row => row.certifiedBy)).toEqual(['project', 'code-workspace', undefined])
  expect(rows.map(row => row.kind), 'provenance is display only and does not move a row').toEqual(['external', 'external', 'external'])
})
