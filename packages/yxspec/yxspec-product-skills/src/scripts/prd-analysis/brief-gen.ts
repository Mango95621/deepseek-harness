/**
 * Extract-worker brief generation for each batch, including L1 hit maps,
 * anchor contracts, protocol inventories, and CLQ decisions.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/prd-analysis/brief-gen
 */

import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  asArray,
  asRecord,
  errorMessage,
  isRecord,
  jsonDumps,
  posixBasename,
  pyStr,
  pyTruthy,
  readUtf8,
  type JsonRecord,
} from './py-compat.ts'
import { dumpYaml, loadYaml } from './yaml-io.ts'
import {
  loadAnchorTemplates,
  matchFileToAnchors,
  matchSentencesToAnchors,
  type AnchorIndex,
  type KeywordIndex,
} from './anchor-index.ts'
import { PKG_ROOT } from './config.ts'

function field(obj: JsonRecord, key: string, fallback: string): string {
  return Object.hasOwn(obj, key) ? pyStr(obj[key]) : fallback
}

function safeFilename(name: string): string {
  let base = posixBasename(name)
  base = base.replaceAll('.md', '')
  let out = ''
  for (const ch of base) {
    if (/^[\p{L}\p{N}]$/u.test(ch) || '._- '.includes(ch)) out += ch
    else out += '_'
  }
  return out.trim().slice(0, 60)
}

/**
 * Load answered/resolved CLQ decisions related to one batch source file.
 * @param filePath - batch source file path.
 * @param cwd - workspace root.
 * @returns related CLQ records sorted with blocking items first.
 */
export function loadRelatedClqs(filePath: string, cwd = '.'): JsonRecord[] {
  const clqPath = resolve(cwd, 'project/inputs/clarify/clq_index.json')
  if (!existsSync(clqPath)) return []
  let items: unknown
  try {
    const data: unknown = JSON.parse(readUtf8(clqPath))
    if (Array.isArray(data)) items = data
    else if (isRecord(data)) {
      items = Object.hasOwn(data, 'items') ? data.items : (Object.hasOwn(data, 'clqs') ? data.clqs : [])
    } else items = []
  } catch (_error) {
    return []
  }
  const batchNorm = pyStr(filePath).replaceAll('\\', '/')
  const related: JsonRecord[] = []
  for (const cRaw of asArray(items)) {
    if (!isRecord(cRaw)) continue
    const c = cRaw
    if (c.status !== 'answered' && c.status !== 'resolved') continue
    const sp = pyStr(c.source_path || '').replaceAll('\\', '/')
    if (!sp) continue
    if (batchNorm.endsWith(`/${sp}`) || batchNorm.endsWith(sp)) related.push(c)
  }
  related.sort((a, b) => {
    const ak = pyStr(a.severity ?? '').toLowerCase().includes('blocking') ? 0 : 1
    const bk = pyStr(b.severity ?? '').toLowerCase().includes('blocking') ? 0 : 1
    return ak - bk
  })
  return related
}

/**
 * Extract protocol command sections carrying `0xNN` codes from a source file.
 * @param filePath - source document path.
 * @returns protocol section records.
 */
