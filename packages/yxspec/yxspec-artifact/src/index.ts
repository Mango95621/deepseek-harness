/**
 * The YXSpec artifact ledger. YXSpec's completion rule is that a step is done when its
 * artifacts have landed on disk — never when the agent says it is done. This service is
 * that rule, made mechanical and readable by other plugins.
 *
 * The ledger watches the workspace for file writes the harness performs (through the
 * `fs/write` observation point) and answers `landed(path)` from real filesystem state.
 * It deliberately re-stats on every query rather than trusting an accumulated set, so a
 * file removed out of band is reported as gone: a step that lost its inputs must go back
 * to failing its gate.
 * @module @deepseek-ai/dsh-yxspec-artifact
 */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { readdir, stat } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { PROJECT_TREE_ROOTS, resolveProjectTree } from '@deepseek-ai/dsh-yxspec/project'
import { YxspecService } from '@deepseek-ai/dsh-yxspec'
// Type-only: pulls the `ctx.workspaceRegistry` service merge.
import type {} from '@deepseek-ai/dsh-workspace'

/**
 * The most directory entries one pattern query may visit.
 *
 * A declared path is workspace data, so a pattern that fits nothing must not read the
 * whole tree to learn that; the budget bounds the search without keeping a cache, which
 * would be the stale answer the ledger exists to avoid.
 */
const PATTERN_ENTRY_BUDGET = 20_000

/**
 * Whether one path segment fits one directory entry name, where `*` matches any run of
 * characters inside the segment and every other character is literal.
 * @param pattern - the segment pattern, containing at least one `*`.
 * @param name - the entry name to test.
 * @returns whether the name fits.
 */
function segmentMatches(pattern: string, name: string): boolean {
  const parts = pattern.split('*')
  const head = parts[0] ?? ''
  const tail = parts[parts.length - 1] ?? ''
  if (!name.startsWith(head) || !name.endsWith(tail)) return false
  let at = head.length
  for (const part of parts.slice(1, -1)) {
    // An empty part between two stars matches nothing, so it moves the cursor nowhere.
    const found = name.indexOf(part, at)
    if (found < 0) return false
    at = found + part.length
  }
  // The middle parts must not run into the tail, which the ends already claimed.
  return at <= name.length - tail.length
}

/** Plugin configuration. */
export interface Config {
  /**
   * Emission interval for the `yxspec/artifact-write` observation event, in milliseconds.
   * Zero disables emission; the ledger still answers queries.
   */
  emitIntervalMs?: number
}

/**
 * Whether one existing path counts as landed: a file that holds bytes, or a tree that
 * exists.
 *
 * A file with no bytes is not an artifact — without this rule a `touch` satisfies a gate
 * that asks for a document, and the flow records a placeholder where the operator's own
 * repair decision belongs. A tree is judged by its existence alone: a cell declares a
 * directory to work inside it, and the flow writes into that directory over the steps that
 * follow, so requiring content would report one the step had just created as missing.
 * @param path - absolute path to test.
 * @returns true when the path exists and, being a file, holds bytes.
 */
async function landedAt(path: string): Promise<boolean> {
  let info: Awaited<ReturnType<typeof stat>>
  try {
    info = await stat(path)
  } catch {
    return false
  }
  return info.isFile() ? info.size > 0 : true
}

/** Schemastery configuration for the artifact ledger. */
export const Config: z<Config> = z.object({
  emitIntervalMs: z.natural().default(0),
})

export const name = 'yxspec-artifact'
export const inject = ['yxspec']

/** One observed artifact write. */
export interface ArtifactWrite {
  /** Workspace-relative path (POSIX separators). */
  readonly path: string
  /** Size in bytes at observation time. */
  readonly bytes: number
  /** Whether this path is a declared input of any stage step. */
  readonly declared: boolean
}

/**
 * The artifact ledger. Answers existence queries against the workspace root the YXSpec
 * service resolved, so every consumer shares one path base.
 */
export class YxspecArtifactLedger extends Service {
  // Declared on the class as well as on the module: the loader's `unwrapExports`
  // prefers `export default`, so it reads the class's own `inject` and drops the
  // module-level one. Without this the constructor runs before `yxspec` exists
  // and the ledger dies with "cannot get property yxspec without inject".
  static inject = ['yxspec']

  private readonly root: string
  private readonly emitIntervalMs: number

