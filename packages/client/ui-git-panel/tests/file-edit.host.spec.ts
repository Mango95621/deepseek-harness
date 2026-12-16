/**
 * File-browser edit: the allow-list, the encoding rules, the `file-content`
 * edit fields, and the compare-and-swap write endpoint, driven against real
 * temp directories through the production fs wiring (`createFsDeps`).
 */
import { afterAll, expect, it, vi } from 'vitest'

// Fixture repositories are built by real git subprocesses, so one case can take
// far longer than the 5 s default. The upstream runner set no limit at all.
vi.setConfig({ testTimeout: 60_000 })

import './tmp-ceiling.ts'
import { execFileSync, spawn as nodeSpawn } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, lstatSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { runQuery, createGitRunner, DEFAULT_CONFIG, normalizeConfig, snapshotForSession, writeWorkspaceFile, editInfo, encodeEdit, eolStyle } from '../src/host/index.ts'
import type { GitPanelConfig, SnapshotDeps } from '../src/host/core.ts'
import { createFsDeps } from '../src/host/fs-deps.ts'
import { resolveBrowseRoot } from '../src/host/core.ts'
import { succeeded, failed } from './result-helpers.ts'
import type { GitQuery, GitQueryResponse, GitQueryResult, GitWriteFileResult } from '../src/types.ts'
import { EDIT_MAX_BYTES, EDITABLE_EXTENSIONS, EDITABLE_FILENAMES, isEditablePath } from '../src/types.ts'
import { linkOrSkip } from './fs-helpers.ts'
import type { SubprocessLike } from '../src/host/git.ts'
import type { StandInSpawnInput } from './subprocess-double.ts'
import { spawnArgv, tailReader } from './subprocess-double.ts'

const SID = 'edit-session'
const dirs: string[] = []
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

/** child_process-backed subprocess stand-in (same face as host-integration). */
const subprocess = {
  spawn (spec: StandInSpawnInput) {
    const [program, args] = spawnArgv(spec.argv)
    const child = nodeSpawn(program, args, { cwd: spec.cwd })
    const stdin = spec.stdio?.stdin
    if (typeof stdin === 'object') child.stdin?.end(stdin.data)
    else child.stdin?.end()
    let out = ''
    let err = ''
    child.stdout?.on('data', (chunk: Buffer) => { out += chunk })
    child.stderr?.on('data', (chunk: Buffer) => { err += chunk })
    const done = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.on('error', reject)
      child.on('close', (code, signal) => resolve({ exitCode: code, signal }))
    })
    return {
      done,
      collected: {
        stdout: tailReader(() => ({ text: out, lossy: false })),
        stderr: tailReader(() => ({ text: err, lossy: false })),
      },
    }
  },
} satisfies SubprocessLike

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gp-edit-'))
  dirs.push(dir)
  return dir
}

function depsAt (dir: string, fs: SnapshotDeps['fs'] = createFsDeps()): SnapshotDeps {
  return {
    run: createGitRunner(subprocess, DEFAULT_CONFIG.timeoutMs, DEFAULT_CONFIG.maxBytes),
    fs,
    sessions: { liveCwd: () => dir, persistedMeta: async () => undefined },
  }
}

const sha = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex')

/** The payload the query must answer with, or the case fails here. */
function payloadOf<K extends GitQueryResult['kind']> (
  response: GitQueryResponse, kind: K,
): Extract<GitQueryResult, { kind: K }> {
  // A refusal has no payload to read: the caller asserts the response was ok.
  if (!response.ok) throw new Error(`expected an ok response for ${kind}`)
  // The client helper `queryAs` narrows the same way, but this spec drives host
  // endpoints and may not import the client half.
  const payload = response.value.kind === kind ? response.value as Extract<GitQueryResult, { kind: K }> : null
  if (payload === null) throw new Error(`expected a ${kind} payload`)
  return payload
}

