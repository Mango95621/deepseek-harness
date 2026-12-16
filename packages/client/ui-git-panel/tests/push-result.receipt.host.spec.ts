/**
 * The push receipt parser, driven by `git push --porcelain` output.
 *
 * Every case feeds one documented stdout shape and pins the wire verdict: which
 * ref rows count as a write, which refusals keep their Git vocabulary, and what
 * the caller is told when the transcript is incomplete. Git's own wording is the
 * input format, so these strings are data, not prose.
 * https://git-scm.com/docs/git-push#_output
 */
import { expect, it } from 'vitest'
import { classifyPushFailure, PUSH_OUTPUT_MAX_BYTES, scrubCredentials } from '../src/host/push-result.ts'
import type { GitRunResult } from '../src/host/git.ts'

/** A finished push whose stdout is the given ref report. */
function receipt (rows: readonly string[], options: Partial<GitRunResult> = {}): ReturnType<typeof classifyPushFailure> {
  return classifyPushFailure({
    exitCode: 1,
    stdoutLossy: false,
    timedOut: false,
    cancelled: false,
    stdout: `To https://example.invalid/owner/repo.git\n${rows.join('\n')}\nDone\n`,
    stderr: 'error: failed to push some refs to \'https://example.invalid/owner/repo.git\'\n',
    ...options,
  })
}

/** The argv-independent verdict of an unknown ref row is a git error. */
const GIT_ERROR = 'git-error'

it('counts every documented created/updated/deleted ref row as a write', () => {
  const rows = [
    '*\trefs/heads/feature:refs/heads/feature\t[new branch]',
    '*\trefs/tags/v2:refs/tags/v2\t[new tag]',
    '*\trefs/heads/spare:refs/heads/spare\t[new reference]',
    '-\t:refs/heads/gone\t[deleted]',
    ' \trefs/heads/main:refs/heads/main\tabc1234..def5678',
    ' \trefs/heads/main:HEAD\tabc1234..def5678',
    '+\trefs/heads/rewritten:refs/heads/rewritten\tabc1234...def5678 (forced update)',
  ]
  const result = receipt(rows)
  expect(result.code).toBe('push-partial')
  expect(result.message).toMatch(/^Updated: /)
})

it('does not count an up-to-date row as evidence of a write', () => {
  const result = receipt(['=\trefs/heads/main:refs/heads/main\t[up to date]'])
  expect(result.code).toBe(GIT_ERROR)
  expect(result.message).toBe("error: failed to push some refs to 'https://example.invalid/owner/repo.git'")
})

it('keeps Git’s reason for a refused branch and names the refs it refused', () => {
  const result = receipt([
    '!\trefs/heads/main:refs/heads/main\t[rejected] (non-fast-forward)',
    '!\trefs/heads/other:refs/heads/other\t[rejected] (fetch first)',
  ])
  expect(result.code).toBe('push-non-fast-forward')
  expect(result.message).toBe('Rejected: refs/heads/main (non-fast-forward), refs/heads/other (non-fast-forward)')
})

it('reports a refused tag through the tag vocabulary', () => {
  const row = '!\trefs/tags/v1:refs/tags/v1\t[rejected] (already exists)'
  expect(receipt([row]).code).toBe('push-tag-rejected')
  // A transcript with no newline after the report is cut off, so no row in it
  // can be trusted as the whole row git wrote.
  expect(receipt([], { stdout: `To origin\n${row}` }).code).toBe(GIT_ERROR)
})

