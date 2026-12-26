/**
 * UIUE ↔ SRS alignment: classify UI-related SWRs, check trigger-map coverage,
 * and validate the disposition file.
 * Converted from `uiue_srs_align.py`.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/arch-if/uiue-srs-align
 */

import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Output schema identifier. */
const SCHEMA = 'uiue-srs-align/v2'

/** Disposition schema identifier. */
const DISPOSITION_SCHEMA = 'uiue-srs-disposition/v1'

/** Allowed disposition values. */
const DISPOSITION_VALUES = new Set(['bind', 'uf', 'out-of-scope', 'defer'])

/** SWR heading line. */
const HEAD = /^#### (?:SW-SRS-\S*?-)?((?:IMP-MPU-)?SWR-(?:FUN|IF)-\d+)：(.+?)\s*$/

/** Field bullet line. */
const FIELD = /^- \*\*([^*]+)\*\*[:：]\s*(.*)$/

/** HMI-related keyword detector. */
const HMI_RE = /界面|页面|弹窗|状态栏|图标|画面|屏保|锁屏|熄屏|主页|菜单|影像界面|屏幕/

/** In-process mechanism markers. */
const INTERNAL_MARKS: readonly (readonly [string, RegExp])[] = [
  ['进程内消息/接口', /进程内|进程间内部/],
  ['进程启动/退出', /进程启动|进程首帧|进程退出|进程初始化/],
  ['内部线程/事件', /线程|内部事件|内部状态|视图事件循环/],
  ['周期定时', /周期|秒周期|定时器|500ms|MSG_SECOND/],
  ['OTA/升级包', /OTA|升级包|A\/B 分区|ota\.swu|IUpgradeOtaFilePath/],
  ['产测/工装', /产测|生产测试|工装|产线/],
  ['摄像头管线', /摄像头设备|采集|CamService|影像工作模式/],
  ['解码/码流', /解码|PictrueDecode|H264|码流/],
  ['媒体引擎/数据源', /MediaPlayer|IDataSrcURL|媒体数据源|媒体播放引擎|LogicCtrl\/FileMedia/],
  ['蓝牙音乐/调谐内部', /BtMusic|A2DP_|Tuner::|ITunerSwitchBand/],
  ['硬件/GPIO/sysfs', /GPIO|sysfs|\/sys\//],
  ['字体/样式/装配', /字体|样式|装配|视图层页面工厂/],
  ['电源/车辆信号内部', /VehicleMsg::|IPowerInfoStatus|背光门控|IG\/|IgStatus/],
  ['挂载检测', /挂载|mCheck/],
]

/** HMI/user endpoint detector (narrow scope). */
const HMI_END = /HMI|界面|页面|触摸|触屏|丝印|方控|弹窗|菜单|屏幕|回显|上屏|点击|点按|通知中心|状态栏|主页|图片浏览|互联页|用户在|用户操作|按键/

/** Domain classifiers. */
const DOMAINS: readonly (readonly [string, RegExp])[] = [
  ['空调', /空调|AC|制冷|暖风|风量|温度|吹风|除霜|内循环|驻车空调|负离子/],
  ['灯光/车辆设置', /灯光|大灯|车窗|门锁|雨刮|牵引|后桥|缓速器|HSA|车辆设置|车辆配置|配置字/],
  ['收音机', /收音|调频|电台|波段|搜台|预置|FM|AM/],
  ['媒体', /音乐|媒体|歌曲|播放|列表|曲目|图片|视频|USB|U盘|蓝牙音乐/],
  ['蓝牙电话', /蓝牙|电话|通话|来电|通讯录|通话记录|拨号|HFP|PBAP/],
  ['互联/投屏/影像', /互联|投屏|倒车|全景|AVM|环视|影像|摄像|驾驶辅助|AEBS|视频监控|360/],
  ['设置/状态/入口', /设置|亮度|音量|时间|日期|故障|VIN|胎压|主页|入口|返回|页面|界面|状态栏|工程模式|虚拟开关|按键|熄屏|锁屏|屏保/],
]

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/** One parsed SRS entry. */
interface SrsItem {
  id: string
  title: string
  trigger: string
  func: string
  text: string
  source: string
}

/** Whether an unknown value is a JSON object record. */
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

/** Join a base and path with Python `os.path.join` semantics (absolute path overrides). */
function pyJoin(base: string, path: string): string {
  if (isAbsolute(path)) return path
  if (!base) return path
  return base.endsWith(sep) ? base + path : `${base}${sep}${path}`
}

/** Whether a path is an existing regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or inaccessible paths are not files.
    return false
  }
}

/** Parse the SRS markdown into entries. */
function parseSrs(path: string, source: string): SrsItem[] {
  const items: SrsItem[] = []
  let cur: SrsItem | null = null
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (line.startsWith('#### ')) {
      if (cur) items.push(cur)
      const match = HEAD.exec(line)
      cur = match
        ? {
          id: match[1] ?? '',
          title: (match[2] ?? '').trim(),
          trigger: '',
          func: '',
          text: '',
          source,
        }
        : null
      continue
    }
    if (line.startsWith('## ') && cur) {
      items.push(cur)
      cur = null
      continue
    }
    if (cur === null) continue
    const field = FIELD.exec(line)
    if (!field) continue
    const key = field[1] ?? ''
    const val = (field[2] ?? '').trim()
    if (key === '触发源') cur.trigger = val
    else if (key === '功能描述') cur.func = val
    if (['功能描述', '约束条件', '异常处理', '处理规则'].some(marker => key.includes(marker))) {
      cur.text += ` ${val}`
    }
  }
  if (cur) items.push(cur)
  return items
}