/** One `file-content` view of a file in `dir`. */
type FileContent = Extract<GitQueryResult, { kind: 'file-content' }>

async function read (dir: string, path: string, config: GitPanelConfig = DEFAULT_CONFIG): Promise<FileContent> {
  const res = await runQuery(depsAt(dir), config, { sessionId: SID, query: { kind: 'file-content', path } })
  expect(res.ok, JSON.stringify(res)).toBe(true)
  return payloadOf(res, 'file-content')
}

function save (
  dir: string, path: string, content: string, baseSha256: string,
  config: GitPanelConfig = DEFAULT_CONFIG, fs: SnapshotDeps['fs'] = createFsDeps(),
): Promise<GitWriteFileResult> {
  return writeWorkspaceFile(depsAt(dir, fs), config, dir, { path, content, baseSha256 })
}

it('allow-list: every extension and whole name, case-insensitive; .env.* variants by prefix', () => {
  for (const ext of EDITABLE_EXTENSIONS) {
    expect(isEditablePath(`conf/app.${ext}`), ext).toBe(true)
    expect(isEditablePath(`APP.${ext.toUpperCase()}`), ext).toBe(true)
  }
  for (const name of EDITABLE_FILENAMES) {
    expect(isEditablePath(name), name).toBe(true)
    expect(isEditablePath(`sub/dir/${name}`), name).toBe(true)
  }
  expect(isEditablePath('.ENV')).toBe(true)
  // VS Code's multi-root workspace file: the extension is the whole
  // `code-workspace` segment; a file literally named `.code-workspace` is not
  // one (same rule VS Code uses to recognise the file).
  expect(isEditablePath('hub/lab.code-workspace')).toBe(true)
  expect(isEditablePath('.code-workspace')).toBe(false)
  // `.env.*` variants pass on the prefix alone: `.env.local` has no listed
  // extension, and `.env.json` / `.env.yaml` match before theirs.
  for (const name of ['.env.local', '.env.example', '.env.production', '.env.json', '.env.yaml', 'sub/.env.toml', '.ENV.LOCAL']) {
    expect(isEditablePath(name), name).toBe(true)
  }
  for (const name of ['run.sh', 'index.js', 'page.html', 'logo.svg', 'Makefile', '.json', 'notes.md.bak', 'a/.gitignore/x', '.envrc']) {
    expect(isEditablePath(name), name).toBe(false)
  }
})

it('encoding rules: eol style, UTF-8 round trip, BOM, size cap', () => {
  expect(eolStyle('a\nb\n')).toBe('lf')
  expect(eolStyle('no break')).toBe('lf')
  expect(eolStyle('a\r\nb\r\n')).toBe('crlf')
  expect(eolStyle('a\r\nb\n')).toBe('mixed')
  expect(eolStyle('a\rb')).toBe('mixed')
  expect(editInfo(Buffer.from('k=v\n'))).toEqual({ ok: true, eol: 'lf', bom: false })
  expect(editInfo(Buffer.from('\uFEFFk=v\r\n'))).toEqual({ ok: true, eol: 'crlf', bom: true })
  // GBK "中文": not valid UTF-8, a save would replace it with U+FFFD.
  expect(editInfo(Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0a]))).toEqual({ ok: false, reason: 'encoding' })
  expect(editInfo(Buffer.from('a\r\nb\n'))).toEqual({ ok: false, reason: 'mixed-eol' })
  // A NUL past the preview's 8 KB binary probe still makes the bytes non-text.
  expect(editInfo(Buffer.concat([Buffer.alloc(9000, 0x61), Buffer.from([0])]))).toEqual({ ok: false, reason: 'encoding' })
  expect(editInfo(Buffer.alloc(EDIT_MAX_BYTES, 0x61)).ok).toBe(true)
  expect(editInfo(Buffer.alloc(EDIT_MAX_BYTES + 1, 0x61))).toEqual({ ok: false, reason: 'too-large' })
  expect(encodeEdit('a\nb', 'crlf', false).toString()).toBe('a\r\nb')
  expect(encodeEdit('a\r\nb\rc', 'lf', false).toString()).toBe('a\nb\nc')
  expect([...encodeEdit('\uFEFFx', 'lf', true)], 'a BOM never doubles').toEqual([0xef, 0xbb, 0xbf, 0x78])
})

