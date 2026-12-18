/**
 * The architecture gate. A project's architecture standard says which layers exist and that
 * a dependency runs downward only; the prose that states it leaves the direction to an
 * agent's own discipline, and a dependency that points upward is exactly what a reviewer
 * finds after the code is written. Here the rule becomes host-level interception: every
 * model tool call passes through this plugin's `tools/pre-execute` hook, a write that would
 * make a lower layer depend on a higher one is denied, and the operator can allow that one
 * dependency through `ctx.approval`.
 *
 * Two things decide the rule, and both are stated as a standard rather than as a machine's
 * configuration, because layer names, their order, and their directories differ per project
 * and must hold for every checkout of one:
 *
 * - A **profile** declares the workspace-relative markers that identify the project it governs
 *   and the layers inside it. A layer carries a name, a rank, and the workspace-relative
 *   directories it owns. A smaller rank is an upper layer, and a dependency onto a smaller
 *   rank is a reverse dependency. The profiles this package ships are the standards distilled
 *   from the codebases they were read out of, and a deployment of another architecture declares
 *   its own in place of them.
 * - A written file's **layer** is the deepest declared directory that holds it, and the
 *   references it writes are read per file kind: a Gradle build script names projects by
 *   path (`project(":A:B")`, `projects.a.b`), and a C or C++ source names headers by
 *   `#include`. A file of any other kind has no dependency this gate can read.
 *
 * A reference is resolved against the layers *above* the written file's own layer, and only
 * those, because only they can make the edge a reverse one. A Gradle reference resolves by
 * its leading path segments, which names the directory it belongs to without touching the
 * disk. A header resolves by its file name over the upper layers' own directories, so an
 * include of a header only the uppermost layer holds is refused before the code that needs
 * it lands.
 * @module @deepseek-ai/dsh-yxspec-arch-gate
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { PreToolDecision } from '@deepseek-ai/dsh-tools'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import type { Dirent } from 'node:fs'
import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { dirname, extname, join, resolve, sep } from 'node:path'
// Type-only: pulls the `ctx.workingDirectory` service merge.
import type {} from '@deepseek-ai/dsh-working-directory'
import { DEFAULT_WRITE_TOOLS, TEXT_KEYS, writeTargets, writtenValues } from '@deepseek-ai/dsh-yxspec/write-args'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import { architectureSkillProvider } from './architecture.ts'
import { ARCH_STANDARDS } from './standards.ts'

/**
 * One layer of a project's architecture.
 *
 * `rank` orders the layers: a smaller rank is an upper layer, so a project's entry point and
 * its business modules carry the smallest rank and the libraries they build on carry larger
 * ones. `paths` are workspace-relative directories under the profile root, in POSIX form, and
 * a file belongs to the deepest one that holds it.
 */
export interface ArchLayer {
  /** The layer's name, as the project's own standard gives it. */
  readonly name: string
  /** The layer's position, where a smaller rank is an upper layer. */
  readonly rank: number
  /** Workspace-relative directories the layer owns. */
  readonly paths: string[]
  /**
   * The layers allowed to depend on this one, when the standard is narrower than the
   * direction. A layer the list leaves out may not reach this one however the ranks fall,
   * which is how a standard states an exclusive reference — an SDK directory only its
   * adaptation layer may include. Absent, every layer the direction allows may depend on it.
   */
  readonly onlyFrom?: string[] | undefined
  /**
   * The tier this layer's directories are held at, when the standard freezes anything.
   *
   * `closed` is a tier the project replaces as a whole rather than edits; `review` is one
   * whose changes go through the project's own review. Either way a direct write stops on the
   * operator, who is the only party that can say the change is the project's own process. A
   * layer the field leaves out is ordinary development territory.
   */
  readonly freeze?: 'closed' | 'review' | undefined
}

/**
 * The markers that identify the project one standard governs.
 *
 * Detection is by the tree, not by a path on a machine: a directory holding every marker is
 * that project, wherever the checkout sits, so one standard holds for a working copy, a
 * second machine's clone, and the copy a platform tree vendors. Nothing here is absolute, and
 * nothing has to exist anywhere else.
 */
