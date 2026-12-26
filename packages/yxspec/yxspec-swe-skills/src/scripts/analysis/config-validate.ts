/**
 * Deep validation of swe-swr-config.yaml: constraint files, document paths,
 * protocol anchors, optional PRD cross-check, and the hardcoded-assumption list.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/analysis/config-validate
 */

import {
  asArray,
  existsAt,
  isRecord,
  loadConfig,
  readTextAt,
  resolveDocPath,
  resolvePrdPath,
} from './swr-io.ts'

/** Parts of the pipeline that remain hardcoded rather than configurable. */
export const HARDCODED_ASSUMPTIONS: readonly (readonly [string, string])[] = [
  [
    '中文 SWR 字段名',
    'verifier.py FIELDS 写死 15 个中文字段（功能描述/输入信息/...）；merger / '
    + 'worker_prompt / partial_io 中正则全靠这些字符串匹配。换字段名（含改英文）须改代码。',
  ],
  [
    '中文章节结构（第 1~8 章）',
    'merger.py build_preamble/build_chapter 写死 8 章中文标题与编号；'
    + 'verifier V12/V16/V17 也基于此匹配。换章节结构须同改 merger + verifier。',
  ],
  [
    '中文关键词字典（SAFE_KW / LEGAL_KW / NAIVE_KW）',
    'brief_gen.py（ASIL 推断）+ verifier.py（V15 反臆造扫描）两处独立硬编码。'
    + '英文 PRD 或非汽车行业项目这些列表不适用。',
  ],
  [
    'SWR-ID 格式 `{SPEC_ID}-SWR-{CAT}-\\d{4}`',
    'partial_io.py SWR_HEADER_RE + verifier.py 校验正则；类别集合 '
    + '{FUN,IF,SAF,PERF,RES} 和 4 位序号硬编码。改格式须改两处正则。',
  ],
  [
    '目录路径假设',
    '默认假设项目根含 project/inputs/{parsed,raw,baselines,clarify,extracted}、'
    + 'project/specs/prd/、project/specs/sw-srs/。swr_io.PRE_CLARIFY_PATH 与各策略 '
    + 'config 的 *_root 键都基于这些假设。不同目录结构须改策略 config（已集中到各 cell config）。',
  ],
  [
    '中文 worker prompt 模板',
    'worker_prompt.py WORKER_PROMPT_TPL 全中文（行为指令 + C1~C25 自检引用）；'
    + '英文 PRD 项目需整体翻译。',
  ],
]

/** Options for {@link validateConfig}. */
export interface ValidateConfigOptions {
  /** Also cross-check domain PRD ids against prd_index.json. */
  checkPrd?: boolean
  /** Optional prd_index.json path for the cross-check. */
  prdIndexPath?: string | null
}

/** Result payload returned by {@link validateConfig}. */
export interface ValidateConfigResult {
  /** True when no hard errors were found. */
  pass: boolean
  /** Hard errors. */
  errors: string[]
  /** Non-blocking warnings. */
  warnings: string[]
  /** Summary counts. */
  summary: {
    declared_docs: number
    protocol_anchor_codes: number
    protocol_anchor_terms: number
    domains: number
  }
  /** Hardcoded assumptions list. */
  hardcoded_assumptions: Array<{ area: string; note: string }>
}

/**
 * Validate an existing swe-swr-config.yaml.
 * @param configPath - config path (relative to cwd or absolute).
 * @param cwd - workspace root.
 * @param options - optional PRD cross-check settings.
 * @returns validation report.
 */
export function validateConfig(
  configPath: string,
  cwd: string,
  options: ValidateConfigOptions = {},
): ValidateConfigResult {
  const checkPrd = options.checkPrd === true
  const prdIndexPath = options.prdIndexPath ?? null
  const cfg = loadConfig(configPath, cwd)
  const errors: string[] = []
  const warnings: string[] = []

  for (const file of asArray(cfg.constraint_files)) {
    if (!existsAt(cwd, String(file))) {
      errors.push(`constraint_file missing: ${String(file)}`)
    }
  }

  const declaredNames = new Set<string>()
  for (const domItem of asArray(cfg.domains)) {
    const dom = isRecord(domItem) ? domItem : {}
    for (const docItem of asArray(dom.docs)) {
      const doc = isRecord(docItem) ? docItem : {}
      const name = String(doc.name ?? '').trim()
      const domId = String(dom.id ?? '?')
      if (!name) {
        errors.push(`${domId}: docs[] has entry with empty name`)
        continue
      }
      declaredNames.add(name)
      const parsedValue = doc.parsed_path || doc.raw_path
      const parsed = parsedValue ? String(parsedValue) : ''
      if (!parsed) {
        errors.push(`${domId}/${name}: neither parsed_path nor raw_path set`)
        continue
      }
      if (resolveDocPath(parsed, cwd) === null) {
        errors.push(`${domId}/${name}: file not found (${parsed})`)
      }
    }
  }

  const pa = isRecord(cfg.protocol_anchors) ? cfg.protocol_anchors : {}
  for (const kind of ['codes', 'terms']) {
    const entries = isRecord(pa[kind]) ? pa[kind] : {}
    for (const [key, infoItem] of Object.entries(entries)) {
      const info = isRecord(infoItem) ? infoItem : {}
      const docValue = info.doc
      const doc = docValue ? String(docValue) : ''
      if (!doc) {
        errors.push(`protocol_anchors.${kind}.${key}: missing doc`)
        continue
      }
      if (!declaredNames.has(doc)) {
        errors.push(
          `protocol_anchors.${kind}.${key}: doc '${doc}' not declared in `
          + 'any domains[*].docs[*].name',
        )
      }
    }
  }

  if (checkPrd) {
    const idxPath = prdIndexPath
      ? prdIndexPath
      : 'project/inputs/extracted/swe-swr/prd_index.json'
    if (!existsAt(cwd, idxPath)) {
      warnings.push(
        '--check-prd: prd_index.json not found; run `parse-prd` first to enable',
      )
    } else {
      const parsed: unknown = JSON.parse(readTextAt(cwd, idxPath))
      const idx = isRecord(parsed) ? parsed : {}
      const realIds = new Set<unknown>()
      for (const entryItem of asArray(idx.entries)) {
        const entry = isRecord(entryItem) ? entryItem : {}
        realIds.add(entry.prd_id)
      }
      for (const domItem of asArray(cfg.domains)) {
        const dom = isRecord(domItem) ? domItem : {}
        const domId = String(dom.id ?? '?')
        for (const pid of asArray(dom.prd_ids)) {
          if (!realIds.has(pid)) {
            errors.push(`${domId}: prd_id '${String(pid)}' not found in PRD`)
          }
        }
      }
    }
  }

  const prdFile = cfg.prd_file
  if (prdFile && !existsAt(cwd, resolvePrdPath(cfg, cwd))) {
    errors.push(`prd_file missing: ${String(prdFile)}`)
  }

  const codes = isRecord(pa.codes) ? pa.codes : {}
  const terms = isRecord(pa.terms) ? pa.terms : {}
  return {
    pass: errors.length === 0,
    errors,
    warnings,
    summary: {
      declared_docs: declaredNames.size,
      protocol_anchor_codes: Object.keys(codes).length,
      protocol_anchor_terms: Object.keys(terms).length,
      domains: asArray(cfg.domains).length,
    },
    hardcoded_assumptions: HARDCODED_ASSUMPTIONS.map(([area, note]) => ({ area, note })),
  }
}