it('file-content carries sha256 + edit only for allow-listed files while editing is on', async () => {
  const dir = workspace()
  writeFileSync(join(dir, 'notes.md'), '# hi\n')
  writeFileSync(join(dir, 'run.sh'), 'echo hi\n')
  writeFileSync(join(dir, 'gbk.properties'), Buffer.from([0xd6, 0xd0, 0x3d, 0x31, 0x0a]))
  writeFileSync(join(dir, 'mixed.txt'), 'a\r\nb\n')
  writeFileSync(join(dir, 'big.json'), Buffer.alloc(EDIT_MAX_BYTES + 1, 0x20))
  const md = await read(dir, 'notes.md')
  expect(md.sha256).toBe(sha(Buffer.from('# hi\n')))
  expect(md.edit).toEqual({ ok: true, eol: 'lf', bom: false })
  const sh = await read(dir, 'run.sh')
  expect(sh.edit).toBe(undefined)
  expect(sh.sha256).toBe(undefined)
  expect((await read(dir, 'gbk.properties')).edit).toEqual({ ok: false, reason: 'encoding' })
  expect((await read(dir, 'mixed.txt')).edit).toEqual({ ok: false, reason: 'mixed-eol' })
  const big = await read(dir, 'big.json')
  expect(big.edit).toEqual({ ok: false, reason: 'too-large' })
  expect(big.sha256, 'no fingerprint for a file that cannot be edited anyway').toBe(undefined)
  const off = await read(dir, 'notes.md', { ...DEFAULT_CONFIG, allowFileEdit: false })
  expect(off.edit).toBe(undefined)
  expect(off.sha256).toBe(undefined)
})

it('allowFileEdit defaults on, unwraps volatile refs, and rides the snapshot fingerprint', async () => {
  expect(normalizeConfig({}).allowFileEdit).toBe(true)
  expect(normalizeConfig({ allowFileEdit: false }).allowFileEdit).toBe(false)
  expect(normalizeConfig({ allowFileEdit: { get: () => false } }).allowFileEdit).toBe(false)
  const dir = workspace()
  await new Promise(resolve => nodeSpawn('git', ['init', '-q'], { cwd: dir }).on('close', resolve))
  await new Promise(resolve => nodeSpawn('git', ['config', 'core.autocrlf', 'false'], { cwd: dir }).on('close', resolve))
  const on = succeeded(await snapshotForSession(depsAt(dir), DEFAULT_CONFIG, SID))
  const off = succeeded(await snapshotForSession(depsAt(dir), { ...DEFAULT_CONFIG, allowFileEdit: false }, SID))
  expect(on.value.allowFileEdit).toBe(true)
  expect(off.value.allowFileEdit).toBe(false)
  expect(on.value.stateFingerprint).not.toBe(off.value.stateFingerprint)
})

it('save writes the buffer, returns the new file-content view, and keeps CRLF / BOM / no trailing newline', async () => {
  const dir = workspace()
  const before = Buffer.from('\uFEFFa=1\r\nb=2')
  writeFileSync(join(dir, 'app.ini'), before)
  const res = succeeded(await save(dir, 'app.ini', 'a=1\nb=3', sha(before)))
  expect(res.ok, JSON.stringify(res)).toBe(true)
  const after = readFileSync(join(dir, 'app.ini'))
  expect([...after]).toEqual([...Buffer.from('\uFEFFa=1\r\nb=3')])
  expect(res.value.sha256).toBe(sha(after))
  expect(res.value.edit).toEqual({ ok: true, eol: 'crlf', bom: true })
  expect(res.value.size).toBe(after.length)
  expect(res.value.lines).toBe(2)
  expect(res.value.variant).toBe('text')
  expect(readdirSync(dir).filter(n => n.includes('.gp-')).length, 'no temp file left').toBe(0)
})

