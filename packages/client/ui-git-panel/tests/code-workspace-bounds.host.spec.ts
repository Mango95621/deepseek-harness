/**
 * The refusals and bounds of `.code-workspace` discovery.
 *
 * The file is user-written and the folders it names are outside the cwd, so
 * every entry has to be probed and every probe has an answer for the case where
 * it fails. The filesystem face and the `git rev-parse --show-toplevel` probe
 * are both injected here — no git runs — and each case pins what the panel then
 * reports as the workspace file's recognition state.
 */
import { join, resolve } from 'node:path'
import { expect, it } from 'vitest'
import {
  CODE_WORKSPACE_CACHE_TTL_MS,
  CODE_WORKSPACE_MAX_BYTES,
  CODE_WORKSPACE_MAX_ROOTS,
  explicitCodeWorkspaceName,
  isCodeWorkspaceName,
  listWorkspaceFiles,
  parseWorkspaceFolders,
  scanCodeWorkspace,
  type CodeWorkspaceCacheEntry,
  type CodeWorkspaceFs,
} from '../src/host/code-workspace.ts'

const CWD = process.platform === 'win32' ? 'C:\\hub' : '/hub'
const FILE = join(CWD, 'hub.code-workspace')
/** A workspace file names its folders relative to its own directory, the cwd. */
const OUTSIDE = resolve(CWD, '..')
const WORKSPACE = JSON.stringify({ folders: [{ path: '../api' }, { path: '../site', name: 'Site' }] })

/** A filesystem face over a literal tree, so each probe's answer is scripted. */
interface Tree {
  readonly files?: Readonly<Record<string, string>>
  readonly dirs?: Readonly<Record<string, readonly string[]>>
  readonly realpaths?: Readonly<Record<string, string>>
  readonly realpathFails?: readonly string[]
  readonly realpathDenied?: readonly string[]
  readonly readdirFails?: readonly string[]
  readonly statFails?: readonly string[]
  readonly statMissing?: readonly string[]
  readonly notFiles?: readonly string[]
  readonly sizes?: Readonly<Record<string, number>>
  readonly readFails?: readonly string[]
  readonly readBytes?: Readonly<Record<string, number>>
}

function stubFs (tree: Tree): CodeWorkspaceFs {
  const fails = (list: readonly string[] | undefined, path: string): boolean => (list ?? []).includes(path)
  return {
    realpath: async (path) => {
      // A missing path is the ordinary case; `realpathDenied` is the refusal
      // that proves absence and must therefore stay unanswered.
      if (fails(tree.realpathDenied, path)) throw Object.assign(new Error('EACCES: ' + path), { code: 'EACCES' })
      if (fails(tree.realpathFails, path)) throw Object.assign(new Error('ENOENT: ' + path), { code: 'ENOENT' })
      return tree.realpaths?.[path] ?? path
    },
    stat: async (path) => {
      if (fails(tree.statFails, path)) throw Object.assign(new Error('EACCES: ' + path), { code: 'EACCES' })
      if (fails(tree.statMissing, path)) throw Object.assign(new Error('ENOENT: ' + path), { code: 'ENOENT' })
      const text = tree.files?.[path]
      return {
        mtimeMs: 1,
        size: tree.sizes?.[path] ?? (text === undefined ? 0 : Buffer.byteLength(text, 'utf8')),
        isFile: () => !(tree.notFiles ?? []).includes(path),
      }
    },
    readdir: async (path) => {
      if (fails(tree.readdirFails, path)) throw Object.assign(new Error('EACCES: ' + path), { code: 'EACCES' })
      return (tree.dirs?.[path] ?? []).map(name => ({ name, isDirectory: (tree.notFiles ?? []).includes(`${path}/${name}`) }))
    },
    readFile: async (path) => {
      if (fails(tree.readFails, path)) throw Object.assign(new Error('EACCES: ' + path), { code: 'EACCES' })
      const padded = tree.readBytes?.[path]
      if (padded !== undefined) return new Uint8Array(padded)
      return new TextEncoder().encode(tree.files?.[path] ?? '')
    },
  }
}

