/**
 * Historical preview builder: aggregate the MasterGo corpus into a vNext skeleton artifact tree.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/uiue-vnext-build
 */

import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { EOL } from 'node:os'
import path from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'

const DOMAIN_SKIP = new Set(['_common', '_总览_thumb', '图标'])
const USAGE = 'usage: uiue_vnext_build.py [-h] --src SRC --out OUT [--domain-filter DOMAIN_FILTER]'

type JsonObject = Record<string, unknown>

interface ScreenRef {
  dir: string
  name: string
}

interface ScreenInfo {
  ue_p: string
  nn: string
  seq: number
  domain: string
}

/** Model-facing description. */
export const description = 'Aggregate the MasterGo corpus into a vNext skeleton tree with ui/ue documents, overview indexes, and clarification lists (historical preview tool).'

/** Operation parameters. */
export const parameters = {
  src: { type: 'string', required: true, description: 'Corpus root containing per-domain screen directories.' },
  out: { type: 'string', required: true, description: 'Output root for the generated skeleton tree.' },
  domainFilter: { type: 'string', description: 'Comma-separated domain directory names to include.' },
} as const satisfies ParameterSchemaSpec

/** Validated operation arguments. */
export type Args = InferArgs<typeof parameters>

function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asObject(value: unknown): JsonObject {
  return isRecord(value) ? value : {}
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function field(record: JsonObject, key: string, fallback: unknown): unknown {
  return Object.hasOwn(record, key) ? record[key] : fallback
}

function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  return JSON.stringify(value)
}

