/**
 * Worktree discovery: parsing `git worktree list --porcelain` and
 * converting its records into switcher rows. The trust rules under test are the
 * ones the selector cannot re-check on its own: a directory outside the cwd
 * stays visible but unchoosable, a lost directory reports itself instead of
 * pretending to be a repository, and the record naming the session's own
 * checkout keeps the selector's '' identity whatever its primary/linked role.
 */
import { expect, it } from 'vitest'

import { parseWorktreePorcelain, worktreeCheckouts } from '../src/host/worktrees.ts'
import type { WorktreeInfo } from '../src/host/worktrees.ts'
import type { RepoFs } from '../src/host/repos.ts'

const FIXTURE = [
  'worktree /w/main',
  'HEAD 111111',
  'branch refs/heads/main',
  '',
  'worktree /w/linked',
  'HEAD 222222',
  'branch refs/heads/feat/x',
  'locked need a rest',
  '',
  'worktree /w/detached',
  'HEAD 333333',
  'detached',
  '',
  'worktree /w/gone',
  'HEAD 444444',
  'branch refs/heads/old',
  'prunable gitdir points nowhere',
  '',
].join('\n')

it('porcelain parsing reads every record and its markers', () => {
  const rows = parseWorktreePorcelain(FIXTURE)
  expect(rows.length).toBe(4)
  expect(rows[0]).toEqual({ path: '/w/main', head: '111111', branch: 'main', locked: false, prunable: false, bare: false })
  expect(rows[1]!.branch, 'refs/heads/ is stripped once, not per segment').toBe('feat/x')
  expect(rows[1]!.locked, 'a reason after the key belongs to the key').toBe(true)
  expect(rows[1]!.prunable).toBe(false)
  expect(rows[2]!.branch, 'detached HEAD is null, i.e. a reported state').toBe(null)
  expect(rows[3]!.prunable).toBe(true)
  expect(rows[3]!.locked).toBe(false)
})

it('porcelain parsing handles a bare worktree, the -z form and CRLF', () => {
  const bare = parseWorktreePorcelain('worktree /srv/git.git\nbare\n')
  expect(bare.length).toBe(1)
  expect(bare[0]!.bare).toBe(true)
  expect(bare[0]!.branch).toBe(null)

  // git prints paths verbatim; only -z keeps a newline inside a path.
  const nul = parseWorktreePorcelain('worktree /w/docs\nevil\0HEAD aaaa\0branch refs/heads/x\0\0worktree /w/"q"\0HEAD bbbb\0detached\0\0')
  expect(nul.length, 'records split on the empty attribute, not on the newline').toBe(2)
  expect(nul[0]!.path, 'a newline stays inside the path').toBe('/w/docs\nevil')
  expect(nul[0]!.branch).toBe('x')
  expect(nul[1]!.path, 'quotes are never unescaped: git does not add them').toBe('/w/"q"')
  expect(nul[1]!.branch).toBe(null)

  const crlf = parseWorktreePorcelain('worktree /w/a\r\nHEAD aaaa\r\nbranch refs/heads/x\r\n\r\n')
  expect(crlf.length).toBe(1)
  expect(crlf[0]!.path).toBe('/w/a')
})

/** A RepoFs face over a lookup table; unknown paths do not exist. */
function fsOf(realpaths: ReadonlyMap<string, string>): RepoFs {
  return {
    async realpath(path: string): Promise<string> {
      const hit = realpaths.get(path)
      if (hit === undefined) throw new Error('ENOENT ' + path)
      return hit
    },
    async stat(): Promise<never> { throw new Error('not used') },
    async readdir(): Promise<never> { throw new Error('not used') },
  }
}

function info(path: string, extra: Partial<WorktreeInfo> = {}): WorktreeInfo {
  return { path, head: 'h', branch: 'main', locked: false, prunable: false, bare: false, ...extra }
}

it('the record naming the session checkout keeps the empty selector', async () => {
  const fs = fsOf(new Map([['/w/main', '/w/main']]))
  const rows = await worktreeCheckouts(fs, '/w/main', '/w/main', [info('/w/main')], ['/w/main'])
  expect(rows.length).toBe(1)
  expect(rows[0]!.path).toBe('')
  expect(rows[0]!.role).toBe('main')
  expect(rows[0]!.disabled, 'the workspace checkout stays choosable').toBe(undefined)
})