/** A toplevel probe that answers from a literal map; a missing key is "unknown". */
function toplevelFrom (answers: Readonly<Record<string, string | false | null>>): (dir: string) => Promise<string | false | null> {
  return async dir => answers[dir] ?? null
}

/** A minute-long cache TTL means a second scan inside one test must hit. */
const freshCache = (): Map<string, CodeWorkspaceCacheEntry> => new Map()

it('reads only folder paths and names out of a JSONC workspace file', () => {
  expect(parseWorkspaceFolders('﻿{\n  // hub\n  "folders": [{ "path": "../api", },],\n}')).toEqual([{ path: '../api' }])
  expect(parseWorkspaceFolders('{"folders":[{"path":"../api","name":" API "}]}')).toEqual([{ path: '../api', label: 'API' }])
  // A root that is not an object, a missing folder list, and one malformed entry
  // each invalidate the whole file rather than a part of it.
  expect(parseWorkspaceFolders('[]')).toBeNull()
  expect(parseWorkspaceFolders('null')).toBeNull()
  expect(parseWorkspaceFolders('"a workspace"')).toBeNull()
  expect(parseWorkspaceFolders('{"folders":{}}')).toBeNull()
  expect(parseWorkspaceFolders('{"folders":[null]}')).toBeNull()
  expect(parseWorkspaceFolders('{"folders":[[]]}')).toBeNull()
  expect(parseWorkspaceFolders('{"folders":[{"path":""}]}')).toBeNull()
  expect(parseWorkspaceFolders('{"folders":[{"name":"x"}]}')).toBeNull()
  expect(parseWorkspaceFolders('{ not json')).toBeNull()
  expect(parseWorkspaceFolders('{"folders":[{"path":"../api"}]}'), 'a folder list is not required to be empty').toHaveLength(1)
})

it('keeps a string literal intact while it strips comments and trailing commas', () => {
  // An escaped quote inside a folder name must not end the string early, and a
  // `//` inside one is data rather than a comment.
  const text = '/* hub */{"folders":[{"path":"../a\\"b//c","name":"x,]"},]}'
  expect(parseWorkspaceFolders(text)).toEqual([{ path: '../a"b//c', label: 'x,]' }])
})

it('stops at a string that ends on an escape character', () => {
  // A truncated file is not a workspace file, and neither scanner may read past
  // the end looking for the character the backslash escaped.
  expect(parseWorkspaceFolders('{"folders":[{"path":"a\\')).toBeNull()
  expect(parseWorkspaceFolders('"a\\')).toBeNull()
})

it('accepts only a bare file name that wears the workspace suffix', () => {
  expect(explicitCodeWorkspaceName('hub.code-workspace')).toBe('hub.code-workspace')
  for (const setting of ['', 'off', 'auto', '.', '..', 'hub.txt', 'a/b.code-workspace', 'a\\b.code-workspace', `a${'\0'}b.code-workspace`, `${'x'.repeat(250)}.code-workspace`]) {
    expect(explicitCodeWorkspaceName(setting), setting).toBeNull()
  }
  expect(isCodeWorkspaceName('hub.code-workspace')).toBe(true)
  expect(isCodeWorkspaceName('hub.CODE-WORKSPACE')).toBe(false)
  expect(isCodeWorkspaceName('.code-workspace')).toBe(false)
})