export interface ArchDetect {
  /** Workspace-relative paths a project root must hold to be governed by this standard. */
  readonly markers: string[]
}

/**
 * One architecture standard, and the project it governs.
 *
 * A standard is the project's own: two projects carry different layer names, different
 * orders, and different directories, and each states its own. The shipped standards were
 * distilled from the codebases they govern and checked against their trees.
 */
export interface ArchProfile {
  /** Stable id, named in a denial so the operator knows which standard decided. */
  readonly id: string
  /** How the project this standard governs is recognized in the tree. */
  readonly detect: ArchDetect
  /** The layers. No order is required of them: {@link ArchLayer.rank} carries the order. */
  readonly layers: ArchLayer[]
}

/** Plugin configuration. */
export interface Config {
  /**
   * Tools whose calls may write files, and therefore may write a dependency. Defaults to the
   * write/edit family; a deployment with a custom writer adds its name.
   */
  writeTools?: string[]
  /**
   * The architecture standards in force. Defaults to the standards this package ships; a
   * deployment of another architecture declares its own, replacing them.
   */
  profiles?: ArchProfile[]
  /**
   * The most directory entries one layer walk may visit while resolving a header.
   *
   * A walk that cannot finish inside this budget reports the dependency as unresolved rather
   * than as absent, and an unresolved dependency is denied like a reverse one, because a
   * header the walk never reached is not proof that the edge is legal.
   */
  indexEntryBudget?: number
  /**
   * Whether to register the architecture skill an Agent reads, which carries what each
   * standard's project documents say about modules, capability channels, and where new work
   * lands.
   *
   * Named for the Agent's skill rather than for the project's, because the two are different
   * things that share the word: a skill here is an instruction set a model loads into its
   * context, while a project's own skill mechanism is application code the standard merely
   * describes. Off by default: registering a bundled skill adds its name to every Session's
   * catalog, which is context a deployment should choose to spend rather than inherit, so a
   * deployment whose projects want the guidance in context turns this on.
   */
  agentSkill?: boolean
}

/** Source file extensions whose written text this gate reads `#include` from. */
const SOURCE_EXTENSIONS = new Set(['c', 'cc', 'cpp', 'cxx', 'h', 'hh', 'hpp', 'hxx', 'inl'])

/** A Gradle project reference as a string path, e.g. `project(":A:B")`. */
const GRADLE_PROJECT_PATH = /\bproject\([ \t]*['"](:[^'"]*)['"][ \t]*\)/g

/** A Gradle project reference as a type-safe accessor, e.g. `projects.a.b`. */
const GRADLE_PROJECT_ACCESSOR = /\bprojects((?:[.][A-Za-z0-9_]+)+)/g

/** A preprocessor include directive, written on a line of its own. */
const INCLUDE_DIRECTIVE = /^[ \t]*#[ \t]*include[ \t]*[<"]([^">]+)[">]/gm

/** The most directory entries one layer walk may visit, absent a deployment's own budget. */
const DEFAULT_INDEX_ENTRY_BUDGET = 20_000

/** Schemastery configuration for the architecture gate. */
export const Config: z<Config> = z.object({
  // Schemastery resolves a bare `z.array(z.string())` to `[]`, which is truthy, so a read-site
  // `?? DEFAULT_WRITE_TOOLS` fallback would never run and the gate would silently stop
  // checking writes. Defaulting in the schema keeps the resolved config inspectable.
  writeTools: z.array(z.string()).default([...DEFAULT_WRITE_TOOLS]),
  profiles: z.array(z.object({
    id: z.string(),
    detect: z.object({ markers: z.array(z.string()) }),
    layers: z.array(z.object({
      name: z.string(),
      rank: z.natural(),
      paths: z.array(z.string()),
      // Both restrictions are absent by default, and schemastery materializes a bare array as
      // `[]` — which for `onlyFrom` would read as "no layer may depend on this one". The
      // absent form is therefore spelled out rather than left to the array's own default.
      onlyFrom: z.union([z.array(z.string()), z.const(undefined)]),
      freeze: z.union(['closed', 'review', z.const(undefined)]),
    })),
  })).default([...ARCH_STANDARDS]),
  indexEntryBudget: z.natural().default(DEFAULT_INDEX_ENTRY_BUDGET),
  agentSkill: z.boolean().default(false),
})

