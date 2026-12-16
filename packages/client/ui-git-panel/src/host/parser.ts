/**
 * git output parsers: porcelain status, log, branch, numstat, name-status.
 * Pure functions over raw stdout, no I/O.
 */
import type { GitBranch, GitChange, GitChangeStatus, GitCommit, GitFileStat, GraphCommit, GitRef, StashEntry } from '../types.ts'

/**
 * Build a GitCommit from a `%H\x1f%h\x1f%s\x1f%an\x1f%aI`-ordered field array
 * (the body, when present, is the caller's `parts.slice(5)`). Null when the
 * record is too short or carries no hash.
 * @param parts - one record's fields, split on the unit separator.
 * @returns the commit, or null when fewer than five fields arrived or the hash
 *   is empty.
 */
export function commitFromFields(parts: readonly string[]): GitCommit | null {
  const [hash, shortHash = '', subject = '', author = '', dateIso = ''] = parts
  if (parts.length < 5 || hash === undefined || hash === '') return null
  return { hash, shortHash, subject, author, dateIso }
}

/** Map a porcelain single-column status char to our status vocabulary. `?` is
 * not here: `parseStatus` turns a `??` record into its own untracked entry
 * before any column is mapped, so no caller can pass it. */
function statusOf(code: string): GitChangeStatus {
  switch (code) {
    case 'A': return 'added'
    case 'M': return 'modified'
    case 'D': return 'deleted'
    case 'R': return 'renamed'
    case 'C': return 'added'
    case 'T': return 'typechange'
    case 'U': return 'conflicted'
    default: return 'modified'
  }
}

/**
 * Parse `git status --porcelain=v1 -z`. A mixed XY (both non-space, e.g. MM)
 * is split into a staged side (X) and an unstaged side (Y). Untracked (??) is
 * a single unstaged entry. Real conflicts (UU/AA/DD…) stay one entry. A rename
 * or copy carries its source path (`new\0old`) onto the side whose column says
 * R/C — the other side is an unrelated edit and names no source.
 *
 * `lossy` marks a read that lost the stream's head: the first NUL field is then
 * whatever fragment survived, and reading its first two characters as XY turns
 * it into a change that never happened (a real path, so a discard would act on
 * it). That field is dropped — the remaining ones are whole records.
 * @param stdout - NUL-separated porcelain output.
 * @param opts - `lossy` drops the first field of a read that lost the stream's
 *   head, so a fragment is never read as a status.
 * @returns the changes, a path whose index and work-tree columns disagree
 *   yielding its staged entry before its unstaged one.
 */
export function parseStatus(stdout: string, opts?: { readonly lossy?: boolean }): GitChange[] {
  const out: GitChange[] = []
  const records = stdout.split('\0')
  for (let i = opts?.lossy === true ? 1 : 0; i < records.length; i++) {
    const rec = records[i]
    if (rec === undefined || rec.length < 3) continue
    const [x = '', y = ''] = rec
    let path = rec.slice(3)
    // Renames/copies encode "new\0old" — the old path is the next NUL field.
    let oldPath: string | undefined
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      oldPath = records[i + 1]
      i++ // consume the old-path field
    }
    const isDirectory = path.endsWith('/')
    if (isDirectory) path = path.replace(/\/+$/, '')
    if (x === '?' && y === '?') {
      out.push({ path, status: 'untracked', staged: false, isDirectory })
      continue
    }
    if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) {
      out.push({ path, status: 'conflicted', staged: false, isDirectory })
      continue
    }
    // The source belongs to the renamed side only: `RM` is a rename in the
    // index plus an unrelated edit in the work tree.
    const renamed = (col: string): boolean => col === 'R' || col === 'C'
    const source = (col: string): { oldPath?: string } => (oldPath !== undefined && renamed(col) ? { oldPath } : {})
    if (x !== ' ' && x !== '?') {
      out.push({ path, status: statusOf(x), staged: true, isDirectory, ...source(x) })
    }
    if (y !== ' ' && y !== '?') {
      out.push({ path, status: statusOf(y), staged: false, isDirectory, ...source(y) })
    }
  }
  return out
}

/**
 * Parse a graph log emitted with the record format:
 *   %H%x1f%h%x1f%P%x1f%an%x1f%aI%x1f%D%x1f%s%x1e
 * (unit sep 0x1f between fields, record sep 0x1e between commits.)
 * @param stdout - the log output in that record format.
 * @returns the commits in stream order; a record with fewer than seven fields
 *   is skipped, and extra field separators fold back into the subject.
 */
