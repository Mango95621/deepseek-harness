/**
 * PRD analysis pipeline project-configuration loading and validation.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/prd-analysis/config
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  asArray,
  isRecord,
  normalizePath,
  pyStr,
  pyTruthy,
  readUtf8,
  type JsonRecord,
} from './py-compat.ts'
import { loadYaml } from './yaml-io.ts'

/** Path to the project constitution file, relative to the workspace root. */
export const YXSPEC_JSON = 'project/config/yxspec.json'

/** Stage prefix for the PRD spec id. */
export const STAGE_PREFIX = 'prd'

/** Package root directory (three levels above this module directory). */
export const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

/** Default anchor template directory token. */
export const DEFAULT_ANCHOR_TEMPLATES = '@pkg/templates/anchor-templates'

/** Default source catalog path token. */
export const DEFAULT_SOURCE_CATALOG = '@pkg/rules/source-catalog.yaml'

/** Default parse summary path. */
export const DEFAULT_PARSE_SUMMARY = 'project/inputs/parse-summary.md'

/** Default parsed directory. */
export const DEFAULT_PARSED_DIR = 'project/inputs/parsed'

/** Default extracted directory. */
export const DEFAULT_EXTRACTED_DIR = 'project/inputs/extracted/prd'

/** Default specs directory. */
export const DEFAULT_SPECS_DIR = 'project/specs/prd'

/** Default pipeline config path. */
export const DEFAULT_CONFIG_PATH = 'project/inputs/clarify/prd/prd-pipeline-config.yaml'

const MODEL_PROFILES: Record<string, { max_lines_per_batch: number; concurrency: number }> = {
  deepseek: { max_lines_per_batch: 1500, concurrency: 7 },
  glm: { max_lines_per_batch: 550, concurrency: 4 },
  claude: { max_lines_per_batch: 1200, concurrency: 7 },
  weak: { max_lines_per_batch: 300, concurrency: 4 },
}

/**
 * Resolve `@pkg/` tokens to package-internal absolute paths.
 * @param v - value to resolve.
 * @returns resolved value; non-`@pkg/` values are returned unchanged.
 */
export function resolvePath(v: unknown): unknown {
  if (typeof v === 'string' && v.startsWith('@pkg/')) {
    return resolve(PKG_ROOT, v.slice('@pkg/'.length))
  }
  return v
}

/**
 * Recursively resolve `@pkg/` tokens inside a JSON-like structure.
 * @param obj - object, array, or scalar.
 * @returns structure with resolved path tokens.
 */
export function resolvePkgPaths(obj: unknown): unknown {
  if (Array.isArray(obj)) return obj.map(item => resolvePkgPaths(item))
  if (isRecord(obj)) {
    const out: JsonRecord = {}
    for (const [k, v] of Object.entries(obj)) out[k] = resolvePkgPaths(v)
    return out
  }
  return resolvePath(obj)
}

function readYxspec(cwd: string): JsonRecord {
  const content = readFileSync(join(cwd, YXSPEC_JSON), 'utf8')
  const parsed: unknown = JSON.parse(content)
  return isRecord(parsed) ? parsed : {}
}

function projectSpecId(data: JsonRecord): string {
  const raw = Object.hasOwn(data, 'spec_id') ? pyStr(data.spec_id) : ''
  return raw.trim().toLowerCase()
}

/**
 * Derive the stage spec id (`prd-{project_id}`) from `project/config/yxspec.json`.
 * @param cwd - workspace root.
 * @returns derived spec id.
 */
export function deriveSpecId(cwd = '.'): string {
  const xpath = join(cwd, YXSPEC_JSON)
  if (!existsSync(xpath)) {
    throw new Error(`宪法文件缺失：${YXSPEC_JSON} — 请先执行 yxspec-init（init 阶段 skill）`)
  }
  const data = readYxspec(cwd)
  const projectIdValue = projectSpecId(data)
  if (!projectIdValue) throw new Error(`${YXSPEC_JSON} 中 spec_id 为空，请设置项目标识`)
  return `${STAGE_PREFIX}-${projectIdValue}`
}

