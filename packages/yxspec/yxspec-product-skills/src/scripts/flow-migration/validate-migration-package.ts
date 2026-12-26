/**
 * Validate a migrated controller-skill package without third-party dependencies.
 * Checks observable package invariants; semantic equivalence remains a separate audit.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/flow-migration/validate-migration-package
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import type { SpawnSyncReturns } from 'node:child_process'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  errorMessage,
  getDefault,
  globPaths,
  isBelow,
  isDir,
  isFile,
  isRecord,
  pathsOverlap,
  pyBool,
  pyList,
  pyStr,
  pyTruthy,
  readText,
  splitLines,
  splitLinesKeepEnds,
  toPosix,
  toUnknownArray,
  walkFiles,
} from '../sys-arch/helpers.ts'
import type { JsonRecord } from '../sys-arch/helpers.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

const REQUIRED_CONTRACT_KEYS = [
  'schema', 'flow', 'roots', 'source', 'target', 'invocation', 'authority',
  'dispatch', 'phases', 'gates', 'artifacts', 'status',
] as const
const CONTRACT_SCHEMA = 'yxspec-flow-contract/v2'
const LEGACY_CONTRACT_SCHEMA = 'yxspec-flow-contract/v1'
const RESOURCE_MANIFEST_SCHEMA = 'flow-migration-resource-ownership/v2'
const ALLOWED_STATUSES = new Set(['pending', 'in_progress', 'complete', 'done', 'verified', 'blocked'])
const REQUIRED_PHASE_KEYS = [
  'id', 'name', 'workers', 'inputs', 'outputs', 'gates', 'user_decisions',
  'completion_criteria',
] as const
const REQUIRED_DISPATCH_FIELDS = [
  'worker_role', 'prompt_path', 'prompt_file', 'prompt_sha256',
  'workspace_root', 'script_dir', 'attempt', 'run_parameters',
  'output_contract', 'retry_fix_context', 'rules_inline',
] as const
const LEGACY_PROMPT_FIELD = 'prompt_text'
const SPAWN_FILE_FIELDS = new Set(['prompt_file', 'prompt_sha256'])
const REQUIRED_EXECUTION_CONTRACT_FIELDS = new Set(['source_path', 'sha256', 'text'])
const ALLOWED_SOURCE_FRONTMATTER_KEYS = new Set(['name', 'description', 'tools', 'model'])
const CONTROL_PLANE_KEYS = ['preflight', 'workflow_confirmation', 'running_session_decision'] as const
const APPROVED_CARRIER_ADAPTATIONS = new Set([
  'command-to-user-only-skill',
  'named-agent-to-generic-subagent',
  'remove-frontmatter-discovery',
  'remove-model-frontmatter',
  'remove-tools-frontmatter',
  'package-local-resources',
  'package-relative-resource-resolution',
  'workspace-binding',
  'inject-execution-contract',
  'neutralize-harness-primitives',
  'script-rendered-prompt-dispatch',
])
const APPROVED_CONTROL_PLANE_ADAPTATIONS = new Set([
  'add-preflight',
  'add-workflow-confirmation',
  'add-running-session-decision',
])
const RESOURCE_OWNERSHIPS = new Set(['flow-local', 'shared', 'reference-only-unwired'])
const RESOURCE_KINDS = new Set(['template', 'rule', 'sidecar', 'resolver', 'renderer', 'contract'])
const CONTROL_PLANE_ALIASES: Record<string, readonly string[]> = {
  preflight: ['preflight', 'capability_preflight', 'capability-preflight'],
  workflow_confirmation: [
    'workflow_confirmation', 'workflow-confirmation', 'confirm', 'confirmation',
  ],
  running_session_decision: [
    'running_session_decision', 'running-session-decision', 'resume', 'resume-decision',
  ],
}
const CONTROLLER_PATH_ASSIGNMENT = new RegExp(
  '^\\s*(?:SKILL_DIR|FRAMEWORK_ROOT|PROMPT_DIR|FLOW_SCRIPT_DIR|'
  + 'PROJECT_ROOT|REPO_ROOT|SHARED_SCRIPT_ROOT|CONSTRAINTS|CONSTRAINTS_FILE|'
  + 'PACKAGE_ROOT|WORKSPACE_ROOT)\\s*=',
  'gim',
)
const FIXED_SKILL_PATH = /(?:^|['/\\\s])(?:yxspec['/\\])?(?:\.claude|\.agents)['/\\]skills['/\\][^/'\\\s]+/gi
const RUNTIME_AUDIT_TOKENS = [
  '.agents/migration-records', '.agents\\migration-records',
  'migration-records/', 'migration-records\\',
  'flow-contract.json', 'prompt-manifest.json', 'scripts-manifest.json',
  'component-map.md', 'static-validation.md', 'migration-ledger.md',
  'resources-manifest.json', 'manual_cleanup_candidates',
  'migration_record_root', 'migration_record_dir', 'record_root',
  '.agents/agents', '.agents\\agents', '.claude/agents', '.claude\\agents',
  '.claude/commands', '.claude\\commands',
  '.claude/scripts', '.claude\\scripts',
  '/yxspec:',
] as const
const CARRIER_SCRIPT_NAMES = new Set(['resolve_workspace.py', 'render_prompt.py'])
const PROMPT_SLASH_COMMAND_EXEMPT = '/yxspec:'
const SLASH_EXEMPT_TOKENS = new Set([
  '/yxspec:', '.claude/commands', '.claude\\commands',
  '.claude/skills', '.claude\\skills',
  '.claude/agents', '.claude\\agents',
])
const HEX_RUN_RE = /(?<![0-9a-fA-F])[0-9a-fA-F]{8,}(?![0-9a-fA-F])/g
const RUNTIME_MODEL_HINT_PATTERNS: Array<[string, RegExp]> = [
  ['named-model', /\b(?:sonnet|opus|haiku|claude-[a-z0-9_.-]+|gpt-[a-z0-9_.-]+|o[1-9](?:-[a-z0-9_.-]+)?)\b/i],
  ['host-model-field', /^\s*(?:model|thinking|reasoning_effort)\s*:/im],
  ['english-tier', /\b(?:low|medium|high|xhigh|max|ultra)\s+(?:reasoning|thinking|capability)\b/i],
  ['chinese-tier', /(?:建议)?(?:高|中|低)档(?:推理|模型|能力)|能力档位|推理档位/],
  ['other-named-model', /\b(?:gemini|llama|mistral|deepseek|qwen)(?:[-\s]+[a-z0-9.]+){0,3}\b/i],
]
const RUNTIME_TOOL_HINT_PATTERNS: Array<[string, RegExp]> = [
  ['host-tools-field', /^\s*(?:tools|allowed_tools|tool_allowlist|allowed_capabilities|capability_contract)\s*:/im],
  ['tool-restriction', /(?:tool(?:s)?\s+(?:allowlist|allow|restriction|permission)|(?:仅|只能|只允许|禁止).{0,12}(?:工具|tool)|\b(?:use|allow)\s+only\b.{0,40}\b(?:read|write|edit|bash|glob|grep|tool)s?\b)/i],
]
const REQUIRED_RUNTIME_EVIDENCE_FIELDS = new Set([
  'harness', 'entrypoint', 'timestamp', 'result', 'evidence_path',
  'source_revision', 'target_revision', 'fixture_sha256',
])

/** One validation check result. */
interface ValidationCheck {
  /** Check name. */
  name: string
  /** Whether the check passed. */
  passed: boolean
  /** Check detail text. */
  detail: string
}

/** Escape a literal for use inside a regular expression. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Resolve a path like Python `Path.resolve()` on existing or missing paths. */
function pyResolve(input: string): string {
  const absolute = resolve(input)
  let current = absolute
  const tail: string[] = []
  for (;;) {
    try {
      const real = realpathSync(current)
      return tail.length > 0 ? join(real, ...tail.reverse()) : real
    } catch (_error) {
      const parent = dirname(current)
      if (parent === current) return absolute
      tail.push(basename(current))
      current = parent
    }
  }
}

/** Resolve a path against a workspace directory. */
function resolveFromCwd(cwd: string, input: string): string {
  return pyResolve(isAbsolute(input) ? input : join(cwd, input))
}

/** Python `Path.is_absolute` semantics for the current platform. */
function pyIsAbsolute(value: string): boolean {
  if (process.platform === 'win32') {
    return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')
  }
  return value.startsWith('/')
}

/** Split a path into non-empty segments. */
function pathParts(path: string): string[] {
  return path.split(/[\\/]+/).filter(segment => segment.length > 0)
}

/** Relative path segments from root to path, or null when outside root. */
function relativeParts(path: string, root: string): string[] | null {
  if (!isBelow(path, root)) return null
  const rel = relative(root, path)
  return rel === '' ? [] : pathParts(rel)
}

/** Python `type(value).__name__`. */
function jsonTypeName(value: unknown): string {
  if (value === null || value === undefined) return 'NoneType'
  if (Array.isArray(value)) return 'list'
  if (typeof value === 'string') return 'str'
  if (typeof value === 'boolean') return 'bool'
  if (typeof value === 'number') return Number.isInteger(value) ? 'int' : 'float'
  if (isRecord(value)) return 'dict'
  return typeof value
}

/** Normalize CRLF and CR newlines to LF. */
function normalizeNewlines(text: string): string {
  return text.replaceAll('\r\n', '\n').replaceAll('\r', '\n')
}

/** Decode UTF-8 strictly, returning null on invalid sequences. */
function decodeUtf8Strict(data: Buffer): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data)
  } catch (_error) {
    // Invalid UTF-8 is reported as undecodable.
    return null
  }
}

