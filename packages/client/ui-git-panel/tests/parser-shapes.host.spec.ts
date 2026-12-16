/**
 * The remaining documented input shapes of the git output parsers.
 *
 * Each parser is fed the exact byte shapes git emits — porcelain status codes
 * that the common paths never produce, decoration tokens in every recognized
 * spelling, truncated records, and rows whose fields are absent — and the
 * assertions pin what the panel then believes about the repository.
 */
import { expect, it } from 'vitest'
import { commitFromFields, parseBranches, parseGraphLog, parseNameStatus, parseRefs, parseStashList, parseStatus, parseTags, sumNumstat } from '../src/host/parser.ts'

it('refuses a commit record that carries fewer than five fields', () => {
  expect(commitFromFields([])).toBeNull()
  expect(commitFromFields(['a', 'b', 'c', 'd'])).toBeNull()
  expect(commitFromFields(['', 'b', 'c', 'd', 'e'])).toBeNull()
  expect(commitFromFields(['hash', 'short', 'subject', 'author', 'date'])).toEqual({
    hash: 'hash', shortHash: 'short', subject: 'subject', author: 'author', dateIso: 'date',
  })
})

it('maps every porcelain status letter, including a both-deleted conflict', () => {
  // Staged side: delete, copy and type change.
  expect(parseStatus('D  gone\0')).toEqual([{ path: 'gone', status: 'deleted', staged: true, isDirectory: false }])
  expect(parseStatus('C  copied\0source\0')).toEqual([{ path: 'copied', status: 'added', staged: true, isDirectory: false, oldPath: 'source' }])
  expect(parseStatus('T  link\0')).toEqual([{ path: 'link', status: 'typechange', staged: true, isDirectory: false }])
  // A conflict on both sides is one entry, not a staged plus an unstaged one.
  expect(parseStatus('DD both\0')).toEqual([{ path: 'both', status: 'conflicted', staged: false, isDirectory: false }])
  expect(parseStatus('AA both\0')).toEqual([{ path: 'both', status: 'conflicted', staged: false, isDirectory: false }])
  // A conflict recorded only against the index side.
  expect(parseStatus('U  unmerged\0')).toEqual([{ path: 'unmerged', status: 'conflicted', staged: false, isDirectory: false }])
})

it('drops the first record of a status read that lost the stream head', () => {
  // A lossy read keeps the tail, so the first field is whatever fragment
  // survived: reading its two letters as a status would invent a change to a
  // path that is really just the cut remainder of another one.
  const stdout = 'M  first\0M  second\0'
  expect(parseStatus(stdout)).toEqual([
    { path: 'first', status: 'modified', staged: true, isDirectory: false },
    { path: 'second', status: 'modified', staged: true, isDirectory: false },
  ])
  expect(parseStatus(stdout, { lossy: true })).toEqual([
    { path: 'second', status: 'modified', staged: true, isDirectory: false },
  ])
})

it('falls back to modified for a status letter git does not define', () => {
  // Both columns are read as their own entry; neither letter is in the table,
  // so both describe an unexplained change to the same path.
  expect(parseStatus('XY unknown\0')).toEqual([
    { path: 'unknown', status: 'modified', staged: true, isDirectory: false },
    { path: 'unknown', status: 'modified', staged: false, isDirectory: false },
  ])
})

it('reads the status of a staged entry from -z name-status output', () => {
  expect(parseNameStatus('U\0unmerged\0T\0link\0D\0gone\0')).toEqual([
    { path: 'unmerged', status: 'conflicted' },
    { path: 'link', status: 'typechange' },
    { path: 'gone', status: 'deleted' },
  ])
})

it('stops a name-status scan that is cut off mid-record', () => {
  // A rename whose paths did not both arrive, and a plain entry with no path at
  // all: neither can be read, and the scan stops rather than shifting the
  // fields of every later entry. A record that ends on its own NUL is instead
  // read as it stands — the empty path is what arrived.
  expect(parseNameStatus('R\0old')).toEqual([])
  expect(parseNameStatus('M')).toEqual([])
  expect(parseNameStatus('R\0old\0')).toEqual([{ path: '', status: 'renamed' }])
})

it('skips a numstat row that carries no tab-separated pair', () => {
  expect(sumNumstat('3\t4\tfile\nnot-a-row\n-\t-\tbinary\n')).toEqual({ insertions: 3, deletions: 4 })
})

it('skips a graph-log record with too few fields to describe a commit', () => {
  expect(parseGraphLog('a\x1fb\x1fc\x1f')).toEqual([])
  const one = parseGraphLog('h\x1fsh\x1f\x1fan\x1fdate\x1frefs\x1fsubject\x1e')
  expect(one).toHaveLength(1)
  expect(one[0]).toMatchObject({ hash: 'h', parents: [], subject: 'subject' })
})

it('reads every decoration spelling the short and full forms produce', () => {
  // A bare HEAD decoration names no ref.
  expect(parseRefs('HEAD')).toEqual([])
  // The short tag form, the short branch form, and the slash fallback.
  expect(parseRefs('tag: v1')).toEqual([{ kind: 'tag', name: 'v1', head: false }])
  expect(parseRefs('refs/tags/v1')).toEqual([{ kind: 'tag', name: 'v1', head: false }])
  expect(parseRefs('some/thing')).toEqual([{ kind: 'remote', name: 'some/thing', head: false }])
  expect(parseRefs('plain')).toEqual([{ kind: 'branch', name: 'plain', head: false }])
})

it('reports a branch and a tag row whose short hash is absent as having none', () => {
  expect(parseBranches('main\0\0\0refs/heads/main\0\0\n')).toEqual([{ name: 'main', shortHash: null, ref: 'refs/heads/main' }])
  expect(parseTags('v1\0\0refs/tags/v1\n')).toEqual([{ name: 'v1', shortHash: null, ref: 'refs/tags/v1' }])
  // A row with no name at all is not a ref.
  expect(parseBranches('\0abc\0\0\0\0\n')).toEqual([])
})

it('reads a for-each-ref row that carries fewer than the full field set', () => {
  // Only the name arrived: the row still describes a branch, with no hash, no
  // ref and no upstream.
  expect(parseBranches('main\n')).toEqual([{ name: 'main', shortHash: null }])
  expect(parseTags('v1\n')).toEqual([{ name: 'v1', shortHash: null }])
  // A row whose name field is empty names no ref at all.
  expect(parseTags('\0abc\0refs/tags/x\n')).toEqual([])
})

it('skips a name-status entry whose path field is empty', () => {
  // The token arrived and the path field is present but blank: there is no
  // file to report.
  expect(parseNameStatus('M\0\0')).toEqual([])
})

it('reads a stash record whose fields after the selector did not arrive', () => {
  // Only the selector survived the read: the entry is still indexable and its
  // message is empty rather than absent.
  expect(parseStashList('stash@{2}\0')).toEqual([{ index: 2, sha: '', message: '', branch: null, relTime: '' }])
})

it('names no branch for a stash taken on a detached HEAD', () => {
  const entries = parseStashList('stash@{0}\x1fabc\x1fWIP on (no branch): 1234567 work\x1f2 minutes ago\0')
  expect(entries).toEqual([{ index: 0, sha: 'abc', message: '1234567 work', branch: null, relTime: '2 minutes ago' }])
  // A record whose selector is not a stash reference is not an entry.
  expect(parseStashList('not-a-stash\x1fabc\x1fsubject\x1fnow\0')).toEqual([])
})
