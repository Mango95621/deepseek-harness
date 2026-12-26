/**
 * swe-analysis config-inject-ue: inject UI/UE dual-tree docs, display-layer
 * documentation, PRD UI requirements, and audio manifests into config.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/analysis/config-inject-ue
 */

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import { renderConfigYaml } from './config-gen.ts'
import {
  DisplayManifestInvalid,
  DisplayManifestMissing,
  load as loadDisplayManifest,
  screenMap as displayScreenMap,
  specDocs as displaySpecDocs,
} from './uiue-display.ts'
import {
  entryHits,
  loadAudioDomains,
  loadDomains as loadScreenDomains,
  resolveMapPath,
} from './uiue-screen-map.ts'
import {
  asArray,
  asRecord,
  errorMessage,
  existsAt,
  isDirAt,
  isRecord,
  jsonPretty,
  loadYamlSubset,
  normalizePath,
  posixPath,
  pyListRepr,
  pyName,
  pySplitLines,
  pyStem,
  readTextAt,
  resolvePrdPath,
  type JsonRecord,
} from './swr-io.ts'

/** Model-facing description of the UI/UE config injector. */
export const description = 'swe-analysis config-inject-ue（UI/UE 双树 + V40 显示层链 + B 方案音频注入 config）'

/** Operation parameters mirroring the original CLI flags. */
export const parameters = {
  config: {
    type: 'string',
    required: true,
    description: 'swe-swr-config.yaml 路径',
  },
  ueRoot: {
    type: 'string',
    description: 'UI/UE 双树根目录（默认自动探测：project/inputs/parsed_ui_ue 优先，回退 project/specs/parsed_ui_ue）',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

function pyStrValue(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  return String(value)
}

function collectMarkdownRel(rootAbs: string, prefix = ''): string[] {
  let entries
  try {
    entries = readdirSync(rootAbs, { withFileTypes: true })
  } catch (_error) {
    // Unreadable roots contribute no files.
    return []
  }
  entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  const out: string[] = []
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    const full = join(rootAbs, entry.name)
    let isDirectory = entry.isDirectory()
    if (!isDirectory && entry.isSymbolicLink()) {
      try {
        isDirectory = statSync(full).isDirectory()
      } catch (_error) {
        // Broken links are ignored.
      }
    }
    if (isDirectory) {
      out.push(...collectMarkdownRel(full, rel))
    } else if (entry.name.endsWith('.md')) {
      out.push(rel)
    }
  }
  return out
}

function screenOf(rel: string, tree: string): string {
  const parts = rel.split('/')
  const index = parts.indexOf(tree)
  if (index < 0) return '(root)'
  return parts.length > index + 2 ? (parts[index + 1] ?? '(root)') : '(root)'
}

function frameOf(rel: string, tree: string): string {
  const parts = rel.split('/')
  const index = parts.indexOf(tree)
  if (index < 0) return '(root)'
  if (parts.length <= index + 2) return '(root)'
  const framePart = parts[index + 2] ?? ''
  const frame = parts.length > index + 3 ? framePart : pyStem(framePart)
  return `${parts[index + 1] ?? ''}/${frame}`
}

/**
 * Inject UI/UE, display-layer, PRD UI, and audio docs into config.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code (0 done, 2 config/manifest error) and JSON output.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const cwd = ctx.cwd
  if (!existsAt(cwd, args.config)) {
    const payload = { ok: false, error: `config_missing: ${normalizePath(args.config)}` }
    return { exitCode: 2, output: jsonPretty(payload), data: payload }
  }
  let data: JsonRecord
  try {
    data = loadYamlSubset(args.config, cwd)
  } catch (error) {
    const payload = { ok: false, error: `config_load_failed: ${errorMessage(error)}` }
    return { exitCode: 2, output: jsonPretty(payload), data: payload }
  }

  const ueRootArg = typeof args.ueRoot === 'string' && args.ueRoot.length > 0 ? args.ueRoot : null
  let ueRoot: string
  if (ueRootArg !== null) {
    ueRoot = normalizePath(ueRootArg)
  } else {
    const candidates = ['project/inputs/parsed_ui_ue', 'project/specs/parsed_ui_ue']
    ueRoot = candidates.find(candidate => isDirAt(cwd, candidate))
      ?? 'project/inputs/parsed_ui_ue'
  }
  const ueRootExists = isDirAt(cwd, ueRoot)
  const screenMapErrors: string[] = []
  let screenMap: Record<string, string[]> = {}
  let screenMapSrc: string | null = null
  try {
    const [loaded, src] = loadScreenDomains(cwd)
    screenMap = loaded
    screenMapSrc = src
  } catch (error) {
    screenMapErrors.push(errorMessage(error))
  }

  const domains = asArray(data.domains).map(asRecord)

  let ueAdded = 0
  let uiAdded = 0
  const matchedScreens = new Set<string>()
  const treeScreens = new Set<string>()
  let staleMapKeys: string[] = []
  if (ueRootExists) {
    const filesByFrame = new Map<string, Array<{ rel: string; tree: string }>>()
    for (const tree of ['ue', 'ui']) {
      for (const rel of collectMarkdownRel(resolve(cwd, ueRoot))) {
        const stem = pyStem(pyName(rel))
        if (stem.endsWith('-澄清')) continue
        const parts = rel.split('/').slice(0, -1)
        if (!parts.includes(tree)) continue
        const frame = frameOf(rel, tree)
        const list = filesByFrame.get(frame)
        if (list === undefined) filesByFrame.set(frame, [{ rel, tree }])
        else list.push({ rel, tree })
      }
    }
    for (const key of filesByFrame.keys()) treeScreens.add(key)
    treeScreens.delete('(root)')
    const domNames = new Set<unknown>(domains.map(dom => dom.name))
    staleMapKeys = Object.keys(screenMap).filter(key => !domNames.has(key)).sort()

    const planned: Array<{ dom: JsonRecord; rel: string; tree: string }> = []
    for (const dom of domains) {
      const domName = typeof dom.name === 'string' ? dom.name : ''
      const entries = Object.hasOwn(screenMap, domName) ? screenMap[domName] ?? [] : []
      for (const frame of [...treeScreens].sort()) {
        if (entries.some(entry => entryHits(entry, frame))) {
          for (const file of filesByFrame.get(frame) ?? []) {
            planned.push({ dom, rel: file.rel, tree: file.tree })
          }
        }
      }
    }
    for (const item of planned) matchedScreens.add(frameOf(item.rel, item.tree))
    const nameCounts = new Map<string, number>()
    const screenNameCounts = new Map<string, number>()
    for (const item of planned) {
      const name = pyName(item.rel)
      nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1)
      const key = `${screenOf(item.rel, item.tree)}/${name}`
      screenNameCounts.set(key, (screenNameCounts.get(key) ?? 0) + 1)
    }
    const existingByDom = new Map<JsonRecord, Set<unknown>>()
    for (const dom of domains) {
      existingByDom.set(dom, new Set(asArray(dom.docs).map(doc => (isRecord(doc) ? doc.parsed_path : undefined))))
    }
    for (const { dom, rel, tree } of planned) {
      const pp = `${posixPath(ueRoot)}/${rel}`
      let domSeen = existingByDom.get(dom)
      if (domSeen === undefined) {
        domSeen = new Set()
        existingByDom.set(dom, domSeen)
      }
      if (domSeen.has(pp)) continue
      const screen = screenOf(rel, tree)
      const baseName = pyName(rel)
      const stem = pyStem(baseName)
      let name: string
      if (nameCounts.get(baseName) === 1) name = stem
      else if (screenNameCounts.get(`${screen}/${baseName}`) === 1) name = `${screen}/${stem}`
      else name = `${tree}/${screen}/${stem}`
      const purpose = tree === 'ue'
        ? '本域 UE 界面行为事实源：提取显示条件/用户操作/界面跳转/形态切换为 SWR 可验证语句（V2.13 三源挂钩）'
        : '本域 UI 界面外观权威源：界面布局/元素构成/切图对应（V2.13 三源挂钩）'
      const rawDocs = dom.docs
      let docs: unknown[]
      if (Array.isArray(rawDocs)) {
        docs = rawDocs
      } else {
        docs = []
        dom.docs = docs
      }
      docs.push({
        name,
        purpose,
        parsed_path: pp,
        raw_path: null,
        critical: false,
      })
      domSeen.add(pp)
      if (tree === 'ue') ueAdded += 1
      else uiAdded += 1
    }
  }

  let prdUiAdded = 0
  const prdUiUnmapped: string[] = []
  let uiSections: Record<string, unknown> = {}
  try {
    const mapPath = resolveMapPath(cwd)
    const parsedMap: unknown = JSON.parse(readFileSync(resolve(cwd, mapPath), 'utf8'))
    const raw = isRecord(parsedMap) ? parsedMap.prd_ui_sections : undefined
    if (isRecord(raw)) uiSections = raw
  } catch (_error) {
    uiSections = {}
  }
  if (Object.keys(uiSections).length > 0) {
    let prdText = ''
    try {
      const prdPath = resolvePrdPath(data, cwd)
      prdText = readTextAt(cwd, prdPath)
    } catch (_error) {
      prdText = ''
    }
    const domByName = new Map<string, JsonRecord>()
    for (const dom of domains) {
      if (typeof dom.name === 'string') domByName.set(dom.name, dom)
    }
    const have = new Set<unknown>()
    for (const dom of domains) {
      for (const pid of asArray(dom.prd_ids)) have.add(pid)
    }
    let cur: string | null = null
    for (const line of pySplitLines(prdText)) {
      const hm = /^#{1,4} .*?（(U-\d+)/.exec(line)
      if (hm) {
        cur = hm[1] ?? null
        continue
      }
      if (/^#{1,2} /.test(line)) cur = null
      const rm = /^\|\s*(REQ-U-\d+)\s*\|/.exec(line)
      if (!rm || cur === null) continue
      const targetName = Object.hasOwn(uiSections, cur) ? uiSections[cur] : undefined
      const target = typeof targetName === 'string' ? domByName.get(targetName) : undefined
      if (target === undefined) {
        if (!prdUiUnmapped.includes(cur)) prdUiUnmapped.push(cur)
        continue
      }
      const reqId = rm[1] ?? ''
      if (!have.has(reqId)) {
        const rawPrdIds = target.prd_ids
        let list: unknown[]
        if (Array.isArray(rawPrdIds)) {
          list = rawPrdIds
        } else {
          list = []
          target.prd_ids = list
        }
        list.push(reqId)
        have.add(reqId)
        prdUiAdded += 1
      }
    }
  }

  let displayAdded = 0
  let displayUnmapped: string[] = []
  let displayMapSrc: string | null = null
  let displayFrameworkDomain: string | null = null
  let dispScreenMap: Record<string, string[]> = {}
  const dispSpecs: Record<string, string> = {}
  let disp: JsonRecord | null = null
  try {
    disp = loadDisplayManifest('.', cwd)
  } catch (error) {
    if (error instanceof DisplayManifestMissing) {
      disp = null
    } else if (error instanceof DisplayManifestInvalid) {
      const payload = { ok: false, error: `uiue_display_invalid: ${errorMessage(error)}` }
      return { exitCode: 2, output: jsonPretty(payload), data: payload }
    } else {
      throw error
    }
  }
  if (disp !== null) {
    dispScreenMap = displayScreenMap(disp)
    Object.assign(dispSpecs, displaySpecDocs(disp))
    displayMapSrc = typeof disp._path === 'string' ? disp._path : pyStrValue(disp._path)
    const domNamesList = domains.map(dom => dom.name)
    const nameSet = new Set<unknown>(domNamesList)
    displayUnmapped = Object.keys(dispScreenMap)
      .filter(key => !nameSet.has(key))
      .sort()
    const existingDisp = new Map<JsonRecord, Set<unknown>>()
    for (const dom of domains) {
      existingDisp.set(dom, new Set(asArray(dom.docs).map(doc => (isRecord(doc) ? doc.parsed_path : undefined))))
    }
    const addDisp = (dom: JsonRecord, rel: string, purpose: string): void => {
      if (!rel || !existsSync(resolve(cwd, rel))) return
      let seen = existingDisp.get(dom)
      if (seen === undefined) {
        seen = new Set()
        existingDisp.set(dom, seen)
      }
      if (seen.has(rel) || asArray(dom.docs).some(doc => isRecord(doc) && doc.parsed_path === rel)) return
      const rawDocs = dom.docs
      let docs: unknown[]
      if (Array.isArray(rawDocs)) {
        docs = rawDocs
      } else {
        docs = []
        dom.docs = docs
      }
      docs.push({
        name: `uiue/${pyStem(rel)}`,
        purpose,
        parsed_path: rel,
        raw_path: null,
        critical: false,
      })
      seen.add(rel)
      displayAdded += 1
    }
    const ranked = Object.entries(dispScreenMap)
      .filter(([, ifaces]) => ifaces.length > 0)
      .map(([key, ifaces]) => [ifaces.length, key] as const)
    if (ranked.length > 0) {
      let best = ranked[0]
      for (const item of ranked.slice(1)) {
        if (best === undefined || item[0] > best[0] || (item[0] === best[0] && item[1] > best[1])) best = item
      }
      displayFrameworkDomain = best ? best[1] : null
    }
    const layer = isRecord(disp.display_layer) ? disp.display_layer : {}
    const apiHeader = 'api_header' in layer ? pyStrValue(layer.api_header) : ''
    for (const dom of domains) {
      const dname = typeof dom.name === 'string' ? dom.name : ''
      const ifaces = Object.hasOwn(dispScreenMap, dname) ? dispScreenMap[dname] ?? [] : []
      if (ifaces.length === 0) continue
      for (const iface of ifaces) {
        addDisp(
          dom,
          `${dispSpecs.ui_pages_dir ?? ''}/${iface}.md`,
          `本域 UI 界面外观事实源（界面 ${iface}）：控件 z 序/形式/位置/尺寸/`
          + '素材路径/动态标注/当前文本 —— UI 呈现链的权威切片（V40 显示层接入）',
        )
      }
      addDisp(
        dom,
        dispSpecs.api_manual ?? '',
        '本域显示层对外接口清单：签名/语义/取值域/降级规则/依据条目/绑定控件/'
        + '自测指令 —— 接口需求与三源挂钩的接口侧依据；接口实现头为 '
        + `${apiHeader}（V40）`,
      )
      addDisp(
        dom,
        dispSpecs.ue_dynamic_components ?? '',
        '本域 UE 动态组件清单：动态实现三机制（语义名直驱/别名映射/运行期注入）'
        + '+ 接口↔控件对照 —— 动态性列与活值槽的依据（V40）',
      )
      if (ifaces.includes('MAIN') || ifaces.includes('MENU')) {
        addDisp(
          dom,
          dispSpecs.ue_spec_main_menu ?? '',
          '本域 UE 逻辑规格（主页与菜单）：逐页显示条件/按键/跳转/降级（V40）',
        )
      }
      if (ifaces.some(iface => String(iface).startsWith('MENU'))) {
        addDisp(
          dom,
          dispSpecs.ue_spec_settings ?? '',
          '本域 UE 逻辑规格（设置树）：设置项显示条件/配置字门控/行选中（V40）',
        )
      }
      if (dname === displayFrameworkDomain) {
        addDisp(dom, dispSpecs.ue_overview ?? '', 'UE 切换总览：整体切换/局部切换/叠层的定义与界面清单（V40）')
        addDisp(dom, dispSpecs.ue_page_switch ?? '', 'UE 整体切换清单：跨界面跳转逐条 + 叠层唤出（V40）')
        addDisp(dom, dispSpecs.ue_state_switch ?? '', 'UE 局部切换清单：同界面状态流转逐条 + 控件级 diff（V40）')
        addDisp(dom, dispSpecs.page_map ?? '', '页面映射表：帧 ↔ UIUE 界面/ue 文档 ↔ 老工程页名（含置信度）（V40）')
        addDisp(dom, dispSpecs.architecture ?? '', 'UIUE 架构：分层/命名契约/接入点/铁律（V40）')
      }
    }
  }

  const audioMap = loadAudioDomains(cwd)
  const audioRoot = 'project/inputs/parsed/05_audio'
  let audioAdded = 0
  for (const dom of domains) {
    const name = typeof dom.name === 'string' ? dom.name : ''
    if (!Object.hasOwn(audioMap, name)) continue
    const existing = new Set(asArray(dom.docs).map(doc => (isRecord(doc) ? doc.name : undefined)))
    for (const ai of audioMap[name] ?? []) {
      if (!existsSync(resolve(cwd, join(audioRoot, ai)))) continue
      if (existing.has(ai)) continue
      const rawDocs = dom.docs
      let docs: unknown[]
      if (Array.isArray(rawDocs)) {
        docs = rawDocs
      } else {
        docs = []
        dom.docs = docs
      }
      docs.push({
        name: ai,
        purpose: '本域音频资源清单：登记 raw/05_audio 音频（序号/文件名/场景映射），'
          + '供声音报警 SWR 引用音频资源（B 方案）',
        parsed_path: `project/inputs/parsed/05_audio/${ai}`,
        raw_path: null,
        critical: false,
      })
      audioAdded += 1
    }
  }

  if (ueAdded || uiAdded || audioAdded || displayAdded || prdUiAdded) {
    writeFileSync(resolve(cwd, args.config), renderConfigYaml(data), 'utf8')
  }

  const interfaceDomains = domains.filter(dom =>
    typeof dom.name === 'string' && Object.hasOwn(screenMap, dom.name)).length
  const displayInterfaceDomains = disp !== null
    ? domains.filter((dom) => {
      const dname = typeof dom.name === 'string' ? dom.name : ''
      const ifaces = Object.hasOwn(dispScreenMap, dname) ? dispScreenMap[dname] : undefined
      return Array.isArray(ifaces) && ifaces.length > 0
    }).length
    : 0
  const ueWarnings: string[] = []
  const screensUnmapped = ueRootExists
    ? [...treeScreens].filter(screen => !matchedScreens.has(screen)).sort()
    : []
  const srcDisplay = screenMapSrc === null ? 'None' : String(screenMapSrc)
  if (ueRootExists && treeScreens.size > 0) {
    if (interfaceDomains === 0) {
      ueWarnings.push(
        'parsed_ui_ue 存在但 config.domains[].name 与屏域映射键全部失配'
        + '——UI/UE 文档 0 挂载，界面显示类 FUN 将在 verify V36 硬 fail；'
        + `生效映射文件=${srcDisplay}，其键须与 PRD §3.2.x 功能域名逐字一致。`
        + '请改用项目覆盖 project/config/uiue-screen-map.json 后重跑本注入',
      )
    } else if (screensUnmapped.length > 0) {
      ueWarnings.push(
        `${screensUnmapped.length} 个单屏未映射到任何域（映射值无对应，`
        + `可能是新增屏或域名漂移）: ${pyListRepr(screensUnmapped.slice(0, 8))}`,
      )
    }
    if (staleMapKeys.length > 0) {
      ueWarnings.push(
        `屏域映射有 ${staleMapKeys.length} 个键不是本 config 的功能域名（PRD 改版后的`
        + `旧域名？其屏不会挂载）: ${pyListRepr(staleMapKeys.slice(0, 8))}；生效映射文件=${srcDisplay}`,
      )
    }
  }
  const audioDomainNames = new Set<unknown>(domains.map(dom => dom.name))
  const audioDomainsCount = Object.keys(audioMap).filter(key => audioDomainNames.has(key)).length
  const out = {
    ok: true,
    uiue_present: ueRootExists,
    ue_injected: ueAdded,
    ui_injected: uiAdded,
    audio_injected: audioAdded,
    screens_matched: matchedScreens.size,
    screens_in_tree: treeScreens.size,
    screens_unmapped: screensUnmapped,
    screen_map_stale_keys: staleMapKeys,
    prd_ui_injected: prdUiAdded,
    prd_ui_sections_unmapped: prdUiUnmapped,
    screen_map_source: screenMapSrc === null ? null : screenMapSrc,
    interface_domains: interfaceDomains,
    warnings: ueWarnings,
    audio_domains: audioDomainsCount,
    screen_map_error: screenMapErrors.slice(0, 1),
    display_injected: displayAdded,
    display_map_source: displayMapSrc,
    display_interface_domains: displayInterfaceDomains,
    display_framework_domain: displayFrameworkDomain,
    display_unmapped_domains: displayUnmapped,
  }
  return { exitCode: 0, output: jsonPretty(out), data: out }
}
