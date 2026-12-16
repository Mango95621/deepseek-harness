/**
 * Parser tests: porcelain status, graph log, branches, name-status, numstat.
 */
import { expect, it } from 'vitest'

import { parseStatus, parseGraphLog, parseBranches, parseNameStatus, parseTags, parseStashList, sumNumstat, parseRefs } from '../src/client/testkit.ts'

it('parseStatus splits a mixed XY into staged + unstaged sides', () => {
  const z = 'MM a.txt\0 M b.txt\0M  c.txt\0?? d.txt\0'
  const out = parseStatus(z)
  // a.txt MM → two entries (staged M + unstaged M)
  const a = out.filter(c => c.path === 'a.txt')
  expect(a.length).toBe(2)
  expect(a.some(c => c.staged && c.status === 'modified')).toBeTruthy()
  expect(a.some(c => !c.staged && c.status === 'modified')).toBeTruthy()
  // b.txt " M" → one unstaged
  const b = out.filter(c => c.path === 'b.txt')
  expect(b).toEqual([{ path: 'b.txt', status: 'modified', staged: false, isDirectory: false }])
  // c.txt "M " → one staged
  const c = out.filter(c => c.path === 'c.txt')
  expect(c).toEqual([{ path: 'c.txt', status: 'modified', staged: true, isDirectory: false }])
  // d.txt "??" → untracked
  const d = out.filter(c => c.path === 'd.txt')
  expect(d).toEqual([{ path: 'd.txt', status: 'untracked', staged: false, isDirectory: false }])
})

it('parseStatus marks untracked directories', () => {
  const out = parseStatus('?? dir/\0')
  expect(out.length).toBe(1)
  expect(out[0]!.path).toBe('dir')
  expect(out[0]!.isDirectory).toBe(true)
})

it('parseStatus keeps a real conflict as one entry', () => {
  const out = parseStatus('UU merge.txt\0')
  expect(out).toEqual([{ path: 'merge.txt', status: 'conflicted', staged: false, isDirectory: false }])
})

it('parseStatus carries the source path of a staged rename', () => {
  const out = parseStatus('R  new/name.txt\0old/name.txt\0')
  expect(out).toEqual([{ path: 'new/name.txt', status: 'renamed', staged: true, isDirectory: false, oldPath: 'old/name.txt' }])
})

it('parseStatus keeps the rename source on the renamed side only', () => {
  // `RM`: rename in the index (X) plus an unrelated edit in the work tree (Y).
  const out = parseStatus('RM moved.txt\0was.txt\0')
  const staged = out.find(c => c.staged)
  const worktree = out.find(c => !c.staged)
  if (staged === undefined || worktree === undefined) throw new Error('expected both sides of RM')
  expect(staged.oldPath).toBe('was.txt')
  expect(staged.status).toBe('renamed')
  // The work-tree side is a modification of the new path, not a second rename.
  expect(worktree.oldPath).toBe(undefined)
  expect(worktree.status).toBe('modified')
})

it('parseGraphLog reads records with unit/record separators', () => {
  const fmt = [
    'HASH1', 'h1', 'PARENT0', 'Alice', '2026-01-01T00:00:00+08:00', 'HEAD -> main, origin/main', 'first',
  ].join('\x1f') + '\x1e'
  const commits = parseGraphLog(fmt)
  expect(commits.length).toBe(1)
  const c = commits[0]!
  expect(c.hash).toBe('HASH1')
  expect(c.shortHash).toBe('h1')
  expect(c.subject).toBe('first')
  expect(c.author).toBe('Alice')
  expect(c.parents).toEqual(['PARENT0'])
  expect(c.refs.some(r => r.kind === 'branch' && r.name === 'main' && r.head)).toBeTruthy()
  expect(c.refs.some(r => r.kind === 'remote' && r.name === 'origin/main')).toBeTruthy()
})

it('parseGraphLog handles a root commit (no parents)', () => {
  const fmt = ['H', 'h', '', 'A', 'D', '', 'root'].join('\x1f') + '\x1e'
  const commits = parseGraphLog(fmt)
  expect(commits[0]!.parents).toEqual([])
})

