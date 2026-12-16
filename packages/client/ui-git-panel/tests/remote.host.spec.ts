/**
 * Remote-URL parsing + primary-remote selection, plus the pull-ff plan and
 * not-ff failure classification.
 */
import { expect, it } from 'vitest'

import { parseRemote, classifyHost, parsePrimaryRemote, parseFetchRemotes } from '../src/host/remote.ts'
import { planAction, classifyActionFailure } from '../src/host/actions.ts'
import { isSafeRemoteName } from '../src/host/validate.ts'
import type { PlanResult } from '../src/host/actions.ts'
import type { GitRunResult } from '../src/host/git.ts'
import { classifyPushFailure } from '../src/host/push-result.ts'

/** The refusal a plan carries, or undefined when the action was planned. */
function planError (plan: PlanResult): string | undefined {
  return 'error' in plan ? plan.error : undefined
}

it('parseRemote collapses every URL shape to one https page link', () => {
  const cases: Array<[string, string, string, string]> = [
    ['git@github.com:owner/repo.git', 'https://github.com/owner/repo', 'github.com', 'github'],
    ['https://github.com/owner/repo.git', 'https://github.com/owner/repo', 'github.com', 'github'],
    ['ssh://git@github.com/owner/repo.git', 'https://github.com/owner/repo', 'github.com', 'github'],
    ['git://github.com/owner/repo', 'https://github.com/owner/repo', 'github.com', 'github'],
    ['https://gitlab.com/group/sub/repo.git', 'https://gitlab.com/group/sub/repo', 'gitlab.com', 'gitlab'],
    ['git@gitee.com:owner/repo.git', 'https://gitee.com/owner/repo', 'gitee.com', 'gitee'],
    ['https://bitbucket.org/owner/repo.git', 'https://bitbucket.org/owner/repo', 'bitbucket.org', 'bitbucket'],
    ['git@git.example.com:team/repo.git', 'https://git.example.com/team/repo', 'git.example.com', 'other'],
  ]
  for (const [url, webUrl, host, hostKind] of cases) {
    const r = parseRemote('origin', url)
    expect(r.webUrl, url).toBe(webUrl)
    expect(r.host, url).toBe(host)
    expect(r.hostKind, url).toBe(hostKind)
    // `url` is the same URL minus any embedded credential (see the test below);
    // none of these carry one, so it round-trips.
    expect(r.url).toBe(url)
    expect(r.name).toBe('origin')
  }
})

it('parseRemote strips embedded credentials from the page link and the URL', () => {
  const r = parseRemote('origin', 'https://user:ghp_secrettoken@github.com/owner/repo.git')
  expect(r.webUrl).toBe('https://github.com/owner/repo')
  expect(!r.webUrl!.includes('ghp_secrettoken'), 'token must not leak into the href').toBeTruthy()
  // The raw URL ships in every snapshot, so the token must not ride along either.
  expect(r.url).toBe('https://github.com/owner/repo.git')
  expect(!r.url.includes('ghp_secrettoken'), 'token must not leak into the snapshot').toBeTruthy()

  // A user with no password is a token in the userinfo slot.
  expect(parseRemote('origin', 'https://ghp_secrettoken@git.example.com/t/r.git').url).toBe('https://git.example.com/t/r.git')
  // ssh keeps its account name: that is identity, not a secret.
  expect(parseRemote('origin', 'ssh://git@github.com/o/r.git').url).toBe('ssh://git@github.com/o/r.git')
})

it('parseRemote returns a null webUrl for a bare local path', () => {
  const r = parseRemote('origin', '/srv/git/repo.git')
  expect(r.webUrl).toBe(null)
  expect(r.host).toBe(null)
  expect(r.hostKind).toBe('other')
})

it('classifyHost matches apex and subdomains, else other', () => {
  expect(classifyHost('github.com')).toBe('github')
  expect(classifyHost('GitHub.com')).toBe('github')
  expect(classifyHost('ssh.github.com')).toBe('github')
  expect(classifyHost('gitlab.example.com')).toBe('other')
})

