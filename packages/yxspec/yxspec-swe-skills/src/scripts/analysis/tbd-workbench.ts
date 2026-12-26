/**
 * TBD clarification workbench: extract TBD rows from an SW-SRS and apply
 * resolved rows back to the document.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/analysis/tbd-workbench
 */

import { writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  collectTbdRows,
  renderTbdFile,
  siblingStem,
  type MergeSwr,
} from './merger.ts'
import {
  existsAt,
  loadConfig,
  normalizePath,
  pyName,
  readTextAt,
} from './swr-io.ts'

function strVal(value: unknown): string {
  return typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value)
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function parseSwrsFromSrs(srsText: string, specId: string): MergeSwr[] {
  const swrs: MergeSwr[] = []
  const escaped = escapeRegExp(specId)
  const pattern = new RegExp(
    `<a id="(${escaped}-SWR-[A-Z]+-\\d+)"></a>`
    + `(.*?)(?=<a id="${escaped}-SWR-|## \\d|\\n# 第|(?![\\s\\S]))`,
    's',
  )
  for (const match of srsText.matchAll(new RegExp(pattern.source, `${pattern.flags}g`))) {
    swrs.push({
      shard_id: '',
      temp_id: '',
      cat: '',
      seq: 0,
      title: '',
      body: match[2] ?? '',
      formal_id: match[1] ?? '',
    })
  }
  return swrs
}

/**
 * Reverse-extract TBD rows from an SW-SRS and (re)render the workbench file.
 * @param configPath - config path for spec_id derivation.
 * @param output - existing SW-SRS path.
 * @param out - optional workbench output path.
 * @param updateSrs - also rewrite §7 as a thin pointer.
 * @param cwd - workspace root.
 * @returns extraction statistics.
 */
export function extractTbd(
  configPath: string,
  output: string,
  out: string | null | undefined,
  updateSrs: boolean,
  cwd: string,
): Record<string, unknown> {
  const cfg = loadConfig(configPath, cwd)
  const specId = strVal(cfg.spec_id)
  const srsDisplay = normalizePath(output)
  const srsText = readTextAt(cwd, output)
  const swrs = parseSwrsFromSrs(srsText, specId)
  const tbdText = renderTbdFile(specId, swrs, pyName(srsDisplay))
  const outPath = out
    ? normalizePath(out)
    : normalizePath(join(dirname(srsDisplay), `tbd-${siblingStem(specId)}.md`))
  writeFileSync(resolve(cwd, outPath), tbdText, 'utf8')
  const rows = collectTbdRows(swrs)
  const result: Record<string, unknown> = {
    tbd_output: outPath,
    swr_total: swrs.length,
    tbd_count: rows.length,
    srs_section7_updated: false,
  }
  if (updateSrs) {
    const sec7Re = /# 第7章：开放问题（TBD-UNRESOLVED）.*?(?=\n# 第8章)/s
    const tbdFilename = pyName(outPath)
    let newSec7: string
    if (rows.length > 0) {
      newSec7 = '# 第7章：开放问题（TBD-UNRESOLVED）\n'
        + '\n'
        + `本文档共 **${rows.length} 处** \`[TBD-UNRESOLVED]\` 标记，`
        + `详见独立澄清工作面：[\`${tbdFilename}\`](./${tbdFilename})。\n`
        + '\n'
        + '> 工作流：人工在 tbd 文件「最终字段内容」列填入澄清结果，'
        + '将「状态」改为 `resolved`，然后运行 '
        + '`python3 <merge 步策略 run.py> --mode apply-tbd '
        + `--tbd ${tbdFilename} --output ${pyName(srsDisplay)}\` `
        + '将澄清结果回写到 SWR 对应字段位置。\n'
        + '\n'
        + '---\n'
        + '\n'
    } else {
      newSec7 = '# 第7章：开放问题（TBD-UNRESOLVED）\n'
        + '\n'
        + '_（本文档无 TBD-UNRESOLVED 标记）_\n'
        + '\n'
        + '---\n'
        + '\n'
    }
    const match = sec7Re.exec(srsText)
    if (match && match.index !== undefined) {
      const newSrs = srsText.slice(0, match.index) + newSec7
        + srsText.slice(match.index + match[0].length)
      writeFileSync(resolve(cwd, srsDisplay), newSrs, 'utf8')
      result.srs_section7_updated = true
    } else {
      result.srs_section7_updated = false
      result.update_srs_warning = '§7 chapter not found or pattern mismatch'
    }
  }
  return result
}

// oxlint-disable-next-line @stylistic/max-len
const TBD_ROW_RE = /^\|\s*(\d+)\s*\|\s*\[([A-Za-z0-9-]+)\]\([^)]+\)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]*?)\s*\|\s*([^|]*?)\s*\|\s*(pending|resolved|wontfix)\s*\|\s*$/gm

