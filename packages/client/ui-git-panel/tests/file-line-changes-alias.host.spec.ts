/**
 * The line-change gutter when Git's answer is not the one the browse root
 * holds: a different spelling of the path, or output the comparison has to
 * refuse.
 *
 * `readFileLineChanges` decorates a preview only after proving that Git's
 * spelling names the same entry; the proof has a deadline because a filesystem
 * probe cannot be cancelled mid-operation, and the caller's abort has to stop
 * the wait instead. Everything here is scripted: the real-git suite reaches the
 * spelling family only where the host's filesystem happens to precompose the
 * name (the Windows runner skips it), and it cannot produce a cancelled,
 * timed-out or malformed answer on demand. Scripting also lets the abort land
 * deterministically instead of at the end of the in-file budget.
 */
import { createHash } from 'node:crypto'
import { join, sep } from 'node:path'
import { expect, it } from 'vitest'

import './tmp-ceiling.ts'
import { diffSourceLines, readFileLineChanges, sourceLines } from '../src/host/file-line-changes.ts'
import { isWorktreePathAlias } from '../src/host/worktree-path-aliases.ts'
import { FILE_LINE_CHANGES_MAX_LINES } from '../src/types.ts'
import type { SnapshotDeps } from '../src/host/core.ts'
import type { GitRunResult } from '../src/host/git.ts'
import { result, stubRunner } from './host-core-support.host.ts'
import { fsWith, tempDir } from './queries-harness.host.ts'

/** The committed baseline most cases compare the preview against. */
const BASELINE = 'base\n'
/** The content the preview shows; it differs from the baseline on line 1. */
const PREVIEW = 'changed\n'
const HEAD_OID = 'a'.repeat(40)

/** Git's spelling of the file: precomposed, with an upper-case letter. */
const GIT_PATH = 'Café.md'
/** The browse root's spelling of the same file: decomposed. */
const NATIVE_PATH = GIT_PATH.normalize('NFD')

/** One content blob, with the object id Git would have stored for it. */
interface Blob {
  readonly gitPath: string
  readonly content: string
  readonly oid: string
}

/**
 * The blob Git holds for one baseline text.
 * @param content - the committed bytes.
 * @param gitPath - the spelling the index and tree rows report.
 * @param algorithm - the hash the repository uses; `sha256` in a modern object format.
 * @returns the blob and its object id.
 */
function blobFor (content: string, gitPath: string, algorithm: 'sha1' | 'sha256' = 'sha1'): Blob {
  const size = Buffer.byteLength(content)
  const oid = createHash(algorithm).update(`blob ${size}\0`).update(content).digest('hex')
  return { gitPath, content, oid }
}

/** One NUL-terminated index or tree row. */
function row (meta: string, path: string): string {
  return `${meta}\t${path}\0`
}

/** One answer a case scripts in place of the default for a command. */
type Override = readonly [key: string, answer: GitRunResult]

/**
 * The runner answers the optional comparison's command sequence for one file.
 * @param blob - the baseline the repository holds for the file.
 * @param overrides - per-command answers, matched on a substring of the argv
 * and consulted before the defaults.
 * @param onCall - an observer for each command line, for abort choreography.
 * @returns the recording runner.
 */
function flcRunner (blob: Blob, overrides: readonly Override[] = [], onCall?: (line: string) => void): SnapshotDeps['run'] {
  const size = Buffer.byteLength(blob.content)
  return stubRunner((argv) => {
    const line = argv.join(' ')
    onCall?.(line)
    for (const [key, answer] of overrides) if (line.includes(key)) return answer
    if (line.includes('ls-files')) return result(0, row(`100644 ${blob.oid} 0`, blob.gitPath))
    if (line.includes('ls-tree')) return result(0, row(`100644 blob ${blob.oid} ${size}`, blob.gitPath))
    // Answers the current-attribute probe and the historical `--source` one.
    if (line.includes('check-attr')) return result(0, `${blob.gitPath}\0text\0auto\0`)
    if (line.includes('check-ignore')) return result(1)
    if (line.includes('cat-file')) return result(0, blob.content)
    if (line.includes('rev-parse')) return result(0, `${HEAD_OID}\n`)
    return result(0)
  })
}

/** Every realpath request one case made, in order. */
interface Probes {
  readonly paths: string[]
}

/**
 * The filesystem face the spelling proof probes, where Git's spelling resolves
 * to the native one.
 * @param root - the browse root both spellings are relative to.
 * @param nativePath - the spelling the root actually holds.
 * @param probes - collects every realpath request.
 * @param onRealpath - runs on each realpath request, before it answers.
 * @returns the filesystem face.
 */
