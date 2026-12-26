/**
 * Converted pairing strategy runner: scans protocol SOR sources and emits the
 * mapping-pair discovery report skeleton with source fingerprint reuse.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-scaffold/pairing-scaffold
 */

import { mkdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  collapseWhitespace,
  errorMessage,
  formatDateTime,
  isDir,
  isFile,
  isRecord,
  mtimeSeconds,
  posixPath,
  pyJsonDumps,
  pyJsonDumpsSorted,
  relativePosix,
  resolveAgainst,
  rglobUnder,
  readText,
  sha256Hex,
  type JsonRecord,
} from './helpers.ts'

const HEAD_CHARS = 1200
const RAW_PATTERNS = ['*.md', '*.txt', '*.pdf', '*.doc', '*.docx'] as const
const PROTOCOL_PATTERNS = ['*.json', '*.yaml', '*.yml'] as const
const BINARY_SUFFIXES = new Set(['.pdf', '.doc', '.docx', '.ppt', '.pptx', '.xls', '.xlsx'])

/** Model-facing description of the pairing discovery scaffold. */
export const description = 'Scan protocol sources (protocols/raw/parsed/clarify) and produce the '
  + 'mapping-pair discovery report skeleton, reusing the existing report when sources are unchanged.'

/** Operation parameters mirroring the original `pairing-scaffold.py` flags. */
export const parameters = {
  workspaceRoot: {
    type: 'string',
    default: '.',
    description: 'Workspace root (defaults to the calling cwd).',
  },
  scope: {
    type: 'string',
    required: true,
    description: 'Scope name (recorded CLI argument).',
  },
  protocolsDir: {
    type: 'string',
    required: true,
    description: 'Structured protocol metadata directory.',
  },
  rawDir: {
    type: 'string',
    required: true,
    description: 'Protocol SOR raw document directory.',
  },
  parsedDir: {
    type: 'string',
    required: true,
    description: 'Parsed document directory (fallback source).',
  },
  clarifyDir: {
    type: 'string',
    required: true,
    description: 'Clarification records directory.',
  },
  knowledgeIndex: {
    type: 'string',
    required: true,
    description: 'Knowledge search index path.',
  },
  ledger: {
    type: 'string',
    required: true,
    description: 'Long-term ledger path after promotion.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Discovery report draft output path.',
  },
  rescan: {
    type: 'boolean',
    description: 'Force discovery rescan instead of reusing the existing report.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Recursively collect files matching patterns under one absolute root. */
function collect(root: string, patterns: readonly string[], cwd: string): string[] {
  if (!isDir(root)) return []
  const out = new Map<string, string>()
  for (const pattern of patterns) {
    for (const matched of rglobUnder(root, pattern, cwd)) {
      const key = posixPath(matched)
      if (isFile(resolveAgainst(cwd, key))) out.set(key, key)
    }
  }
  return [...out.keys()].sort()
}

/** File fingerprint: whole-second mtime plus size. */
function digest(path: string, cwd: string): string {
  const resolved = resolveAgainst(cwd, path)
  const stats = statSync(resolved)
  const mtime = mtimeSeconds(resolved)
  return `${mtime}:${stats.size}`
}

/** Error class name approximation for Python OSError subclasses. */
function errorClassName(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (code === 'ENOENT') return 'FileNotFoundError'
  if (code === 'EACCES' || code === 'EPERM') return 'PermissionError'
  if (code === 'EISDIR') return 'IsADirectoryError'
  return error instanceof Error ? error.name : 'OSError'
}

/** Read the first characters of a document for the candidate table. */
function head(path: string, cwd: string): string {
  const name = path.toLowerCase()
  const dot = name.lastIndexOf('.')
  const suffix = dot >= 0 ? name.slice(dot) : ''
  if (BINARY_SUFFIXES.has(suffix)) {
    return `（二进制 ${suffix}：需宿主文档技能读取，本报告不摘录）`
  }
  let text: string
  try {
    text = readText(resolveAgainst(cwd, path))
  } catch (error) {
    return `（读取失败：${errorClassName(error)}）`
  }
  const collapsed = collapseWhitespace(text.slice(0, HEAD_CHARS))
  return collapsed.length > 400 ? `${collapsed.slice(0, 400)} …` : collapsed
}

/** SHA-256 fingerprint for the sorted path-to-digest map. */
function fingerprintHash(fingerprint: JsonRecord): string {
  return sha256Hex(pyJsonDumpsSorted(fingerprint))
}

/** Read an existing report's recorded fingerprint decision. */
function ledgerDecision(path: string): JsonRecord {
  if (!isFile(path)) return { exists: false }
  const text = readText(path)
  const match = /<!--\s*SQT-SCAFFOLD-SRC-FINGERPRINT:\s*(\{[\s\S]*?\})\s*-->/.exec(text)
  if (match === null) {
    return {
      exists: true,
      fingerprint_hash: null,
      note: '既有报告无源指纹表 → 视为需重扫（首次由本脚本注入指纹注释）',
    }
  }
  try {
    const parsed: unknown = JSON.parse(match[1] ?? '')
    return {
      exists: true,
      fingerprint_hash: isRecord(parsed) && Object.hasOwn(parsed, 'hash') ? parsed['hash'] : null,
    }
  } catch (_error) {
    return {
      exists: true,
      fingerprint_hash: null,
      note: '源指纹表不可解析 → 按需重扫',
    }
  }
}

/**
 * Run the pairing discovery scaffold.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, compact JSON output, and summary payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  try {
    const cwd = ctx.cwd
    const ws = resolveAgainst(cwd, args.workspaceRoot ?? '.')
    const outPath = resolve(ws, args.out)
    const protocols = collect(resolve(ws, args.protocolsDir), PROTOCOL_PATTERNS, cwd)
    const rawDocs = collect(resolve(ws, args.rawDir), RAW_PATTERNS, cwd)
    const parsedDocs = collect(resolve(ws, args.parsedDir), ['*.md', '*.txt'], cwd)
    const clarify = collect(resolve(ws, args.clarifyDir), ['*.md', '*.yaml', '*.yml', '*.json'], cwd)
    const relToWs = (path: string): string => relativePosix(path, ws, cwd)

    const fingerprint: JsonRecord = {}
    for (const [label, paths] of [
      ['protocols', protocols],
      ['raw', rawDocs],
      ['parsed', parsedDocs],
      ['clarify', clarify],
    ] as const) {
      for (const path of paths) {
        fingerprint[`${label}:${relToWs(path)}`] = digest(path, cwd)
      }
    }
    const ledgerPath = resolve(ws, args.ledger)
    const ledger = ledgerDecision(ledgerPath)
    const fpHash = fingerprintHash(fingerprint)
    let reused = false
    if (isFile(outPath) && args.rescan !== true) {
      const previous = ledgerDecision(outPath)
      if (previous['fingerprint_hash'] === fpHash) reused = true
    }
    if (ledger['exists'] === true && args.rescan !== true && !isFile(outPath)) reused = true

    if (!reused) {
      const lines: string[] = [
        '# 激励字段映射 — 协议对发现报告',
        '',
        '> **用途**：本报告是 field-mapping 资产多映射对机制的**人工决策载体**（DP-1）。扫描全部协议 SOR',
        '> 后产出候选协议对，**未经下方「人工确认区」逐对批准的对，不得进入映射文档生成**。',
        '>',
        `> **生成信息**：生成时间：${formatDateTime()}｜`
          + `复用声明：${args.rescan === true ? '重扫（--rescan）' : '首次生成'}`,
        `> 扫描范围：\`${args.protocolsDir}\` + \`${args.rawDir}\` + \`${args.parsedDir}\` + \`${args.clarifyDir}\``,
        `> 检索索引：\`${args.knowledgeIndex}\``
          + (isFile(resolve(ws, args.knowledgeIndex)) ? '' : '（缺失 → 回退直接检索）'),
        '',
        '---',
        '',
        '## 1. 候选协议清单（侧别判定）',
        '',
        '| # | 协议文档（路径） | 协议短名 | 侧别 | 判定依据 |',
        '|---|---|---|---|---|',
      ]
      const candidates: string[] = []
      for (const [group, paths] of [
        ['结构化协议元数据', protocols],
        ['协议 SOR 原始文档', rawDocs],
        ['解析结果（降级源）', parsedDocs],
      ] as const) {
        for (const path of paths) {
          const rel = relToWs(path)
          candidates.push(rel)
          lines.push(`| ${candidates.length} | \`${rel}\`（${group}） |  |  | ${head(path, cwd)} |`)
        }
      }
      lines.push(
        '',
        '> 侧别定义：**A 型** = 被测设备 ↔ 平台/服务器/云端的连接类协议；',
        '> **B 型** = 被测设备 ↔ 从机/外设的总线类协议。「未定」须在备注给出疑点，交人工判断。',
        '',
        '## 2. 候选映射对',
        '',
        '| 对 ID | A 侧协议 | B 侧协议 | 结构信号 | 内容信号 | 文档信号 | 置信度 | 推荐 |',
        '|---|---|---|---|---|---|---|---|',
        '| MP-01 |  |  |  |  |  | 高/中/低 | 建议配对 / 建议否决（理由） |',
        '',
        '> 置信度口径：三类信号齐备 = 高；两类 = 中；仅一类或语义交集稀疏 = 低。低置信度默认建议否决。',
        '> 排除规则：同为 A 型或同为 B 型不构成映射对；零语义交集的异侧对标低置信度交人工否决；同侧多份各自与对侧成对。',
        '',
        '## 3. 排除记录',
        '',
        '| 排除组合 | 排除理由 |',
        '|---|---|',
        '|  |  |',
        '',
        '## 4. 人工确认区（DP-1 裁决栏，逐对填写）',
        '',
        '> 产出本报告后在此**停止等待**用户逐对裁决。批准的对进入档位裁决（DP-2）。',
        '',
        '| 对 ID | 裁决（approved / rejected） | 修正意见 | 裁决人 | 裁决时间 |',
        '|---|---|---|---|---|',
        '| MP-01 | （待填写） |  |  |  |',
        '',
        '## 5. 后续动作登记（回写）',
        '',
        '| 对 ID | DP-2 档位（①复用/②增量复核/③差分/④全量） | 档位依据 | 初稿路径 / 复用结论 | DP-3 升格批准 |',
        '|---|---|---|---|---|',
        '| MP-01 | （DP-2 后回写） |  |  | （DP-3 后回写：批准人/时间/升格路径） |',
        '',
        '---',
        '',
        `> 本报告初稿落 \`${args.out}\`；**DP-1 首轮裁决完成后升格 \`${args.ledger}\` 成为长期台账**`,
        '> （项目内映射对集合 + 生命周期的登记载体，后续 `--mapping=<pair-id>` 与 `--rescan` 以台账为基准）；',
        '> 第 4/5 节是台账，`--mapping=<pair-id>` 直接引用对 ID，`--rescan` 重扫以台账为基准做增量更新。',
        '',
        '## 6. 澄清记录索引（裁决源清单）',
        '',
      )
      if (clarify.length > 0) {
        for (const path of clarify) lines.push(`- \`${relToWs(path)}\``)
      } else {
        lines.push('- （无澄清记录）')
      }
      const fpText = pyJsonDumpsSorted(fingerprint)
      const fpHashValue = sha256Hex(fpText)
      const sources: JsonRecord = {
        protocols: protocols.length,
        raw: rawDocs.length,
        parsed: parsedDocs.length,
        clarify: clarify.length,
      }
      lines.push(
        '',
        `<!-- SQT-SCAFFOLD-SRC-FINGERPRINT: ${pyJsonDumpsSorted({ sources, hash: fpHashValue })} -->`,
        '',
      )
      mkdirSync(dirname(outPath), { recursive: true })
      writeFileSync(outPath, lines.join('\n') + '\n', 'utf8')
    }

    const reportText = isFile(outPath) ? readText(outPath) : ''
    const approved = reportText.match(/\|\s*MP-\d+\s*\|\s*approved/gi)?.length ?? 0
    const pending = reportText.match(/（待填写）/g)?.length ?? 0
    const candidateCount = protocols.length + rawDocs.length + parsedDocs.length
    const summary: JsonRecord = {
      ok: true,
      reused,
      report: outPath,
      ledger: args.ledger,
      ledger_exists: ledger['exists'] === true,
      scanned: {
        protocols: protocols.length,
        raw: rawDocs.length,
        parsed: parsedDocs.length,
        clarify: clarify.length,
      },
      candidate_count: candidateCount,
      decided_approved: approved,
      decision_slots_pending: pending,
      next: reused
        ? '复用既有报告（SOR 未变）→ 直接查看人工确认区裁决状态'
        : '报告已就绪 → 呈现给用户并**停止等待 DP-1 逐对裁决**',
    }
    if (candidateCount === 0) {
      summary['ok'] = false
      summary['error'] = {
        code: 'NO_PROTOCOL_CANDIDATE',
        message: 'D1 协议源扫描零候选：raw/protocols/parsed 三处均未定位到协议文档。'
          + '请提供协议 SOR 输入源后再执行',
      }
      summary['rc'] = 2
      return { exitCode: 2, output: pyJsonDumps(summary), data: summary }
    }
    return { exitCode: 0, output: pyJsonDumps(summary), data: summary }
  } catch (error) {
    const summary = { ok: false, error: { code: 'UNEXPECTED_ERROR', message: errorMessage(error) } }
    return { exitCode: 1, output: pyJsonDumps(summary), data: summary }
  }
}