it('a tag push reports the tag’s own rejection, and never another ref’s', () => {
  const exists = '!\trefs/tags/v1:refs/tags/v1\t[rejected] (already exists)'
  expect(classifyPushFailure({ exitCode: 1, stdoutLossy: false, timedOut: false, cancelled: false, stderr: '', stdout: `To origin\n${exists}\n` }, 'refs/tags/v1').code).toBe('tag-exists-remote')
  const foreign = '!\trefs/heads/main:refs/heads/main\t[rejected] (non-fast-forward)'
  const mixed = classifyPushFailure({ exitCode: 1, stdoutLossy: false, timedOut: false, cancelled: false, stderr: '', stdout: `To origin\n${exists}\n${foreign}\n` }, 'refs/tags/v1')
  expect(mixed.code, 'a row for another ref makes the transcript unusable').toBe(GIT_ERROR)
})

it('separates a remote failure from a rejection', () => {
  const result = receipt(['!\trefs/heads/main:refs/heads/main\t[remote failure] (unable to read)'])
  expect(result.code).toBe(GIT_ERROR)
  expect(result.message).toBe('Rejected or unconfirmed: refs/heads/main')
})

it('keeps a hook refusal in Git’s own words', () => {
  const rows = [
    '!\trefs/heads/a:refs/heads/a\t[remote rejected] (pre-receive hook declined)',
    '!\trefs/heads/b:refs/heads/b\t[remote rejected] (update hook declined)',
    '!\trefs/heads/c:refs/heads/c\t[remote rejected] (hook declined)',
    '!\trefs/heads/d:refs/heads/d\t[remote rejected] (branch is protected)',
  ]
  const result = receipt(rows)
  expect(result.code).toBe(GIT_ERROR)
  const message = result.message
  if (message === undefined) throw new Error('a classified push failure carries the refusal text')
  expect(message.split(', ')).toEqual([
    'Rejected: refs/heads/a (remote hook declined)',
    'refs/heads/b (remote hook declined)',
    'refs/heads/c (remote hook declined)',
    'refs/heads/d',
  ])
})

it('summarizes more than four refused refs and truncates a very long one', () => {
  const long = `refs/heads/${'n'.repeat(200)}`
  const refused = (ref: string): string => `!\t${ref}:${ref}\t[rejected] (non-fast-forward)`
  const result = receipt([refused(long), refused('refs/heads/b'), refused('refs/heads/c'), refused('refs/heads/d'), refused('refs/heads/e')])
  expect(result.code).toBe('push-non-fast-forward')
  expect(result.message).toMatch(/and 1 more/)
  expect(result.message).not.toContain(long)
  expect(result.message, 'the shortened ref ends in an ellipsis').toMatch(/n… \(non-fast-forward\)/)
})

it('replaces a control character in a ref name with a printable placeholder', () => {
  const ref = 'refs/heads/od\u009fd'
  const result = receipt([`!\trefs/heads/main:${ref}\t[rejected] (non-fast-forward)`])
  expect(result.code).toBe('push-non-fast-forward')
  expect(result.message).toContain('od�d')
  expect(result.message).not.toContain('\u009f')
})

it('ignores ref rows that are not inside a To/Done report', () => {
  const updated = ' \trefs/heads/main:refs/heads/main\tabc1234..def5678'
  const outside = `warning: something\n${updated}\n`
  expect(receipt([], { stdout: outside }).code).toBe(GIT_ERROR)
  // Everything after Done belongs to a later report (a second push in one
  // process), and a line there cannot retract the row git already reported.
  const closed = `To origin\n${updated}\nDone\nX\trefs/heads/main:refs/heads/main\t[unknown]\n`
  expect(receipt([], { stdout: closed }).code, 'the closed report is still complete').toBe('push-partial')
})