/**
 * Read the raw project id from `project/config/yxspec.json`.
 * @param cwd - workspace root.
 * @returns project id without stage prefix.
 */
export function projectId(cwd = '.'): string {
  const xpath = join(cwd, YXSPEC_JSON)
  if (!existsSync(xpath)) throw new Error(`宪法文件缺失：${YXSPEC_JSON}`)
  const data = readYxspec(cwd)
  const pid = projectSpecId(data)
  if (!pid) throw new Error(`${YXSPEC_JSON} 中 spec_id 为空`)
  return pid
}

function setDefault(obj: JsonRecord, key: string, value: unknown): void {
  if (!Object.hasOwn(obj, key)) obj[key] = value
}

function ensureRecord(obj: JsonRecord, key: string): JsonRecord {
  const existing = obj[key]
  if (isRecord(existing)) return existing
  if (!Object.hasOwn(obj, key) || existing === null || existing === undefined) {
    const created: JsonRecord = {}
    obj[key] = created
    return created
  }
  throw new TypeError(`配置段 ${key} 不是映射对象`)
}

/**
 * Load and validate the pipeline configuration YAML with defaults applied.
 * @param configPath - config path (relative to `cwd`); null uses the default path.
 * @param cwd - workspace root.
 * @returns configuration dictionary with derived `_spec_id`, `_project_id`, and defaults.
 */
export function loadConfig(configPath: string | null = null, cwd = '.'): JsonRecord {
  const givenPath = configPath || DEFAULT_CONFIG_PATH
  const path = resolve(cwd, givenPath)
  if (!existsSync(path)) {
    const pipe = join(dirname(fileURLToPath(import.meta.url)), 'pipeline.py')
    let pipeDisp: string
    const rel = relative(cwd, pipe)
    if (rel && !rel.startsWith('..') && !/^[A-Za-z]:/.test(rel)) {
      pipeDisp = normalizePath(rel)
    } else {
      pipeDisp = normalizePath(pipe)
    }
    throw new Error(
      `配置文件不存在：${givenPath}\n`
      + '该文件为自动生成产物（Step 0.5 gen-config），请先执行：\n'
      + `  python3 ${pipeDisp} gen-config --write\n`
      + '来源：config.base.yaml 框架基线 ⊕ project/config/yxspec.json 项目身份'
      + ' ⊕ 约定探测 ⊕ 项目覆盖层',
    )
  }
  const parsedConfig = loadYaml(readUtf8(path))
  const cfg: JsonRecord = isRecord(parsedConfig) ? parsedConfig : {}

  cfg._spec_id = deriveSpecId(cwd)
  cfg._project_id = projectId(cwd)
  cfg._config_dir = dirname(givenPath)

  setDefault(cfg, 'anchor_templates', DEFAULT_ANCHOR_TEMPLATES)
  setDefault(cfg, 'source_catalog', DEFAULT_SOURCE_CATALOG)
  cfg.anchor_templates = resolvePath(cfg.anchor_templates)
  cfg.source_catalog = resolvePath(cfg.source_catalog)
  setDefault(cfg, 'parse_summary', DEFAULT_PARSE_SUMMARY)
  setDefault(cfg, 'parsed_dir', DEFAULT_PARSED_DIR)
  setDefault(cfg, 'extracted_dir', DEFAULT_EXTRACTED_DIR)
  setDefault(cfg, 'specs_dir', DEFAULT_SPECS_DIR)
  setDefault(cfg, 'product_type', '')

  try {
    const yx = readYxspec(cwd)
    cfg._product_scope = pyTruthy(yx.product_scope) ? yx.product_scope : {}
  } catch (_error) {
    // Missing or malformed constitution files leave product scope empty.
    cfg._product_scope = {}
  }

  setDefault(cfg, 'ambiguity_overlay', [])
  setDefault(cfg, 'priority_rules', [])
  setDefault(cfg, 'prd_baseline', '')

  const extract = ensureRecord(cfg, 'extract')
  setDefault(extract, 'max_lines_per_batch', 1500)
  setDefault(extract, 'model', '')
  setDefault(extract, 'model_overrides', {})
  const mdl = pyStr(extract.model ?? '').trim().toLowerCase()
  const ov = pyTruthy(extract.model_overrides) ? extract.model_overrides : {}
  if (mdl && isRecord(ov) && Object.hasOwn(ov, mdl)) {
    extract.max_lines_per_batch = ov[mdl]
  }
  setDefault(extract, 'concurrency', 7)
  const profile = MODEL_PROFILES[mdl]
  if (profile !== undefined) {
    if (extract.max_lines_per_batch === 1500) extract.max_lines_per_batch = profile.max_lines_per_batch
    if (extract.concurrency === 7) extract.concurrency = profile.concurrency
  }

  const generate = ensureRecord(cfg, 'generate')
  setDefault(generate, 'block_count', 4)
  setDefault(generate, 'concurrency', 4)

  const merge = ensureRecord(cfg, 'merge')
  setDefault(merge, 'conflict_tolerance', null)

  const domainFilter = ensureRecord(cfg, 'domain_filter')
  setDefault(domainFilter, 'include', [])
  setDefault(domainFilter, 'exclude', [])
  setDefault(domainFilter, 'note', 'include 为空时默认加载锚点模板全部类别')

  const domainJudge = ensureRecord(cfg, 'domain_judge')
  setDefault(domainJudge, 'batch_size', 20)
  setDefault(domainJudge, 'confidence_threshold', 0.70)
  setDefault(domainJudge, 'results_dir', '')
  setDefault(domainJudge, 'whitelist_overlay', [])

  const qualityGates = ensureRecord(cfg, 'quality_gates')
  setDefault(qualityGates, 'gq5_weights', {
    CMP: 0.20, VER: 0.20, CON: 0.20, TRC: 0.20, CLR: 0.15, PRI: 0.05,
  })
  setDefault(qualityGates, 'gq5_pass_threshold', 75)
  setDefault(qualityGates, 'keywords_min', 5)
  setDefault(qualityGates, 'unconsumed_clq_fail', true)

  return cfg
}