it('offers the workspace files this cwd holds, and only the ones it may use', async () => {
  const fs = stubFs({
    dirs: { [CWD]: ['hub.code-workspace', 'notes.md', 'sub.code-workspace'] },
    files: { [FILE]: WORKSPACE, [join(CWD, 'sub.code-workspace')]: '{}', [join(CWD, 'notes.md')]: 'x' },
    notFiles: [join(CWD, 'sub.code-workspace')],
  })
  // The directory entry that merely looks like one is dropped, and so is the
  // directory wearing the suffix: only regular files count.
  expect(await listWorkspaceFiles(fs, CWD)).toEqual([FILE])
  expect(await listWorkspaceFiles(stubFs({ readdirFails: [CWD] }), CWD), 'an unreadable cwd holds none').toEqual([])
  // A cwd whose own realpath cannot be taken is still scanned at the spelling given.
  expect(await listWorkspaceFiles(stubFs({ dirs: { [CWD]: ['hub.code-workspace'] }, files: { [FILE]: WORKSPACE }, realpathFails: [CWD] }), CWD)).toEqual([FILE])
})

it('reports the file’s recognition state for each way the setting can land', async () => {
  const one = stubFs({ dirs: { [CWD]: ['hub.code-workspace'] }, files: { [FILE]: WORKSPACE } })
  expect(await scanCodeWorkspace(one, toplevelFrom({}), CWD, 'off')).toEqual({ file: null, roots: [] })
  expect(await scanCodeWorkspace(one, toplevelFrom({}), CWD, 'auto')).toMatchObject({ file: FILE, state: 'applied' })

  const none = stubFs({ dirs: { [CWD]: [] } })
  expect(await scanCodeWorkspace(none, toplevelFrom({}), CWD, 'auto')).toEqual({ file: null, roots: [] })

  const two = stubFs({ dirs: { [CWD]: ['a.code-workspace', 'b.code-workspace'] } })
  expect(await scanCodeWorkspace(two, toplevelFrom({}), CWD, 'auto')).toMatchObject({ state: 'ambiguous' })

  const gone = stubFs({ dirs: { [CWD]: [] }, realpathFails: [FILE] })
  expect(await scanCodeWorkspace(gone, toplevelFrom({}), CWD, 'hub.code-workspace')).toEqual({
    file: FILE, roots: [], state: 'missing',
  })

  // A symlink out of the workspace, a directory in the file's place, and a file
  // that vanished between the realpath and the stat are three different answers.
  const linked = stubFs({ realpaths: { [FILE]: '/elsewhere/hub.code-workspace' } })
  expect(await scanCodeWorkspace(linked, toplevelFrom({}), CWD, 'hub.code-workspace')).toMatchObject({ state: 'invalid', reason: 'link' })
  const directory = stubFs({ notFiles: [FILE] })
  expect(await scanCodeWorkspace(directory, toplevelFrom({}), CWD, 'hub.code-workspace')).toMatchObject({ state: 'invalid', reason: 'not-file' })
  const vanishing = stubFs({ statMissing: [FILE] })
  expect(await scanCodeWorkspace(vanishing, toplevelFrom({}), CWD, 'hub.code-workspace')).toMatchObject({ state: 'missing' })

  // The setting itself, not the file, is reported as the problem.
  expect(await scanCodeWorkspace(one, toplevelFrom({}), CWD, 'hub.txt')).toMatchObject({ state: 'invalid', reason: 'name' })
})

it('reports how a readable file failed to be a workspace file', async () => {
  const base = { dirs: { [CWD]: ['hub.code-workspace'] } }
  expect(await scanCodeWorkspace(stubFs({ ...base, sizes: { [FILE]: CODE_WORKSPACE_MAX_BYTES + 1 } }), toplevelFrom({}), CWD, 'auto'))
    .toMatchObject({ state: 'invalid', reason: 'size' })
  // A file swapped for a larger one between the stat and the read is caught too.
  expect(await scanCodeWorkspace(stubFs({ ...base, files: { [FILE]: WORKSPACE }, readBytes: { [FILE]: CODE_WORKSPACE_MAX_BYTES + 1 } }), toplevelFrom({}), CWD, 'auto'))
    .toMatchObject({ state: 'invalid', reason: 'size' })
  expect(await scanCodeWorkspace(stubFs({ ...base, readFails: [FILE] }), toplevelFrom({}), CWD, 'auto'))
    .toMatchObject({ state: 'invalid', reason: 'read' })
  expect(await scanCodeWorkspace(stubFs({ ...base, files: { [FILE]: 'not a workspace' } }), toplevelFrom({}), CWD, 'auto'))
    .toMatchObject({ state: 'invalid', reason: 'parse' })
})

