/**
 * Mapping step: entry gate, shard brief generation, shard merge, and protocol cohesion gate.
 * Converted from `mapping-shard-parallel.py`.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/arch/mapping-shard-parallel
 */

import { existsSync, globSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Closed CLQ statuses. */
const CLOSED_CLQ_STATUS = new Set(['answered', 'closed', 'resolved', 'dismissed'])

/** Protocol-implementation action keywords (generic engineering vocabulary only). */
// oxlint-disable-next-line @stylistic/max-len
const CODEC_RE = /报文|帧|组帧|解帧|组包|解包|打包|拆包|拼包|封包|编解码|解析|解码|编码|主题|topic|订阅|发布|连接|心跳|保活|重连|登录|注册|鉴权|指令字|TLV|位域|透传|校验|协议|接口|QoS|ClientID|Broker|路由|Topic/i

/** Business-orchestration action keywords. */
const BIZ_RE = /上报|触发|策略|周期|调度|状态机|联动|判定|补发|去重|频控|处理|响应|管理|存储|持久化/i

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/** Whether an unknown value is a JSON object record. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Message text from an unknown thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Lexicographic string comparison. */
function compareStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** Convert path separators to POSIX slash form. */
function toPosix(value: string): string {
  return value.replaceAll('\\', '/')
}

/** Path display equivalent to Python `str(Path(value))` for the common cases. */
function displayPath(value: string): string {
  const posix = toPosix(value)
  if (posix.length > 1 && posix.endsWith('/')) return posix.replace(/\/+$/, '')
  return posix
}

/** Python-style repr of a list of strings. */
function pyList(items: string[]): string {
  const repr = (value: string): string => {
    const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
    const escaped = value.replaceAll('\\', '\\\\').replaceAll(quote, `\\${quote}`)
      .replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t')
    return `${quote}${escaped}${quote}`
  }
  return `[${items.map(item => repr(item)).join(', ')}]`
}

/** Glob matches relative to one base directory, returned as display and absolute paths. */
function globIn(baseDisplay: string, baseAbs: string, pattern: string): { display: string; abs: string }[] {
  return globSync(pattern, { cwd: baseAbs })
    .map(rel => ({
      display: toPosix(join(baseDisplay, rel)),
      abs: resolve(baseAbs, rel),
    }))
    .sort((a, b) => compareStr(a.display, b.display))
}

/** Glob pattern relative to the workspace root, returned as POSIX relative paths. */
function globWorkspace(cwd: string, pattern: string): string[] {
  return globSync(pattern, { cwd }).map(item => toPosix(item)).sort(compareStr)
}

/** Find the current track marker by walking up from the workspace root. */
function currentTrack(cwd: string): string {
  let dir = cwd
  for (;;) {
    for (const rel of ['project/runtime/swe-arch/track_current', 'project/runtime/swe-analysis/track_current']) {
      const file = join(dir, rel)
      if (existsSync(file) && statSync(file).isFile()) {
        let text = ''
        try {
          text = readFileSync(file, 'utf8').trim()
        } catch (_error) {
          // Unreadable markers fall through to the next candidate.
          text = ''
        }
        if (text) return text
      }
    }
    const parent = dirname(dir)
    if (parent === dir) return ''
    dir = parent
  }
}

/** Normalize layer keys (`HAL/DRV` → `HAL_DRV`) for the generator contract. */
function normLayer(layer: unknown): string {
  if (typeof layer !== 'string' || !layer) return ''
  const upper = layer.trim().toUpperCase().replace(/[ /-]+/g, '_')
  return upper.replace(/_+/g, '_')
}

/** Discover SW-SRS main documents across single-layer and per-track layouts. */
function srsMainDocs(
  cwd: string,
  srsDir: string,
  pattern: string,
  excludePrefixes: string,
): { display: string; abs: string }[] {
  const dirAbs = resolve(cwd, srsDir)
  if (!existsSync(dirAbs) || !statSync(dirAbs).isDirectory()) return []
  const prefixes = excludePrefixes.split(',').map(item => item.trim()).filter(item => item.length > 0)
  const hit = (baseDisplay: string, baseAbs: string): { display: string; abs: string }[] =>
    globIn(baseDisplay, baseAbs, pattern)
      .filter(item => !prefixes.some(prefix => basename(item.display).startsWith(prefix)))
  const track = currentTrack(cwd)
  if (track) {
    const trackAbs = resolve(dirAbs, track)
    if (existsSync(trackAbs) && statSync(trackAbs).isDirectory()) {
      const got = hit(toPosix(join(srsDir, track)), trackAbs)
      if (got.length > 0) return got
    }
  }
  const got = hit(toPosix(srsDir), dirAbs)
  if (got.length > 0) return got
  return globIn(toPosix(srsDir), dirAbs, `**/${pattern}`)
    .filter(item => !prefixes.some(prefix => basename(item.display).startsWith(prefix)))
}

/** Read the newest upstream review report and its verdict. */
function reviewVerdict(cwd: string, reviewGlob: string): { name: string; verdict: string } {
  let cands = reviewGlob ? globWorkspace(cwd, reviewGlob) : []
  if (cands.length === 0) {
    const track = currentTrack(cwd)
    if (track) {
      const posix = toPosix(reviewGlob)
      const slash = posix.lastIndexOf('/')
      const dir = slash >= 0 ? posix.slice(0, slash) : '.'
      const name = slash >= 0 ? posix.slice(slash + 1) : posix
      const inserted = dir === '.' ? `${track}/${name}` : `${dir}/${track}/${name}`
      cands = globWorkspace(cwd, inserted)
    }
  }
  if (cands.length === 0) return { name: '', verdict: '' }
  const newest = cands[cands.length - 1] ?? ''
  let text: string
  try {
    text = readFileSync(resolve(cwd, newest), 'utf8')
  } catch (_error) {
    // Unreadable newest report still reports its name with an empty verdict.
    return { name: basename(newest), verdict: '' }
  }
  const match = /^\s*(?:final_verdict|verdict)\s*[:：=]\s*([A-Za-z_-]+)/m.exec(text)
  return {
    name: basename(newest),
    verdict: match ? (match[1] ?? '').trim().toLowerCase() : '',
  }
}

/** Build the payload emitted by `--json` modes. */
function emit(payload: JsonRecord, asJson: boolean, extra: string[] = []): ScriptResult {
  const lines = [...extra]
  if (asJson) lines.push(JSON.stringify(payload))
  return { exitCode: 0, output: lines.join('\n'), data: payload }
}

/**
 * Run the mapping entry gate.
 * @param args - validated parameters.
 * @param cwd - workspace root.
 * @returns exit code and JSON payload.
 */
function gateEntry(args: Args, cwd: string): ScriptResult {
  const previewPath = resolve(cwd, args.preview)
  if (existsSync(previewPath) && statSync(previewPath).isFile()
    && readFileSync(previewPath, 'utf8').includes('freeze_status: confirmed')) {
    return {
      exitCode: 2,
      output: '[mapping] BLOCK：preview 已含 freeze_status: confirmed（映射已冻结）；'
        + '重跑需 /yxspec:change 或显式 --rebuild 授权，禁止直接重入 mapping',
    }
  }
  const srs = srsMainDocs(cwd, args.srsDir, args.srsPattern, args.srsExcludePrefixes)
  if (srs.length === 0) {
    return {
      exitCode: 2,
      output: `[mapping] BLOCK：${args.srsDir}/${args.srsPattern} 无 SW-SRS 主文档`
        + `（排除 ${args.srsExcludePrefixes} 前缀伴生文件；先执行 swe-analysis）`,
    }
  }
  const allowed = args.reviewVerdicts.split(',')
    .map(item => item.trim().toLowerCase())
    .filter(item => item.length > 0)
  const { name: reviewName, verdict } = reviewVerdict(cwd, args.reviewGlob)
  if (!reviewName) {
    return {
      exitCode: 2,
      output: `[mapping] BLOCK：上游审查报告缺失（${args.reviewGlob}）——`
        + '上游 SWE.1 审查通过后才可进入本阶段（Gate Check ③）',
    }
  }
  if (!allowed.includes(verdict)) {
    return {
      exitCode: 2,
      output: `[mapping] BLOCK：上游审查 ${reviewName} verdict='${verdict || '未识别'}'`
        + `不在放行集 ${pyList(allowed)}（Gate Check ③）`,
    }
  }
  const clqPath = resolve(cwd, args.clqIndex)
  if (!existsSync(clqPath) || !statSync(clqPath).isFile()) {
    return { exitCode: 2, output: `[mapping] BLOCK：${args.clqIndex} 缺失（先执行 clarify）` }
  }
  let data: JsonRecord
  try {
    const parsed: unknown = JSON.parse(readFileSync(clqPath, 'utf8'))
    data = isRecord(parsed) ? parsed : {}
  } catch (error) {
    return { exitCode: 2, output: `[mapping] BLOCK：clq_index.json 解析失败：${errorMessage(error)}` }
  }
  const items = Array.isArray(data.items) ? data.items : []
  const blockingOpen = items.filter((rawItem): rawItem is JsonRecord =>
    isRecord(rawItem) && rawItem.severity === 'blocking'
    && !CLOSED_CLQ_STATUS.has(String(rawItem.status)))
  if (blockingOpen.length > 0) {
    const lines = ['✗ 以下 CLQ 为 blocking 且未关闭：']
    for (const item of blockingOpen) {
      lines.push(`  - ${String(item.clq_id ?? 'None')}: ${String(item.description || '').slice(0, 80)} `
        + `[status=${String(item.status ?? 'None')}]`)
    }
    return { exitCode: 1, output: lines.join('\n'), data: { blocking: blockingOpen } }
  }
  const payload = {
    ok: true,
    mode: 'entry',
    srs_count: srs.length,
    srs_doc: srs[srs.length - 1]?.display ?? '',
    upstream_review: reviewName,
    review_verdict: verdict,
    clq_blocking_open: 0,
  }
  return emit(payload, Boolean(args.json))
}

/** Slim catalog entries to the fields needed for primary selection. */
function slimCatalog(catalog: JsonRecord): Record<string, JsonRecord> {
  const out: Record<string, JsonRecord> = {}
  for (const mid of Object.keys(catalog).sort()) {
    const raw = catalog[mid]
    const info = isRecord(raw) ? raw : {}
    out[mid] = {
      name: info.name ?? '',
      layer: normLayer(info.layer ?? ''),
      module_action: info.module_action ?? '',
      duty: String(info.duty || '').slice(0, 200),
      parent_module: info.parent_module ?? null,
    }
  }
  return out
}

/** Split a sequence into contiguous near-equal chunks. */
function contiguousChunks<T>(seq: T[], n: number): T[][] {
  if (n <= 0 || seq.length === 0) return []
  const k = Math.floor(seq.length / n)
  const m = seq.length % n
  const chunks: T[][] = []
  let start = 0
  for (let i = 0; i < n; i += 1) {
    const size = k + (i < m ? 1 : 0)
    if (size === 0) break
    chunks.push(seq.slice(start, start + size))
    start += size
  }
  return chunks
}

/** Generate shard briefs for mapping workers. */
async function buildShards(args: Args, cwd: string): Promise<ScriptResult> {
  if (args.shards === undefined || args.dutyThreshold === undefined) {
    return { exitCode: 2, output: '[mapping] 用法错误：--mode shards 需要 --shards 与 --duty-threshold' }
  }
  const payloadRaw: unknown = JSON.parse(readFileSync(resolve(cwd, args.mapping), 'utf8'))
  const payload = isRecord(payloadRaw) ? payloadRaw : {}
  const modules = isRecord(payload.modules) ? payload.modules : {}
  const catalog = isRecord(payload.module_catalog) ? payload.module_catalog : {}
  const slim = slimCatalog(catalog)
  const meta = isRecord(payload._meta) ? payload._meta : {}
  const rules = Array.isArray(meta.rules) ? meta.rules : []

  const nCat = Object.keys(slim).length
  const nEmpty = Object.values(slim).filter(value => !String(value.duty || '').trim()).length
  const dutyStat = nCat > 0 ? `duty_empty=${nEmpty}/${nCat}` : 'duty_empty=0/0'
  if (args.requireDuty && nCat > 0 && nEmpty / nCat > args.dutyThreshold) {
    return {
      exitCode: 13,
      output: `[mapping] ⚠ duty 健康门未过（${dutyStat}，超阈值 ${Math.round(args.dutyThreshold * 100)}%）；`
        + 'catalog duty 大面积为空通常是盘点未拷基线 duty 的回归，先修数据源勿降级主会话。',
    }
  }

  const warnings: string[] = []
  let constraints: string[] = []
  if (args.constraintsFile) {
    const cpath = resolve(cwd, args.constraintsFile)
    if (existsSync(cpath) && statSync(cpath).isFile()) {
      try {
        const loaded: unknown = JSON.parse(readFileSync(cpath, 'utf8'))
        if (Array.isArray(loaded)) constraints = loaded.map(item => String(item))
      } catch (error) {
        warnings.push(`[mapping] ⚠ 约束文件解析失败（${errorMessage(error)}），跳过约束注入`)
      }
    }
  }

  const swrIds = Object.keys(modules)
    .filter((sid) => {
      const entry = modules[sid]
      return !(isRecord(entry) && entry.skipped)
    })
    .sort(compareStr)
  const chunks = contiguousChunks(swrIds, args.shards)
  const outDir = resolve(cwd, args.spawnDir)
  mkdirSync(outDir, { recursive: true })
  const written: { brief: string; swr_count: number }[] = []
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i] ?? []
    const brief: JsonRecord = {
      shard_id: `shard-${String(i + 1).padStart(2, '0')}`,
      swrs: chunk.map((sid) => {
        const entry = modules[sid]
        return { swr_id: sid, title: isRecord(entry) ? (entry.title ?? '') : '' }
      }),
      module_catalog: slim,
      mapping_rules_digest: rules,
    }
    if (constraints.length > 0) brief.orchestrator_constraints = constraints
    const name = `map-brief-${String(i + 1).padStart(2, '0')}.json`
    writeFileSync(join(outDir, name), JSON.stringify(brief, null, 2), 'utf8')
    written.push({ brief: name, swr_count: chunk.length })
  }
  const payloadOut = {
    ok: true,
    mode: 'shards',
    swr_total: swrIds.length,
    shard_count: written.length,
    shards: written,
    constraints: constraints.length,
    duty_stat: dutyStat,
    spawn_dir: displayPath(args.spawnDir),
  }
  return emit(payloadOut, Boolean(args.json), warnings)
}