/** Result of applying a TBD workbench back to the SW-SRS. */
export interface ApplyTbdResult {
  /** True when no errors occurred. */
  pass: boolean
  /** Applied count. */
  applied?: number
  /** First applied ids. */
  applied_examples?: string[]
  /** Skipped pending count. */
  skipped_pending?: number
  /** Skipped wontfix count. */
  skipped_wontfix?: number
  /** Skipped empty final-value count. */
  skipped_empty_final?: number
  /** Error messages. */
  errors: string[]
}

/**
 * Apply `status=resolved` rows from a TBD workbench back to the SW-SRS.
 * @param tbd - workbench file path.
 * @param output - SW-SRS file path.
 * @param cwd - workspace root.
 * @returns apply result counts and errors.
 */
export function applyTbd(tbd: string, output: string, cwd: string): ApplyTbdResult {
  const tbdDisplay = normalizePath(tbd)
  const srsDisplay = normalizePath(output)
  if (!existsAt(cwd, tbd)) {
    return { pass: false, errors: [`tbd file not found: ${tbdDisplay}`] }
  }
  if (!existsAt(cwd, output)) {
    return { pass: false, errors: [`output SW-SRS not found: ${srsDisplay}`] }
  }
  const tbdText = readTextAt(cwd, tbd)
  let srsText = readTextAt(cwd, output)

  const applied: string[] = []
  let skippedPending = 0
  let skippedWontfix = 0
  let skippedEmptyFinal = 0
  const errors: string[] = []
  const rowRe = new RegExp(TBD_ROW_RE.source, TBD_ROW_RE.flags)

  for (const match of tbdText.matchAll(rowRe)) {
    const idx = match[1] ?? ''
    const swrId = match[2] ?? ''
    const field = (match[3] ?? '').trim()
    const current = (match[4] ?? '').trim()
    const finalVal = (match[6] ?? '').trim()
    const status = (match[7] ?? '').trim()
    if (status === 'pending') {
      skippedPending += 1
      continue
    }
    if (status === 'wontfix') {
      skippedWontfix += 1
      continue
    }
    if (!finalVal || finalVal.startsWith('_（')) {
      skippedEmptyFinal += 1
      errors.push(`row ${idx} (${swrId}/${field}): status=resolved but 最终字段内容 empty`)
      continue
    }
    const anchor = `<a id="${swrId}"></a>`
    const indexPos = srsText.indexOf(anchor)
    if (indexPos < 0) {
      errors.push(`row ${idx}: SWR anchor not found: ${swrId}`)
      continue
    }
    let end = srsText.indexOf('<a id="', indexPos + anchor.length)
    if (end < 0) end = srsText.indexOf('\n# ', indexPos)
    if (end < 0) end = srsText.length
    const block = srsText.slice(indexPos, end)
    const norm = (value: string): string =>
      value.replaceAll('|', '/').replace(/\s+/g, ' ').trim()
    const want = norm(current)
    let hit: [number, number] | null = null
    let pos = 0
    for (const line of block.split('\n')) {
      if (norm(line) === want) {
        hit = [pos, pos + line.length]
        break
      }
      pos += line.length + 1
    }
    if (hit === null && want.startsWith(`- **${field}**`)) {
      const fieldPat = new RegExp(`^- \\*\\*${escapeRegExp(field)}\\*\\*\\s*[:：][^\\n]*`, 'm')
      const fm = fieldPat.exec(block)
      if (fm && fm.index !== undefined && norm(fm[0]) === want) {
        hit = [fm.index, fm.index + fm[0].length]
      }
    }
    if (hit === null) {
      errors.push(`row ${idx}: 当前内容在 ${swrId} 中未找到（行已被改动或非本 SWR）：${Array.from(current).slice(0, 60).join('')}`)
      continue
    }
    const indent = /^[ \t]*/.exec(block.slice(hit[0], hit[1]))?.[0] ?? ''
    const newBlock = block.slice(0, hit[0]) + indent + finalVal.trimStart() + block.slice(hit[1])
    srsText = srsText.slice(0, indexPos) + newBlock + srsText.slice(end)
    applied.push(`${swrId}/${field}`)
  }

  if (applied.length > 0) {
    writeFileSync(resolve(cwd, output), srsText, 'utf8')
  }
  return {
    pass: errors.length === 0,
    applied: applied.length,
    applied_examples: applied.slice(0, 5),
    skipped_pending: skippedPending,
    skipped_wontfix: skippedWontfix,
    skipped_empty_final: skippedEmptyFinal,
    errors,
  }
}