it('a stale base is refused as file-changed with the current fingerprint; resending with it succeeds', async () => {
  const dir = workspace()
  writeFileSync(join(dir, 'c.yaml'), 'a: 1\n')
  const base = sha(Buffer.from('a: 1\n'))
  writeFileSync(join(dir, 'c.yaml'), 'a: 2\n')
  const stale = failed(await save(dir, 'c.yaml', 'a: 3\n', base))
  expect(stale.ok).toBe(false)
  expect(stale.error.code).toBe('file-changed')
  expect(stale.error.currentSha256).toBe(sha(Buffer.from('a: 2\n')))
  expect(readFileSync(join(dir, 'c.yaml'), 'utf8'), 'nothing written').toBe('a: 2\n')
  const currentSha256 = stale.error.currentSha256
  if (currentSha256 === undefined) throw new Error('file-changed reports the fingerprint now on disk')
  const forced = await save(dir, 'c.yaml', 'a: 3\n', currentSha256)
  expect(forced.ok).toBe(true)
  expect(readFileSync(join(dir, 'c.yaml'), 'utf8')).toBe('a: 3\n')
})

it('an edit root precondition refuses another resolved worktree even if its file has identical bytes', async () => {
  const a = realpathSync.native(workspace())
  const b = realpathSync.native(workspace())
  const path = 'notes.md'
  for (const dir of [a, b]) writeFileSync(join(dir, path), '# same baseline\n')
  const base = await read(a, path)
  expect(base.root).toBe(a)
  const reloaded = await runQuery(depsAt(b), DEFAULT_CONFIG, { sessionId: SID, query: { kind: 'file-content', path, expectedRoot: a } })
  expect(reloaded).toEqual({ ok: false, error: { code: 'invalid-repo' } })
  const baseSha256 = base.sha256
  if (baseSha256 === undefined) throw new Error('an editable file carries its fingerprint')
  const request = { path, expectedRoot: a, content: '# draft\n', baseSha256 }
  expect(await writeWorkspaceFile(depsAt(b), DEFAULT_CONFIG, b, request)).toEqual({ ok: false, error: { code: 'invalid-repo' } })
  expect(readFileSync(join(b, path), 'utf8')).toBe('# same baseline\n')
  const saved = succeeded(await writeWorkspaceFile(depsAt(a), DEFAULT_CONFIG, a, request))
  expect(saved.ok).toBe(true)
  expect(saved.value.root).toBe(a)
})

it('a cached checkout replaced by a link does not label the new checkout as the old one', async (t) => {
  const cwd = realpathSync.native(workspace())
  const a = join(cwd, 'a')
  const b = join(cwd, 'b')
  const path = 'notes.md'
  for (const root of [a, b]) {
    mkdirSync(root)
    execFileSync('git', ['init', '-q'], { cwd: root })
    execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: root })
    writeFileSync(join(root, path), '# same baseline\n')
  }
  writeFileSync(join(b, 'only-b.txt'), 'B only')
  const d = { ...depsAt(cwd), rootCache: new Map() }
  const sample = () => snapshotForSession(d, DEFAULT_CONFIG, SID, { repo: 'a' })
  const query = (query: GitQuery): Promise<GitQueryResponse> => runQuery(d, DEFAULT_CONFIG, { sessionId: SID, repo: 'a', query })
  expect(succeeded(await sample()).value.root).toBe(a)
  const before = await query({ kind: 'file-content', path })
  expect(payloadOf(before, 'file-content').root).toBe(a)
  renameSync(a, join(cwd, 'old-a'))
  if (!linkOrSkip(t, b, a, 'dir')) return

  const nextSample = await sample()
  expect(!nextSample.ok || nextSample.value.root === b, 'a sample cannot use A’s identity for B’s Git status').toBeTruthy()
  const listed = await query({ kind: 'dir-list', path: '' })
  const listing = listed.ok && listed.value.kind === 'dir-list' ? listed.value : null
  expect(listing === null || listing.root === b, 'a listing cannot use A’s identity for B’s dirents').toBeTruthy()
  const reloaded = await query({ kind: 'file-content', path, expectedRoot: a })
  expect(reloaded.ok, 'the draft may not rebase on B').toBe(false)
  const root = await resolveBrowseRoot(d, SID, 'a')
  if (root.ok) {
    expect(root.root).toBe(b)
    const sha256 = payloadOf(before, 'file-content').sha256
    if (sha256 === undefined) throw new Error('an editable file carries its fingerprint')
    const saved = await writeWorkspaceFile(d, DEFAULT_CONFIG, root.root, { path, expectedRoot: a, baseSha256: sha256, content: '# draft\n' })
    expect(saved.ok).toBe(false)
  }
  expect(readFileSync(join(b, path), 'utf8')).toBe('# same baseline\n')
})

