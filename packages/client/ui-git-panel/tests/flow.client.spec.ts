/**
 * Git Flow's pure decisions: which flow a branch belongs to, which long-lived
 * branch it starts on and lands in, which menu entries are offered, and the
 * default tag a finished release / hotfix proposes. No renderer involved.
 */
import { expect, it } from 'vitest'

import {
  detectFlowBranch, flowBranchName, defaultTagName, flowBases, flowMainlines, finishTarget, finishTargets, startBase,
  flowMenuItems, nextFlowVersion, parseFlowVersion, flowLane, startFlowPreview, finishFlowPreview,
  flowPreviewChain, flowPreviewRemotes, flowWorktreePath, flowRepoContext, FLOW_WORKTREE_POOL,
} from '../src/client/testkit.ts'
import type { GitRepoEntry } from '../src/client/types.ts'
import type { FlowPreviewOp } from '../src/client/flow.ts'

const BRANCHES = ['main', 'develop', 'feature/login', 'release/1.2.0']

it('a branch belongs to a flow by its prefix', () => {
  expect(detectFlowBranch('feature/login')).toEqual({ kind: 'feature', name: 'login' })
  expect(detectFlowBranch('hotfix/1.2.1')).toEqual({ kind: 'hotfix', name: '1.2.1' })
  expect(detectFlowBranch('release/1.2.0')).toEqual({ kind: 'release', name: '1.2.0' })
})

it('plain and prefix-only names belong to no flow', () => {
  expect(detectFlowBranch(null)).toBe(null)
  expect(detectFlowBranch('main')).toBe(null)
  expect(detectFlowBranch('feature/')).toBe(null)
  expect(detectFlowBranch('feat/login')).toBe(null)
})

it('a flow name is folded into its full branch', () => {
  expect(flowBranchName('feature', 'login')).toBe('feature/login')
  expect(flowBranchName('hotfix', ' 1.2.1 ')).toBe('hotfix/1.2.1')
})

it('unsafe names are refused before they reach the wire', () => {
  for (const bad of ['', '   ', 'a b', 'a..b', '-x', '/x', 'x/', 'x.lock', 'a:b', 'a?b', 'a*b', 'a[b', 'a\\b', 'a@{b']) {
    expect(flowBranchName('feature', bad), `must refuse ${JSON.stringify(bad)}`).toBe(null)
  }
  expect(flowBranchName('feature', '修复/登录')).toBe('feature/修复/登录')
})

it('bases resolve main, master and develop', () => {
  expect(flowBases(['main', 'develop'], null)).toEqual({ develop: 'develop', main: 'main' })
  expect(flowBases(['master', 'develop'], null)).toEqual({ develop: 'develop', main: 'master' })
  expect(flowBases(['trunk'], 'trunk')).toEqual({ develop: null, main: 'trunk' })
  expect(flowBases(['main'], null)).toEqual({ develop: null, main: 'main' })
  expect(flowBases([], null)).toEqual({ develop: null, main: null })
})

it('the host default decides between main and master when both exist', () => {
  expect(flowBases(['main', 'master'], 'master')).toEqual({ develop: null, main: 'master' })
  expect(flowBases(['main', 'master'], 'main')).toEqual({ develop: null, main: 'main' })
  expect(flowBases(['main', 'master'], null), 'main first without a default').toEqual({ develop: null, main: 'main' })
})

it('every main-line branch present can start a hotfix', () => {
  expect(flowMainlines(['main', 'master', 'develop'], 'main')).toEqual(['main', 'master'])
  expect(flowMainlines(['master', 'develop'], 'master')).toEqual(['master'])
  expect(flowMainlines(['trunk', 'develop'], 'trunk'), 'a non-standard default is a main line too').toEqual(['trunk'])
  expect(flowMainlines(['develop'], null)).toEqual([])
})

it('a feature starts on develop, or on main when develop is not created yet', () => {
  expect(startBase('feature', { develop: 'develop', main: 'main' })).toBe('develop')
  expect(startBase('feature', { develop: null, main: 'main' })).toBe('main')
  expect(startBase('feature', { develop: null, main: null })).toBe(null)
  expect(startBase('release', { develop: null, main: 'main' })).toBe(null)
  expect(startBase('hotfix', { develop: 'develop', main: 'main' })).toBe('main')
})