function aliasFs (root: string, nativePath: string, probes: Probes, onRealpath: () => void = () => {}): SnapshotDeps['fs'] {
  const resolved = join(root, nativePath)
  return fsWith({
    realpath: async (path: string) => { probes.paths.push(path); onRealpath(); return resolved },
    lstat: async () => ({ isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false }),
  })
}

/**
 * Host capabilities for one case; only the runner and the probes are read.
 * @param root - the session's working directory.
 * @param run - the scripted runner.
 * @param fs - the scripted filesystem face.
 * @param signal - the caller's abort signal, when the case passes one.
 * @returns the dependency face `readFileLineChanges` consumes.
 */
function depsFor (root: string, run: SnapshotDeps['run'], fs: SnapshotDeps['fs'], signal?: AbortSignal): SnapshotDeps {
  return {
    run,
    fs,
    sessions: { liveCwd: () => root, persistedMeta: async () => undefined },
    ...(signal === undefined ? {} : { signal }),
  }
}

const NO_PROBES: Probes = { paths: [] }

it('a path whose Git spelling differs only in form is decorated once the proof holds', async () => {
  const root = tempDir('gp-flc-alias-')
  const probes: Probes = { paths: [] }
  const view = await readFileLineChanges(
    depsFor(root, flcRunner(blobFor(BASELINE, GIT_PATH)), aliasFs(root, NATIVE_PATH, probes)),
    root, NATIVE_PATH, Buffer.from(PREVIEW), PREVIEW,
  )
  expect(view.lineChangesHead).toBe(HEAD_OID)
  expect(view.lineChanges).toEqual([{ kind: 'modified', start: 1, count: 1 }])
  // The proof asked about Git's spelling under the root, never an absolute one.
  expect(probes.paths).toContain(join(root, GIT_PATH))
  expect(probes.paths.every(probe => probe.startsWith(root + sep))).toBe(true)
})

it('a baseline stored under the sha256 object format is verified with sha256', async () => {
  const root = tempDir('gp-flc-sha256-')
  const view = await readFileLineChanges(
    depsFor(root, flcRunner(blobFor(BASELINE, GIT_PATH, 'sha256')), aliasFs(root, NATIVE_PATH, NO_PROBES)),
    root, NATIVE_PATH, Buffer.from(PREVIEW), PREVIEW,
  )
  expect(view.lineChanges).toEqual([{ kind: 'modified', start: 1, count: 1 }])
})

it('an aborted caller stops waiting for the spelling proof', async () => {
  const root = tempDir('gp-flc-abort-')
  const controller = new AbortController()
  const probes: Probes = { paths: [] }
  // A filesystem probe cannot be cancelled mid-operation, so the proof is given
  // a deadline instead: the abort has to win the race against a probe that
  // never answers.
  const fs = fsWith({
    realpath: (path: string): Promise<string> => {
      probes.paths.push(path)
      controller.abort()
      return new Promise<string>(() => {})
    },
    lstat: async () => ({ isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false }),
  })
  const view = await readFileLineChanges(
    depsFor(root, flcRunner(blobFor(BASELINE, GIT_PATH)), fs, controller.signal),
    root, NATIVE_PATH, Buffer.from(PREVIEW), PREVIEW,
  )
  expect(view).toEqual({})
  expect(probes.paths).toEqual([join(root, GIT_PATH)])
})

it('a caller already aborted makes no git run at all', async () => {
  const root = tempDir('gp-flc-prealbort-')
  const controller = new AbortController()
  controller.abort()
  const probes: Probes = { paths: [] }
  const view = await readFileLineChanges(
    depsFor(root, flcRunner(blobFor(BASELINE, GIT_PATH)), aliasFs(root, NATIVE_PATH, probes), controller.signal),
    root, NATIVE_PATH, Buffer.from(PREVIEW), PREVIEW,
  )
  expect(view).toEqual({})
  expect(probes.paths).toEqual([])
})

it('an abort landing after HEAD was read ends the comparison before the proof', async () => {
  const root = tempDir('gp-flc-midabort-')
  const controller = new AbortController()
  const probes: Probes = { paths: [] }
  const run = flcRunner(blobFor(BASELINE, GIT_PATH), [], (line) => {
    // The abort is queued from the last read before the spelling check, so it
    // lands after that read's own abort guard and before the check: the proof
    // then starts on an aborted deadline and refuses without probing anything.
    if (line.includes('ls-tree')) queueMicrotask(() => { controller.abort() })
  })
  const view = await readFileLineChanges(
    depsFor(root, run, aliasFs(root, NATIVE_PATH, probes), controller.signal),
    root, NATIVE_PATH, Buffer.from(PREVIEW), PREVIEW,
  )
  expect(view).toEqual({})
  expect(probes.paths).toEqual([])
})

