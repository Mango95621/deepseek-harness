/**
 * swe-analysis gen-config dual-track split: master config + track map into
 * per-track config and prd_index copies.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/analysis/config-split-tracks
 */

import { copyFileSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import { renderConfigYaml } from './config-gen.ts'
import {
  asArray,
  asRecord,
  deriveSpecId,
  errorMessage,
  existsAt,
  isDirAt,
  isRecord,
  jsonPretty,
  loadYamlSubset,
  normalizePath,
  posixPath,
  pyListRepr,
  pyStem,
  pyTruthy,
  readTextAt,
  resolveDocPath,
  type JsonRecord,
} from './swr-io.ts'

/** Model-facing description of the dual-track config splitter. */
export const description = 'swe-analysis gen-config 双轨拆分（母版 config + track-map → 每轨子目录）'

/** Operation parameters mirroring the original CLI flags. */
export const parameters = {
  baseConfig: {
    type: 'string',
    required: true,
    description: '母版 swe-swr-config（from-prd 产物，全部域超集）',
  },
  basePrdIndex: {
    type: 'string',
    required: true,
    description: '母版 prd_index.json（字节副本到每轨）',
  },
  trackMap: {
    type: 'string',
    required: true,
    description: '轨道映射 project/config/swe-track-map.json',
  },
  outRoot: {
    type: 'string',
    required: true,
    description: '输出根（每轨子目录 <out-root>/<track>/ 落 config + prd_index）',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

const TRACK_SCOPE_HINT: Record<string, string> = {
  mcu: 'MCU（协处理器，CORTEX-M0/M3：硬件资源扩展——串口/CAN/AD/传感器/按键采集、电源时序、喂狗、升级、UDS）',
  mpu: 'MPU（主处理器，应用业务运转与集中控制、显示及声音驱动、音视频解码）',
}

const TRACK_BOUNDARY: Record<string, string> = {
  mcu: '本轨职责边界：CAN 物理收发/过滤/透传、GPIO/AD/按键采集、电源时序与唤醒、喂狗、RTC、升级协同、UDS 协议引擎与安全算法、核间协议端；不承载 UI 界面/媒体/音频/无线与电话业务/USB 文件与升级源/用户数据/PRD 商业指标。',
  mpu: '本轨职责边界：应用业务、UI 显示与交互、音视频与音频输出、无线（WiFi/蓝牙）与电话业务、USB 媒体与升级源、用户数据与界面配置；不承载 CAN 引脚/过滤/TP 多包、电源唤醒与休眠、UDS 协议与安全算法、硬件 IO 采集、VIN 持久化、PRD 商业指标。',
}

const OTHER_TRACK_LABEL: Record<string, string> = { mcu: 'MPU', mpu: 'MCU' }

function pyStrValue(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  return String(value)
}

function docKeys(doc: JsonRecord, cwd: string): Set<string> {
  const keys = new Set<string>()
  for (const field of ['parsed_path', 'raw_path']) {
    const raw = doc[field]
    const value = pyTruthy(raw) ? String(raw).trim() : ''
    if (!value) continue
    const real = resolveDocPath(value, cwd)
    keys.add(real ?? value)
  }
  return keys
}

function expandDocEntry(doc: JsonRecord, cwd: string): JsonRecord[] {
  const out: JsonRecord[] = []
  for (const field of ['parsed_path', 'raw_path']) {
    const raw = doc[field]
    const value = pyTruthy(raw) ? String(raw).trim() : ''
    if (!value) continue
    const real = resolveDocPath(value, cwd)
    if (real !== null && isDirAt(cwd, real)) {
      let names: string[]
      try {
        names = readdirSync(resolve(cwd, real))
          .filter(name => name.endsWith('.md'))
          .sort()
      } catch (_error) {
        names = []
      }
      for (const name of names) {
        const item: JsonRecord = { ...doc }
        item.name = pyStem(name)
        item[field] = posixPath(normalizePath(join(real, name)))
        const other = field === 'parsed_path' ? 'raw_path' : 'parsed_path'
        item[other] = null
        out.push(item)
      }
      return out
    }
  }
  out.push({ ...doc })
  return out
}

/**
 * Build one track config from the master config and track map.
 * @param base - master config.
 * @param track - track name.
 * @param tmap - parsed track map.
 * @param cwd - workspace root.
 * @returns track config (or null when empty) and issues.
 */
export function buildTrackConfig(
  base: JsonRecord,
  track: string,
  tmap: JsonRecord,
  cwd: string,
): [JsonRecord | null, string[]] {
  const issues: string[] = []
  const targets = isRecord(tmap.domain_targets) ? tmap.domain_targets : {}
  const defaultRaw = tmap.default_target
  const defaultTarget = pyTruthy(defaultRaw) ? String(defaultRaw) : 'both'
  const kept: JsonRecord[] = []
  for (const domItem of asArray(base.domains)) {
    const dom = asRecord(domItem)
    const keyName = String(dom.name ?? '').trim()
    const keyId = String(dom.id ?? '').trim().toLowerCase()
    const target = Object.hasOwn(targets, keyName)
      ? targets[keyName]
      : Object.hasOwn(targets, keyId) ? targets[keyId] : defaultTarget
    if (target === track || target === 'both') kept.push({ ...dom })
  }
  if (kept.length === 0) {
    issues.push(`轨 ${track} 过滤后 domains 为空（检查 domain_targets 映射与 PRD 域名逐字一致性）`)
    return [null, issues]
  }

  const inject: JsonRecord[] = []
  const trackDocsMap = isRecord(tmap.track_docs) ? tmap.track_docs : {}
  const trackDocs = Object.hasOwn(trackDocsMap, track) ? asArray(trackDocsMap[track]) : []
  for (const docItem of [...asArray(tmap.shared_docs), ...trackDocs]) {
    inject.push(...expandDocEntry(asRecord(docItem), cwd))
  }

  const scope = TRACK_SCOPE_HINT[track] ?? `轨 ${track}`
  const appendMap = isRecord(tmap.constraint_append) ? tmap.constraint_append : {}
  const tailRaw = Object.hasOwn(appendMap, track) ? appendMap[track] : ''
  const tail = pyTruthy(tailRaw) ? String(tailRaw).trim() : ''
  for (const dom of kept) {
    const exist = new Set<string>()
    for (const docItem of asArray(dom.docs)) {
      for (const key of docKeys(asRecord(docItem), cwd)) exist.add(key)
    }
    for (const doc of inject) {
      const keys = docKeys(doc, cwd)
      let intersects = false
      for (const key of keys) {
        if (exist.has(key)) {
          intersects = true
          break
        }
      }
      if (intersects) continue
      const rawDocs = dom.docs
      let docs: unknown[]
      if (Array.isArray(rawDocs)) {
        docs = rawDocs
      } else {
        docs = []
        dom.docs = docs
      }
      docs.push({ ...doc })
      for (const key of keys) exist.add(key)
    }
    const cf = pyTruthy(dom.constraint_focus) ? String(dom.constraint_focus).trim() : ''
    const boundary = TRACK_BOUNDARY[track] ?? ''
    const other = OTHER_TRACK_LABEL[track] ?? '对侧'
    const head = `【双轨 Scope · ${track}】本域在本轨只派生 ${scope} 侧软件需求；${boundary}`
      + '对侧需求由另一轨文档承载，禁止越侧派生。越侧条目不删除（原则 28）：标题追加 '
      + `\` [跨轨归属 ${other} 轨承载，本轨无需实现]\`，约束条件写「【跨轨裁决】本条职责归${other}轨 `
      + `SW-SRS-…-${other.toLowerCase()}-SWR-<ID> 承载」。`
    dom.constraint_focus = [head, cf, tail].filter(item => item !== '').join('\n')
  }

  const cfg: JsonRecord = { ...base }
  cfg.track = track
  cfg.domains = kept
  return [cfg, issues]
}

/**
 * Self-check one track config.
 * @param cfg - track config.
 * @param prdIndexPath - per-track prd_index path.
 * @param cwd - workspace root.
 * @returns error messages.
 */
export function selfcheckTrack(
  cfg: JsonRecord,
  prdIndexPath: string,
  cwd: string,
): string[] {
  const errors: string[] = []
  const domains = asArray(cfg.domains)
  if (domains.length === 0) return [`轨 ${pyStrValue(cfg.track)}: domains 为空`]
  const missing: string[] = []
  for (const domItem of domains) {
    const dom = asRecord(domItem)
    for (const docItem of asArray(dom.docs)) {
      const doc = asRecord(docItem)
      for (const field of ['parsed_path', 'raw_path']) {
        const raw = doc[field]
        const value = pyTruthy(raw) ? String(raw).trim() : ''
        if (value && resolveDocPath(value, cwd) === null) {
          missing.push(`${pyStrValue(dom.id)}/${pyStrValue(doc.name)}: ${value}`)
        }
      }
    }
  }
  if (missing.length > 0) {
    errors.push(
      `轨 ${pyStrValue(cfg.track)}: docs 路径不可解析 ${missing.length} 个: ${pyListRepr(missing.slice(0, 5))}`,
    )
  }
  if (!existsAt(cwd, prdIndexPath)) {
    errors.push(`轨 ${pyStrValue(cfg.track)}: prd_index 副本缺失 ${normalizePath(prdIndexPath)}`)
  }
  return errors
}

/**
 * Split the master config into per-track subdirectories.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed JSON, and the result payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const cwd = ctx.cwd
  const result: { ok: boolean; stats: Record<string, unknown>; issues: string[] } = {
    ok: false,
    stats: {},
    issues: [],
  }
  const finish = (exitCode: number): ScriptResult => ({
    exitCode,
    output: jsonPretty(result),
    data: result,
  })
  const basePath = normalizePath(args.baseConfig)
  const idxPath = normalizePath(args.basePrdIndex)
  const mapPath = normalizePath(args.trackMap)
  const required: Array<[string, string]> = [
    [basePath, '母版 config'],
    [idxPath, '母版 prd_index'],
    [mapPath, '轨映射'],
  ]
  for (const [display, label] of required) {
    if (!existsAt(cwd, display)) {
      result.issues.push(`${label} 不存在: ${display}`)
      return finish(1)
    }
  }
  let tmap: JsonRecord
  try {
    const parsed: unknown = JSON.parse(readTextAt(cwd, args.trackMap))
    if (!isRecord(parsed)) throw new TypeError('track map root is not an object')
    tmap = parsed
  } catch (error) {
    result.issues.push(`轨映射解析失败: ${errorMessage(error)}`)
    return finish(1)
  }
  const tracks = asArray(tmap.tracks)
    .map(track => String(track).trim())
    .filter(track => track !== '')
  if (tracks.length === 0) {
    result.issues.push('轨映射 tracks 为空')
    return finish(1)
  }
  const base = loadYamlSubset(args.baseConfig, cwd)
  if (!pyTruthy(base.domains)) {
    result.issues.push('母版 config 无 domains（先跑 from-prd 策略）')
    return finish(1)
  }

  const outRoot = normalizePath(args.outRoot)
  const specId = deriveSpecId(cwd).toLowerCase()
  const stemBase = specId.startsWith('sw-srs-') ? specId.slice('sw-srs-'.length) : specId
  const perTrackDomains: Record<string, number> = {}
  const perTrackIds: Record<string, number> = {}
  for (const track of tracks) {
    const [cfg, issues] = buildTrackConfig(base, track, tmap, cwd)
    result.issues.push(...issues)
    if (cfg === null) continue
    const tdir = normalizePath(join(outRoot, track))
    mkdirSync(resolve(cwd, tdir), { recursive: true })
    writeFileSync(
      resolve(cwd, join(tdir, 'swe-swr-config.yaml')),
      renderConfigYaml(cfg),
      'utf8',
    )
    copyFileSync(resolve(cwd, args.basePrdIndex), resolve(cwd, join(tdir, 'prd_index.json')))
    result.issues.push(...selfcheckTrack(cfg, join(tdir, 'prd_index.json'), cwd))
    const cfgDomains = asArray(cfg.domains).map(asRecord)
    perTrackDomains[track] = cfgDomains.length
    perTrackIds[track] = cfgDomains.reduce((sum, dom) => sum + asArray(dom.prd_ids).length, 0)
    result.stats[`${track}_srs_stem`] = `sw-srs-${stemBase}-${track}`
  }
  Object.assign(result.stats, {
    tracks,
    domains_per_track: perTrackDomains,
    prd_ids_per_track: perTrackIds,
    out_root: outRoot,
  })
  result.ok = result.issues.length === 0
  return finish(result.ok ? 0 : 1)
}