/** Return the matched in-process marker name, or null when not excluded. */
function internalMark(item: SrsItem): string | null {
  const scope = `${item.title} ${item.trigger}`
  if (/产测|生产测试|工装|产线/.test(scope)) return '产线测试（范围外）'
  if (HMI_END.test(scope) || /HMI/.test(item.func)) return null
  for (const [name, pattern] of INTERNAL_MARKS) {
    if (pattern.test(scope)) return name
  }
  return null
}

/** Classify one SRS entry. */
function classify(item: SrsItem, coveredIds: Set<string>): string {
  if (/TBD/.test(item.func) || /TBD/.test(item.trigger)) return 'uf'
  if (item.text.includes('UI-LOCAL') || item.trigger.includes('UI-LOCAL')) return 'ui'
  if (!item.trigger || ['N/A', 'n/a', '无'].includes(item.trigger.trim())) return 'ui'
  if (!coveredIds.has(item.id) && internalMark(item)) return 'internal'
  return 'biz'
}

/** Whether the entry is HMI related by title or function description. */
function hmiRelated(item: SrsItem): boolean {
  return HMI_RE.test(item.title) || HMI_RE.test(item.func)
}

/** Resolve the first matching domain name. */
function domainOf(title: string): string {
  for (const [name, pattern] of DOMAINS) {
    if (pattern.test(title)) return name
  }
  return '其他'
}

/** Disposition check result. */
interface DispositionState {
  path: string
  file_present: boolean
  uncovered: number
  dispositioned: number
  undispositioned: number
  unknown_srs: string[]
  invalid: JsonRecord[]
  ok: boolean
}

/** Validate the disposition file and count dispositions for uncovered biz entries. */
function checkDisposition(path: string, uncoveredIds: string[]): DispositionState {
  const uncovered = new Set(uncoveredIds)
  const state: DispositionState = {
    path,
    file_present: isFile(path),
    uncovered: uncovered.size,
    dispositioned: 0,
    undispositioned: uncovered.size,
    unknown_srs: [],
    invalid: [],
    ok: false,
  }
  if (!state.file_present) return state
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
  const data = isRecord(parsed) ? parsed : {}
  if (data.schema !== DISPOSITION_SCHEMA) {
    state.invalid.push({ code: 'schema_mismatch', value: data.schema ?? null })
  }
  const seen = new Map<string, JsonRecord>()
  const bad = new Set<string>()
  const entries = Array.isArray(data.entries) ? data.entries : []
  for (const rawEntry of entries) {
    const entry = isRecord(rawEntry) ? rawEntry : {}
    const sid = typeof entry.srs === 'string' ? entry.srs : String(entry.srs ?? '')
    if (seen.has(sid)) {
      state.invalid.push({ code: 'duplicate', srs: sid })
      bad.add(sid)
      continue
    }
    seen.set(sid, entry)
    const problems: string[] = []
    if (typeof entry.disposition !== 'string' || !DISPOSITION_VALUES.has(entry.disposition)) {
      problems.push('disposition_value')
    }
    if (!pyTruthy(entry.reason)) problems.push('reason_missing')
    if (!pyTruthy(entry.decided_by) || !pyTruthy(entry.decided_at)) problems.push('decision_not_recorded')
    if (entry.disposition === 'bind' && !pyTruthy(entry.api)) problems.push('bind_without_api')
    if (problems.length > 0) {
      state.invalid.push({ code: problems.join(','), srs: sid })
      bad.add(sid)
    }
  }
  let dispositioned = 0
  for (const sid of seen.keys()) {
    if (uncovered.has(sid) && !bad.has(sid)) dispositioned += 1
  }
  state.dispositioned = dispositioned
  let undispositioned = 0
  for (const sid of uncovered) {
    if (!seen.has(sid)) undispositioned += 1
  }
  state.undispositioned = undispositioned
  state.unknown_srs = [...seen.keys()].filter(sid => !uncovered.has(sid)).sort()
  state.ok = state.invalid.length === 0 && state.undispositioned === 0
  return state
}

