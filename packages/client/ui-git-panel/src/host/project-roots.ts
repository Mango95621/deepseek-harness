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
 * are certified exactly the way a workspace-file folder is — every candidate is
 * realpath'd, must sit outside the cwd (an entry inside it is the scan's
 * namespace), must carry a `.git` entry, and must survive `git rev-parse
 * --show-toplevel` equalling the directory itself. The declaration is also the
 * only allow-list behind an absolute request root: `allowed` reports the roots
 * a request may anchor at, and nothing outside one of them is ever read
 * (ADR-0048).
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
  /** The project's display title; null/undefined when the deployment names none. */
  readonly title?: string | null
}

/**
 * The project that declares `cwd`.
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
 * @returns the project that declares `cwd` or the nearest root above it, or undefined when no project covers it.
 */
export function projectFor(cwd: string, projects: readonly ConfiguredProject[]): ConfiguredProject | undefined {
  let nearest: string | undefined
  let found: ConfiguredProject | undefined
  for (const project of projects) {
    for (const root of project.roots) {
      if (!isWithin(root, cwd)) continue
      // Two roots can both contain one directory (nesting is allowed across
      // projects) and only one of them can be the longest, so the comparison
      // has no tie to break.
      if (nearest !== undefined && root.length <= nearest.length) continue
      nearest = root
      found = project
    }
  }
  return found
}

/** One configured root that is a repository the switcher can offer. */
export interface ConfiguredRoot {
  /** Selector with POSIX separators: cwd-relative when one exists, otherwise
   * this root's absolute realpath, which the request carries as `repoRoot`
   * ({@link AbsoluteRepoRoot}) — a root on another drive has no relative
   * spelling, and saying so instead of offering the row made the project's own
   * configuration unreachable. */
  readonly path: string
  /** Absolute realpath of the work-tree top. */
  readonly root: string
  /** Repository basename. */
  readonly name: string
}

/** The project's own row: its primary root, and the title that names it. */
export interface PrimaryRoot {
  /** Absolute realpath of the project's primary root (the first it declares). */
  readonly root: string
  /** The project's display title. */
  readonly title: string
}

/** What the project's configured roots produced for one request. */
export interface ConfiguredRoots {
  /** The repositories, in the order the project declares them (primary first;
   * the primary is normally the cwd's own repository and is already the
   * workspace row, so it drops out here). */
  readonly roots: readonly ConfiguredRoot[]
  /** Realpaths of every declared root that exists, including the ones the rows
   * above drop (the cwd itself, and a root inside it). This is the allow-list a
   * request's absolute root is admitted against: containment in one of these is
   * what the project declared, so a wire value can name no directory outside it
   * (ADR-0048). */
  readonly allowed: readonly string[]
  /** The project's primary root and title, when the deployment names the project
   * and that root resolved. The primary root is the row that stands for the
   * whole project, so whichever row carries it is labelled by the title — a row
   * this answer does not itself list (the anchor, or the session's own row) is
   * still named by it. */
  readonly primary?: PrimaryRoot
  /** False when at least one declared root could not be probed — git missing,
   * a cancelled or timed-out probe, an unreadable directory — so a repository
   * may exist that this answer does not carry. */
  readonly answered: boolean
  /** The project declares more roots than {@link PROJECT_ROOTS_MAX}. */
  readonly truncated: boolean
}

/** The faces this module reads: the filesystem, and the configuration that
 * resolves a directory to the project declaring it. */
export interface ConfiguredRootsDeps {
  readonly fs: {
    readonly realpath: (path: string) => Promise<string>
    readonly stat: (path: string) => Promise<unknown>
  }
  /**
   * The project declaring `cwd`, or `null` when that source could not answer.
   * Absent in deployments that compose no workspace configuration (headless,
   * acp): there are then no configured roots at all, which is not the same as
   * an unanswered one.
   */
  readonly projectRoots?: (cwd: string) => Promise<ConfiguredProject | null>
  readonly signal?: AbortSignal
}

/**
 * Resolve the session's configured repository roots.
 *
 * @param deps - the filesystem, the configured-project source, and the request signal.
 * @param cwd - the session's working directory, which the selectors are relative to.
 * @param toplevel - reports a directory's work-tree top; false means it is none, null that the probe could not answer.
 * @returns the repositories the configuration declares, the roots a request may
 * anchor at, whether every probe answered, and whether the declared list was capped.
 */
export async function configuredRoots(
  deps: ConfiguredRootsDeps,
  cwd: string,
  toplevel: (dir: string) => Promise<string | false | null>,
): Promise<ConfiguredRoots> {
  if (deps.projectRoots === undefined) return { roots: [], allowed: [], answered: true, truncated: false }
  const declaredProject = await deps.projectRoots(cwd)
  deps.signal?.throwIfAborted()
  if (declaredProject === null) return { roots: [], allowed: [], answered: false, truncated: false }
  const declared = declaredProject.roots
  const title = declaredProject.title
  const cwdReal = await deps.fs.realpath(cwd).catch(() => cwd)
  deps.signal?.throwIfAborted()
  const roots: ConfiguredRoot[] = []
  const allowed: string[] = []
  let primary: PrimaryRoot | undefined
  let answered = true
  // The cap is applied before any probe: a hostile or broken configuration must
  // not turn one `repo-list` into thousands of spawns.
  for (const [index, declaredPath] of declared.slice(0, PROJECT_ROOTS_MAX).entries()) {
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
    allowed.push(real)
    // The first declared root is the project's primary: its own working
    // directory, and the row that stands for the whole project.
    if (index === 0 && typeof title === 'string' && title !== '') primary = { root: real, title }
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
    const relativePath = relative(cwdReal, real).split(sep).join('/')
    roots.push({
      // A root on another drive keeps an absolute path after `relative`, which
      // is exactly how such a row is addressed (see `path`).
      path: isAbsolute(relativePath) ? real : relativePath,
      root: real,
      name: basename(real),
    })
  }
  return { roots, allowed, ...(primary === undefined ? {} : { primary }), answered, truncated: declared.length > PROJECT_ROOTS_MAX }
}
