/**
 * `.code-workspace` discovery and resolution (issue #121, ADR-0030).
 *
 * The parser is pure and asserted directly; discovery and folder resolution run
 * against real temp directories and real `git init` fixtures, with the git
 * runner the host builds. The selector door (`repoDirExternal`) and the
 * endpoints that consume it are covered in repos.test.mjs, next to the other
 * two doors.
 */
import { afterAll, beforeAll, expect, it, vi } from 'vitest'

// Fixture repositories are built by real git subprocesses, so one case can take
// far longer than the 5 s default. The upstream runner set no limit at all.
vi.setConfig({ testTimeout: 60_000 })

import './tmp-ceiling.ts'
import { linkOrSkip } from './fs-helpers.ts'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFsDeps } from '../src/host/fs-deps.ts'
import type { CodeWorkspaceCacheEntry } from '../src/host/code-workspace.ts'
import {
  CODE_WORKSPACE_CACHE_TTL_MS,
  CODE_WORKSPACE_MAX_ATTEMPTS,
  CODE_WORKSPACE_MAX_BYTES,
  CODE_WORKSPACE_MAX_ROOTS,
  explicitCodeWorkspaceName,
  isCodeWorkspaceName,
  parseWorkspaceFolders,
  scanCodeWorkspace,
  stripJsoncComments,
  stripTrailingCommas,
} from '../src/host/code-workspace.ts'
import { gitRunner, runGit } from './git-fixture.host.ts'

const runner = gitRunner()

/** `git rev-parse --show-toplevel` in `dir`; false when git rejects the directory. */
async function toplevel (dir: string): Promise<string | false> {
  const res = await runner.run(['git', 'rev-parse', '--show-toplevel'], { cwd: dir })
  if (res.exitCode !== 0) return false
  return realpathSync.native(res.stdout.trim())
}

const fs = createFsDeps()
let tmp: string
let hub: string

beforeAll(async () => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'gp-codews-')))
  hub = join(tmp, 'hub')
  mkdirSync(hub, { recursive: true })
  for (const name of ['service-a', 'service-b', 'shared-libs', 'not-a-repo']) {
    mkdirSync(join(tmp, name), { recursive: true })
  }
  for (const name of ['service-a', 'service-b', 'shared-libs']) {
    await runGit(join(tmp, name), ['init', '-q'])
    await runGit(join(tmp, name), ['config', 'user.email', 't@t.co'])
    await runGit(join(tmp, name), ['config', 'user.name', 'Tester'])
    await runGit(join(tmp, name), ['commit', '--allow-empty', '-qm', 'init'])
  }
  mkdirSync(join(tmp, 'service-a', 'sub'), { recursive: true })
  // A repository inside the hub: the scan already owns it, so the workspace
  // file must not duplicate the row.
  mkdirSync(join(hub, 'inner'), { recursive: true })
  await runGit(join(hub, 'inner'), ['init', '-q'])
})

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true })
})

function writeWorkspace (name: string, body: string): void {
  writeFileSync(join(hub, name), body)
}

// ── parser ────────────────────────────────────────────────────────────────

it('comments are stripped outside strings only', () => {
  const text = '{"a":"// not a comment","b":1 /* gone */}// tail\n'
  const stripped = stripJsoncComments(text)
  expect(stripped.includes('"// not a comment"'), 'a comment marker inside a string is data').toBeTruthy()
  expect(stripped.includes('"b":1'), 'the block comment is removed').toBeTruthy()
  expect(stripped.includes('gone')).toBe(false)
  expect(stripped.includes('tail')).toBe(false)
})

it('a trailing comma before } or ] is dropped, one inside a string is not', () => {
  expect(JSON.parse(stripTrailingCommas('{"a":1,}'))).toEqual({ a: 1 })
  expect(JSON.parse(stripTrailingCommas('[1,2, ]'))).toEqual([1, 2])
  // The comma lives in the string, so it survives and the object still parses.
  expect(JSON.parse(stripTrailingCommas('{"a":",}"}'))).toEqual({ a: ',}' })
})