it('two concurrent saves from one base: exactly one wins, the other gets file-changed', async () => {
  const dir = workspace()
  writeFileSync(join(dir, 'r.txt'), 'x\n')
  const base = sha(Buffer.from('x\n'))
  const results = await Promise.all([save(dir, 'r.txt', 'one\n', base), save(dir, 'r.txt', 'two\n', base)])
  expect(results.filter(r => r.ok).length).toBe(1)
  expect(results.filter(r => !r.ok && r.error.code === 'file-changed').length).toBe(1)
})

it('refusals write nothing: type, path, .git, disabled, too large, encoding', async () => {
  const dir = workspace()
  mkdirSync(join(dir, '.git'))
  writeFileSync(join(dir, '.git', 'config.toml'), 'x')
  writeFileSync(join(dir, 'run.sh'), 'echo\n')
  writeFileSync(join(dir, 'gbk.txt'), Buffer.from([0xd6, 0xd0, 0x0a]))
  writeFileSync(join(dir, 'ok.md'), 'x\n')
  const okBase = sha(Buffer.from('x\n'))
  const code = async (p: Promise<GitWriteFileResult>): Promise<string | undefined> => {
    const result = await p
    return result.ok ? undefined : result.error.code
  }
  expect(await code(save(dir, 'run.sh', 'rm -rf /\n', sha(Buffer.from('echo\n'))))).toBe('not-editable')
  expect(await code(save(dir, '../outside.md', 'x', okBase))).toBe('invalid-path')
  expect(await code(save(dir, '/etc/hosts.txt', 'x', okBase))).toBe('invalid-path')
  expect(await code(save(dir, '.git/config.toml', 'x', sha(Buffer.from('x'))))).toBe('invalid-path')
  expect(await code(save(dir, 'missing.md', 'x', okBase))).toBe('file-not-found')
  expect(await code(save(dir, 'ok.md', 'y\n', okBase, { ...DEFAULT_CONFIG, allowFileEdit: false }))).toBe('edit-disabled')
  expect(await code(save(dir, 'ok.md', 'y\n', 'not-a-hash'))).toBe('not-editable')
  const reason = async (p: Promise<GitWriteFileResult>): Promise<Array<string | undefined>> => {
    const result = await p
    return result.ok ? [undefined, undefined] : [result.error.code, result.error.reason]
  }
  expect(await reason(save(dir, 'ok.md', 'a'.repeat(EDIT_MAX_BYTES + 1), okBase))).toEqual(['not-editable', 'too-large'])
  expect(await reason(save(dir, 'ok.md', '中'.repeat(Math.floor(EDIT_MAX_BYTES / 3) + 1), okBase)), 'the byte size counts, not the text length').toEqual(['not-editable', 'too-large'])
  expect(await reason(save(dir, 'gbk.txt', 'x\n', sha(Buffer.from([0xd6, 0xd0, 0x0a]))))).toEqual(['not-editable', 'encoding'])
  expect(readFileSync(join(dir, 'run.sh'), 'utf8')).toBe('echo\n')
  expect(readFileSync(join(dir, 'ok.md'), 'utf8')).toBe('x\n')
})