it('a worktree inside the cwd becomes a selectable relative row', async () => {
  const fs = fsOf(new Map([
    ['/w/main', '/w/main'],
    ['/w/main/.agents/worktrees/review/pr-85', '/w/main/.agents/worktrees/review/pr-85'],
  ]))
  const rows = await worktreeCheckouts(
    fs,
    '/w/main',
    '/w/main',
    [info('/w/main'), info('/w/main/.agents/worktrees/review/pr-85', { branch: 'review/pr-85' })],
    [],
  )
  expect(rows[1]!.path, 'depth does not matter: git reported it').toBe('.agents/worktrees/review/pr-85')
  expect(rows[1]!.role).toBe('linked')
  expect(rows[1]!.branch).toBe('review/pr-85')
  expect(rows[1]!.disabled).toBe(undefined)
})

it('a sibling worktree outside the cwd is a selectable row', async () => {
  const fs = fsOf(new Map([
    ['/w/main', '/w/main'],
    ['/tmp/spike', '/tmp/spike'],
  ]))
  const rows = await worktreeCheckouts(fs, '/w/main', '/w/main', [info('/w/main'), info('/tmp/spike')], ['/w/main', '/tmp/spike'])
  // `git worktree add ../spike` is a checkout of the session's own repository:
  // its record is host-local, so the certified door admits its `..` selector
  // (ADR-0035) and the row must not say otherwise.
  expect(rows[1]!.disabled, 'a worktree of the own repository is choosable wherever it lives').toBe(undefined)
  expect(rows[1]!.root, 'the row still shows where it lives').toBe('/tmp/spike')
  expect(rows[1]!.path, 'addressed by its relative path').toBe('../../tmp/spike')
  expect(rows[1]!.role).toBe('linked')
})

it('a prunable row and a vanished directory both report themselves as stale', async () => {
  const fs = fsOf(new Map([['/w/main', '/w/main']]))
  const rows = await worktreeCheckouts(
    fs,
    '/w/main',
    '/w/main',
    [
      info('/w/main'),
      info('/w/main/gone', { prunable: true, branch: 'old' }),
      info('/w/main/vanished'),
    ],
    ['/w/main'],
  )
  expect(rows[1]!.disabled, 'prunable must be a disabled row, never a selectable invalid-repo trap').toBe('stale')
  expect(rows[1]!.path).toBe('gone')
  expect(rows[2]!.disabled, 'listed but gone is the same story').toBe('stale')
})

it('bare records are not checkouts', async () => {
  const rows = await worktreeCheckouts(fsOf(new Map()), '/w/main', '/w/main', [info('/srv/git.git', { bare: true, branch: null })], [])
  expect(rows).toEqual([])
})

it('cwd inside a linked worktree: that record is the workspace row, the primary is outside', async () => {
  const fs = fsOf(new Map([
    ['/w/main', '/w/main'],
    ['/w/main/.agents/worktrees/feat/x', '/w/main/.agents/worktrees/feat/x'],
    ['/tmp/spike', '/tmp/spike'],
  ]))
  const rows = await worktreeCheckouts(
    fs,
    '/w/main/.agents/worktrees/feat/x',
    '/w/main/.agents/worktrees/feat/x',
    [info('/w/main'), info('/w/main/.agents/worktrees/feat/x', { branch: 'feat/x' }), info('/tmp/spike')],
    ['/w/main', '/tmp/spike'],
  )
  expect(rows[1]!.path, 'the session checkout is whatever the selector resolves to').toBe('')
  expect(rows[1]!.role, 'it is genuinely a linked worktree, not the primary').toBe('linked')
  // The primary is the one directory a selector may reach from outside the cwd,
  // so a stranded worktree session always has a way back.
  expect(rows[0]!.disabled, 'the repository root is selectable').toBe(undefined)
  expect(rows[0]!.path, 'addressed by its relative path').toBe('../../../..')
  expect(rows[0]!.role).toBe('main')
  // A sibling is: it is a checkout of the same repository, so its record
  // certifies it too (ADR-0035).
  expect(rows[2]!.disabled, 'a sibling checkout is choosable').toBe(undefined)
  expect(rows[2]!.role).toBe('linked')
})

it('a record the door does not certify is listed as unchoosable', async () => {
  // `certified` is the set `repoDirCertified` admits. A record outside it is a
  // row the list would otherwise promise as choosable and the door would then
  // refuse — the exact contradiction ADR-0035 set out to remove. It happens for
  // a copied repository (records still naming the old machine's paths) and past
  // the certified ceiling.
  const fs = fsOf(new Map([
    ['/w/main', '/w/main'],
    ['/tmp/spike', '/tmp/spike'],
  ]))
  const rows = await worktreeCheckouts(
    fs, '/w/main', '/w/main', [info('/w/main'), info('/tmp/spike')], ['/w/main'],
  )
  expect(rows[1]!.disabled).toBe('uncertified')
  expect(rows[1]!.path, 'the row still names where it lives').toBe('../../tmp/spike')
})