it('parseWorkspaceFolders accepts JSONC: comments, trailing comma, BOM, CRLF', () => {
  const body = [
    '\uFEFF{',
    '  // the hub layout',
    '  "folders": [',
    '    { "path": "../service-a", "name": "API" }, /* display override */',
    '    { "path": "../service-b" },',
    '  ],',
    '  "settings": { "editor.formatOnSave": true }',
    '}',
  ].join('\r\n')
  const folders = parseWorkspaceFolders(body)
  expect(folders).toEqual([
    { path: '../service-a', label: 'API' },
    { path: '../service-b' },
  ])
})

it('parseWorkspaceFolders reads folders only and keeps a folder without a path out', () => {
  expect(parseWorkspaceFolders('{"folders": []}')).toEqual([])
  expect(parseWorkspaceFolders('{"settings": {}}'), 'no folders array').toBe(null)
  expect(parseWorkspaceFolders('{"folders": [{"name": "x"}]}'), 'no path').toBe(null)
  expect(parseWorkspaceFolders('{"folders": [{"path": 7}]}'), 'path is not a string').toBe(null)
  expect(parseWorkspaceFolders('{"folders": "x"}')).toBe(null)
  const rootFolder = parseWorkspaceFolders('{"folders": [{"path": "/"}]}')
  if (rootFolder === null) throw new Error('`/` is parsed; resolution rejects it')
  expect(rootFolder.length, '`/` is parsed; resolution rejects it').toBe(1)
  expect(parseWorkspaceFolders('{ not json')).toBe(null)
})

it('an escaped quote inside a string does not end the string early', () => {
  const body = '{"folders": [{"path": "../a\\"b", "name": "q\\"q"}]}'
  expect(parseWorkspaceFolders(body)).toEqual([{ path: '../a"b', label: 'q"q' }])
})

// ── discovery ─────────────────────────────────────────────────────────────

/** A throwaway directory for one discovery case, so cases never collide. */
function scratch (name: string): string {
  const dir = join(tmp, name)
  mkdirSync(dir, { recursive: true })
  return dir
}

it('auto accepts exactly the single workspace file in the cwd', async () => {
  const dir = scratch('single')
  writeFileSync(join(dir, 'team.code-workspace'), '{"folders": []}')
  expect((await scanCodeWorkspace(fs, toplevel, dir, 'auto')).file).toBe(realpathSync.native(join(dir, 'team.code-workspace')))
})

it('the name rule is VS Code\'s exact extname comparison', () => {
  expect(isCodeWorkspaceName('hub.code-workspace')).toBe(true)
  expect(isCodeWorkspaceName('a.b.code-workspace')).toBe(true)
  // extname('X.CODE-WORKSPACE') is not the suffix: no case folding.
  expect(isCodeWorkspaceName('X.CODE-WORKSPACE')).toBe(false)
  // A dotfile has no extension at all, so VS Code opens it as plain text.
  expect(isCodeWorkspaceName('.code-workspace')).toBe(false)
  expect(isCodeWorkspaceName('hub.code-workspace.json')).toBe(false)
})

it('a file literally named .code-workspace is not picked up', async () => {
  const dir = scratch('dotfile')
  writeFileSync(join(dir, '.code-workspace'), '{"folders": []}')
  expect((await scanCodeWorkspace(fs, toplevel, dir, 'auto')).file).toBe(null)
  // Auto with no candidate is "not configured", not a failure: no state.
  expect(await scanCodeWorkspace(fs, toplevel, dir, 'auto')).toEqual({ file: null, roots: [] })
})

it('several candidates resolve to ambiguous rather than a guess', async () => {
  const dir = scratch('ambiguous')
  // The basename file is present too: preference must not override ambiguity.
  writeFileSync(join(dir, 'ambiguous.code-workspace'), '{"folders": []}')
  writeFileSync(join(dir, 'legacy.code-workspace'), '{"folders": []}')
  const scan = await scanCodeWorkspace(fs, toplevel, dir, 'auto')
  expect(scan.roots).toEqual([])
  expect(scan.state).toBe('ambiguous')
  expect(scan.file, 'no single file can be named').toBe(null)
})

it('an explicit name must be one segment and a workspace file', () => {
  expect(explicitCodeWorkspaceName('team.code-workspace')).toBe('team.code-workspace')
  for (const bad of ['', 'off', 'auto', '../x.code-workspace', 'a/b.code-workspace', '..', '.', 'x.json', 'x\0.code-workspace', '.code-workspace', 'X.CODE-WORKSPACE']) {
    expect(explicitCodeWorkspaceName(bad), 'must refuse ' + JSON.stringify(bad)).toBe(null)
  }
})

