/**
 * Parse a git remote URL, and the `git remote -v` listing a snapshot is
 * built from, into a browsable https page URL + host classification.
 *
 * Git remotes come in several shapes — scp-like ssh (`git@host:owner/repo.git`),
 * ssh:// , https:// , git:// — all of which must collapse to a single
 * `https://<host>/<path>` page link and a known-host kind for the status-bar
 * icon. Credentials in the URL (`https://user:token@host/…`) are stripped so a
 * token can never leak into an href the browser renders.
 */
import type { GitRemote, RemoteHostKind } from '../types.ts'

/** Map a hostname to a known-host kind (self-hosted / unknown → 'other').
 * @param host - the hostname of the remote URL.
 * @returns the kind whose icon the status bar shows.
 */
export function classifyHost(host: string): RemoteHostKind {
  const h = host.toLowerCase()
  if (h === 'github.com' || h.endsWith('.github.com')) return 'github'
  if (h === 'gitlab.com' || h.endsWith('.gitlab.com')) return 'gitlab'
  if (h === 'gitee.com' || h.endsWith('.gitee.com')) return 'gitee'
  if (h === 'bitbucket.org' || h.endsWith('.bitbucket.org')) return 'bitbucket'
  return 'other'
}

/** Strip a trailing `.git` and any surrounding slashes from a repo path. */
function normalizePath(path: string): string {
  return path.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '')
}

/**
 * Extract `{ host, path }` from a remote URL, or null when it is not a
 * recognizable network URL (e.g. a bare local path `/srv/repo.git`). Any
 * userinfo (`user` / `user:token`) is dropped.
 */
function splitHostPath(raw: string): { host: string; path: string } | null {
  const url = raw.trim()
  if (url === '') return null
  // scp-like syntax: [user@]host:path (no scheme, no slash before the colon).
  const scp = url.match(/^(?:[^@/]+@)?([^/:]+):(.+)$/)
  if (scp !== null && !/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    const [, host = '', scpPath = ''] = scp
    const path = normalizePath(scpPath)
    return host !== '' && path !== '' ? { host, path } : null
  }
  // scheme://[user[:pass]@]host[:port]/path  (ssh, https, http, git, ssh+git…).
  const scheme = url.match(/^[a-z][a-z0-9+.-]*:\/\/([^/]+)\/(.+)$/i)
  if (scheme !== null) {
    const [, authorityField = '', schemePath = ''] = scheme
    let authority = authorityField
    const at = authority.lastIndexOf('@')
    if (at >= 0) authority = authority.slice(at + 1)
    const host = authority.replace(/:\d+$/, '')
    const path = normalizePath(schemePath)
    return host !== '' && path !== '' ? { host, path } : null
  }
  return null
}

/**
 * Drop the userinfo a remote URL can carry (`https://user:token@host/…`). The
 * snapshot ships this URL to every panel, so a token must not ride along just
 * because it is not part of the derived page link. The match runs to the LAST
 * `@` before the first `/` (the authority is the only segment that can hold
 * one), so a password containing a literal `@` is stripped whole instead of
 * leaving its tail behind. `ssh://` keeps its user: that is an account name,
 * not a secret, and it is the only identity such a URL has.
 * @param url - the configured remote URL.
 * @returns the URL without userinfo; unchanged when it carries none or is an
 * `ssh://` URL.
 */
export function scrubUrlCredentials(url: string): string {
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(url)
  if (scheme === null) return url
  const [, protocolName = ''] = scheme
  if (protocolName.toLowerCase() === 'ssh') return url
  return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/\s]*@/i, '$1')
}

/**
 * Build a {@link GitRemote} from a remote name + its configured URL, stripping
 * any credentials the URL carries. `webUrl` is null for a URL that names no
 * network host.
 * @param name - the remote's name, as `git remote` reports it.
 * @param rawUrl - the configured remote URL.
 * @returns the remote, with its browsable page URL and host kind when the URL names a host.
 */
export function parseRemote(name: string, rawUrl: string): GitRemote {
  const url = scrubUrlCredentials(rawUrl)
  const parsed = splitHostPath(url)
  if (parsed === null) {
    return { name, url, webUrl: null, host: null, hostKind: 'other' }
  }
  return {
    name,
    url,
    webUrl: `https://${parsed.host}/${parsed.path}`,
    host: parsed.host,
    hostKind: classifyHost(parsed.host),
  }
}

/**
 * Parse every fetch remote from `git remote -v`, preserving the output order.
 * Lines look like `origin\thttps://…\t(fetch)`; a remote appears once even when
 * it has several fetch refspecs.
 * @param stdout - the full `git remote -v` output.
 * @returns one remote per distinct name, in the order the lines list them.
 */
export function parseFetchRemotes(stdout: string): GitRemote[] {
  const byName = new Map<string, GitRemote>()
  for (const line of stdout.split('\n')) {
    const m = line.match(/^(\S+)\t(\S+)\s+\(fetch\)$/)
    if (m === null) continue
    const [, name = '', remoteUrl = ''] = m
    if (!byName.has(name)) byName.set(name, parseRemote(name, remoteUrl))
  }
  return [...byName.values()]
}

/**
 * Pick the primary remote from `git remote -v` output and parse its fetch URL.
 * Prefers `origin`; otherwise the first remote listed. Lines look like
 * `origin\thttps://…\t(fetch)` — only `(fetch)` rows are considered.
 * @param stdout - the full `git remote -v` output.
 * @returns the parsed primary remote, or null when the output lists no fetch remote.
 */
export function parsePrimaryRemote(stdout: string): GitRemote | null {
  const remotes = parseFetchRemotes(stdout)
  if (remotes.length === 0) return null
  const [first = null] = remotes
  return remotes.find(r => r.name === 'origin') ?? first
}