  /**
   * @param ctx - the owning context.
   * @param config - resolved configuration.
   */
  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'yxspecArtifacts')
    this.root = ctx.yxspec.root
    this.emitIntervalMs = config.emitIntervalMs ?? 0
  }

  /** The workspace root every path in this ledger is relative to. */
  get base(): string {
    return this.root
  }

  /**
   * Whether a project-relative path has landed. Re-reads on every call; a path that
   * vanished since an earlier call reads as absent.
   *
   * A path with no `*` is one entry, and counts whether it is a file or a directory: a
   * cell that emits a tree declares the tree. A path containing `*` matches any entry the
   * pattern fits, which is how a step that writes one file per module declares its
   * product — see {@link PATTERN_ENTRY_BUDGET} for the bound on that search.
   *
   * The path is looked for under every tree the project may keep it in — see
   * {@link PROJECT_TREE_ROOTS} — because a stage declares its artifacts against the tree
   * the process works in, and a project that keeps that tree under `YX_Docs` writes the
   * same relative path the project root would otherwise hold. A session that produced an
   * artifact there and a card that still reports it missing is the failure this avoids.
   *
   * What counts as landed is {@link landedAt}'s question: a file that holds bytes, or a
   * tree that exists. A file written empty is reported as missing however recently it was
   * created, so no caller can satisfy the flow with a placeholder.
   * @param rel - the project-relative path (POSIX separators).
   * @returns true when the path counts as landed under one of the project's trees, or when some entry matches the pattern the same way.
   */
  async landed(rel: string): Promise<boolean> {
    const norm = this.normalize(rel)
    for (const base of this.treeBases()) {
      if (!norm.includes('*')) {
        if (await landedAt(resolve(base, norm))) return true
        continue
      }
      if (await this.matchesPattern(norm.split('/'), base, 0, { left: PATTERN_ENTRY_BUDGET })) return true
    }
    return false
  }

  /**
   * The absolute roots a declared project path may be written under, in the
   * order they are consulted.
   * @returns one absolute root per candidate tree.
   */
  private treeBases(): readonly string[] {
    return PROJECT_TREE_ROOTS.map(relative => relative === '' ? this.root : join(this.root, relative))
  }

  /**
   * Which of the given paths have landed, in one pass.
   * @param rels - workspace-relative paths.
   * @returns the subset that exists on disk, in input order.
   */
  async landedOf(rels: readonly string[]): Promise<readonly string[]> {
    const out: string[] = []
    for (const rel of rels) {
      if (await this.landed(rel)) out.push(rel)
    }
    return out
  }

  /**
   * Which of the given paths are still missing.
   * @param rels - workspace-relative paths.
   * @returns the subset absent from disk, in input order.
   */
  async missingOf(rels: readonly string[]): Promise<readonly string[]> {
    const out: string[] = []
    for (const rel of rels) {
      if (!(await this.landed(rel))) out.push(rel)
    }
    return out
  }

  /**
   * Record an observed write. Called by the plugin's own `fs` observation hook; public so a
   * deployment can feed the ledger from an out-of-band watcher.
   * @param rel - the workspace-relative path written.
   * @returns the recorded observation, or `undefined` when the path is outside the workspace.
   */
  async observe(rel: string): Promise<ArtifactWrite | undefined> {
    const abs = this.resolveOne(rel)
    let bytes = 0
    try {
      const info = await stat(abs)
      if (!info.isFile()) return undefined
      bytes = info.size
    } catch {
      return undefined
    }
    const write: ArtifactWrite = { path: this.relativize(abs), bytes, declared: this.isDeclared(rel) }
    if (this.emitIntervalMs > 0) this.ctx.emit('yxspec/artifact-write', write)
    return write
  }

  /**
   * Whether any stage step declares this path as a required input.
   * @param rel - the workspace-relative path.
   * @returns true when some step gates on it.
   */
  isDeclared(rel: string): boolean {
    const norm = this.normalize(rel)
    for (const stage of this.ctx.yxspec.stages()) {
      for (const step of stage.steps) {
        const declared = [...step.consumes, ...step.produces]
        if (declared.some(artifact => this.normalize(artifact.path) === norm)) return true
      }
    }
    return false
  }

  /**
   * Whether some entry under `dir` fits the remaining path segments.
   *
   * Literal segments descend without listing, so only the `*` segments pay for a
   * `readdir`. The budget is shared across the whole walk, so a pattern like `**` cannot
   * turn a query into a full-tree scan.
   * @param segments - the pattern's path segments.
   * @param dir - the absolute directory to search.
   * @param at - the segment index to match at.
   * @param budget - remaining entry visits for this query.
   * @returns true when a matching entry exists.
   */
  private async matchesPattern(
    segments: readonly string[],
    dir: string,
    at: number,
    budget: { left: number },
  ): Promise<boolean> {
    const segment = segments[at]
    /* v8 ignore next -- every recursive call is guarded by `last`, so `at` never runs past
     * the pattern; the guard is here so a future caller cannot index off the end. */
    if (segment === undefined) return false
    const last = at === segments.length - 1

    if (!segment.includes('*')) {
      const next = join(dir, segment)
      if (last) return await landedAt(next)
      return await this.matchesPattern(segments, next, at + 1, budget)
    }

    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return false
    }
    for (const entry of entries) {
      /* v8 ignore next -- the budget is a safety bound for a workspace far larger than any
       * test builds; reaching it needs 20,000 entries under one wildcard. */
      if (budget.left <= 0) return false
      budget.left--
      if (!segmentMatches(segment, entry.name)) continue
      // An entry that fits the last segment is the artifact, whatever kind it is, once it
      // holds something: a touched file is not the artifact the pattern asked for.
      if (last) {
        if (await landedAt(join(dir, entry.name))) return true
        continue
      }
      if (!entry.isDirectory()) continue
      if (await this.matchesPattern(segments, join(dir, entry.name), at + 1, budget)) return true
    }
    return false
  }

  private resolveOne(rel: string): string {
    return resolve(this.root, rel)
  }

  /**
   * The declared path one observed absolute path stands for: its path relative to
   * whichever tree of the project holds it, so a write under `YX_Docs` is recorded
   * under the same name the stage model declared it by.
   */
  private relativize(abs: string): string {
    for (const base of this.treeBases()) {
      const prefix = base.replace(/[\\/]+$/, '')
      if (abs === prefix || abs.startsWith(prefix + sep) || abs.startsWith(`${prefix}/`)) {
        return this.normalize(abs.slice(prefix.length).replace(/^[\\/]+/, ''))
      }
    }
    return this.normalize(abs)
  }

  private normalize(rel: string): string {
    return rel.replace(/\\/g, '/')
  }
}