/** SHA-256 hex digest of bytes. */
function sha256Buffer(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

/** Match raw bytes or LF/CRLF-normalized forms against an expected digest. */
function hashMatches(data: Buffer, expected: unknown): boolean {
  if (typeof expected !== 'string') return false
  if (sha256Buffer(data) === expected) return true
  const decoded = decodeUtf8Strict(data)
  if (decoded === null) return false
  const normalizedText = normalizeNewlines(decoded)
  const normalized = Buffer.from(normalizedText, 'utf8')
  if (sha256Buffer(normalized) === expected) return true
  return sha256Buffer(Buffer.from(normalizedText.replaceAll('\n', '\r\n'), 'utf8')) === expected
}

/** Extract the leading frontmatter block text without delimiters. */
function frontmatter(text: string): string | null {
  if (!text.startsWith('---')) return null
  const body = text.slice(3)
  const match = /\n---\s*(?:\n|$)/.exec(body)
  return match !== null ? body.slice(0, match.index) : null
}

/** Split frontmatter from the body, returning body and whether frontmatter was removed. */
function bodyAfterFrontmatter(text: string): { body: string; removed: boolean } {
  const normalized = normalizeNewlines(text)
  const lines = splitLinesKeepEnds(normalized)
  if (lines.length === 0 || (lines[0] ?? '').trim() !== '---') {
    return { body: normalized, removed: false }
  }
  for (let index = 1; index < lines.length; index += 1) {
    if ((lines[index] ?? '').trim() === '---') {
      let bodyLines = lines.slice(index + 1)
      if (bodyLines.length > 0 && (bodyLines[0] ?? '').trim() === '') bodyLines = bodyLines.slice(1)
      return { body: bodyLines.join(''), removed: true }
    }
  }
  return { body: normalized, removed: false }
}

/** Extract frontmatter keys from a document. */
function frontmatterKeys(text: string): Set<string> {
  const fm = frontmatter(normalizeNewlines(text))
  const keys = new Set<string>()
  if (fm === null) return keys
  for (const line of splitLines(fm)) {
    const match = /^([A-Za-z0-9_.-]+)\s*:/.exec(line)
    if (match !== null) keys.add(match[1] ?? '')
  }
  return keys
}

/** Check a YAML boolean frontmatter field. */
function hasYamlBool(fm: string, key: string, expected: string): boolean {
  return new RegExp(`^\\s*${escapeRegExp(key)}\\s*:\\s*${escapeRegExp(expected)}\\s*$`, 'm').test(fm)
}

/** Record one validation check. */
function check(checks: ValidationCheck[], name: string, passed: boolean, detail: string): void {
  checks.push({ name, passed, detail })
}

/** Run git synchronously with UTF-8 output, returning null on spawn failure. */
function runGit(args: readonly string[], cwd: string, timeoutMs?: number): { status: number | null; stdout: string } | null {
  const options: { cwd: string; encoding: 'utf8'; timeout?: number } = { cwd, encoding: 'utf8' }
  if (timeoutMs !== undefined) options.timeout = timeoutMs
  let result: SpawnSyncReturns<string>
  try {
    result = spawnSync('git', [...args], options)
  } catch (_error) {
    // A missing git executable or spawn failure makes the probe unavailable.
    return null
  }
  if (result.error !== undefined) return null
  return { status: result.status, stdout: result.stdout }
}

/** Read a deleted source file from a recorded git revision. */
function gitShow(path: string, repositoryRoot: string, revision: string): Buffer | null {
  if (typeof revision !== 'string' || revision.trim() === '') return null
  const bare = /[0-9a-f]{40}/.exec(revision)
  if (bare === null) return null
  const rel = relative(pyResolve(repositoryRoot), pyResolve(path))
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null
  let result: SpawnSyncReturns<Buffer>
  try {
    result = spawnSync('git', ['show', `${bare[0]}:${toPosix(rel)}`], {
      cwd: pyResolve(repositoryRoot),
    })
  } catch (_error) {
    // Missing git executable or spawn failure yields no revision bytes.
    return null
  }
  if (result.error !== undefined || result.status !== 0) return null
  return result.stdout
}

/** Read source bytes from the working tree, falling back to the recorded revision. */
function sourceBytes(path: string | null, repositoryRoot: string | null, revision: string | null): Buffer | null {
  if (path === null) return null
  if (isFile(path)) {
    try {
      return readFileSync(path)
    } catch (_error) {
      return null
    }
  }
  if (repositoryRoot === null) return null
  return gitShow(path, repositoryRoot, revision ?? '')
}

/** Resolve a declared contract path against the contract repository root. */
function resolveDeclaredPath(value: unknown, repositoryRoot: string | null): string | null {
  if (typeof value !== 'string' || value.length === 0) return null
  if (pyIsAbsolute(value)) return pyResolve(value)
  if (repositoryRoot === null) return null
  return pyResolve(join(repositoryRoot, value))
}

/** Resolve a delivery closure list into a unique path set. */
function resolveClosureValues(values: unknown, repositoryRoot: string): Set<string> | null {
  if (!Array.isArray(values) || values.length === 0) return null
  const resolved: string[] = []
  for (const value of values) {
    const path = resolveDeclaredPath(value, repositoryRoot)
    if (path === null) return null
    resolved.push(path)
  }
  if (resolved.length !== new Set(resolved).size) return null
  return new Set(resolved)
}

/** Extract the contract's declared repository root when absolute. */
function repositoryRoot(contract: JsonRecord | null): string | null {
  if (!isRecord(contract)) return null
  const roots = contract.roots
  if (!isRecord(roots)) return null
  const value = roots.repository
  if (typeof value !== 'string' || !pyIsAbsolute(value)) return null
  return pyResolve(value)
}

/** Compute the expected migration-record root for a skill directory. */
function expectedRecordRoot(contract: JsonRecord | null, skillDir: string): string | null {
  for (const start of [skillDir, dirname(skillDir)]) {
    if (!isDir(start)) continue
    const result = runGit(['rev-parse', '--show-toplevel'], start, 10000)
    if (result === null) continue
    if (result.status === 0) {
      const toplevel = result.stdout.trim()
      if (toplevel.length > 0) {
        return pyResolve(join(toplevel, '.agents', 'migration-records', basename(skillDir)))
      }
    }
  }
  const root = repositoryRoot(contract)
  if (root === null) return null
  return pyResolve(join(root, '.agents', 'migration-records', basename(skillDir)))
}

/** Locate the nearest ancestor containing package.json (the migration skill package analogue). */
function findPackageRoot(start: string): string {
  let current = start
  for (;;) {
    if (existsSync(join(current, 'package.json'))) return current
    const parent = dirname(current)
    if (parent === current) return start
    current = parent
  }
}

/** Validate the migrator package self-check (new architecture adaptation). */
function validateMigrationSkillPackage(checks: ValidationCheck[]): void {
  const moduleDir = dirname(fileURLToPath(import.meta.url))
  const packageRoot = findPackageRoot(moduleDir)
  const forbidden = ['docs/migrations/', 'docs\\migrations\\']
  const hits: string[] = []
  for (const path of walkFiles(packageRoot)) {
    if (pathParts(path).includes('__pycache__')) continue
    const suffix = extname(path).toLowerCase()
    if (!['.md', '.json', '.yaml', '.yml', '.py'].includes(suffix)) continue
    try {
      const text = readText(path).toLowerCase()
      for (const token of forbidden) {
        if (text.includes(token)) hits.push(`${relative(packageRoot, path)}:${token}`)
      }
    } catch (error) {
      hits.push(`${relative(packageRoot, path)}:unreadable:${errorMessage(error)}`)
    }
  }
  check(checks, 'package.no_external_migration_docs', hits.length === 0,
    `hits=${hits.slice(0, 20).join(',')}`)
}

/** Validate structured runtime evidence items. */
function runtimeEvidenceItemsOk(value: unknown): boolean {
  if (!pyTruthy(value) || !Array.isArray(value) || value.length === 0) return false
  return value.every((item) => {
    if (!isRecord(item)) return false
    for (const field of REQUIRED_RUNTIME_EVIDENCE_FIELDS) {
      if (!Object.hasOwn(item, field)) return false
    }
    for (const field of REQUIRED_RUNTIME_EVIDENCE_FIELDS) {
      const fieldValue = item[field]
      if (typeof fieldValue !== 'string' || fieldValue.trim() === '') return false
    }
    return item.result === 'passed'
      && typeof item.fixture_sha256 === 'string'
      && /^[0-9a-f]{64}$/.test(item.fixture_sha256)
  })
}

/** Whether a controller contains a structured legacy execution_contract block. */
function structuredExecutionContractBound(text: string): boolean {
  const block = /^[ \t]*execution_contract\s*:\s*\n((?:[ \t]+[^\n]*(?:\n|$)){1,20})/m.exec(text)
  if (block === null) return false
  const body = block[1] ?? ''
  return [...REQUIRED_EXECUTION_CONTRACT_FIELDS].every(field =>
    new RegExp(`^[ \\t]+${escapeRegExp(field)}\\s*:`, 'm').test(body))
}

/** Check whether an audit token is exempt at a path. */
function auditTokenExempt(path: string, skillDir: string, token: string): boolean {
  const parts = relativeParts(path, skillDir)
  if (parts === null) return false
  if (parts.length > 0 && parts[0] === 'contracts') return true
  if (token !== PROMPT_SLASH_COMMAND_EXEMPT) return false
  return parts.length > 0 && parts[0] === 'prompts'
}

/** Check whether a product-command slash literal is exempt in a manifest-declared file. */
function productCommandExempt(
  path: string,
  token: string,
  slashExemptTargets: Set<string>,
): boolean {
  if (!SLASH_EXEMPT_TOKENS.has(token)) return false
  return slashExemptTargets.has(pyResolve(path))
}

/** Check whether a project-binding token is exempt as faithful source data. */
function projectBindingExempt(
  path: string,
  skillDir: string,
  byteIdenticalTargets: Set<string>,
): boolean {
  const parts = relativeParts(path, skillDir)
  if (parts === null) return false
  if (parts.length === 2 && parts[0] === 'prompts' && extname(path).toLowerCase() === '.md') return true
  return byteIdenticalTargets.has(pyResolve(path))
}

/** Derive normalized project-binding tokens from the contract. */
function deriveProjectBindingTokens(contract: JsonRecord): string[] {
  const explicit = contract.project_binding_tokens
  if (!Array.isArray(explicit)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const token of explicit) {
    if (typeof token !== 'string') continue
    const normalized = token.normalize('NFKC').trim().toLowerCase()
    if (normalized.length >= 2 && !seen.has(normalized)) {
      seen.add(normalized)
      out.push(normalized)
    }
  }
  return out
}

/** Validate controller SKILL.md bindings, audit-token hygiene, and project-binding neutrality. */
function validateControllerBinding(
  skillDir: string,
  contract: JsonRecord | null,
  checks: ValidationCheck[],
  byteIdenticalTargets: Set<string> = new Set(),
  slashExemptTargets: Set<string> = new Set(),
): void {
  const controller = join(skillDir, 'SKILL.md')
  if (!isFile(controller) || !isRecord(contract)) return
  const text = bodyAfterFrontmatter(readText(controller)).body
  const source: JsonRecord = isRecord(contract.source) ? contract.source : {}
  const phases: unknown[] = Array.isArray(contract.phases) ? contract.phases : []

  const phaseTokens: string[] = []
  for (const phase of phases) {
    if (!isRecord(phase)) continue
    const candidates = [phase.id, phase.name]
    if (!candidates.some(token =>
      typeof token === 'string' && token.length > 0 && text.includes(token))) {
      const raw = pyTruthy(phase.id) ? phase.id : (pyTruthy(phase.name) ? phase.name : '<unnamed>')
      phaseTokens.push(pyStr(raw))
    }
  }
  check(checks, 'controller.phase_bindings', phaseTokens.length === 0,
    `missing=${phaseTokens.join(',')}`)

  if (basename(skillDir) === 'yxspec-flow-migration') {
    const decisionsRef = text.includes('locked-decisions.md') || text.includes('locked-decisions\\')
    check(checks, 'controller.locked_decisions_ref', decisionsRef,
      `locked_decisions_referenced=${pyBool(decisionsRef)}`)
  }

  const sourceAgents = source.agents
  if (Array.isArray(sourceAgents) && sourceAgents.length > 0) {
    const dispatch: JsonRecord = isRecord(contract.dispatch) ? contract.dispatch : {}
    const rulesInline = getDefault(dispatch, 'rules_inline', null)
    const executionContract = getDefault(dispatch, 'execution_contract', null)
    const newRegime = Array.isArray(rulesInline)
    const legacyRegime = isRecord(executionContract) && !newRegime
    const requiredFields = legacyRegime
      ? new Set([...REQUIRED_DISPATCH_FIELDS.filter(field => field !== 'rules_inline'), 'execution_contract'])
      : new Set<string>(REQUIRED_DISPATCH_FIELDS)
    let missingPayload = [...requiredFields].filter(field => !text.includes(field)).sort()
    if (text.includes(LEGACY_PROMPT_FIELD)) {
      missingPayload = missingPayload.filter(field => !SPAWN_FILE_FIELDS.has(field))
    }
    const promptBound = text.includes('prompts/') || text.includes('prompts\\')
    check(checks, 'controller.dispatch_bindings',
      missingPayload.length === 0 && promptBound,
      `missing=${missingPayload.join(',')};prompt_bound=${pyBool(promptBound)}`)
    if (newRegime) {
      const sliceIds = (Array.isArray(rulesInline) ? rulesInline : [])
        .filter(isRecord)
        .map(item => item.slice_id)
        .filter((sliceId): sliceId is string => typeof sliceId === 'string')
      const inlineBound = sliceIds.length > 0 && sliceIds.every(sliceId => text.includes(sliceId))
      const legacyBlockAbsent = !structuredExecutionContractBound(text)
      check(checks, 'controller.execution_contract_binding',
        inlineBound && legacyBlockAbsent,
        `regime=rules_inline;inline_bound=${pyBool(inlineBound)};`
        + `legacy_block_absent=${pyBool(legacyBlockAbsent)}`)
    } else {
      const executionRecord = isRecord(executionContract) ? executionContract : {}
      const executionShapeOk = isRecord(executionContract)
        && [...REQUIRED_EXECUTION_CONTRACT_FIELDS].every(field => Object.hasOwn(executionRecord, field))
        && typeof executionRecord.source_path === 'string'
        && pyIsAbsolute(executionRecord.source_path)
        && typeof executionRecord.text === 'string'
        && executionRecord.text.trim() !== ''
        && typeof executionRecord.sha256 === 'string'
        && /^[0-9a-f]{64}$/.test(executionRecord.sha256)
      const executionBound = structuredExecutionContractBound(text)
      check(checks, 'controller.execution_contract_binding',
        executionShapeOk && executionBound,
        `shape=${pyBool(executionShapeOk)};bound=${pyBool(executionBound)}`)
    }
  }

  const sourceScripts = source.scripts
  if (Array.isArray(sourceScripts) && sourceScripts.length > 0) {
    const scriptBound = text.includes('scripts/')
      || sourceScripts.some(value => typeof value === 'string' && text.includes(basename(value)))
    check(checks, 'controller.script_binding', scriptBound,
      `source_scripts=${sourceScripts.length}`)
  }

  const pathTableHits = [...text.matchAll(CONTROLLER_PATH_ASSIGNMENT)].length
  const fixedPathHits = [...text.matchAll(FIXED_SKILL_PATH)].length
  check(
    checks,
    'controller.package_relative_binding',
    pathTableHits === 0 && fixedPathHits === 0,
    `path_table=${pathTableHits};fixed_skill_paths=${fixedPathHits}`,
  )

  const runtimeFiles = walkFiles(skillDir).filter((path) => {
    const parts = pathParts(path)
    return !parts.includes('__pycache__') && !parts.includes('migration-records')
  })
  const hits: string[] = []
  const legacyHits: string[] = []
  const productCommandHits: string[] = []
  const dispatchRecord = isRecord(contract.dispatch) ? contract.dispatch : {}
  const legacyTarget = isRecord(getDefault(dispatchRecord, 'execution_contract', null))
    && !('rules_inline' in dispatchRecord)
  const legacyTokens = new Set([
    '.claude/commands', '.claude\\commands',
    '.claude/scripts', '.claude\\scripts', '/yxspec:',
  ])
  for (const path of runtimeFiles) {
    let runtimeText: string
    try {
      runtimeText = readText(path)
    } catch (_error) {
      continue
    }
    const runtimeTextLower = runtimeText.toLowerCase()
    for (const token of RUNTIME_AUDIT_TOKENS) {
      if (!runtimeTextLower.includes(token.toLowerCase())) continue
      if (auditTokenExempt(path, skillDir, token)) continue
      const entry = `${relative(skillDir, path)}:${token}`
      if (productCommandExempt(path, token, slashExemptTargets)) {
        productCommandHits.push(entry)
      } else if (legacyTarget && legacyTokens.has(token)) {
        legacyHits.push(entry)
      } else {
        hits.push(entry)
      }
    }
  }
  check(checks, 'controller.no_audit_runtime_dependency', hits.length === 0,
    `hits=${hits.slice(0, 20).join(',')}`)
  check(checks, 'controller.zero_reference_legacy_warning', true,
    legacyHits.length > 0
      ? 'legacy-target LD-014 violations (warning only): '
        + legacyHits.slice(0, 20).join(',')
      : 'clean')
  check(checks, 'controller.product_command_slash_warning', true,
    productCommandHits.length > 0
      ? 'manifest-declared slash_exempt product-command literals (warning only): '
        + productCommandHits.slice(0, 20).join(',')
      : 'clean')

  const bindingTokens = deriveProjectBindingTokens(contract)
  if (bindingTokens.length > 0) {
    const bindingHits: string[] = []
    const bindingLegacyHits: string[] = []
    for (const path of runtimeFiles) {
      let runtimeText = ''
      try {
        runtimeText = readText(path)
      } catch (_error) {
        runtimeText = ''
      }
      const relName = toPosix(relative(skillDir, path))
      const stripHex = (value: string): string =>
        value.replace(new RegExp(HEX_RUN_RE.source, 'g'), ' ').toLowerCase()
      const haystack = stripHex(runtimeText.normalize('NFKC'))
      const needlePath = stripHex(relName.normalize('NFKC'))
      for (const token of bindingTokens) {
        if (haystack.includes(token) || needlePath.includes(token)) {
          if (projectBindingExempt(path, skillDir, byteIdenticalTargets)) continue
          const entry = `${relName}:${token}`
          if (legacyTarget) bindingLegacyHits.push(entry)
          else bindingHits.push(entry)
        }
      }
    }
    check(checks, 'controller.project_binding', bindingHits.length === 0,
      `tokens=${bindingTokens.slice(0, 8).join(',')}`
      + `;hits=${bindingHits.slice(0, 20).join(',')}`)
    check(checks, 'controller.project_binding_legacy_warning', true,
      bindingLegacyHits.length > 0
        ? 'legacy-target project-binding violations (warning only): '
          + bindingLegacyHits.slice(0, 20).join(',')
        : 'clean')
  } else {
    check(checks, 'controller.project_binding', true,
      'gate inactive: contract has no project_binding_tokens list')
  }

  const modelHintHits: string[] = []
  const promptsDir = join(skillDir, 'prompts')
  const policyFiles = [
    controller,
    join(skillDir, 'agents', 'openai.yaml'),
    ...globPaths(join(promptsDir, '*.md')).sort(),
  ]
  for (const path of policyFiles) {
    if (!isFile(path)) continue
    const policyText = path === controller
      ? bodyAfterFrontmatter(readText(path)).body
      : readText(path)
    for (const [name, pattern] of RUNTIME_MODEL_HINT_PATTERNS) {
      const match = pattern.exec(policyText)
      if (match !== null) {
        modelHintHits.push(`${relative(skillDir, path)}:${name}:${match[0]}`)
      }
    }
  }
  check(checks, 'controller.harness_model_neutral', modelHintHits.length === 0,
    `hits=${modelHintHits.slice(0, 20).join(',')}`)

  const toolHintHits: string[] = []
  for (const path of policyFiles) {
    if (!isFile(path)) continue
    const policyText = path === controller
      ? bodyAfterFrontmatter(readText(path)).body
      : readText(path)
    for (const [name, pattern] of RUNTIME_TOOL_HINT_PATTERNS) {
      const match = pattern.exec(policyText)
      if (match !== null) {
        toolHintHits.push(`${relative(skillDir, path)}:${name}:${match[0]}`)
      }
    }
  }
  check(checks, 'controller.harness_tools_neutral', toolHintHits.length === 0,
    `hits=${toolHintHits.slice(0, 20).join(',')}`)
}

/** Validate required structure fragments in audit Markdown artifacts. */
function validateAuditMarkdown(root: string, checks: ValidationCheck[]): void {
  const requiredFragments: Record<string, readonly string[]> = {
    'component-map.md': ['Source baseline', 'Target skill', '| Source | Target |'],
    'static-validation.md': ['Source baseline', '## Checks', '## Scope boundary',
      '## Genericity'],
    'migration-ledger.md': ['| ID | Item | Status | Evidence | Next action |'],
  }
  for (const [name, fragments] of Object.entries(requiredFragments)) {
    const path = join(root, name)
    if (!isFile(path)) continue
    const text = readText(path)
    const missing = fragments.filter(fragment => !text.includes(fragment))
    check(checks, `records.${name}.structure`, missing.length === 0,
      `missing=${missing.join(',')}`)
  }
}

/** Validate LD-015 rules_inline slices against contracts/slices hashes. */
function rulesInlineOk(rulesInline: unknown, repository: unknown, repositoryOk: boolean): boolean {
  if (!Array.isArray(rulesInline) || rulesInline.length === 0) return false
  const repoValue = typeof repository === 'string' ? repository : null
  const slicesRoot = repositoryOk && repoValue !== null
    ? pyResolve(join(repoValue, '.agents', 'contracts', 'slices'))
    : null
  if (slicesRoot === null || !isDir(slicesRoot)) return false
  const seen = new Set<string>()
  for (const item of rulesInline) {
    if (!isRecord(item)) return false
    const sliceId = item.slice_id
    const sha = item.sha256
    if (typeof sliceId !== 'string' || !/^[a-z0-9-]+$/.test(sliceId) || seen.has(sliceId)) {
      return false
    }
    seen.add(sliceId)
    if (typeof sha !== 'string' || !/^[0-9a-f]{64}$/.test(sha)) return false
    const slicePath = join(slicesRoot, `${sliceId}.md`)
    if (!isFile(slicePath)) return false
    if (!hashMatches(readFileSync(slicePath), sha)) return false
  }
  return true
}

/** Validate a legacy full-text execution_contract block. */
function legacyExecutionContractOk(
  executionContract: JsonRecord,
  repository: unknown,
  repositoryOk: boolean,
): boolean {
  const source = executionContract.source_path
  const text = executionContract.text
  const sha = executionContract.sha256
  const path = typeof source === 'string' && pyIsAbsolute(source) ? pyResolve(source) : null
  const repoValue = typeof repository === 'string' ? repository : null
  const contractsRoot = repositoryOk && repoValue !== null
    ? pyResolve(join(repoValue, '.agents', 'contracts'))
    : null
  const shapeOk = [...REQUIRED_EXECUTION_CONTRACT_FIELDS]
    .every(field => Object.hasOwn(executionContract, field))
    && path !== null
    && contractsRoot !== null
    && isBelow(path, contractsRoot)
    && typeof text === 'string'
    && text.trim() !== ''
    && typeof sha === 'string'
    && /^[0-9a-f]{64}$/.test(sha)
    && typeof text === 'string'
    && hashMatches(Buffer.from(text, 'utf8'), sha)
  if (path !== null && isFile(path)) {
    let fileText: string | null
    try {
      fileText = decodeUtf8Strict(readFileSync(path))
    } catch (_error) {
      return false
    }
    if (fileText === null) return false
    return shapeOk && typeof text === 'string'
      && normalizeNewlines(fileText) === normalizeNewlines(text)
  }
  return shapeOk
}

/** Collect paths containing `<placeholder>` tokens in a contract document. */
function placeholderPaths(value: unknown, path = ''): string[] {
  if (typeof value === 'string' && /<[^>]+>/.test(value)) {
    if (path === 'dispatch.execution_contract.text') return []
    return [path === '' ? '$' : path]
  }
  if (Array.isArray(value)) {
    const found: string[] = []
    for (let index = 0; index < value.length; index += 1) {
      found.push(...placeholderPaths(value[index], `${path}[${index}]`))
    }
    return found
  }
  if (isRecord(value)) {
    const found: string[] = []
    for (const [key, child] of Object.entries(value)) {
      found.push(...placeholderPaths(child, path !== '' ? `${path}.${key}` : key))
    }
    return found
  }
  return []
}

/** Return the structured adaptation list and the field that supplied it. */
function adaptationEntries(data: JsonRecord): { raw: unknown; field: string } {
  for (const key of ['approved_adaptations', 'carrier_adaptations', 'adaptations']) {
    if (key in data) return { raw: data[key], field: key }
  }
  return { raw: null, field: 'approved_adaptations' }
}

/** Extract one adaptation identifier from a string or object entry. */
function adaptationId(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  if (isRecord(value)) {
    for (const key of ['id', 'kind', 'type', 'name']) {
      const item = value[key]
      if (typeof item === 'string' && item.trim() !== '') return item.trim()
    }
  }
  return null
}

/** Whether an adaptation entry is explicitly approved by the user. */
function adaptationIsApproved(value: unknown): boolean {
  if (typeof value === 'string') return true
  if (!isRecord(value)) return false
  return value.approved === true && value.user_approval_gate === true
}

/** Validate declared contract adaptations. */
function validateAdaptations(data: JsonRecord, checks: ValidationCheck[]): Set<string> {
  const { raw, field } = adaptationEntries(data)
  if (!Array.isArray(raw)) {
    check(checks, 'contract.adaptations', false, `${field} must be a list`)
    return new Set()
  }
  const ids = new Set<string>()
  const errors: string[] = []
  const rawItems = toUnknownArray(raw)
  for (let index = 0; index < rawItems.length; index += 1) {
    const item = rawItems[index]
    const adaptation = adaptationId(item)
    if (adaptation === null) {
      errors.push(`[${index}]:missing-id`)
      continue
    }
    ids.add(adaptation)
    if (!APPROVED_CARRIER_ADAPTATIONS.has(adaptation)
      && !APPROVED_CONTROL_PLANE_ADAPTATIONS.has(adaptation)) {
      errors.push(`[${index}]:unknown=${adaptation}`)
    }
    if (!adaptationIsApproved(item)) {
      if (APPROVED_CONTROL_PLANE_ADAPTATIONS.has(adaptation)) {
        errors.push(`[${index}]:user-approval-required`)
      }
    }
  }
  check(checks, 'contract.adaptations', errors.length === 0,
    `field=${field};errors=${errors.slice(0, 20).join(',')}`)
  return ids
}

/** Read one control-plane flag from the source record. */
function controlPlaneValue(source: JsonRecord, key: string): boolean | null {
  const controlPlane = source.control_plane
  if (!isRecord(controlPlane)) return null
  for (const alias of CONTROL_PLANE_ALIASES[key] ?? []) {
    if (alias in controlPlane) {
      const value = controlPlane[alias]
      if (typeof value === 'boolean') return value
      if (isRecord(value) && typeof value.present === 'boolean') return value.present
      return null
    }
  }
  return null
}

/** Detect executable control-plane wording in controller text. */
function controllerControlPlaneHits(text: string): Record<string, boolean> {
  const patterns: Record<string, RegExp> = {
    preflight: /(?:\bpreflight\b|能力预检|capability\s+check).{0,80}(?:before|先于|prior|state|worker|dispatch|派发|写入)/i,
    workflow_confirmation: /(?:workflow\s+confirmation|用户确认|确认本轮|confirm(?:ation)?).{0,80}(?:required|需要|before|先于|继续|run|执行|暂停)/i,
    running_session_decision: new RegExp(
      '(?:running\\s+session|断点|resume|result\\s*=\\s*running).{0,100}'
      + '(?:continue|继续|new\\s+run|新跑|stop|停止|decision|询问|ask)',
      'i',
    ),
  }
  const hits: Record<string, boolean> = {}
  for (const [key, pattern] of Object.entries(patterns)) {
    hits[key] = pattern.test(text)
  }
  return hits
}

/** Validate control-plane fidelity against approved adaptations. */
function validateControlPlane(
  controller: string,
  contract: JsonRecord,
  adaptationIds: Set<string>,
  checks: ValidationCheck[],
): void {
  const source: JsonRecord = isRecord(contract.source) ? contract.source : {}
  const controlPlane = source.control_plane
  const shapeOk = isRecord(controlPlane)
    && CONTROL_PLANE_KEYS.every(key => typeof controlPlaneValue(source, key) === 'boolean')
  check(checks, 'contract.source_control_plane', shapeOk,
    `keys=${CONTROL_PLANE_KEYS.join(',')}`)
  if (!isFile(controller) || !shapeOk) return
  const text = bodyAfterFrontmatter(readText(controller)).body
  const hits = controllerControlPlaneHits(text)
  const errors: string[] = []
  for (const key of CONTROL_PLANE_KEYS) {
    const sourcePresent = controlPlaneValue(source, key)
    if (sourcePresent === false && hits[key] === true) {
      const addition = `add-${key.replaceAll('_', '-')}`
      if (!adaptationIds.has(addition)) errors.push(`${key}:unapproved-target-addition`)
    }
  }
  check(checks, 'controller.control_plane_fidelity', errors.length === 0,
    `errors=${errors.slice(0, 20).join(',')}`)
}

/** Validate manual cleanup candidates don't schedule automatic deletion. */
function manualCleanupOk(value: unknown): { ok: boolean; detail: string } {
  if (!Array.isArray(value)) return { ok: false, detail: 'must be a list' }
  const errors: string[] = []
  const items = toUnknownArray(value)
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    if (typeof item === 'string') {
      if (item.trim() === '') errors.push(`[${index}]:empty`)
      continue
    }
    if (!isRecord(item)) {
      errors.push(`[${index}]:not-object-or-path`)
      continue
    }
    if (item.automatic === true || item.auto_delete === true || item.delete_now === true) {
      errors.push(`[${index}]:automatic-delete`)
    }
    const action = item.action
    if (typeof action === 'string'
      && ['delete', 'remove', 'auto-delete', 'automatic-delete'].includes(action.trim().toLowerCase())) {
      errors.push(`[${index}]:delete-action`)
    }
    const pathValue = pyTruthy(item.path) ? item.path : getDefault(item, 'source_path', null)
    if (typeof pathValue !== 'string' || pathValue.trim() === '') {
      errors.push(`[${index}]:missing-path`)
    }
  }
  return { ok: errors.length === 0, detail: errors.slice(0, 20).join(',') }
}