function formatDateTime(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function platformText(text: string): string {
  return EOL === '\n' ? text : text.replace(/\n/g, EOL)
}

function isDir(target: string): boolean {
  try {
    return statSync(target).isDirectory()
  } catch (error) {
    // Missing paths are not directories.
    void error
    return false
  }
}

function isFile(target: string): boolean {
  try {
    return statSync(target).isFile()
  } catch (error) {
    // Missing paths are not files.
    void error
    return false
  }
}

function listScreens(src: string): Map<string, ScreenRef[]> {
  const domains = new Map<string, ScreenRef[]>()
  const domainDirs = readdirSync(src, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !DOMAIN_SKIP.has(entry.name) && !entry.name.startsWith('_'))
    .map(entry => entry.name)
    .sort()
  for (const domainName of domainDirs) {
    const domainDir = path.join(src, domainName)
    const screens: ScreenRef[] = []
    const subDirs = readdirSync(domainDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && !entry.name.startsWith('_'))
      .map(entry => entry.name)
      .sort()
    for (const screenName of subDirs) {
      const screenDir = path.join(domainDir, screenName)
      if (existsSync(path.join(screenDir, 'manifest.json')) || existsSync(path.join(screenDir, `${screenName}.md`))) {
        screens.push({ dir: screenDir, name: screenName })
      }
    }
    if (screens.length > 0) domains.set(domainName, screens)
  }
  return domains
}

function assignIds(domains: Map<string, ScreenRef[]>): Map<ScreenRef, ScreenInfo> {
  const mapping = new Map<ScreenRef, ScreenInfo>()
  let seq = 0
  for (const domainName of [...domains.keys()].sort()) {
    const nn = domainName.slice(0, 2)
    const screens = [...(domains.get(domainName) ?? [])].sort((left, right) =>
      (left.name < right.name ? -1 : (left.name > right.name ? 1 : 0)))
    for (const screen of screens) {
      mapping.set(screen, { ue_p: `UE_P${nn}_${String(seq).padStart(2, '0')}`, nn, seq, domain: domainName })
      seq += 1
    }
  }
  return mapping
}

function readManifest(screen: ScreenRef): JsonObject {
  const manifestPath = path.join(screen.dir, 'manifest.json')
  if (!isFile(manifestPath)) return { screen: screen.name, frameId: '', elements: [], stats: {} }
  return asObject(JSON.parse(readFileSync(manifestPath, 'utf8')))
}

function screenMdText(screen: ScreenRef): string {
  const markdownPath = path.join(screen.dir, `${screen.name}.md`)
  return isFile(markdownPath) ? readFileSync(markdownPath, 'utf8').replace(/\r\n?/g, '\n') : ''
}

function docHeader(ueP: string, domain: string, screen: ScreenRef, kind: 'ui' | 'ue'): string {
  let ueLink: string | null = null
  let uiLink: string | null = null
  if (kind === 'ui') {
    ueLink = `../../ue/${domain}/${screen.name}.md`
  } else {
    uiLink = `../../ui/${domain}/${screen.name}/${screen.name}.md`
  }
  const peer = ueLink ? `[关联 UE](${ueLink})` : `[关联 UI](${uiLink})`
  const peerWord = ueLink ? 'UE' : 'UI'
  return `> **${peerWord}**：${peer}　**总览**：[总览](../../总览.md)<br>\n`
    + `> 标识：\`${ueP}\` · page：\`${screen.name}\` · 域：\`${domain}\`\n`
}

function buildUeSkeleton(
  ueP: string,
  domain: string,
  screen: ScreenRef,
  manifest: JsonObject,
  mdText: string,
): string {
  const els = asArray(manifest.elements).map(asObject)
  const lines: string[] = []
  lines.push(`# ${screen.name}\n`)
  lines.push(docHeader(ueP, domain, screen, 'ue'))
  lines.push(`> 屏幕 1024×600，左上角为原点。坐标为屏幕绝对坐标。本屏共 ${els.length} 个元素单元。\n`)
  lines.push('<一句话界面说明>　🟨 待工业设计部填\n')
  // 一、界面分区
  lines.push('## 一、界面分区\n\n<ASCII 布局示意待填>　🟨\n\n| 分区 | 代表元素 | 坐标 | 尺寸 | 内容 | 语义/动态性要点 🟨 |\n| --- | --- | --- | --- | --- | --- |\n| （按功能组划分） | | | | | |\n')
  // 二、可见元素（自动：manifest 元素清单 + 稳定 id）
  lines.push('## 二、可见元素\n\n| 元素id | 名称 | 类型 | 坐标 | 尺寸 | 图片/资源 | 语义/动态性 🟨 |\n| --- | --- | --- | --- | --- | --- | --- |\n')
  for (let index = 0; index < els.length; index += 1) {
    const element = els[index] ?? {}
    const eid = `${ueP}_e${String(index + 1).padStart(3, '0')}`
    const img = pyStr(field(element, 'file', ''))
    lines.push(
      `| \`${eid}\` | ${pyStr(field(element, 'name', ''))} | ${pyStr(field(element, 'type', ''))}`
      + ` | (${pyStr(field(element, 'x', 0))},${pyStr(field(element, 'y', 0))})`
      + ` | ${pyStr(field(element, 'w', 0))}x${pyStr(field(element, 'h', 0))} | ${img} |  |\n`,
    )
  }
  lines.push('\n')
  // remark / 屏内 UE 线索：提取 md 里“屏内可识别的 UE 线索”段作为备注候选
  const clue = /### 屏内可识别的 UE 线索[\s\S]*?(?=\n## |$)/.exec(mdText)
  if (clue) {
    lines.push(`### 组件内文本/线索（取自屏 md，作元素备注候选）🟦\n\n${clue[0].trim()}\n`)
  }
  lines.push('## 三、显示条件　🟨\n\n| 元素/状态 | 显示条件 | 触发来源 |\n| --- | --- | --- |\n\n')
  lines.push('## 四、用户操作　🟨\n\n| 前置条件 | 操作 | 结果 |\n| --- | --- | --- |\n\n')
  lines.push('## 五、界面形态　🟨\n\n<各状态/模式形态>\n\n')
  lines.push('## 六、界面跳转　🟨\n\n| 去向 | 触发条件 | 备注 |\n| --- | --- | --- |\n\n')
  lines.push('## 七、溯源\n\n- 源：语料 <域>/<屏>（manifest + 屏.md）　🟦\n\n')
  lines.push('## 八、元素动态与状态说明　🟨\n\n### 8.1 元素动态一览\n\n| 元素 | 动态类型 | 条件/取值来源 | 动作/显示 |\n| --- | --- | --- | --- |\n\n### 8.2 状态与场景说明\n\n### 8.3 说明（示意元素与待确认点）\n\n')
  lines.push('## 待确认\n\n| # | 对象 | 缺什么/问什么 | 给谁 |\n| --- | --- | --- | --- |\n')
  // 默认澄清项
  lines.push(`| 1 | \`${ueP}\` | 一句话界面说明 | 工业设计部 |\n`)
  lines.push(`| 2 | \`${ueP}\` §一 | 界面分区与语义/动态性 | 工业设计部 |\n`)
  lines.push(`| 3 | \`${ueP}\` §二 | 各元素“语义/动态性”列 | 工业设计部 |\n`)
  lines.push(`| 4 | \`${ueP}\` §三~六 | 显示条件/操作/形态/跳转 | 工业设计部 |\n`)
  lines.push(`| 5 | \`${ueP}\` §八 | 元素动态与状态说明 | 工业设计部 |\n`)
  return `${lines.join('\n')}\n`
}

type SharingFamily = { key: [unknown, unknown, string]; screens: string[] }

function elementSharing(domains: Map<string, ScreenRef[]>, mapping: Map<ScreenRef, ScreenInfo>): Map<string, SharingFamily> {
  void domains
  const families = new Map<string, SharingFamily>()
  for (const screen of mapping.keys()) {
    const manifest = readManifest(screen)
    for (const rawElement of asArray(manifest.elements)) {
      const element = asObject(rawElement)
      const file = field(element, 'file', '')
      const match = /z\d+_([^_/]+)_/.exec(pyStr(file))
      const icon = match ? (match[1] ?? '') : pyStr(file)
      const key: [unknown, unknown, string] = [field(element, 'type', null), field(element, 'name', null), icon]
      const serialized = JSON.stringify(key)
      const existing = families.get(serialized)
      if (existing === undefined) {
        families.set(serialized, { key, screens: [screen.dir] })
      } else {
        existing.screens.push(screen.dir)
      }
    }
  }
  const candidates = new Map<string, SharingFamily>()
  for (const [serialized, family] of families) {
    if (new Set(family.screens).size >= 2) candidates.set(serialized, family)
  }
  return candidates
}

/**
 * Run the vNext skeleton build operation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, log lines, optional structured data.
 */
// oxlint-disable-next-line typescript/require-await -- async is required by the script module contract.
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  if (!args.src || !args.out) {
    return {
      exitCode: 2,
      output: `${USAGE}\nuiue_vnext_build.py: error: the following arguments are required: --src, --out`,
    }
  }
  const lines: string[] = []
  const now = formatDateTime(new Date())
  try {
    const srcDir = path.resolve(ctx.cwd, args.src)
    const outDir = path.resolve(ctx.cwd, args.out)
    const domainsAll = listScreens(srcDir)
    let domains: Map<string, ScreenRef[]>
    if (args.domainFilter) {
      const keep = new Set(args.domainFilter.split(',').map(item => item.trim()))
      domains = new Map([...domainsAll].filter(([name]) => keep.has(name)))
    } else {
      domains = domainsAll
    }
    if (domains.size === 0) {
      return { exitCode: 1, output: '未发现域/屏，检查 --src' }
    }
    const mapping = assignIds(domains)

    for (const sub of ['ui', 'ue', '_meta']) {
      mkdirSync(path.join(outDir, sub), { recursive: true })
    }
    mkdirSync(path.join(outDir, 'ui', '_common', 'elements'), { recursive: true })

    let totalScreens = 0
    const clarifyItems: Array<[string, string]> = []
    const allUes: Array<[ScreenRef, ScreenInfo, JsonObject]> = []
    for (const [screen, info] of mapping) {
      totalScreens += 1
      const domain = info.domain
      const ueP = info.ue_p
      const manifest = readManifest(screen)
      const markdown = screenMdText(screen)

      // ui/<域>/<屏>/：拷贝原 <屏>.md（插页头）+ manifest（不复制图片，本版仅看效果/澄清）
      const uiDir = path.join(outDir, 'ui', domain, screen.name)
      mkdirSync(uiDir, { recursive: true })
      let uiDoc = markdown
      if (uiDoc && uiDoc.startsWith('#')) {
        const mdLines = uiDoc.split('\n')
        const head = mdLines[0] ?? ''
        const rest = mdLines.slice(1).join('\n')
        uiDoc = `${head}\n${docHeader(ueP, domain, screen, 'ui')}${rest}`
      }
      writeFileSync(path.join(uiDir, `${screen.name}.md`), platformText(uiDoc), 'utf8')
      copyFileSync(path.join(screen.dir, 'manifest.json'), path.join(uiDir, 'manifest.json'))
      // 拷贝每屏图片与效果图（骨架产物含图，UI 屏文档的 图片/z###.png 引用才可解析）
      const imageDir = path.join(screen.dir, '图片')
      if (isDir(imageDir)) {
        cpSync(imageDir, path.join(uiDir, '图片'), { recursive: true, force: true, preserveTimestamps: true })
      }
      for (const image of ['效果图.png', '真实渲染.png', '校验图.png', '对照_组装vs真实.png']) {
        if (isFile(path.join(screen.dir, image))) {
          cpSync(path.join(screen.dir, image), path.join(uiDir, image), { preserveTimestamps: true })
        }
      }

      // ue/<域>/<屏>.md
      const ueText = buildUeSkeleton(ueP, domain, screen, manifest, markdown)
      const ueDomainDir = path.join(outDir, 'ue', domain)
      mkdirSync(ueDomainDir, { recursive: true })
      writeFileSync(path.join(ueDomainDir, `${screen.name}.md`), platformText(ueText), 'utf8')
      allUes.push([screen, info, manifest])
      clarifyItems.push([ueP, '语义/动态/显示条件/操作/跳转/§八 待工业设计部填'])
    }

    // 总览
    const ov: string[] = [
      `# UIUE 分屏双文档总览（vNext 骨架 · ${totalScreens} 屏）\n`,
      `> 生成时间：${now}　·　本版未复制图片（仅 md/manifest）；去重为候选、待 componentId。\n`,
      '\n## 一、域总表\n\n| 域 | 屏数 | ui | ue |\n| --- | --- | --- | --- |\n',
    ]
    for (const domainName of [...domains.keys()].sort()) {
      const screens = [...mapping.values()].filter(info => info.domain === domainName)
      ov.push(`| ${domainName} | ${screens.length} | [ui](./ui/${domainName}) | [ue](./ue/${domainName}) |\n`)
    }
    ov.push('\n## 二、逐屏索引（ui ↔ ue 双向）\n\n| UE_P | 屏 | 域 | UI | UE |\n| --- | --- | --- | --- | --- |\n')
    for (const [screen, info] of mapping) {
      ov.push(`| \`${info.ue_p}\` | ${screen.name} | ${info.domain} | `
        + `[UI](./ui/${info.domain}/${screen.name}/${screen.name}.md) | `
        + `[UE](./ue/${info.domain}/${screen.name}.md) |\n`)
    }
    writeFileSync(path.join(outDir, '总览.md'), platformText(ov.join('')), 'utf8')

    // README
    writeFileSync(path.join(outDir, 'README.md'), platformText(
      `# uiue vNext 骨架\n\n生成 ${now}，${domains.size} 域 / ${totalScreens} 屏。\n`
      + '布局对齐契约（产物唯一根 parsed_ui_ue）：ui/（视觉）、ue/（逐屏界面事实）、总览.md。\n'
      + '图片未复制（先看效果/澄清）；真去重待 mg 导出补 componentId 后启用。\n'), 'utf8')

    // UE_* 只读导航索引（域/主题视图，不链接载体）——这里按域生成一行式导航
    const idx: string[] = [
      '# UE_* 只读导航索引（域/主题视图，不作链接/注入载体）\n',
      '> 链接单元 = ue/<域>/<屏>.md（见 总览.md 索引）。\n\n| 域 | 屏数 | 入口 |\n| --- | --- | --- |\n',
    ]
    for (const domainName of [...domains.keys()].sort()) {
      const count = [...mapping.values()].filter(info => info.domain === domainName).length
      idx.push(`| ${domainName} | ${count} | [ue/${domainName}](./ue/${domainName}) |\n`)
    }
    writeFileSync(path.join(outDir, 'UE_索引.md'), platformText(idx.join('')), 'utf8')

    // 澄清清单
    const cl: string[] = [
      '# UIUE 澄清清单（vNext · 待工业设计部/需求回填）\n',
      `> 生成 ${now}；命中权威层见每项。共 ${clarifyItems.length} 条默认待确认（回填后重跑可销账）。\n\n`,
    ]
    for (const [ueP, why] of clarifyItems) {
      cl.push(`- ${ueP}：${why}（权威层：④格式 / 语义待产品口径）\n`)
    }
    writeFileSync(path.join(outDir, '澄清清单.md'), platformText(cl.join('')), 'utf8')

    // dedup 候选 + 聚合摘要
    const candidates = elementSharing(domains, mapping)
    const dedupCandidates: Record<string, number> = {}
    let candidateIndex = 0
    for (const family of candidates.values()) {
      if (candidateIndex >= 40) break
      dedupCandidates[`${pyStr(family.key[0])}|${pyStr(family.key[1])}|${pyStr(family.key[2])}`] = new Set(family.screens).size
      candidateIndex += 1
    }
    const meta = {
      domains: [...domains.keys()].sort(),
      total_screens: totalScreens,
      generated_ue: [...mapping.values()].map(info => info.ue_p),
      dedup_candidates: dedupCandidates,
      dedup_candidate_count: candidates.size,
      note: 'manifest 无 componentId：候选为 type/name/icon 归一，需 mg 导出补 componentId 后确认并入 _common（宁少并勿误并）',
    }
    writeFileSync(path.join(outDir, '_meta', 'element_dedup_candidates.json'), platformText(JSON.stringify(meta, null, 1)), 'utf8')

    lines.push(`OK: ${domains.size} 域 / ${totalScreens} 屏 → ${args.out}`)
    lines.push(`    UE_* 逐屏 ${allUes.length}；dedup 候选 ${candidates.size} 组（待确认）`)
    return {
      exitCode: 0,
      output: lines.join('\n'),
      data: { domains: domains.size, screens: totalScreens, dedupCandidates: candidates.size },
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    lines.push(message)
    return { exitCode: 1, output: lines.join('\n') }
  }
}