export const name = 'yxspec-arch-gate'
export const inject = ['tools', 'workingDirectory']

/** A dependency a written build script names by project path. */
interface ProjectReference {
  /** The reference as written, for the denial text. */
  readonly token: string
  /** Workspace-relative path segments the reference names. */
  readonly segments: readonly string[]
}

/** A dependency a written source file names by header. */
interface IncludeReference {
  /** The reference as written, for the denial text. */
  readonly token: string
  /** The header's file name, which is what an include directive carries. */
  readonly name: string
}

/** One edge that runs against the standard, whatever rule it breaks. */
interface EdgeFinding {
  /** Which rule the edge broke. */
  readonly kind: 'reverse' | 'exclusive' | 'unresolved'
  /** The standard that decided. */
  readonly profile: ArchProfile
  /** Workspace-relative path the call is about to write. */
  readonly target: string
  /** The layer the written file belongs to. */
  readonly layer: ArchLayer
  /** The layer the dependency reaches. */
  readonly dependency: ArchLayer
  /** The reference as written. */
  readonly token: string
  /** Where the dependency was found: a header's directory, or the walked trees. */
  readonly evidence: string
}

/**
 * A write that lands in a tier the project holds frozen.
 *
 * This one is about where the write lands rather than what it depends on, so it stands without
 * a reference: a `closed` tier is replaced as a whole rather than edited, and a `review` tier's
 * changes go through the project's own review rather than through the agent that is editing.
 */
interface TierFinding {
  /** Which tier holds the written layer. */
  readonly kind: 'tier'
  /** The standard that decided. */
  readonly profile: ArchProfile
  /** Workspace-relative path the call is about to write. */
  readonly target: string
  /** The layer the written file belongs to, whose tier stops it. */
  readonly layer: ArchLayer
  /** The tier that holds it. */
  readonly tier: 'closed' | 'review'
}

/** One reason a write ran against the standard. */
type Finding = EdgeFinding | TierFinding

/** One write the gate judges: where it lands, which layer owns it, and what it writes. */
interface LayerWrite {
  /** Workspace-relative path the call is about to write. */
  readonly target: string
  /** The profile whose root contains the target. */
  readonly profile: ArchProfile
  /** Absolute directory the profile governs, and the base of the target's relative path. */
  readonly root: string
  /** The layer the written file belongs to. */
  readonly layer: ArchLayer
}

/**
 * Split a workspace-relative path into POSIX segments, dropping empty ones.
 * @param path - a workspace-relative path, in either separator style.
 * @returns the path's segments.
 */
function segmentsOf(path: string): readonly string[] {
  return path.replace(/\\/g, '/').split('/').filter(segment => segment !== '')
}

/**
 * Whether one declared directory holds another path.
 *
 * The comparison is segment-aligned, so `YX_SDKX` is not read as living inside `YX_SDK`.
 * @param directory - the declared directory, in POSIX form.
 * @param path - the path to test, in POSIX form.
 * @returns whether the directory holds the path, or is the path itself.
 */
function contains(directory: string, path: string): boolean {
  if (directory === '') return true
  return path === directory || path.startsWith(`${directory}/`)
}

/**
 * Normalize one path segment so two naming styles name the same directory.
 *
 * Gradle spells a project path the way its own accessors do — `yxsdk`, `yxCoreSDK` — while
 * the directory on disk is `YX_SDK`, `YX_Core_SDK`. Dropping separators and folding case is
 * what makes those the same segment.
 * @param segment - one path segment.
 * @returns the comparison form.
 */
function foldSegment(segment: string): string {
  return segment.replace(/_/g, '').toLowerCase()
}

/**
 * The layer one written file belongs to, being the deepest declared directory that holds it.
 * @param profile - the standard the file is judged against.
 * @param target - the workspace-relative path the call writes.
 * @returns the owning layer, or undefined when no declared directory holds the path.
 */