it('a release and a hotfix land on the main line, a feature on develop', () => {
  expect(finishTarget('hotfix', { develop: 'develop', main: 'main' })).toBe('main')
  expect(finishTarget('feature', { develop: 'develop', main: 'main' })).toBe('develop')
  expect(finishTarget('release', { develop: 'develop', main: 'main' })).toBe('main')
  expect(finishTarget('feature', { develop: null, main: 'main' })).toBe(null)
})

it('only a hotfix chooses its target among the main lines', () => {
  const both = ['main', 'master']
  expect(finishTargets('feature', { develop: 'develop', main: 'main' }, both)).toEqual({
    options: ['develop'], selected: 'develop', editable: false, backMerge: [],
  })
  expect(finishTargets('release', { develop: 'develop', main: 'main' }, both)).toEqual({
    options: ['main'], selected: 'main', editable: false, backMerge: ['develop'],
  })
  // The remote's default line is preselected, and both stay selectable.
  expect(finishTargets('hotfix', { develop: 'develop', main: 'master' }, both)).toEqual({
    options: ['main', 'master'], selected: 'master', editable: true, backMerge: ['develop'],
  })
  expect(finishTargets('hotfix', { develop: 'develop', main: 'main' }, both)).toEqual({
    options: ['main', 'master'], selected: 'main', editable: true, backMerge: ['develop'],
  })
})

it('a lone main line is still shown for a hotfix, but it is no choice', () => {
  expect(finishTargets('hotfix', { develop: 'develop', main: 'main' }, ['main'])).toEqual({
    options: ['main'], selected: 'main', editable: false, backMerge: ['develop'],
  })
  expect(finishTargets('hotfix', { develop: 'develop', main: null }, [])).toBe(null)
  expect(finishTargets('release', { develop: null, main: 'main' }, ['main']), 'a release needs develop to merge back into').toBe(null)
})

it('finish entries exist only on the matching current branch', () => {
  const onFeature = flowMenuItems({ current: 'feature/login', local: BRANCHES, defaultBranch: 'main' })
  const byId = Object.fromEntries(onFeature.map(item => [item.id, item.disabled]))
  expect(byId['finish-feature']).toBe(false)
  expect(byId['finish-hotfix']).toBe(true)
  expect(byId['finish-release']).toBe(true)
  expect(byId['start-feature']).toBe(false)
  expect(byId['integrate-develop']).toBe(false)

  const onHotfix = Object.fromEntries(flowMenuItems({ current: 'hotfix/1.2.1', local: [...BRANCHES, 'hotfix/1.2.1'], defaultBranch: 'main' }).map(item => [item.id, item.disabled]))
  expect(onHotfix['finish-hotfix']).toBe(false)
  expect(onHotfix['finish-feature']).toBe(true)

  const onRelease = Object.fromEntries(flowMenuItems({ current: 'release/1.2.0', local: BRANCHES, defaultBranch: 'main' }).map(item => [item.id, item.disabled]))
  expect(onRelease['finish-release']).toBe(false)
})

it('the menu groups the three flows and separates them', () => {
  const items = flowMenuItems({ current: 'main', local: BRANCHES, defaultBranch: 'main' })
  expect(items.map(item => item.id)).toEqual([
    'start-feature', 'integrate-develop', 'finish-feature',
    'start-hotfix', 'finish-hotfix',
    'start-release', 'finish-release',
  ])
  expect(items.map(item => item.group)).toEqual([0, 0, 0, 1, 1, 2, 2])
})

it('integrate is offered only while a feature branch is checked out', () => {
  for (const current of ['main', 'develop', 'release/1.2.0', 'hotfix/1.2.1', null]) {
    const items = Object.fromEntries(flowMenuItems({ current, local: BRANCHES, defaultBranch: 'main' }).map(item => [item.id, item.disabled]))
    expect(items['integrate-develop'], `current=${current}`).toBe(true)
  }
  const onFeature = Object.fromEntries(flowMenuItems({ current: 'feature/login', local: BRANCHES, defaultBranch: 'main' }).map(item => [item.id, item.disabled]))
  expect(onFeature['integrate-develop']).toBe(false)
})

it('busy disables every entry', () => {
  const items = flowMenuItems({ current: 'feature/login', local: BRANCHES, defaultBranch: 'main', busy: true })
  expect(items.every(item => item.disabled)).toBeTruthy()
})