/** Compare two path/string sets for exact membership equality. */
function setsEqual(left: Set<string>, right: Set<string>): boolean {
  if (left.size !== right.size) return false
  for (const value of left) {
    if (!right.has(value)) return false
  }
  return true
}

/** Validate the flow contract JSON and return its data when parsed as an object. */
function validateContract(path: string, checks: ValidationCheck[]): JsonRecord | null {
  let data: unknown
  try {
    data = JSON.parse(readText(path))
  } catch (error) {
    check(checks, 'contract.parse', false, errorMessage(error))
    return null
  }
  if (!isRecord(data)) {
    check(checks, 'contract.object', false,
      `expected object, got ${jsonTypeName(data)}`)
    return null
  }
  const missing = REQUIRED_CONTRACT_KEYS.filter(key => !(key in data))
  check(checks, 'contract.required_keys', missing.length === 0, `missing=${missing.join(',')}`)
  if (missing.length > 0) return data
  const schema = data.schema
  check(checks, 'contract.schema', schema === CONTRACT_SCHEMA,
    `schema=${pyStr(schema)};legacy=${LEGACY_CONTRACT_SCHEMA} is not accepted`)
  if (schema === LEGACY_CONTRACT_SCHEMA) {
    check(checks, 'contract.legacy_schema_rejected', false,
      'v1 contract is legacy; regenerate as yxspec-flow-contract/v2')
  }
  validateAdaptations(data, checks)
  const cleanup = manualCleanupOk(data.manual_cleanup_candidates)
  check(checks, 'contract.manual_cleanup_candidates', cleanup.ok, cleanup.detail)
  const roots = data.roots
  const rootsObj = isRecord(roots) ? roots : {}
  const repository = getDefault(rootsObj, 'repository', null)
  const repositoryOk = typeof repository === 'string' && pyIsAbsolute(repository)
  check(checks, 'contract.repository_root', repositoryOk, pyStr(repository))
  const targetSkillRoot = getDefault(rootsObj, 'target_skill_root', null)
  check(checks, 'contract.target_skill_root',
    typeof targetSkillRoot === 'string' && targetSkillRoot.length > 0,
    pyStr(targetSkillRoot))
  const recordRoot = getDefault(rootsObj, 'migration_record_root', null)
  const recordRootOk = typeof recordRoot === 'string' && recordRoot.length > 0
  check(checks, 'contract.migration_record_root', recordRootOk, pyStr(recordRoot))

  const sourceObj = isRecord(data.source) ? data.source : {}
  const baselineObj = isRecord(sourceObj.baseline) ? sourceObj.baseline : {}
  const baselineRev = getDefault(baselineObj, 'revision', null)
  const repositoryText = typeof repository === 'string' ? repository : ''
  let gitRepoOk = false
  let gitReason = 'git binary unavailable'
  if (repositoryOk) {
    if (!isDir(repositoryText)) {
      gitReason = 'repository path does not exist'
    } else {
      const probe = runGit(['-C', repositoryText, 'rev-parse', '--git-dir'], repositoryText, 10000)
      if (probe !== null && probe.status === 0) gitRepoOk = true
      else gitReason = 'repository is not a git work tree'
    }
  }
  if (typeof baselineRev === 'string' && baselineRev.trim() !== '' && gitRepoOk) {
    const isWorkingTreeForm = baselineRev.includes('working-tree(')
    const bare = /[0-9a-f]{40}/.exec(baselineRev)
    let revType: string | null = null
    if (bare !== null) {
      const probe = runGit(['-C', repositoryText, 'cat-file', '-t', bare[0]], repositoryText, 10000)
      if (probe !== null && probe.status === 0) revType = probe.stdout.trim()
    }
    const reachable = revType === 'commit' || revType === 'tag'
    if (reachable) {
      const note = isWorkingTreeForm ? ';working-tree-form(parent reachable)' : ''
      check(checks, 'contract.baseline_revision_reachable', true,
        `revision=${bare !== null ? `${bare[0].slice(0, 12)}…` : baselineRev};`
        + `type=${pyStr(revType)}${note};repository=${repositoryText}`)
    } else if (isRecord(roots)
      && typeof roots.foreign_baseline_note === 'string'
      && roots.foreign_baseline_note.trim() !== '') {
      check(checks, 'contract.baseline_revision_foreign_warning', true,
        `revision=${bare !== null ? `${bare[0].slice(0, 12)}…` : baselineRev};`
        + `type=foreign-unreachable;note=${roots.foreign_baseline_note.slice(0, 80)}`)
    } else {
      const why = isWorkingTreeForm && bare === null
        ? 'working-tree form without reachable parent commit'
        : 'unresolvable'
      check(checks, 'contract.baseline_revision_reachable', false,
        `revision=${bare !== null ? `${bare[0].slice(0, 12)}…` : baselineRev};`
        + `type=${why};repository=${repositoryText}`)
    }
  } else {
    let inactive: string
    if (!repositoryOk) {
      inactive = 'repository unavailable'
    } else if (!gitRepoOk) {
      inactive = `${gitReason} — the authoritative check MUST be re-run inside `
        + 'the target repository before declaring STATIC_PORTED'
    } else {
      inactive = 'no baseline revision declared'
    }
    check(checks, 'contract.baseline_revision_reachable', true,
      `gate inactive: ${inactive}`)
  }

  const dispatch = data.dispatch
  const payload = isRecord(dispatch) ? getDefault(dispatch, 'required_payload_fields', null) : null
  const payloadSet = Array.isArray(payload)
    && payload.every((item): item is string => typeof item === 'string')
    ? new Set(payload)
    : new Set<string>()
  let missingPayload = REQUIRED_DISPATCH_FIELDS.filter(field => !payloadSet.has(field)).sort()
  if (payloadSet.has(LEGACY_PROMPT_FIELD)) {
    missingPayload = missingPayload.filter(field => !SPAWN_FILE_FIELDS.has(field))
  }
  const legacyFieldOk = payloadSet.has('rules_inline') || payloadSet.has('execution_contract')
  check(checks, 'contract.dispatch_payload',
    missingPayload.length === 0
      || (missingPayload.length === 1 && missingPayload[0] === 'rules_inline' && legacyFieldOk),
    `missing=${missingPayload.join(',')}`)
  const executionContract = isRecord(dispatch)
    ? getDefault(dispatch, 'execution_contract', null)
    : null
  const sourceForDispatch = isRecord(data.source) ? data.source : {}
  const entrypointValue = getDefault(sourceForDispatch, 'entrypoint', null)
  const repoResolved = repositoryOk ? pyResolve(repositoryText) : null
  const entrypointPath = repositoryOk && repoResolved !== null
    ? resolveDeclaredPath(entrypointValue, repoResolved)
    : null
  check(checks, 'contract.source_entrypoint',
    entrypointPath !== null && repoResolved !== null && isBelow(entrypointPath, repoResolved),
    `entrypoint=${pyStr(entrypointPath)};repository=${pyStr(repository)}`)
  const needsExecutionContract = pyTruthy(getDefault(sourceForDispatch, 'agents', null))
  const rulesInline = isRecord(dispatch) ? getDefault(dispatch, 'rules_inline', null) : null
  const rulesInlineOkValue = rulesInlineOk(rulesInline, repository, repositoryOk)
  const legacyExecutionContract = isRecord(executionContract)
  let executionShapeOk: boolean
  if (legacyExecutionContract) {
    executionShapeOk = legacyExecutionContractOk(executionContract, repository, repositoryOk)
  } else if (rulesInline !== null) {
    executionShapeOk = rulesInlineOkValue
  } else {
    executionShapeOk = !needsExecutionContract
  }
  check(checks, 'contract.execution_contract', executionShapeOk,
    'rules_inline=[{slice_id,sha256}] slices must exist and hash-match '
    + 'contracts/slices/ (legacy full-text execution_contract accepted)')
  check(checks, 'contract.rules_inline_slices',
    rulesInline === null || rulesInlineOkValue,
    `rules_inline=${pyStr(rulesInline)}`)

  const target = data.target
  const requiredTargetFields = [
    'controller', 'private_prompt_dir', 'prompt_manifest',
    'distribution_mode', 'flow_local_script_dir', 'script_manifest',
    'workspace_resolver', 'delivery_closure',
  ]
  const missingTarget: string[] = []
  for (const key of requiredTargetFields) {
    if (!isRecord(target) || !(key in target)) missingTarget.push(key)
  }
  if (isRecord(target)
    && !('resource_manifest' in target)
    && !('resources_manifest' in target)) {
    missingTarget.push('resource_manifest')
  }
  const deliveryClosure = isRecord(target) ? getDefault(target, 'delivery_closure', null) : null
  const targetShapeOk = missingTarget.length === 0
    && Array.isArray(deliveryClosure)
    && deliveryClosure.length > 0
  check(checks, 'contract.script_delivery', targetShapeOk,
    `missing=${missingTarget.join(',')}`)
  check(checks, 'contract.phases',
    Array.isArray(data.phases) && data.phases.length > 0, 'phases present')
  const phases: unknown[] = Array.isArray(data.phases) ? data.phases : []
  const phaseMissing: string[] = []
  for (let index = 0; index < phases.length; index += 1) {
    const phase = phases[index]
    if (!isRecord(phase)) {
      phaseMissing.push(`phases[${index}]:not-object`)
      continue
    }
    const missingPhaseKeys = REQUIRED_PHASE_KEYS.filter(key => !(key in phase))
    if (missingPhaseKeys.length > 0) {
      phaseMissing.push(`phases[${index}]:${missingPhaseKeys.join(',')}`)
    }
    const workers = phase.workers
    if (!isRecord(workers)) {
      phaseMissing.push(`phases[${index}]:workers:not-object`)
    } else {
      for (const intKey of ['max_concurrency', 'retry_limit']) {
        const value = workers[intKey]
        if (typeof value !== 'number' || !Number.isInteger(value)) {
          phaseMissing.push(`phases[${index}]:workers.${intKey}:not-int`)
        }
      }
    }
  }
  check(checks, 'contract.phase_shape', phaseMissing.length === 0,
    `missing=${phaseMissing.join(';')}`)

  const statuses = data.status
  const statusObj: JsonRecord = isRecord(statuses) ? statuses : {}
  const statusValues = isRecord(statuses)
    ? ['STATIC_PORTED', 'ENTRY_PORTED', 'FLOW_PORTABLE'].map(key => statuses[key])
    : []
  const statusOk = isRecord(statuses)
    && statusValues.every(value => typeof value === 'string' && ALLOWED_STATUSES.has(value))
  check(checks, 'contract.status_values', statusOk,
    'STATIC_PORTED/ENTRY_PORTED/FLOW_PORTABLE are recognized')
  const runtime = isRecord(statusObj.runtime_evidence) ? statusObj.runtime_evidence : null
  const entryProbes = runtime !== null ? getDefault(runtime, 'entry_probes', null) : null
  const multiE2e = runtime !== null ? getDefault(runtime, 'multi_harness_e2e', null) : null
  const entryOk = getDefault(statusObj, 'ENTRY_PORTED', null) !== 'verified'
    || runtimeEvidenceItemsOk(entryProbes)
  let multiE2eOk = runtimeEvidenceItemsOk(multiE2e)
  if (multiE2eOk && Array.isArray(multiE2e)) {
    const records = multiE2e.filter(isRecord)
    const harnesses = new Set(records.map(item => item.harness))
    const fixtures = new Set(records.map(item => item.fixture_sha256))
    multiE2eOk = harnesses.size >= 2 && fixtures.size === 1
  }
  const flowOk = getDefault(statusObj, 'FLOW_PORTABLE', null) !== 'verified' || multiE2eOk
  check(checks, 'contract.entry_runtime_evidence', entryOk,
    'verified requires structured runtime_evidence.entry_probes')
  check(checks, 'contract.flow_runtime_evidence', flowOk,
    'verified requires structured same-fixture evidence from at least two harnesses')

  const artifacts = data.artifacts
  const evidence = isRecord(artifacts) ? getDefault(artifacts, 'evidence', null) : null
  const requiredEvidence = new Set([
    'component-map.md', 'flow-contract.json', 'prompt-manifest.json',
    'scripts-manifest.json', 'resources-manifest.json',
    'static-validation.md', 'migration-ledger.md',
  ])
  const evidenceSet = Array.isArray(evidence)
    && evidence.every((item): item is string => typeof item === 'string')
    ? new Set(evidence)
    : new Set<string>()
  check(checks, 'contract.audit_evidence',
    [...requiredEvidence].every(item => evidenceSet.has(item)),
    `actual=${pyList([...evidenceSet].sort())};required=${pyList([...requiredEvidence].sort())}`)
  const placeholders = placeholderPaths(data)
  check(checks, 'contract.no_placeholders', placeholders.length === 0,
    `placeholders=${placeholders.slice(0, 20).join(',')}`)
  return data
}