/** Normalize a proposal name for clustering. */
function normName(value: unknown): string {
  return String(value || '').trim().toLowerCase().replaceAll('-', '_').replaceAll(' ', '_')
}

/** Merge mapping shard fragments back into the mapping file. */
async function mergeFragments(args: Args, cwd: string): Promise<ScriptResult> {
  const mappingPath = resolve(cwd, args.mapping)
  const payloadRaw: unknown = JSON.parse(readFileSync(mappingPath, 'utf8'))
  const payload = isRecord(payloadRaw) ? payloadRaw : {}
  const modules = isRecord(payload.modules) ? payload.modules : {}

  const fragMappings = new Map<string, { primary: unknown; secondary: unknown; rationale: unknown }>()
  const dupSwrs: string[] = []
  const proposals: unknown[] = []
  let fragCount = 0
  const spawnAbs = resolve(cwd, args.spawnDir)
  const fragmentFiles = existsSync(spawnAbs) && statSync(spawnAbs).isDirectory()
    ? globSync('map-frag-*.json', { cwd: spawnAbs }).map(item => toPosix(item)).sort(compareStr)
    : []
  for (const file of fragmentFiles) {
    let data: JsonRecord
    try {
      const parsed: unknown = JSON.parse(readFileSync(resolve(spawnAbs, file), 'utf8'))
      data = isRecord(parsed) ? parsed : {}
    } catch (_error) {
      // Malformed fragments are skipped.
      continue
    }
    fragCount += 1
    const mappings = Array.isArray(data.mappings) ? data.mappings : []
    for (const rawMapping of mappings) {
      const mapping = isRecord(rawMapping) ? rawMapping : {}
      const sid = mapping.swr_id
      if (!sid) continue
      const key = String(sid)
      if (fragMappings.has(key)) dupSwrs.push(key)
      fragMappings.set(key, {
        primary: mapping.primary ?? null,
        secondary: Array.isArray(mapping.secondary) ? mapping.secondary : [],
        rationale: mapping.rationale ?? '',
      })
    }
    if (Array.isArray(data.proposals)) for (const proposal of data.proposals) proposals.push(proposal)
  }

  let filled = 0
  for (const [sid, rawEntry] of Object.entries(modules)) {
    if (!isRecord(rawEntry) || rawEntry.skipped) continue
    const mapped = fragMappings.get(sid)
    if (mapped) {
      rawEntry.primary = mapped.primary
      rawEntry.secondary = mapped.secondary
      rawEntry.rationale = mapped.rationale
      filled += 1
    }
  }

  const expected = new Set<string>()
  for (const [sid, rawEntry] of Object.entries(modules)) {
    if (isRecord(rawEntry) && rawEntry.skipped) continue
    expected.add(sid)
  }
  const missing = [...expected].filter(sid => !fragMappings.has(sid)).sort(compareStr)

  const clusters = new Map<string, JsonRecord[]>()
  for (const rawProposal of proposals) {
    const proposal = isRecord(rawProposal) ? rawProposal : {}
    const key = normName(proposal.proposal_name)
    const items = clusters.get(key) ?? []
    items.push(proposal)
    clusters.set(key, items)
  }
  const dupProposals = [...clusters.entries()].filter(([, items]) => items.length > 1)

  const metaProposals: JsonRecord[] = []
  for (const [key, items] of clusters) {
    const first = items[0] ?? {}
    const swrIds = new Set<string>()
    for (const item of items) {
      if (!Array.isArray(item.swr_ids)) continue
      for (const sid of item.swr_ids) swrIds.add(String(sid))
    }
    const srcShards = new Set<string>()
    for (const item of items) {
      const raw = item.shard || item.src_shard || ''
      const shard = String(raw)
      if (shard) srcShards.add(shard)
    }
    metaProposals.push({
      name: first.proposal_name || key,
      layer: first.layer ?? null,
      swr_ids: [...swrIds].sort(compareStr),
      src_shards: [...srcShards].sort(compareStr),
      duty_hint: first.duty_hint || first.duty || '',
      assigned_mod_id: null,
    })
  }
  const meta = isRecord(payload._meta) ? payload._meta : {}
  meta.proposals = metaProposals
  payload._meta = meta

  const catalog = isRecord(payload.module_catalog) ? payload.module_catalog : {}
  for (const rawInfo of Object.values(catalog)) {
    if (isRecord(rawInfo)) rawInfo.layer = normLayer(rawInfo.layer ?? '')
  }
  mkdirSync(dirname(mappingPath), { recursive: true })
  writeFileSync(mappingPath, JSON.stringify(payload, null, 2), 'utf8')

  const outDisplay = displayPath(args.mapping)
  const lines: string[] = []
  if (dupSwrs.length > 0) lines.push(`⚠ 重复归属 SWR ${dupSwrs.length} 个：${pyList(dupSwrs.slice(0, 10))}`)
  if (missing.length > 0) {
    lines.push(`⚠ 未覆盖 SWR ${missing.length} 个：${pyList(missing.slice(0, 10))}（回退主会话串行填充 + UF）`)
  }
  if (proposals.length > 0) {
    lines.push(`ℹ proposal ${proposals.length} 个（跨片聚类后 ${clusters.size} 个唯一候选）→ 已写入 `
      + `${outDisplay}._meta.proposals，主会话裁决后回填 assigned_mod_id 与对应 SWR.primary`)
    for (const [name, items] of dupProposals) {
      lines.push(`  ⚠ 跨片同名 proposal '${name}' 出现 ${items.length} 次（去重合并）`)
    }
  }
  const rc = dupSwrs.length > 0 || missing.length > 0 ? 1 : 0
  const payloadOut = {
    ok: rc === 0,
    mode: 'merge',
    fragments: fragCount,
    filled,
    expected: expected.size,
    duplicate_swrs: dupSwrs.slice(0, 20),
    missing_swrs: missing.slice(0, 20),
    proposals: proposals.length,
    duplicate_proposal_names: dupProposals.map(([name]) => name).sort(compareStr).slice(0, 10),
    out: outDisplay,
  }
  if (args.json) lines.push(JSON.stringify(payloadOut))
  return { exitCode: rc, output: lines.join('\n'), data: payloadOut }
}

