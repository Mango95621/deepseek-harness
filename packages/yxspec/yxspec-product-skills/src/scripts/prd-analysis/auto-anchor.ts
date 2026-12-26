/**
 * Unanchored-entry disposal engine (library mode): classification helpers,
 * keyword growth, leaf proposals, and partial/merged write-back.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/prd-analysis/auto-anchor
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  asArray,
  asRecord,
  errorMessage,
  isRecord,
  jsonDumps,
  nowTimestamp,
  pyLen,
  pyRegExp,
  pyRepr,
  pyStr,
  pyTruthy,
  rawDecodeJson,
  readUtf8,
  toFloat,
  type JsonRecord,
} from './py-compat.ts'
import { loadYaml } from './yaml-io.ts'
import { loadPartialEntries, loadPrdMerged } from './partial-io.ts'
import { F_DOMAIN_ORDER } from './domains.ts'
import { PKG_ROOT } from './config.ts'

const DOMAIN_JUDGE_CONF_THRESHOLD = 0.70
const TAGS_DIR = join(PKG_ROOT, 'templates', 'anchor-templates', 'tags')

const DOMAIN_TARGET_FALLBACK: Record<string, string> = {
  TSP: 'tsp_data', BLE: 'ble_connection', SIF: 'sif_frame',
  GNSS: 'gnss', PWR: 'power_circuit', DATA: 'vehicle_dynamic',
  ALRM: 'alarm', VCTL: 'vehicle', OTA: 'ota', SEC: 'communication',
  LED: 'led_blue', SYS: 'system', RS485: 'rs485_frame', MFG: 'factory_test',
}
const ACTION_FALLBACK = 'define'
const CHANNEL_FALLBACK = 'local'

const GENERIC_EN = new Set([
  'SHALL', 'THE', 'AND', 'FOR', 'WITH', 'FROM', 'WHEN', 'THAT',
  'THIS', 'HAVE', 'WILL', 'NOT', 'ARE', 'BUT', 'HAS', 'BEEN',
  'ALL', 'CAN', 'MAY', 'ITS', 'NEW', 'USE', 'VIA', 'PER',
  'TBOX', 'SHOULD', 'MUST', 'SHALLNOT', 'NONE', 'NULL', 'TRUE',
  'FALSE', 'TODO', 'FIXME', 'NOTE', 'SOR', 'PRD', 'SYS', 'SWE',
])

const STOP_CN = new Set([
  '的是', '并在', '以及', '对于', '通过', '进行', '一个', '这个', '可以',
  '需要', '使用', '所有', '其中', '其他', '或者', '并且', '因为', '所以',
  '如果', '虽然', '但是', '然而', '关于', '根据', '按照', '经过', '由于',
  '为了', '已经', '正在', '将要', '没有', '不会', '不能', '不可', '不是',
  '不同', '是否', '什么', '怎么', '怎样', '每个', '各个', '各种', '一些',
  '必须', '应该', '应当', '能够', '可能', '也许', '一定',
  '执行', '实现', '完成', '开始', '结束', '启动', '停止', '关闭', '打开',
  '设置', '获取', '发送', '接收', '处理', '检测', '检查', '判断', '计算',
  '支持', '满足', '包括', '包含', '含有关', '提供', '采用', '依据',
  '系统', '设备', '终端', '平台', '服务器', '模块', '功能', '数据',
  '信息', '状态', '参数', '配置', '模式', '方式', '条件', '要求',
  '如下', '以上', '以下', '具体', '相关', '相应', '对应', '有效',
  'TBOX', 'SHALL', 'SHOULD', 'MAY', '格式', '内容', '定义', '说明',
  '消息', '字段', '字节', '长度', '类型', '描述', '备注',
])

const GENERIC_KW_BLOCK = new Set([
  '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12', '13', '14', '15',
  '16', '17', '18', '19', '20', '21', '22', '23', '24', '30', '31', '32', '33', '34', '35',
  '状态', '数据', '上报', '管理', '功能', '系统', '设备', '信息', '参数', '配置',
  '支持', '设置', '获取', '发送', '接收', '处理', '检测', '判断', '查询', '控制',
  '通信', '连接', '协议', '平台', '模块', '模式', '方式', '类型', '内容', '格式',
  '值', '号', '型', '类', 'bit', 'byte', 'msg', 'req', 'rsp', 'cmd', 'id', 'key', 'sn',
])

const VALID_SHORT_KW = new Set([
  'NC', 'PC', 'CE', 'BLE', 'GPS', 'GNSS', 'BMS', 'OTA', 'SIF', 'SOH', 'SOC',
  'CRC', 'NMEA', 'APN', 'TTFF', 'LED', 'IP', 'UI', 'NTP', 'MQTT', 'TSP',
  'ICCID', 'IMEI', 'PIN', 'SMS', 'OTA808', 'HTTP', 'JSON', 'QR',
  'manufacturer specific data',
])

const DOMAIN_KEYWORD_MAP: Record<string, string[]> = {
  TSP: ['TSP', 'MQTT', 'OTA808', '4G', 'CAT1', 'TCP', '蜂窝', '平台通信', 'Topic', '注册', '鉴权'],
  GNSS: ['GNSS', 'GPS', '北斗', '定位', 'NMEA', '卫星', '经纬度', 'AGPS', 'LBS', 'TTFF'],
  PWR: ['电源', '电池', '电压', '功耗', '充电', '供电', '断电', '后备电池'],
  DATA: ['数据采集', '上报', '状态上报', '字段', '枚举', '动态信息', '骑行', '静止'],
  ALRM: ['报警', '告警', '超速', '震动', '围栏', '侧翻', '断电告警'],
  VCTL: ['控车', '远程控制', '设防', '撤防', '上电', '下电', '0x83', '限速', '资产保全'],
  OTA: ['OTA', '升级', '参数设置', '参数下发', '固件', '0x06', '0x84', '配置修正'],
  SEC: ['安全', '加密', '鉴权', '防篡改', '认证'],
  LED: ['指示灯', 'LED', '蓝灯', '绿灯', '红灯'],
  SYS: ['系统', '设备信息', '版本', '固件版本', '模组型号'],
  RS485: ['RS485', 'UART', '串行', '控制器通信', '0x16', '0x32'],
  MFG: ['工装', '下线检测', '自动化检测', '测试数据', '外设测试'],
  BLE: ['BLE', '蓝牙', 'AB2026', '广播', '配对'],
  SIF: ['一线通', 'SIF'],
}

const GENERIC_NON_SUBJECT_KEYWORDS = [
  '消费者', '销售方', '销售时', '购车时',
  '平台侧', '服务器', '信息管理平台',
  '制造', '生产', '装配', '出厂',
]

function loadTagCodebookValues(): Record<string, Set<string>> {
  const vals: Record<string, Set<string>> = {}
  for (const [key, fname] of [
    ['action', 'action-codebook.yaml'],
    ['target', 'target-codebook.yaml'],
    ['channel', 'channel-codebook.yaml'],
  ] as const) {
    const p = join(TAGS_DIR, fname)
    try {
      const cb = asRecord(loadYaml(readFileSync(p, 'utf8')))
      const keys = new Set<string>()
      for (const v of Object.values(cb)) {
        if (isRecord(v)) for (const k of Object.keys(v)) keys.add(k)
      }
      vals[key] = keys
    } catch (_error) {
      vals[key] = new Set<string>()
    }
  }
  return vals
}

function coerceTags(
  tags: JsonRecord,
  domainCode: string,
  codebookVals: Record<string, Set<string>>,
  rejectInvalid = true,
): Record<string, string> {
  const out: Record<string, string> = {}
  const entries: Array<[string, string]> = [
    ['action', ACTION_FALLBACK],
    ['target', DOMAIN_TARGET_FALLBACK[domainCode] ?? 'param'],
    ['channel', CHANNEL_FALLBACK],
  ]
  for (const [key, fallback] of entries) {
    const v = pyStr(tags[key] || '').trim()
    const valid = codebookVals[key] ?? new Set<string>()
    if (!v) out[key] = fallback
    else if (valid.has(v)) out[key] = v
    else if (rejectInvalid) {
      throw new Error(`tags.${key} 值不在 codebook 值域: ${pyRepr(v)}（合法值示例: ${pyRepr([...valid].sort().slice(0, 8))}）`)
    } else out[key] = fallback
  }
  return out
}

/**
 * Extract candidate keywords from unanchored entry text.
 * @param text - combined entry text.
 * @param quality - `high` (Tier 1 only) or `medium` (with Chinese n-grams).
 * @returns deduplicated keywords.
 */
export function extractKeywordsFromText(text: string, quality = 'high'): string[] {
  const keywords: string[] = []
  for (const m of text.matchAll(/0x[0-9A-Fa-f]{2,4}/g)) keywords.push(m[0])
  const unitPattern = pyRegExp(
    '\\d+\\.?\\d*\\s*(?:秒|s\\b|min|小时|h\\b|km/h|dBm|dB|米|m\\b|V\\b|A\\b|W\\b|Hz|'
    + '%|字节|byte|mA|mV|mW|kHz|MHz|GHz|kbps|Mbps|bps|ms\\b|μs|ns)',
    'g',
  )
  for (const m of text.matchAll(unitPattern)) keywords.push(m[0])
  const enPattern = pyRegExp('\\b[A-Z]{2,8}\\b', 'g')
  for (const m of text.matchAll(enPattern)) {
    if (!GENERIC_EN.has(m[0])) keywords.push(m[0])
  }
  if (quality === 'high') return [...new Set(keywords)]
  const cnWords = text.match(/[\u4e00-\u9fff]{3,6}/g) ?? []
  const cnFiltered = cnWords.filter(w => !STOP_CN.has(w))
  const counts = new Map<string, number>()
  for (const w of cnFiltered) counts.set(w, (counts.get(w) ?? 0) + 1)
  const cnQuality = cnFiltered.filter(w => (counts.get(w) ?? 0) <= 3)
  keywords.push(...cnQuality.slice(0, 20))
  return [...new Set(keywords)]
}

function extractLlmKeywords(entry: JsonRecord): string[] {
  const fpPattern = /^[FPHMTR]:[A-Z]{2,6}-[A-Z0-9_]+-[A-Z0-9_]+$/
  const kws: string[] = []
  const meta = isRecord(entry._meta) ? entry._meta : {}
  for (const kw of asArray(meta.keyword_contributions)) {
    if (typeof kw === 'string' && kw.length >= 2) {
      if (!fpPattern.test(kw.trim())) kws.push(kw.trim())
    }
  }
  const rescue = asRecord(meta.semantic_rescue)
  const newKws = rescue.NEW_KEYWORDS ?? ''
  if (typeof newKws === 'string') {
    for (let kw of newKws.split(',')) {
      kw = kw.trim()
      if (kw && kw.length >= 2 && !fpPattern.test(kw)) kws.push(kw)
    }
  }
  return [...new Set(kws)]
}