export function parseGraphLog(stdout: string): GraphCommit[] {
  const out: GraphCommit[] = []
  for (const record of stdout.split('\x1e')) {
    const rec = record.replace(/^\n+/, '')
    if (rec.trim() === '') continue
    // Bounded split: the subject (last field) may itself contain a stray 0x1f
    // from crafted commit metadata; capping at 7 pieces keeps every earlier
    // field aligned and folds any extra separators back into the subject.
    const parts = rec.split('\x1f')
    if (parts.length < 7) continue
    const [hash = '', shortHash = '', parentsRaw = '', author = '', dateIso = '', decoration = ''] = parts
    const subject = parts.slice(6).join('\x1f')
    const parentsText = parentsRaw.trim()
    const parents = parentsText === '' ? [] : parentsText.split(/\s+/)
    out.push({
      hash,
      shortHash,
      subject,
      author,
      dateIso,
      parents,
      refs: parseRefs(decoration),
    })
  }
  return out
}

/** Parse the `%D` decoration into structured refs.
 * @param decoration - the decoration for one commit, comma-separated.
 * @returns the refs in decoration order; a bare `HEAD` yields no ref, and
 *   `HEAD -> x` marks the ref named after the arrow as head.
 */
export function parseRefs(decoration: string): GitRef[] {
  const refs: GitRef[] = []
  for (const raw of decoration.split(',')) {
    let token = raw.trim()
    if (token === '') continue
    let head = false
    if (token.startsWith('HEAD -> ')) {
      head = true
      token = token.slice('HEAD -> '.length).trim()
    } else if (token === 'HEAD') {
      continue
    }
    // Classification order matters. The history query runs with `--decorate=full`,
    // so refs normally arrive as `refs/heads/…` / `refs/remotes/…` / `refs/tags/…`,
    // which disambiguates a local branch whose name contains a slash
    // (e.g. `feat/foo`) from a remote-tracking ref — the short `%D` form cannot.
    if (token.startsWith('tag: ')) {
      refs.push({ kind: 'tag', name: token.slice('tag: '.length).trim().replace(/^refs\/tags\//, ''), head: false })
    } else if (token.startsWith('refs/tags/')) {
      refs.push({ kind: 'tag', name: token.slice('refs/tags/'.length), head: false })
    } else if (token.startsWith('refs/remotes/')) {
      refs.push({ kind: 'remote', name: token.slice('refs/remotes/'.length), head })
    } else if (token.startsWith('refs/heads/')) {
      refs.push({ kind: 'branch', name: token.slice('refs/heads/'.length), head })
    } else if (head) {
      // `HEAD -> …` always names the checked-out local branch, slashes or not.
      refs.push({ kind: 'branch', name: token, head })
    } else if (token.startsWith('origin/') || token.includes('/')) {
      // Short-decoration fallback: a `<remote>/<branch>` shape reads as remote.
      refs.push({ kind: 'remote', name: token, head })
    } else {
      refs.push({ kind: 'branch', name: token, head })
    }
  }
  return refs
}

/**
 * Parse `git for-each-ref` local/remote branch lines:
 * `name\0shortHash\0track\0ref\0symref`. A non-empty `symref` marks a symbolic
 * row (`refs/remotes/origin/HEAD` → `refs/remotes/origin/main`), which is not a
 * branch: dropping it here keeps `origin` out of the list, and — unlike a
 * name-suffix filter — does not hide a real branch called `feature/HEAD`.
 * @param stdout - `for-each-ref` output, one line per ref.
 * @returns the branches in stream order, each with a null short hash when the
 *   line carried none and with ahead/behind when the track field reported them.
 */
export function parseBranches(stdout: string): GitBranch[] {
  const out: GitBranch[] = []
  for (const line of stdout.split('\n')) {
    if (line.trim() === '') continue
    const [name, shortHash = '', track = '', ref = '', symref = '', upstream = ''] = line.split('\0')
    if (name === undefined || name === '' || symref !== '') continue
    const branch: { name: string; shortHash: string | null; ahead?: number; behind?: number; ref?: string; upstream?: string } = {
      name,
      shortHash: shortHash === '' ? null : shortHash,
      ...(ref === '' ? {} : { ref }),
      ...(upstream === '' ? {} : { upstream }),
    }
    const ahead = /ahead (\d+)/.exec(track)
    const behind = /behind (\d+)/.exec(track)
    if (ahead) branch.ahead = Number(ahead[1])
    if (behind) branch.behind = Number(behind[1])
    out.push(branch)
  }
  return out
}

/** Parse `git for-each-ref` tag lines: `name\0shortHash\0ref` per line.
 * @param stdout - the tag output, one line per tag.
 * @returns the tags in stream order, each with a null short hash when the line
 *   carried none.
 */
export function parseTags(stdout: string): GitBranch[] {
  const out: GitBranch[] = []
  for (const line of stdout.split('\n')) {
    if (line.trim() === '') continue
    const [name, shortHash = '', ref = ''] = line.split('\0')
    if (name) out.push({ name, shortHash: shortHash === '' ? null : shortHash, ...(ref === '' ? {} : { ref }) })
  }
  return out
}

/**
 * Parse `git stash list -z --format=%gd%x1f%H%x1f%gs%x1f%cr` into stash entries.
 * Each NUL-separated record is: selector (`stash@{N}`), the stash commit SHA, the
 * reflog subject, and a relative time. The subject is either auto ("WIP on
 * <branch>: <sha> <subj>") or custom ("On <branch>: <message>"); the branch is
 * the text between "on " and the first ": ", and the message is after it.
 * @param stdout - NUL-separated records of selector, SHA, subject, relative time.
 * @returns the entries in stash order; a record whose selector is not
 *   `stash@{N}` is skipped, and a subject naming no branch yields a null one.
 */
export function parseStashList(stdout: string): StashEntry[] {
  const out: StashEntry[] = []
  for (const record of stdout.split('\0')) {
    if (record.trim() === '') continue
    const [selector = '', sha = '', subject = '', relTime = ''] = record.split('\x1f')
    const idxMatch = /stash@\{(\d+)\}/.exec(selector)
    if (idxMatch === null) continue
    const index = Number(idxMatch[1])
    let branch: string | null = null
    let message = subject
    // "WIP on main: 1234567 subj" / "On main: custom msg"
    const m = /^(?:WIP on|On) (.+?): (.*)$/s.exec(subject)
    if (m !== null) {
      // Both groups always participate in this pattern, so a successful match
      // leaves neither undefined; the fallbacks exist for
      // `noUncheckedIndexedAccess` alone.
      /* v8 ignore next -- `(.+?)` guarantees a first group */
      branch = m[1] === '(no branch)' ? null : (m[1] ?? null)
      /* v8 ignore next -- `(.*)` guarantees a second group */
      message = m[2] ?? ''
    }
    out.push({ index, sha: sha.trim(), message: message.trim(), branch, relTime: relTime.trim() })
  }
  return out
}

/**
 * Parse `git show --name-status -z` into stats with an explicit state machine:
 * read a status token, then consume exactly the paths it owns (2 for R/C, 1
 * otherwise). A malformed token stops the scan rather than silently shifting
 * every later field, so one bad entry can't corrupt the whole list.
 * @param stdout - NUL-separated status tokens and the paths each one owns.
 * @returns the stats read before the first malformed token.
 */
export function parseNameStatus(stdout: string): GitFileStat[] {
  const out: GitFileStat[] = []
  const tokens = stdout.split('\0')
  let i = 0
  while (i < tokens.length) {
    const tok = tokens[i]
    if (tok === undefined || tok === '') { i += 1; continue }
    const code = tok[0]
    if (code === undefined || !/[AMDRCTU]/.test(code)) break
    if (code === 'R' || code === 'C') {
      const newPath = tokens[i + 2] // R/C: status, old, new
      if (newPath === undefined) break
      out.push({ path: newPath, status: statusOf(code) })
      i += 3
    } else {
      const path = tokens[i + 1]
      if (path === undefined) break
      if (path !== '') out.push({ path, status: statusOf(code) })
      i += 2
    }
  }
  return out
}

/** Sum `git diff --numstat` output: { insertions, deletions }. Binary rows ("-") skipped.
 * @param stdout - tab-separated `added deleted path` lines.
 * @returns the totals; a line whose counts are not finite contributes nothing.
 */
export function sumNumstat(stdout: string): { insertions: number; deletions: number } {
  let insertions = 0
  let deletions = 0
  for (const line of stdout.split('\n')) {
    if (line.trim() === '') continue
    const parts = line.split('\t')
    if (parts.length < 2) continue
    const add = Number(parts[0])
    const del = Number(parts[1])
    if (Number.isFinite(add)) insertions += add
    if (Number.isFinite(del)) deletions += del
  }
  return { insertions, deletions }
}
