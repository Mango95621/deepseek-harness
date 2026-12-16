/**
 * The refusals and degradations of repository and worktree discovery.
 *
 * Both modules answer a question about a path the host does not control (a
 * working directory that may have been deleted, a `.git` entry a user can
 * write), so each of them has an answer for a probe that fails. These cases
 * script the filesystem face — no git runs — and pin what the switcher then
 * offers, which is the list a user picks a repository from.
 */
import { isAbsolute, join, resolve, sep } from 'node:path'
import { expect, it } from 'vitest'
import { isMissingPathError, isWithin, repoDirCertified, repoDirExternal, repoDirFor, scanRepos, type RepoFs } from '../src/host/repos.ts'
import { checkoutGitDir, isOwnCheckout, parseWorktreePorcelain, worktreeCheckouts, type CheckoutGitFace } from '../src/host/worktrees.ts'

const ROOT = sep === '\\' ? 'C:\\work' : '/work'
const inside = (name: string): string => [ROOT, name].join(sep)

/** A filesystem face over a literal tree; a listed directory's `.git` marks a repository. */
function stubFs (
  entries: Readonly<Record<string, readonly string[]>>,
  options: {
    readonly gitAt?: readonly string[]
    readonly realpathFails?: readonly string[]
    readonly readdirFails?: readonly string[]
  } = {},
): RepoFs {
  const gitAt = new Set(options.gitAt ?? [])
  const realpathFails = new Set(options.realpathFails ?? [])
  const readdirFails = new Set(options.readdirFails ?? [])
  return {
    realpath: async (path) => {
      if (realpathFails.has(path)) throw new Error('EACCES: ' + path)
      return path
    },
    stat: async (path) => {
      if (!gitAt.has(path)) throw new Error('ENOENT: ' + path)
      return {}
    },
    readdir: async (path) => {
      if (readdirFails.has(path)) throw new Error('EACCES: ' + path)
      return (entries[path] ?? []).map(name => ({ name, isDirectory: true }))
    },
  }
}

/** The `.git` entry the scanner probes for a candidate directory. */
const gitEntry = (dir: string): string => join(dir, '.git')

it('scans from the requested cwd even when its realpath cannot be taken', async () => {
  const fs = stubFs({ [ROOT]: ['api'] }, { gitAt: [gitEntry(inside('api'))], realpathFails: [ROOT] })
  const found = await scanRepos(fs, ROOT)
  expect(found.map(repo => repo.path)).toEqual(['api'])
  expect(found[0]!.root).toBe(inside('api'))
})

it('skips a directory it cannot read and keeps scanning its siblings', async () => {
  const fs = stubFs({ [ROOT]: ['api', 'site'] }, { gitAt: [gitEntry(inside('site'))], readdirFails: [inside('api')] })
  expect((await scanRepos(fs, ROOT)).map(repo => repo.path)).toEqual(['site'])
})

it('skips a repository whose own realpath cannot be taken', async () => {
  const fs = stubFs({ [ROOT]: ['api'] }, { gitAt: [gitEntry(inside('api'))], realpathFails: [inside('api')] })
  expect(await scanRepos(fs, ROOT)).toEqual([])
})

it('skips a repository that resolves back to the scan root or outside it', async () => {
  const fs = stubFs({ [ROOT]: ['api', 'site'] }, { gitAt: [gitEntry(inside('api')), gitEntry(inside('site'))] })
  const rooted: RepoFs = { ...fs, realpath: async path => (path === inside('api') ? ROOT : path) }
  expect((await scanRepos(rooted, ROOT)).map(repo => repo.path), 'a repository at the root is the root itself').toEqual(['site'])
  const elsewhere = sep === '\\' ? 'C:\\elsewhere' : '/elsewhere'
  const escaped: RepoFs = { ...fs, realpath: async path => (path === inside('api') ? elsewhere : path) }
  expect((await scanRepos(escaped, ROOT)).map(repo => repo.path), 'a symlinked directory out of the workspace is not a row').toEqual(['site'])
})