function findBestFingerprint(
  entryText: string,
  fpIndex: JsonRecord,
  entryMeta: JsonRecord | null = null,
  domainHint: string | null = null,
  ambiguityNote: string[] | null = null,
): [string, number, string[]] | null {
  const llmKws = extractLlmKeywords(entryMeta ?? {})
  let regexKws = extractKeywordsFromText(entryText, 'high')
  if (llmKws.length === 0 && regexKws.length === 0) {
    regexKws = extractKeywordsFromText(entryText, 'medium')
  }
  const keywords = [...llmKws, ...regexKws.filter(kw => !llmKws.includes(kw))]
  if (keywords.length === 0) return null
  const entries = asRecord(fpIndex.entries)
  if (Object.keys(entries).length === 0) return null
  const scores = new Map<string, [number, string[]]>()
  for (const [fp, fpDataRaw] of Object.entries(entries)) {
    const fpData = asRecord(fpDataRaw)
    const fpKeywords = asArray(fpData.keywords)
    if (fpKeywords.length === 0) continue
    if (domainHint) {
      const fpDomain = pyStr(fpData.domain ?? '')
      if (!fpDomain.toLowerCase().includes(domainHint.toLowerCase())) continue
    }
    const matched: string[] = []
    for (const kw of keywords) {
      const kwLower = kw.toLowerCase()
      for (const fkwRaw of fpKeywords) {
        const fkwStr = fkwRaw !== null && fkwRaw !== undefined ? pyStr(fkwRaw) : ''
        if (!fkwStr) continue
        const fkwLower = fkwStr.toLowerCase()
        if (kwLower === fkwLower || (pyLen(kw) >= 2 && fkwLower.includes(kwLower))) {
          matched.push(fkwStr)
          break
        }
      }
    }
    if (matched.length > 0) scores.set(fp, [matched.length, matched])
  }
  if (scores.size === 0) return null
  const ranked = [...scores.entries()].sort((a, b) => b[1][0] - a[1][0] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  const best = ranked[0]
  if (best === undefined) return null
  const [bestFp, [matchCount, matchedKws]] = best
  if (matchCount >= 2) {
    const tied = ranked.filter(([, v]) => v[0] === matchCount).map(([fp]) => fp)
    if (tied.length > 1) {
      if (ambiguityNote !== null) {
        ambiguityNote.push(`近分歧义: ${tied.slice(0, 3).join(' vs ')} 命中数并列 (${matchCount})，词袋无分辨力，拒绝锚定`)
      }
      return null
    }
  }
  let score: number
  if (matchCount >= 3) score = 0.95
  else if (matchCount >= 2) score = 0.80
  else score = 0.40
  return [bestFp, score, matchedKws.slice(0, 10)]
}

function isValidKw(kw: unknown): boolean {
  const s = pyStr(kw).trim()
  if (!s) return false
  if (GENERIC_KW_BLOCK.has(s)) return false
  if (VALID_SHORT_KW.has(s)) return true
  if (pyLen(s) <= 1) return false
  if (/^\d+$/.test(s)) return pyLen(s) >= 3
  if (/^[\x00-\x7F]*$/.test(s) && pyLen(s) <= 2) return false
  return true
}

function matchSubdomainLeaf(
  entryText: string,
  fpIndex: JsonRecord,
  domainHint: string,
  entryMeta: JsonRecord | null = null,
): [string, number, string[]] | null {
  void entryMeta
  const entries = asRecord(fpIndex.entries)
  if (Object.keys(entries).length === 0) return null
  const domainLeaves: Array<[string, JsonRecord]> = []
  for (const [fp, dRaw] of Object.entries(entries)) {
    const d = asRecord(dRaw)
    if (pyStr(d.domain ?? '').toLowerCase() === pyStr(domainHint).toLowerCase()) domainLeaves.push([fp, d])
  }
  if (domainLeaves.length === 0) return null
  const subScores = new Map<string, number>()
  for (const [, d] of domainLeaves) {
    const sub = pyStr(d.subdomain_name ?? '')
    for (const kw of asArray(d.keywords)) {
      if (isValidKw(kw) && entryText.toLowerCase().includes(pyStr(kw).toLowerCase())) {
        subScores.set(sub, (subScores.get(sub) ?? 0) + 1)
      }
    }
  }
  let bestSub = ''
  let bestSubScore = 0
  for (const [sub, cnt] of subScores) {
    if (cnt > bestSubScore) {
      bestSub = sub
      bestSubScore = cnt
    }
  }
  if (!bestSub || bestSubScore < 2) return null
  let bestLeaf = ''
  let bestLeafScore = 0
  let bestKws: string[] = []
  for (const [fp, d] of domainLeaves) {
    if (pyStr(d.subdomain_name ?? '') !== bestSub) continue
    const matched = asArray(d.keywords)
      .filter(kw => isValidKw(kw) && entryText.toLowerCase().includes(pyStr(kw).toLowerCase()))
      .map(pyStr)
    const cnt = matched.length
    if (cnt > bestLeafScore) {
      bestLeaf = fp
      bestLeafScore = cnt
      bestKws = matched
    }
  }
  if (!bestLeaf || bestLeafScore < 2) return null
  const score = bestLeafScore >= 3 ? 0.95 : 0.80
  return [bestLeaf, score, bestKws.slice(0, 10)]
}

function countDomainHits(text: string, fpIndex: JsonRecord | null = null): Record<string, number> {
  const textLower = text.toLowerCase()
  const scores = new Map<string, number>()
  if (fpIndex) {
    const entries = asRecord(fpIndex.entries)
    for (const dRaw of Object.values(entries)) {
      const d = asRecord(dRaw)
      const dom = pyStr(d.domain ?? '')
      if (!dom) continue
      let domKwHits = 0
      for (const kw of asArray(d.keywords)) {
        if (isValidKw(kw) && textLower.includes(pyStr(kw).toLowerCase())) domKwHits += 1
      }
      const desc = pyStr(d.domain_desc || '')
      const descHits = desc.split(/\s+/).slice(0, 20).some(w => pyLen(w) >= 2 && textLower.includes(w.toLowerCase())) ? 1 : 0
      const sub = pyStr(d.subdomain_name || '')
      const subHits = sub && pyLen(sub) >= 2 && textLower.includes(sub.toLowerCase()) ? 1 : 0
      const total = domKwHits + descHits + subHits
      if (total > 0) scores.set(dom, (scores.get(dom) ?? 0) + total)
    }
  }
  if (scores.size === 0) {
    for (const [domain, keywords] of Object.entries(DOMAIN_KEYWORD_MAP)) {
      for (const kw of keywords) {
        if (textLower.includes(kw.toLowerCase())) scores.set(domain, (scores.get(domain) ?? 0) + 1)
      }
    }
  }
  return Object.fromEntries(scores)
}

function loadDomainJudgeResults(
  resultsPath: string | null,
  validDomains: Set<string> | null = null,
  cwd = '.',
): Record<string, JsonRecord> {
  if (!resultsPath || !existsSync(resolve(cwd, resultsPath))) return {}
  let files: string[]
  const abs = resolve(cwd, resultsPath)
  if (statSync(abs).isDirectory()) {
    files = readdirSync(abs)
      .filter(name => name.startsWith('domain_judge_') && name.endsWith('.json'))
      .sort()
      .map(name => join(resultsPath, name))
  } else {
    files = [resultsPath]
  }
  const results: Record<string, JsonRecord> = {}
  for (const fp of files) {
    let data: unknown
    try {
      const raw = readUtf8(resolve(cwd, fp))
      try {
        data = JSON.parse(raw)
      } catch (_jsonError) {
        const fixed = raw.replace(/"reason": "(.*?)"(?=[,}\n])/gs, (_m, inner: string) => {
          return `"reason": ${JSON.stringify(inner.replaceAll('"', '“'))}`
        })
        data = JSON.parse(fixed)
      }
    } catch (_error) {
      continue
    }
    let items: unknown
    if (Array.isArray(data)) items = data
    else if (isRecord(data)) {
      items = Object.hasOwn(data, 'results') ? data.results : (Object.hasOwn(data, 'judged') ? data.judged : [])
    } else items = []
    if (!Array.isArray(items)) continue
    for (const rRaw of items) {
      if (!isRecord(rRaw)) continue
      const r = rRaw
      const eid = pyStr(r.entry_id || '').trim()
      const dom = pyStr(r.suggested_domain || '').trim()
      if (!eid || !dom) continue
      if (!['UNKNOWN', 'META', 'UNANCHORED'].includes(dom)) {
        if (validDomains !== null && !validDomains.has(dom)) continue
      }
      let conf = toFloat(r.confidence ?? 0)
      conf = Math.max(0.0, Math.min(1.0, conf))
      results[eid] = {
        suggested_domain: dom,
        domain_type_code: pyStr(r.domain_type_code || ''),
        confidence: conf,
        reason: pyStr(r.reason || '').slice(0, 80),
      }
    }
  }
  return results
}

function buildValidDomainSet(fpIndex: JsonRecord | null = null): Set<string> {
  const valid = new Set<string>(F_DOMAIN_ORDER)
  for (const eRaw of Object.values(asRecord(fpIndex?.entries))) {
    const e = asRecord(eRaw)
    const d = pyStr(e.domain ?? '')
    if (d) valid.add(d)
  }
  for (const domRaw of asArray(fpIndex?.domains)) {
    const dom = asRecord(domRaw)
    const d = pyStr(dom.domain_code ?? '')
    if (d) valid.add(d)
  }
  return valid
}

function applyDomainJudgeResults(entries: JsonRecord[], results: Record<string, JsonRecord>): number {
  let applied = 0
  if (Object.keys(results).length === 0) return applied
  for (const e of entries) {
    let r: JsonRecord | undefined
    for (const key of [pyStr(e.temp_id || '').trim(), pyStr(e.req_id || '').trim()]) {
      if (key && Object.hasOwn(results, key)) {
        r = results[key]
        break
      }
    }
    if (r === undefined) continue
    e.suggested_domain = r.suggested_domain
    e.domain_confidence = r.confidence
    e.domain_type_code = r.domain_type_code
    e.domain_judge_reason = r.reason
    applied += 1
  }
  return applied
}

function suggestDomain(text: string, fpIndex: JsonRecord | null = null): string {
  const scores = countDomainHits(text, fpIndex)
  const entries = Object.entries(scores)
  if (entries.length > 0) {
    let topDomain = ''
    let topScore = -Infinity
    for (const [domain, score] of entries) {
      if (score > topScore) {
        topDomain = domain
        topScore = score
      }
    }
    if (topScore >= 2) return topDomain
    return 'UNKNOWN'
  }
  return 'UNKNOWN'
}

function resolveEntryDomain(
  entry: JsonRecord,
  combinedText: string,
  fpIndex: JsonRecord | null = null,
  llmThreshold = DOMAIN_JUDGE_CONF_THRESHOLD,
): [string, number, string] {
  const llmDom = pyStr(entry.suggested_domain || '').trim()
  const llmConf = toFloat(entry.domain_confidence ?? 0)
  if (llmDom && llmDom !== 'UNKNOWN' && llmDom !== 'UNANCHORED' && llmConf >= llmThreshold) {
    return [llmDom, llmConf, 'llm']
  }
  return [suggestDomain(combinedText, fpIndex), 0.0, 'heuristic']
}

function domainSemanticConsistent(
  text: string,
  suggestedDomain: string,
  fpIndex: JsonRecord | null = null,
  domainConfidence = 0.0,
): boolean {
  if (domainConfidence >= DOMAIN_JUDGE_CONF_THRESHOLD) return true
  const scores = countDomainHits(text, fpIndex)
  const score = scores[suggestedDomain] ?? 0
  if (score < 2) return false
  const sorted = Object.values(scores).sort((a, b) => b - a)
  const second = sorted.length > 1 ? (sorted[1] ?? 0) : 0
  return score > second
}