/** Validate the prompt manifest against the contract and skill directory. */
function validatePromptManifest(
  manifestPath: string,
  contract: JsonRecord | null,
  skillDir: string,
  _recordRoot: string,
  checks: ValidationCheck[],
): void {
  let manifest: unknown
  try {
    manifest = JSON.parse(readText(manifestPath))
  } catch (error) {
    check(checks, 'records.prompt-manifest.json', false, errorMessage(error))
    return
  }
  if (!isRecord(manifest)) {
    check(checks, 'records.prompt_manifest_object', false,
      `expected object, got ${jsonTypeName(manifest)}`)
    return
  }
  const files = getDefault(manifest, 'files', null)
  const schemaOk = manifest.schema === 'flow-migration-prompt-clone/v1'
  const modeOk = manifest.mode === 'faithful'
  const sourceRevision = getDefault(manifest, 'source_revision', null)
  const shapeOk = Array.isArray(files)
    && typeof sourceRevision === 'string'
    && sourceRevision.trim() !== ''
  check(checks, 'records.prompt_manifest_schema',
    schemaOk && modeOk && shapeOk,
    `schema=${pyStr(getDefault(manifest, 'schema', null))};mode=${pyStr(getDefault(manifest, 'mode', null))};`
    + `source_revision=${pyStr(sourceRevision)};files_type=${jsonTypeName(files)}`)
  if (contract === null || !Array.isArray(files)) return

  const roots = isRecord(contract.roots) ? contract.roots : {}
  const repositoryValue = getDefault(roots, 'repository', null)
  const repositoryRoot = typeof repositoryValue === 'string' && pyIsAbsolute(repositoryValue)
    ? pyResolve(repositoryValue)
    : null
  if (repositoryRoot === null) {
    check(checks, 'records.prompt_repository_root', false,
      `repository=${pyStr(repositoryValue)}`)
    return
  }

  const target = isRecord(contract.target) ? contract.target : {}
  const source = isRecord(contract.source) ? contract.source : {}
  const baseline = isRecord(source.baseline) ? source.baseline : {}
  const baselineRevision = getDefault(baseline, 'revision', null)
  const identityOk = getDefault(manifest, 'flow', null) === getDefault(contract, 'flow', null)
    && sourceRevision === baselineRevision
  check(checks, 'records.prompt_manifest_identity', identityOk,
    `flow=${pyStr(getDefault(manifest, 'flow', null))};revision=${pyStr(sourceRevision)}`)
  const declaredController = resolveDeclaredPath(getDefault(target, 'controller', null), repositoryRoot)
  const actualController = pyResolve(join(skillDir, 'SKILL.md'))
  check(checks, 'records.controller_path',
    declaredController === actualController,
    `contract=${pyStr(declaredController)};actual=${actualController}`)
  const declaredManifest = resolveDeclaredPath(getDefault(target, 'prompt_manifest', null), repositoryRoot)
  const actualManifest = pyResolve(manifestPath)
  check(checks, 'records.prompt_manifest_path',
    declaredManifest === actualManifest,
    `contract=${pyStr(declaredManifest)};actual=${actualManifest}`)

  const sourceAgents = getDefault(source, 'agents', null)
  const sourceAgentPaths = Array.isArray(sourceAgents)
    ? sourceAgents
      .map(value => resolveDeclaredPath(value, repositoryRoot))
      .filter((path): path is string => path !== null)
    : []
  const promptDir = pyResolve(join(skillDir, 'prompts'))
  const agentRoot = resolveDeclaredPath(getDefault(roots, 'agent_root', null), repositoryRoot)
  const agentRootOk = sourceAgentPaths.length === 0
    || (agentRoot !== null
      && agentRoot !== repositoryRoot
      && isBelow(agentRoot, repositoryRoot)
      && sourceAgentPaths.every(path => isBelow(path, agentRoot)))
  check(checks, 'records.source_agent_root', agentRootOk,
    `agent_root=${pyStr(agentRoot)};agents=${sourceAgentPaths.length}`)
  const declaredPromptDir = resolveDeclaredPath(
    getDefault(target, 'private_prompt_dir', null), repositoryRoot,
  )
  const promptDirOk = sourceAgentPaths.length > 0
    ? declaredPromptDir === promptDir
    : (declaredPromptDir === null || declaredPromptDir === promptDir)
  check(checks, 'records.private_prompt_dir', promptDirOk,
    `contract=${pyStr(declaredPromptDir)};actual=${promptDir};agents=${sourceAgentPaths.length}`)

  const declaredSources: string[] = []
  const declaredTargets: string[] = []
  const itemErrors: string[] = []
  const fidelityErrors: string[] = []
  const fileItems = toUnknownArray(files)
  for (let index = 0; index < fileItems.length; index += 1) {
    const item = fileItems[index]
    const prefix = `files[${index}]`
    if (!isRecord(item)) {
      itemErrors.push(`${prefix}:not-object`)
      continue
    }
    const sourcePath = resolveDeclaredPath(getDefault(item, 'source_path', null), repositoryRoot)
    const targetPath = resolveDeclaredPath(getDefault(item, 'target_path', null), repositoryRoot)
    if (sourcePath !== null) declaredSources.push(sourcePath)
    if (targetPath !== null) declaredTargets.push(targetPath)

    const sourceSha = getDefault(item, 'source_sha256', null)
    const sourceBodySha = getDefault(item, 'source_body_sha256', null)
    const targetSha = getDefault(item, 'target_sha256', null)
    const hashValues = [sourceSha, sourceBodySha, targetSha]
    if (!hashValues.every(value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value))) {
      itemErrors.push(`${prefix}:hash-shape`)
      continue
    }
    const sourceShaText = typeof sourceSha === 'string' ? sourceSha : ''
    const sourceBodyShaText = typeof sourceBodySha === 'string' ? sourceBodySha : ''
    const targetShaText = typeof targetSha === 'string' ? targetSha : ''
    const sourceBytesValue = sourcePath !== null
      ? sourceBytes(sourcePath, repositoryRoot, typeof sourceRevision === 'string' ? sourceRevision : null)
      : null
    if (sourcePath === null || !isBelow(sourcePath, repositoryRoot) || sourceBytesValue === null) {
      itemErrors.push(`${prefix}:source-path`)
      continue
    }
    if (targetPath === null || !isFile(targetPath) || !isBelow(targetPath, promptDir)) {
      itemErrors.push(`${prefix}:target-path`)
      continue
    }
    if (sourcePath === targetPath) itemErrors.push(`${prefix}:source-target-alias`)
    if (!hashMatches(sourceBytesValue, sourceShaText)) itemErrors.push(`${prefix}:source-hash`)
    if (!hashMatches(readFileSync(targetPath), targetShaText)) itemErrors.push(`${prefix}:target-hash`)

    const sourceTextValue = decodeUtf8Strict(sourceBytesValue)
    if (sourceTextValue === null) {
      itemErrors.push(`${prefix}:source-encoding`)
      continue
    }
    const sourceBody = bodyAfterFrontmatter(sourceTextValue)
    const targetBody = normalizeNewlines(readText(targetPath))
    if (normalizeNewlines(sourceTextValue).startsWith('---\n') && !sourceBody.removed) {
      itemErrors.push(`${prefix}:unterminated-frontmatter`)
    }
    const actualKeys = frontmatterKeys(sourceTextValue)
    const unknownKeys = [...actualKeys].filter(key => !ALLOWED_SOURCE_FRONTMATTER_KEYS.has(key))
    const declaredRemoved = getDefault(item, 'removed_frontmatter_keys', null)
    const removedKeysOk = Array.isArray(declaredRemoved)
      && declaredRemoved.every((key): key is string => typeof key === 'string')
      && declaredRemoved.length === new Set(declaredRemoved).size
      && setsEqual(new Set(declaredRemoved), actualKeys)
    if (unknownKeys.length > 0) {
      itemErrors.push(
        `${prefix}:unknown-frontmatter-keys=${unknownKeys.sort().join(',')}`,
      )
    }
    if (!removedKeysOk) itemErrors.push(`${prefix}:removed-frontmatter-keys`)
    const bodyHash = sha256Buffer(Buffer.from(sourceBody.body, 'utf8'))
    const expectedTransformation = sourceBody.removed
      ? 'remove-yaml-frontmatter'
      : 'copy-body'
    if (getDefault(item, 'transformation', null) !== expectedTransformation) {
      itemErrors.push(`${prefix}:transformation`)
    }
    if (bodyHash !== sourceBodyShaText) itemErrors.push(`${prefix}:source-body-hash`)
    if (sourceBody.body === '' || targetBody !== sourceBody.body) {
      const adaptation = getDefault(item, 'body_adaptation', null)
      if (!(typeof adaptation === 'string' && adaptation.trim() !== '')) {
        fidelityErrors.push(prefix)
      }
    }
  }

  const sourceCoverageOk = sourceAgentPaths.length === new Set(sourceAgentPaths).size
    && declaredSources.length === new Set(declaredSources).size
    && setsEqual(new Set(declaredSources), new Set(sourceAgentPaths))
  check(checks, 'records.prompt_source_coverage', sourceCoverageOk,
    `contract=${sourceAgentPaths.length};manifest=${declaredSources.length}`)
  const actualTargets = isDir(promptDir)
    ? new Set(globPaths(join(promptDir, '*.md')).filter(isFile).map(path => pyResolve(path)))
    : new Set<string>()
  const targetCoverageOk = declaredTargets.length === new Set(declaredTargets).size
    && setsEqual(new Set(declaredTargets), actualTargets)
  const noPromptsReason = getDefault(manifest, 'no_prompts_reason', null)
  const emptyOk = sourceAgentPaths.length > 0
    || (files.length === 0
      && typeof noPromptsReason === 'string'
      && noPromptsReason.trim() !== '')
  check(checks, 'records.prompt_target_coverage',
    targetCoverageOk && emptyOk,
    `actual=${actualTargets.size};manifest=${declaredTargets.length};empty_ok=${pyBool(emptyOk)}`)
  check(checks, 'records.prompt_items', itemErrors.length === 0,
    `errors=${itemErrors.slice(0, 30).join(',')}`)
  check(checks, 'records.prompt_body_fidelity', fidelityErrors.length === 0,
    `mismatches=${fidelityErrors.slice(0, 30).join(',')}`)
}

