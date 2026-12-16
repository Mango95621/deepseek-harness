/**
 * The editor save path: every refusal before a byte is written, and the two
 * cleanup paths behind it.
 *
 * The write is a compare-and-swap against the version the edit started from, so
 * the cases here are the ones where the swap must NOT happen — a stale base, a
 * target that is not a plain editable file, a read-only file, a failure in the
 * temp-file step — plus the success that reports what is now on disk. The
 * filesystem face is injected, so a failure is scripted rather than provoked.
 */
import { createHash } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { DEFAULT_CONFIG, type GitPanelConfig, type SnapshotDeps } from '../src/host/core.ts'
import { writeWorkspaceFile } from '../src/host/write-file.ts'
import { EDIT_MAX_BYTES } from '../src/types.ts'
import { failed, succeeded } from './result-helpers.ts'

const ROOT = process.platform === 'win32' ? 'C:\\repo' : '/repo'
const PAST_CAP = 'x'.repeat(EDIT_MAX_BYTES + 1)
/** What the injected face already holds on disk, and the fingerprint of it. */
const ON_DISK = Buffer.from('old\n')
const BASE = createHash('sha256').update(ON_DISK).digest('hex')

/** sha256 (hex) of one buffer, as the host computes it. */
function sha256Of (bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** The filesystem answers one save can ask for; every one is overridable. */
interface Face {
  readonly realpaths?: Readonly<Record<string, string | Error>>
  readonly stat?: (path: string) => Promise<{ mtimeMs: number; size: number; mode: number; isFile(): boolean; isDirectory(): boolean }>
  readonly readFile?: (path: string) => Promise<Buffer>
  readonly writable?: (path: string) => Promise<boolean>
  readonly writeExclusive?: (path: string, data: Buffer, mode: number) => Promise<void>
  readonly rename?: (from: string, to: string) => Promise<void>
}

/** A host deps face over the given answers; git is never reached by this path. */
function depsFor (face: Face): { readonly deps: SnapshotDeps; readonly removed: string[] } {
  const removed: string[] = []
  const deps: SnapshotDeps = {
    run: { run: async () => { throw new Error('this endpoint runs no git command') } },
    fs: {
      realpath: async (path) => {
        const answer = face.realpaths?.[path]
        if (answer instanceof Error) throw answer
        return answer ?? path
      },
      stat: face.stat ?? (async () => ({ mtimeMs: 1, size: 3, mode: 0o100644, isFile: () => true, isDirectory: () => false })),
      lstat: async () => ({ isFile: () => false, isDirectory: () => false, isSymbolicLink: () => false }),
      readFile: face.readFile ?? (async () => Buffer.from('old\n')),
      symlinkTarget: async () => null,
      readdir: async () => [],
      remove: async (path) => { removed.push(path) },
      writeExclusive: face.writeExclusive ?? (async () => undefined),
      rename: face.rename ?? (async () => undefined),
      unlink: async (path) => { removed.push(path) },
      writable: face.writable ?? (async () => true),
    },
    sessions: { liveCwd: () => ROOT, persistedMeta: async () => undefined },
  }
  return { deps, removed }
}

/** One save request, with the fields each case varies. */
function save (overrides: Partial<{ path: string; content: string; baseSha256: string; expectedRoot: string }> = {}): {
  readonly path: string
  readonly content: string
  readonly baseSha256: string
  readonly expectedRoot?: string
} {
  return { path: 'notes.md', content: 'new\n', baseSha256: BASE, ...overrides }
}

function config (overrides: Partial<GitPanelConfig> = {}): GitPanelConfig {
  return { ...DEFAULT_CONFIG, ...overrides }
}

it('refuses a save when editing is turned off or the checkout moved', async () => {
  const { deps } = depsFor({})
  expect(await writeWorkspaceFile(deps, config({ allowFileEdit: false }), ROOT, save()))
    .toEqual({ ok: false, error: { code: 'edit-disabled' } })
  const moved = await writeWorkspaceFile(deps, config(), ROOT, save({ expectedRoot: ROOT + '-other' }))
  expect(moved).toEqual({ ok: false, error: { code: 'invalid-repo' } })
})

it('refuses a path that escapes the root, names git’s directory, or is not editable', async () => {
  const { deps } = depsFor({})
  for (const path of ['../outside.md', '/etc/passwd.md', 'nested/../../x.md']) {
    expect((await writeWorkspaceFile(deps, config(), ROOT, save({ path }))) as { ok: false }).toMatchObject({ error: { code: 'invalid-path' } })
  }
  expect((await writeWorkspaceFile(deps, config(), ROOT, save({ path: '.git/config' }))) as { ok: false })
    .toMatchObject({ error: { code: 'invalid-path' } })
  expect((await writeWorkspaceFile(deps, config(), ROOT, save({ path: 'run.sh' }))) as { ok: false })
    .toMatchObject({ error: { code: 'not-editable' } })
})

it('refuses a base fingerprint that is not a sha256', async () => {
  const { deps } = depsFor({})
  for (const baseSha256 of ['', 'abc', 'A'.repeat(64), 'z'.repeat(64)]) {
    expect((await writeWorkspaceFile(deps, config(), ROOT, save({ baseSha256 }))) as { ok: false })
      .toMatchObject({ error: { code: 'not-editable' } })
  }
})

it('refuses content over the editor ceiling before touching the disk', async () => {
  const { deps, removed } = depsFor({})
  const blocked = failed(await writeWorkspaceFile(deps, config(), ROOT, save({ content: PAST_CAP })))
  expect(blocked.error).toEqual({ code: 'not-editable', reason: 'too-large' })
  expect(removed, 'nothing was created or removed').toEqual([])
})

it('refuses a target that is missing, outside the root, or not an editable name', async () => {
  const missing = depsFor({ realpaths: { [ROOT + sep('notes.md')]: Object.assign(new Error('gone'), { code: 'ENOENT' }) } })
  expect(await writeWorkspaceFile(missing.deps, config(), ROOT, save())).toEqual({ ok: false, error: { code: 'file-not-found' } })

  const outside = depsFor({ realpaths: { [ROOT + sep('notes.md')]: sep('elsewhere') + sep('notes.md') } })
  expect((await writeWorkspaceFile(outside.deps, config(), ROOT, save())) as { ok: false })
    .toMatchObject({ error: { code: 'invalid-path' } })

  // A link inside the root may still lead an allow-listed name to a script.
  const linked = depsFor({ realpaths: { [ROOT + sep('notes.md')]: ROOT + sep('deploy.sh') } })
  expect((await writeWorkspaceFile(linked.deps, config(), ROOT, save())) as { ok: false })
    .toMatchObject({ error: { code: 'not-editable' } })
})

it('refuses a target that is not a plain file, or is too large on disk', async () => {
  const directory = depsFor({ stat: async () => ({ mtimeMs: 1, size: 3, mode: 0o40755, isFile: () => false, isDirectory: () => true }) })
  expect((await writeWorkspaceFile(directory.deps, config(), ROOT, save())) as { ok: false })
    .toMatchObject({ error: { code: 'not-editable' } })

  const huge = depsFor({
    stat: async () => ({ mtimeMs: 1, size: EDIT_MAX_BYTES + 1, mode: 0o100644, isFile: () => true, isDirectory: () => false }),
  })
  expect((await writeWorkspaceFile(huge.deps, config(), ROOT, save())) as { ok: false })
    .toMatchObject({ error: { code: 'not-editable', reason: 'too-large' } })
})

it('reports a stat failure through its errno, keeping the OS message out of the wire', async () => {
  const cases: readonly (readonly [string, string])[] = [['ENOENT', 'file-not-found'], ['EACCES', 'write-denied'], ['EPERM', 'write-denied'], ['EROFS', 'write-denied'], ['EMFILE', 'write-failed']]
  for (const [errno, code] of cases) {
    const { deps } = depsFor({ stat: async () => { throw Object.assign(new Error(`open ${ROOT}: ${errno}`), { code: errno }) } })
    const failure = failed(await writeWorkspaceFile(deps, config(), ROOT, save()))
    expect(failure.error.code, errno).toBe(code)
    expect(JSON.stringify(failure.error), 'no absolute path travels').not.toContain(ROOT)
  }
  // An error carrying no errno code is still a failure, named as unknown.
  const codeless = depsFor({ stat: async () => { throw new Error('no code here') } })
  expect(await writeWorkspaceFile(codeless.deps, config(), ROOT, save())).toEqual({ ok: false, error: { code: 'write-failed', message: 'unknown' } })
})

it('refuses a file this process may not write', async () => {
  const { deps, removed } = depsFor({ writable: async () => false })
  expect((await writeWorkspaceFile(deps, config(), ROOT, save())) as { ok: false })
    .toMatchObject({ error: { code: 'not-editable', reason: 'read-only' } })
  expect(removed).toEqual([])
})

it('refuses a save whose base no longer matches what is on disk', async () => {
  const bytes = Buffer.from('someone else wrote this\n')
  const { deps } = depsFor({ readFile: async () => bytes })
  const conflicted = failed(await writeWorkspaceFile(deps, config(), ROOT, save()))
  expect(conflicted.error).toEqual({ code: 'file-changed', currentSha256: sha256Of(bytes) })
})

it('refuses to save a buffer the editor cannot round-trip, and a read that fails', async () => {
  const binary = depsFor({ readFile: async () => Buffer.from([0x00, 0x01]) })
  const binarySha = sha256Of(Buffer.from([0x00, 0x01]))
  expect((await writeWorkspaceFile(binary.deps, config(), ROOT, save({ baseSha256: binarySha }))) as { ok: false })
    .toMatchObject({ error: { code: 'not-editable', reason: 'encoding' } })

  const unreadable = depsFor({ readFile: async () => { throw Object.assign(new Error('read only'), { code: 'EACCES' }) } })
  expect((await writeWorkspaceFile(unreadable.deps, config(), ROOT, save())) as { ok: false })
    .toMatchObject({ error: { code: 'write-denied' } })
})

it('cleans up the temp file it could not place, and leaves a taken name alone', async () => {
  const taken = depsFor({ writeExclusive: async () => { throw Object.assign(new Error('exists'), { code: 'EEXIST' }) } })
  expect((await writeWorkspaceFile(taken.deps, config(), ROOT, save())) as { ok: false })
    .toMatchObject({ error: { code: 'write-failed' } })
  expect(taken.removed, 'the entry that was already there is not ours to remove').toEqual([])

  const failedCreate = depsFor({ writeExclusive: async () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }) } })
  expect((await writeWorkspaceFile(failedCreate.deps, config(), ROOT, save())) as { ok: false })
    .toMatchObject({ error: { code: 'write-failed' } })
  expect(failedCreate.removed, 'a partial temp file is cleaned up').toHaveLength(1)

  const failedRename = depsFor({ rename: async () => { throw Object.assign(new Error('nope'), { code: 'EPERM' }) } })
  expect((await writeWorkspaceFile(failedRename.deps, config(), ROOT, save())) as { ok: false })
    .toMatchObject({ error: { code: 'write-denied' } })
  expect(failedRename.removed).toHaveLength(1)
})