it('answers a selector against the cwd when the cwd itself cannot be resolved', async () => {
  const fs = stubFs({}, { realpathFails: [ROOT, inside('api')] })
  expect(await repoDirFor(fs, ROOT, 'api')).toEqual({ ok: false })
  expect(await repoDirExternal(fs, ROOT, '..' + sep + 'api', [inside('api')])).toEqual({ ok: false })
  expect(await repoDirCertified(fs, ROOT, '..' + sep + 'api', [inside('api')])).toEqual({ ok: false })
})

it('refuses the selectors that would resolve somewhere other than they name', async () => {
  const fs = stubFs({}, {})
  // A drive-relative spelling is rebased onto the process's working drive by
  // `resolve`, so the realpath compared would not be the directory named.
  expect(await repoDirCertified(fs, ROOT, 'C:..' + sep + 'api', [inside('api')])).toEqual({ ok: false })
  expect(await repoDirCertified(fs, ROOT, '..' + sep + 'api\0x', [inside('api')])).toEqual({ ok: false })
  // git's own directory is not a repository root to switch to.
  expect(await repoDirCertified(fs, ROOT, '..' + sep + '.git', [inside('.git')])).toEqual({ ok: false })
  expect(await repoDirExternal(fs, ROOT, '..' + sep + '.git', [inside('.git')])).toEqual({ ok: false })
})

it('counts a missing path component as absence and nothing else', () => {
  expect(isMissingPathError({ code: 'ENOENT' })).toBe(true)
  expect(isMissingPathError({ code: 'ENOTDIR' })).toBe(true)
  expect(isMissingPathError({ code: 'EACCES' })).toBe(false)
  expect(isMissingPathError(null)).toBe(false)
})

it('compares containment with a root that already ends in a separator', () => {
  expect(isWithin(ROOT + sep, inside('api'))).toBe(true)
  expect(isWithin(ROOT, ROOT + sep + 'api')).toBe(true)
  expect(isWithin(ROOT, sep === '\\' ? 'C:\\workbench' : '/workbench')).toBe(false)
})

it('takes a worktree record only from the lines inside one', () => {
  // An attribute that arrives before any `worktree ` line belongs to no record,
  // and one this version does not know leaves the record as it was.
  expect(parseWorktreePorcelain('HEAD abc\0worktree ' + ROOT + '\0future-attribute\0\0')).toEqual([
    { path: ROOT, head: null, branch: null, locked: false, prunable: false, bare: false },
  ])
})

/** A checkout face over literal answers, so each failure is scripted. */
function checkoutFace (answers: {
  readonly dotGit?: () => Promise<{ isFile(): boolean; isDirectory(): boolean }>
  readonly realpathFails?: readonly string[]
  readonly readFile?: (path: string) => Promise<Uint8Array>
}): CheckoutGitFace {
  const realpathFails = new Set(answers.realpathFails ?? [])
  return {
    realpath: async (path) => {
      if (realpathFails.has(path)) throw new Error('ENOENT: ' + path)
      return path
    },
    stat: async () => {
      if (answers.dotGit === undefined) throw new Error('ENOENT: .git')
      return answers.dotGit()
    },
    readFile: answers.readFile ?? (async () => new Uint8Array()),
  }
}

const asBytes = (text: string): Uint8Array => new TextEncoder().encode(text)

it('reads the git dir of a plain checkout from its .git directory', async () => {
  const face = checkoutFace({
    dotGit: async () => ({ isFile: () => false, isDirectory: () => true }),
    realpathFails: [],
  })
  expect(await checkoutGitDir(face, ROOT)).toBe(ROOT + sep + '.git')
  // A directory whose realpath cannot be taken names no git dir.
  expect(await checkoutGitDir(checkoutFace({ dotGit: async () => ({ isFile: () => false, isDirectory: () => true }), realpathFails: [ROOT + sep + '.git'] }), ROOT)).toBeNull()
})

it('refuses a .git entry that is neither a file nor a directory', async () => {
  const face = checkoutFace({ dotGit: async () => ({ isFile: () => false, isDirectory: () => false }) })
  expect(await checkoutGitDir(face, ROOT)).toBeNull()
  // No `.git` entry at all: the directory is not a checkout of anything.
  expect(await checkoutGitDir(checkoutFace({}), ROOT)).toBeNull()
  expect(await isOwnCheckout(checkoutFace({}), ROOT + sep + '.git', ROOT, true)).toBe(false)
})