it('parsePrimaryRemote prefers origin, else the first fetch remote', () => {
  const withOrigin = [
    'upstream\thttps://github.com/up/repo.git (fetch)',
    'upstream\thttps://github.com/up/repo.git (push)',
    'origin\tgit@github.com:me/repo.git (fetch)',
    'origin\tgit@github.com:me/repo.git (push)',
  ].join('\n')
  const r = parsePrimaryRemote(withOrigin)
  expect(r!.name).toBe('origin')
  expect(r!.webUrl).toBe('https://github.com/me/repo')

  const noOrigin = [
    'fork\thttps://gitee.com/me/repo.git (fetch)',
    'fork\thttps://gitee.com/me/repo.git (push)',
  ].join('\n')
  const f = parsePrimaryRemote(noOrigin)
  expect(f!.name).toBe('fork')
  expect(f!.hostKind).toBe('gitee')

  expect(parsePrimaryRemote('')).toBe(null)
})

it('parseFetchRemotes keeps every fetch remote in output order', () => {
  const output = [
    'icode\tssh://xubingzhen@icode.baidu.com:8235/baidu/personal-code/repo (fetch)',
    'icode\tssh://xubingzhen@icode.baidu.com:8235/baidu/personal-code/repo (push)',
    'origin\tgit@github.com:me/repo.git (fetch)',
    'origin\tgit@github.com:me/repo.git (push)',
    'fork\thttps://gitee.com/me/repo.git (fetch)',
  ].join('\n')
  const remotes = parseFetchRemotes(output)
  expect(remotes.map(r => r.name)).toEqual(['icode', 'origin', 'fork'])
  expect(remotes[0]!.host).toBe('icode.baidu.com')
  expect(remotes[1]!.hostKind).toBe('github')
  expect(parseFetchRemotes('')).toEqual([])
})

it('pull-ff plans a fast-forward-only pull', () => {
  const plan = planAction({ kind: 'pull-ff' }, false)
  expect(plan).toEqual({ argv: [['git', 'pull', '--ff-only']] })
})

it('classifyActionFailure maps a diverged fast-forward refusal to not-ff', () => {
  const out = classifyActionFailure('', 'fatal: Not possible to fast-forward, aborting.', 128)
  expect(out.code).toBe('not-ff')
})

it('push follows reachable annotated tags without forcing', () => {
  const plan = planAction({ kind: 'push' }, false)
  expect(plan).toEqual({ argv: [['git', 'push', '--porcelain', '--follow-tags']] })
  expect(!JSON.stringify(plan).includes('force')).toBeTruthy()
})

it('publish sets upstream, follows annotated tags and revalidates the remote name', () => {
  expect(planAction({ kind: 'publish', remote: 'origin' }, false)).toEqual({ argv: [['git', 'push', '--porcelain', '--follow-tags', '-u', 'origin', 'HEAD']] })
  // A hostile remote name never reaches the option position.
  expect(planError(planAction({ kind: 'publish', remote: '--upload-pack=evil' }, false))).toBe('invalid-name')
})

it('isSafeRemoteName accepts git remote names and rejects option injection', () => {
  expect(isSafeRemoteName('origin')).toBe(true)
  expect(isSafeRemoteName('fork-2')).toBe(true)
  expect(isSafeRemoteName('team/upstream')).toBe(true)
  expect(isSafeRemoteName('-f')).toBe(false)
  expect(isSafeRemoteName('--upload-pack=x')).toBe(false)
  expect(isSafeRemoteName('')).toBe(false)
  expect(isSafeRemoteName('a b')).toBe(false)
  expect(isSafeRemoteName('origin\n')).toBe(false)
  expect(isSafeRemoteName(null)).toBe(false)
})

