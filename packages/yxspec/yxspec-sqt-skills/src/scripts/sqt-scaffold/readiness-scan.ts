/**
 * Converted readiness strategy runner: inventories the three scaffold assets,
 * toolchain readiness, and SOR reachability without generating assets.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-scaffold/readiness-scan
 */

import { mkdirSync, readdirSync, statSync, writeFileSync, type Dirent } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  errorMessage,
  formatDateTime,
  isDir,
  isFile,
  isRecord,
  pathExists,
  posixPath,
  pyJsonDumps,
  pyStr,
  pyTruthy,
  readText,
  resolveAgainst,
  rglobUnder,
  splitLines,
  type JsonRecord,
} from './helpers.ts'

/** Model-facing description of the readiness inventory runner. */
export const description = 'Inventory sqt-scaffold asset readiness, auto_test toolchain presence, '
  + 'and SOR reachability, writing a human report and machine summary JSON.'

/** Operation parameters mirroring the original `readiness-scan.py` flags. */
export const parameters = {
  workspaceRoot: {
    type: 'string',
    default: '.',
    description: 'Workspace root (defaults to the calling cwd).',
  },
  scope: {
    type: 'string',
    required: true,
    description: 'scope.json path produced by preflight.',
  },
  tpDir: {
    type: 'string',
    required: true,
    description: 'Three asset output directory.',
  },
  rawDir: {
    type: 'string',
    required: true,
    description: 'Protocol SOR raw input directory.',
  },
  protocolsDir: {
    type: 'string',
    required: true,
    description: 'Structured protocol metadata directory.',
  },
  parsedDir: {
    type: 'string',
    required: true,
    description: 'Parsed document tree.',
  },
  autoTestRoot: {
    type: 'string',
    required: true,
    description: 'auto_test root recorded in scope (accepted for CLI parity).',
  },
  clarifyDir: {
    type: 'string',
    required: true,
    description: 'Clarification records directory.',
  },
  report: {
    type: 'string',
    required: true,
    description: 'Human-readable readiness report output path.',
  },
  summary: {
    type: 'string',
    required: true,
    description: 'Machine-readable summary JSON output path.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Recursively list regular files beneath a directory. */
function listFiles(dir: string): string[] {
  const out: string[] = []
  const walk = (current: string): void => {
    let entries: Dirent[] = []
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch (_error) {
      return
    }
    for (const entry of entries) {
      const child = resolve(current, entry.name)
      if (entry.isDirectory()) walk(child)
      else if (entry.isFile()) out.push(child)
    }
  }
  walk(dir)
  return out
}

/** Directory/file size statistics in the original record order. */
function dirStats(path: string): JsonRecord {
  if (!pathExists(path)) {
    return { path, exists: false, kind: 'missing', count: 0 }
  }
  if (isFile(path)) {
    return { path, exists: true, kind: 'file', count: 1, bytes: statSync(path).size }
  }
  const files = listFiles(path)
  let bytes = 0
  for (const file of files) {
    try {
      bytes += statSync(file).size
    } catch (_error) {
      // Unreadable files contribute zero bytes.
    }
  }
  return { path, exists: true, kind: 'dir', count: files.length, bytes }
}

/** Read up to a fixed number of leading lines from a file. */
function readHead(path: string, lineCount = 40): string[] {
  try {
    return splitLines(readText(path)).slice(0, lineCount)
  } catch (_error) {
    return []
  }
}

/** Summarize mapping pair ledger/decision text counts. */
function mappingPairsStatus(path: string): JsonRecord {
  if (!isFile(path)) {
    return {
      path,
      exists: false,
      pair_ids: [],
      approved: 0,
      decided: 0,
      note: '台账不存在 = 尚未完成 DP-1 首轮裁决',
    }
  }
  const text = readText(path)
  const ids: string[] = []
  for (const match of text.matchAll(/\bMP-(\d{1,4})\b/g)) {
    const pid = `MP-${match[1] ?? ''}`
    if (!ids.includes(pid)) ids.push(pid)
  }
  const approved = text.match(/\bapproved\b/gi)?.length ?? 0
  const rejected = text.match(/\brejected\b/gi)?.length ?? 0
  return {
    path,
    exists: true,
    pair_ids: [...ids].sort(),
    pair_count: ids.length,
    approved,
    rejected,
    decided: approved + rejected,
    note: 'approved/rejected 计数为文本出现次数（含表头说明），仅作规模参考',
  }
}

/** Recursively find files matching patterns beneath a root. */
function countFiles(rootRaw: string, patterns: readonly string[], cwd: string): string[] {
  const root = resolveAgainst(cwd, rootRaw)
  if (!isDir(root)) return []
  const hits = new Set<string>()
  for (const pattern of patterns) {
    for (const hit of rglobUnder(root, pattern, cwd)) {
      if (isFile(resolveAgainst(cwd, hit))) hits.add(posixPath(hit))
    }
  }
  return [...hits].sort()
}

/** Render one markdown table from rows and a header tuple. */
function table(rows: ReadonlyArray<readonly unknown[]>, header: readonly string[]): string[] {
  const out: string[] = [
    `| ${header.join(' | ')} |`,
    `|${header.map(() => '---').join('|')}|`,
  ]
  for (const row of rows) {
    out.push(`| ${row.map(cell => pyStr(cell)).join(' | ')} |`)
  }
  return out
}

/** Read a scope field with Python `dict.get(key, default)` semantics. */
function getOr(record: JsonRecord, key: string, fallback: unknown): unknown {
  return Object.hasOwn(record, key) ? record[key] : fallback
}

/**
 * Run the readiness inventory scan.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, compact JSON output, and summary payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  try {
    const ws = resolveAgainst(ctx.cwd, args.workspaceRoot ?? '.')
    const scopeRaw: unknown = JSON.parse(readText(resolve(ws, args.scope), true))
    const scope = isRecord(scopeRaw) ? scopeRaw : {}
    const tpDir = resolve(ws, args.tpDir)
    const capApiPath = resolve(tpDir, 'peripheral_skill_capability_api.md')
    const stepCapPath = resolve(tpDir, 'step_capability.md')
    const ledgers = countFiles(tpDir, ['*-field-mapping.md'], ctx.cwd)
    const scopePaths = isRecord(scope['paths']) ? scope['paths'] : {}
    const extractedDir = pyStr(scopePaths['extracted_dir'] ?? '')
    const drafts = mappingPairsStatus(
      resolve(ws, extractedDir, 'field-mapping', 'field-mapping-pairs.md'),
    )

    const assetRow = (label: string, path: string): JsonRecord => {
      const stats = dirStats(path)
      const head = stats['exists'] === true && isFile(path) ? readHead(path) : []
      const registered = head.some(
        line => line.includes('上游真相源') || line.includes('生成依据') || line.includes('文档版本'),
      )
      return {
        asset: label,
        path,
        ...stats,
        origin_registered: registered,
        regeneration_advice: stats['exists'] === true
          ? '已存在 → 进入再生成档位建议（人工裁决）'
          : '缺失 → 首次生成',
      }
    }
    const capabilityApi = assetRow('capability-api', capApiPath)
    const stepCapability = assetRow('step-capability', stepCapPath)
    let fmOriginRegistered = false
    for (const rel of ledgers) {
      if (readHead(resolve(tpDir, rel)).some(
        line => line.includes('生成依据') || line.includes('文档版本'),
      )) {
        fmOriginRegistered = true
        break
      }
    }
    const pairsLedgerPath = resolve(tpDir, 'field-mapping-pairs.md')
    const fieldMapping: JsonRecord = {
      asset: 'field-mapping',
      path: tpDir,
      exists: ledgers.length > 0,
      kind: ledgers.length > 0 ? 'dir' : 'missing',
      count: ledgers.length,
      files: ledgers,
      origin_registered: fmOriginRegistered,
      pairs_ledger: pairsLedgerPath,
      pairs_ledger_exists: isFile(pairsLedgerPath),
      regeneration_advice: ledgers.length > 0
        ? '已存在 → 逐对走再生成档位建议（DP-2）'
        : '缺失 → 首次生成（先跑映射对发现 + DP-1）',
    }

    const toolchain = isRecord(scope['toolchain']) ? scope['toolchain'] : {}
    const protocols = countFiles(resolve(ws, args.protocolsDir), ['*.json'], ctx.cwd)
    const rawDocs = countFiles(resolve(ws, args.rawDir), ['*.md', '*.txt', '*.doc*', '*.pdf'], ctx.cwd)
    const parsed = countFiles(resolve(ws, args.parsedDir), ['*.md'], ctx.cwd)
    const clarify = countFiles(resolve(ws, args.clarifyDir), ['*.md', '*.yaml', '*.json'], ctx.cwd)
    const protocolDirAbs = resolve(ws, args.protocolsDir)
    const rawDirAbs = resolve(ws, args.rawDir)
    const parsedDirAbs = resolve(ws, args.parsedDir)
    const sor: JsonRecord = {
      protocols_metadata: protocols,
      raw_documents: rawDocs,
      parsed_documents: parsed,
      clarify_records: clarify,
      protocols_dir_present: isDir(protocolDirAbs),
      raw_dir_present: isDir(rawDirAbs),
      parsed_dir_present: isDir(parsedDirAbs),
      knowledge_index_present: Boolean(scope['knowledge_index_present']),
    }

    const lines: string[] = [
      '# SQT 前置测试基础设施 —— 就绪盘点报告',
      '',
      `> 生成时间：${formatDateTime()}`,
      `> spec_id：\`${pyStr(scope['spec_id'])}\`（来源 \`${pyStr(scope['spec_id_source'])}\`）`,
      `> 本轮作用域（旧 --asset）：\`${pyStr(scope['asset'])}\``,
      '> 本报告由 readiness 策略机械产出（`--asset=inventory` 的产物）；**不生成任何资产**。',
      '',
      '## 1. 三类资产存在性',
      '',
    ]
    lines.push(...table(
      [capabilityApi, stepCapability, fieldMapping].map(row => [
        row['asset'],
        row['exists'],
        row['count'],
        row['origin_registered'],
        row['regeneration_advice'],
      ]),
      ['资产', '存在', '规模(文件数)', '头部生成依据已登记', '再生成档位建议'],
    ))
    lines.push(
      '',
      `> capability-api 路径：\`${pyStr(capabilityApi['path'])}\``,
      `> step-capability 路径：\`${pyStr(stepCapability['path'])}\``,
      `> field-mapping 已定版文档（${ledgers.length} 份）：`
        + (ledgers.length > 0 ? ledgers.map(path => `\`${path}\``).join('、') : '（无）'),
      `> field-mapping 映射对发现台账：\`${pyStr(drafts['path'])}\``
        + (drafts['exists'] === true
          ? `（对 ID：${(Array.isArray(drafts['pair_ids']) ? drafts['pair_ids'] : []).map(pyStr).join('、')}）`
          : '（不存在）'),
      '',
      '## 2. auto_test 工具链就位性',
      '',
    )
    lines.push(...table(
      [
        ['工具链根', `\`${pyStr(getOr(toolchain, 'auto_test_root', '?'))}\``, getOr(toolchain, 'auto_test_root_exists', null)],
        [
          '关键脚本',
          (Array.isArray(toolchain['required_scripts']) ? toolchain['required_scripts'] : []).map(pyStr).join('、'),
          getOr(toolchain, 'ready', null),
        ],
        [
          '缺失脚本（pending 源）',
          (Array.isArray(toolchain['missing_scripts']) ? toolchain['missing_scripts'] : []).map(pyStr).join('、') || '（无）',
          '',
        ],
      ],
      ['项', '值', '就位'],
    ))
    lines.push(
      '',
      pyTruthy(toolchain['ready'])
        ? '> 工具链就位 → capability-api 走 `sync_api` 校验收口。'
        : '> 工具链未就位 → capability-api 的 `sync_api` 校验记 **pending**；step-capability 记 WARNING'
          + '（骨架生成不依赖工具链，机器半本就延后）。',
      '',
      '## 3. SOR 可达性',
      '',
    )
    lines.push(...table(
      [
        ['结构化协议元数据', `\`${args.protocolsDir}\``, protocols.length],
        ['协议 SOR 原始文档', `\`${args.rawDir}\``, rawDocs.length],
        ['解析结果树（降级源）', `\`${args.parsedDir}\``, parsed.length],
        ['澄清记录（裁决源）', `\`${args.clarifyDir}\``, clarify.length],
      ],
      ['源', '路径', '命中文件数'],
    ))
    lines.push(
      '',
      `> 检索索引 \`project/knowledge/index.md\`：${sor['knowledge_index_present'] === true ? '就位' : '缺失（回退直接检索）'}。`,
      '',
      '## 4. warnings / pending（逐条复述，不得静默）',
      '',
    )
    const warnings = Array.isArray(scope['warnings']) ? scope['warnings'] : []
    if (warnings.length > 0) {
      for (const warning of warnings) {
        if (!isRecord(warning)) continue
        lines.push(`- \`${pyStr(warning['code'])}\`：${pyStr(warning['message'])}`)
      }
    } else {
      lines.push('- （无）')
    }
    lines.push(
      '',
      '## 5. 再生成档位建议（**待 controller 依人工裁决补写**）',
      '',
      '> 本节为人工决策输入：逐资产给出「①直接复用 / ②增量复核 / ③差分重生成 / ④全量重生成」的'
        + '证据与推荐档位，**用户选档后方可执行**。建议文本由本节补写，不落其它文件。',
      '',
    )
    const reportPath = resolve(ws, args.report)
    mkdirSync(dirname(reportPath), { recursive: true })
    writeFileSync(reportPath, lines.join('\n') + '\n', 'utf8')

    const summary: JsonRecord = {
      ok: true,
      generated_at: formatDateTime(),
      spec_id: scope['spec_id'] ?? null,
      asset_scope: scope['asset'] ?? null,
      assets: {
        capability_api: capabilityApi,
        step_capability: stepCapability,
        field_mapping: fieldMapping,
      },
      asset_present_count: [capabilityApi, stepCapability, fieldMapping]
        .filter(row => row['exists'] === true).length,
      toolchain_ready: pyTruthy(toolchain['ready']),
      toolchain_pending: Array.isArray(toolchain['missing_scripts']) ? toolchain['missing_scripts'] : [],
      sor,
      sor_source_count: ['protocols_dir_present', 'raw_dir_present', 'parsed_dir_present']
        .filter(key => sor[key] === true).length,
      warning_count: warnings.length,
      report: reportPath,
    }
    const summaryPath = resolve(ws, args.summary)
    mkdirSync(dirname(summaryPath), { recursive: true })
    writeFileSync(summaryPath, JSON.stringify(summary, null, 2) + '\n', 'utf8')
    summary['summary'] = summaryPath
    return { exitCode: 0, output: pyJsonDumps(summary), data: summary }
  } catch (error) {
    return { exitCode: 1, output: pyJsonDumps({ ok: false, error: errorMessage(error) }) }
  }
}