export function extractProtocolSections(filePath: string): JsonRecord[] {
  if (!existsSync(filePath) || !statSync(filePath).isFile()) return []
  let text: string
  try {
    text = readUtf8(filePath)
  } catch (_error) {
    return []
  }
  const sections: JsonRecord[] = []
  const re = /^(#{2,4})\s+(?:.*?[（(])?(0x[0-9A-Fa-f]{2,4})(?:[）)])?\s*(.*)$/gm
  for (const m of text.matchAll(re)) {
    const level = (m[1] ?? '').length
    const cmdCode = (m[2] ?? '').toUpperCase()
    let heading = (m[3] ?? '').trim()
    if (!heading) heading = m[0].trim().slice(0, 60)
    const lineNum = text.slice(0, m.index).split('\n').length
    sections.push({
      section: `${'#'.repeat(level)} ${heading}(${cmdCode})`,
      cmd_code: cmdCode,
      heading,
      line_num: lineNum,
    })
  }
  return sections
}

/**
 * Generate the brief markdown for one batch.
 * @param batch - batch-plan entry.
 * @param specId - project spec id.
 * @param anchorIdx - anchor index.
 * @param kwIndex - keyword index.
 * @param outputDir - brief output directory.
 * @param prevExtracted - previously extracted entries for the same file.
 * @param disabledDomains - disabled domain codes.
 * @param mandatoryHintExtra - extra project extraction requirement text.
 * @param l1Deterministic - enable L1 hit-map pre-computation.
 * @param workerParams - worker tunables injected into the brief.
 * @param s2_3MaxItems - S2.3 rendering cap (0 = all).
 * @param unmatchedReqCap - unmatched requirement capture cap.
 * @param cwd - workspace root for relative paths.
 * @returns brief file path in the display form of `outputDir`.
 */
export function genBriefForBatch(
  batch: JsonRecord,
  specId: string,
  anchorIdx: AnchorIndex,
  kwIndex: KeywordIndex,
  outputDir: string,
  prevExtracted: JsonRecord[] | null = null,
  disabledDomains: readonly string[] | null = null,
  mandatoryHintExtra = '',
  l1Deterministic = false,
  workerParams: JsonRecord | null = null,
  s2_3MaxItems = 100,
  unmatchedReqCap = 500,
  cwd = '.',
): string {
  const bid = pyStr(batch.batch_id ?? '')
  const filePath = pyStr(batch.file_path ?? '')
  const lineRange = pyTruthy(batch.line_range) ? pyStr(batch.line_range) : null
  const fileAbs = resolve(cwd, filePath)

  let candidateAnchors = matchFileToAnchors(fileAbs, anchorIdx, kwIndex)
  if (disabledDomains && disabledDomains.length > 0) {
    candidateAnchors = candidateAnchors.filter((aid) => {
      const entry = anchorIdx[aid]
      return entry !== undefined && !disabledDomains.includes(pyStr(entry.domain ?? ''))
    })
  }

  const domainAnchors: Record<string, Array<{ anchor_id: string; name: string; type_code: string }>> = {}
  for (const aid of candidateAnchors) {
    const entry = anchorIdx[aid]
    if (entry === undefined) continue
    const key = `${entry.type_code}:${entry.domain} — ${entry.domain_name}`
    ;(domainAnchors[key] ??= []).push({
      anchor_id: aid,
      name: entry.name,
      type_code: entry.type_code,
    })
  }

  interface AllDomain {
    type_code: string
    domain: string
    name: string
    anchors: number
    hit: number
  }
  const allDoms: Record<string, AllDomain> = {}
  for (const e of Object.values(anchorIdx)) {
    const k = `${pyStr(e.type_code)}:${pyStr(e.domain)}`
    allDoms[k] ??= {
      type_code: pyStr(e.type_code ?? ''),
      domain: pyStr(e.domain ?? ''),
      name: pyStr(e.domain_name ?? ''),
      anchors: 0,
      hit: 0,
    }
    const d = allDoms[k]
    if (d !== undefined) d.anchors += 1
  }
  for (const aid of candidateAnchors) {
    const e = anchorIdx[aid]
    if (e === undefined) continue
    const k = `${pyStr(e.type_code)}:${pyStr(e.domain)}`
    if (allDoms[k] !== undefined) allDoms[k].hit += 1
  }

  const filename = posixBasename(filePath)
  const lineInfo = lineRange ? ` (行范围: ${lineRange})` : ' (全文)'
  const wp = workerParams ?? {}
  let wpBlock = ''
  if (Object.keys(wp).length > 0) {
    const wpLines = Object.entries(wp)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `- **${k}**: ${pyStr(v)}`)
      .join('\n')
    wpBlock = `\n### S0.1 Worker 参数（编排器注入，源自 prd-pipeline-config.yaml extract.worker_params）\n\n${wpLines}\n`
  }
  const partialDirDisplay = `${join(dirname(resolve(cwd, outputDir)), 'partial').replaceAll('\\', '/')}/`

  let brief = `# PRD Extract Brief — Batch ${bid}

## S0 Manifest

- **batch_id**: ${bid}
- **spec_id**: ${specId}
- **file_path**: ${filePath}
- **line_range**: ${lineRange ?? '全文'}
- **output_dir**: ${partialDirDisplay}
- **output_file**: partial-extract-${bid}-${safeFilename(filename)}.md
${wpBlock}
---

## S1 文件上下文

- **文件名**: ${filename}${lineInfo}
- **文件大小**: ${field(batch, 'size_kb', '?')} KB
- **行数**: ${field(batch, 'total_lines', '?')}
- **来源类型**: ${field(batch, 'source_type', 'unknown')}
- **权威等级**: ${field(batch, 'value_authority', 'UNKNOWN')}
- **提取模式**: ${field(batch, 'extraction_mode', 'spec_full')}
- **文档版本**: ${field(batch, 'doc_version', '')}
- **文档日期**: ${field(batch, 'doc_date', '')}
`
  if (pyTruthy(batch.prev_batch)) brief += `- **前序 batch**: ${pyStr(batch.prev_batch)}(同文件,注意去重)\n`
  if (prevExtracted && prevExtracted.length > 0) {
    brief += '\n### 前序 batch 已提取锚点(去重参考)\n\n'
    brief += `以下 ${prevExtracted.length} 个 anchor_id 已在前序 batch 中提取,本 batch 如遇相同锚点应标记为补充条目(非新增):\n\n`
    for (const pe of prevExtracted.slice(0, 30)) {
      brief += `- ${field(pe, 'anchor_id', '?')}: ${field(pe, 'title', '?')}\n`
    }
    if (prevExtracted.length > 30) brief += `- ...(共 ${prevExtracted.length} 条)\n`
  }

  brief += `

---

## S2 锚点类别摘要

本文件经 L1 关键词匹配,涉及以下锚点类别(category):

| Type | Category | 锚点数 |
|------|----------|--------|
`
  for (const [key, aids] of Object.entries(domainAnchors).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    brief += `| ${key} | ${aids.length} |\n`
  }
  if (Object.keys(domainAnchors).length === 0) brief += '| — | (无 L1 匹配) | 0 |\n'

  const fRows = Object.values(allDoms)
    .filter(d => d.type_code === 'F')
    .sort((a, b) => (a.type_code !== 'F' ? 1 : 0) - (b.type_code !== 'F' ? 1 : 0)
      || (a.domain < b.domain ? -1 : a.domain > b.domain ? 1 : 0))
    .map(d => `| ${d.type_code}:${d.domain} | ${d.name.slice(0, 30)} | ${d.anchors} | `
      + `${d.hit ? `✅ ${d.hit}` : '— 未命中'} |`)
    .join('\n')
  const nfrUnhit = Object.values(allDoms)
    .filter(d => d.type_code !== 'F' && !d.hit)
    .sort((a, b) => (a.type_code < b.type_code ? -1 : a.type_code > b.type_code ? 1 : 0)
      || (a.domain < b.domain ? -1 : a.domain > b.domain ? 1 : 0))
    .map(d => `${d.type_code}:${d.domain} ${d.name.slice(0, 16)}`)
    .join('、')
  brief += `
## S2.1 功能域全景（含未命中类别）

⚠ **提取要求（产品无关通用）**：下表为功能模板全量类别。**未命中类别若源文出现语义对应内容，仍须提取**并标注对应 anchor_id；源文确实不含的类别不得臆造。协议原文层/规格条款必须全量提取（本产品**解析/采集/转发侧** in_scope；对端设备/物理层实现侧 out_of_scope，以 yxspec.json 的 product_scope 描述性字段为准）。**CAN/通讯矩阵类文档先执行「节点收发归属过滤」**：仅本产品节点列标记 Rx/Tx 的报文收录；本产品节点不在收发节点列的工作表（他节点私有矩阵）整表不提取并登记 table_row_skips——详见 extract-worker.md §2。

| Type:Category | 类别名称 | 锚点数 | L1 命中 |
|---|---|---|---|
${fRows}
`
  if (nfrUnhit) {
    brief += `
> **未命中 NFR 类别**（语义对应内容出现时同样须提取）：${nfrUnhit}

`
  }
  if (mandatoryHintExtra) {
    brief += `
> **项目补充提取要求**（yxspec.json extract.mandatory_hint_extra，项目自维护）：${mandatoryHintExtra}

`
  }

  brief += `
<details>
<summary>候选锚点明细(共 ${candidateAnchors.length} 个 — R10② 全量不截断)</summary>

| Anchor ID | Name | Type | Keywords |
|-----------|------|------|----------|
`
  for (const aid of candidateAnchors) {
    const entry: JsonRecord = anchorIdx[aid] ?? {}
    const kws = asArray(entry.keywords)
    let kwStr = kws.slice(0, 8).map(pyStr).join(', ')
    if (kws.length > 8) kwStr += ` ...(+${kws.length - 8})`
    brief += `| ${aid} | ${field(entry, 'name', '?')} | ${field(entry, 'type_code', '?')} | ${kwStr} |\n`
  }

  const vaLines: string[] = []
  for (const aid of candidateAnchors) {
    const entry: JsonRecord = anchorIdx[aid] ?? {}
    const va = asArray(entry.value_anchors)
    const dis = pyStr(entry.disambiguation || '').trim()
    const sb = entry.scope_boundary || {}
    if (!(va.length > 0 || dis || pyTruthy(sb))) continue
    vaLines.push(`### ${aid} ${field(entry, 'name', '?')}`)
    if (va.length > 0) {
      for (const pRaw of va.slice(0, 8)) {
        if (!isRecord(pRaw)) continue
        const pn = pyStr(pRaw.param || '').slice(0, 40)
        const pv = pyStr(pRaw.value || '').slice(0, 60)
        const ps = pyStr(pRaw.source || '').slice(0, 30)
        const ss = ps ? ` (源:${ps})` : ''
        vaLines.push(`- VA: ${pn} = ${pv}${ss}`)
      }
    }
    if (dis) vaLines.push(`- DIS: ${dis.slice(0, 160)}`)
    if (isRecord(sb)) {
      const inc = asArray(sb.includes).slice(0, 5).map(x => pyStr(x).slice(0, 40))
      const exc = asArray(sb.excludes).slice(0, 5).map(x => pyStr(x).slice(0, 40))
      if (inc.length > 0) vaLines.push(`- SCOPE-IN: ${inc.join('; ')}`)
      if (exc.length > 0) vaLines.push(`- SCOPE-OUT: ${exc.join('; ')}`)
    }
  }
  if (vaLines.length > 0) {
    brief += `
### 锚点契约（P0-1 内联 — 参数 / 消歧 / 边界）

> 下列为**本文件候选锚点**的契约字段，已内联，**无需再读 \`anchor_index.json\`**。
> \`VA\` = value_anchors（步骤 6 参数填充的取值契约）；\`DIS\` = disambiguation（步骤 4 L2 消歧）；
> \`SCOPE-IN/OUT\` = scope_boundary（步骤 4 范围判定）。

`
    brief += `${vaLines.join('\n')}\n`
  }

  if (candidateAnchors.length < 5) {
    const allRows = Object.keys(anchorIdx).sort()
      .filter((a) => {
        const e = anchorIdx[a]
        return e !== undefined && pyTruthy(e.type_code) && !pyTruthy(e.form_excluded)
      })
      .map((a) => {
        const e = anchorIdx[a] ?? {}
        return `| ${a} | ${field(e, 'name', '?').slice(0, 34)} | `
          + `${field(e, 'type_code', '?')}:${field(e, 'domain', '?')} |`
      })
      .join('\n')
    brief += `
### 兜底锚点表（P0-1b — 本文件 L1 候选仅 ${candidateAnchors.length} 个）

> ⚠ 本文件 L1 关键词匹配命中极少。上表候选不足时，**以下为全量锚点紧凑表**
> （仅 id / 名称 / 类型:域，无关键词），供你判断源文内容归属；**无需再读 \`anchor_index.json\`**。
> 若命中某锚点，其 \`value_anchors\` / \`disambiguation\` 请按锚点名称与类型自行判定，
> 或将该锚点记入 \`_meta.usage.phase_seconds.note\` 供编排器复核。

| Anchor ID | Name | Type:Domain |
|---|---|---|
${allRows}
`
  }

  brief += `
</details>
`

  if (l1Deterministic) {
    const l1Result = matchSentencesToAnchors(fileAbs, anchorIdx, kwIndex, {
      scopeAnchors: candidateAnchors,
      lineRange: batch.line_range === undefined || batch.line_range === null ? null : pyStr(batch.line_range),
      unmatchedReqCap,
    })
    const l1s = asRecord(l1Result.stats)
    const hitmapDisplay = join(outputDir, `l1-hitmap-${bid}.json`)
    mkdirSync(dirname(resolve(cwd, hitmapDisplay)), { recursive: true })
    writeFileSync(resolve(cwd, hitmapDisplay), jsonDumps(l1Result, 1), 'utf8')
    const hitEntries = Object.entries(l1Result.hits)
    const sortedHits = hitEntries.sort((a, b) => {
      const aHas = a[1].some(h => pyTruthy(h.strong) && (h.req ?? true)) ? 0 : 1
      const bHas = b[1].some(h => pyTruthy(h.strong) && (h.req ?? true)) ? 0 : 1
      return aHas - bHas || b[1].length - a[1].length
    })
    const strongHit = sortedHits.filter(([, hl]) => hl.some(h => pyTruthy(h.strong) && (h.req ?? true))).length
    const hitRatePct = Number(l1s.hit_rate ?? 0) * 100
    const totalA = Object.values(anchorIdx).filter(e => pyTruthy(e.type_code) && !pyTruthy(e.form_excluded)).length
    const nExcl = Object.keys(anchorIdx).length - totalA
    const hasFb = candidateAnchors.length < 5
    let ceilingBlock = ''
    if (totalA > 0) {
      const ceil = hasFb ? totalA : candidateAnchors.length
      const ceilNote = hasFb
        ? `本批已内联**全量兜底锚点表**（P0-1b）⇒ 可达上限 = 在用锚点 **${totalA}** 个`
          + '（注意兜底表**无 keywords**，语义匹配只能靠名称与类型）'
        : `本批**未**内联兜底表 ⇒ 可达上限 = 候选集 **${candidateAnchors.length}** 个`
      const outDirPosix = outputDir.replaceAll('\\', '/')
      ceilingBlock = '> ⛔ **锚点可达上限（R3，2026-09-17）**：P0-1 下 worker **禁止读 '
        + '`anchor_index.json`**，锚点信息只能来自本 brief。' + `${ceilNote}。\n`
        + `> ⇒ **本批 worker 可挂载的锚点上限 = ${ceil} 个**`
        + `（**在用锚点共 ${totalA} 个**；另有 ${nExcl} 个 \`form_excluded\` 本产品形态不适用）。\n`
        + '> ✅ **上限不足时的唯一补锚点路径（R1a）**：Read '
        + `\`${outDirPosix}/anchor_reference_compact.md\``
        + `（**1 次 Read**，**在用锚点 ${totalA} 个**，含 keywords / VA / DIS / SCOPE-OUT；`
        + `约 ${totalA} 行，远低于 Read 2000 行上限）。\n`
        + '> ⛔ 仍**禁止**读 `anchor_index.json`（523 KB / 15,924 行 / 8 次往返）——改用上述紧凑表。\n'
        + '> ⚠ 这是**硬上限，不是覆盖率** —— 多数锚点与本文件无关；但反过来说，'
        + '**源文真正需要的锚点若不在集合内，就永远挂不上**。\n'
        + '> 实测（2026-09-17 受控实验）：batch-01 上限 25，而用全量索引实测需要 **34**，'
        + '即**结构性缺口 9 个** ⇒ 天花板过低应扩候选（见整改 §R1a/R2）。\n'
        + '> 源文内容若属于集合之外的锚点，**只能落 `UNMATCHED`**；且该状态**不可由 '
        + 'domain-judge 还原为锚点**（domain-judge 只补『域』不补『锚点』）。'
    }

    brief += `
---

## S2.2 L1 确定性 hit-map（锚点归类建议 — A1 模式，代码预跑非 AI 判定）

> **统计**（配套-1 命中率监控）: 候选锚点 ${field(l1s, 'candidate_anchor_count', '?')} / 命中锚点 ${pyStr(l1s.anchor_hit_count)}
> (命中率 ${hitRatePct.toFixed(1)}%) / 有效强命中锚点 ${strongHit} / 命中句 ${pyStr(l1s.hit_sentences)}/${pyStr(l1s.total_sentences)}
> / 行分类: 正文 ${pyStr(l1s.body_lines)} + 表格 ${pyStr(l1s.table_lines)} + 元数据 ${pyStr(l1s.meta_lines)}

${ceilingBlock}

> **content-first（2026-09-01）锚点是归类建议，非提取准入**：锚点关键词仅建议功能域/类别标签，
> **不控制行是否被提取**。所有含需求信号的行（锚点命中或无锚点，见 S2.4）都必须提取/登记/
> 结构化 skip 三选一。锚点未命中的真需求 → UNMATCHED 捕获（anchor_id 可 PENDING），由
> domain-judge 归类。锚点关键词缺失不成为"不提取"理由——宁可 UNMATCHED 也不丢需求。

**任务规则（消费本清单，替代自行跑 L1 关键词匹配）**：

1. 下表每个 \`Strong=✓ 且 Req=✓\` 的 anchor_id 是**硬任务**：必须产出 ≥1 条 entry，
   或在 \`_meta.l1_task_skips\` 写结构化 skip（\`{anchor, hit_line_no, reason_class, reason}\`，
   reason_class ∈ \`out_of_scope / non_function / duplicate_covered / weak_signal\`）——
   C-G5-7 对账门会逐条核销，无 entry 且无 skip → **FAIL 打回**。
2. \`Strong=✓ 但 Req=—\`（泛词命中、句子无需求句特征）自动降为 L2 消歧参考——结合上下文
   判断；确属需求时正常产出条目，否则不强制。
3. \`Strong=—\` 的命中行 = L2 消歧参考（不强制出条目）。
4. **hit-map 是任务清单非内容替代**：参数提取/value_anchors 取值必须 Read 源文件对应行号段的完整上下文。
5. 未出现在 hit-map 但源文有功能语义的内容仍走 UNMATCHED 捕获兜底（anchor_id="UNMATCHED" + unmatched_category，不可省略）；
   §S2.3 无锚点命中的需求句清单是本项的重点线索（已具备需求句特征但零锚点命中）。
6. **参数契约优先（FB-PRD-PARAMKEY-20260903-001 WP2）**：「参数契约」列非空的锚点，params 键名
   **必须逐字沿用契约 param 名**（禁近义变体）；契约未覆盖的参数才允许按源文原词中文新键
   （协议字面量保留英文原样）；禁生造英文 snake_case 键（C-G5-3b 门禁拦截）。

| Anchor ID | Name | 参数契约 | Strong | Req | 命中 | 命中行号 | 代表句 |
|-----------|------|----------|:------:|:---:|:----:|----------|--------|
`
    for (const [aid, hitlist] of sortedHits) {
      const e: JsonRecord = anchorIdx[aid] ?? {}
      const strongMark = hitlist.some(h => pyTruthy(h.strong)) ? '✓' : '—'
      const reqMark = hitlist.some(h => h.req ?? true) ? '✓' : '—'
      let lnos = hitlist.slice(0, 8).map(h => `L${pyStr(h.line_no)}`).join(', ')
      if (hitlist.length > 8) lnos += ` ...(+${hitlist.length - 8})`
      const rep = pyStr(hitlist[0]?.sentence || '').replaceAll('|', '\\|').slice(0, 46)
      const va = asArray(e.value_anchors)
      let contract = va
        .filter(v => isRecord(v) && pyTruthy(v.param))
        .map(v => pyStr((v as JsonRecord).param))
        .join('/') || '—'
      contract = contract.replaceAll('|', '\\|').slice(0, 60)
      brief += `| ${aid} | ${field(e, 'name', '?')} | ${contract} | ${strongMark} | ${reqMark} `
        + `| ${hitlist.length} | ${lnos} | ${rep} |\n`
    }
    brief += '\n'

    const allUnmatched = asArray(l1Result.unmatched_req).map(asRecord)
    const unmatchedReq = s2_3MaxItems <= 0 ? allUnmatched : allUnmatched.slice(0, s2_3MaxItems)
    if (unmatchedReq.length > 0) {
      const totalNote = allUnmatched.length > unmatchedReq.length ? `（共 ${allUnmatched.length} 条）` : ''
      const readNote = s2_3MaxItems > 0 && allUnmatched.length > unmatchedReq.length
        ? `  \n> **完整清单见 \`l1-hitmap-${bid}.json\`**（本表仅渲染前`
          + ` ${unmatchedReq.length} 条；行数超限的其余需求句须读 hit-map 全量，禁止跳过）`
        : ''
      brief += `
## S2.3 无锚点命中的需求句提示（${unmatchedReq.length} 条${totalNote} — Step 8 捕获重点）

> 以下句子具备需求句特征（指令码/模态动词/数值单位/行为动词/协议字段定义）但**零锚点关键词命中**
> ——优先 Read 这些行号的完整上下文，语义可锚定则提取为对应类别条目（无法锚定的按
> UNMATCHED 兜底登记），禁止直接忽略。${readNote}

| 行号 | 类型 | 句子（截断） |
|------|------|--------------|
`
      for (const u of unmatchedReq) {
        const ut = pyStr(u.sentence || '').replaceAll('|', '\\|')
        brief += `| L${pyStr(u.line_no)} | ${pyStr(u.kind)} | ${ut} |\n`
      }
      brief += '\n'
    }

    const lr = asArray(l1Result.line_register).map(asRecord)
    const lrCands = lr.filter((r) => {
      const anchors = asArray(r.anchors)
      return r.disposition === 'unmatched_candidate' && anchors.length === 0
        && (pyTruthy(r.strong) || Number(r.req_score ?? 0) >= 1)
    })
    if (lrCands.length > 0) {
      brief += `
## S2.4 无锚点命中但具需求信号的行（${lrCands.length} 条 — Step 8 强制三选一）

> **content-first 硬任务**：以下行**零锚点命中**但具独立需求信号（需求句特征/协议字段定义/
> 表格行为描述列）——逐条三选一：①产出条目（anchor_id 可 UNMATCHED 走 domain-judge）
> ②\`unmatched_capture\` 登记 ③\`_meta.table_row_skips\` 结构化 skip（含行号+理由）。
> 三条通道都不走 = C-G5-8 FAIL。全量登记（含锚点命中行，供 C-G5-7 对账）见
> \`l1-hitmap-${bid}.json\` → \`line_register\`。

| 行号 | strong | score | 锚点命中 | 句子（截断） |
|------|:------:|:-----:|:--------:|--------------|
`
      for (const r of lrCands.slice(0, 100)) {
        const rs = pyStr(r.sentence || '').replaceAll('|', '\\|')
        const ra = asArray(r.anchors).map(pyStr).join(',').slice(0, 18) || '-'
        const rt = pyTruthy(r.strong) ? 'S' : '·'
        brief += `| L${pyStr(r.line_no)} | ${rt} | ${pyStr(r.req_score ?? 0)} `
          + `| ${ra} | ${rs} |\n`
      }
      if (lrCands.length > 100) {
        brief += `| … | | | | 其余 ${lrCands.length - 100} 条见 hitmap line_register |\n`
      }
      brief += '\n'
    }
  }

  brief += `
---

## S3 输出约束

1. 输出格式:YAML frontmatter(\`_meta\` + \`entries[]\`)
2. 每条目必须含字段:anchor_id / temp_id / name / description / priority / acceptance_criteria / source / params / tags / derived_from / confidence
3. 临时编号格式:\`TMP-${bid}-${specId}-{SEQ:3}\`
4. 执行 Agent 质量规则(EQ/WQ 规则，Step 11)+ G5 六项确定性自检(Step 12，\`pipeline.py extract-file\`)
5. UNMATCHED 条目(anchor_id="UNMATCHED" + unmatched_category,无法匹配锚点模板)保留不丢弃,merge 后进 A.2 开放问题表人工裁决
`

  const protoSections = extractProtocolSections(fileAbs)
  const ap = `${PKG_ROOT}/prompts/extract-worker.md`
  brief += `
---

## S4 Agent 文件引用

执行前 Read: \`${ap}\`

输入参数:
- batch_id: ${bid}
- file_path: ${filePath}
- line_range: ${lineRange ?? 'null'}
- output_dir: ${partialDirDisplay}
- spec_id: ${specId}
`
  if (protoSections.length > 0) {
    const sectionCount = protoSections.length
    brief += '\n---\n\n'
    brief += '## S5 协议命令清单(确定性覆盖检查)\n\n'
    brief += `> **强制规则**: 以下是从源文档中确定性提取的全部 ${sectionCount} 个协议命令/消息章节(0xNN 指令码)。\n`
    brief += '> Worker **必须**逐条处理 -- 每条命令三选一: ①匹配到 anchor_id 生成条目; ②标记为 UNMATCHED(unmatched_category); ③主体命中 product_scope.out_of_scope 时按范围外处置(out_of_scope skip, 计入 _meta.l1_task_skips, 不算漏提)。\n'
    brief += '> **禁止跳过**任何一条(①/②/③ 任一处置均视为已处理)。此清单是确定性扫描结果,不依赖 AI 注意力。\n\n'
    brief += '| # | 命令码 | 章节 | 处理状态 |\n'
    brief += '|---|--------|------|:------:|\n'
    protoSections.forEach((sec, index) => {
      brief += `| ${index + 1} | \`${pyStr(sec.cmd_code)}\` | ${pyStr(sec.heading).slice(0, 50)} | [ ] 待处理 |\n`
    })
    brief += '\n'
    brief += '> Worker 完成后,必须在 _meta.protocol_section_coverage 中逐条记录处理结果。\n'
    brief += '> 任一条未在 entries、unmatched_capture 或 out_of_scope skip 中出现 -> self_check.passed = false,打回重做。\n'
  }

  const clqs = loadRelatedClqs(filePath, cwd)
  if (clqs.length > 0) {
    brief += '\n---\n\n'
    brief += '## S6 澄清决议（CLQ — V1.1 集成，强制消费）\n\n'
    brief += '> **强制规则**: 以下 CLQ 决议为已澄清结论，覆盖源文表述。Extract 必须按 EQ-10 消费：\n'
    brief += '> 1. CLQ 决议值覆盖源原值（如系统电压 44/55/66V 覆盖源表述）；\n'
    brief += '> 2. CLQ-only 修订（源中无该值）→ 必须有注入值才产出，无注入值标 [CLQ-MISSING] 登记 OI；\n'
    brief += '> 3. 禁止按源原值静默产出与决议冲突的条目。\n\n'
    brief += '| CLQ-ID | 严重度 | 状态 | 决议值 | 说明 |\n'
    brief += '|--------|:------:|:----:|--------|------|\n'
    for (const c of clqs) {
      brief += `| ${pyStr(c.clq_id)} | ${field(c, 'severity', '?')} | `
        + `${field(c, 'status', '?')} | ${pyStr(c.answer || '').replaceAll('|', '\\|').slice(0, 80)}`
        + ` | ${pyStr(c.description || '').replaceAll('|', '\\|').slice(0, 60)} |\n`
    }
    brief += '\n> Worker 完成后必须在 _meta.clq_applied 中记录每条 CLQ 的应用状态。\n'
  }

  const briefDisplay = join(outputDir, `brief-batch-${bid}.md`)
  mkdirSync(dirname(resolve(cwd, briefDisplay)), { recursive: true })
  writeFileSync(resolve(cwd, briefDisplay), brief, 'utf8')
  return briefDisplay
}

