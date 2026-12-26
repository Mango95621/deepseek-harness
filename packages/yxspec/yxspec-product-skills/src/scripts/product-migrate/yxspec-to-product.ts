/**
 * Migrate `project/config/yxspec.json` (yxspec-config/v1) to
 * `project/product/product.yaml` (yxspec-product/v2), copy anchor templates,
 * and report unmapped keys and warnings without modifying the source config.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/product-migrate/yxspec-to-product
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { dump, safeLoad } from '../review/fm-yaml.ts'
import type { YamlValue } from '../review/fm-yaml.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

const SCHEMA_OUT = 'yxspec-product/v2'
const DEFAULT_CONFIG_REL = 'project/config/yxspec.json'
const DEFAULT_ANCHOR_SRC_REL = 'project/config/anchor-templates'
const ANCHOR_DST_REL = 'project/product/anchor-templates'
const PRODUCT_YAML_REL = 'project/product/product.yaml'
const LEGACY_DIR_TOKEN = 'config/anchor-templates'
const NEW_DIR_TOKEN = 'product/anchor-templates'

const CONSUMED_TOP = new Set([
  'schema',
  'spec_id',
  'naming_version',
  'anchor_template',
  'anchor_template_dir',
  'product_scope',
  'clarify_partitions',
  'residue_tokens',
])
const SCOPE_CONSUMED = new Set(['product', 'in_scope', 'out_of_scope'])

const PLAIN_SAFE_RE = /^[A-Za-z0-9_][A-Za-z0-9_.\-/]*$/u

const DEFAULT_CLQ_BODY = `clq_priority_rules:
  version: 1

  # ⚠ 迁移桩：旧 yxspec.json 无 clarify_partitions 节 → 空表降级。分区语义见上方注释；
  # 产品维护人按本产品 project/inputs/raw/ 实际分区组织重写本节：
  #   customer_partitions（顶层目录名精确匹配）/ audience_rules（全路径子串→受众）/
  #   interface_partitions / safety_partitions / requirement_partitions
  customer_partitions: []
  audience_rules: []
  interface_partitions: []
  safety_partitions: []
  requirement_partitions: []
`

/** Fatal migration error corresponding to Python `SystemExit(message)`. */
class FatalError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FatalError'
  }
}

/** Whether a value is a plain JSON object record. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Python-style truthiness. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/** Python `str()` for scalar values. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (Array.isArray(value)) return `[${value.map(item => pyStr(item)).join(', ')}]`
  if (isRecord(value)) {
    return `{${Object.entries(value).map(([key, item]) => `${pyStr(key)}: ${pyStr(item)}`).join(', ')}}`
  }
  if (typeof value === 'object') return JSON.stringify(value)
  return ''
}

/** Python-style repr used in read-back warnings. */
function pyRepr(value: unknown): string {
  if (typeof value === 'string') {
    const escaped = value
      .replaceAll('\\', '\\\\')
      .replaceAll('\n', '\\n')
      .replaceAll('\r', '\\r')
      .replaceAll('\t', '\\t')
    if (escaped.includes("'") && !escaped.includes('"')) return `"${escaped}"`
    return `'${escaped.replaceAll("'", "\\'")}'`
  }
  return pyStr(value)
}

/** Python-style list repr for diagnostics. */
function pyListRepr(items: readonly unknown[]): string {
  const quote = (value: unknown): string => {
    if (typeof value !== 'string') return pyStr(value)
    const escaped = value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")
    return `'${escaped}'`
  }
  return `[${items.map(quote).join(', ')}]`
}

/** Compact JSON with Python's default separators. */
function pyJsonCompact(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number') return String(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (Array.isArray(value)) return `[${value.map(pyJsonCompact).join(', ')}]`
  if (isRecord(value)) {
    const entries = Object.entries(value).filter(([, entry]) => entry !== undefined)
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}: ${pyJsonCompact(entry)}`).join(', ')}}`
  }
  return 'null'
}

/** Normalize path separators to POSIX. */
function toPosix(path: string): string {
  return path.replaceAll('\\', '/')
}