it('an explicit file that is a symlink out of the cwd is refused', async (t) => {
  const dir = scratch('escapes')
  const outside = join(tmp, 'outside.code-workspace')
  writeFileSync(outside, '{"folders": []}')
  const ok = linkOrSkip(t, outside, join(dir, 'escapes.code-workspace'))
  if (!ok) return
  const scan = await scanCodeWorkspace(fs, toplevel, dir, 'escapes.code-workspace')
  expect(scan.state).toBe('invalid')
  expect(scan.reason).toBe('link')
  // The candidate inside the cwd is named, not the target it points at: the
  // message has to point at the path the user can repair.
  expect(scan.file).toBe(join(realpathSync.native(dir), 'escapes.code-workspace'))
})

it('a directory where the file should be is reported as such', async () => {
  // `explicit` is the only way in: `auto` discovery filters directories out.
  const dir = scratch('dir-as-file')
  mkdirSync(join(dir, 'blocked.code-workspace'), { recursive: true })
  const scan = await scanCodeWorkspace(fs, toplevel, dir, 'blocked.code-workspace')
  expect(scan.roots).toEqual([])
  expect(scan.state).toBe('invalid')
  expect(scan.reason).toBe('not-file')
  expect(scan.file).toBe(join(realpathSync.native(dir), 'blocked.code-workspace'))
})

it('a missing explicit file is reported as missing, not swallowed', async () => {
  const scan = await scanCodeWorkspace(fs, toplevel, hub, 'missing.code-workspace')
  expect(scan.roots).toEqual([])
  expect(scan.state).toBe('missing')
  expect(scan.file).toBe(join(realpathSync.native(hub), 'missing.code-workspace'))
})

it('a malformed setting value is reported as invalid', async () => {
  // No filesystem access happens for a shape that can never name a file.
  const scan = await scanCodeWorkspace(fs, toplevel, hub, '../escape.code-workspace')
  expect(scan.roots).toEqual([])
  expect(scan.state).toBe('invalid')
  expect(scan.reason).toBe('name')
  expect(scan.file).toBe(null)
})

it('off and auto-with-no-candidate stay silent', async () => {
  const empty = scratch('empty')
  expect(await scanCodeWorkspace(fs, toplevel, empty, 'off')).toEqual({ file: null, roots: [] })
  expect(await scanCodeWorkspace(fs, toplevel, empty, 'auto')).toEqual({ file: null, roots: [] })
})

// ── resolution ────────────────────────────────────────────────────────────

it('folders resolve to work-tree tops outside the cwd, deduped and sorted', async () => {
  writeWorkspace('hub.code-workspace', JSON.stringify({
    folders: [
      { path: '../service-b' },
      { path: '../service-a', name: 'API' },
      { path: '../service-a' }, // duplicate by realpath
      { path: 'inner' }, // inside the cwd: the scan owns it
      { path: '../not-a-repo' }, // no .git
      { path: '../service-a/sub' }, // a subdirectory of a repository
      { path: '/' },
      { path: '../missing' },
    ],
  }))
  const scan = await scanCodeWorkspace(fs, toplevel, hub, 'auto')
  expect(scan.file).toBe(realpathSync.native(join(hub, 'hub.code-workspace')))
  expect(scan.roots.map(r => r.path)).toEqual(['../service-a', '../service-b'])
  expect(scan.roots.map(r => r.name)).toEqual(['service-a', 'service-b'])
  expect(scan.roots[0]!.label, 'folders[].name becomes the display label').toBe('API')
  expect(scan.roots[1]!.label).toBe(undefined)
})

it('the root ceiling bounds one file', async () => {
  const many = []
  for (let i = 0; i < CODE_WORKSPACE_MAX_ROOTS + 3; i += 1) {
    const name = `cap-${i}`
    mkdirSync(join(tmp, name), { recursive: true })
    await runGit(join(tmp, name), ['init', '-q'])
    many.push({ path: `../${name}` })
  }
  writeWorkspace('cap.code-workspace', JSON.stringify({ folders: many }))
  const scan = await scanCodeWorkspace(fs, toplevel, hub, 'cap.code-workspace')
  expect(scan.roots.length).toBe(CODE_WORKSPACE_MAX_ROOTS)
})