it('certifies only the folders git confirms as their own work-tree top', async () => {
  const api = join(OUTSIDE, 'api')
  const site = join(OUTSIDE, 'site')
  const file = { [FILE]: JSON.stringify({ folders: [{ path: '../api' }, { path: '../site', name: 'Site' }] }) }
  const scanned = await scanCodeWorkspace(stubFs({ dirs: { [CWD]: ['hub.code-workspace'] }, files: file }), toplevelFrom({ [api]: api, [site]: site }), CWD, 'auto')
  expect(scanned).toMatchObject({ state: 'applied' })
  expect(scanned.roots.map(root => root.path)).toEqual(['../api', '../site'])
  expect(scanned.roots[1]).toMatchObject({ name: 'site', label: 'Site' })
})

it('drops every folder a probe refuses, and defers the ones it cannot answer', async () => {
  const missing = join(OUTSIDE, 'gone')
  const subdirectory = join(OUTSIDE, 'repo', 'sub')
  const neverProbed = join(OUTSIDE, 'ambiguous')
  const file = {
    [FILE]: JSON.stringify({
      folders: [
        { path: './nested' }, { path: '../.git' }, { path: '../gone' }, { path: '../repo/sub' }, { path: `../x${'\0'}y` }, { path: '../ambiguous' },
      ],
    }),
  }
  const fs = stubFs({
    dirs: { [CWD]: ['hub.code-workspace'] },
    files: file,
    realpathFails: [missing],
  })
  const toplevel = toplevelFrom({ [subdirectory]: join(OUTSIDE, 'repo'), [neverProbed]: false })
  const scanned = await scanCodeWorkspace(fs, toplevel, CWD, 'auto')
  expect(scanned.state).toBe('applied')
  expect(scanned.roots, 'a folder inside the cwd, a .git directory, a missing one, a subdirectory, a path carrying NUL and an unanswered probe are all refused')
    .toEqual([])
  // `false` is a definitive refusal, so the answer is still complete; only an
  // unanswered probe (the `.git` stat below) marks it partial.
  expect(scanned.partial).toBeUndefined()
})

it('marks a scan incomplete when a folder’s own .git probe cannot answer', async () => {
  const api = join(OUTSIDE, 'api')
  const unreadable = join(OUTSIDE, 'unreadable')
  const file = { [FILE]: JSON.stringify({ folders: [{ path: '../api' }, { path: '../unreadable' }] }) }
  const fs = stubFs({
    dirs: { [CWD]: ['hub.code-workspace'] },
    files: file,
    // A permission refusal is not absence: the folder could still be a root.
    statFails: [join(unreadable, '.git')],
  })
  const scanned = await scanCodeWorkspace(fs, toplevelFrom({ [api]: api }), CWD, 'auto')
  expect(scanned).toMatchObject({ state: 'applied', partial: true })
  expect(scanned.roots.map(root => root.path)).toEqual(['../api'])
})

it('keeps a folder whose probe could not answer out of the cached answer', async () => {
  const api = join(OUTSIDE, 'api')
  const unknown = join(OUTSIDE, 'unknown')
  const file = { [FILE]: JSON.stringify({ folders: [{ path: '../api' }, { path: '../unknown' }] }) }
  const fs = stubFs({ dirs: { [CWD]: ['hub.code-workspace'] }, files: file })
  const cache = freshCache()
  // `toplevel` throws for the second folder: that is an unanswered probe.
  const toplevel = async (dir: string): Promise<string | false | null> => {
    if (dir === unknown) throw new Error('git is gone')
    return dir === api ? api : null
  }
  const first = await scanCodeWorkspace(fs, toplevel, CWD, 'auto', cache)
  expect(first).toMatchObject({ state: 'applied', partial: true })
  expect(first.roots.map(root => root.path)).toEqual(['../api'])
  expect(cache.size, 'an incomplete scan is not remembered').toBe(0)
})