it('without develop, feature start still works but release and integrate do not', () => {
  const items = Object.fromEntries(flowMenuItems({ current: 'main', local: ['main'], defaultBranch: 'main' }).map(item => [item.id, item.disabled]))
  expect(items['start-feature']).toBe(false)
  expect(items['start-release']).toBe(true)
  expect(items['integrate-develop']).toBe(true)
})

it('release and hotfix propose their branch suffix as the tag', () => {
  expect(defaultTagName('release/1.2.0')).toBe('1.2.0')
  expect(defaultTagName('hotfix/1.2.1')).toBe('1.2.1')
  expect(defaultTagName('feature/login')).toBe('login')
})

it('a version tag is parsed with its v and padded parts', () => {
  expect(parseFlowVersion('v1.4.2')).toEqual({ prefix: 'v', major: 1, minor: 4, patch: 2 })
  expect(parseFlowVersion('2')).toEqual({ prefix: '', major: 2, minor: 0, patch: 0 })
  expect(parseFlowVersion('v2.1')).toEqual({ prefix: 'v', major: 2, minor: 1, patch: 0 })
  expect(parseFlowVersion('v1.2.3-rc.1')).toEqual({ prefix: 'v', major: 1, minor: 2, patch: 3 })
  expect(parseFlowVersion('latest')).toBe(null)
  expect(parseFlowVersion('release-1.2.3')).toBe(null)
})

it('a release bumps the minor and zeroes the patch, keeping the v', () => {
  expect(nextFlowVersion('release', ['v1.4.2'])).toBe('v1.5.0')
  expect(nextFlowVersion('release', ['1.4.2'])).toBe('1.5.0')
  expect(nextFlowVersion('release', ['V0.9.9', 'V1.0.0'])).toBe('V1.1.0')
})

it('a hotfix bumps the patch', () => {
  expect(nextFlowVersion('hotfix', ['v1.4.2'])).toBe('v1.4.3')
  expect(nextFlowVersion('hotfix', ['V2'])).toBe('V2.0.1')
})

it('the highest version wins numerically, not by tag order', () => {
  expect(nextFlowVersion('hotfix', ['v1.2.9', 'v1.2.10'])).toBe('v1.2.11')
  expect(nextFlowVersion('release', ['v1.0.0', 'v0.9.9'])).toBe('v1.1.0')
})

it('no version tag means no suggestion', () => {
  expect(nextFlowVersion('release', [])).toBe(null)
  expect(nextFlowVersion('release', ['latest', 'build-7'])).toBe(null)
  expect(nextFlowVersion('hotfix', ['v1.2.3-rc.1'])).toBe('v1.2.4')
})

it('preview nodes take their lane from the branch name', () => {
  expect(flowLane('main')).toBe('main')
  expect(flowLane('master')).toBe('main')
  expect(flowLane('develop')).toBe('develop')
  expect(flowLane('feature/login')).toBe('feature')
  expect(flowLane('release/1.2.0')).toBe('release')
  expect(flowLane('hotfix/1.2.1')).toBe('hotfix')
  expect(flowLane('trunk'), 'a custom base stays neutral').toBe('other')
  expect(flowLane('feature/'), 'a prefix alone is not a flow branch').toBe('other')
})

it('a start preview branches off the base and checks the new branch out', () => {
  expect(startFlowPreview({ flow: 'feature', branch: 'feature/login', base: 'develop', hasDevelop: true })).toEqual({
    createsDevelop: false,
    routes: [{
      from: { name: 'develop', lane: 'develop', state: 'existing' },
      to: { name: 'feature/login', lane: 'feature', state: 'created' },
      action: 'checkout',
    }],
    ops: [],
  })
})

it('a start preview draws the pushed branch under the new local branch', () => {
  const preview = startFlowPreview({
    flow: 'release', branch: 'release/1.3.0', base: 'develop', hasDevelop: true,
    pushRefs: ['origin/release/1.3.0'],
  })
  expect(preview.ops).toEqual([{ kind: 'push', refs: ['origin/release/1.3.0'] }])
  expect(flowPreviewRemotes(preview.ops, 'origin')).toEqual([
    { ref: 'origin/release/1.3.0', branch: 'release/1.3.0', deleted: false },
  ])
})

it('the first feature preview creates develop before the branch', () => {
  expect(startFlowPreview({ flow: 'feature', branch: 'feature/login', base: 'main', hasDevelop: false })).toEqual({
    createsDevelop: true,
    routes: [
      {
        from: { name: 'main', lane: 'main', state: 'existing' },
        to: { name: 'develop', lane: 'develop', state: 'created' },
        action: null,
      },
      {
        from: { name: 'develop', lane: 'develop', state: 'existing' },
        to: { name: 'feature/login', lane: 'feature', state: 'created' },
        action: 'checkout',
      },
    ],
    ops: [],
  })
})