/** Match declared protocol families in a title. */
function familyHits(title: string, families: JsonRecord): string[] {
  const lowered = title.toLowerCase()
  const hits: string[] = []
  for (const [family, rawSpec] of Object.entries(families)) {
    if (family.startsWith('_') || !isRecord(rawSpec)) continue
    const keywords = Array.isArray(rawSpec.keywords) ? rawSpec.keywords : []
    if (keywords.some(keyword => lowered.includes(String(keyword).toLowerCase()))) hits.push(family)
  }
  return hits
}

/** Check the C.6 protocol cohesion rule. */
async function checkCohesion(args: Args, cwd: string): Promise<ScriptResult> {
  const mappingPath = resolve(cwd, args.mapping)
  if (!existsSync(mappingPath) || !statSync(mappingPath).isFile()) {
    return { exitCode: 2, output: `[mapping] BLOCK：${args.mapping} 缺失` }
  }
  const familiesDisplay = args.familiesFile ?? 'None'
  if (!args.familiesFile) {
    return { exitCode: 2, output: `[mapping] BLOCK：families-file 缺失（${familiesDisplay}）` }
  }
  const familiesPath = resolve(cwd, args.familiesFile)
  if (!existsSync(familiesPath) || !statSync(familiesPath).isFile()) {
    return { exitCode: 2, output: `[mapping] BLOCK：families-file 缺失（${familiesDisplay}）` }
  }
  let families: JsonRecord
  try {
    const parsed: unknown = JSON.parse(readFileSync(familiesPath, 'utf8'))
    families = isRecord(parsed) ? parsed : {}
  } catch (_error) {
    families = {}
  }
  if (Object.keys(families).length === 0) {
    return {
      exitCode: 2,
      output: '[mapping] BLOCK：families-file 结构非法（应为 {family: {keywords: [...]}}）',
    }
  }

  const payloadRaw: unknown = JSON.parse(readFileSync(mappingPath, 'utf8'))
  const payload = isRecord(payloadRaw) ? payloadRaw : {}
  const mods = isRecord(payload.modules) ? payload.modules : {}
  const catalog = isRecord(payload.module_catalog) ? payload.module_catalog : {}

  const owners = new Map<string, string[]>()
  for (const [family, rawSpec] of Object.entries(families)) {
    if (!family.startsWith('_') && isRecord(rawSpec)) owners.set(family, [])
  }
  for (const [mid, rawInfo] of Object.entries(catalog)) {
    if (!isRecord(rawInfo) || rawInfo.protocol_owner !== true) continue
    const declared: string[] = []
    if (rawInfo.protocol_family) declared.push(String(rawInfo.protocol_family))
    const familiesList = Array.isArray(rawInfo.protocol_families) ? rawInfo.protocol_families : []
    for (const family of familiesList) declared.push(String(family))
    for (const family of declared) {
      const list = owners.get(family) ?? []
      list.push(mid)
      owners.set(family, list)
    }
  }

  const violations: JsonRecord[] = []
  const mixed: JsonRecord[] = []
  const warnings: string[] = []
  let checked = 0
  const codecPrimaryByFamily = new Map<string, Map<string, number>>()
  for (const [sid, rawEntry] of Object.entries(mods)) {
    if (!isRecord(rawEntry) || rawEntry.skipped || !rawEntry.primary) continue
    const title = String(rawEntry.title || '')
    const fams = familyHits(title, families)
    if (fams.length === 0 || !CODEC_RE.test(title)) continue
    if (BIZ_RE.test(title)) {
      mixed.push({ swr: sid, families: fams, primary: rawEntry.primary })
      continue
    }
    if (fams.length > 1) {
      mixed.push({ swr: sid, families: fams, primary: rawEntry.primary })
      continue
    }
    checked += 1
    const primary = String(rawEntry.primary)
    for (const family of fams) {
      const own = owners.get(family) ?? []
      if (own.length > 1) {
        violations.push({
          swr: sid,
          family,
          primary,
          reason: `族 ${family} 声明了多个协议模块 ${pyList(own)}（单一归属被破坏）`,
        })
        continue
      }
      if (own.length === 0) {
        const dist = codecPrimaryByFamily.get(family) ?? new Map<string, number>()
        dist.set(primary, (dist.get(primary) ?? 0) + 1)
        codecPrimaryByFamily.set(family, dist)
        continue
      }
      const owner = own[0] ?? ''
      const primaryInfo = isRecord(catalog[primary]) ? catalog[primary] : {}
      if (primary === owner || primaryInfo.parent_module === owner) continue
      violations.push({
        swr: sid,
        family,
        primary,
        owner,
        reason: `协议实现类 SWR 的 primary=${primary} 不在协议模块 ${owner} 下`,
      })
    }
  }

  const fragmentation: JsonRecord[] = []
  const cohesionCandidates: JsonRecord[] = []
  for (const [family, dist] of codecPrimaryByFamily) {
    if (dist.size >= 2) {
      const sorted = [...dist.entries()].sort((a, b) => (b[1] - a[1]) || compareStr(a[0], b[0]))
      const top = sorted[0]?.[0] ?? ''
      const modules = [...dist.keys()].sort(compareStr)
      fragmentation.push({
        family,
        modules,
        suggestion: `族 ${family} 组包/解包 primary 分散在 ${pyList(modules)}`
          + `（§C.6.1/C.6.2：协议动作禁跨模块接力）；建议收归唯一模块 ${top}`
          + '（或升格 protocol_owner）后重跑，不阻断',
      })
    } else {
      const mid = [...dist.keys()][0] ?? ''
      cohesionCandidates.push({
        family,
        module: mid,
        note: '该族 codec primary 已收拢唯一模块（§C.6.2 合规）；rationale 应标 '
          + 'codec-cohesion-owner-candidate，由主会话裁决是否升格 protocol_owner',
      })
    }
  }

  const unowned = [...owners.entries()]
    .filter(([, own]) => own.length === 0)
    .map(([family]) => family)
    .sort(compareStr)
  if (unowned.length > 0) {
    warnings.push(`以下协议族已声明关键词但无 protocol_owner 模块（候选清单，不阻断）：${pyList(unowned)}`)
  }
  for (const item of fragmentation) {
    warnings.push(String(item.suggestion ?? ''))
  }
  if (cohesionCandidates.length > 0) {
    warnings.push('以下族 codec primary 已收拢唯一模块（§C.6.2 候选 owner，待升格裁决，不阻断）：'
      + `[${cohesionCandidates.map(item => `'${String(item.family)}→${String(item.module)}'`).join(', ')}]`)
  }
  if (mixed.length > 0) {
    warnings.push(`待人工裁决 SWR ${mixed.length} 条（协议实现+业务编排混合 或 跨协议族命中，`
      + `机械门不阻断）：${pyList(mixed.map(item => String(item.swr)).slice(0, 10))}`)
  }

  const ownerOut: Record<string, string[]> = {}
  for (const [family, own] of owners) {
    if (own.length > 0) ownerOut[family] = own
  }
  const payloadOut = {
    ok: violations.length === 0,
    mode: 'cohesion',
    checked_codec_swr: checked,
    owners: ownerOut,
    violations: violations.slice(0, 50),
    violation_count: violations.length,
    mixed_swr: mixed.slice(0, 50),
    mixed_count: mixed.length,
    fragmentation,
    fragmentation_count: fragmentation.length,
    cohesion_candidates: cohesionCandidates,
    warnings,
  }
  const lines: string[] = []
  if (args.json) lines.push(JSON.stringify(payloadOut))
  if (violations.length > 0) {
    lines.push(`✗ 协议内聚违规 ${violations.length} 条（mapping-rules §C.6）：`)
    for (const violation of violations.slice(0, 10)) {
      lines.push(`  - ${String(violation.swr)} primary=${String(violation.primary)}`
        + `（族 ${String(violation.family)}）：${String(violation.reason)}`)
    }
    return { exitCode: 14, output: lines.join('\n'), data: payloadOut }
  }
  for (const warning of warnings) lines.push(`⚠ ${warning}`)
  return { exitCode: 0, output: lines.join('\n'), data: payloadOut }
}