function layerOf(profile: ArchProfile, target: string): ArchLayer | undefined {
  const path = segmentsOf(target).join('/')
  let best: ArchLayer | undefined
  let bestLength = -1
  for (const layer of profile.layers) {
    for (const directory of layer.paths) {
      const declared = segmentsOf(directory).join('/')
      if (!contains(declared, path)) continue
      if (declared.length > bestLength) {
        best = layer
        bestLength = declared.length
      }
    }
  }
  return best
}

/**
 * The layer a project reference points at.
 *
 * The reference names a path, and a layer matches when its declared directories are its
 * leading segments; the longest such match wins, so a nested layer beats the layer that
 * holds it.
 * @param profile - the standard the reference is judged against.
 * @param segments - the path segments the reference names.
 * @returns the referenced layer, or undefined when no layer owns that path.
 */
function referencedLayer(profile: ArchProfile, segments: readonly string[]): ArchLayer | undefined {
  let best: ArchLayer | undefined
  let bestLength = -1
  for (const layer of profile.layers) {
    for (const directory of layer.paths) {
      const declared = segmentsOf(directory)
      if (declared.length === 0) continue
      if (declared.length > segments.length) continue
      const declaredFolded = declared.map(foldSegment).join('/')
      const referenceFolded = segments.slice(0, declared.length).map(foldSegment).join('/')
      if (declaredFolded !== referenceFolded) continue
      if (declared.length > bestLength) {
        best = layer
        bestLength = declared.length
      }
    }
  }
  return best
}

/**
 * The file kind whose references this gate reads, from the written file's own name.
 * @param target - the workspace-relative path the call writes.
 * @returns the kind, or undefined for a file no dependency is read from.
 */
function edgeKindOf(target: string): 'gradle' | 'include' | undefined {
  if (/\.gradle(\.kts)?$/.test(target)) return 'gradle'
  const extension = extname(target).slice(1).toLowerCase()
  return SOURCE_EXTENSIONS.has(extension) ? 'include' : undefined
}

/**
 * The capture one matched pattern was written to carry.
 * @param match - a match of a pattern whose first group is not optional.
 * @returns the first capture.
 */
function firstCapture(match: RegExpMatchArray): string {
  /* v8 ignore next -- each pattern that reaches here requires its first group, so the
   * index access is always populated; the fallback only satisfies the unchecked index. */
  return match[1] ?? ''
}

/**
 * The last segment of one reference, which for an include is the header's file name.
 * @param token - the reference as written.
 * @returns the last segment, or an empty string when the reference carries none.
 */
function lastSegment(token: string): string {
  const segments = token.split('/')
  /* v8 ignore next -- a captured directive always holds at least one character, so the
   * split always has an element; the fallback only satisfies the unchecked index. */
  return segments[segments.length - 1] ?? ''
}

/**
 * The project references one build script's text names.
 * @param text - the text the call writes.
 * @returns one entry per reference, with the segments its path is made of.
 */
function projectReferences(text: readonly string[]): readonly ProjectReference[] {
  const out: ProjectReference[] = []
  for (const chunk of text) {
    for (const match of chunk.matchAll(GRADLE_PROJECT_PATH)) {
      const token = firstCapture(match)
      out.push({ token, segments: token.split(':').filter(segment => segment !== '') })
    }
    for (const match of chunk.matchAll(GRADLE_PROJECT_ACCESSOR)) {
      const capture = firstCapture(match)
      out.push({
        token: `projects${capture}`,
        segments: capture.split('.').filter(segment => segment !== ''),
      })
    }
  }
  return out
}

/**
 * The header references one source file's text names.
 * @param text - the text the call writes.
 * @returns one entry per include directive.
 */
function includeReferences(text: readonly string[]): readonly IncludeReference[] {
  const out: IncludeReference[] = []
  for (const chunk of text) {
    for (const match of chunk.matchAll(INCLUDE_DIRECTIVE)) {
      const token = firstCapture(match)
      const name = lastSegment(token)
      // A directive whose path ends in a separator names no header, so there is nothing to
      // resolve it against.
      if (name === '') continue
      out.push({ token, name })
    }
  }
  return out
}