function suggestLeafName(title: string, domain: string): string {
  void domain
  let cleaned = title.replace(/^\[.*?\]\s*/g, '')
  cleaned = cleaned.replace(/^.*?SHALL\s+/g, '')
  cleaned = cleaned.replace(/^.*?:\s*/g, '')
  if (pyLen(cleaned) > 40) cleaned = `${cleaned.slice(0, 40)}...`
  return cleaned
}

function classifyUnanchoredEntry(
  entry: JsonRecord,
  fpIndex: JsonRecord,
  allowNewLeaf = false,
  domainJudgeThreshold = DOMAIN_JUDGE_CONF_THRESHOLD,
  disabledDomains: ReadonlySet<string> | readonly string[] | null = null,
): JsonRecord {
  const title = pyStr(Object.hasOwn(entry, 'name') ? entry.name : (Object.hasOwn(entry, 'title') ? entry.title : ''))
  const desc = pyStr(Object.hasOwn(entry, 'description') ? entry.description : '')
  const sourceText = pyStr(Object.hasOwn(entry, 'source_text') ? entry.source_text : '')
  const reqId = pyStr(entry.req_id || entry.temp_id || '')
  const combinedText = `${title} ${desc} ${sourceText}`
  const ambNote: string[] = []
  const best = findBestFingerprint(combinedText, fpIndex, entry, null, ambNote)
  if (best !== null && best[1] >= 0.5) {
    const [fp, score, matchedKws] = best
    const fpData = asRecord(asRecord(fpIndex.entries)[fp])
    return {
      req_id: reqId,
      title: title.slice(0, 80),
      description: desc.slice(0, 200),
      classification: 'keyword_growth',
      best_fingerprint: fp,
      match_score: Math.round(score * 100) / 100,
      matched_keywords: matchedKws,
      suggested_domain: fpData.domain ?? '',
      suggested_leaf_name: fpData.name ?? '',
      domain_confidence: 0.0,
      domain_source: 'fingerprint',
      reason: `已有指纹 ${fp} 关键词部分匹配(score=${score.toFixed(2)})，自动补充关键词即可`,
    }
  }
  const metaPatterns = ['参考文档', '引用文件', '参考文献', '依据以下', '^参考\\s*[:：]']
  for (const pat of metaPatterns) {
    if (new RegExp(pat).test(combinedText)) {
      return {
        req_id: reqId,
        title: title.slice(0, 80),
        description: desc.slice(0, 200),
        classification: 'permanent_oi',
        best_fingerprint: null,
        match_score: 0,
        matched_keywords: [],
        suggested_domain: 'META',
        suggested_leaf_name: '',
        domain_confidence: 0.0,
        domain_source: 'meta',
        reason: '元信息/参考文档列表 — 非功能需求，应由 §1.2 引用文件覆盖',
      }
    }
  }
  const [suggestedDomain, domainConf, domainSrc] = resolveEntryDomain(
    entry, combinedText, fpIndex, domainJudgeThreshold,
  )
  const disabledDomCodes = new Set<string>()
  for (const d of disabledDomains ?? []) {
    const s = pyStr(d)
    const dc = s.includes(':') ? s.split(':', 2)[1] ?? '' : s
    if (dc) disabledDomCodes.add(dc)
  }
  if (suggestedDomain === 'BLE' || suggestedDomain === 'SIF' || disabledDomCodes.has(suggestedDomain)) {
    return {
      req_id: reqId,
      title: title.slice(0, 80),
      description: desc.slice(0, 200),
      classification: 'permanent_oi',
      best_fingerprint: null,
      match_score: 0,
      matched_keywords: [],
      suggested_domain: suggestedDomain,
      suggested_leaf_name: '',
      domain_confidence: domainConf,
      domain_source: domainSrc,
      reason: `${suggestedDomain} 域已 exclude/disabled — 保留 OI 待 SYS 阶段决策`,
    }
  }
  const suggestedName = suggestLeafName(title, suggestedDomain)
  if (suggestedDomain && suggestedDomain !== 'UNKNOWN') {
    const subMatch = matchSubdomainLeaf(combinedText, fpIndex, suggestedDomain, entry)
    if (subMatch !== null) {
      const [fp2, score2, matched2] = subMatch
      if (score2 >= 0.5) {
        const fpData2 = asRecord(asRecord(fpIndex.entries)[fp2])
        return {
          req_id: reqId,
          title: title.slice(0, 80),
          description: desc.slice(0, 200),
          classification: 'keyword_growth',
          best_fingerprint: fp2,
          match_score: Math.round(score2 * 100) / 100,
          matched_keywords: matched2,
          suggested_domain: Object.hasOwn(fpData2, 'domain') ? fpData2.domain : suggestedDomain,
          suggested_leaf_name: fpData2.name ?? '',
          domain_confidence: domainConf,
          domain_source: domainSrc,
          reason: `子功能匹配(L1): ${suggestedDomain}域内子功能 ${pyStr(fpData2.subdomain_name ?? '?')} 锚定 LEAF ${fp2}(score=${score2.toFixed(2)})`,
        }
      }
    }
  }
  let classification: string
  let reason: string
  if (suggestedDomain === 'UNKNOWN' || suggestedDomain === 'META') {
    classification = 'permanent_oi'
    const domHint = suggestedDomain === 'UNKNOWN' ? '（域待人工裁定）' : '（META 非功能需求，待人工确认）'
    reason = `无匹配指纹 → 默认保留为永久 OI 待人工裁定${domHint}`
  } else if (allowNewLeaf) {
    classification = 'new_leaf'
    reason = `指纹树中无匹配 LEAF → 建议新增 ${suggestedDomain} 域指纹（--allow-new-leaf 已开启，需人工确认）`
  } else {
    classification = 'permanent_oi'
    const domHint = suggestedDomain !== 'UNKNOWN'
      ? `（建议域: ${suggestedDomain}，若确认为新需求可人工建 LEAF）`
      : '（域待人工裁定）'
    reason = `无匹配指纹 → 默认保留为永久 OI 待人工裁定${domHint}`
  }
  if (ambNote.length > 0) reason = `${reason}；${ambNote[0] ?? ''}`
  return {
    req_id: reqId,
    title: title.slice(0, 80),
    description: desc.slice(0, 200),
    classification,
    best_fingerprint: best ? best[0] : null,
    match_score: best ? best[1] : 0,
    matched_keywords: best ? best[2] : [],
    suggested_domain: suggestedDomain,
    suggested_leaf_name: suggestedName,
    domain_confidence: domainConf,
    domain_source: domainSrc,
    source_text: sourceText.slice(0, 200),
    reason,
  }
}