/** Model-facing description of the mapping composite step. */
export const description = 'Run mapping-step operations: entry gate, contiguous shard briefs, fragment merge '
  + 'with proposal clustering, or the protocol cohesion gate.'

/** Operation parameters mirroring the original `mapping-shard-parallel.py` CLI flags. */
export const parameters = {
  mode: {
    type: 'string',
    enum: ['entry', 'shards', 'merge', 'cohesion'],
    required: true,
    description: 'Mapping operation mode.',
  },
  json: {
    type: 'boolean',
    description: 'Emit the JSON payload to stdout.',
  },
  mapping: {
    type: 'string',
    required: true,
    description: 'Path to mod-swr-mapping.json.',
  },
  spawnDir: {
    type: 'string',
    required: true,
    description: 'Shard brief / fragment directory.',
  },
  preview: {
    type: 'string',
    required: true,
    description: 'Path to sw-arch-framework-preview.md.',
  },
  srsDir: {
    type: 'string',
    required: true,
    description: 'SW-SRS directory.',
  },
  srsPattern: {
    type: 'string',
    required: true,
    description: 'SW-SRS main document glob pattern.',
  },
  srsExcludePrefixes: {
    type: 'string',
    required: true,
    description: 'Comma-separated excluded companion file prefixes.',
  },
  reviewGlob: {
    type: 'string',
    required: true,
    description: 'Upstream review report glob.',
  },
  reviewVerdicts: {
    type: 'string',
    required: true,
    description: 'Comma-separated accepted review verdicts.',
  },
  clqIndex: {
    type: 'string',
    required: true,
    description: 'Path to clq_index.json.',
  },
  shards: {
    type: 'integer',
    description: 'Shard count for --mode shards.',
  },
  requireDuty: {
    type: 'boolean',
    description: 'Enable the duty health gate.',
  },
  dutyThreshold: {
    type: 'number',
    description: 'Duty-empty ratio health threshold.',
  },
  constraintsFile: {
    type: 'string',
    description: 'Optional orchestrator constraints JSON file.',
  },
  familiesFile: {
    type: 'string',
    description: 'Protocol family keyword table JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Dispatch the selected mapping mode.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, emitted lines, and payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  if (args.mode === 'entry') return gateEntry(args, ctx.cwd)
  if (args.mode === 'shards') return buildShards(args, ctx.cwd)
  if (args.mode === 'cohesion') return checkCohesion(args, ctx.cwd)
  return mergeFragments(args, ctx.cwd)
}