it('a HEAD that is not an object id leaves the preview undecorated', async () => {
  const root = tempDir('gp-flc-badhead-')
  const view = await readFileLineChanges(
    depsFor(root, flcRunner(blobFor(BASELINE, GIT_PATH), [['rev-parse', result(0, 'not-an-object\n')]]), aliasFs(root, NATIVE_PATH, NO_PROBES)),
    root, NATIVE_PATH, Buffer.from(PREVIEW), PREVIEW,
  )
  expect(view).toEqual({})
})

it('a failed tree read leaves the preview undecorated', async () => {
  const root = tempDir('gp-flc-notree-')
  const view = await readFileLineChanges(
    depsFor(root, flcRunner(blobFor(BASELINE, GIT_PATH), [['ls-tree', result(128, '', 'fatal: bad revision\n')]]), aliasFs(root, NATIVE_PATH, NO_PROBES)),
    root, NATIVE_PATH, Buffer.from(PREVIEW), PREVIEW,
  )
  expect(view).toEqual({})
})

it('a malformed tree row leaves the preview undecorated', async () => {
  const root = tempDir('gp-flc-badrow-')
  const view = await readFileLineChanges(
    depsFor(root, flcRunner(blobFor(BASELINE, GIT_PATH), [['ls-tree', result(0, 'garbage without separators')]]), aliasFs(root, NATIVE_PATH, NO_PROBES)),
    root, NATIVE_PATH, Buffer.from(PREVIEW), PREVIEW,
  )
  expect(view).toEqual({})
})

it('an index row naming another path than the tree leaves the preview undecorated', async () => {
  const root = tempDir('gp-flc-mismatch-')
  const blob = blobFor(BASELINE, GIT_PATH)
  const view = await readFileLineChanges(
    depsFor(root, flcRunner(blob, [['ls-files', result(0, row(`100644 ${blob.oid} 0`, 'Café.txt'))]]), aliasFs(root, NATIVE_PATH, NO_PROBES)),
    root, NATIVE_PATH, Buffer.from(PREVIEW), PREVIEW,
  )
  expect(view).toEqual({})
})

it('a tree row whose object id is not one Git could store leaves the preview undecorated', async () => {
  const root = tempDir('gp-flc-badooid-')
  const view = await readFileLineChanges(
    depsFor(root, flcRunner(blobFor(BASELINE, GIT_PATH), [['ls-tree', result(0, row('100644 blob abc 5', GIT_PATH))]]), aliasFs(root, NATIVE_PATH, NO_PROBES)),
    root, NATIVE_PATH, Buffer.from(PREVIEW), PREVIEW,
  )
  expect(view).toEqual({})
})

it('a blob whose bytes do not hash to its object id leaves the preview undecorated', async () => {
  const root = tempDir('gp-flc-baddigest-')
  const blob = blobFor(BASELINE, GIT_PATH)
  const sameLength = 'xxxx\n'
  // The length check passes, so only the digest can refuse this read.
  expect(Buffer.byteLength(sameLength)).toBe(Buffer.byteLength(blob.content))
  const view = await readFileLineChanges(
    depsFor(root, flcRunner(blob, [['cat-file', result(0, sameLength)]]), aliasFs(root, NATIVE_PATH, NO_PROBES)),
    root, NATIVE_PATH, Buffer.from(PREVIEW), PREVIEW,
  )
  expect(view).toEqual({})
})

it('a baseline past the line ceiling leaves the preview undecorated', async () => {
  const root = tempDir('gp-flc-huge-')
  const blob = blobFor('a\n'.repeat(FILE_LINE_CHANGES_MAX_LINES + 1), GIT_PATH)
  const view = await readFileLineChanges(
    depsFor(root, flcRunner(blob), aliasFs(root, NATIVE_PATH, NO_PROBES)),
    root, NATIVE_PATH, Buffer.from(PREVIEW), PREVIEW,
  )
  expect(view).toEqual({})
})

it('attribute output that is not whole triples leaves the preview undecorated', async () => {
  const root = tempDir('gp-flc-attrs-')
  const view = await readFileLineChanges(
    depsFor(
      root,
      flcRunner(blobFor(BASELINE, GIT_PATH), [[`check-attr -z -a -- ${NATIVE_PATH}`, result(0, 'text\0auto\0')]]),
      aliasFs(root, NATIVE_PATH, NO_PROBES),
    ),
    root, NATIVE_PATH, Buffer.from(PREVIEW), PREVIEW,
  )
  expect(view).toEqual({})
})