it('an unparsable file yields no roots and reports invalid', async () => {
  writeWorkspace('broken.code-workspace', '{ "folders": [ }')
  const scan = await scanCodeWorkspace(fs, toplevel, hub, 'broken.code-workspace')
  expect(scan.roots).toEqual([])
  expect(scan.state).toBe('invalid')
  expect(scan.reason).toBe('parse')
  expect(scan.file).toBe(join(realpathSync.native(hub), 'broken.code-workspace'))
})

it('a file that cannot be read is reported apart from one that cannot be parsed', async () => {
  writeWorkspace('unreadable.code-workspace', '{"folders": []}')
  const guarded = {
    ...createFsDeps(),
    readFile: async () => {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
    },
  }
  const scan = await scanCodeWorkspace(guarded, toplevel, hub, 'unreadable.code-workspace')
  expect(scan.roots).toEqual([])
  expect(scan.state).toBe('invalid')
  expect(scan.reason).toBe('read')
})

it('the scan cache misses after the file changes', async () => {
  // The bodies differ in length as well as content, so both halves of the
  // stamp (size, mtime) take part — the case a coarse clock would hide.
  writeWorkspace('cache.code-workspace', JSON.stringify({ folders: [{ path: '../service-a' }] }))
  const cache = new Map<string, CodeWorkspaceCacheEntry>()
  const first = await scanCodeWorkspace(fs, toplevel, hub, 'cache.code-workspace', cache)
  expect(first.roots.map(r => r.path)).toEqual(['../service-a'])
  writeWorkspace('cache.code-workspace', JSON.stringify({ folders: [{ path: '../service-b', name: 'b' }] }))
  const second = await scanCodeWorkspace(fs, toplevel, hub, 'cache.code-workspace', cache)
  expect(second.roots.map(r => r.path)).toEqual(['../service-b'])
})

it('the cache follows size and mtime, so a same-length rewrite in the same tick can go stale', async () => {
  // Pinned on purpose: the stamp is (mtimeMs, size), not a content hash. A
  // rewrite that keeps both (same length, same timestamp) is served from the
  // cache until the entry's TTL expires — a bound in time, not in file edits.
  // The test fails loudly if the key ever changes shape without the ADR
  // following.
  const body = (target: string): string => JSON.stringify({ folders: [{ path: target }] })
  expect(body('../service-a').length, 'the bodies must be the same length').toBe(body('../service-b').length)
  const file = join(hub, 'stale.code-workspace')
  // Pin both writes to the same whole-millisecond timestamp, or the second
  // write lands a fraction later and the stamp differs after all.
  const stamp = new Date(1_700_000_000_000)
  writeWorkspace('stale.code-workspace', body('../service-a'))
  utimesSync(file, stamp, stamp)
  const cache = new Map<string, CodeWorkspaceCacheEntry>()
  await scanCodeWorkspace(fs, toplevel, hub, 'stale.code-workspace', cache)
  writeWorkspace('stale.code-workspace', body('../service-b'))
  utimesSync(file, stamp, stamp)
  expect(statSync(file).mtimeMs, 'the two writes share one stamp').toBe(stamp.getTime())
  const again = await scanCodeWorkspace(fs, toplevel, hub, 'stale.code-workspace', cache)
  expect(again.roots.map(r => r.path), 'same stamp, cached answer').toEqual(['../service-a'])
})

it('the cache key includes the cwd, so two sessions sharing a file do not bleed', async (t) => {
  // The file is one realpath reached from two cwds (a symlink inside the parent
  // session). The roots depend on the cwd: the same entry is one level further
  // from the nested session, and an entry inside the cwd is dropped per cwd.
  const parent = scratch('shared')
  const child = join(parent, 'sub')
  mkdirSync(child, { recursive: true })
  const sharedFile = join(child, 'real.code-workspace')
  writeFileSync(sharedFile, JSON.stringify({ folders: [{ path: '../../service-a' }] }))
  const ok = linkOrSkip(t, sharedFile, join(parent, 'linked.code-workspace'))
  if (!ok) return
  const cache = new Map<string, CodeWorkspaceCacheEntry>()
  const fromParent = await scanCodeWorkspace(fs, toplevel, parent, 'linked.code-workspace', cache)
  const fromChild = await scanCodeWorkspace(fs, toplevel, child, 'real.code-workspace', cache)
  expect(fromParent.file, 'both resolve to the same realpath').toBe(fromChild.file)
  expect(fromParent.roots.map(r => r.path)).toEqual(['../service-a'])
  expect(fromChild.roots.map(r => r.path), 'the child computes its own relative path').toEqual(['../../service-a'])
})

