/**
 * Input validation for the host trust boundary. Paths, refs, and branch names
 * arriving over RPC are the only untrusted argv material; every git command
 * that would otherwise place them in an option position is guarded here.
 * Subcommands that accept `--end-of-options` additionally pass the value after
 * it (belt-and-suspenders); `checkout` and `reset` do not — those subcommands
 * reject that option — so for them this validation is the only guard.
 */
import { HISTORY_PATH_SEARCH_MAX_LENGTH } from '../types.ts'

/**
 * A repository-relative path is safe when it stays inside the work tree.
 *
 * Absolute spellings are refused whatever they name — POSIX `/x`, win32
 * `C:/x` and UNC `\\server` alike — and a path that climbs above the root is
 * refused however its separators are spelled, so no host-relative spelling is
 * taken for a name on a different platform than the one git runs on.
 * @param path - repository-relative path from an RPC request.
 * @returns whether the path stays inside the work tree.
 */
export function isSafePath(path: string): boolean {
  if (path === '' || /^(?:[/\\]|[A-Za-z]:[/\\])/.test(path)) return false
  let depth = 0
  for (const segment of path.split(/[/\\]+/)) {
    if (segment === '' || segment === '.') continue
    if (segment !== '..') {
      depth += 1
      continue
    }
    if (depth === 0) return false
    depth -= 1
  }
  return true
}

/**
 * Whether a repository-relative path names git's own directory (or anything
 * below it). `.git` is a directory in a plain checkout and a *file* in a linked
 * worktree or submodule, but either way nothing below it is workspace content.
 * Diffing such a path is worse than useless: `git diff --no-index` bypasses
 * git's own exclusion and would serve `config` (which can carry a remote URL
 * with credentials) as an ordinary new file.
 * @param path - repository-relative path.
 * @returns whether any path segment names git's own directory.
 */
export function isGitInternalPath(path: string): boolean {
  // Case-insensitive: the default macOS filesystem resolves `.GIT/config` to
  // the same file, so an exact-case check would be a bypass there.
  return path.split(/[\\/]+/).some(segment => segment.toLowerCase() === '.git')
}

// Control chars, space, DEL, and the glob / rev-expression metacharacters a
// plain branch/tag/commit ref we filter by must never contain.
const REV_META = /[\x00-\x20\x7f~^:?*[\\]/

/**
 * A ref (branch / tag / commit-ish) is safe as a bare argv element: no leading
 * `-` (would be parsed as a git option — the `--output=` file-write vector),
 * no whitespace/control chars, no glob or rev-range metacharacters.
 * @param input - branch, tag, or commit-ish supplied over RPC.
 * @returns whether the value is safe as a bare argv element.
 */
export function isSafeRev(input: string): boolean {
  if (input === '' || input.startsWith('-')) return false
  if (REV_META.test(input)) return false
  if (input.includes('..') || input.includes('@{')) return false
  return true
}

/** A branch name for `git checkout`: the ref rules plus the shapes a rev
 * filter tolerates but checkout would misread — a bare `.` (checkout takes it
 * as a path and restores the work tree from the index), a trailing `.` or
 * `.lock`, and a bare `@`.
 * @param name - candidate branch name for `git checkout`.
 * @returns whether checkout reads the value as a branch rather than as a path or rev expression.
 */
export function isSafeBranchName(name: string): boolean {
  if (!isSafeRev(name)) return false
  if (name === '.' || name === '@') return false
  if (name.startsWith('/')) return false
  if (name.endsWith('.') || name.endsWith('.lock')) return false
  return true
}

/** A git remote name for `git push -u <remote> HEAD`. Allows the characters git
 * permits in a remote name (alphanumerics, `._/-`) but never a leading dash, so
 * a configured remote can never slip into the option position.
 * @param name - value read as a remote name.
 * @returns whether the value is a string usable as a git remote name.
 */
export function isSafeRemoteName(name: unknown): name is string {
  return typeof name === 'string' && name.length <= 128
    && /^[A-Za-z0-9._]/.test(name) && !/[^A-Za-z0-9._/-]/.test(name)
}

/** Search text accepted by the history path filter. Empty/whitespace is absent.
 * The length cap counts the raw input (code units); escaping below can push the
 * result past it (an astral char halves its capacity; a metachar at the cut
 * adds one). That is safe: the result is only passed to git as a single
 * pathspec after `--`, wildmatch has no length limit, and such a long literal
 * can never match a real file name (NAME_MAX caps at 255).
 * @param input - raw path-search text from an RPC request; undefined means the filter is absent.
 * @returns the trimmed search text, or the rejection reason when the input is not an acceptable string.
 */
export function validateHistoryPathSearch(
  input: unknown,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly message: string } {
  if (input === undefined) return { ok: true, value: '' }
  if (typeof input !== 'string') return { ok: false, message: 'path search must be a string' }
  if (input.length > HISTORY_PATH_SEARCH_MAX_LENGTH) return { ok: false, message: 'path search is too long' }
  if (/[\x00-\x1f\x7f-\x9f]/.test(input)) return { ok: false, message: 'path search contains a control character' }
  return { ok: true, value: input.trim() }
}

/**
 * Escape the four metacharacters in Git's default wildcard pathspec syntax.
 * @param keyword - validated path-search text.
 * @returns a wildcard pathspec matching paths that contain the keyword, case-insensitively and anchored at the repository root.
 */
export function historyPathspec(keyword: string): string {
  const escaped = keyword.replace(/[\\*?\[\]]/g, '\\$&')
  return `:(top,icase)*${escaped}*`
}

/**
 * The pathspec for one exact file: `:(top,literal)` anchors it at the
 * repository root and turns off glob magic, so a file named `*.ts` (or one whose
 * name contains `*`, `?`, `[`) selects itself and nothing else. The path is
 * repository-relative, matching what the change list and the file browser use.
 * @param path - repository-relative path (already validated by isSafePath).
 * @returns a literal pathspec selecting exactly that path, anchored at the repository root.
 */
export function exactPathspec(path: string): string {
  return `:(top,literal)${path}`
}