it('an alias whose canonical attributes cannot be read is left undecorated', async () => {
  const root = tempDir('gp-flc-canonical-')
  const view = await readFileLineChanges(
    depsFor(
      root,
      flcRunner(blobFor(BASELINE, GIT_PATH), [[`check-attr -z -a -- ${GIT_PATH}`, result(1, '', '')]]),
      aliasFs(root, NATIVE_PATH, NO_PROBES),
    ),
    root, NATIVE_PATH, Buffer.from(PREVIEW), PREVIEW,
  )
  expect(view).toEqual({})
})

it('a staged removal still checks both spellings against the ignore rules', async () => {
  const root = tempDir('gp-flc-staged-removal-')
  const view = await readFileLineChanges(
    depsFor(root, flcRunner(blobFor(BASELINE, GIT_PATH), [['ls-files', result(0, '')]]), aliasFs(root, NATIVE_PATH, NO_PROBES)),
    root, NATIVE_PATH, Buffer.from(PREVIEW), PREVIEW,
  )
  expect(view.lineChanges).toEqual([{ kind: 'modified', start: 1, count: 1 }])
})

it('a path Git spells differently which is not the same entry is left undecorated', async () => {
  const root = tempDir('gp-flc-distinct-')
  const probes: Probes = { paths: [] }
  // A different extension differs in more than form, so the comparison refuses
  // before spending a metadata probe.
  const view = await readFileLineChanges(
    depsFor(root, flcRunner(blobFor(BASELINE, 'Café.txt')), aliasFs(root, NATIVE_PATH, probes)),
    root, NATIVE_PATH, Buffer.from(PREVIEW), PREVIEW,
  )
  expect(view).toEqual({})
  expect(probes.paths).toEqual([join(root, 'Café.txt')])
})

it('text past the line ceiling is refused after the final line is restored', () => {
  const atCap = sourceLines(`${'a\n'.repeat(FILE_LINE_CHANGES_MAX_LINES)}z`)
  expect(atCap).toBe(undefined)
  // One line fewer fits, and the unterminated final line is kept as its own.
  const under = sourceLines(`${'a\n'.repeat(FILE_LINE_CHANGES_MAX_LINES - 1)}z`)
  expect(under?.length).toBe(FILE_LINE_CHANGES_MAX_LINES)
  expect(under?.at(-1)).toBe('z')
})

it('a comparison beyond the line ceiling is refused', () => {
  const tooLong = new Array<string>(FILE_LINE_CHANGES_MAX_LINES + 1).fill('x')
  expect(diffSourceLines(tooLong, [])).toBe(undefined)
})

it('an insertion in the middle of a file is reported as an added block', () => {
  const before = ['a', 'p', 'm', 'q', 'b']
  const after = ['a', 'p', 'n', 'm', 'r', 'q', 'b']
  const changes = diffSourceLines(before, after)
  expect(changes?.at(0)).toEqual({ kind: 'added', start: 3, count: 1 })
})

it('a symlinked entry is refused as an alternate spelling of itself', async () => {
  const root = tempDir('gp-alias-symlink-')
  let lstatCalls = 0
  // The two names differ only in form, so the comparison reaches the per-segment
  // probe — where a link is still a different directory entry.
  const fs = fsWith({
    realpath: async () => join(root, NATIVE_PATH),
    lstat: async () => {
      lstatCalls += 1
      return { isFile: () => false, isDirectory: () => false, isSymbolicLink: () => true }
    },
  })
  expect(await isWorktreePathAlias({ fs }, root, GIT_PATH, NATIVE_PATH)).toBe(false)
  expect(lstatCalls, 'the per-segment probe is what refused this spelling').toBeGreaterThan(0)
})

it('a filesystem that refuses the spelling probe proves nothing', async () => {
  const root = tempDir('gp-alias-fsrefusal-')
  // The refusal has to come from the per-segment metadata probe: a realpath
  // that throws is caught one level out, in `isWorktreePathAlias` itself.
  const fs = fsWith({
    realpath: async () => join(root, NATIVE_PATH),
    lstat: async () => { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }) },
  })
  expect(await isWorktreePathAlias({ fs }, root, GIT_PATH, NATIVE_PATH)).toBe(false)
})

it('a filesystem that cannot resolve the spelling path proves nothing', async () => {
  const root = tempDir('gp-alias-resolve-refusal-')
  const fs = fsWith({
    realpath: async () => { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }) },
    lstat: async () => ({ isFile: () => false, isDirectory: () => false, isSymbolicLink: () => false }),
  })
  expect(await isWorktreePathAlias({ fs }, root, GIT_PATH, NATIVE_PATH)).toBe(false)
})