it('parseRefs classifies branch / remote / tag and HEAD', () => {
  const refs = parseRefs('HEAD -> main, origin/feature, tag: v1.0')
  expect(refs.some(r => r.kind === 'branch' && r.name === 'main' && r.head)).toBeTruthy()
  expect(refs.some(r => r.kind === 'remote' && r.name === 'origin/feature')).toBeTruthy()
  expect(refs.some(r => r.kind === 'tag' && r.name === 'v1.0')).toBeTruthy()
})

it('parseRefs: a slashed local branch at HEAD is a branch, not remote', () => {
  // Short form: HEAD -> always names the local branch even with slashes.
  const short = parseRefs('HEAD -> feat/left-status-bar-sync, origin/feat/left-status-bar-sync')
  expect(short.some(r => r.kind === 'branch' && r.name === 'feat/left-status-bar-sync' && r.head)).toBeTruthy()
  expect(short.some(r => r.kind === 'remote' && r.name === 'origin/feat/left-status-bar-sync' && !r.head)).toBeTruthy()
})

it('parseRefs: --decorate=full ref paths classify unambiguously', () => {
  const full = parseRefs('HEAD -> refs/heads/feat/x, refs/remotes/origin/feat/x, tag: refs/tags/v2.0')
  expect(full.some(r => r.kind === 'branch' && r.name === 'feat/x' && r.head)).toBeTruthy()
  expect(full.some(r => r.kind === 'remote' && r.name === 'origin/feat/x' && !r.head)).toBeTruthy()
  expect(full.some(r => r.kind === 'tag' && r.name === 'v2.0')).toBeTruthy()
})

it('parseBranches reads name/hash/track with ahead·behind', () => {
  const out = parseBranches('main\x00abc1234\x00[ahead 2, behind 1]\nfeature\x00def5678\x00')
  const main = out.find(b => b.name === 'main')
  if (main === undefined) throw new Error('expected main')
  expect(main.shortHash).toBe('abc1234')
  expect(main.ahead).toBe(2)
  expect(main.behind).toBe(1)
  const feat = out.find(b => b.name === 'feature')
  if (feat === undefined) throw new Error('expected feature')
  expect(feat.shortHash).toBe('def5678')
  expect(feat.ahead).toBe(undefined)
})

it('parseBranches carries the full ref and drops symbolic rows', () => {
  // name \0 shortHash \0 track \0 ref \0 symref \0 upstream
  const stdout = 'main\x00abc1234\x00\x00refs/heads/main\x00\x00refs/remotes/origin/main\n'
  const rows = parseBranches(stdout)
  expect(rows.length).toBe(1)
  expect(rows[0]!.ref).toBe('refs/heads/main')
  expect(rows[0]!.upstream).toBe('refs/remotes/origin/main')

  // A remote-tracking HEAD is a symbolic ref, not a branch.
  const withSymref = 'origin\x00abc1234\x00\x00refs/remotes/origin/HEAD\x00refs/remotes/origin/main\n'
    + 'origin/feature/HEAD\x00def5678\x00\x00refs/remotes/origin/feature/HEAD\x00'
  const out = parseBranches(withSymref)
  expect(out.map(b => b.name), 'a real branch ending in /HEAD stays').toEqual(['origin/feature/HEAD'])
  expect(out[0]!.ref).toBe('refs/remotes/origin/feature/HEAD')
})

it('parseNameStatus reads statuses and rename new-path', () => {
  // A file, M file, R old→new
  const z = 'A\0added.txt\0M\0mod.txt\0R100\0old.txt\0new.txt\0'
  const out = parseNameStatus(z)
  expect(out.find(s => s.path === 'added.txt')).toEqual({ path: 'added.txt', status: 'added' })
  expect(out.find(s => s.path === 'mod.txt')).toEqual({ path: 'mod.txt', status: 'modified' })
  expect(out.find(s => s.path === 'new.txt')).toEqual({ path: 'new.txt', status: 'renamed' })
})

it('parseNameStatus keeps paths with spaces and unicode intact (-z NUL split)', () => {
  const z = 'A\0dir with spaces/файл.txt\0M\0mod.txt\0'
  const out = parseNameStatus(z)
  expect(out).toEqual([
    { path: 'dir with spaces/файл.txt', status: 'added' },
    { path: 'mod.txt', status: 'modified' },
  ])
})