/**
 * One target as a path relative to the profile root that governs it.
 *
 * A target outside the root is not relative to it, and is not judged there: the reported
 * directory resolves an absolute target as readily as a relative one, and only a path the
 * root actually holds is reported.
 * @param directory - the directory the writing Session reports as its own.
 * @param root - the profile root being asked about.
 * @param target - the path the call writes, as written.
 * @returns the workspace-relative path, or undefined when the target lies outside the root.
 */
function relativize(directory: string, root: string, target: string): string | undefined {
  const absolute = resolve(directory, target)
  const base = resolve(root)
  if (absolute === base) return ''
  if (!absolute.startsWith(base + sep)) return undefined
  return absolute.slice(base.length + 1).replace(/\\/g, '/')
}

/**
 * One absolute path as a workspace-relative POSIX path.
 *
 * Every path this is called with was built from the root, so the prefix is always there to
 * drop; nothing here has to answer for a path outside it.
 * @param root - the absolute directory the profile governs.
 * @param absolute - the absolute path to report.
 * @returns the relative path.
 */
function relativeOf(root: string, absolute: string): string {
  return absolute.slice(resolve(root).length + 1).replace(/\\/g, '/')
}

/**
 * The header one set of layers holds under the name an include names, if any.
 *
 * The walk is breadth-first over each declared directory and stops at the first header it
 * finds, so an include of a header the uppermost layer owns is answered without reading the
 * rest of that layer. Reaching the budget reports the walk as unfinished rather than as an
 * absence, which is the answer that keeps a header out of reach from reading as a legal edge.
 * @param root - the absolute directory the profile governs.
 * @param looked - the layers to search, each carrying the rule that put it there.
 * @param header - the header's file name.
 * @param budget - the most directory entries the walk may visit.
 * @returns the layer holding the header with the rule it was looked up under, or `truncated`
 *   when the walk ran out of budget.
 */
async function headerOwner(
  root: string,
  looked: readonly Disqualified[],
  header: string,
  budget: number,
): Promise<{ readonly layer: Disqualified; readonly directory: string; readonly truncated: boolean } | undefined> {
  let visited = 0
  for (const layer of looked) {
    for (const declared of layer.layer.paths) {
      const queue: string[] = [resolve(root, declared)]
      // The queue grows as the walk descends, and an array iterator visits what is appended
      // to it, so one pass reaches the whole tree under the declared directory.
      for (const current of queue) {
        let entries: readonly Dirent[]
        try {
          entries = await readdir(current, { withFileTypes: true })
        } catch {
          // A declared directory that is not on disk holds no header, which is an answer
          // this walk can give rather than a failure it has to report.
          continue
        }
        visited += entries.length
        if (visited > budget) return { layer, directory: declared, truncated: true }
        for (const entry of entries) {
          if (entry.isDirectory()) {
            queue.push(join(current, entry.name))
            continue
          }
          if (entry.name === header) {
            return { layer, directory: relativeOf(root, join(current, entry.name)), truncated: false }
          }
        }
      }
    }
  }
  return undefined
}

/**
 * Whether one layer ranks above another, which is what makes a dependency onto it a
 * violation.
 * @param written - the layer the written file belongs to.
 * @param dependency - the layer the dependency points at.
 * @returns whether the dependency runs upward.
 */
function runsUpward(written: ArchLayer, dependency: ArchLayer): boolean {
  return dependency.rank < written.rank
}

/**
 * Whether one layer's standard lets another layer depend on it.
 *
 * A layer that declares `onlyFrom` states its own callers, which is how a standard expresses a
 * reference the direction would otherwise allow — an SDK directory only its adaptation layer
 * may include. Everything the list leaves out is refused, so a layer added later is refused
 * until the standard says otherwise. A layer always reaches itself: the standards that state
 * these lists state in the same breath that modules of one layer may call each other, so a
 * file including its own layer's header is never an exclusive reference.
 * @param dependency - the layer a dependency reaches.
 * @param written - the layer the written file belongs to.
 * @returns whether the edge is a reference the standard allows.
 */