/** Validate the scripts ownership manifest against the contract and skill directory. */
function validateScriptManifest(
  manifestPath: string,
  contract: JsonRecord | null,
  skillDir: string,
  recordRoot: string,
  checks: ValidationCheck[],
): void {
  let manifest: unknown
  try {
    manifest = JSON.parse(readText(manifestPath))
  } catch (error) {
    check(checks, 'records.scripts-manifest.json', false, errorMessage(error))
    return
  }
  if (!isRecord(manifest)) {
    check(checks, 'records.script_manifest_object', false,
      `expected object, got ${jsonTypeName(manifest)}`)
    return
  }
  const schemaOk = manifest.schema === 'flow-migration-script-ownership/v2'
  const files = getDefault(manifest, 'files', null)
  const shapeOk = Array.isArray(files)
  check(checks, 'records.script_manifest_schema', schemaOk && shapeOk,
    `schema=${pyStr(getDefault(manifest, 'schema', null))};files_type=${jsonTypeName(files)}`)
  if (contract === null || !Array.isArray(files)) return

  const roots = isRecord(contract.roots) ? contract.roots : {}
  const source = isRecord(contract.source) ? contract.source : {}
  const baseline = isRecord(source.baseline) ? source.baseline : {}
  const identityOk = getDefault(manifest, 'flow', null) === getDefault(contract, 'flow', null)
    && getDefault(manifest, 'source_revision', null) === getDefault(baseline, 'revision', null)
  check(checks, 'records.script_manifest_identity', identityOk,
    `flow=${pyStr(getDefault(manifest, 'flow', null))};`
    + `revision=${pyStr(getDefault(manifest, 'source_revision', null))}`)
  const repositoryValue = getDefault(roots, 'repository', null)
  const manifestRepositoryValue = getDefault(manifest, 'repository_root', null)
  const repositoryAbsolute = typeof repositoryValue === 'string' && pyIsAbsolute(repositoryValue)
  const manifestRepositoryAbsolute = typeof manifestRepositoryValue === 'string'
    && pyIsAbsolute(manifestRepositoryValue)
  const repositoryRoot = repositoryAbsolute && typeof repositoryValue === 'string'
    ? pyResolve(repositoryValue)
    : null
  const manifestRepository = manifestRepositoryAbsolute && typeof manifestRepositoryValue === 'string'
    ? pyResolve(manifestRepositoryValue)
    : null
  const repositoryOk = repositoryRoot !== null && manifestRepository === repositoryRoot
  check(checks, 'records.script_repository_root', repositoryOk,
    `manifest=${pyStr(manifestRepository)};contract=${pyStr(repositoryRoot)}`)
  if (repositoryRoot === null) return

  const distributionMode = getDefault(manifest, 'distribution_mode', null)
  const target = isRecord(contract.target) ? contract.target : {}
  const contractDistributionMode = getDefault(target, 'distribution_mode', null)
  const distributionModeOk = (distributionMode === 'standalone' || distributionMode === 'workspace-integrated')
    && distributionMode === contractDistributionMode
  check(checks, 'records.distribution_mode', distributionModeOk,
    `manifest=${pyStr(distributionMode)};contract=${pyStr(contractDistributionMode)}`)

  const flowLocalRoot = resolveDeclaredPath(getDefault(manifest, 'flow_local_root', null), repositoryRoot)
  const expectedFlowLocalRoot = pyResolve(join(skillDir, 'scripts'))
  const flowLocalOk = flowLocalRoot === expectedFlowLocalRoot
  check(checks, 'records.flow_local_root', flowLocalOk,
    `actual=${pyStr(flowLocalRoot)};expected=${expectedFlowLocalRoot}`)

  const sharedRoot = resolveDeclaredPath(getDefault(manifest, 'shared_root', null), repositoryRoot)
  const contractSharedRoot = resolveDeclaredPath(
    getDefault(roots, 'shared_script_root', null), repositoryRoot,
  )
  const sharedRootOwned = sharedRoot === null
    || (sharedRoot !== repositoryRoot && isBelow(sharedRoot, repositoryRoot))
  check(checks, 'records.shared_root',
    sharedRoot === contractSharedRoot && sharedRootOwned,
    `manifest=${pyStr(sharedRoot)};contract=${pyStr(contractSharedRoot)};`
    + `repository_owned=${pyBool(sharedRootOwned)}`)

  const declaredManifest = resolveDeclaredPath(getDefault(target, 'script_manifest', null), repositoryRoot)
  const actualManifest = pyResolve(manifestPath)
  check(checks, 'records.script_manifest_path', declaredManifest === actualManifest,
    `actual=${actualManifest};contract=${pyStr(declaredManifest)}`)
  const declaredFlowLocal = resolveDeclaredPath(
    getDefault(target, 'flow_local_script_dir', null), repositoryRoot,
  )
  check(checks, 'records.contract_flow_local_root', declaredFlowLocal === expectedFlowLocalRoot,
    `actual=${pyStr(declaredFlowLocal)};expected=${expectedFlowLocalRoot}`)

  const closureValues = getDefault(manifest, 'delivery_closure', null)
  const contractClosureValues = getDefault(target, 'delivery_closure', null)
  const closure = resolveClosureValues(closureValues, repositoryRoot)
  const contractClosure = resolveClosureValues(contractClosureValues, repositoryRoot)
  const requiredClosure = new Set([pyResolve(skillDir)])
  if (sharedRoot !== null) requiredClosure.add(sharedRoot)
  const closureOk = closure !== null
    && setsEqual(closure, requiredClosure)
    && contractClosure !== null
    && [...requiredClosure].every(path => contractClosure.has(path))
  check(checks, 'records.delivery_closure', closureOk,
    `manifest=${pyList([...(closure ?? new Set<string>())].sort())};`
    + `required=${pyList([...requiredClosure].sort())}`)
  const auditRoot = pyResolve(recordRoot)
  const unionPaths = [...(closure ?? new Set<string>()), ...(contractClosure ?? new Set<string>())]
  const auditDisjoint = unionPaths.every(path => !pathsOverlap(path, auditRoot))
  check(checks, 'records.audit_root_excluded', auditDisjoint,
    `record_root=${auditRoot};closure=${pyList([...new Set(unionPaths)].sort())}`)

  const sourceScripts = getDefault(source, 'scripts', null)
  const sourceScriptPaths = Array.isArray(sourceScripts)
    ? sourceScripts
      .map(value => resolveDeclaredPath(value, repositoryRoot))
      .filter((path): path is string => path !== null)
    : []
  const declaredSources: string[] = []
  const declaredCanonicals: string[] = []
  const ownerships: string[] = []
  const itemErrors: string[] = []
  const manifestRevision = getDefault(manifest, 'source_revision', null)
  const revisionText = typeof manifestRevision === 'string' ? manifestRevision : null
  const fileItems = toUnknownArray(files)

  for (let index = 0; index < fileItems.length; index += 1) {
    const item = fileItems[index]
    const prefix = `files[${index}]`
    if (!isRecord(item)) {
      itemErrors.push(`${prefix}:not-object`)
      continue
    }
    const sourcePath = resolveDeclaredPath(getDefault(item, 'source_path', null), repositoryRoot)
    const canonicalPath = resolveDeclaredPath(getDefault(item, 'canonical_path', null), repositoryRoot)
    if (sourcePath !== null) declaredSources.push(sourcePath)
    if (canonicalPath !== null) declaredCanonicals.push(canonicalPath)
    const ownership = getDefault(item, 'ownership', null)
    if (typeof ownership === 'string') ownerships.push(ownership)
    const consumers = getDefault(item, 'consumer_flows', null)
    const consumerSet = Array.isArray(consumers)
      ? new Set(consumers.filter((value): value is string =>
        typeof value === 'string' && value.trim() !== ''))
      : new Set<string>()
    let ownershipOk = false
    if (ownership === 'flow-local') {
      ownershipOk = consumerSet.size === 1 && isBelow(canonicalPath, flowLocalRoot)
    } else if (ownership === 'shared') {
      ownershipOk = consumerSet.size >= 2 && isBelow(canonicalPath, sharedRoot)
    }
    if (!ownershipOk) itemErrors.push(`${prefix}:ownership`)

    const sourceHash = getDefault(item, 'source_sha256', null)
    const canonicalHash = getDefault(item, 'canonical_sha256', null)
    const hashShapeOk = [sourceHash, canonicalHash].every(value =>
      typeof value === 'string' && /^[0-9a-f]{64}$/.test(value))
    if (!hashShapeOk) {
      itemErrors.push(`${prefix}:hash-shape`)
    } else {
      const sourceHashText = typeof sourceHash === 'string' ? sourceHash : ''
      const canonicalHashText = typeof canonicalHash === 'string' ? canonicalHash : ''
      const sourceBytesValue = sourcePath !== null
        ? sourceBytes(sourcePath, repositoryRoot, revisionText)
        : null
      if (sourcePath === null
        || !isBelow(sourcePath, repositoryRoot)
        || sourceBytesValue === null
        || !hashMatches(sourceBytesValue, sourceHashText)) {
        itemErrors.push(`${prefix}:source-hash`)
      }
      if (canonicalPath === null
        || !isFile(canonicalPath)
        || !hashMatches(readFileSync(canonicalPath), canonicalHashText)) {
        itemErrors.push(`${prefix}:canonical-hash`)
      }
    }

    const transformation = getDefault(item, 'transformation', null)
    const reason = getDefault(item, 'reason', null)
    if (transformation === 'byte-identical') {
      if (sourceHash !== canonicalHash) itemErrors.push(`${prefix}:byte-identical-hash`)
      if (sourcePath !== null && canonicalPath !== null && sourcePath === canonicalPath) {
        itemErrors.push(`${prefix}:source-target-alias`)
      }
    } else if (transformation === 'adapted') {
      if (!(typeof reason === 'string' && reason.trim() !== '')) {
        itemErrors.push(`${prefix}:adapted-reason`)
      }
    } else {
      itemErrors.push(`${prefix}:transformation`)
    }
  }

  const sourceCoverageOk = sourceScriptPaths.length === new Set(sourceScriptPaths).size
    && declaredSources.length === new Set(declaredSources).size
    && setsEqual(new Set(declaredSources), new Set(sourceScriptPaths))
  check(checks, 'records.script_source_coverage', sourceCoverageOk,
    `contract=${sourceScriptPaths.length};manifest=${declaredSources.length}`)
  const canonicalUnique = declaredCanonicals.length === new Set(declaredCanonicals).size
  check(checks, 'records.script_items', itemErrors.length === 0 && canonicalUnique,
    `errors=${itemErrors.slice(0, 30).join(',')};canonical_unique=${pyBool(canonicalUnique)}`)

  const hasShared = ownerships.includes('shared')
  const modeOwnershipOk = (distributionMode === 'standalone' && !hasShared && sharedRoot === null)
    || (distributionMode === 'workspace-integrated'
      && hasShared
      && sharedRoot !== null
      && isDir(sharedRoot))
  check(checks, 'records.distribution_ownership', modeOwnershipOk,
    `mode=${pyStr(distributionMode)};has_shared=${pyBool(hasShared)};shared_root=${pyStr(sharedRoot)}`)

  const actualFlowLocalFiles = isDir(expectedFlowLocalRoot)
    ? new Set(
      walkFiles(expectedFlowLocalRoot)
        .filter(path => !pathParts(path).includes('__pycache__')
          && !CARRIER_SCRIPT_NAMES.has(basename(path)))
        .map(path => pyResolve(path)),
    )
    : new Set<string>()
  const declaredFlowLocalFiles = new Set(
    declaredCanonicals.filter(path => isBelow(path, flowLocalRoot)),
  )
  check(checks, 'records.flow_local_file_coverage',
    setsEqual(actualFlowLocalFiles, declaredFlowLocalFiles),
    `actual=${actualFlowLocalFiles.size};manifest=${declaredFlowLocalFiles.size}`)
}