it('reports the write failure even when the temp file cannot be cleaned up', async () => {
  // A cleanup that fails as well must not replace the reason the save failed.
  for (const face of [
    { writeExclusive: async () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }) } },
    { rename: async () => { throw Object.assign(new Error('nope'), { code: 'EPERM' }) } },
  ]) {
    const { deps: base, removed } = depsFor({ ...face })
    const stubborn: SnapshotDeps = {
      ...base,
      fs: { ...base.fs, unlink: async (path) => { removed.push(path); throw new Error('cleanup refused') } },
    }
    const result = await writeWorkspaceFile(stubborn, config(), ROOT, save())
    expect(result.ok).toBe(false)
    expect(removed).toHaveLength(1)
  }
})

it('saves the bytes in the file’s own style and reports what is now on disk', async () => {
  const crlf = Buffer.from('one\r\ntwo\r\n')
  const { deps, removed } = depsFor({
    readFile: async () => crlf,
    writable: async () => true,
    // The post-rename stat is the one that decides the reported mtime.
    stat: async () => ({ mtimeMs: 1234.6, size: crlf.length, mode: 0o100644, isFile: () => true, isDirectory: () => false }),
  })
  const saved = succeeded(await writeWorkspaceFile(deps, config(), ROOT, save({
    content: 'one\ntwo\nthree\n',
    baseSha256: sha256Of(crlf),
  })))
  expect(saved.ok).toBe(true)
  expect(saved.value).toMatchObject({ kind: 'file-content', path: 'notes.md', root: ROOT, variant: 'text', lines: 3, mtimeMs: 1235 })
  expect(saved.value.content, 'the editor’s LF buffer is written back as CRLF').toBe('one\r\ntwo\r\nthree\r\n')
  expect(saved.value.sha256).toBe(sha256Of(Buffer.from('one\r\ntwo\r\nthree\r\n')))
  expect(removed, 'the temp file became the target').toEqual([])
})