function reachable(dependency: ArchLayer, written: ArchLayer): boolean {
  if (dependency.name === written.name) return true
  return dependency.onlyFrom === undefined || dependency.onlyFrom.includes(written.name)
}

/**
 * Which rule one resolved dependency breaks, if any.
 * @param written - the layer the written file belongs to.
 * @param dependency - the layer the dependency reaches.
 * @returns the rule the edge breaks, or undefined when the standard allows it.
 */
function edgeRule(written: ArchLayer, dependency: ArchLayer): EdgeFinding['kind'] | undefined {
  if (runsUpward(written, dependency)) return 'reverse'
  return reachable(dependency, written) ? undefined : 'exclusive'
}

/** One layer the standard disqualifies, and the rule that disqualifies it. */
interface Disqualified {
  /** The layer a reference must not reach. */
  readonly layer: ArchLayer
  /** The rule that refuses it. */
  readonly rule: 'reverse' | 'exclusive'
}

/**
 * The layers a reference from one written file must not reach, each with its reason.
 *
 * A layer is here because it ranks above the written file — the reverse rule — or because it
 * states its own callers and this file's layer is not among them, which reaches downward as
 * readily as up. Everything else the standard allows, and is never resolved against: a write
 * into the uppermost layer of a standard that names no callers costs nothing at all.
 * @param write - the write and its layer.
 * @returns the layers the walk must search, in the standard's order.
 */
function disqualifiedLayers(write: LayerWrite): readonly Disqualified[] {
  const out: Disqualified[] = []
  for (const layer of write.profile.layers) {
    if (runsUpward(write.layer, layer)) out.push({ layer, rule: 'reverse' })
    else if (!reachable(layer, write.layer)) out.push({ layer, rule: 'exclusive' })
  }
  return out
}

/**
 * Every dependency one write call would run against the standard.
 *
 * The layers resolved against are the ones ranked above the written file's own — the only ones
 * that can make the edge a reverse one — together with the layers that state their own callers,
 * because that rule reaches downward as readily as up. A dependency the standard allows is not
 * read at all, so a write into the uppermost layer still costs no filesystem work.
 * @param write - the write, its layer, and the text it carries.
 * @param text - the new text the call writes.
 * @param budget - the most directory entries one layer walk may visit.
 * @returns the findings, in the order the references were read.
 */
async function edgeFindings(
  write: LayerWrite,
  text: readonly string[],
  budget: number,
): Promise<readonly EdgeFinding[]> {
  const kind = edgeKindOf(write.target)
  if (kind === undefined) return []
  const looked = disqualifiedLayers(write)
  if (looked.length === 0) return []
  const out: EdgeFinding[] = []
  if (kind === 'gradle') {
    for (const reference of projectReferences(text)) {
      const dependency = referencedLayer(write.profile, reference.segments)
      if (dependency === undefined) continue
      const rule = edgeRule(write.layer, dependency)
      if (rule === undefined) continue
      out.push({
        kind: rule,
        profile: write.profile,
        target: write.target,
        layer: write.layer,
        dependency,
        token: reference.token,
        evidence: reference.segments.join('/'),
      })
    }
    return out
  }
  for (const reference of includeReferences(text)) {
    const owner = await headerOwner(write.root, looked, reference.name, budget)
    if (owner === undefined) continue
    // The walk searched only the layers the standard disqualifies, so a header it found is a
    // finding already: the rule came with the layer rather than having to be decided again.
    out.push({
      kind: owner.truncated ? 'unresolved' : owner.layer.rule,
      profile: write.profile,
      target: write.target,
      layer: write.layer,
      dependency: owner.layer.layer,
      token: reference.token,
      evidence: owner.truncated ? `${owner.layer.layer.name} 层的目录在预算内未走完` : owner.directory,
    })
  }
  return out
}