it('a release finish previews the tag, the back-merge and the cleanup', () => {
  expect(finishFlowPreview({
    flow: 'release', branch: 'release/1.2.0', target: 'main', backMerge: ['develop'],
    strategy: 'merge', tag: '1.2.0', deleteBranch: true, deleteRemote: true,
    pushRefs: ['origin/main', 'origin/develop'], remoteName: 'origin',
  })).toEqual({
    createsDevelop: false,
    routes: [
      {
        from: { name: 'release/1.2.0', lane: 'release', state: 'deleted' },
        to: { name: 'main', lane: 'main', state: 'existing' },
        action: 'merge',
        tag: '1.2.0',
      },
      {
        from: { name: 'main', lane: 'main', state: 'existing' },
        to: { name: 'develop', lane: 'develop', state: 'existing' },
        action: 'backMerge',
      },
    ],
    ops: [{ kind: 'delete' }, { kind: 'deleteRemote', branch: 'release/1.2.0', refs: ['origin/release/1.2.0'] }, { kind: 'push', refs: ['origin/main', 'origin/develop'] }],
  })
})

it('a kept branch stays solid and drops the delete op', () => {
  const preview = finishFlowPreview({
    flow: 'feature', branch: 'feature/login', target: 'develop', backMerge: [],
    strategy: 'squash', tag: '', deleteBranch: false, deleteRemote: false, pushRefs: null,
  })
  expect(preview.routes[0]!.from.state).toBe('existing')
  expect(preview.routes[0]!.action).toBe('squash')
  expect(preview.routes[0]!.tag).toBe(undefined)
  expect(preview.ops).toEqual([])
})

it('a feature finish chains the release start after develop', () => {
  const preview = finishFlowPreview({
    flow: 'feature', branch: 'feature/login', target: 'develop', backMerge: [],
    strategy: 'merge', tag: '', deleteBranch: true, deleteRemote: false,
    pushRefs: ['origin/develop', 'origin/release/1.4.0'], startRelease: 'release/1.4.0',
  })
  expect(preview.routes.map(route => route.to)).toEqual([
    { name: 'develop', lane: 'develop', state: 'existing' },
    { name: 'release/1.4.0', lane: 'release', state: 'created' },
  ])
  expect(preview.routes[1]!.action).toBe('checkout')
  expect(flowPreviewChain(preview.routes).map(node => node.name)).toEqual(['feature/login', 'develop', 'release/1.4.0'])
})

it('a squashed delete is previewed as forced', () => {
  const preview = finishFlowPreview({
    flow: 'feature', branch: 'feature/login', target: 'develop', backMerge: [],
    strategy: 'squash', tag: '', deleteBranch: true, deleteRemote: false,
    pushRefs: ['origin/develop'], forceDelete: true,
  })
  expect(preview.ops).toEqual([{ kind: 'delete', force: true }, { kind: 'push', refs: ['origin/develop'] }])
})

it('the chain joins the edges into one left-to-right branch list', () => {
  const preview = finishFlowPreview({
    flow: 'release', branch: 'release/1.2.0', target: 'main', backMerge: ['develop'],
    strategy: 'merge', tag: '1.2.0', deleteBranch: true, deleteRemote: false,
    pushRefs: null, remoteName: 'origin',
  })
  expect(flowPreviewChain(preview.routes).map(node => node.name)).toEqual(['release/1.2.0', 'main', 'develop'])
  // The first edge starts the chain; each target is appended once.
  expect(flowPreviewChain([]).length).toBe(0)
})

it('remote deletion preview uses the configured upstream ref', () => {
  const preview = finishFlowPreview({
    flow: 'feature', branch: 'feature/x', target: 'develop', backMerge: [],
    strategy: 'merge', tag: '', deleteBranch: true, deleteRemote: true,
    pushRefs: null, remoteName: 'origin', remoteDeleteRef: 'refs/remotes/origin/review/x',
  })
  expect(preview.ops).toEqual([
    { kind: 'delete' },
    { kind: 'deleteRemote', branch: 'feature/x', refs: ['origin/review/x'] },
  ])
})