it('runs two saves of one file one after the other', async () => {
  // The per-realpath queue is what keeps the second save's compare-and-swap
  // honest: it must compare against what the first save wrote, not against the
  // bytes both of them read.
  let reads = 0
  const { deps } = depsFor({
    readFile: async () => { reads += 1; return reads === 1 ? ON_DISK : Buffer.from('new\n') },
  })
  const [first, second] = await Promise.all([
    writeWorkspaceFile(deps, config(), ROOT, save({ content: 'new\n', baseSha256: BASE })),
    writeWorkspaceFile(deps, config(), ROOT, save({ content: 'third\n', baseSha256: BASE })),
  ])
  expect(first.ok).toBe(true)
  expect(failed(second).error).toMatchObject({ code: 'file-changed' })
})

it('refuses content whose encoded bytes are over the ceiling', async () => {
  // The code-unit length is under the cap while the UTF-8 bytes are not.
  const { deps, removed } = depsFor({})
  const blocked = failed(await writeWorkspaceFile(deps, config(), ROOT, save({ content: 'é'.repeat(EDIT_MAX_BYTES) })))
  expect(blocked.error).toEqual({ code: 'not-editable', reason: 'too-large' })
  expect(removed).toEqual([])
})

it('reports a save whose post-rename stat fails without failing the save', async () => {
  const bytes = Buffer.from('old\n')
  const stat = vi.fn()
    .mockResolvedValueOnce({ mtimeMs: 1, size: bytes.length, mode: 0o100644, isFile: () => true, isDirectory: () => false })
    .mockRejectedValueOnce(Object.assign(new Error('gone'), { code: 'ENOENT' }))
  const { deps } = depsFor({ readFile: async () => bytes, stat })
  const saved = succeeded(await writeWorkspaceFile(deps, config(), ROOT, save({ content: 'new\n', baseSha256: sha256Of(bytes) })))
  expect(saved.ok).toBe(true)
  expect(saved.value.mtimeMs).toBeGreaterThan(0)
})

/** `sep`-independent path join for the two spellings this suite needs. */
function sep (name: string): string {
  return process.platform === 'win32' ? '\\' + name : '/' + name
}