/**
 * Which writes land in a tier the standard holds frozen.
 *
 * A tier stops a write where it lands, whatever the write would depend on, so this is asked of
 * every write rather than of the references one carries.
 * @param write - the write and its layer.
 * @returns one finding per write whose layer carries a tier.
 */
function tierFindings(write: LayerWrite): readonly TierFinding[] {
  const tier = write.layer.freeze
  if (tier === undefined) return []
  return [{ kind: 'tier', profile: write.profile, target: write.target, layer: write.layer, tier }]
}

/**
 * The reason a call whose writes ran against the standard is denied.
 *
 * It names each finding — for an edge, the written file, its layer, the layer it reaches, and
 * the reference itself; for a tier, the file and the tier that holds it — because a denial that
 * reports only a rule leaves the agent guessing which of several writes to change. An
 * unresolved dependency is reported apart from a proven one, so the operator reads it as a
 * check that could not finish rather than as a rule the agent broke.
 * @param findings - the reasons the call ran against the standard.
 * @returns the model-facing denial.
 */
function archDenial(findings: readonly Finding[]): string {
  const rule = '依赖只能向下（rank 越大越靠下，上层不得被下层依赖），且只允许规范写明的调用方引用下层。'
  const lines = findings.map((finding) => {
    if (finding.kind === 'tier') {
      const hold = finding.tier === 'closed'
        ? `层 ${finding.layer.name} 是整体替换的冻结层，不做局部改动`
        : `层 ${finding.layer.name} 是受控冻结层，改动须评审与登记`
      return `${finding.target}（${hold}）`
    }
    const edge = `${finding.target}（层 ${finding.layer.name}#${finding.layer.rank}）`
      + ` → ${finding.dependency.name}#${finding.dependency.rank} 层的 ${finding.token}`
      + `（${finding.evidence}）`
    switch (finding.kind) {
      case 'reverse':
        return edge
      case 'exclusive':
        return `${edge}；该层只允许 ${accepted(finding.dependency).join('、')} 引用`
      case 'unresolved':
        return `${edge}；该依赖未能判定，按不通过处理`
      /* v8 ignore next -- Exhaustive closed finding union. */
      default:
        return assertNever(finding)
    }
  })
  const ids = [...new Set(findings.map(finding => finding.profile.id))].join(', ')
  return `gate: 架构分层拦截（${ids}）：${rule} ${lines.join('；')}。`
    + '请按规范改归属或依赖；确需保留时请让操作者就这几条放行。'
}

/**
 * The callers one layer accepts, as its standard states them.
 * @param dependency - the layer an exclusive finding reaches.
 * @returns the layer names the standard lists.
 */
function accepted(dependency: ArchLayer): readonly string[] {
  /* v8 ignore next -- an exclusive finding is raised only for a layer that declares its callers. */
  return dependency.onlyFrom ?? []
}

/**
 * The key one finding's grant is held under.
 *
 * An edge is granted per reference, because the operator read that reference; a tier stop is
 * granted per written file, because the tier is the file's own and one change of it is one
 * decision.
 * @param finding - the finding to key.
 * @returns the grant key.
 */
function grantKey(finding: Finding): string {
  return finding.kind === 'tier' ? `${finding.target}|${finding.tier}` : `${finding.target}|${finding.token}`
}

/**
 * Whether the operator has already allowed everything this call would do.
 * @param held - the findings the agent has been granted, if any.
 * @param findings - the reasons the call would run against the standard.
 * @returns whether every one of them was granted.
 */
function grantedAll(held: ReadonlySet<string> | undefined, findings: readonly Finding[]): boolean {
  if (held === undefined) return false
  return findings.every(finding => held.has(grantKey(finding)))
}

/**
 * The standard governing one directory, and the project root it was recognized at.
 *
 * The walk starts at the Session's own directory and moves upward, because a Session may
 * work in a subdirectory of its project rather than at its root. The first ancestor holding
 * a profile's markers is that project, and the first profile declared wins when two match
 * the same tree.
 * @param profiles - the standards in force.
 * @param directory - the directory the writing Session reports.
 * @returns the governing standard and the root it was recognized at, or undefined.
 */