/**
 * Write the compact anchor reference table used by workers when brief
 * candidates are insufficient.
 * @param anchorIdx - anchor index.
 * @param outputDir - output directory.
 * @param cwd - workspace root.
 * @param outputLines - optional collector for printed output.
 * @returns compact reference file path.
 */
export function writeCompactAnchorReference(
  anchorIdx: AnchorIndex,
  outputDir: string,
  cwd = '.',
  outputLines: string[] | null = null,
): string {
  const refDisplay = join(outputDir, 'anchor_reference_compact.md')
  const refAbs = resolve(cwd, refDisplay)
  mkdirSync(dirname(refAbs), { recursive: true })
  const esc = (s: unknown): string => pyStr(s).replaceAll('|', '\\|').replaceAll('\n', ' ').trim()
  const nExcluded = Object.values(anchorIdx).filter(e => pyTruthy(e.form_excluded)).length
  const lines = [
    '# 紧凑锚点参考表（R1a，2026-09-17）— 本产品形态【在用的全部】锚点，一行一锚点',
    '',
    '> **用途**：当 brief 的候选锚点不足以覆盖源文（见 brief §S2.2「锚点可达上限」块）时，',
    '> **Read 本文件 1 次**即可获得全部在用锚点及其 keywords / VA / DIS / SCOPE-OUT，',
    '> 用于 Step 4 L2 语义消歧 —— **无需再读 `anchor_index.json`**（523 KB / 15,924 行 / 8 次往返）。',
    '>',
    `> **收录范围**：\`anchor_index.json\` 共 ${Object.keys(anchorIdx).length} 个锚点，其中 **${nExcluded} 个 \`form_excluded\`**`,
    '> （本产品形态不适用）已排除，**本表收录其余在用锚点**。',
    '> 注意：与 `anchor_index.json` 的原始全量相比，本表**刻意不含 form_excluded 锚点** ——',
    '> 这是**正确性保证**而非遗漏（实测 Arm B 读原始索引时误用了 `R-10-001`，该锚点 `form_excluded: true`）。',
    '>',
    '> 字段：`KW`=keywords（L1 匹配词）｜`VA`=value_anchors（参数取值契约）',
    '> ｜`DIS`=disambiguation（消歧边界）｜`OUT`=scope_boundary.out（排除项）',
    '',
    '| Anchor ID | 名称 | 类型:域 | KW | VA | DIS | OUT |',
    '|---|---|---|---|---|---|---|',
  ]
  let n = 0
  for (const a of Object.keys(anchorIdx).sort()) {
    const e = anchorIdx[a]
    if (e === undefined || pyTruthy(e.form_excluded)) continue
    if (!pyTruthy(e.type_code)) continue
    const kws = asArray(e.keywords)
    let kwS = kws.slice(0, 14).map(esc).join(', ')
    if (kws.length > 14) kwS += ` …(+${kws.length - 14})`
    const vaParts: string[] = []
    for (const v of asArray(e.value_anchors).slice(0, 6)) {
      if (isRecord(v)) {
        const pn = pyTruthy(v.param) ? v.param : (pyTruthy(v.name) ? v.name : '?')
        const pv = v.value ?? ''
        vaParts.push(`${esc(pn)}=${esc(pv)}`)
      } else {
        vaParts.push(esc(v))
      }
    }
    const vaS = vaParts.join('; ')
    const disS = esc(e.disambiguation || '')
    const sb = e.scope_boundary || {}
    const outV = isRecord(sb) ? sb.out : undefined
    const outS = Array.isArray(outV) ? outV.map(esc).join('; ') : esc(outV || '')
    lines.push(
      `| ${a} | ${esc(field(e, 'name', '?'))} | ${esc(e.type_code)}:${esc(e.domain)} `
      + `| ${kwS} | ${vaS} | ${disS} | ${outS} |`,
    )
    n += 1
  }
  writeFileSync(refAbs, `${lines.join('\n')}\n`, 'utf8')
  const kb = statSync(refAbs).size / 1024
  const msg = `  [R1a] 紧凑锚点参考表: ${posixBasename(refDisplay)} — ${n} 锚点 / ${lines.length} 行 / ${kb.toFixed(1)} KB `
    + '(1 次 Read 可读完；原 anchor_index.json 为 15,924 行需 8 次)'
  if (outputLines !== null) outputLines.push(msg)
  return refDisplay
}