/** Collect declared resource source paths in order. */
function resourceSourceValues(source: JsonRecord): string[] {
  const values: string[] = []
  for (const key of ['resources', 'configs_and_templates', 'templates', 'assets']) {
    const value = source[key]
    if (!Array.isArray(value)) continue
    values.push(...value.filter((item): item is string => typeof item === 'string'))
  }
  return values
}

/** Read the first present resource-root alias from roots. */
function resourceRootValue(roots: unknown, ...names: string[]): unknown {
  if (!isRecord(roots)) return null
  for (const name of names) {
    if (name in roots) return roots[name]
  }
  return null
}

/** Validate the resources ownership manifest against the contract and skill directory. */
function validateResourceManifest(
  manifestPath: string,
  contract: JsonRecord | null,
  skillDir: string,
  recordRoot: string,
  checks: ValidationCheck[],
): void {
  let manifest: unknown
  try {
    manifest = JSON.parse(readText(manifestPath))
  } catch (error) {
    check(checks, 'records.resources-manifest.json', false, errorMessage(error))
    return
  }
  if (!isRecord(manifest)) {
    check(checks, 'records.resource_manifest_object', false,
      `expected object, got ${jsonTypeName(manifest)}`)
    return
  }
  const schemaOk = manifest.schema === RESOURCE_MANIFEST_SCHEMA
  const files = 'files' in manifest
    ? manifest.files
    : getDefault(manifest, 'resources', null)
  const shapeOk = Array.isArray(files)
  check(checks, 'records.resource_manifest_schema', schemaOk && shapeOk,
    `schema=${pyStr(getDefault(manifest, 'schema', null))};files_type=${jsonTypeName(files)}`)
  if (contract === null || !Array.isArray(files)) return

  const source = isRecord(contract.source) ? contract.source : {}
  const baseline = isRecord(source.baseline) ? source.baseline : {}
  const revision = getDefault(manifest, 'source_revision', null)
  const identityOk = getDefault(manifest, 'flow', null) === getDefault(contract, 'flow', null)
    && revision === getDefault(baseline, 'revision', null)
  check(checks, 'records.resource_manifest_identity', identityOk,
    `flow=${pyStr(getDefault(manifest, 'flow', null))};revision=${pyStr(revision)}`)

  const repoRoot = repositoryRoot(contract)
  const manifestRepository = resolveDeclaredPath(
    getDefault(manifest, 'repository_root', null), repoRoot ?? skillDir,
  )
  check(checks, 'records.resource_repository_root',
    repoRoot !== null && manifestRepository === repoRoot,
    `manifest=${pyStr(manifestRepository)};contract=${pyStr(repoRoot)}`)
  if (repoRoot === null) return

  const target = isRecord(contract.target) ? contract.target : {}
  const declaredManifest = resolveDeclaredPath(
    'resource_manifest' in target ? target.resource_manifest : getDefault(target, 'resources_manifest', null),
    repoRoot,
  )
  const actualManifest = pyResolve(manifestPath)
  check(checks, 'records.resource_manifest_path',
    declaredManifest === actualManifest,
    `actual=${actualManifest};contract=${pyStr(declaredManifest)}`)

  const resourceRoots = getDefault(manifest, 'resource_roots', null)
  const targetRoot = resolveDeclaredPath(
    resourceRootValue(resourceRoots, 'target', 'target_skill_root'),
    repoRoot,
  )
  const sharedRoot = resolveDeclaredPath(
    resourceRootValue(resourceRoots, 'shared', 'shared_root'),
    repoRoot,
  )
  const expectedTargetRoot = pyResolve(skillDir)
  const targetResourceRoot = targetRoot ?? expectedTargetRoot
  const rootsShapeOk = isRecord(resourceRoots)
    && targetResourceRoot === expectedTargetRoot
    && isDir(targetResourceRoot)
    && (sharedRoot === null || isBelow(sharedRoot, repoRoot))
  check(checks, 'records.resource_roots', rootsShapeOk,
    `target=${targetResourceRoot};skill=${expectedTargetRoot};shared=${pyStr(sharedRoot)}`)

  const closureValues = getDefault(manifest, 'delivery_closure', null)
  const targetClosureValues = getDefault(target, 'delivery_closure', null)
  const closure = resolveClosureValues(closureValues, repoRoot)
  const targetClosure = resolveClosureValues(targetClosureValues, repoRoot)
  const requiredClosure = new Set([expectedTargetRoot])
  if (sharedRoot !== null) requiredClosure.add(sharedRoot)
  const closureOk = closure !== null
    && setsEqual(closure, requiredClosure)
    && targetClosure !== null
    && [...requiredClosure].every(path => targetClosure.has(path))
  check(checks, 'records.resource_delivery_closure', closureOk,
    `manifest=${pyList([...(closure ?? new Set<string>())].sort())};`
    + `required=${pyList([...requiredClosure].sort())}`)
  const auditRoot = pyResolve(recordRoot)
  const closureUnion = [...(closure ?? new Set<string>()), ...(targetClosure ?? new Set<string>())]
  const auditDisjoint = closureUnion.every(path => !pathsOverlap(path, auditRoot))
  check(checks, 'records.resource_audit_root_excluded', auditDisjoint,
    `record_root=${auditRoot}`)

  const sourceValues = resourceSourceValues(source)
  const sourcePaths = sourceValues
    .map(value => resolveDeclaredPath(value, repoRoot))
    .filter((path): path is string => path !== null)
  const declaredSources: string[] = []
  const declaredTargets: string[] = []
  const errors: string[] = []
  const targetPaths = new Set<string>()
  const moduleDir = dirname(fileURLToPath(import.meta.url))
  const packageRoot = findPackageRoot(moduleDir)
  const resolverAsset = pyResolve(join(packageRoot, 'assets', 'resolve_workspace.py'))
  const expectedResolver = pyResolve(join(skillDir, 'scripts', 'resolve_workspace.py'))
  const rendererAsset = pyResolve(join(packageRoot, 'assets', 'render_prompt.py'))
  const expectedRenderer = pyResolve(join(skillDir, 'scripts', 'render_prompt.py'))
  const revisionText = typeof revision === 'string' ? revision : null
  const fileItems = toUnknownArray(files)
  for (let index = 0; index < fileItems.length; index += 1) {
    const item = fileItems[index]
    const prefix = `files[${index}]`
    if (!isRecord(item)) {
      errors.push(`${prefix}:not-object`)
      continue
    }
    const sourcePath = resolveDeclaredPath(getDefault(item, 'source_path', null), repoRoot)
    const targetValue = 'target_path' in item
      ? item.target_path
      : getDefault(item, 'canonical_path', null)
    const targetPath = resolveDeclaredPath(targetValue, repoRoot)
    const kind = getDefault(item, 'kind', null)
    if (typeof kind !== 'string' || !RESOURCE_KINDS.has(kind)) {
      errors.push(`${prefix}:kind`)
    }
    const carrierAsset = (kind === 'resolver'
      && sourcePath === resolverAsset
      && targetPath === expectedResolver)
      || (kind === 'renderer'
        && sourcePath === rendererAsset
        && targetPath === expectedRenderer)
    if (sourcePath !== null && !carrierAsset) declaredSources.push(sourcePath)
    if (targetPath !== null) {
      declaredTargets.push(targetPath)
      targetPaths.add(targetPath)
      if (![...(closure ?? new Set<string>())].some(root => isBelow(targetPath, root))) {
        errors.push(`${prefix}:target-outside-delivery-closure`)
      }
    }
    const ownership = getDefault(item, 'ownership', null)
    const consumers = getDefault(item, 'consumer_flows', null)
    const consumerSet = Array.isArray(consumers)
      ? new Set(consumers.filter((value): value is string =>
        typeof value === 'string' && value.trim() !== ''))
      : new Set<string>()
    if (typeof ownership !== 'string' || !RESOURCE_OWNERSHIPS.has(ownership)) {
      errors.push(`${prefix}:ownership`)
    } else if (ownership === 'flow-local') {
      if (consumerSet.size !== 1
        || targetPath === null
        || !isBelow(targetPath, targetResourceRoot)) {
        errors.push(`${prefix}:flow-local-ownership`)
      }
    } else if (ownership === 'shared') {
      if (consumerSet.size < 2
        || sharedRoot === null
        || targetPath === null
        || !isBelow(targetPath, sharedRoot)) {
        errors.push(`${prefix}:shared-ownership`)
      }
    } else {
      if (targetPath !== null || consumerSet.size > 0) {
        errors.push(`${prefix}:reference-only-wired`)
      }
    }

    const sourceHash = getDefault(item, 'source_sha256', null)
    const targetHash = getDefault(item, 'target_sha256', null)
    const hashShapeOk = typeof sourceHash === 'string' && /^[0-9a-f]{64}$/.test(sourceHash)
    if (!hashShapeOk) errors.push(`${prefix}:source-hash-shape`)
    let sourceBytesValue = sourcePath !== null
      ? sourceBytes(sourcePath, repoRoot, carrierAsset ? null : revisionText)
      : null
    const sourceOwned = carrierAsset || isBelow(sourcePath, repoRoot)
    const sourceHashText = typeof sourceHash === 'string' ? sourceHash : ''
    if (sourceBytesValue !== null
      && sourceOwned
      && hashShapeOk
      && !hashMatches(sourceBytesValue, sourceHashText)
      && kind === 'contract'
      && pyTruthy(revision)) {
      const revisionBytes = gitShow(
        sourcePath ?? '',
        repoRoot,
        typeof revision === 'string' ? revision : '',
      )
      if (revisionBytes !== null && hashMatches(revisionBytes, sourceHashText)) {
        sourceBytesValue = revisionBytes
      }
    }
    if (sourcePath === null || !sourceOwned || sourceBytesValue === null) {
      errors.push(`${prefix}:source-path`)
    } else if (hashShapeOk && !hashMatches(sourceBytesValue, sourceHashText)) {
      errors.push(`${prefix}:source-hash`)
    }
    if (ownership === 'reference-only-unwired') {
      if (targetHash !== null && targetHash !== undefined && targetHash !== '') {
        errors.push(`${prefix}:reference-target-hash`)
      }
    } else if (typeof targetHash !== 'string' || !/^[0-9a-f]{64}$/.test(targetHash)) {
      errors.push(`${prefix}:target-hash-shape`)
    } else if (targetPath !== null && isFile(targetPath)
      && !hashMatches(readFileSync(targetPath), targetHash)) {
      errors.push(`${prefix}:target-hash`)
    } else if (targetPath !== null && !isFile(targetPath) && kind === 'contract') {
      // Dissolved constitution targets remain historical evidence; skip.
    } else if (targetPath === null || !isFile(targetPath)) {
      errors.push(`${prefix}:target-hash`)
    }
    const transformation = getDefault(item, 'transformation', null)
    if (ownership === 'reference-only-unwired') {
      if (transformation !== 'reference-only-unwired') {
        errors.push(`${prefix}:reference-transformation`)
      }
    } else if (transformation !== 'byte-identical' && transformation !== 'adapted') {
      errors.push(`${prefix}:transformation`)
    } else if (transformation === 'byte-identical' && sourceHash !== targetHash) {
      errors.push(`${prefix}:byte-identical-hash`)
    } else if (transformation === 'byte-identical'
      && sourcePath !== null
      && targetPath !== null
      && sourcePath === targetPath
      && !(kind === 'sidecar' || kind === 'template' || kind === 'rule')) {
      errors.push(`${prefix}:source-target-alias`)
    } else if (transformation === 'adapted'
      && typeof getDefault(item, 'reason', null) !== 'string') {
      errors.push(`${prefix}:adapted-reason`)
    }
  }

  const sourceCoverageOk = sourcePaths.length === new Set(sourcePaths).size
    && declaredSources.length === new Set(declaredSources).size
    && setsEqual(new Set(sourcePaths), new Set(declaredSources))
  check(checks, 'records.resource_source_coverage', sourceCoverageOk,
    `contract=${sourcePaths.length};manifest=${declaredSources.length}`)
  const targetUnique = declaredTargets.length === new Set(declaredTargets).size
  check(checks, 'records.resource_items', errors.length === 0 && targetUnique,
    `errors=${errors.slice(0, 30).join(',')};target_unique=${pyBool(targetUnique)}`)
  const actualResourceFiles = new Set<string>()
  for (const directoryName of ['assets', 'templates', 'rules']) {
    const directory = join(expectedTargetRoot, directoryName)
    if (!isDir(directory)) continue
    for (const path of walkFiles(directory)) {
      if (!pathParts(path).includes('__pycache__')) actualResourceFiles.add(pyResolve(path))
    }
  }
  if (isFile(expectedResolver)) actualResourceFiles.add(expectedResolver)
  if (isFile(expectedRenderer)) actualResourceFiles.add(expectedRenderer)
  const localTargetPaths = new Set(
    [...targetPaths].filter(path => isBelow(path, targetResourceRoot)),
  )
  check(checks, 'records.resource_target_coverage',
    setsEqual(actualResourceFiles, localTargetPaths),
    `actual=${actualResourceFiles.size};manifest_local=${localTargetPaths.size}`)
}