it('a cached root whose directory disappeared is dropped on the next scan', async () => {
  const dir = scratch('vanishing')
  const repo = join(tmp, 'vanishing-repo')
  mkdirSync(repo, { recursive: true })
  await runGit(repo, ['init', '-q'])
  writeFileSync(join(dir, 'vanishing.code-workspace'), JSON.stringify({ folders: [{ path: '../vanishing-repo' }] }))
  const cache = new Map<string, CodeWorkspaceCacheEntry>()
  const first = await scanCodeWorkspace(fs, toplevel, dir, 'vanishing.code-workspace', cache)
  expect(first.roots.map(r => r.root)).toEqual([realpathSync.native(repo)])
  const second = await scanCodeWorkspace(fs, toplevel, dir, 'vanishing.code-workspace', cache)
  expect(second.roots.map(r => r.path), 'the untouched file keeps the cached row').toEqual(['../vanishing-repo'])
  rmSync(repo, { recursive: true, force: true })
  const third = await scanCodeWorkspace(fs, toplevel, dir, 'vanishing.code-workspace', cache)
  expect(third.roots, 'a deleted checkout cannot stay a phantom row').toEqual([])
})

it('a folder that did not resolve yet appears once the cache entry expires', async () => {
  // The workspace file can name a repository before it is cloned. The first
  // scan caches that answer under an unchanged stamp; without an expiry the
  // row would never appear — the feature's main workflow, failing silently.
  const dir = scratch('late')
  const late = join(tmp, 'late-repo')
  writeFileSync(join(dir, 'late.code-workspace'), JSON.stringify({ folders: [{ path: '../late-repo' }] }))
  const cache = new Map<string, CodeWorkspaceCacheEntry>()
  const first = await scanCodeWorkspace(fs, toplevel, dir, 'late.code-workspace', cache)
  expect(first.roots, 'nothing to list before the clone').toEqual([])
  expect(first.state, 'the file itself was recognised').toBe('applied')
  mkdirSync(late, { recursive: true })
  await runGit(late, ['init', '-q'])
  const withinTtl = await scanCodeWorkspace(fs, toplevel, dir, 'late.code-workspace', cache)
  expect(withinTtl.roots, 'inside the TTL the 30-second snapshots stay free').toEqual([])
  const realNow = Date.now
  try {
    Date.now = () => realNow() + CODE_WORKSPACE_CACHE_TTL_MS + 1
    const expired = await scanCodeWorkspace(fs, toplevel, dir, 'late.code-workspace', cache)
    expect(expired.roots.map(r => r.path), 'an expired entry is re-probed').toEqual(['../late-repo'])
  } finally {
    Date.now = realNow
  }
})

it('a path that stops being a work-tree top survives until the entry expires, then drops', async () => {
  // The hit-path revalidation only compares realpaths: a plain directory put
  // back at the same path still resolves, so the accepted window is the TTL.
  // Expiry must then run a full rescan — reading the file is what proves the
  // healed entry was not trusted again.
  const dir = scratch('ghost')
  const repo = join(tmp, 'ghost-repo')
  mkdirSync(repo, { recursive: true })
  await runGit(repo, ['init', '-q'])
  writeFileSync(join(dir, 'ghost.code-workspace'), JSON.stringify({ folders: [{ path: '../ghost-repo' }] }))
  let reads = 0
  const base = createFsDeps()
  const guarded = {
    ...base,
    readFile: async (path: string) => {
      reads += 1
      return base.readFile(path)
    },
  }
  const cache = new Map<string, CodeWorkspaceCacheEntry>()
  const first = await scanCodeWorkspace(guarded, toplevel, dir, 'ghost.code-workspace', cache)
  expect(first.roots.map(r => r.path)).toEqual(['../ghost-repo'])
  expect(reads).toBe(1)
  rmSync(repo, { recursive: true, force: true })
  mkdirSync(repo, { recursive: true })
  writeFileSync(join(repo, 'plain.txt'), 'not a repository\n')
  const withinTtl = await scanCodeWorkspace(guarded, toplevel, dir, 'ghost.code-workspace', cache)
  expect(withinTtl.roots.map(r => r.path), 'inside the TTL the row survives').toEqual(['../ghost-repo'])
  expect(reads, 'the hit path never reads the file').toBe(1)
  const realNow = Date.now
  try {
    Date.now = () => realNow() + CODE_WORKSPACE_CACHE_TTL_MS + 1
    const expired = await scanCodeWorkspace(guarded, toplevel, dir, 'ghost.code-workspace', cache)
    expect(expired.roots, 'a plain directory at the same path is not a work-tree top').toEqual([])
    expect(reads, 'expiry ran a full rescan instead of trusting the healed entry').toBe(2)
  } finally {
    Date.now = realNow
  }
})