/** Error message text. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Convert unknown JSON data into supported YAML values for dumping. */
function toYamlValue(value: unknown): YamlValue {
  if (value === null || value === undefined) return null
  if (typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(item => toYamlValue(item))
  if (isRecord(value)) {
    const record: Record<string, YamlValue> = {}
    for (const [key, item] of Object.entries(value)) record[key] = toYamlValue(item)
    return record
  }
  if (typeof value === 'symbol') return value.description ?? ''
  return ''
}

/**
 * Serialize a scalar for the product template.
 * @param value - scalar string.
 * @returns plain or JSON double-quoted YAML scalar.
 */
export function yamlScalar(value: string): string {
  if (PLAIN_SAFE_RE.test(value)) return value
  return JSON.stringify(value)
}

/**
 * Find the workspace root by walking upward for a `project/` directory.
 * @param start - starting path.
 * @returns resolved root candidate.
 */
export function findRepoRoot(start: string): string {
  let cur = resolve(start)
  while (true) {
    if (existsSync(join(cur, 'project'))) {
      try {
        if (statSync(join(cur, 'project')).isDirectory()) return cur
      } catch (_error) {
        // Unreadable project path keeps walking upward.
      }
    }
    const parent = dirname(cur)
    if (parent === cur) return resolve(start)
    cur = parent
  }
}

/**
 * Rewrite a legacy anchor template path to the product directory layout.
 * @param val - source anchor_template value.
 * @returns rewritten path.
 */
export function rewriteAnchorPath(val: string): string {
  const v = val.replaceAll('\\', '/').trim()
  if (v.includes(LEGACY_DIR_TOKEN)) return v.replaceAll(LEGACY_DIR_TOKEN, NEW_DIR_TOKEN)
  if (!v.includes('/')) return `project/${NEW_DIR_TOKEN}/${v}`
  if (v.startsWith('anchor-templates/')) return `project/${v}`
  return v
}

/**
 * Build the `clq_priority_rules` section body.
 * @param cfg - parsed yxspec.json config.
 * @param warnings - warning accumulator.
 * @returns YAML section body.
 */
export function buildClqBody(cfg: JsonRecord, warnings: string[]): string {
  const src = cfg.clarify_partitions
  if (!isRecord(src) || Object.keys(src).length === 0) return DEFAULT_CLQ_BODY
  void warnings
  const merged: Record<string, YamlValue> = { version: 1 }
  for (const [key, value] of Object.entries(src)) merged[key] = toYamlValue(value)
  const dumped = dump(merged, true, false, false)
  const indented = dumped
    .replace(/\n+$/u, '')
    .split('\n')
    .map(line => (line.trim() !== '' ? `  ${line}` : line))
    .join('\n')
  return 'clq_priority_rules:\n  # 由 yxspec.json clarify_partitions 节自动迁入（/yxspec-product-migrate）\n'
    + indented
}

/**
 * Render the product template with scalar and list substitutions.
 * @param tplText - template text.
 * @param values - placeholder to scalar replacements.
 * @param listItems - list placeholder markers to item lists.
 * @param clqBody - clq_priority_rules section body.
 * @returns rendered YAML text.
 */
export function render(
  tplText: string,
  values: Readonly<Record<string, string>>,
  listItems: Readonly<Record<string, readonly string[]>>,
  clqBody: string,
): string {
  const out: string[] = []
  for (const line of tplText.split('\n')) {
    const st = line.trim()
    if (st === '{{IN_SCOPE_ITEMS}}' || st === '{{OUT_SCOPE_ITEMS}}') {
      const items = listItems[st] ?? []
      if (items.length > 0) {
        out.push(...items.map(item => `    - ${yamlScalar(pyStr(item))}`))
      } else {
        const prev = out.length > 0 ? (out[out.length - 1] ?? '').trimEnd() : ''
        const match = /^(\s*(?:in_scope|out_of_scope):)$/u.exec(prev)
        if (match === null) {
          throw new FatalError('[FATAL] 模板结构错误：列表标记前一行不是 in_scope:/out_of_scope:')
        }
        out[out.length - 1] = `${match[1] ?? ''} []`
      }
      continue
    }
    if (st === '{{CLQ_RULES_BODY}}') {
      out.push(...clqBody.replace(/\n+$/u, '').split('\n'))
      continue
    }
    let rendered = line
    for (const [marker, val] of Object.entries(values)) {
      rendered = rendered.replaceAll(marker, () => val)
    }
    out.push(rendered)
  }
  let text = out.join('\n')
  if (!text.endsWith('\n')) text += '\n'
  const leftover = new Set<string>()
  for (const match of text.matchAll(/\{\{[A-Z][A-Z_]*\}\}/gu)) leftover.add(match[0])
  if (leftover.size > 0) {
    throw new FatalError(`[FATAL] 模板标记未填充：${pyListRepr([...leftover].sort())}`)
  }
  return text
}

/** Recursively collect files under a directory. */
function collectFiles(rootDir: string, out: string[]): void {
  let entries
  try {
    entries = readdirSync(rootDir, { withFileTypes: true })
  } catch (_error) {
    return
  }
  for (const entry of entries) {
    const full = join(rootDir, entry.name)
    if (entry.isDirectory()) collectFiles(full, out)
    else if (entry.isFile()) out.push(full)
  }
}

/**
 * Copy anchor template files from source to target directory, reporting diffs
 * without deleting target-only files.
 * @param srcDir - source directory (absolute).
 * @param dstDir - target directory (absolute).
 * @param dry - preview only when true.
 * @param report - report line accumulator.
 * @param warnings - warning accumulator.
 */
export function copyAnchorTemplates(
  srcDir: string,
  dstDir: string,
  dry: boolean,
  report: string[],
  warnings: string[],
): void {
  let srcIsDir = false
  try {
    srcIsDir = statSync(srcDir).isDirectory()
  } catch (_error) {
    srcIsDir = false
  }
  if (!srcIsDir) {
    warnings.push(`锚点模板源目录缺失，跳过复制（目标目录现状保持）：${toPosix(srcDir)}`)
    return
  }
  const srcFiles: string[] = []
  collectFiles(srcDir, srcFiles)
  srcFiles.sort()
  const srcRels = new Set(srcFiles.map(file => toPosix(relative(srcDir, file))))
  const dstFiles = new Set<string>()
  let dstIsDir = false
  try {
    dstIsDir = statSync(dstDir).isDirectory()
  } catch (_error) {
    dstIsDir = false
  }
  if (dstIsDir) {
    const collected: string[] = []
    collectFiles(dstDir, collected)
    for (const file of collected) dstFiles.add(toPosix(relative(dstDir, file)))
  }
  for (const file of srcFiles) {
    const rel = toPosix(relative(srcDir, file))
    const tgt = join(dstDir, rel)
    const tgtExists = existsSync(tgt)
    if (tgtExists && readFileSync(tgt).equals(readFileSync(file))) {
      report.push(`[SAME]           ${rel}`)
      continue
    }
    const tag = tgtExists ? '[OVERWRITE-DIFF]' : '[NEW]'
    const oldSize = tgtExists ? statSync(tgt).size : 0
    if (!dry) {
      mkdirSync(dirname(tgt), { recursive: true })
      copyFileSync(file, tgt)
    }
    const tail = tgtExists
      ? `（覆盖 ${oldSize}B → ${statSync(file).size}B）`
      : `（${statSync(file).size}B）`
    report.push(`${tag} ${rel} ${tail}`)
  }
  const extras = [...dstFiles].filter(rel => !srcRels.has(rel)).sort()
  for (const rel of extras) {
    report.push(`[EXTRA-KEPT]     ${rel}（目标独有，未删除——请人工核对是否废弃）`)
  }
}

/**
 * Create a non-colliding backup of an existing product.yaml.
 * @param existing - existing product.yaml path.
 * @returns backup file name.
 */
export function makeBackup(existing: string): string {
  const match = /^spec_id:\s*(\S+)/mu.exec(readFileSync(existing, 'utf8'))
  const sid = match !== null && match[1] !== undefined
    ? match[1].replace(/[^A-Za-z0-9_.\-]/gu, '_')
    : 'unknown'
  let bak = join(dirname(existing), `product.yaml.bak-${sid}`)
  let index = 1
  while (existsSync(bak)) {
    bak = join(dirname(existing), `product.yaml.bak-${sid}-${index}`)
    index += 1
  }
  copyFileSync(existing, bak)
  return basename(bak)
}

/** Length of a Python sequence-like value. */
function pyLength(value: unknown): number {
  if (Array.isArray(value)) return value.length
  if (typeof value === 'string') return value.length
  if (isRecord(value)) return Object.keys(value).length
  return 0
}

/**
 * Re-read the written product.yaml and append structural warnings.
 * @param text - rendered product YAML.
 * @param specId - expected spec id.
 * @param nIn - expected in-scope count.
 * @param nOut - expected out-of-scope count.
 * @param warnings - warning accumulator.
 */
export function validateWritten(
  text: string,
  specId: string,
  nIn: number,
  nOut: number,
  warnings: string[],
): void {
  const data = safeLoad(text)
  if (!isRecord(data) || data.schema !== SCHEMA_OUT) {
    warnings.push('回读校验：schema 不符合 yxspec-product/v2')
    return
  }
  if (data.spec_id !== specId) {
    warnings.push(`回读校验：spec_id 不一致（${pyRepr(data.spec_id)} != ${pyRepr(specId)}）`)
  }
  const scope = isRecord(data.product_scope) ? data.product_scope : {}
  const gotIn = pyLength(scope.in_scope)
  const gotOut = pyLength(scope.out_of_scope)
  if (gotIn !== nIn || gotOut !== nOut) {
    warnings.push(`回读校验：范围条数不一致（in ${gotIn}/${nIn}，out ${gotOut}/${nOut}）`)
  }
}

const SOURCE_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../../..')

/** Resolve the product template from workspace candidates. */
function resolveProductTemplate(cwd: string): string {
  const rels = [
    'project/traceability/mounts/templates/product-template.yaml',
    '.agents/skills/yxspec-product-migrate/templates/product-template.yaml',
    '.claude/skills/yxspec-product-migrate/templates/product-template.yaml',
    'yxspec-skills/yxspec/yxspec-product-migrate/templates/product-template.yaml',
  ]
  for (const rel of rels) {
    const candidate = resolve(cwd, rel)
    if (existsSync(candidate)) return candidate
  }
  const sourceCandidate = resolve(
    SOURCE_REPO_ROOT,
    'yxspec-skills/yxspec/yxspec-product-migrate/templates/product-template.yaml',
  )
  if (existsSync(sourceCandidate)) return sourceCandidate
  return resolve(cwd, rels[1] ?? rels[rels.length - 1] ?? 'product-template.yaml')
}

/** Join a root and path like Python `Path / path` (absolute path wins). */
function rootJoin(root: string, path: string): string {
  return isAbsolute(path) ? path : join(root, path)
}

/** Normalize a relative source path for joining. */
function sourcePath(args: Args, cfg: JsonRecord): string {
  let selected = args.anchorSrc ?? ''
  if (selected === '') {
    selected = pyTruthy(cfg.anchor_template_dir)
      ? pyStr(cfg.anchor_template_dir)
      : DEFAULT_ANCHOR_SRC_REL
  }
  return selected.replaceAll('\\', '/')
}

/**
 * Run the yxspec.json to product.yaml migration.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and printed summary/errors.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  try {
    const start = args.root !== undefined && args.root !== ''
      ? resolve(ctx.cwd, args.root)
      : ctx.cwd
    const root = findRepoRoot(start)
    const warnings: string[] = []
    const report: string[] = []
    const configArg = args.config ?? DEFAULT_CONFIG_REL
    const configPath = rootJoin(root, configArg)
    if (!existsSync(configPath) || !statSync(configPath).isFile()) {
      return { exitCode: 1, output: `[FATAL] 源配置缺失：${toPosix(configPath)}` }
    }
    let cfgRaw: unknown
    try {
      cfgRaw = JSON.parse(readFileSync(configPath, 'utf8'))
    } catch (error) {
      return {
        exitCode: 1,
        output: `[FATAL] 源配置不可读/不可解析：${toPosix(configPath)}（${errorMessage(error)}）`,
      }
    }
    if (!isRecord(cfgRaw)) {
      return { exitCode: 1, output: '[FATAL] 源配置顶层不是对象' }
    }
    const cfg = cfgRaw

    const specId = cfg.spec_id
    const scope = isRecord(cfg.product_scope) ? cfg.product_scope : {}
    const missing: string[] = []
    if (!pyTruthy(specId)) missing.push('spec_id')
    if (!pyTruthy(scope.product)) missing.push('product_scope.product')
    if (missing.length > 0) {
      return {
        exitCode: 1,
        output: `[FATAL] yxspec.json 必填键缺失：${pyListRepr(missing)}（迁移中止——身份键不允许空值降级）`,
      }
    }

    const rawIn = pyTruthy(scope.in_scope) ? scope.in_scope : []
    const rawOut = pyTruthy(scope.out_of_scope) ? scope.out_of_scope : []
    for (const [name, value] of [['in_scope', rawIn], ['out_of_scope', rawOut]] as const) {
      if (!Array.isArray(value)) warnings.push(`product_scope.${name} 不是列表——按 [] 处理`)
    }
    const inScope = Array.isArray(rawIn)
      ? rawIn.filter(item => pyTruthy(item)).map(item => pyStr(item))
      : []
    const outScope = Array.isArray(rawOut)
      ? rawOut.filter(item => pyTruthy(item)).map(item => pyStr(item))
      : []

    const anchorRaw = pyTruthy(cfg.anchor_template) ? pyStr(cfg.anchor_template) : ''
    const anchorNew = anchorRaw !== '' ? rewriteAnchorPath(anchorRaw) : ''
    if (anchorRaw === '') {
      warnings.push('yxspec.json 无 anchor_template 键——overrides.product.anchor_template 置空（PRD 链会 rc=1 ANCHOR_TEMPLATE_UNSET）')
    }

    const residueRaw = cfg.residue_tokens
    const residueItems: unknown[] = Array.isArray(residueRaw)
      ? residueRaw
      : (typeof residueRaw === 'string' ? Array.from(residueRaw) : (isRecord(residueRaw) ? Object.keys(residueRaw) : []))
    const residue = residueItems.filter(item => pyTruthy(item)).map(item => pyStr(item))

    const templatePath = resolveProductTemplate(ctx.cwd)
    let templateExists = false
    try {
      templateExists = statSync(templatePath).isFile()
    } catch (_error) {
      templateExists = false
    }
    if (!templateExists) {
      return { exitCode: 1, output: `[FATAL] 模板缺失：${toPosix(templatePath)}` }
    }
    const values: Record<string, string> = {
      '{{SPEC_ID}}': yamlScalar(pyStr(specId)),
      '{{NAMING_VERSION}}': yamlScalar(
        pyTruthy(cfg.naming_version) ? pyStr(cfg.naming_version) : 'lowercase-paths/v1',
      ),
      '{{RESIDUE_TOKENS}}': pyJsonCompact(residue),
      '{{PRODUCT_DESC}}': yamlScalar(pyStr(scope.product)),
      '{{ANCHOR_TEMPLATE}}': anchorNew !== '' ? yamlScalar(anchorNew) : '""',
    }
    const listItems: Record<string, readonly string[]> = {
      '{{IN_SCOPE_ITEMS}}': inScope,
      '{{OUT_SCOPE_ITEMS}}': outScope,
    }
    const content = render(readFileSync(templatePath, 'utf8'), values, listItems, buildClqBody(cfg, warnings))

    const productYaml = rootJoin(root, PRODUCT_YAML_REL)
    const dstDir = rootJoin(root, ANCHOR_DST_REL)
    const srcDir = rootJoin(root, sourcePath(args, cfg))

    copyAnchorTemplates(srcDir, dstDir, args.dryRun === true, report, warnings)

    let action = '新建'
    let bakName: string | null = null
    if (existsSync(productYaml)) {
      const existing = readFileSync(productYaml, 'utf8').replaceAll('\r\n', '\n')
      if (existing === content) {
        action = '无变化（幂等重跑）'
      } else {
        action = '覆盖'
        if (args.backup === true && args.dryRun !== true) bakName = makeBackup(productYaml)
      }
    }
    if (args.dryRun !== true) {
      mkdirSync(dirname(productYaml), { recursive: true })
      writeFileSync(productYaml, content, 'utf8')
    }

    if (anchorNew !== '') {
      const anchorAbs = rootJoin(root, anchorNew)
      let anchorIsFile = false
      try {
        anchorIsFile = statSync(anchorAbs).isFile()
      } catch (_error) {
        anchorIsFile = false
      }
      if (!anchorIsFile) {
        warnings.push(`重写后的 anchor_template 指向的文件不存在：${anchorNew}（模板缺失或仍在旧目录——请补模板后重跑）`)
      }
    }

    validateWritten(content, pyStr(specId), inScope.length, outScope.length, warnings)

    const lines: string[] = []
    lines.push('='.repeat(62))
    lines.push(
      `product.yaml : ${toPosix(productYaml)}（${action}${bakName !== null ? `，备份 ${bakName}` : ''}）`,
    )
    lines.push(`spec_id      : ${pyStr(specId)}`)
    lines.push(`范围条目     : in_scope ${inScope.length} 条 / out_of_scope ${outScope.length} 条`)
    lines.push(`anchor_template: ${anchorRaw !== '' ? anchorRaw : '（无）'}`)
    lines.push(`           →  ${anchorNew !== '' ? anchorNew : '（空）'}`)
    lines.push(
      residue.length > 0
        ? `residue_tokens: ${residue.length} 项`
        : 'residue_tokens: 空桩（TODO：产品维护人补填）',
    )
    const clqMigrated = isRecord(cfg.clarify_partitions) && Object.keys(cfg.clarify_partitions).length > 0
    lines.push(`clq_priority_rules: ${clqMigrated ? '迁入 clarify_partitions' : '空桩（TODO：按 raw 分区重写）'}`)
    if (report.length > 0) {
      lines.push('-'.repeat(62))
      lines.push(`锚点模板复制（src=${toPosix(srcDir)}）：`)
      for (const line of report) lines.push(`  ${line}`)
    }
    const unmappedTop = Object.keys(cfg).filter(key => !CONSUMED_TOP.has(key)).sort()
    const unmappedScope = Object.keys(scope).filter(key => !SCOPE_CONSUMED.has(key)).sort()
    lines.push('-'.repeat(62))
    lines.push('未迁移键（留驻 yxspec.json，未被本工具消费——如需迁入 overrides.product 请人工评估）：')
    lines.push(`  顶层       : ${unmappedTop.length > 0 ? unmappedTop.join(', ') : '（无）'}`)
    lines.push(`  product_scope 内: ${unmappedScope.length > 0 ? unmappedScope.join(', ') : '（无）'}`)
    if (warnings.length > 0) {
      lines.push('-'.repeat(62))
      lines.push('告警：')
      for (const warning of warnings) lines.push(`  ⚠ ${warning}`)
    }
    lines.push('='.repeat(62))
    lines.push(`源 yxspec.json 未删除未修改。${args.dryRun === true ? '（DRY-RUN：以上均未落盘）' : ''}`)
    return { exitCode: 0, output: lines.join('\n') }
  } catch (error) {
    if (error instanceof FatalError) return { exitCode: 1, output: error.message }
    return { exitCode: 1, output: errorMessage(error) }
  }
}

/** Model-facing description of the product configuration migrator. */
export const description = 'yxspec.json → product.yaml 迁移转换器（/yxspec-product-migrate）'

/** Operation parameters mirroring the original `yxspec_to_product.py` CLI flags. */
export const parameters = {
  root: {
    type: 'string',
    description: '工作区根（缺省自 cwd 上溯找含 project/ 的目录）。',
  },
  config: {
    type: 'string',
    default: DEFAULT_CONFIG_REL,
    description: '源配置相对路径（缺省 project/config/yxspec.json）。',
  },
  anchorSrc: {
    type: 'string',
    description: '锚点模板源目录相对路径（缺省取 yxspec.json anchor_template_dir 或默认）。',
  },
  dryRun: {
    type: 'boolean',
    description: '只预览不落盘（不写 product.yaml、不复制模板）。',
  },
  backup: {
    type: 'boolean',
    description: '覆盖已存在的 product.yaml 前先备份为 product.yaml.bak-<旧spec_id>。',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>
