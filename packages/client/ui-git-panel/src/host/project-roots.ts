/**
 * Repository roots the session's project declares in the harness workspace
 * configuration: the fourth certified source of repository rows, next to the
 * cwd's own repository, the filesystem scan, and the `.code-workspace` file
 * (ADR-0030).
 *
 * A harness project spans several repositories by configuration: the workspace
 * record's `roots` lists every canonical repository directory of the project,
 * the first being the primary root whose directory every session of that
 * project starts in. Those paths are the operator's own declaration, so they
 * are certified exactly the way a workspace-file folder is — the wire never
 * carries a selector of their absolute path, every candidate is realpath'd,
 * must sit outside the cwd (an entry inside it is the scan's namespace), must
 * carry a `.git` entry, and must survive `git rev-parse --show-toplevel`
 * equalling the directory itself.
 *
 * A declared directory that is not a work-tree top, or that no longer exists,
 * is not a repository and yields no row. A probe that could not answer is
 * reported as unanswered, so the list says it is incomplete instead of reading
 * absence into a broken run (ADR-0013).
 */
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isMissingPathError, isWithin, samePath } from './repos.ts'

/** Ceiling on the configured roots one session's list adds. Each root costs a
 * realpath, a `.git` probe and — for the ones that are repositories — a
 * `rev-parse`, so the count is bounded like the workspace file's own folder
 * list; a project that declares more is reported as truncated rather than
 * probed without end. */
export const PROJECT_ROOTS_MAX = 50

/** One project a deployment configures, as the resolution below reads it. */
export interface ConfiguredProject {
  /** Every canonical repository root the project declares, primary first. */
  readonly roots: readonly string[]
}

/**
 * The configured roots of the project that declares `cwd`.
 *
 * A project is found by its roots, and the registry answers only for the
 * canonical directory of one: a session whose working directory sits *below* a
 * declared root — a monorepo package, a generated tree, a directory the session
 * was moved into — would otherwise resolve no project at all, which is
 * indistinguishable from the deployment configuring none. So containment
 * counts, and the nearest declaring root wins: with one project spanning
 * `/work` and another `/work/typescript`, a session in `/work/typescript/api`
 * belongs to the second, which is the more specific claim (the registry allows
 * a directory another project spans to be declared again by a project that
 * leads with it).
 * @param cwd - the session's canonical working directory.
 * @param projects - the configured projects, in the registry's own order.
 * @returns the roots of the project that declares `cwd` or the nearest root above it, or undefined when no project covers it.
 */
export function projectRootsFor(cwd: string, projects: readonly ConfiguredProject[]): readonly string[] | undefined {
  let nearest: string | undefined
  let roots: readonly string[] | undefined
  for (const project of projects) {
    for (const root of project.roots) {
      if (!isWithin(root, cwd)) continue
      // Two roots can both contain one directory (nesting is allowed across
      // projects) and only one of them can be the longest, so the comparison
      // has no tie to break.
      if (nearest !== undefined && root.length <= nearest.length) continue
      nearest = root
      roots = project.roots
    }
  }
  return roots
}

/** One configured root that is a repository the switcher can offer. */
export interface ConfiguredRoot {
  /** cwd-relative selector with POSIX separators. Absolute only for a root on
   * another drive, which carries `disabled: 'outside'` — no door admits an
   * absolute selector, so the row states why instead of failing on a pick. */
  readonly path: string
  /** Absolute realpath of the work-tree top. */
  readonly root: string
  /** Repository basename. */
  readonly name: string
  /** The root is a repository but no relative selector reaches it. */
  readonly disabled?: 'outside'
}

/** What the project's configured roots produced for one request. */
export interface ConfiguredRoots {
  /** The repositories, in the order the project declares them (primary first;
   * the primary is normally the cwd's own repository and is already the
   * workspace row, so it drops out here). */
  readonly roots: readonly ConfiguredRoot[]
  /** False when at least one declared root could not be probed — git missing,
   * a cancelled or timed-out probe, an unreadable directory — so a repository
   * may exist that this answer does not carry. */
  readonly answered: boolean
  /** The project declares more roots than {@link PROJECT_ROOTS_MAX}. */
  readonly truncated: boolean
}