it('the attempt ceiling bounds the probes one file can demand', async () => {
  // The root ceiling counts successes only, so a file full of entries would
  // otherwise cost a realpath and a `.git` stat per entry (plus a `rev-parse`
  // for any that carries a `.git` entry).
  const many = []
  for (let i = 0; i < CODE_WORKSPACE_MAX_ATTEMPTS + 50; i += 1) many.push({ path: `../absent-${i}` })
  writeWorkspace('attempts.code-workspace', JSON.stringify({ folders: many }))
  let realpaths = 0
  const base = createFsDeps()
  const guarded = {
    ...base,
    realpath: async (path: string) => {
      realpaths += 1
      return base.realpath(path)
    },
  }
  const scan = await scanCodeWorkspace(guarded, toplevel, hub, 'attempts.code-workspace')
  expect(scan.roots, 'none of the entries names a directory').toEqual([])
  expect(scan.state).toBe('applied')
  expect(realpaths >= CODE_WORKSPACE_MAX_ATTEMPTS, 'the scan stopped at the attempt ceiling').toBeTruthy()
  // The 3 is locate's realpath(cwd) + realpath(file) plus the scan's own
  // realpath(cwd); every further probe belongs to one folder attempt.
  expect(realpaths <= 3 + CODE_WORKSPACE_MAX_ATTEMPTS, `probed ${realpaths} paths, past the ceiling`).toBeTruthy()
})

it('off never reads a file', async () => {
  const scan = await scanCodeWorkspace(fs, toplevel, hub, 'off')
  expect(scan).toEqual({ file: null, roots: [] })
})

it('a workspace file past the size cap is invalid, and never read', async () => {
  writeWorkspace('huge.code-workspace', ' '.repeat(CODE_WORKSPACE_MAX_BYTES + 1))
  let reads = 0
  const guarded = {
    ...createFsDeps(),
    readFile: async (path: string) => {
      reads += 1
      return createFsDeps().readFile(path)
    },
  }
  const scan = await scanCodeWorkspace(guarded, toplevel, hub, 'huge.code-workspace')
  expect(scan.roots).toEqual([])
  expect(scan.state).toBe('invalid')
  expect(scan.reason).toBe('size')
  expect(reads, 'the size is known from stat, so a hostile file never enters memory').toBe(0)
})

it('the fixture file is not modified by a scan', async () => {
  const original = readFileSync(join(hub, 'hub.code-workspace'), 'utf8')
  await scanCodeWorkspace(fs, toplevel, hub, 'auto')
  expect(readFileSync(join(hub, 'hub.code-workspace'), 'utf8')).toBe(original)
})

function twoFolders (name: string): string {
  const file = `${name}.code-workspace`
  writeWorkspace(file, JSON.stringify({ folders: [{ path: '../service-a' }, { path: '../service-b' }] }))
  return file
}