it('.env variants are editable: .env.local on the prefix, .env.json on its extension', async () => {
  const dir = workspace()
  writeFileSync(join(dir, '.env.local'), 'K=1\n')
  const info = await read(dir, '.env.local')
  expect(info.edit?.ok).toBe(true)
  expect(info.sha256).toBe(sha(Buffer.from('K=1\n')))
  const saved = await save(dir, '.env.local', 'K=2\n', sha(Buffer.from('K=1\n')))
  expect(saved.ok, JSON.stringify(saved)).toBe(true)
  expect(readFileSync(join(dir, '.env.local'), 'utf8')).toBe('K=2\n')
  writeFileSync(join(dir, '.env.json'), '{"a":1}\n')
  expect((await read(dir, '.env.json')).edit?.ok).toBe(true)
  // A name outside the list still refuses, fingerprint or not.
  writeFileSync(join(dir, '.envrc'), 'export A=1\n')
  expect(failed(await save(dir, '.envrc', 'export B=1\n', sha(Buffer.from('export A=1\n')))).error.code).toBe('not-editable')
  expect(readFileSync(join(dir, '.envrc'), 'utf8')).toBe('export A=1\n')
})

it('links: an allow-listed name may not lead to a script; an in-root link writes its target and stays a link', async (t) => {
  if (process.platform === 'win32') { t.skip('symlinks need privileges on Windows'); return }
  const dir = workspace()
  const outside = workspace()
  mkdirSync(join(dir, 'docs'))
  writeFileSync(join(dir, 'run.sh'), 'echo\n')
  writeFileSync(join(dir, 'docs', 'b.md'), 'b\n')
  writeFileSync(join(outside, 'secret.md'), 's\n')
  symlinkSync('run.sh', join(dir, 'a.md'))
  symlinkSync('notes/b.md', join(dir, 'link.md'))
  symlinkSync(join(outside, 'secret.md'), join(dir, 'out.md'))
  expect((await read(dir, 'a.md')).edit, 'the read offers no edit for a link to a script').toBe(undefined)
  expect(failed(await save(dir, 'a.md', 'x', sha(Buffer.from('echo\n')))).error.code).toBe('not-editable')
  expect(failed(await save(dir, 'out.md', 'x', sha(Buffer.from('s\n')))).error.code).toBe('invalid-path')
  const res = succeeded(await save(dir, 'link.md', 'B\n', sha(Buffer.from('b\n'))))
  expect(res.ok, JSON.stringify(res)).toBe(true)
  expect(readFileSync(join(dir, 'docs', 'b.md'), 'utf8')).toBe('B\n')
  expect(lstatSync(join(dir, 'link.md')).isSymbolicLink()).toBe(true)
  expect(readFileSync(join(outside, 'secret.md'), 'utf8')).toBe('s\n')
  expect(readFileSync(join(dir, 'run.sh'), 'utf8')).toBe('echo\n')
})

it('permission bits survive the atomic replace', async (t) => {
  if (process.platform === 'win32') { t.skip('POSIX modes only'); return }
  const dir = workspace()
  // Group-writable bits are what the usual 022 umask strips from `open`'s
  // mode, so only the explicit chmod can carry them over.
  for (const mode of [0o600, 0o664, 0o666]) {
    const name = `m${mode.toString(8)}.txt`
    writeFileSync(join(dir, name), 'k\n')
    chmodSync(join(dir, name), mode)
    const res = succeeded(await save(dir, name, 'k2\n', sha(Buffer.from('k\n'))))
    expect(res.ok, JSON.stringify(res)).toBe(true)
    expect(statSync(join(dir, name)).mode & 0o777, name).toBe(mode)
  }
})