/**
 * The process services one agent's work must be read through.
 *
 * Every plugin that acts on a call — a gate, a freeze check, the step driver —
 * has an agent in hand and must read the same project that agent works in, or
 * the process it enforces is the deployment's rather than the operator's. An
 * agent whose Session's project declares no process, and a caller driving a hook
 * with no agent at all, both fall back to the deployment's own services, which is
 * what a single-project deployment has always run against.
 * @param ctx - the plugin's context.
 * @param workingDirectory - the directory the calling Session works in, or `undefined` without one.
 * @returns the services reading that agent's project.
 */
export async function agentProject(
  ctx: Context,
  workingDirectory: string | undefined,
): Promise<YxspecProjectServices> {
  const projects = ctx.get('yxspecProjects')
  // A deployment that mounts the ledger class without the resolver still runs: it has exactly
  // one project, which is the one the deployment named.
  if (projects === undefined) return deploymentProject(ctx)
  if (workingDirectory === undefined) return projects.deployment()
  return await projects.forDirectory(workingDirectory) ?? projects.deployment()
}

/**
 * The deployment's own process services, read through `ctx.get` so an absent seam is
 * reported at the call that needs it rather than holding the plugin pending.
 * @param ctx - the plugin's context.
 * @returns the deployment's process services.
 * @throws when the domain service or its ledger is not mounted.
 */
function deploymentProject(ctx: Context): YxspecProjectServices {
  const domain = ctx.get('yxspec')
  const artifacts = ctx.get('yxspecArtifacts')
  if (domain === undefined || artifacts === undefined) {
    throw new Error('the yxspec domain service and its ledger are not mounted')
  }
  return { root: domain.root, domain, artifacts }
}

/**
 * Whether a directory is a project root or lies below it.
 * @param root - the registered project root.
 * @param directory - the directory to place.
 * @returns whether the directory belongs to that root's tree.
 */
function contains(root: string, directory: string): boolean {
  return directory === root || directory.startsWith(root + sep)
}

/** The process services of one project, and the tree they read. */
export interface YxspecProjectServices {
  /** The absolute root every declared path of this project is relative to. */
  readonly root: string
  /** The domain service reading this project's model. */
  readonly domain: YxspecService
  /** The ledger answering what this project has produced. */
  readonly artifacts: YxspecArtifactLedger
}

/**
 * Which project a Session works in, and the services that read it.
 *
 * A deployment mounts one domain service and one ledger, at the root its own
 * configuration names — but a deployment serves many projects, and every plugin
 * that reads the process has an agent in hand (a tool call, a gate, a step). So
 * the resolution the wizard, the tool guards, and the Remote owner already share
 * is here as a service: from the Session's working directory to the project that
 * declares it, to the tree that project keeps its process in (§PROJECT_TREE_ROOTS),
 * to a pair of services mounted on that tree.
 *
 * The pair is built on first use and kept for the life of this service, so two
 * calls about one project share one ledger rather than re-reading the model each
 * time. A Session whose project declares no process resolves to nothing, and a
 * caller with no session at all — a deployment-wide read — gets the deployment's
 * own pair, which is what a single-project deployment has always used.
 */
export class YxspecProjects extends Service {
  static inject = ['yxspec', 'yxspecArtifacts']

  private readonly projects = new Map<string, YxspecProjectServices>()

  /**
   * @param ctx - the owning context.
   */
  constructor(ctx: Context) {
    super(ctx, 'yxspecProjects')
  }