/** Read a manifest's delivery closure. */
function manifestDeliveryClosure(manifestPath: string, repositoryRoot: string): Set<string> | null {
  let manifest: unknown
  try {
    manifest = JSON.parse(readText(manifestPath))
  } catch (_error) {
    return null
  }
  if (!isRecord(manifest)) return null
  return resolveClosureValues(getDefault(manifest, 'delivery_closure', null), repositoryRoot)
}

/** Validate that the target closure equals the union of script and resource manifest closures. */
function validateCombinedDeliveryClosure(
  scriptManifestPath: string,
  resourceManifestPath: string,
  contract: JsonRecord | null,
  recordRoot: string,
  checks: ValidationCheck[],
): void {
  const repoRoot = repositoryRoot(contract)
  const target = isRecord(contract) && isRecord(contract.target) ? contract.target : {}
  if (repoRoot === null) {
    check(checks, 'records.combined_delivery_closure', false, 'repository root unavailable')
    return
  }
  const scriptClosure = manifestDeliveryClosure(scriptManifestPath, repoRoot)
  const resourceClosure = manifestDeliveryClosure(resourceManifestPath, repoRoot)
  const targetValues = getDefault(target, 'delivery_closure', null)
  const targetClosure = resolveClosureValues(targetValues, repoRoot)
  const union = scriptClosure !== null && resourceClosure !== null
    ? new Set([...scriptClosure, ...resourceClosure])
    : new Set<string>()
  const exact = scriptClosure !== null
    && resourceClosure !== null
    && targetClosure !== null
    && setsEqual(targetClosure, union)
  const auditRoot = pyResolve(recordRoot)
  const auditDisjoint = [...(targetClosure ?? new Set<string>()), ...union]
    .every(path => !pathsOverlap(path, auditRoot))
  check(
    checks,
    'records.combined_delivery_closure',
    exact && auditDisjoint,
    `target=${pyList([...(targetClosure ?? new Set<string>())].sort())}`
    + `;manifest_union=${pyList([...union].sort())}`
    + `;audit_disjoint=${pyBool(auditDisjoint)}`,
  )
}

/** Validate the target workspace resolver when present (legacy check, not called by validate). */
function validateWorkspaceResolver(
  skillDir: string,
  contract: JsonRecord | null,
  checks: ValidationCheck[],
): void {
  const target = isRecord(contract) && isRecord(contract.target) ? contract.target : {}
  const value = getDefault(target, 'workspace_resolver', null)
  const declared = resolveDeclaredPath(value, repositoryRoot(contract) ?? skillDir)
  const expected = pyResolve(join(skillDir, 'scripts', 'resolve_workspace.py'))
  const pathOk = declared === expected && isFile(expected)
  check(checks, 'target.workspace_resolver', pathOk,
    `declared=${pyStr(declared)};expected=${expected}`)
  if (!pathOk) return
  let text: string
  try {
    text = readText(expected)
  } catch (error) {
    check(checks, 'target.workspace_resolver_contract', false, errorMessage(error))
    return
  }
  const contractMarkers = ['workspace_root', 'project', 'json']
  const missing = contractMarkers.filter(marker => !text.includes(marker))
  check(checks, 'target.workspace_resolver_contract', missing.length === 0,
    `missing=${missing.join(',')}`)
  const moduleDir = dirname(fileURLToPath(import.meta.url))
  const packageRoot = findPackageRoot(moduleDir)
  const resolverAsset = pyResolve(join(packageRoot, 'assets', 'resolve_workspace.py'))
  const identityOk = isFile(resolverAsset)
    && readFileSync(expected).equals(readFileSync(resolverAsset))
  check(checks, 'target.workspace_resolver_identity', identityOk,
    `target=${expected};source_asset=${resolverAsset}`)
  check(checks, 'target.workspace_resolver_cli', false,
    'python interpreter execution is unavailable in the host-tool conversion')
}