it('names a checkout that is its own cwd by its directory name', async () => {
  // The row is the cwd itself (a prunable record for the primary work tree, say),
  // so there is no relative path to express: the name is what is left.
  const rows = await worktreeCheckouts(
    { realpath: async path => path, stat: async () => ({}), readdir: async () => [] },
    ROOT,
    ROOT,
    [{ path: ROOT, head: null, branch: null, locked: false, prunable: true, bare: false }],
    [],
  )
  expect(rows[0]).toMatchObject({ name: ROOT.split(sep).pop(), disabled: 'stale' })
})

it('reads a linked checkout’s git dir from its .git file', async () => {
  const target = [ROOT, 'repo', 'worktrees', 'topic'].join(sep)
  const file = checkoutFace({
    dotGit: async () => ({ isFile: () => true, isDirectory: () => false }),
    readFile: async () => asBytes(`gitdir: ${target}\n`),
  })
  expect(await checkoutGitDir(file, ROOT)).toBe(target)
  // A relative target is resolved against the checkout it was read from.
  const relative = checkoutFace({
    dotGit: async () => ({ isFile: () => true, isDirectory: () => false }),
    readFile: async () => asBytes('gitdir: ../other/.git\n'),
  })
  expect(await checkoutGitDir(relative, ROOT)).toBe(resolve(ROOT, '../other/.git'))
})

it('answers null for a .git file it cannot use', async () => {
  const dotGitFile = async (): Promise<{ isFile(): boolean; isDirectory(): boolean }> => ({ isFile: () => true, isDirectory: () => false })
  expect(await checkoutGitDir(checkoutFace({ dotGit: dotGitFile, readFile: async () => { throw new Error('EACCES') } }), ROOT)).toBeNull()
  expect(await checkoutGitDir(checkoutFace({ dotGit: dotGitFile, readFile: async () => new Uint8Array(5000) }), ROOT)).toBeNull()
  expect(await checkoutGitDir(checkoutFace({ dotGit: dotGitFile, readFile: async () => asBytes('not a gitlink\n') }), ROOT)).toBeNull()
  const target = [ROOT, 'gone'].join(sep)
  expect(await checkoutGitDir(checkoutFace({
    dotGit: dotGitFile,
    readFile: async () => asBytes(`gitdir: ${target}`),
    realpathFails: [target],
  }), ROOT)).toBeNull()
})

it('only accepts a checkout whose own .git points back into the repository', async () => {
  const common = [ROOT, '.git'].join(sep)
  const linked = async (): Promise<{ isFile(): boolean; isDirectory(): boolean }> => ({ isFile: () => true, isDirectory: () => false })
  const record = [common, 'worktrees', 'topic'].join(sep)
  const linking = checkoutFace({ dotGit: linked, readFile: async () => asBytes(`gitdir: ${record}`) })
  expect(await isOwnCheckout(linking, common, ROOT, false)).toBe(true)
  const plain = checkoutFace({ dotGit: async () => ({ isFile: () => false, isDirectory: () => true }) })
  expect(await isOwnCheckout(plain, common, ROOT, true)).toBe(true)
  // A record that points somewhere else — a copied repository, a hand-written
  // record — names no checkout of this repository.
  const foreign = checkoutFace({ dotGit: linked, readFile: async () => asBytes('gitdir: /elsewhere/.git') })
  expect(await isOwnCheckout(foreign, common, ROOT, false)).toBe(false)
  expect(await isOwnCheckout(foreign, common, ROOT, true)).toBe(false)
})

it('keeps a checkout on another drive disabled instead of inventing a selector', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('only a win32 host has a cross-drive relative path')
    return
  }
  const cwd = 'C:\\work'
  const other = 'D:\\elsewhere'
  const rows = await worktreeCheckouts(
    { realpath: async path => path, stat: async () => ({}), readdir: async () => [] },
    cwd,
    'C:\\work\\repo',
    [{ path: other, head: null, branch: 'topic', locked: false, prunable: false, bare: false }],
    [],
  )
  expect(rows[0]).toMatchObject({ disabled: 'outside' })
  expect(isAbsolute(rows[0]!.path), 'the row keeps the spelling it cannot relativize').toBe(true)
})