it('remote branches sit under their local branch, split on the full remote name', () => {
  const ops: FlowPreviewOp[] = [
    { kind: 'push', refs: ['up/stream/main', 'up/stream/develop'] },
    { kind: 'deleteRemote', refs: ['up/stream/release/1.2.0'] },
  ]
  expect(flowPreviewRemotes(ops, 'up/stream')).toEqual([
    { ref: 'up/stream/main', branch: 'main', deleted: false },
    { ref: 'up/stream/develop', branch: 'develop', deleted: false },
    { ref: 'up/stream/release/1.2.0', branch: 'release/1.2.0', deleted: true },
  ])
  expect(flowPreviewRemotes(ops, null)).toEqual([])
  // A ref from another remote is not drawn under our branches.
  expect(flowPreviewRemotes([{ kind: 'push', refs: ['origin/main'] }], 'up')).toEqual([])
})

it('a worktree start resolves the branch name verbatim under the pool', () => {
  // The same mapping dsh's worktree service uses, so the directory the dialog
  // promises is the one `enter_worktree` looks up: the branch name is a
  // relative path, never flattened or rewritten.
  expect(FLOW_WORKTREE_POOL).toBe('.agents/worktrees')
  expect(flowWorktreePath('feature/login')).toBe('.agents/worktrees/feature/login')
  expect(flowWorktreePath('hotfix/1.2.1')).toBe('.agents/worktrees/hotfix/1.2.1')
  expect(flowWorktreePath('release/1.2.0')).toBe('.agents/worktrees/release/1.2.0')
  // A segment that is empty or walks the tree cannot become a directory: the
  // dialog then shows no directory instead of one the host would refuse.
  expect(flowWorktreePath('feature/./x')).toBe(null)
  expect(flowWorktreePath('feature//x')).toBe(null)
  expect(flowWorktreePath('feature/../x')).toBe(null)
  // A session that can reach several repositories spells the pool with the
  // repository in front; an empty base is the cwd's own repository and adds
  // nothing (ADR-0035).
  expect(flowWorktreePath('feature/login', 'proj-a')).toBe('proj-a/.agents/worktrees/feature/login')
  expect(flowWorktreePath('feature/login', '')).toBe('.agents/worktrees/feature/login')
  expect(flowWorktreePath('feature/login', null)).toBe('.agents/worktrees/feature/login')
  expect(flowWorktreePath('feature/../x', 'proj-a')).toBe(null)
})

it('a flow start names the repository its pool belongs to, and spells the path from it', () => {
  const rows: GitRepoEntry[] = [
    // The cwd's own repository; the anchor row is the primary, so the pool is
    // addressed relative to the cwd.
    { path: '', root: '/w/repo', name: 'repo', kind: 'workspace', role: 'main', primaryRoot: '/w/repo' },
    // A nested repository whose worktree family is listed under it. Its primary
    // is itself, which the host names for a row it read records for.
    { path: 'lib-a', root: '/w/lib-a', name: 'dir-a', kind: 'nested', role: 'repo', primaryRoot: '/w/lib-a' },
    { path: 'lib-a/.agents/worktrees/feature/x', root: '/w/lib-a/.agents/worktrees/feature/x', name: 'feature/x', kind: 'nested', role: 'linked', branch: 'feature/x', anchorPath: 'lib-a', primaryRoot: '/w/lib-a' },
    // An external root: its selector is the workspace-file path.
    { path: '../projects/ext', root: '/p/ext', name: 'ext-dir', kind: 'external', role: 'repo', label: 'API', primaryRoot: '/p/ext' },
    // A linked worktree is its repository's row, but not its primary: the pool
    // sits elsewhere, so the prefix is that primary's path.
    { path: '', root: '/w/repo/.agents/worktrees/feature/y', name: 'feature/y', kind: 'workspace', role: 'linked', branch: 'feature/y', primaryRoot: '/w/repo' },
  ]
  expect(flowRepoContext(rows, ''), 'the cwd repository addresses the pool directly').toEqual({ name: 'repo', poolBase: '' })
  expect(flowRepoContext(rows, 'lib-a'), 'a nested repository is named by its directory and reached by its selector').toEqual({ name: 'dir-a', poolBase: 'lib-a' })
  expect(flowRepoContext(rows, 'lib-a/.agents/worktrees/feature/x'), 'a family row names its anchor, not its own branch').toEqual({ name: 'dir-a', poolBase: 'lib-a' })
  expect(flowRepoContext(rows, '../projects/ext'), 'an external root is named by its workspace label and spelled by its selector').toEqual({ name: 'API', poolBase: '../projects/ext' })
  expect(flowRepoContext(rows, 'nope'), 'a row the list does not carry says nothing').toBe(null)
  // An older host (or a family read that failed) reports no primary. An anchor
  // whose own directory might be a linked checkout is then unnameable: its name
  // is the branch flattened, and the dialog would print that as a repository.
  // "Cannot say" is the honest answer, and the form simply omits the line.
  const older: GitRepoEntry[] = [
    { path: 'lib-a', root: '/w/lib-a', name: 'dir-a', kind: 'nested', role: 'repo' },
    { path: '', root: '/w/repo', name: 'repo', kind: 'workspace', role: 'main' },
    { path: '', root: '/w/repo/.agents/worktrees/feat/x', name: 'feat-x', kind: 'workspace', role: 'linked', branch: 'feat/x' },
  ]
  expect(flowRepoContext(older, 'lib-a'), 'a nested anchor without its primary cannot be named').toBe(null)
  expect(flowRepoContext(older, 'nope'), 'a row the list does not carry says nothing').toBe(null)
  expect(flowRepoContext([{ path: '', root: '/w/repo', name: 'repo', kind: 'workspace', role: 'main' }], ''), 'the explicit main role proves the cwd addresses the pool with an empty selector').toEqual({ name: 'repo', poolBase: '' })
  expect(flowRepoContext([older[2]!], ''), 'a session inside a linked worktree without the primary names no repository').toBe(null)
})

