/**
 * Remote URLs that parse to nothing usable.
 *
 * A remote a user configured by hand can be blank, or can name a path that
 * normalizes away (`.git`, a bare slash): the panel then has a remote it cannot
 * link to, and must say so rather than invent a host or a page URL.
 */
import { expect, it } from 'vitest'
import { classifyHost, parseFetchRemotes, parsePrimaryRemote, parseRemote, scrubUrlCredentials } from '../src/host/remote.ts'

it('reports a blank remote URL as one with no page link', () => {
  for (const raw of ['', '   ', '\t\n']) {
    expect(parseRemote('origin', raw)).toEqual({ name: 'origin', url: raw, webUrl: null, host: null, hostKind: 'other' })
  }
})

it('reports a remote whose path normalizes away as one with no page link', () => {
  // scp-like and scheme spellings whose whole path is the `.git` suffix, plus a
  // spelling that is no network URL at all (a bare host and path).
  for (const raw of ['git@host:.git', 'https://host/.git', 'ssh://git@host/.git', 'github.com/owner/repo']) {
    const remote = parseRemote('origin', raw)
    expect(remote.webUrl, raw).toBeNull()
    expect(remote.host, raw).toBeNull()
    expect(remote.hostKind, raw).toBe('other')
  }
})

it('keeps the credential out of the URL a panel renders, but not out of the link', () => {
  const remote = parseRemote('origin', 'https://user:token@github.com/owner/repo.git')
  expect(remote).toEqual({
    name: 'origin',
    url: 'https://github.com/owner/repo.git',
    webUrl: 'https://github.com/owner/repo',
    host: 'github.com',
    hostKind: 'github',
  })
  // ssh keeps its account name: it is an identity, not a secret.
  expect(scrubUrlCredentials('ssh://git@github.com/o/r.git')).toBe('ssh://git@github.com/o/r.git')
  // A URL with no scheme has no authority to scrub.
  expect(scrubUrlCredentials('github.com/o/r.git')).toBe('github.com/o/r.git')
})

it('lists fetch remotes once each and picks origin as the primary', () => {
  const listing = [
    'upstream\thttps://gitlab.com/owner/repo.git\t(fetch)',
    'upstream\thttps://gitlab.com/owner/mirror.git\t(push)',
    'upstream\thttps://gitlab.com/owner/other.git\t(fetch)',
    'origin\thttps://github.com/owner/repo.git\t(fetch)',
    'not-a-remote-row',
    '',
  ].join('\n')
  const remotes = parseFetchRemotes(listing)
  // A remote with several fetch refspecs is listed once, from its first row.
  expect(remotes.map(remote => remote.name)).toEqual(['upstream', 'origin'])
  expect(remotes[0]!.webUrl).toBe('https://gitlab.com/owner/repo')
  expect(parsePrimaryRemote(listing)?.name).toBe('origin')
  // With no origin the first listed remote is the primary.
  expect(parsePrimaryRemote('other\thttps://gitee.com/o/r.git\t(fetch)\n')?.name).toBe('other')
  expect(parsePrimaryRemote('')).toBeNull()
})

it('classifies a known host, its subdomains, and everything else', () => {
  expect(classifyHost('GitHub.com')).toBe('github')
  expect(classifyHost('gist.github.com')).toBe('github')
  expect(classifyHost('gitlab.example.com')).toBe('other')
  expect(classifyHost('gitlab.com')).toBe('gitlab')
  expect(classifyHost('gitee.com')).toBe('gitee')
  expect(classifyHost('bitbucket.org')).toBe('bitbucket')
  expect(classifyHost('git.internal')).toBe('other')
})