it('an unanswered folder is partial, never cached, and the next healthy scan recovers', async () => {
  const file = twoFolders('unanswered')
  const cache = new Map<string, CodeWorkspaceCacheEntry>()
  const scan = await scanCodeWorkspace(fs, dir => dir === join(tmp, 'service-b') ? Promise.resolve(null) : toplevel(dir), hub, file, cache)
  expect(scan.state).toBe('applied')
  expect(scan.partial).toBe(true)
  expect(scan.roots.map(root => root.path)).toEqual(['../service-a'])
  expect(cache.size, 'unknown is not a negative cache entry').toBe(0)
  const healthy = await scanCodeWorkspace(fs, toplevel, hub, file, cache)
  expect(healthy.partial).toBe(undefined)
  expect(healthy.roots.map(root => root.path)).toEqual(['../service-a', '../service-b'])
  expect(cache.size).toBe(1)
})

it('a definitive non-repository answer is cacheable and not partial', async () => {
  const file = twoFolders('definitive')
  const cache = new Map<string, CodeWorkspaceCacheEntry>()
  const scan = await scanCodeWorkspace(fs, dir => dir === join(tmp, 'service-b') ? Promise.resolve(false) : toplevel(dir), hub, file, cache)
  expect(scan.partial).toBe(undefined)
  expect(scan.roots.map(root => root.path)).toEqual(['../service-a'])
  expect(cache.size).toBe(1)
})

it('filesystem permission failures are unanswered, not missing folders', async () => {
  const file = twoFolders('permissions')
  const target = join(tmp, 'service-b')
  for (const operation of ['realpath', 'stat'] as const) {
    const cache = new Map<string, CodeWorkspaceCacheEntry>()
    const guarded = {
      ...fs,
      [operation]: async (path: string) => {
        if (path === (operation === 'stat' ? join(target, '.git') : target)) {
          throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
        }
        return fs[operation](path)
      },
    }
    const scan = await scanCodeWorkspace(guarded, toplevel, hub, file, cache)
    expect(scan.partial, operation).toBe(true)
    expect(cache.size).toBe(0)
    expect(scan.roots.map(root => root.path)).toEqual(['../service-a'])
  }
})

it('an unanswered cached-root revalidation does not erase the cached certification', async () => {
  const file = twoFolders('cached-permissions')
  const cache = new Map<string, CodeWorkspaceCacheEntry>()
  await scanCodeWorkspace(fs, toplevel, hub, file, cache)
  const entry = [...cache.values()][0]
  const guarded = { ...fs, realpath: async (path: string) => {
    if (path === join(tmp, 'service-b')) throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
    return fs.realpath(path)
  } }
  const partial = await scanCodeWorkspace(guarded, toplevel, hub, file, cache)
  expect(partial.partial).toBe(true)
  expect(partial.roots.map(root => root.path), 'a temporary denial keeps the certified root listed').toEqual(['../service-a', '../service-b'])
  expect([...cache.values()][0], 'partial revalidation must not shrink the shared cache').toBe(entry)
  const recovered = await scanCodeWorkspace(fs, async () => expect.fail('a cache hit must not spawn git'), hub, file, cache)
  expect(recovered.roots.map(root => root.path)).toEqual(['../service-a', '../service-b'])
  expect(recovered.partial).toBe(undefined)
})

it('caller cancellation stops the scan before it writes the shared cache', async () => {
  const file = twoFolders('cancelled')
  const cache = new Map<string, CodeWorkspaceCacheEntry>()
  const controller = new AbortController()
  await expect(scanCodeWorkspace(fs, async (dir) => {
    const top = await toplevel(dir)
    if (dir === join(tmp, 'service-b')) controller.abort()
    return top
  }, hub, file, cache, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(cache.size).toBe(0)
  const recovered = await scanCodeWorkspace(fs, toplevel, hub, file, cache)
  expect(recovered.roots.length).toBe(2)
})

it('caller cancellation during cached-root revalidation cannot shrink the cache', async () => {
  const file = twoFolders('cancelled-hit')
  const cache = new Map<string, CodeWorkspaceCacheEntry>()
  await scanCodeWorkspace(fs, toplevel, hub, file, cache)
  const entry = [...cache.values()][0]
  const controller = new AbortController()
  const guarded = { ...fs, realpath: async (path: string) => {
    if (path === join(tmp, 'service-b')) {
      controller.abort()
      throw Object.assign(new Error('gone'), { code: 'ENOENT' })
    }
    return fs.realpath(path)
  } }
  await expect(scanCodeWorkspace(guarded, toplevel, hub, file, cache, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect([...cache.values()][0]).toBe(entry)
})