it('a session inside a linked worktree names the repository, not its own directory', () => {
  // The cwd's row is the checkout the session moved into: its own name is the
  // directory git created (`multirepo-worktree`), which is the branch flattened,
  // not the repository. The primary is what names the repository, and the row's
  // branch is what the form prints beside it.
  const linked: GitRepoEntry[] = [{
    path: '', root: '/w/dsh-git-panel/.agents/worktrees/feat/multirepo-worktree',
    name: 'multirepo-worktree', kind: 'workspace', role: 'linked', branch: 'feat/multirepo-worktree',
    primaryRoot: '/w/dsh-git-panel',
  }]
  expect(flowRepoContext(linked, '')).toEqual({ name: 'dsh-git-panel', poolBase: '/w/dsh-git-panel' })
  // An older host reports no primary: nothing here says where the repository is,
  // so the form omits the line instead of calling the checkout directory a
  // repository (the review reproduced exactly that in a mixed-version install).
  const [linkedRow] = linked
  if (linkedRow === undefined) throw new Error('the linked checkout row is the fixture')
  const { primaryRoot: _primaryRoot, ...olderRow } = linkedRow
  expect(flowRepoContext([olderRow], '')).toBe(null)
})

it('an unknown workspace checkout role cannot prove the repository or pool', () => {
  // Disabled checkout detection, a failed family probe, and an older host can
  // all leave the cwd row without a role or primary: it may be a linked checkout.
  const workspace: GitRepoEntry = {
    path: '', root: '/w/repo/.agents/worktrees/feature/x', name: 'x', kind: 'workspace',
  }
  expect(flowRepoContext([workspace], ''), 'the cwd alone does not prove a main checkout').toBe(null)
  const child: GitRepoEntry = {
    path: '../y', root: '/w/repo/.agents/worktrees/feature/y', name: 'feature/y',
    kind: 'nested', role: 'linked', anchorPath: '',
  }
  expect(flowRepoContext([workspace, child], child.path), 'an anchored child cannot inherit a repository name from an unprobed workspace').toBe(null)
  expect(flowRepoContext([{ ...workspace, primaryRoot: '/w/repo' }], ''), 'a known primary supplies both answers without a role').toEqual({ name: 'repo', poolBase: '/w/repo' })
})

it('a missing anchor needs the selected checkout primary before naming a repository', () => {
  const child: GitRepoEntry = {
    path: 'missing/.agents/worktrees/feature/x', root: '/w/repo/.agents/worktrees/feature/x',
    name: 'feature/x', kind: 'nested', role: 'linked', anchorPath: 'missing',
  }
  expect(flowRepoContext([child], child.path), 'a missing anchor supplies no proof').toBe(null)
  expect(flowRepoContext([{ ...child, primaryRoot: '/w/repo' }], child.path), 'the primary remains usable when its anchor row is missing').toEqual({ name: 'repo', poolBase: '/w/repo' })
})