/**
 * Generate all briefs plus anchor-file hints and the compact reference table.
 * @param batchPlanPath - batch-plan.yaml path.
 * @param anchorTemplatesDir - anchor template directory.
 * @param productType - product form family.
 * @param specId - project spec id.
 * @param outputDir - brief output directory.
 * @param disabledDomains - disabled domain codes.
 * @param mandatoryHintExtra - extra extraction requirement text.
 * @param l1Deterministic - enable L1 hit maps.
 * @param workerParams - worker tunables.
 * @param s2_3MaxItems - S2.3 rendering cap.
 * @param unmatchedReqCap - unmatched requirement cap.
 * @param cwd - workspace root.
 * @param outputLines - optional collector for printed output.
 * @returns generated brief paths.
 */
export function genAllBriefs(
  batchPlanPath: string,
  anchorTemplatesDir: string,
  productType: string,
  specId: string,
  outputDir: string,
  disabledDomains: readonly string[] | null = null,
  mandatoryHintExtra = '',
  l1Deterministic = false,
  workerParams: JsonRecord | null = null,
  s2_3MaxItems = 100,
  unmatchedReqCap = 500,
  cwd = '.',
  outputLines: string[] | null = null,
): string[] {
  const lines = outputLines ?? []
  const plan = asRecord(loadYaml(readUtf8(resolve(cwd, batchPlanPath))))
  const [anchorIdx, kwIndex] = loadAnchorTemplates(resolve(cwd, anchorTemplatesDir), productType)
  const batches = asArray(plan.batches).map(asRecord)
  const allFiles = [...new Set(batches.map(b => pyStr(b.file_path ?? '')))].sort()
  const anchorFiles: Record<string, string[]> = {}
  for (const fp of allFiles) {
    let hits: string[]
    try {
      hits = matchFileToAnchors(resolve(cwd, fp), anchorIdx, kwIndex)
    } catch (_error) {
      hits = []
    }
    for (const aid of hits) (anchorFiles[aid] ??= []).push(fp)
  }
  const hintsDisplay = join(outputDir, 'anchor-file-hints.yaml')
  mkdirSync(dirname(resolve(cwd, hintsDisplay)), { recursive: true })
  const multi: Record<string, string[]> = {}
  const single: Record<string, string[]> = {}
  for (const a of Object.keys(anchorFiles).sort()) {
    const fs = anchorFiles[a] ?? []
    if (fs.length >= 2) multi[a] = fs.map(f => posixBasename(f))
    else if (fs.length === 1) single[a] = fs.map(f => posixBasename(f))
  }
  writeFileSync(resolve(cwd, hintsDisplay), dumpYaml({
    generated_by: 'brief_gen.gen_all_briefs (K-11/R-04 anchor-file pre-matching)',
    total_files: allFiles.length,
    anchors_with_hits: Object.keys(anchorFiles).length,
    multi_file_anchors: multi,
    single_file_anchors: single,
  }, { sortKeys: false }), 'utf8')
  lines.push(`  [K-11] anchor-file-hints.yaml: 命中锚点 ${Object.keys(anchorFiles).length}｜`
    + `多文件 ${Object.keys(multi).length}｜单文件 ${Object.keys(single).length}`)

  try {
    writeCompactAnchorReference(anchorIdx, outputDir, cwd, lines)
  } catch (error) {
    lines.push(`  [R1a][WARN] 紧凑锚点参考表生成失败（不阻塞，worker 将退回 brief 候选集）: ${errorMessage(error)}`)
  }

  const briefPaths: string[] = []
  const prevCache: Record<string, JsonRecord[]> = {}
  for (const batch of batches) {
    const filePath = pyStr(batch.file_path ?? '')
    const prev = prevCache[filePath] ?? []
    const bp = genBriefForBatch(
      batch,
      specId,
      anchorIdx,
      kwIndex,
      outputDir,
      prev,
      disabledDomains,
      mandatoryHintExtra,
      l1Deterministic,
      workerParams,
      s2_3MaxItems,
      unmatchedReqCap,
      cwd,
    )
    briefPaths.push(bp)
  }
  return briefPaths
}

/** Alias of {@link genBriefForBatch} using the original script name. */
export const gen_brief_for_batch = genBriefForBatch

/** Alias of {@link loadRelatedClqs} using the original script name. */
export const _load_related_clqs = loadRelatedClqs

/** Alias of {@link safeFilename} using the original script name. */
export const _safe_filename = safeFilename

/** Alias of {@link extractProtocolSections} using the original script name. */
export const _extract_protocol_sections = extractProtocolSections

/** Alias of {@link writeCompactAnchorReference} using the original script name. */
export const write_compact_anchor_reference = writeCompactAnchorReference

/** Alias of {@link genAllBriefs} using the original script name. */
export const gen_all_briefs = genAllBriefs