/**
 * Resolve a base path plus overlay paths into an ordered list.
 * @param cfg - loaded configuration.
 * @param baseKey - key holding the base path.
 * @param overlayKey - key holding overlay paths.
 * @returns non-empty path sequence.
 */
export function resolveOverlayPaths(cfg: JsonRecord, baseKey: string, overlayKey: string): string[] {
  const base = pyStr(cfg[baseKey] ?? '')
  const overlays = asArray(cfg[overlayKey]).filter(p => pyTruthy(p)).map(p => pyStr(p))
  return [...(base ? [base] : []), ...overlays]
}

/**
 * Resolve `product_type` as the single mandatory product-form decision.
 * @param cfg - loaded configuration.
 * @returns resolved product type.
 */
export function resolveProductType(cfg: JsonRecord | null | undefined): string {
  const pt = pyStr((cfg ?? {}).product_type ?? '').trim()
  if (!pt) {
    throw new Error(
      '[CFG] product_type 未声明（必填）。它决定功能锚点模板 '
      + '{product_type}-function-anchor-template.yaml 的整份选择，'
      + '空值会静默加载 tbox 模板导致功能域全错。'
      + '修复：在 prd-pipeline-config.yaml 声明 product_type'
      + '（auto=required，Step 0.5 阻断）。',
    )
  }
  return pt
}

function hasAnyMarkdown(dir: string): boolean {
  if (!existsSync(dir)) return false
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (_error) {
    return false
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (hasAnyMarkdown(full)) return true
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      return true
    }
  }
  return false
}

/**
 * Deep-validate a loaded configuration.
 * @param cfg - loaded configuration.
 * @returns error messages (empty when valid).
 */