it('refuses to claim a write when any row in the report is unreadable', () => {
  const updated = ' \trefs/heads/main:refs/heads/main\tabc1234..def5678'
  for (const bad of [
    'X\trefs/heads/main:refs/heads/main\t[unknown]',
    '=\trefs/heads/main:refs/heads/main\t[not up to date]',
    '*\t:refs/heads/no-source\t[new branch]',
    '-\trefs/heads/main:refs/heads/main\t[deleted]',
    ' \trefs/heads/main:refs/heads/main\tnot-a-range',
    '+\trefs/heads/main:refs/heads/main\tabc..def',
    ' \trefs/heads/main:refs/.hidden\tabc1234..def5678',
    ' \trefs/heads/main:refs/heads/x.lock\tabc1234..def5678',
    ' \trefs/heads/main:refs/heads/.\tabc1234..def5678',
    ' \trefs/heads/main:refs/heads//x\tabc1234..def5678',
    // A refusal whose wording this parser does not know is not evidence of a
    // write either — the remote may have said anything.
    '!\trefs/heads/main:refs/heads/other\t[remote rejected by policy]',
    // A creation row whose summary names no creation this parser knows.
    '*\trefs/heads/main:refs/heads/spare\t[new something]',
  ]) {
    expect(receipt([updated, bad]).code, `${bad} is not a readable row`).toBe(GIT_ERROR)
  }
})

it('keeps a refusal whose reason is not one Git documents', () => {
  const result = receipt(['!\trefs/heads/main:refs/heads/main\t[rejected] (some other reason)'])
  expect(result.code).toBe(GIT_ERROR)
  expect(result.message, 'server-produced text is not echoed back').toBe('Rejected: refs/heads/main')
})

it('treats a transcript past the read ceiling as unreadable', () => {
  const updated = [' \trefs/heads/main:refs/heads/main\tabc1234..def5678']
  const padded = `${updated[0]}\n${'x'.repeat(PUSH_OUTPUT_MAX_BYTES)}`
  expect(receipt(updated, { stdout: `To origin\n${padded}\n` }).code).toBe(GIT_ERROR)
})

it('prefers a read that lost the stream over any row it still holds', () => {
  const updated = [' \trefs/heads/main:refs/heads/main\tabc1234..def5678']
  for (const options of [{ stdoutLossy: true }, { stdout: `To origin\n${updated[0]}` }]) {
    expect(receipt(updated, options).code).toBe(GIT_ERROR)
  }
})

it('reads a transcript whose lines carry a carriage return', () => {
  const updated = ' \trefs/heads/main:refs/heads/main\tabc1234..def5678'
  const result = receipt([], { stdout: `To origin\r\n${updated}\r\nDone\r\n` })
  expect(result.code, 'the row is still recognized through its CR').toBe('push-partial')
})

it('reports an authentication failure even when every line of stderr is a hint', () => {
  const result = receipt([], { stdout: 'To origin\nDone\n', stderr: 'hint: Authentication failed for an unknown host\n' })
  expect(result.code).toBe('auth-failed')
  expect(result.message).toBe('authentication failed')
})

it('reports an authentication failure from stderr, with the credential stripped', () => {
  const result = receipt([], {
    stderr: "fatal: Authentication failed for 'https://user:tok3n@example.invalid/owner/repo.git'\nhint: retry\n",
  })
  expect(result.code).toBe('auth-failed')
  expect(result.message).toBe("fatal: Authentication failed for 'https://example.invalid/owner/repo.git'")
})

it('falls back to a git error naming the exit code, or its absence', () => {
  expect(receipt([], { stdout: 'To origin\nDone\n', stderr: '' }).message).toBe('git push exited 1')
  expect(receipt([], { stdout: 'To origin\nDone\n', stderr: '', exitCode: null }).message).toBe('git push exited -1')
})

it('scrubs the whole userinfo from a URL in a push diagnostic', () => {
  expect(scrubCredentials('https://user:token@github.com/o/r.git')).toBe('https://github.com/o/r.git')
  // Unlike a remote URL kept for display, a diagnostic drops the ssh account
  // name too: nothing here is an identity the panel needs to keep.
  expect(scrubCredentials('ssh://git@github.com/o/r.git')).toBe('ssh://github.com/o/r.git')
  expect(scrubCredentials('https://user:p@ss@github.com/o/r.git')).toBe('https://github.com/o/r.git')
  expect(scrubCredentials('no url here')).toBe('no url here')
})