/** Run the full migration-package validation. */
function validatePackage(
  cwd: string,
  skillDirRaw: string,
  contractRaw: string,
  legacyCommandRaw: string,
  recordRootRaw: string,
): { passed: boolean; result: JsonRecord } {
  const skillDir = resolveFromCwd(cwd, skillDirRaw)
  const checks: ValidationCheck[] = []
  validateMigrationSkillPackage(checks)
  const skillMd = join(skillDir, 'SKILL.md')
  check(checks, 'skill.directory', isDir(skillDir), skillDir)
  check(checks, 'skill.SKILL.md', isFile(skillMd), skillMd)

  let contractPath: string | null = contractRaw.length > 0
    ? resolveFromCwd(cwd, contractRaw)
    : null
  let bootstrap: unknown = null
  if (contractPath !== null && isFile(contractPath)) {
    try {
      bootstrap = JSON.parse(readText(contractPath))
    } catch (_error) {
      bootstrap = null
    }
  }
  let repoRoot = isRecord(bootstrap) ? repositoryRoot(bootstrap) : null
  if (contractRaw.length > 0 && repoRoot !== null && !pyIsAbsolute(contractRaw)) {
    const anchored = resolveDeclaredPath(contractRaw, repoRoot)
    if (anchored !== null && isFile(anchored)) contractPath = anchored
  }
  const contractData = contractPath !== null ? validateContract(contractPath, checks) : null
  repoRoot = repositoryRoot(contractData)
  if (repoRoot !== null) {
    const roots = isRecord(contractData) ? contractData.roots : {}
    const declaredTarget = resolveDeclaredPath(
      isRecord(roots) ? getDefault(roots, 'target_skill_root', null) : null,
      repoRoot,
    )
    check(checks, 'records.target_skill_root',
      declaredTarget === skillDir,
      `contract=${pyStr(declaredTarget)};actual=${skillDir};repository=${repoRoot}`)
  }

  const byteIdenticalTargets = new Set<string>()
  const slashExemptTargets = new Set<string>()
  const aliasExemptTargets = new Set<string>()
  if (isRecord(contractData)) {
    const aliasList = getDefault(contractData, 'project_binding_alias_exempt', null)
    if (Array.isArray(aliasList)) {
      for (const value of aliasList) {
        const resolvedAlias = resolveDeclaredPath(value, repoRoot)
        if (resolvedAlias !== null) aliasExemptTargets.add(resolvedAlias)
      }
    }
  }
  if (recordRootRaw.length > 0) {
    const manifestDir = pyIsAbsolute(recordRootRaw) || repoRoot === null
      ? resolveFromCwd(cwd, recordRootRaw)
      : pyResolve(join(repoRoot, recordRootRaw))
    for (const manifestName of ['scripts-manifest.json', 'resources-manifest.json']) {
      const manifestPath = join(manifestDir, manifestName)
      if (!isFile(manifestPath)) continue
      let manifestData: unknown
      try {
        manifestData = JSON.parse(readText(manifestPath))
      } catch (_error) {
        continue
      }
      if (!isRecord(manifestData)) continue
      const manifestFiles = getDefault(manifestData, 'files', null)
      const entries = Array.isArray(manifestFiles) ? manifestFiles : []
      for (const item of entries) {
        if (!isRecord(item)) continue
        if (item.slash_exempt === true) {
          const resolved = resolveDeclaredPath(
            'canonical_path' in item ? item.canonical_path : getDefault(item, 'target_path', null),
            repoRoot,
          )
          if (resolved !== null) slashExemptTargets.add(resolved)
        }
        if (item.transformation === 'byte-identical') {
          const sourceDeclared = resolveDeclaredPath(getDefault(item, 'source_path', null), repoRoot)
          const resolved = resolveDeclaredPath(
            'canonical_path' in item ? item.canonical_path : getDefault(item, 'target_path', null),
            repoRoot,
          )
          if (resolved === null) continue
          if (sourceDeclared !== null
            && pyResolve(sourceDeclared) === pyResolve(resolved)
            && !aliasExemptTargets.has(resolved)) {
            continue
          }
          byteIdenticalTargets.add(resolved)
        }
      }
    }
  }

  validateControllerBinding(
    skillDir, contractData, checks,
    byteIdenticalTargets, slashExemptTargets,
  )
  if (isRecord(contractData)) {
    const { raw: adaptationValues } = adaptationEntries(contractData)
    const adaptationIds = new Set<string>()
    if (Array.isArray(adaptationValues)) {
      for (const value of adaptationValues) {
        const id = adaptationId(value)
        if (id !== null) adaptationIds.add(id)
      }
    }
    validateControlPlane(skillMd, contractData, adaptationIds, checks)
  }

  if (isFile(skillMd)) {
    const text = readText(skillMd)
    const fm = frontmatter(text)
    check(checks, 'skill.frontmatter', fm !== null, 'frontmatter present')
    if (fm !== null) {
      const nameMatch = /^\s*name\s*:\s*([^\s]+)\s*$/m.exec(fm)
      const expectedName = basename(skillDir)
      check(checks, 'skill.name',
        nameMatch !== null && nameMatch[1] === expectedName, expectedName)
      check(checks, 'skill.explicit_only',
        hasYamlBool(fm, 'disable-model-invocation', 'true'), 'disable-model-invocation=true')
      check(checks, 'skill.opencode_explicit_only',
        hasYamlBool(fm, 'opencode/autoinvoke', 'false'),
        'metadata.opencode/autoinvoke=false')
    } else {
      check(checks, 'skill.explicit_only', false, 'cannot check without frontmatter')
      check(checks, 'skill.opencode_explicit_only', false, 'cannot check without frontmatter')
    }
  }

  const promptsDir = join(skillDir, 'prompts')
  if (existsSync(promptsDir)) {
    const prompts = globPaths(join(promptsDir, '*.md')).sort()
    const sourceContract = isRecord(contractData) && isRecord(contractData.source)
      ? contractData.source
      : {}
    const promptsRequired = pyTruthy(getDefault(sourceContract, 'agents', null))
    check(checks, 'prompts.nonempty', prompts.length > 0 || !promptsRequired,
      `path=${promptsDir};required=${pyBool(promptsRequired)}`)
    for (const prompt of prompts) {
      const text = readText(prompt)
      if (text.startsWith('---')) {
        const fm = frontmatter(text) ?? ''
        const discovery = ['name', 'description', 'model', 'tools']
          .some(key => new RegExp(`^\\s*${key}\\s*:`, 'm').test(fm))
        check(checks, `prompt.${basename(prompt)}.private`, !discovery,
          'discovery metadata absent')
      }
    }
  }

  const scriptsDir = join(skillDir, 'scripts')
  if (existsSync(scriptsDir)) {
    let scripts: string[] = []
    try {
      scripts = readdirSync(scriptsDir, { withFileTypes: true })
        .filter(entry => entry.isFile() && entry.name !== '__pycache__')
        .map(entry => entry.name)
    } catch (_error) {
      scripts = []
    }
    const targetContract = isRecord(contractData) && isRecord(contractData.target)
      ? contractData.target
      : {}
    const sourceContract = isRecord(contractData) && isRecord(contractData.source)
      ? contractData.source
      : {}
    const sourceScripts = getDefault(sourceContract, 'scripts', null)
    const localRequired = pyTruthy(sourceScripts)
      && getDefault(targetContract, 'distribution_mode', null) === 'standalone'
    check(checks, 'scripts.nonempty', scripts.length > 0 || !localRequired,
      `path=${scriptsDir};local_required=${pyBool(localRequired)}`)
  }

  if (legacyCommandRaw.length > 0) {
    const pathValue = pyIsAbsolute(legacyCommandRaw) || repoRoot === null
      ? resolveFromCwd(cwd, legacyCommandRaw)
      : resolveDeclaredPath(legacyCommandRaw, repoRoot)
    const source = isRecord(contractData) && isRecord(contractData.source)
      ? contractData.source
      : {}
    const baseline = isRecord(source.baseline) ? source.baseline : {}
    const revision = getDefault(baseline, 'revision', null)
    const declaredEntrypoint = repoRoot !== null
      ? resolveDeclaredPath(getDefault(source, 'entrypoint', null), repoRoot)
      : null
    const revisionText = typeof revision === 'string' ? revision : null
    const preserved = repoRoot !== null
      && pathValue !== null
      && isBelow(pathValue, repoRoot)
      && pathValue === declaredEntrypoint
      && sourceBytes(pathValue, repoRoot, revisionText) !== null
    check(
      checks,
      'legacy.command_preserved',
      preserved,
      `path=${pyStr(pathValue)};declared=${pyStr(declaredEntrypoint)};`
      + `working_tree=${pyBool(pathValue !== null && isFile(pathValue))};revision=${pyStr(revision)}`,
    )
  }

  if (recordRootRaw.length > 0) {
    const root = pyIsAbsolute(recordRootRaw) || repoRoot === null
      ? resolveFromCwd(cwd, recordRootRaw)
      : pyResolve(join(repoRoot, recordRootRaw))
    const expectedRoot = expectedRecordRoot(contractData, skillDir)
    check(checks, 'records.root_exact', root === expectedRoot,
      `actual=${root};expected=${pyStr(expectedRoot)}`)
    const recordRepoRoot = expectedRoot !== null
      ? dirname(dirname(dirname(expectedRoot)))
      : null
    check(checks, 'records.root_inside_repository',
      recordRepoRoot !== null && isBelow(root, recordRepoRoot),
      `actual=${root};repository=${pyStr(recordRepoRoot)}`)
    const targetLocalRoot = pyResolve(join(skillDir, 'migration-records'))
    const legacyExists = existsSync(targetLocalRoot)
    check(checks, 'records.target_local_absent',
      root !== targetLocalRoot && !legacyExists,
      `actual=${root};legacy=${targetLocalRoot};legacy_exists=${pyBool(legacyExists)}`)
    const roots = isRecord(contractData) ? contractData.roots : {}
    const declaredRecordRoot = repoRoot !== null
      ? resolveDeclaredPath(
        isRecord(roots) ? getDefault(roots, 'migration_record_root', null) : null,
        repoRoot,
      )
      : null
    check(checks, 'records.contract_record_root',
      declaredRecordRoot === root && root === expectedRoot,
      `contract=${pyStr(declaredRecordRoot)};actual=${root};expected=${pyStr(expectedRoot)}`)
    const expectedContractPath = pyResolve(join(root, 'flow-contract.json'))
    check(checks, 'records.contract_path',
      contractPath === expectedContractPath,
      `contract=${pyStr(contractPath)};expected=${expectedContractPath}`)
    for (const name of [
      'component-map.md', 'flow-contract.json', 'prompt-manifest.json',
      'scripts-manifest.json', 'resources-manifest.json',
      'static-validation.md', 'migration-ledger.md',
    ]) {
      const path = join(root, name)
      let present = false
      if (isFile(path)) {
        try {
          present = statSync(path).size > 0
        } catch (_error) {
          present = false
        }
      }
      check(checks, `records.${name}`, present, path)
    }
    validateAuditMarkdown(root, checks)
    validatePromptManifest(join(root, 'prompt-manifest.json'), contractData, skillDir, root, checks)
    validateScriptManifest(join(root, 'scripts-manifest.json'), contractData, skillDir, root, checks)
    validateResourceManifest(join(root, 'resources-manifest.json'), contractData, skillDir, root, checks)
    validateCombinedDeliveryClosure(
      join(root, 'scripts-manifest.json'),
      join(root, 'resources-manifest.json'),
      contractData,
      root,
      checks,
    )
  }

  const passed = checks.every(item => item.passed)
  return {
    passed,
    result: {
      schema: 'yxspec-migration-validation/v2',
      skill_dir: skillDir,
      passed,
      checks,
    },
  }
}

/** Model-facing description of the migration package validator. */
export const description = 'Validate a migrated YXSpec controller-skill package: contract, controller '
  + 'bindings, audit-token hygiene, prompt/script/resource manifests, delivery closures, and record layout.'

/** Operation parameters mirroring the original `validate-migration-package.py` CLI flags. */
export const parameters = {
  skillDir: {
    type: 'string',
    required: true,
    description: 'Migrated controller-skill directory to validate.',
  },
  contract: {
    type: 'string',
    required: true,
    description: 'Filled flow-contract.json path.',
  },
  legacyCommand: {
    type: 'string',
    required: true,
    description: 'Old command or equivalent entrypoint that must remain present.',
  },
  recordRoot: {
    type: 'string',
    required: true,
    description: 'Repository-level .agents/migration-records/<target-skill-name> directory.',
  },
  json: {
    type: 'boolean',
    description: 'Emit machine-readable JSON instead of PASS/FAIL lines.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Validate a migrated package and print PASS/FAIL lines or JSON.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed report, and structured validation result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  try {
    const outcome = validatePackage(
      ctx.cwd,
      args.skillDir,
      args.contract,
      args.legacyCommand,
      args.recordRoot,
    )
    const checks = outcome.result.checks
    let output: string
    if (args.json === true) {
      output = JSON.stringify(outcome.result, null, 2)
    } else {
      const lines: string[] = []
      if (Array.isArray(checks)) {
        for (const item of checks) {
          if (!isRecord(item)) continue
          lines.push(`${item.passed === true ? 'PASS' : 'FAIL'} ${pyStr(item.name)}: ${pyStr(item.detail)}`)
        }
      }
      lines.push(`RESULT: ${outcome.passed ? 'PASS' : 'FAIL'}`)
      output = lines.join('\n')
    }
    return {
      exitCode: outcome.passed ? 0 : 1,
      output,
      data: outcome.result,
    }
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}

void validateWorkspaceResolver