export function validateConfig(cfg: JsonRecord): string[] {
  const errors: string[] = []
  const at = pyStr(cfg.anchor_templates ?? '')
  if (!existsSync(at)) {
    errors.push(`锚点模板目录不存在：${at}`)
  } else {
    const pt = pyStr(cfg.product_type ?? '').trim()
    if (!pt) {
      errors.push(
        'product_type 未声明（必填）：它决定功能锚点模板 '
        + '{product_type}-function-anchor-template.yaml 的整份选择；'
        + '空值不得回落 tbox（会静默选错模板）。'
        + '请在 prd-pipeline-config.yaml 填真值，或重跑 gen-config --write。',
      )
    } else {
      const funcTpl = join(at, `${pt}-function-anchor-template.yaml`)
      if (!existsSync(funcTpl)) errors.push(`功能锚点模板不存在：${funcTpl}`)
    }
    for (const nfr of ['performance', 'hardware', 'structure', 'test', 'regulation']) {
      const p = join(at, `${nfr}-anchor-template.yaml`)
      if (!existsSync(p)) errors.push(`NFR 锚点模板缺失：${p}`)
    }
  }

  const parseSummary = pyStr(cfg.parse_summary ?? '')
  if (!existsSync(parseSummary)) errors.push(`parse-summary 不存在：${parseSummary}`)

  const parsedDir = pyStr(cfg.parsed_dir ?? '')
  if (!existsSync(parsedDir) || !statSync(parsedDir).isDirectory() || !hasAnyMarkdown(parsedDir)) {
    errors.push(`parsed/ 目录无 .md 文件：${parsedDir}`)
  }

  const semanticKeys: Array<[string, unknown]> = [
    ['generate.render_mode', null],
    ['extract.l1_deterministic', null],
    ['extract.worker_params', null],
    ['anchor_overlay', null],
    ['anchor_gen.min_cluster', null],
  ]
  const deprecatedKeys = [
    'unmatched_to_body',
    'unmatched_body_confidence',
    'unanchored_to_body',
    'unanchored_body_confidence',
  ]
  for (const dep of deprecatedKeys) {
    if (Object.hasOwn(cfg, dep)
      || (isRecord(cfg.generate) && Object.hasOwn(cfg.generate, dep))) {
      errors.push(`废弃键残留：${dep}（U-02 已废弃，UNMATCHED 路由由 splice 二分承载，请从配置删除）`)
    }
  }
  for (const [keyPath, expect] of semanticKeys) {
    let node: unknown = cfg
    let missing = false
    for (const part of keyPath.split('.')) {
      if (isRecord(node) && Object.hasOwn(node, part)) {
        node = node[part]
      } else {
        missing = true
        break
      }
    }
    if (missing) {
      if (expect !== null) {
        errors.push(`语义键缺失：${keyPath}（预期值=${pyStr(expect)}）——config 整文件重写丢键防线，请显式补回`)
      } else {
        errors.push(`配置键缺失：${keyPath}`)
      }
    } else if (expect !== null && node !== expect) {
      errors.push(`配置键 ${keyPath}=${pyStr(node)} 与预期 ${pyStr(expect)} 不符`)
    }
  }

  return errors
}

/** Alias of {@link deriveSpecId} using the original script name. */
export const derive_spec_id = deriveSpecId

/** Alias of {@link projectId} using the original script name. */
export const project_id = projectId

/** Alias of {@link loadConfig} using the original script name. */
export const load_config = loadConfig

/** Alias of {@link resolvePath} using the original script name. */
export const resolve_path = resolvePath

/** Alias of {@link resolveOverlayPaths} using the original script name. */
export const resolve_overlay_paths = resolveOverlayPaths

/** Alias of {@link resolveProductType} using the original script name. */
export const resolve_product_type = resolveProductType

/** Alias of {@link validateConfig} using the original script name. */
export const validate_config = validateConfig

/** Platform separator constant kept for callers normalizing display paths. */
export const PATH_SEP = sep