it('remembers a complete scan, and drops its oldest answer at the ceiling', async () => {
  const api = join(OUTSIDE, 'api')
  const file = { [FILE]: JSON.stringify({ folders: [{ path: '../api' }] }) }
  const fs = stubFs({ dirs: { [CWD]: ['hub.code-workspace'] }, files: file })
  const cache = freshCache()
  const toplevel = toplevelFrom({ [api]: api })
  const first = await scanCodeWorkspace(fs, toplevel, CWD, 'auto', cache)
  expect(cache.size).toBe(1)
  expect(await scanCodeWorkspace(fs, toplevel, CWD, 'auto', cache)).toEqual(first)
  // An entry past its TTL is not served.
  for (const [key, entry] of cache) cache.set(key, { ...entry, at: Date.now() - CODE_WORKSPACE_CACHE_TTL_MS - 1 })
  await scanCodeWorkspace(fs, toplevel, CWD, 'auto', cache)

  // A full cache is emptied rather than grown.
  const full = freshCache()
  for (let index = 0; index < 32; index += 1) full.set(`other-${index}`, { at: Date.now(), roots: [] })
  expect(full.size).toBe(32)
  await scanCodeWorkspace(fs, toplevel, CWD, 'auto', full)
  expect(full.size).toBe(1)
})

it('reads an absolute folder path and keeps one row per root', async () => {
  const api = join(OUTSIDE, 'api')
  const file = { [FILE]: JSON.stringify({ folders: [{ path: api }, { path: '../api' }] }) }
  const scanned = await scanCodeWorkspace(stubFs({ dirs: { [CWD]: ['hub.code-workspace'] }, files: file }), toplevelFrom({ [api]: api }), CWD, 'auto')
  expect(scanned.roots.map(root => root.path)).toEqual(['../api'])
})

it('separates a folder the filesystem refuses from one that is simply not there', async () => {
  const api = join(OUTSIDE, 'api')
  const other = join(OUTSIDE, 'other')
  const file = { [FILE]: JSON.stringify({ folders: [{ path: '../api' }, { path: '../other' }] }) }
  const base = { dirs: { [CWD]: ['hub.code-workspace'] }, files: file }
  // A refusal to resolve proves nothing, so the answer is incomplete; a missing
  // path is a definitive "no repository here".
  expect(await scanCodeWorkspace(stubFs({ ...base, realpathDenied: [other] }), toplevelFrom({ [api]: api }), CWD, 'auto'))
    .toMatchObject({ partial: true })
  expect((await scanCodeWorkspace(stubFs({ ...base, realpathFails: [other] }), toplevelFrom({ [api]: api }), CWD, 'auto')).partial)
    .toBeUndefined()
  // The folder's own `.git` probe has the same two answers.
  const noGit = stubFs({ ...base, statMissing: [join(api, '.git'), join(other, '.git')] })
  expect((await scanCodeWorkspace(noGit, toplevelFrom({}), CWD, 'auto')).partial).toBeUndefined()
  const gitRefused = stubFs({ ...base, statFails: [join(api, '.git'), join(other, '.git')] })
  expect(await scanCodeWorkspace(gitRefused, toplevelFrom({}), CWD, 'auto')).toMatchObject({ partial: true })
})

it('still resolves a configured file when the cwd’s own realpath cannot be taken', async () => {
  // The setting names a file inside the cwd, so the scan proceeds at the
  // spelling it was given rather than refusing the whole feature.
  const fs = stubFs({ dirs: { [CWD]: ['hub.code-workspace'] }, files: { [FILE]: WORKSPACE }, realpathFails: [CWD] })
  expect(await scanCodeWorkspace(fs, toplevelFrom({}), CWD, 'auto')).toMatchObject({ file: FILE, state: 'applied' })
})

