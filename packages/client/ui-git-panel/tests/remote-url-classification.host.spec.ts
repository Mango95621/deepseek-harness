/**
 * Remote-URL classification edges: every shape `git remote -v` can print, the
 * known-host table, and the credential scrub. Each case is a pure function
 * call, so no git process runs.
 */
import { expect, it } from 'vitest'

import { classifyHost, parseFetchRemotes, parsePrimaryRemote, parseRemote, scrubUrlCredentials } from '../src/host/remote.ts'

it('classifyHost recognizes the apex and any subdomain of every known host', () => {
  expect(classifyHost('github.com')).toBe('github')
  expect(classifyHost('.github.com')).toBe('github')
  expect(classifyHost('gitlab.com')).toBe('gitlab')
  expect(classifyHost('code.gitlab.com')).toBe('gitlab')
  expect(classifyHost('gitee.com')).toBe('gitee')
  expect(classifyHost('enterprise.gitee.com')).toBe('gitee')
  expect(classifyHost('bitbucket.org')).toBe('bitbucket')
  expect(classifyHost('team.bitbucket.org')).toBe('bitbucket')
  // An unknown host, and a host that merely ends with a known host's letters.
  expect(classifyHost('git.example.com')).toBe('other')
  expect(classifyHost('notgithub.com')).toBe('other')
  expect(classifyHost('')).toBe('other')
})

it('parseRemote normalizes surrounding slashes and a .git suffix in either case', () => {
  const remote = parseRemote('origin', 'git@github.com:/owner/repo.GIT//')
  expect(remote.webUrl).toBe('https://github.com/owner/repo')
  expect(remote.host).toBe('github.com')
})

it('parseRemote drops the userinfo, port, and transport from every scheme form', () => {
  expect(parseRemote('origin', 'https://user:tok@git.example.com:8443/owner/repo.git')).toMatchObject({
    webUrl: 'https://git.example.com/owner/repo', host: 'git.example.com', hostKind: 'other',
  })
  // An ssh URL keeps its account name through the scrub, so the parser is the
  // one that has to drop it from the authority.
  expect(parseRemote('origin', 'ssh://git@github.com/owner/repo.git')).toMatchObject({
    webUrl: 'https://github.com/owner/repo', host: 'github.com',
  })
  expect(parseRemote('origin', 'ssh://git@github.com:22/owner/repo.git')).toMatchObject({
    webUrl: 'https://github.com/owner/repo', host: 'github.com',
  })
  expect(parseRemote('origin', 'ssh+git://git@github.com/owner/repo.git')).toMatchObject({
    webUrl: 'https://github.com/owner/repo', host: 'github.com',
  })
  expect(parseRemote('origin', 'git@gitlab.com:owner/repo.git').webUrl).toBe('https://gitlab.com/owner/repo')
})

it('parseRemote answers a null page link when no host or path survives', () => {
  // No scheme and no colon: a bare local path.
  expect(parseRemote('origin', '/srv/git/repo.git').webUrl).toBe(null)
  // An empty URL.
  expect(parseRemote('origin', '').webUrl).toBe(null)
  // scp-like with a path that normalizes away (`.git` alone).
  expect(parseRemote('origin', 'github.com:.git').webUrl).toBe(null)
  // A scheme whose authority is only userinfo: the scrub leaves no host.
  expect(parseRemote('origin', 'https://user@/owner/repo.git').webUrl).toBe(null)
  // A scheme whose path normalizes away.
  expect(parseRemote('origin', 'ssh://github.com/.git').webUrl).toBe(null)
})

it('scrubUrlCredentials strips userinfo from every scheme but ssh', () => {
  expect(scrubUrlCredentials('https://user:token@github.com/o/r.git')).toBe('https://github.com/o/r.git')
  expect(scrubUrlCredentials('https://user:p@ss@github.com/o/r.git')).toBe('https://github.com/o/r.git')
  // ssh keeps the account name: it is identity, not a secret.
  expect(scrubUrlCredentials('ssh://git@github.com/o/r.git')).toBe('ssh://git@github.com/o/r.git')
  expect(scrubUrlCredentials('SSH://git@github.com/o/r.git')).toBe('SSH://git@github.com/o/r.git')
  // No scheme at all (scp-like): nothing to strip.
  expect(scrubUrlCredentials('git@github.com:o/r.git')).toBe('git@github.com:o/r.git')
})

it('parseFetchRemotes keeps one entry per remote and ignores push and malformed rows', () => {
  const stdout = [
    'origin\thttps://github.com/o/r.git\t(fetch)',
    'origin\thttps://github.com/o/r.git\t(push)',
    'origin\tgit@github.com:o/r.git\t(fetch)',
    'a line with no tab at all (fetch)',
    'malformed\t(prune)',
    '',
  ].join('\n')
  const remotes = parseFetchRemotes(stdout)
  expect(remotes.map(r => r.name)).toEqual(['origin'])
  // The first fetch row for a name wins.
  expect(remotes[0]?.url).toBe('https://github.com/o/r.git')
  expect(parseFetchRemotes('')).toEqual([])
})

it('parsePrimaryRemote answers null without a fetch row, else origin or the first', () => {
  expect(parsePrimaryRemote('origin\thttps://github.com/o/r.git\t(push)')).toBe(null)
  const two = [
    'fork\thttps://gitee.com/o/r.git\t(fetch)',
    'origin\tgit@github.com:o/r.git\t(fetch)',
  ].join('\n')
  expect(parsePrimaryRemote(two)?.name).toBe('origin')
  expect(parsePrimaryRemote('fork\thttps://gitee.com/o/r.git\t(fetch)')?.name).toBe('fork')
})