/** The faces this module reads: the filesystem, and the configuration that
 * resolves a directory to the repository roots declared for it. */
export interface ConfiguredRootsDeps {
  readonly fs: {
    readonly realpath: (path: string) => Promise<string>
    readonly stat: (path: string) => Promise<unknown>
  }
  /**
   * The repository roots the project declaring `cwd` configures, or `null`
   * when that source could not answer. Absent in deployments that compose no
   * workspace configuration (headless, acp): there are then no configured
   * roots at all, which is not the same as an unanswered one.
   */
  readonly projectRoots?: (cwd: string) => Promise<readonly string[] | null>
  readonly signal?: AbortSignal
}

/**
 * Resolve the session's configured repository roots.
 *
 * @param deps - the filesystem, the configured-root source, and the request signal.
 * @param cwd - the session's working directory, which the selectors are relative to.
 * @param toplevel - reports a directory's work-tree top; false means it is none, null that the probe could not answer.
 * @returns the repositories the configuration declares, whether every probe answered, and whether the declared list was capped.
 */
export async function configuredRoots(
  deps: ConfiguredRootsDeps,
  cwd: string,
  toplevel: (dir: string) => Promise<string | false | null>,
): Promise<ConfiguredRoots> {
  if (deps.projectRoots === undefined) return { roots: [], answered: true, truncated: false }
  const declared = await deps.projectRoots(cwd)
  deps.signal?.throwIfAborted()
  if (declared === null) return { roots: [], answered: false, truncated: false }
  const cwdReal = await deps.fs.realpath(cwd).catch(() => cwd)
  deps.signal?.throwIfAborted()
  const roots: ConfiguredRoot[] = []
  let answered = true
  // The cap is applied before any probe: a hostile or broken configuration must
  // not turn one `repo-list` into thousands of spawns.
  for (const declaredPath of declared.slice(0, PROJECT_ROOTS_MAX)) {
    deps.signal?.throwIfAborted()
    const real = await deps.fs.realpath(resolve(cwdReal, declaredPath))
      .catch((error: unknown) => isMissingPathError(error) ? false as const : null)
    deps.signal?.throwIfAborted()
    // A path that is gone is definitively not a repository; a temporary denial
    // is not evidence of anything, so the list calls itself incomplete.
    if (real === null) {
      answered = false
      continue
    }
    if (real === false) continue
    // Inside the cwd (or the cwd itself) belongs to the workspace row and the
    // scan: `repoDirFor` already reaches everything below the cwd, and a second
    // row for one directory would only repeat it under a second selector.
    if (samePath(real, cwdReal) || isWithin(cwdReal, real)) continue
    if (basename(real) === '.git') continue
    try {
      await deps.fs.stat(join(real, '.git'))
    } catch (error) {
      deps.signal?.throwIfAborted()
      if (isMissingPathError(error)) continue
      answered = false
      continue
    }
    deps.signal?.throwIfAborted()
    const top = await toplevel(real)
    deps.signal?.throwIfAborted()
    if (top === null) {
      answered = false
      continue
    }
    // A subdirectory of a repository resolves to its ancestor; a configured root
    // addresses a repository, so only the top itself is a row.
    if (top === false || !samePath(top, real)) continue
    const path = relative(cwdReal, real).split(sep).join('/')
    roots.push({
      path,
      root: real,
      name: basename(real),
      // A root on another drive keeps an absolute path after `relative`; the
      // row stays listed so the configuration is not silently dropped.
      ...(isAbsolute(path) ? { disabled: 'outside' as const } : {}),
    })
  }
  return { roots, answered, truncated: declared.length > PROJECT_ROOTS_MAX }
}