/** Model-facing description of the UIUE ↔ SRS alignment check. */
export const description = 'Align UI-related SWRs with the trigger/binding map, classify uf/ui/internal/biz '
  + 'entries, validate the disposition file, and write JSON/Markdown reports.'

/** Operation parameters mirroring the original `uiue_srs_align.py` CLI flags. */
export const parameters = {
  config: {
    type: 'string',
    required: true,
    description: 'Path to uiue-api-source.json.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Output JSON report path.',
  },
  md: {
    type: 'string',
    description: 'Optional Markdown report path.',
  },
  disposition: {
    type: 'string',
    description: 'Disposition JSON path.',
  },
  gate: {
    type: 'boolean',
    description: 'Return rc=1 when the disposition file is incomplete or invalid.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the UIUE ↔ SRS alignment check.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON count lines, and payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const configPath = resolve(ctx.cwd, args.config)
  const configRaw: unknown = JSON.parse(readFileSync(configPath, 'utf8'))
  const cfg = isRecord(configRaw) ? configRaw : {}
  const ws = dirname(dirname(dirname(configPath)))
  const srs = isRecord(cfg.srs_sources) ? cfg.srs_sources : {}
  const items: SrsItem[] = []
  for (const key of ['formal', 'implicit']) {
    const p = pyJoin(ws, String(srs[key] ?? ''))
    if (!isFile(p)) {
      return { exitCode: 2, output: `srs source missing: ${p}` }
    }
    items.push(...parseSrs(p, key))
  }
  const tmapPath = pyJoin(ws, String(cfg.trigger_map ?? ''))
  const tmapRaw: unknown = JSON.parse(readFileSync(tmapPath, 'utf8'))
  const tmap = isRecord(tmapRaw) ? tmapRaw : {}
  const covered = new Map<string, string[]>()
  const tmapEntries: unknown[] = []
  if (Array.isArray(tmap.entries)) for (const entry of tmap.entries) tmapEntries.push(entry)
  if (Array.isArray(tmap.rows)) for (const entry of tmap.rows) tmapEntries.push(entry)
  for (const rawEntry of tmapEntries) {
    const entry = isRecord(rawEntry) ? rawEntry : {}
    const name = String(entry.api || entry.ui_entry || entry.bridge_api || entry.command || entry.id || '')
    const sids = Array.isArray(entry.srs) ? entry.srs : []
    for (const rawSid of sids) {
      const sid = String(rawSid)
      const list = covered.get(sid) ?? []
      list.push(name)
      covered.set(sid, list)
    }
  }
  const coveredIds = new Set(covered.keys())

  const rows: JsonRecord[] = []
  const counts: Record<string, number> = {
    srs_items: items.length,
    hmi_related: 0,
    uf: 0,
    ui: 0,
    internal: 0,
    biz: 0,
    biz_covered: 0,
    biz_uncovered: 0,
  }
  for (const item of items) {
    if (!hmiRelated(item)) continue
    counts.hmi_related = (counts.hmi_related ?? 0) + 1
    const cls = classify(item, coveredIds)
    counts[cls] = (counts[cls] ?? 0) + 1
    const row: JsonRecord = {
      id: item.id,
      source: item.source,
      class: cls,
      domain: domainOf(item.title),
      title: item.title,
      trigger: item.trigger.slice(0, 160),
      hmi_in_func: /HMI/.test(item.func),
      internal_mark: cls === 'internal' ? internalMark(item) : null,
    }
    if (cls === 'biz') {
      const coveredBy = [...new Set(covered.get(item.id) ?? [])].sort()
      row.covered_by = coveredBy
      const bucket = coveredBy.length > 0 ? 'biz_covered' : 'biz_uncovered'
      counts[bucket] = (counts[bucket] ?? 0) + 1
    }
    rows.push(row)
  }

  const uncoveredIds = rows
    .filter(row => row.class === 'biz' && !(Array.isArray(row.covered_by) && row.covered_by.length > 0))
    .map(row => String(row.id))
  const dispDisplay = args.disposition || join(ws, 'project/config/uiue-srs-disposition.json')
  const disp = checkDisposition(resolve(ctx.cwd, dispDisplay), uncoveredIds)
  disp.path = dispDisplay
  const result = {
    schema: SCHEMA,
    counts,
    rows,
    biz_uncovered: uncoveredIds,
    disposition: disp,
    note: 'biz_uncovered：界面相关业务触发、触发表无绑定，须逐条给出处置（bind / uf / out-of-scope / defer），未处置不得规划接线或新增接口。'
      + 'internal：已按进程内机制排除，其中 hmi_in_func=true 的需人工复核。uf：SRS 自身待定，不得补定。ui：由 UIUE 页面承载，不判覆盖。',
  }
  const outPath = resolve(ctx.cwd, args.out)
  writeFileSync(outPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8')

  if (args.md) {
    const lines: string[] = [
      '# UIUE ↔ SRS 对齐（界面相关条目）',
      '',
      '> 机械生成（`uiue_srs_align.py`，分类器 v2）。biz 未覆盖须逐条处置；internal 为进程内机制排除，附排除依据；uf / ui 见下。',
      '',
      '| 项 | 数量 |',
      '|---|---|',
    ]
    for (const key of ['srs_items', 'hmi_related', 'biz', 'biz_covered', 'biz_uncovered', 'internal', 'ui', 'uf']) {
      lines.push(`| ${key} | ${counts[key] ?? 0} |`)
    }
    lines.push(
      '',
      `## 处置状态（${disp.ok ? '合法且已完成' : '未完成或不合法'}）`,
      '',
      '| 项 | 数量 |',
      '|---|---|',
      `| biz 未覆盖 | ${disp.uncovered} |`,
      `| 已处置 | ${disp.dispositioned} |`,
      `| 未处置 | ${disp.undispositioned} |`,
      `| 不合法条目 | ${disp.invalid.length} |`,
      `| 处置文件中指向非未覆盖项 | ${disp.unknown_srs.length} |`,
    )
    const unc = rows.filter(row => row.class === 'biz' && !(Array.isArray(row.covered_by) && row.covered_by.length > 0))
    lines.push('', `## biz 未覆盖（须逐条处置）：${unc.length} 条`, '', '| 领域 | SRS | 标题 | 触发源 |', '|---|---|---|---|')
    const uncSorted = [...unc].sort((a, b) => {
      const left = `${String(a.domain)}\u0000${String(a.id)}`
      const right = `${String(b.domain)}\u0000${String(b.id)}`
      return left < right ? -1 : left > right ? 1 : 0
    })
    for (const row of uncSorted) {
      lines.push(`| ${String(row.domain)} | ${String(row.id)} | `
        + `${String(row.title).replaceAll('|', '/')} | ${String(row.trigger).replaceAll('|', '/')} |`)
    }
    const exc = rows.filter(row => row.class === 'internal').sort((a, b) =>
      String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0)
    lines.push('', `## internal 已排除（非界面范围）：${exc.length} 条`, '', '| SRS | 标题 | 排除依据 |', '|---|---|---|')
    for (const row of exc) {
      lines.push(`| ${String(row.id)} | ${String(row.title).replaceAll('|', '/')} | ${String(row.internal_mark ?? 'None')} |`)
    }
    const uf = rows.filter(row => row.class === 'uf').sort((a, b) =>
      String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0)
    lines.push('', `## uf（SRS 自身待定，不得补定）：${uf.length} 条`, '', '| SRS | 标题 |', '|---|---|')
    for (const row of uf) {
      lines.push(`| ${String(row.id)} | ${String(row.title).replaceAll('|', '/')} |`)
    }
    writeFileSync(resolve(ctx.cwd, args.md), `${lines.join('\n')}\n`, 'utf8')
  }

  const lines = [
    JSON.stringify(counts),
    JSON.stringify({
      disposition_ok: disp.ok,
      dispositioned: disp.dispositioned,
      undispositioned: disp.undispositioned,
      invalid: disp.invalid.length,
    }),
  ]
  return {
    exitCode: args.gate && !disp.ok ? 1 : 0,
    output: lines.join('\n'),
    data: result,
  }
}