  /**
   * The services reading one declared project.
   * @param workspaceId - the declared project's id.
   * @returns its process services.
   * @throws when no declared project carries that id.
   */
  async forWorkspace(workspaceId: string): Promise<YxspecProjectServices> {
    const workspace = this.ctx.get('workspaceRegistry')?.list().find(candidate => candidate.id === workspaceId)
    const root = workspace?.roots[0]
    if (root === undefined) throw new Error(`no declared project '${workspaceId}'`)
    return await this.mount(resolveProjectTree(root) ?? root)
  }

  /**
   * The services of one project tree, by the tree's own path.
   *
   * A caller that already holds a tree — an input document's instance, declared beside the
   * project it belongs to — reads it directly rather than being resolved through a registered
   * root first: the tree is the fact, and a registration is a convenience for finding it.
   * @param tree - absolute path of the tree carrying the project's declaration.
   * @returns that tree's process services.
   */
  async forTree(tree: string): Promise<YxspecProjectServices> {
    return await this.mount(resolve(tree))
  }

  /**
   * The services reading the project one working directory belongs to.
   * @param workingDirectory - the directory the caller is working in.
   * @returns its process services, or `undefined` when its project declares none.
   */
  async forDirectory(workingDirectory: string): Promise<YxspecProjectServices | undefined> {
    // Read through `ctx.get`: a deployment that declares no projects has one root, its own, and
    // the caller falls back to it rather than losing the read.
    const registry = this.ctx.get('workspaceRegistry')
    const directory = resolve(workingDirectory)
    // A Session may work below its project's root, so a root that contains the directory
    // answers as well as the root itself.
    const root = (registry?.list() ?? [])
      .flatMap(candidate => candidate.roots)
      .find(candidate => contains(resolve(candidate), directory))
    const tree = root === undefined ? undefined : resolveProjectTree(root)
    return tree === undefined ? undefined : await this.mount(tree)
  }

  /**
   * The services the deployment itself mounted, at the root its configuration named.
   * @returns the deployment's process services.
   */
  deployment(): YxspecProjectServices {
    return deploymentProject(this.ctx)
  }

  /**
   * The services of one tree, mounted on first use.
   * @param tree - the absolute tree the project keeps its process in.
   * @returns that tree's process services.
   */
  private async mount(tree: string): Promise<YxspecProjectServices> {
    const mounted = this.ctx.get('yxspec')
    if (mounted !== undefined && resolve(mounted.root) === resolve(tree)) return this.deployment()
    const cached = this.projects.get(tree)
    if (cached !== undefined) return cached
    // Both services under their own isolated scope: the names stay unambiguous, and each pair
    // reads one project rather than the deployment's root. The stage model travels with the
    // deployment — it is the process this deployment enforces, and a project configured for a
    // custom model must keep it — while everything the project declares for itself (identity,
    // mode, adoptions) is read from the tree resolved above.
    const stages = mounted?.stages() ?? []
    const scoped = this.ctx.isolate('yxspec').isolate('yxspecArtifacts')
    // The deployment's domain storage travels into the project's scope: recording an input or an
    // adoption is the project's own act, and a scope that could not see the facility would leave
    // every project unable to record anything while the deployment root still could.
    const storage = this.ctx.get('storageDomain')
    if (storage !== undefined && scoped.get('storageDomain') === undefined) {
      scoped.provide('storageDomain', storage)
    }
    await scoped.plugin(YxspecService, stages.length > 0
      ? { workspaceRoot: tree, stages: [...stages] }
      : { workspaceRoot: tree })
    await scoped.plugin(YxspecArtifactLedger, { emitIntervalMs: 0 })
    const domain = scoped.get('yxspec')
    const artifacts = scoped.get('yxspecArtifacts')
    /* v8 ignore next 3 -- the two plugins mounted just above provide both names. */
    if (domain === undefined || artifacts === undefined) {
      throw new Error(`the yxspec services did not register for ${tree}`)
    }
    const services: YxspecProjectServices = { root: tree, domain, artifacts }
    this.projects.set(tree, services)
    return services
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    yxspecArtifacts: YxspecArtifactLedger
    yxspecProjects: YxspecProjects
  }

  interface Events {
    /**
     * An artifact write was observed in the workspace. Emitted only when
     * `emitIntervalMs` is positive; the ledger answers queries regardless.
     * @param write - the observed write.
     * @mode emit
     */
    'yxspec/artifact-write'(write: ArtifactWrite): void
  }
}

/**
 * Register the artifact ledger.
 * @param ctx - the registrant context.
 * @param config - deployment configuration.
 */
export function apply(ctx: Context, config: Config = {}): void {
  ctx.plugin(YxspecArtifactLedger, config)
  ctx.plugin(YxspecProjects)
}