it('refuses a folder that resolves onto another drive', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('only a win32 host has a cross-drive relative path')
    return
  }
  const other = 'D:\\elsewhere'
  const file = { [FILE]: JSON.stringify({ folders: [{ path: other }] }) }
  const scanned = await scanCodeWorkspace(stubFs({ dirs: { [CWD]: ['hub.code-workspace'] }, files: file }), toplevelFrom({ [other]: other }), CWD, 'auto')
  expect(scanned.roots, 'no selector can express a path on another drive').toEqual([])
})

it('reports a workspace file that vanished between its location and its stamp', async () => {
  // The second `stat` is the one that takes the stamp; a file removed in
  // between is gone, not unreadable.
  let stats = 0
  const fs = stubFs({ dirs: { [CWD]: ['hub.code-workspace'] }, files: { [FILE]: WORKSPACE } })
  const racing: CodeWorkspaceFs = {
    ...fs,
    stat: async (path) => {
      stats += 1
      if (stats > 1) throw Object.assign(new Error('gone'), { code: 'ENOENT' })
      return fs.stat(path)
    },
  }
  expect(await scanCodeWorkspace(racing, toplevelFrom({}), CWD, 'auto')).toEqual({ file: FILE, roots: [], state: 'missing' })
})

it('keeps a cached root whose revalidation cannot answer', async () => {
  const api = join(OUTSIDE, 'api')
  const file = { [FILE]: JSON.stringify({ folders: [{ path: '../api' }] }) }
  const cache = freshCache()
  const toplevel = toplevelFrom({ [api]: api })
  const first = await scanCodeWorkspace(stubFs({ dirs: { [CWD]: ['hub.code-workspace'] }, files: file }), toplevel, CWD, 'auto', cache)
  expect(first.roots).toHaveLength(1)
  // A permission refusal is not evidence the checkout is gone, so the root
  // stays listed and the answer says it could not be confirmed.
  const denied = stubFs({ dirs: { [CWD]: ['hub.code-workspace'] }, files: file, realpathDenied: [api] })
  const second = await scanCodeWorkspace(denied, toplevel, CWD, 'auto', cache)
  expect(second).toMatchObject({ state: 'applied', partial: true })
  expect(second.roots.map(root => root.path)).toEqual(['../api'])
  // A root whose path is gone, and one that now resolves somewhere else, are
  // both dropped from the cached answer.
  const deleted = stubFs({ dirs: { [CWD]: ['hub.code-workspace'] }, files: file, realpathFails: [api] })
  expect((await scanCodeWorkspace(deleted, toplevel, CWD, 'auto', cache)).roots, 'a checkout that was deleted stops being a row').toEqual([])
  const moved = stubFs({ dirs: { [CWD]: ['hub.code-workspace'] }, files: file, realpaths: { [api]: join(OUTSIDE, 'other') } })
  expect((await scanCodeWorkspace(moved, toplevel, CWD, 'auto', cache)).roots).toEqual([])
})

it('stops adding roots at the ceiling the file may spend', async () => {
  const folders = Array.from({ length: CODE_WORKSPACE_MAX_ROOTS + 5 }, (_, index) => ({ path: `../repo${index}` }))
  const file = { [FILE]: JSON.stringify({ folders }) }
  const answers: Record<string, string> = {}
  for (let index = 0; index < folders.length; index += 1) {
    const root = join(OUTSIDE, `repo${index}`)
    answers[root] = root
  }
  const scanned = await scanCodeWorkspace(
    stubFs({ dirs: { [CWD]: ['hub.code-workspace'] }, files: file }),
    toplevelFrom(answers),
    CWD,
    'auto',
  )
  expect(scanned.roots).toHaveLength(CODE_WORKSPACE_MAX_ROOTS)
})