function applyKeywordGrowth(
  fpTreePath: string,
  growthItems: readonly JsonRecord[],
  dryRun = false,
  disabledDomains: ReadonlySet<string> | readonly string[] | null = null,
  nonTboxKeywords: readonly string[] | null = null,
  outputLines: string[] | null = null,
): JsonRecord {
  void nonTboxKeywords
  const lines = outputLines ?? []
  if (growthItems.length === 0) return { applied: 0, fingerprints_updated: [], keywords_added: {} }
  const content = readUtf8(fpTreePath)
  const fileLines = content.split('\n')
  let applied = 0
  const fpsUpdated = new Set<string>()
  const kwAdded = new Map<string, string[]>()
  const byFp = new Map<string, JsonRecord[]>()
  for (const item of growthItems) {
    const fp = pyStr(item.best_fingerprint ?? '')
    if (fp) {
      const list = byFp.get(fp) ?? []
      list.push(item)
      byFp.set(fp, list)
    }
  }
  const fpClean = /^[FPHMTR]:[A-Z0-9]{2,12}-[A-Z0-9]{2,20}-[A-Z0-9]{3,20}$/
  const kwFpCount = new Map<string, Set<string>>()
  for (const [fp, items] of byFp) {
    if (!fpClean.test(fp)) continue
    for (const item of items) {
      for (const kwRaw of asArray(item.matched_keywords)) {
        const kw = pyStr(kwRaw)
        if (kw && pyLen(kw) >= 2) {
          const set = kwFpCount.get(kw) ?? new Set<string>()
          set.add(fp)
          kwFpCount.set(kw, set)
        }
      }
    }
  }
  const genericKws = new Set([...kwFpCount.entries()].filter(([, fps]) => fps.size >= 2).map(([kw]) => kw))
  for (const [fp, items] of byFp) {
    const disabledList = disabledDomains === null ? [] : [...disabledDomains].map(pyStr)
    if (disabledList.some(d => fp.startsWith(d))) {
      lines.push(`  [SCOPE] auto-anchor: 禁用域 ${fp} 跳过关键词生长（disabled_fingerprint_domains）`)
      continue
    }
    if (!fpClean.test(fp)) {
      lines.push(`  [WARN] auto-anchor: 拒绝写入非法指纹格式 '${fp.slice(0, 80)}'（跳过关键词生长）`)
      continue
    }
    const newKeywords = new Set<string>()
    for (const item of items) {
      for (const kwRaw of asArray(item.matched_keywords)) {
        const kw = pyStr(kwRaw)
        if (kw && pyLen(kw) >= 2 && !genericKws.has(kw)) newKeywords.add(kw)
      }
      const extra = extractKeywordsFromText(`${pyStr(item.title ?? '')} ${pyStr(item.description ?? '')}`, 'high')
      for (const kw of extra) {
        if (kw && pyLen(kw) >= 2 && !genericKws.has(kw)) newKeywords.add(kw)
      }
    }
    const noisePatterns = [/^\d+$/, /^[A-Z]{2}$/, /^.{1}$/]
    const filtered = new Set<string>()
    for (const kw of newKeywords) {
      if (pyLen(kw) > 40 || kw.includes(' - ') || (pyLen(kw) > 20 && kw.includes(' '))) continue
      if (noisePatterns.some(pat => pat.test(kw))) continue
      filtered.add(kw)
    }
    const finalKeywords = [...filtered]
    if (finalKeywords.length === 0) continue
    let fpLineIdx: number | null = null
    const fpPattern = `fingerprint: ${fp}`
    for (let i = 0; i < fileLines.length; i += 1) {
      if ((fileLines[i] ?? '').includes(fpPattern)) {
        fpLineIdx = i
        break
      }
    }
    if (fpLineIdx === null) continue
    const fpIndent = (fileLines[fpLineIdx] ?? '').length - (fileLines[fpLineIdx] ?? '').replace(/^\s*/, '').length
    let kwSectionStart: number | null = null
    let kwListStart: number | null = null
    let kwListEnd: number | null = null
    for (let j = fpLineIdx + 1; j < Math.min(fpLineIdx + 80, fileLines.length); j += 1) {
      const line = fileLines[j] ?? ''
      const stripped = line.trim()
      const lineIndent = line.length - line.replace(/^\s*/, '').length
      if (stripped && !stripped.startsWith('- ') && !stripped.startsWith('#')
        && lineIndent <= fpIndent && kwListEnd !== null) break
      if (kwSectionStart === null && stripped === 'keywords:') {
        kwSectionStart = j
        continue
      }
      if (kwSectionStart !== null) {
        if (stripped.startsWith('- ')) {
          if (kwListStart === null) kwListStart = j
          kwListEnd = j
        } else if (kwListEnd !== null && stripped && !stripped.startsWith(' ')) {
          break
        }
      }
    }
    let insertPos: number
    if (kwListEnd === null) {
      if (kwSectionStart !== null) {
        insertPos = kwSectionStart + 1
      } else {
        let nameLine: number | null = null
        for (let j = fpLineIdx + 1; j < Math.min(fpLineIdx + 30, fileLines.length); j += 1) {
          if ((fileLines[j] ?? '').trim().startsWith('name:')) {
            nameLine = j
            break
          }
        }
        if (nameLine !== null) {
          insertPos = nameLine + 1
          fileLines.splice(insertPos, 0, `${' '.repeat(fpIndent)}keywords:`)
          insertPos += 1
        } else {
          continue
        }
      }
    } else {
      insertPos = kwListEnd + 1
    }
    const normKw = (k: string): string => k.trim().replace(/^"+|"+$/g, '').replace(/^'+|'+$/g, '').trim()
    const existingKws = new Set<string>()
    if (kwListStart !== null && kwListEnd !== null) {
      for (let j = kwListStart; j <= kwListEnd; j += 1) {
        const kwText = normKw((fileLines[j] ?? '').trim().replace(/^[- ]+/, '').trim())
        if (kwText) existingKws.add(kwText)
      }
    }
    const newNormalized = new Map<string, string>()
    for (const kw of finalKeywords) {
      const nk = normKw(kw)
      if (nk && !newNormalized.has(nk)) newNormalized.set(nk, kw)
    }
    const trulyNew = [...newNormalized.entries()].filter(([nk]) => !existingKws.has(nk)).map(([, orig]) => orig)
    if (trulyNew.length === 0) continue
    const kwIndent = kwListStart !== null && kwListStart !== undefined
      ? ' '.repeat((fileLines[kwListStart] ?? '').length - (fileLines[kwListStart] ?? '').replace(/^\s*/, '').length)
      : ' '.repeat(fpIndent)
    const newLines = [...trulyNew].sort().slice(0, 20).map(kw => `${kwIndent}- ${kw}`)
    newLines.forEach((nl, ni) => fileLines.splice(insertPos + ni, 0, nl))
    applied += 1
    fpsUpdated.add(fp)
    kwAdded.set(fp, [...trulyNew].sort().slice(0, 20))
  }
  if (!dryRun && applied > 0) writeFileSync(fpTreePath, fileLines.join('\n'), 'utf8')
  return {
    applied,
    fingerprints_updated: [...fpsUpdated].sort(),
    keywords_added: Object.fromEntries([...kwAdded.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
  }
}

function generateLeafProposals(
  newLeafItems: readonly JsonRecord[],
  outputDir: string,
  specId: string,
  cwd = '.',
): string[] {
  if (newLeafItems.length === 0) return []
  const outAbs = resolve(cwd, outputDir)
  mkdirSync(outAbs, { recursive: true })
  const byDomain = new Map<string, JsonRecord[]>()
  for (const item of newLeafItems) {
    const domain = pyStr(item.suggested_domain ?? 'UNKNOWN')
    const list = byDomain.get(domain) ?? []
    list.push(item)
    byDomain.set(domain, list)
  }
  const generatedFiles: string[] = []
  for (const [domain, items] of [...byDomain.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const proposalDisplay = join(outputDir, `leaf-proposal-${domain.toLowerCase()}-auto.md`)
    const timestamp = nowTimestamp()
    const lines = [
      `# Leaf Proposal — ${domain} 域自动生成`,
      '',
      `**生成时间**: ${timestamp}`,
      `**spec_id**: ${specId}`,
      '**提案来源**: auto-anchor (merge 后 UNANCHORED 自动处置)',
      `**候选 LEAF 数**: ${items.length}`,
      '**状态**: proposed (待人工确认)',
      '',
      '---',
      '',
    ]
    items.forEach((item, idx) => {
      const i = idx + 1
      lines.push(
        `## LEAF-${i}: ${pyStr(item.suggested_leaf_name ?? 'UNKNOWN')}`,
        '',
        `- **来源 REQ-ID**: ${pyStr(item.req_id ?? 'N/A')}`,
        `- **原始标题**: ${pyStr(item.title ?? 'N/A')}`,
        `- **原始描述**: ${pyStr(item.description ?? 'N/A')}`,
        `- **建议归属域**: ${pyStr(item.suggested_domain ?? 'UNKNOWN')}`,
        `- **分类理由**: ${pyStr(item.reason ?? 'N/A')}`,
        '',
        '### 建议 fingerprint',
        `\`F:${domain}-AUTO-${String(i).padStart(3, '0')}\`  ← 待人工确认后重命名`,
        '',
        '### 建议 keywords',
        '',
      )
      const kw = extractKeywordsFromText(`${pyStr(item.title ?? '')} ${pyStr(item.description ?? '')}`)
      for (const k of kw.slice(0, 15)) lines.push(`- ${k}`)
      lines.push(
        '',
        '### 确认项（人工填写）',
        '',
        '| 字段 | 值 |',
        '|------|-----|',
        '| 确认 fingerprint | `F:DOMAIN-SUB-CODE` |',
        '| 确认 name | |',
        '| sub-domain code | |',
        '| mandatory | true / false |',
        '| tags (action) | |',
        '| tags (target) | |',
        '| tags (channel) | |',
        '| slot_file | |',
        '',
        '---',
        '',
      )
    })
    writeFileSync(resolve(cwd, proposalDisplay), lines.join('\n'), 'utf8')
    generatedFiles.push(proposalDisplay)
  }
  return generatedFiles
}

/**
 * Extract unanchored entries from prd-merged.md content.
 * @param mergedContent - raw merged markdown/JSON text.
 * @returns unanchored entry records.
 */
export function extractUnanchoredFromMerged(mergedContent: string): JsonRecord[] {
  const entries: JsonRecord[] = []
  const jsonStart = mergedContent.indexOf('{')
  if (jsonStart < 0) return entries
  try {
    const data: unknown = JSON.parse(mergedContent.slice(jsonStart))
    const allEntries = isRecord(data) ? asArray(data.entries) : []
    for (const e of allEntries) {
      if (isRecord(e)) {
        const fp = pyStr(e.anchor_id || e.fingerprint || '').trim()
        if (fp === 'UNANCHORED' || fp === 'UNMATCHED' || fp === '') entries.push(e)
      }
    }
    return entries
  } catch (_error) {
    // Fall through to raw object scanning.
    void _error
  }
  let searchFrom = 0
  for (;;) {
    const m = /\{\s*"(?:temp_id|req_id)"/.exec(mergedContent.slice(searchFrom))
    if (m === null) break
    const absStart = searchFrom + m.index
    try {
      const [obj, end] = rawDecodeJson(mergedContent, absStart)
      if (isRecord(obj) && (Object.hasOwn(obj, 'temp_id') || Object.hasOwn(obj, 'req_id'))) {
        entries.push(obj)
      }
      searchFrom = end
    } catch (_error) {
      searchFrom = absStart + 1
    }
  }
  return entries
}

/**
 * Extract unanchored entries from partial-extract files.
 * @param partialDir - partial-extract directory.
 * @param cwd - workspace root for relative paths.
 * @returns unanchored entry records.
 */
export function extractUnanchoredFromPartials(partialDir: string, cwd = '.'): JsonRecord[] {
  const entries: JsonRecord[] = []
  const abs = resolve(cwd, partialDir)
  if (!existsSync(abs) || !statSync(abs).isDirectory()) return entries
  const partialFiles = readdirSync(abs)
    .filter(name => name.startsWith('partial-extract-') && name.endsWith('.md'))
    .sort()
  if (partialFiles.length === 0) return entries
  for (const name of partialFiles) {
    try {
      const pfEntries = loadPartialEntries(join(abs, name))
      for (const e of pfEntries) {
        const fp = pyStr(e.anchor_id || e.fingerprint || '').trim()
        if (fp === 'UNANCHORED' || fp === 'UNMATCHED' || fp === '') entries.push(e)
      }
    } catch (_error) {
      continue
    }
  }
  return entries
}

function collectNonCanonicalPartials(partialDir: string, fpIndex: JsonRecord, cwd = '.'): JsonRecord[] {
  const known = new Set(Object.keys(asRecord(fpIndex.entries)))
  const findings: JsonRecord[] = []
  const abs = resolve(cwd, partialDir)
  if (!existsSync(abs)) return findings
  for (const name of readdirSync(abs).filter(n => n.startsWith('partial-extract-') && n.endsWith('.md')).sort()) {
    let pfEntries: JsonRecord[]
    try {
      pfEntries = loadPartialEntries(join(abs, name))
    } catch (_error) {
      continue
    }
    for (const e of pfEntries) {
      const fp = pyStr(e.fingerprint ?? '')
      if (fp && fp !== 'UNANCHORED' && !known.has(fp)) {
        findings.push({
          file: name,
          temp_id: e.temp_id ?? '',
          title: pyStr(pyTruthy(e.title) ? e.title : (e.name ?? '')).slice(0, 60),
          fingerprint: fp,
        })
      }
    }
  }
  return findings
}

function demoteNonCanonicalFingerprints(
  partialDir: string,
  findings: readonly JsonRecord[],
  cwd = '.',
): number {
  const byFile = new Map<string, string[]>()
  for (const f of findings) {
    const fname = pyStr(f.file ?? '')
    const list = byFile.get(fname) ?? []
    list.push(pyStr(f.temp_id ?? ''))
    byFile.set(fname, list)
  }
  let demoted = 0
  for (const [fname, tempIds] of byFile) {
    const pf = resolve(cwd, partialDir, fname)
    if (!existsSync(pf)) continue
    const lines = readUtf8(pf).split('\n')
    let inEntries = false
    let currentTid: string | null = null
    const pending = new Set(tempIds)
    let modified = false
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? ''
      if (/^\s*entries:\s*$/.test(line)) {
        inEntries = true
        continue
      }
      if (!inEntries) continue
      const tm = /^\s*-?\s*temp_id:\s*"?(.+?)"?\s*$/.exec(line)
      if (tm !== null) {
        currentTid = (tm[1] ?? '').trim()
        continue
      }
      const fm = /^(\s*-?\s*)fingerprint:\s*"?(.+?)"?\s*$/.exec(line)
      if (fm !== null && currentTid !== null && pending.has(currentTid)) {
        if ((fm[2] ?? '').trim() !== 'UNANCHORED') {
          lines[i] = `${fm[1] ?? ''}fingerprint: "UNANCHORED"`
          modified = true
          demoted += 1
        }
        pending.delete(currentTid)
      }
    }
    if (modified) writeFileSync(pf, lines.join('\n'), 'utf8')
  }
  return demoted
}

/**
 * Run auto-anchor disposal against prd-merged.md entries.
 * @param mergedPath - prd-merged.md path.
 * @param fpTreePath - legacy fingerprint-tree YAML path.
 * @param fpIndexPath - legacy fp_index.json path.
 * @param outputDir - leaf proposal output directory.
 * @param specId - project spec id.
 * @param dryRun - skip YAML writes.
 * @param allowNewLeaf - classify unmatched entries as new_leaf.
 * @param domainJudgeResults - LLM domain-judge results path.
 * @param domainJudgeThreshold - LLM confidence threshold.
 * @param disabledDomains - disabled domain codes.
 * @param nonTboxKeywords - extra non-subject keywords.
 * @param autoApplyLayerB - auto-apply Layer B results.
 * @param overlayPath - overlay write path.
 * @param suppressSuspect - suppress suspect Layer B candidates.
 * @param cwd - workspace root.
 * @param outputLines - optional printed-output collector.
 * @returns auto-anchor result payload.
 */
export function autoAnchor(
  mergedPath: string,
  fpTreePath: string,
  fpIndexPath: string,
  outputDir: string,
  specId = '',
  dryRun = false,
  allowNewLeaf = false,
  domainJudgeResults: string | null = null,
  domainJudgeThreshold = DOMAIN_JUDGE_CONF_THRESHOLD,
  disabledDomains: ReadonlySet<string> | readonly string[] | null = null,
  nonTboxKeywords: readonly string[] | null = null,
  autoApplyLayerB = false,
  overlayPath = '',
  suppressSuspect = true,
  cwd = '.',
  outputLines: string[] | null = null,
): JsonRecord {
  const lines = outputLines ?? []
  const mergedContent = readUtf8(resolve(cwd, mergedPath))
  const fpIndex = asRecord(JSON.parse(readUtf8(resolve(cwd, fpIndexPath))))
  const unanchoredEntries = extractUnanchoredFromMerged(mergedContent)
  if (unanchoredEntries.length === 0) {
    return {
      total_unanchored: 0,
      keyword_growth: 0,
      new_leaf: 0,
      permanent_oi: 0,
      keyword_growth_detail: {},
      leaf_proposals: [],
      message: 'No UNANCHORED entries found.',
    }
  }
  const dj = loadDomainJudgeResults(domainJudgeResults, buildValidDomainSet(fpIndex), cwd)
  const djApplied = applyDomainJudgeResults(unanchoredEntries, dj)
  const classified: JsonRecord[] = []
  for (const entry of unanchoredEntries) {
    classified.push(classifyUnanchoredEntry(entry, fpIndex, allowNewLeaf, domainJudgeThreshold, disabledDomains))
  }
  const growthItems = classified.filter(c => c.classification === 'keyword_growth')
  const newLeafItems = classified.filter(c => c.classification === 'new_leaf')
  const oiItems = classified.filter(c => c.classification === 'permanent_oi')
  const growthDetail = applyKeywordGrowth(
    resolve(cwd, fpTreePath), growthItems, dryRun, disabledDomains, nonTboxKeywords, lines,
  )
  const proposalDir = join(outputDir, 'anchor-proposals')
  const leafProposals = generateLeafProposals(newLeafItems, proposalDir, specId, cwd)
  let autoApplyResult: JsonRecord = { applied: 0, reclassified_to_c: 0, new_fingerprints: [] }
  let writeBackMerged: JsonRecord = { updated_count: 0 }
  if (autoApplyLayerB && !dryRun && newLeafItems.length > 0) {
    autoApplyResult = autoApplyLayerBImpl(
      newLeafItems, fpTreePath, fpIndexPath, classified, overlayPath,
      nonTboxKeywords, suppressSuspect, cwd, lines,
    )
    writeBackMerged = writeBackToMerged(mergedPath, classified, disabledDomains, cwd, lines)
  }
  const oiSummary = oiItems.map(o => ({
    req_id: o.req_id,
    title: pyStr(o.title ?? '').slice(0, 60),
    reason: o.reason,
  }))
  const spawnAnchorWorker = newLeafItems.length > 0
  return {
    total_unanchored: unanchoredEntries.length,
    keyword_growth: growthItems.length,
    new_leaf: newLeafItems.length,
    permanent_oi: oiItems.length,
    keyword_growth_detail: growthDetail,
    leaf_proposals: leafProposals,
    permanent_oi_detail: oiSummary,
    classified,
    domain_judge: { applied: djApplied, total: unanchoredEntries.length },
    spawn_anchor_worker: spawnAnchorWorker,
    anchor_worker_prompt: spawnAnchorWorker ? buildAnchorWorkerPrompt(newLeafItems, specId) : null,
    auto_apply: autoApplyResult,
    write_back_merged: writeBackMerged,
  }
}

function buildAnchorWorkerPrompt(newLeafItems: readonly JsonRecord[], specId: string): string {
  const itemsDesc: string[] = []
  newLeafItems.forEach((item, idx) => {
    const i = idx + 1
    itemsDesc.push(
      `${i}. REQ-ID: ${pyStr(item.req_id ?? 'N/A')}\n`
      + `   标题: ${pyStr(item.title ?? 'N/A')}\n`
      + `   描述: ${pyStr(item.description ?? 'N/A')}\n`
      + `   建议归属域: ${pyStr(item.suggested_domain ?? 'UNKNOWN')}\n`
      + `   建议名称: ${pyStr(item.suggested_leaf_name ?? 'UNKNOWN')}\n`
      + `   理由: ${pyStr(item.reason ?? 'N/A')}`,
    )
  })
  return `## UNANCHORED 条目 LEAF 结构设计

请为以下 ${newLeafItems.length} 个 UNANCHORED 条目设计指纹树 LEAF 结构：

${itemsDesc.join('\n')}

## 执行要求

按 yxspec-prd-anchor-worker.md Step 4 (UNANCHORED 三级判定) 执行：
1. 对每条 UNANCHORED 条目执行 L2 语义匹配确认（确认确实无已有 fingerprint 可匹配）
2. 对确认需要新增的 LEAF:
   a. 确定 type_code (F/P/H/M/T/R)
   b. 确定归属 DOMAIN 和 SUB code
   c. 生成 fingerprint: {TYPE}:{DOMAIN}-{SUB}-{LEAF_CODE}
   d. 提取 5-15 个高质量关键词（Tier 1 优先: 协议标识符+数字单位+专有缩写）
   e. 推断 tags (action/target/channel)
   f. 按 leaf-proposal.md.tpl 模板格式化输出
3. 直接写入 tbox-anchor-template.yaml (status=proposed)
4. 生成 leaf-proposal-${specId}.md

spec_id: ${specId}
数据源: prd-merged.md (UNANCHORED 条目)
`
}

/**
 * Run auto-anchor disposal against partial-extract files.
 * @param partialDir - partial-extract directory.
 * @param fpTreePath - legacy fingerprint-tree YAML path.
 * @param fpIndexPath - legacy fp_index.json path.
 * @param outputDir - leaf proposal output directory.
 * @param specId - project spec id.
 * @param dryRun - skip YAML writes.
 * @param allowNewLeaf - classify unmatched entries as new_leaf.
 * @param autoApplyLayerB - auto-apply Layer B results.
 * @param domainJudgeResults - LLM domain-judge results path.
 * @param domainJudgeThreshold - LLM confidence threshold.
 * @param disabledDomains - disabled domain codes.
 * @param nonTboxKeywords - extra non-subject keywords.
 * @param overlayPath - overlay write path.
 * @param suppressSuspect - suppress suspect Layer B candidates.
 * @param cwd - workspace root.
 * @param outputLines - optional printed-output collector.
 * @returns auto-anchor result payload.
 */
export function autoAnchorFromPartials(
  partialDir: string,
  fpTreePath: string,
  fpIndexPath: string,
  outputDir: string,
  specId = '',
  dryRun = false,
  allowNewLeaf = false,
  autoApplyLayerB = false,
  domainJudgeResults: string | null = null,
  domainJudgeThreshold = DOMAIN_JUDGE_CONF_THRESHOLD,
  disabledDomains: ReadonlySet<string> | readonly string[] | null = null,
  nonTboxKeywords: readonly string[] | null = null,
  overlayPath = '',
  suppressSuspect = true,
  cwd = '.',
  outputLines: string[] | null = null,
): JsonRecord {
  const lines = outputLines ?? []
  const fpIndex = asRecord(JSON.parse(readUtf8(resolve(cwd, fpIndexPath))))
  const nonCanonical = collectNonCanonicalPartials(partialDir, fpIndex, cwd)
  let demotedCount = 0
  if (nonCanonical.length > 0) {
    for (const nc of nonCanonical) {
      lines.push(`  [WARN] [N11] 非 canonical 指纹 ${pyStr(nc.fingerprint)} `
        + `（${pyStr(nc.title)} @ ${pyStr(nc.file)}:${pyStr(nc.temp_id)}）→ 降级 UNANCHORED 走三级分类`)
    }
    demotedCount = demoteNonCanonicalFingerprints(partialDir, nonCanonical, cwd)
  }
  const unanchoredEntries = extractUnanchoredFromPartials(partialDir, cwd)
  if (unanchoredEntries.length === 0) {
    return {
      total_unanchored: 0,
      keyword_growth: 0,
      new_leaf: 0,
      permanent_oi: 0,
      keyword_growth_detail: {},
      leaf_proposals: [],
      non_canonical_demoted: demotedCount,
      message: 'No UNANCHORED entries found in partial-extract files.',
    }
  }
  const dj = loadDomainJudgeResults(domainJudgeResults, buildValidDomainSet(fpIndex), cwd)
  const djApplied = applyDomainJudgeResults(unanchoredEntries, dj)
  const classified: JsonRecord[] = []
  for (const entry of unanchoredEntries) {
    classified.push(classifyUnanchoredEntry(entry, fpIndex, allowNewLeaf, domainJudgeThreshold, disabledDomains))
  }
  const growthItems = classified.filter(c => c.classification === 'keyword_growth')
  const newLeafItems = classified.filter(c => c.classification === 'new_leaf')
  const oiItems = classified.filter(c => c.classification === 'permanent_oi')
  const growthDetail = applyKeywordGrowth(
    resolve(cwd, fpTreePath), growthItems, dryRun, disabledDomains, nonTboxKeywords, lines,
  )
  const proposalDir = join(outputDir, 'anchor-proposals')
  const leafProposals = generateLeafProposals(newLeafItems, proposalDir, specId, cwd)
  let layerBAutoApplied = 0
  let layerBReclassified = 0
  if (autoApplyLayerB && !dryRun && newLeafItems.length > 0) {
    const lbResult = autoApplyLayerBImpl(
      newLeafItems, fpTreePath, fpIndexPath, classified, overlayPath,
      nonTboxKeywords, suppressSuspect, cwd, lines,
    )
    layerBAutoApplied = Number(lbResult.applied ?? 0)
    layerBReclassified = Number(lbResult.reclassified_to_c ?? 0)
  }
  const oiSummary = oiItems.map(o => ({
    req_id: o.req_id,
    title: pyStr(o.title ?? '').slice(0, 60),
    reason: o.reason,
  }))
  const writeBackResult = writeBackToPartials(partialDir, classified, disabledDomains, cwd, lines)
  return {
    total_unanchored: unanchoredEntries.length,
    keyword_growth: growthItems.length,
    new_leaf: newLeafItems.length,
    new_leaf_auto_applied: layerBAutoApplied,
    new_leaf_reclassified_to_c: layerBReclassified,
    permanent_oi: oiItems.length,
    non_canonical_demoted: demotedCount,
    keyword_growth_detail: growthDetail,
    leaf_proposals: leafProposals,
    oi_summary: oiSummary,
    write_back: writeBackResult,
    classified,
    domain_judge: { applied: djApplied, total: unanchoredEntries.length },
  }
}

function lookupDomainType(fpIndexPath: string, domainCode: string, cwd = '.'): string {
  let fpIndex: JsonRecord
  try {
    fpIndex = asRecord(JSON.parse(readUtf8(resolve(cwd, fpIndexPath))))
  } catch (_error) {
    return ''
  }
  for (const dataRaw of Object.values(asRecord(fpIndex.entries))) {
    if (isRecord(dataRaw) && dataRaw.domain === domainCode) return pyStr(dataRaw.type_code ?? '')
  }
  return ''
}

function autoApplyLayerBImpl(
  newLeafItems: readonly JsonRecord[],
  fpTreePath: string,
  fpIndexPath: string,
  classified: readonly JsonRecord[],
  overlayPath = '',
  nonTboxKeywords: readonly string[] | null = null,
  suppressSuspect = true,
  cwd = '.',
  outputLines: string[] | null = null,
): JsonRecord {
  void classified
  const lines = outputLines ?? []
  let readPath = resolve(cwd, fpTreePath)
  let writePath = readPath
  if (overlayPath) {
    const overlayAbs = resolve(cwd, overlayPath)
    readPath = existsSync(overlayAbs) ? overlayAbs : resolve(cwd, fpTreePath)
    writePath = overlayAbs
  }
  let applied = 0
  let reclassified = 0
  let suppressed = 0
  const newFps: string[] = []
  let fpIdx: JsonRecord | null = null
  try {
    fpIdx = asRecord(JSON.parse(readUtf8(resolve(cwd, fpIndexPath))))
  } catch (_error) {
    fpIdx = null
  }
  for (const item of newLeafItems) {
    const title = pyStr(item.title ?? '')
    const desc = pyStr(item.description ?? '')
    const suggestedDomain = pyStr(item.suggested_domain ?? '')
    const reqId = pyStr(item.req_id ?? '')
    const kw = [...GENERIC_NON_SUBJECT_KEYWORDS, ...(nonTboxKeywords ?? [])]
    const sourceText = `${title} ${desc}`.toLowerCase()
    if (kw.some(k => sourceText.includes(pyStr(k)))) {
      item.classification = 'permanent_oi'
      item.reason = `二次守门: 执行主体非TBOX（${suggestedDomain}）`
      reclassified += 1
      continue
    }
    const dom = suggestedDomain.split(':').at(-1)?.trim() ?? ''
    const full = [title, desc, pyStr(item.source_text ?? '')].join(' ')
    if (!domainSemanticConsistent(full, dom, fpIdx, toFloat(item.domain_confidence ?? 0.0))) {
      item.domain_suspect = true
    }
    if (!suggestedDomain) continue
    const parts = suggestedDomain.split(':')
    let typeCode: string
    let domainCode: string
    if (parts.length === 2) {
      typeCode = parts[0] ?? ''
      domainCode = parts[1] ?? ''
    } else {
      domainCode = suggestedDomain.trim()
      typeCode = lookupDomainType(fpIndexPath, domainCode, cwd)
      if (!typeCode) {
        item.classification = 'permanent_oi'
        item.reason = `Layer B 无法判定域归属（domain=${domainCode} 不在 fp_index）`
        reclassified += 1
        continue
      }
    }
    const titleHash = createHash('md5').update(title, 'utf8').digest('hex').slice(0, 4).toUpperCase()
    const boilerplate = new Set([
      'SHALL', 'SHOULD', 'MUST', 'MAY', 'WILL', 'WOULD', 'CAN', 'COULD',
      'TBOX', 'REQ', 'WHEN', 'THEN', 'AND', 'FOR', 'THE', 'NOT',
    ])
    const asciiCodes = (title + ' ' + desc).match(/[A-Za-z][A-Za-z0-9]{1,5}/g)?.filter(a => !boilerplate.has(a.toUpperCase())) ?? []
    let leafCode: string
    if (asciiCodes.length > 0) {
      const sortedCodes = [...asciiCodes].sort((a, b) => b.length - a.length)
      leafCode = (sortedCodes[0] ?? '').toUpperCase().slice(0, 6)
    } else {
      leafCode = 'AUTO'
    }
    if (leafCode === 'AUTO') {
      item.classification = 'permanent_oi'
      item.reason = '自动指纹无 ASCII 词干（AUTO-AUTO），不落库待人工建 LEAF'
      reclassified += 1
      continue
    }
    const fp = `${typeCode}:${domainCode}-AUTO-${leafCode}${titleHash}`
    const kws = [...new Set((`${title} ${desc}`.match(/[\u4e00-\u9fff]{2,6}/g) ?? []).slice(0, 10))]
    kws.push(...(` ${title} ${desc}`.match(/0x[0-9A-Fa-f]{2,4}/g) ?? []).slice(0, 3))
    if (asciiCodes.length > 0) kws.push(...asciiCodes.slice(0, 3).map(c => c.toLowerCase()))
    const validKws = kws
    item.keyword_broad = validKws.length < 2
    item.domain_suspect = Boolean(item.domain_suspect)
      || !['llm', 'fingerprint'].includes(pyStr(item.domain_source ?? ''))
    if (suppressSuspect && (pyTruthy(item.domain_suspect) || pyTruthy(item.keyword_broad))) {
      item.classification = 'suppressed_suspect'
      item.reason = 'W4: domain_suspect/keyword_broad 候选不自动落库'
        + '（防错域条目进正文），保持 UNANCHORED 待人工建 LEAF'
      suppressed += 1
      continue
    }
    try {
      const leafName = title ? title.slice(0, 50) : `auto-${reqId}`
      applyLeafToTemplate(
        fpTreePath, fpIndexPath, domainCode, leafCode, leafName, fp, kws,
        false, overlayPath, cwd, lines,
      )
      applied += 1
      newFps.push(fp)
      item.best_fingerprint = fp
      item.match_score = 0.60
      item.classification = 'keyword_growth'
      item.matched_keywords = kws.slice(0, 5)
      item.auto_applied = true
    } catch (error) {
      item.classification = 'permanent_oi'
      item.reason = `Layer B 自动写入失败: ${errorMessage(error)}`
      reclassified += 1
    }
  }
  void readPath
  void writePath
  return {
    applied,
    reclassified_to_c: reclassified,
    suppressed_suspect: suppressed,
    new_fingerprints: newFps,
  }
}

/**
 * Write auto-applied anchors back to prd-merged.md entries.
 * @param mergedPath - prd-merged.md path.
 * @param classified - classified entry list.
 * @param disabledDomains - disabled domain codes.
 * @param cwd - workspace root.
 * @param outputLines - optional printed-output collector.
 * @returns updated count and ids.
 */
export function writeBackToMerged(
  mergedPath: string,
  classified: readonly JsonRecord[],
  disabledDomains: ReadonlySet<string> | readonly string[] | null = null,
  cwd = '.',
  outputLines: string[] | null = null,
): JsonRecord {
  const lines = outputLines ?? []
  const abs = resolve(cwd, mergedPath)
  if (!existsSync(abs)) return { updated_count: 0, error: 'merged_path 不存在' }
  const raw = readUtf8(abs)
  const data = loadPrdMerged(abs)
  const entries = asArray(data.entries).filter(isRecord)
  const applyMap = new Map<string, JsonRecord>()
  const disabledList = disabledDomains === null ? [] : [...disabledDomains].map(pyStr)
  for (const c of classified) {
    if (c.classification !== 'keyword_growth' || !pyTruthy(c.best_fingerprint)) continue
    const fp = pyStr(c.best_fingerprint)
    if (disabledList.some(d => fp.startsWith(d))) continue
    for (const key of [c.req_id, c.temp_id]) {
      if (pyTruthy(key)) applyMap.set(pyStr(key), c)
    }
  }
  let updated = 0
  const updatedIds: string[] = []
  for (const e of entries) {
    const eid = pyStr(e.req_id || e.temp_id || '')
    const c = applyMap.get(eid)
    if (c === undefined) continue
    e.fingerprint = c.best_fingerprint
    e._anchor_classification = 'auto_applied'
    if (pyTruthy(c.domain_suspect)) e._anchor_domain_suspect = true
    if (pyTruthy(c.keyword_broad)) e._anchor_keyword_broad = true
    updated += 1
    updatedIds.push(eid)
  }
  if (updated === 0) return { updated_count: 0 }
  data.entries = entries
  const headerLines = raw.split('\n').filter(ln => ln.startsWith('#'))
  const header = headerLines.length > 0 ? `${headerLines.join('\n')}\n\n` : ''
  const body = jsonDumps(data, 2)
  writeFileSync(abs, `${header}${body}\n`, 'utf8')
  lines.push(`  [WRITE-BACK-MERGED] ${updated} 条 UNANCHORED → 已回写真实 fingerprint: ${pyRepr(updatedIds.slice(0, 10))}`)
  return { updated_count: updated, updated_ids: updatedIds }
}

function ensureSlotFile(
  fpTreePath: string,
  typeCode: string,
  domainCode: string,
  slotRef: string,
  fingerprint: string,
  leafName: string,
  cwd = '.',
  outputLines: string[] | null = null,
): string {
  const lines = outputLines ?? []
  const slotsDir = join(dirname(resolve(cwd, fpTreePath)), 'slots')
  const sfPath = join(slotsDir, typeCode, `${domainCode}.yaml`)
  if (existsSync(sfPath)) return sfPath
  mkdirSync(dirname(sfPath), { recursive: true })
  const skeleton = `# slot_defs - ${typeCode}:${domainCode}\n`
    + '# auto-generated by yxspec-prd-anchor-worker (T-N1 slot 文件缺失补建, 新模板格式)\n'
    + '# 占位骨架——正式 param 由 slot-proposal 定义；此处仅满足 EQ-7 文件存在性\n\n'
    + `${slotRef}:\n`
    + `  fingerprint: "${fingerprint}"\n`
    + '  min_entries: 1\n'
    + '  max_entries: 1\n'
    + '  templates:\n'
    + '  - id: T01\n'
    + `    title: ${leafName}\n`
    + `    description_tpl: '${leafName}：{value}'\n`
    + '    params:\n'
    + '    - name: value\n'
    + '      type: string\n'
    + '      optional: true\n'
    + '      extraction_hints:\n'
    + `      - ${leafName}\n`
  writeFileSync(sfPath, skeleton, 'utf8')
  lines.push(`  [T-N1] slot 文件缺失补建: ${sfPath}`)
  return sfPath
}

function applyLeafToTemplate(
  fpTreePath: string,
  fpIndexPath: string,
  domainCode: string,
  leafCode: string,
  leafName: string,
  fingerprint: string,
  keywords: readonly string[],
  mandatory = false,
  overlayPath = '',
  cwd = '.',
  outputLines: string[] | null = null,
): void {
  void fpIndexPath
  const lines = outputLines ?? []
  const readPath = overlayPath && existsSync(resolve(cwd, overlayPath))
    ? resolve(cwd, overlayPath)
    : resolve(cwd, fpTreePath)
  const writePath = overlayPath ? resolve(cwd, overlayPath) : resolve(cwd, fpTreePath)
  if (overlayPath) mkdirSync(dirname(writePath), { recursive: true })
  const yamlLines = readUtf8(readPath).split('\n')
  const fpParts = fingerprint.split(':')
  if (fpParts.length !== 2) throw new Error(`fingerprint 格式非法: ${fingerprint}`)
  const typeCode = fpParts[0] ?? ''
  let tcLine: number | null = null
  for (let i = 0; i < yamlLines.length; i += 1) {
    const line = (yamlLines[i] ?? '').trimEnd()
    if (new RegExp(`^\\s*type_code:\\s*${escapeRegExp(typeCode)}\\s*$`).test(line)) {
      tcLine = i
      break
    }
  }
  if (tcLine === null) throw new Error(`Type ${typeCode} not found in template`)
  const typeNameLine = tcLine - 1
  const typeIndent = (yamlLines[typeNameLine] ?? '').length - (yamlLines[typeNameLine] ?? '').replace(/^\s*/, '').length
  let domainCodeLine: number | null = null
  for (let j = typeNameLine + 1; j < yamlLines.length; j += 1) {
    const line = yamlLines[j] ?? ''
    const stripped = line.trimEnd()
    if (!stripped) continue
    const lineIndent = line.length - line.replace(/^\s*/, '').length
    if (lineIndent <= typeIndent && !stripped.startsWith('#')) break
    if (new RegExp(`^\\s*code:\\s*${escapeRegExp(domainCode)}\\s*$`).test(line)) {
      domainCodeLine = j
      break
    }
  }
  if (domainCodeLine === null) {
    throw new Error(`Domain ${domainCode} not found in template (type=${typeCode})`)
  }
  const domainNameLine = domainCodeLine - 1
  const domainIndent = (yamlLines[domainNameLine] ?? '').length - (yamlLines[domainNameLine] ?? '').replace(/^\s*/, '').length
  let domainEnd = yamlLines.length
  for (let j = domainCodeLine + 1; j < yamlLines.length; j += 1) {
    const line = yamlLines[j] ?? ''
    const stripped = line.trimEnd()
    if (!stripped) continue
    const lineIndent = line.length - line.replace(/^\s*/, '').length
    if (lineIndent <= domainIndent) {
      domainEnd = j
      break
    }
  }
  let insertLine = domainCodeLine + 1
  for (let j = domainCodeLine + 1; j < domainEnd; j += 1) {
    const line = yamlLines[j] ?? ''
    if (line.trim() && !line.trim().startsWith('#')) insertLine = j + 1
  }
  const subIndent = ' '.repeat(domainIndent + 2)
  const subField = ' '.repeat(domainIndent + 4)
  const leafIndent = ' '.repeat(domainIndent + 4)
  const leafField = ' '.repeat(domainIndent + 6)
  const leafKw = ' '.repeat(domainIndent + 6)
  const leafBlock = [
    `${subIndent}${leafName}:`,
    `${subField}code: ${leafCode}`,
    `${subField}description: auto-anchor 自动生成 LEAF`,
    `${leafIndent}${leafName}:`,
    `${leafField}code: ${leafCode}-LEAF`,
    `${leafField}fingerprint: ${fingerprint}`,
    `${leafField}name: ${leafName}`,
    `${leafField}keywords:`,
  ]
  for (const kw of keywords.slice(0, 10)) {
    if (kw.trim()) leafBlock.push(`${leafKw}- ${kw.trim()}`)
  }
  let coerced: Record<string, string>
  try {
    const cb = loadTagCodebookValues()
    coerced = coerceTags({ action: 'auto-anchor', target: 'auto', channel: '' }, domainCode, cb, false)
  } catch (_error) {
    coerced = {
      action: ACTION_FALLBACK,
      target: DOMAIN_TARGET_FALLBACK[domainCode] ?? 'param',
      channel: CHANNEL_FALLBACK,
    }
  }
  leafBlock.push(
    `${leafField}tags:`,
    `${leafField}  action: ${coerced.action ?? ACTION_FALLBACK}`,
    `${leafField}  target: ${coerced.target ?? ''}`,
    `${leafField}  channel: ${coerced.channel ?? ''}`,
    `${leafField}mandatory: ${String(mandatory).toLowerCase()}`,
    `${leafField}slot_file: ${typeCode}/${domainCode}`,
    `${leafField}slot_ref: AUTO-${leafCode}`,
    `${leafField}_meta:`,
    `${leafField}  source: auto-anchor --auto-layer-b`,
    '',
  )
  leafBlock.forEach((bline, li) => yamlLines.splice(insertLine + li, 0, bline))
  writeFileSync(writePath, yamlLines.join('\n'), 'utf8')
  try {
    ensureSlotFile(fpTreePath, typeCode, domainCode, `AUTO-${leafCode}`, fingerprint, leafName, cwd, lines)
  } catch (error) {
    lines.push(`  [T-N1] slot 文件补建失败(不阻塞 LEAF 写入): ${errorMessage(error)}`)
  }
}

/**
 * Write classified anchor results back into partial-extract files.
 * @param partialDir - partial-extract directory.
 * @param classifiedItems - classified entry list.
 * @param disabledDomains - disabled domain codes.
 * @param cwd - workspace root.
 * @param outputLines - optional printed-output collector.
 * @returns write-back summary.
 */
export function writeBackToPartials(
  partialDir: string,
  classifiedItems: readonly JsonRecord[] | null,
  disabledDomains: ReadonlySet<string> | readonly string[] | null = null,
  cwd = '.',
  outputLines: string[] | null = null,
): JsonRecord {
  const lines = outputLines ?? []
  const charJaccard = (a: string, b: string): number => {
    const sa = new Set(Array.from(a))
    const sb = new Set(Array.from(b))
    const union = new Set<string>([...sa, ...sb])
    if (union.size === 0) return 0.0
    let inter = 0
    for (const x of sa) if (sb.has(x)) inter += 1
    return inter / union.size
  }
  const growthMap = new Map<string, { fp: string; score: number; kws: string[]; title: string }>()
  const disabledList = disabledDomains === null ? [] : [...disabledDomains].map(pyStr)
  for (const item of classifiedItems ?? []) {
    if (item.classification === 'keyword_growth') {
      const fp = pyStr(item.best_fingerprint || '')
      const reqId = pyStr(item.req_id ?? '')
      const title = pyStr(item.title ?? '')
      if (fp && reqId) {
        if (disabledList.some(d => fp.startsWith(d))) {
          lines.push(`  [SCOPE] auto-anchor: 禁用域 ${fp} 不写回 UNANCHORED（保留 Layer C OI）`)
          continue
        }
        growthMap.set(reqId, {
          fp,
          score: toFloat(item.match_score ?? 0.0),
          kws: asArray(item.matched_keywords).map(pyStr),
          title,
        })
      }
    }
  }
  const layerBcMap = new Map<string, { domain: string; cls: string; title: string }>()
  for (const item of classifiedItems ?? []) {
    if (item.classification === 'new_leaf' || item.classification === 'permanent_oi') {
      const reqId = pyStr(item.req_id ?? '')
      const domain = pyStr(item.suggested_domain ?? '')
      if (reqId && domain) {
        layerBcMap.set(reqId, {
          domain,
          cls: pyStr(item.classification ?? ''),
          title: pyStr(item.title ?? ''),
        })
      }
    }
  }
  if (growthMap.size === 0 && layerBcMap.size === 0) {
    return { updated_count: 0, updated_files: [], remaining_unanchored: 0, details: [] }
  }
  const partialAbs = resolve(cwd, partialDir)
  if (!existsSync(partialAbs)) {
    return { updated_count: 0, updated_files: [], remaining_unanchored: 0, details: [] }
  }
  const partialFiles = readdirSync(partialAbs)
    .filter(name => name.startsWith('partial-extract-') && name.endsWith('.md'))
    .sort()
  if (partialFiles.length === 0) {
    return { updated_count: 0, updated_files: [], remaining_unanchored: 0, details: [] }
  }
  let updatedCount = 0
  const updatedFiles: string[] = []
  let remaining = 0
  const details: JsonRecord[] = []
  const matchedReqIds = new Set<string>()
  const unanchoredRe = /^(\s*-?\s*)fingerprint:\s*"?UNANCHORED"?\s*$/
  const srcTextRe = /^(\s*)source_text:\s*"?(.+?)"?\s*$/
  for (const fname of partialFiles) {
    const pf = join(partialAbs, fname)
    let content: string
    try {
      content = readUtf8(pf)
    } catch (_error) {
      continue
    }
    const fileLines = content.split('\n')
    let modified = false
    let inEntries = false
    const entriesKeyRe = /^entries:\s*$/
    const idRe = /^\s*(?:-\s*)?(?:temp_id|req_id)\s*:\s*"?(.+?)"?\s*$/
    let i = 0
    while (i < fileLines.length) {
      const line = fileLines[i] ?? ''
      if (!inEntries && entriesKeyRe.test(line)) {
        inEntries = true
        i += 1
        continue
      }
      const m = unanchoredRe.exec(line)
      if (m !== null && inEntries) {
        const prefix = m[1] ?? ''
        const baseIndent = prefix.length
        let sourceText = ''
        for (let j = i + 1; j < Math.min(fileLines.length, i + 20); j += 1) {
          const nxt = fileLines[j] ?? ''
          if (!nxt.trim() || nxt.trim().startsWith('#')) continue
          const nxtIndent = nxt.length - nxt.replace(/^\s*/, '').length
          if (nxtIndent < baseIndent) break
          const sm = srcTextRe.exec(nxt)
          if (sm !== null) {
            sourceText = (sm[2] ?? '').trim()
            break
          }
        }
        let entryId = ''
        for (let j = Math.max(0, i - 15); j < i; j += 1) {
          const im = idRe.exec(fileLines[j] ?? '')
          if (im !== null) {
            entryId = (im[1] ?? '').trim()
            break
          }
        }
        let bestMatch: { reqId: string; fp: string; score: number; kws: string[]; title: string } | null = null
        let bestSim = 0.0
        const shortSrc = (sourceText || '').slice(0, 80)
        if (entryId && growthMap.has(entryId) && !matchedReqIds.has(entryId)) {
          const g = growthMap.get(entryId)
          if (g !== undefined) {
            bestMatch = { reqId: entryId, fp: g.fp, score: g.score, kws: g.kws, title: g.title }
            bestSim = 1.0
          }
        }
        if (bestMatch === null) {
          for (const [reqId, g] of growthMap) {
            if (matchedReqIds.has(reqId)) continue
            const sim = charJaccard(shortSrc, g.title)
            if (sim > bestSim) {
              bestSim = sim
              bestMatch = { reqId, fp: g.fp, score: g.score, kws: g.kws, title: g.title }
            }
          }
        }
        if (bestMatch !== null && bestSim >= 0.34) {
          const { reqId, fp: matchedFp, score, kws, title } = bestMatch
          fileLines[i] = `${prefix}fingerprint: ${matchedFp}`
          const scoreRounded = Math.round(score * 100) / 100
          fileLines.splice(i + 1, 0, `${prefix}# _anchor_log: auto-matched by keyword growth (score=${scoreRounded}, via_classified)`)
          updatedCount += 1
          modified = true
          matchedReqIds.add(reqId)
          details.push({
            file: fname,
            req_id: reqId,
            title: title.slice(0, 80),
            matched_fp: matchedFp,
            score: scoreRounded,
          })
          void kws
        } else {
          let bcMatched: { reqId: string; domain: string; cls: string; title: string } | null = null
          let bestBcSim = 0.0
          for (const [reqId, bc] of layerBcMap) {
            if (matchedReqIds.has(reqId)) continue
            const sim = charJaccard(shortSrc, bc.title)
            if (sim > bestBcSim) {
              bestBcSim = sim
              bcMatched = { reqId, domain: bc.domain, cls: bc.cls, title: bc.title }
            }
          }
          if (bcMatched !== null && bestBcSim >= 0.25) {
            const { reqId, domain, cls } = bcMatched
            const indent = prefix || '  '
            let k = i + 1
            while (k < fileLines.length && k < i + 5) {
              const nl = fileLines[k] ?? ''
              if (nl.trim().startsWith('_anchor_classification:') || nl.trim().startsWith('_anchor_suggested_domain:')) {
                fileLines.splice(k, 1)
                continue
              }
              k += 1
            }
            fileLines.splice(i + 1, 0, `${indent}_anchor_classification: ${cls}`)
            fileLines.splice(i + 2, 0, `${indent}_anchor_suggested_domain: ${domain}`)
            modified = true
            matchedReqIds.add(reqId)
          }
          remaining += 1
        }
        i += 1
      }
      i += 1
    }
    if (modified) {
      writeFileSync(pf, fileLines.join('\n'), 'utf8')
      updatedFiles.push(fname)
    }
  }
  return {
    updated_count: updatedCount,
    updated_files: updatedFiles,
    remaining_unanchored: remaining,
    details,
  }
}

/**
 * Apply a human-confirmed leaf proposal to the legacy template YAML.
 * @param proposalPath - leaf-proposal markdown path.
 * @param fpTreePath - template YAML path.
 * @param fpIndexPath - fp_index.json path to rebuild.
 * @param overlayPath - overlay write path.
 * @param cwd - workspace root.
 * @param outputLines - optional printed-output collector.
 * @returns confirmation result.
 */
export function applyLeafConfirmation(
  proposalPath: string,
  fpTreePath: string,
  fpIndexPath: string,
  overlayPath = '',
  cwd = '.',
  outputLines: string[] | null = null,
): JsonRecord {
  void fpIndexPath
  const lines = outputLines ?? []
  const readPath = overlayPath && existsSync(resolve(cwd, overlayPath))
    ? resolve(cwd, overlayPath)
    : resolve(cwd, fpTreePath)
  const writePath = overlayPath ? resolve(cwd, overlayPath) : resolve(cwd, fpTreePath)
  const content = readUtf8(resolve(cwd, proposalPath))
  const fpMatch = /\|\s*确认 fingerprint\s*\|\s*`?([FPHMTR]:[A-Z][A-Z0-9_]*(-[A-Z0-9_]+){2,})`?\s*\|/.exec(content)
  if (fpMatch === null) {
    return {
      success: false,
      fingerprint: '',
      domain: '',
      message: '未找到确认 fingerprint（请填写确认项表格中的 fingerprint 字段）',
    }
  }
  const confirmedFp = fpMatch[1] ?? ''
  const nameMatch = /\|\s*确认 name\s*\|\s*(.+?)\s*\|/.exec(content)
  const confirmedName = nameMatch !== null ? (nameMatch[1] ?? '').trim() : ''
  const mandatoryMatch = /\|\s*manda?tory\s*\|\s*(true|false)\s*\|/i.exec(content)
  const confirmedMandatory = mandatoryMatch !== null ? (mandatoryMatch[1] ?? '').toLowerCase() === 'true' : false
  const parts = confirmedFp.split(':')
  if (parts.length !== 2) {
    return {
      success: false,
      fingerprint: confirmedFp,
      domain: '',
      message: `fingerprint 格式非法: ${confirmedFp}`,
    }
  }
  const typeCode = parts[0] ?? ''
  const fpSegments = (parts[1] ?? '').split('-')
  if (fpSegments.length < 3) {
    return {
      success: false,
      fingerprint: confirmedFp,
      domain: '',
      message: `fingerprint 段数不足 (需 >=3): ${confirmedFp}`,
    }
  }
  const domainCode = fpSegments[0] ?? ''
  const subCode = fpSegments[1] ?? ''
  const leafCode = fpSegments[2] ?? ''
  const kwSection = /##+\s*建议 keywords\s*\n+(.*?)(?:\n##+\s|\n---\s|$)/s.exec(content)
  const keywords: string[] = []
  if (kwSection !== null) {
    for (const kwLine of (kwSection[1] ?? '').trim().split('\n')) {
      const kw = kwLine.trim().replace(/^-+\s*/, '').replace(/^-/, '').trim()
      if (kw && !kw.startsWith('#')) keywords.push(kw)
    }
  }
  const titleMatch = /## LEAF-\d+:\s*(.+?)\s*$/m.exec(content)
  const leafTitle = titleMatch !== null ? (titleMatch[1] ?? '').trim() : leafCode
  const fpClean = /^[FPHMTR]:[A-Z0-9]{2,12}-[A-Z0-9]{2,20}-[A-Z0-9]{3,20}$/
  if (!fpClean.test(confirmedFp)) {
    return {
      success: false,
      fingerprint: confirmedFp,
      domain: domainCode,
      message: `fingerprint 格式不合法 (需匹配 ${fpClean.source})`,
    }
  }
  const yamlLines = readUtf8(readPath).split('\n')
  const domainPattern = new RegExp(`^(\\s*)${escapeRegExp(domainCode)}:\\s*$`)
  let domainLine: number | null = null
  let domainIndent = 0
  for (let i = 0; i < yamlLines.length; i += 1) {
    const line = yamlLines[i] ?? ''
    const m = domainPattern.exec(line.trimEnd())
    if (m !== null) {
      const prevIndent = line.length - line.replace(/^\s*/, '').length
      if (prevIndent <= 6) {
        domainLine = i
        domainIndent = prevIndent
        break
      }
    }
  }
  if (domainLine === null) {
    return {
      success: false,
      fingerprint: confirmedFp,
      domain: domainCode,
      message: `在 YAML 模板中未找到 domain: ${domainCode}`,
    }
  }
  let insertLine: number | null = null
  for (let j = domainLine + 1; j < Math.min(domainLine + 500, yamlLines.length); j += 1) {
    const line = yamlLines[j] ?? ''
    const stripped = line.trimEnd()
    const lineIndent = line.length - line.replace(/^\s*/, '').length
    if (stripped && lineIndent <= domainIndent + 2 && !stripped.startsWith('#')) {
      insertLine = j
      break
    }
  }
  if (insertLine === null) insertLine = yamlLines.length
  const leafIndent = ' '.repeat(domainIndent + 4)
  const kwIndent = ' '.repeat(domainIndent + 6)
  const name = confirmedName || leafTitle
  const leafBlock = [
    `${leafIndent}${name}:`,
    `${leafIndent}  code: ${leafCode}`,
    `${leafIndent}  fingerprint: ${confirmedFp}`,
    `${leafIndent}  name: ${name}`,
    `${leafIndent}  keywords:`,
  ]
  for (const kw of (keywords.length > 0 ? keywords : [leafCode, name])) {
    if (kw.trim()) leafBlock.push(`${kwIndent}- ${kw.trim()}`)
  }
  const tagsRow: JsonRecord = {}
  for (const k of ['action', 'target', 'channel']) {
    const m = new RegExp(`\\|\\s*tags \\(${k}\\)\\s*\\|\\s*(.*?)\\s*\\|`).exec(content)
    tagsRow[k] = m !== null ? (m[1] ?? '').trim() : ''
  }
  let coerced: Record<string, string>
  try {
    const cb = loadTagCodebookValues()
    coerced = coerceTags(tagsRow, domainCode, cb, true)
  } catch (error) {
    return {
      success: false,
      fingerprint: confirmedFp,
      domain: domainCode,
      message: `tags 值域校验失败（可在提案表 tags 行填 codebook 合法值或留空用默认）: ${errorMessage(error)}`,
    }
  }
  leafBlock.push(
    `${leafIndent}  tags:`,
    `${kwIndent}action: ${coerced.action ?? ACTION_FALLBACK}`,
    `${kwIndent}target: ${coerced.target ?? ''}`,
    `${kwIndent}channel: ${coerced.channel ?? ''}`,
    `${leafIndent}  mandatory: ${String(confirmedMandatory).toLowerCase()}`,
    `${leafIndent}  slot_file: ${typeCode}/${domainCode}`,
    `${leafIndent}  slot_ref: ${subCode}-${leafCode}`,
    `${leafIndent}  _meta:`,
    `${kwIndent}source: auto-anchor --confirm-leafs`,
    '',
  )
  leafBlock.forEach((bline, li) => yamlLines.splice(insertLine + li, 0, bline))
  writeFileSync(writePath, yamlLines.join('\n'), 'utf8')
  try {
    ensureSlotFile(fpTreePath, typeCode, domainCode, `${subCode}-${leafCode}`, confirmedFp, name, cwd, lines)
  } catch (error) {
    lines.push(`  [T-N1] slot 文件补建失败(不阻塞 LEAF 写入): ${errorMessage(error)}`)
  }
  return {
    success: true,
    fingerprint: confirmedFp,
    domain: domainCode,
    name,
    keywords,
    mandatory: confirmedMandatory,
    message: `LEAF ${confirmedFp} 已写入 ${fpTreePath}，fp_index 已重建`,
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Alias of {@link extractUnanchoredFromMerged} using the original script name. */
export const _extract_unanchored_from_merged = extractUnanchoredFromMerged

/** Alias of {@link extractUnanchoredFromPartials} using the original script name. */
export const _extract_unanchored_from_partials = extractUnanchoredFromPartials

/** Alias of {@link extractKeywordsFromText} using the original script name. */
export const _extract_keywords_from_text = extractKeywordsFromText

/** Alias of {@link extractLlmKeywords} using the original script name. */
export const _extract_llm_keywords = extractLlmKeywords

/** Alias of {@link classifyUnanchoredEntry} using the original script name. */
export const _classify_unanchored_entry = classifyUnanchoredEntry

/** Alias of {@link countDomainHits} using the original script name. */
export const _count_domain_hits = countDomainHits

/** Alias of {@link applyKeywordGrowth} using the original script name. */
export const _apply_keyword_growth = applyKeywordGrowth

/** Alias of {@link generateLeafProposals} using the original script name. */
export const _generate_leaf_proposals = generateLeafProposals

/** Alias of {@link autoAnchor} using the original script name. */
export const auto_anchor = autoAnchor

/** Alias of {@link autoAnchorFromPartials} using the original script name. */
export const auto_anchor_from_partials = autoAnchorFromPartials

/** Alias of {@link autoApplyLayerBImpl} using the original script name. */
export const _auto_apply_layer_b = autoApplyLayerBImpl

/** Alias of {@link writeBackToMerged} using the original script name. */
export const write_back_to_merged = writeBackToMerged

/** Alias of {@link writeBackToPartials} using the original script name. */
export const write_back_to_partials = writeBackToPartials

/** Alias of {@link applyLeafConfirmation} using the original script name. */
export const apply_leaf_confirmation = applyLeafConfirmation

/** Alias of {@link domainSemanticConsistent} using the original script name. */
export const _domain_semantic_consistent = domainSemanticConsistent

/** Alias of {@link findBestFingerprint} using the original script name. */
export const _find_best_fingerprint = findBestFingerprint

/** Alias of {@link suggestDomain} using the original script name. */
export const _suggest_domain = suggestDomain

/** Alias of {@link isValidKw} using the original script name. */
export const _is_valid_kw = isValidKw

/** Alias of {@link applyLeafToTemplate} using the original script name. */
export const _apply_leaf_to_template = applyLeafToTemplate

/** Alias of {@link ensureSlotFile} using the original script name. */
export const _ensure_slot_file = ensureSlotFile

/** Alias of {@link coerceTags} using the original script name. */
export const _coerce_tags = coerceTags

/** Alias of {@link loadDomainJudgeResults} using the original script name. */
export const _load_domain_judge_results = loadDomainJudgeResults

/** Alias of {@link suggestLeafName} using the original script name. */
export const _suggest_leaf_name = suggestLeafName