it('parseNameStatus stops on a malformed token instead of shifting later fields', () => {
  // A valid A entry, then a garbage token: the scan stops rather than
  // mis-pairing the rest.
  const out = parseNameStatus('A\0good.txt\0garbage\0M\0mod.txt\0')
  expect(out).toEqual([{ path: 'good.txt', status: 'added' }])
})

it('parseGraphLog keeps a 0x1f inside the subject in the subject field', () => {
  const fmt = ['H', 'h', 'P', 'Alice', 'D', '', 'sub\x1fject'].join('\x1f') + '\x1e'
  const commits = parseGraphLog(fmt)
  expect(commits[0]!.subject).toBe('sub\x1fject')
  expect(commits[0]!.author).toBe('Alice')
})

it('parseStatus keeps a space/unicode filename end to end', () => {
  const out = parseStatus(' M path with space/файл.txt\0')
  expect(out).toEqual([{ path: 'path with space/файл.txt', status: 'modified', staged: false, isDirectory: false }])
})

it('sumNumstat totals additions/deletions and skips binary rows', () => {
  const out = sumNumstat('3\t1\ta.txt\n10\t0\tb.txt\n-\t-\timage.png\n')
  expect(out).toEqual({ insertions: 13, deletions: 1 })
})

it('parseTags reads name\\0shortHash lines and nulls a missing hash', () => {
  const out = parseTags('v1.0\x00abc1234\nv0.9\x00\n\n')
  expect(out).toEqual([
    { name: 'v1.0', shortHash: 'abc1234' },
    { name: 'v0.9', shortHash: null },
  ])
})

it('parseStashList parses selector / sha / reflog subject / relative time', () => {
  // Records are NUL-separated; fields unit-separated (\x1f). Covers an auto
  // "WIP on <branch>: <sha> <subj>" and a custom "On <branch>: <msg>".
  const stdout =
    'stash@{0}\x1faaaa1111\x1fWIP on main: 1a2b3c4 fix things\x1f2 hours ago\x00' +
    'stash@{1}\x1fbbbb2222\x1fOn feature/x: my custom message\x1f3 days ago\x00'
  const out = parseStashList(stdout)
  expect(out).toEqual([
    { index: 0, sha: 'aaaa1111', message: '1a2b3c4 fix things', branch: 'main', relTime: '2 hours ago' },
    { index: 1, sha: 'bbbb2222', message: 'my custom message', branch: 'feature/x', relTime: '3 days ago' },
  ])
})

it('parseStashList handles (no branch) and an unparseable subject', () => {
  const stdout =
    'stash@{0}\x1fcccc3333\x1fWIP on (no branch): abc on a detached head\x1f1 minute ago\x00' +
    'stash@{1}\x1fdddd4444\x1fsomething unexpected\x1fjust now\x00'
  const out = parseStashList(stdout)
  expect(out).toEqual([
    { index: 0, sha: 'cccc3333', message: 'abc on a detached head', branch: null, relTime: '1 minute ago' },
    { index: 1, sha: 'dddd4444', message: 'something unexpected', branch: null, relTime: 'just now' },
  ])
})

it('parseStashList ignores empty / malformed records', () => {
  expect(parseStashList('')).toEqual([])
  expect(parseStashList('\x00\x00')).toEqual([])
  // A record with no stash@{N} selector is skipped.
  expect(parseStashList('notaselector\x1fsha\x1fx\x1fy\x00')).toEqual([])
})

it('parseStatus keeps a code this build does not know as a plain modification', () => {
  // Git owns the `ADMRCTU?` column vocabulary; a future code must still yield a
  // row, because dropping the file would hide a real change from the list.
  expect(parseStatus('Z  a.txt\x00')).toEqual([
    { path: 'a.txt', status: 'modified', staged: true, isDirectory: false },
  ])
})

it('parseRefs classifies the short HEAD decoration and a bare remote prefix', () => {
  // The short decoration names the branch without a `refs/heads/` prefix, so
  // only the `head` flag can classify it; `origin/x` is the remote fallback.
  expect(parseRefs('HEAD -> main, origin/main')).toEqual([
    { kind: 'branch', name: 'main', head: true },
    { kind: 'remote', name: 'origin/main', head: false },
  ])
})