function locate(profiles: readonly ArchProfile[], directory: string): { readonly profile: ArchProfile; readonly root: string } | undefined {
  let current = resolve(directory)
  while (true) {
    const profile = profiles.find(candidate => candidate.detect.markers.every(marker => existsSync(resolve(current, marker))))
    if (profile !== undefined) return { profile, root: current }
    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

/**
 * Register the architecture hook.
 * @param ctx - the registrant context carrying tools and the working directory.
 * @param config - deployment configuration.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const writeTools = config.writeTools ?? DEFAULT_WRITE_TOOLS
  const profiles = config.profiles ?? ARCH_STANDARDS
  const budget = config.indexEntryBudget ?? DEFAULT_INDEX_ENTRY_BUDGET
  if (config.agentSkill === true) {
    // Read through `ctx.get`: a deployment that composes no skill service keeps the gate, and
    // one that asked for the guidance without one is told at load rather than left without it.
    const skills = ctx.get('skills')
    if (skills === undefined) {
      throw new Error('架构门控的 Config.agentSkill 已开启，但本部署没有可用的 skills 服务：无法注册架构规范 skill。')
    }
    skills.registerProvider(() => architectureSkillProvider())
  }
  /** The edges the operator has allowed, per agent. */
  const granted = new WeakMap<Agent, Set<string>>()

  ctx.on('tools/pre-execute', async (exec, next): Promise<PreToolDecision> => {
    const agent = exec.agent
    // A call with no agent reports no working directory, so there is no project to recognize.
    // It is left alone rather than guessed at.
    if (agent === undefined || profiles.length === 0) return next()
    // The recorded directory, or the deployment's default when the Session recorded none:
    // the read never misses, so there is no absent case to answer for.
    const directory = ctx.workingDirectory.get(agent.session)
    const found = locate(profiles, directory)
    // A tree holding no standard's markers is governed by none of them: this gate answers for
    // the projects its standards name, and says nothing about any other tree.
    if (found === undefined) return next()

    const writes: LayerWrite[] = []
    for (const target of writeTargets(exec.name, exec.arguments, writeTools)) {
      const relative = relativize(directory, found.root, target)
      if (relative === undefined || relative === '') continue
      const layer = layerOf(found.profile, relative)
      if (layer === undefined) continue
      writes.push({ target: relative, profile: found.profile, root: found.root, layer })
    }
    if (writes.length === 0) return next()

    // A tier stops a write where it lands, so it is asked of every write; the references one
    // carries are asked of the layers the standard left open.
    const findings: Finding[] = []
    for (const write of writes) findings.push(...tierFindings(write))
    const text = writtenValues(exec.arguments, TEXT_KEYS)
    for (const write of writes) findings.push(...await edgeFindings(write, text, budget))
    if (findings.length === 0) return next()
    if (grantedAll(granted.get(agent), findings)) return next()

    // Read through `ctx.get`: a deployment that composes no approval service keeps the
    // posture that a write against the standard is denied, rather than the whole gate failing
    // to mount; and a deployment where nobody answers denies it too, because an unattended
    // flow must not sign off its own architecture.
    const approval = ctx.get('approval')
    if (approval === undefined) {
      return {
        kind: 'deny',
        reason: `架构规范要求人工确认，但本部署没有可用的授权通道：${archDenial(findings)}`,
      }
    }
    const outcome: ApprovalOutcome = await approval.request({
      agent,
      toolName: exec.name,
      callId: exec.callId,
      reason: archDenial(findings),
      displayReason: {
        en: `A write would run against the architecture standard in ${findings.length} `
          + `place${findings.length === 1 ? '' : 's'}. Let it through?`,
        zh: `本次写入有 ${findings.length} 处与架构规范冲突。是否放行？`,
      },
      signal: exec.signal,
    })
    if (outcome !== 'allowed-once') {
      return {
        kind: 'deny',
        reason: `架构规范未获人工确认（${outcome}）：${archDenial(findings)}`,
      }
    }
    const held = granted.get(agent) ?? new Set<string>()
    for (const finding of findings) held.add(grantKey(finding))
    granted.set(agent, held)
    return next()
  })
}