it('push receipts distinguish changes from up-to-date rows and remote failure reasons', () => {
  const receipt = (rows: string[], options: Partial<GitRunResult> = {}) => classifyPushFailure({
    exitCode: 1, stdoutLossy: false, timedOut: false, cancelled: false,
    stdout: `To https://tester:secret@example.invalid/repo\n${rows.join('\n')}\n`,
    stderr: 'error: failed to push some refs\nhint: use git pull before pushing again\n', ...options,
  })
  const unchanged = '=\trefs/heads/main:refs/heads/main\t[up to date]'
  const tag = '!\trefs/tags/v1:refs/tags/v1\t[remote rejected] (hook declined)'
  const branch = '!\trefs/heads/main:refs/heads/main\t[rejected] (fetch first)'
  const nonBranch = '!\trefs/notes/test:refs/notes/test\t[rejected] (fetch first)'
  const updated = ' \trefs/heads/main:refs/heads/main\t1c89ab..6dadb0'
  const custom = '!\trefs/heads/other:refs/heads/other\t[remote rejected] (https://tester:secret@example.invalid)'
  expect(receipt([unchanged, tag])).toEqual({ code: 'push-tag-rejected', message: 'Rejected: refs/tags/v1 (remote hook declined)' })
  expect(receipt([branch]).code).toBe('push-non-fast-forward')
  expect(receipt([nonBranch]).code).toBe('git-error')
  expect(receipt([updated, custom]).code).toBe('push-partial')
  expect(receipt([updated, custom]).message).toMatch(/Updated: refs\/heads\/main.*Rejected: refs\/heads\/other/)
  expect(receipt([updated, custom]).message).not.toMatch(/secret|example\.invalid|git pull/)
  expect(receipt([updated, tag], { stdoutLossy: true }).code).toBe('git-error')
  expect(receipt([updated, tag], { stdout: `To remote\n${updated}\n${tag}` }).code).toBe('git-error')
  expect(receipt([updated, tag], { stdout: `${updated}\n${tag}\n` }).code).toBe('git-error')
  expect(receipt([tag, 'X\trefs/tags/v2:refs/tags/v2\t[unknown]']).code).toBe('git-error')
  expect(receipt([updated, tag, 'X\trefs/tags/v2:refs/tags/v2\t[unknown]']).code).toBe('git-error')
  const auth = receipt([], { stderr: "fatal: Authentication failed for 'https://user:toy@credential@example.invalid/repo'" })
  expect(auth.code).toBe('auth-failed')
  expect(auth.message).toMatch(/https:\/\/example\.invalid/)
  expect(auth.message).not.toMatch(/toy|credential/)
})

it('classifyActionFailure maps a rejected push to push-rejected', () => {
  const out = classifyActionFailure('', 'error: failed to push some refs to \'github.com:o/r.git\'\nhint: Updates were rejected because the tip of your current branch is behind', 1)
  expect(out.code).toBe('push-rejected')
})

it('classifyActionFailure maps a credential failure (GIT_TERMINAL_PROMPT=0) to auth-failed', () => {
  expect(classifyActionFailure('', "fatal: could not read Username for 'https://github.com': terminal prompts disabled", 128).code).toBe('auth-failed')
  expect(classifyActionFailure('', 'git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.', 128).code).toBe('auth-failed')
})

it('classifyActionFailure scrubs an embedded credential from the message', () => {
  const out = classifyActionFailure('', "error: failed to push some refs to 'https://x-access-token:ghp_SECRET123@github.com/o/r.git'\nUpdates were rejected", 1)
  expect(out.code).toBe('push-rejected')
  expect(!out.message.includes('ghp_SECRET123'), 'token stripped from the message').toBeTruthy()
  expect(!out.message.includes('x-access-token'), 'userinfo stripped from the message').toBeTruthy()
  expect(out.message.includes('https://github.com/o/r.git'), 'host/path preserved').toBeTruthy()
})

it('an unencoded @ inside the password leaves no userinfo tail behind', () => {
  const r = parseRemote('origin', 'https://user:p@ss@github.com/owner/repo.git')
  expect(r.url, 'the whole authority userinfo is gone').toBe('https://github.com/owner/repo.git')
  expect(r.webUrl).toBe('https://github.com/owner/repo')
  expect(r.host).toBe('github.com')
  // ssh keeps its account name: an identity, not a secret.
  const ssh = parseRemote('origin', 'ssh://git@github.com/owner/repo.git')
  expect(ssh.url).toBe('ssh://git@github.com/owner/repo.git')
})