it('a read-only file is offered and saved as read-only, and stays untouched', async (t) => {
  if (process.platform === 'win32') { t.skip('POSIX modes only'); return }
  if (process.getuid?.() === 0) { t.skip('root may write any file'); return }
  const dir = workspace()
  writeFileSync(join(dir, 'ro.json'), '{}\n')
  chmodSync(join(dir, 'ro.json'), 0o444)
  const view = await read(dir, 'ro.json')
  expect(view.edit).toEqual({ ok: false, reason: 'read-only' })
  const res = failed(await save(dir, 'ro.json', '{"a":1}\n', sha(Buffer.from('{}\n'))))
  expect([res.error.code, res.error.reason]).toEqual(['not-editable', 'read-only'])
  expect(readFileSync(join(dir, 'ro.json'), 'utf8')).toBe('{}\n')
  expect(statSync(join(dir, 'ro.json')).mode & 0o777).toBe(0o444)
})

const errno = (code: string, path: string): Error & { code: string } => Object.assign(new Error(`${code}: injected, '${path}'`), { code })

it('a failed rename removes the temp file, leaves the target untouched, and reports the errno only', async () => {
  const dir = workspace()
  writeFileSync(join(dir, 'f.toml'), 'a = 1\n')
  for (const [code, wire] of [['EXDEV', 'write-failed'], ['EACCES', 'write-denied'], ['EROFS', 'write-denied']] as const) {
    const fs = { ...createFsDeps(), rename: async (from: string) => { throw errno(code, from) } }
    const res = await save(dir, 'f.toml', 'a = 2\n', sha(Buffer.from('a = 1\n')), DEFAULT_CONFIG, fs)
    expect(res, 'no path in the wire error').toEqual({ ok: false, error: { code: wire, message: code } })
    expect(readdirSync(dir)).toEqual(['f.toml'])
    expect(readFileSync(join(dir, 'f.toml'), 'utf8')).toBe('a = 1\n')
  }
})

it('a temp name that is already taken is left alone', async () => {
  const dir = workspace()
  writeFileSync(join(dir, 'g.txt'), 'x\n')
  const temp: { path: string | null } = { path: null }
  const fs = {
    ...createFsDeps(),
    writeExclusive: async (path: string) => {
      temp.path = path
      writeFileSync(path, 'not ours')
      throw errno('EEXIST', path)
    },
  }
  const res = await save(dir, 'g.txt', 'y\n', sha(Buffer.from('x\n')), DEFAULT_CONFIG, fs)
  expect(res).toEqual({ ok: false, error: { code: 'write-failed', message: 'EEXIST' } })
  const taken = temp.path
  if (taken === null) throw new Error('the temp write was attempted')
  expect(readFileSync(taken, 'utf8')).toBe('not ours')
  expect(readFileSync(join(dir, 'g.txt'), 'utf8')).toBe('x\n')
})

it('a failed temp write removes the partial temp file and reports the errno only', async () => {
  const dir = workspace()
  writeFileSync(join(dir, 'h.txt'), 'x\n')
  let partial: string | null = null
  const fs = {
    ...createFsDeps(),
    writeExclusive: async (path: string, data: Buffer) => {
      // A write that dies mid-way (ENOSPC) leaves the file it opened behind.
      partial = path
      writeFileSync(path, data.subarray(0, 3))
      throw errno('ENOSPC', path)
    },
  }
  const res = await save(dir, 'h.txt', 'y\n', sha(Buffer.from('x\n')), DEFAULT_CONFIG, fs)
  expect(res).toEqual({ ok: false, error: { code: 'write-failed', message: 'ENOSPC' } })
  expect(partial).not.toBe(null)
  expect(readdirSync(dir), 'the partial temp file is removed').toEqual(['h.txt'])
  expect(readFileSync(join(dir, 'h.txt'), 'utf8')).toBe('x\n')
})
