/**
 * Machine-generate the UI element-table markdown from a page manifest.
 * Converted from `gen_ui_md.py`.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/gen-ui-md
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  isRecord,
  pyFixed,
  pyJoin,
  pyText,
  pyTruthy,
  ScriptExitError,
} from './uiue-verify.ts'
import type { JsonRecord, Manifest, ManifestElement } from './uiue-verify.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Table columns for the element listing. */
const COLS = ['名称', '设计图层', '图片', '基线资源', '坐标', '尺寸', 'z', '语义 / 动态性']

/** Python `str()`-like cell escaping for markdown tables. */
function cell(value: unknown): string {
  return pyText(value).replaceAll('|', '\\|').replaceAll('\n', ' ').trim()
}

/** Read a field, returning the default only when the key is absent. */
function field(record: JsonRecord, key: string, fallback: unknown): unknown {
  return Object.hasOwn(record, key) ? record[key] : fallback
}

/** Render the UI markdown for a manifest. */
function render(manifest: Manifest, pageDir: string): string {
  const elements: ManifestElement[] = Array.isArray(manifest.elements) ? manifest.elements : []
  const byName = new Map<unknown, ManifestElement>()
  for (const element of elements) byName.set(element.name, element)
  const name = manifest.screen === undefined ? basename(pageDir) : manifest.screen
  const domain = basename(dirname(pageDir))
  const lines: string[] = [`# 【${pyText(name)}】`, '']
  lines.push(
    `> **关联 UE**：[${pyText(name)}](../../../ue/${domain}/${pyText(name)}.md)　`
      + '**总览**：[总览](../../../总览.md)<br>',
    '> **关联 manifest**：[manifest.json](./manifest.json)'
      + `（机读权威，${elements.length} 元素，\`path_root: ${pyText(field(manifest, 'path_root', '?'))}\`，`
      + `\`exportScale: ${pyText(field(manifest, 'exportScale', '?'))}\`）`,
    '',
  )
  if (pyTruthy(manifest.v4_note)) {
    lines.push(`> **v4（2026-09-10 验证闭环 · 设计分组重建）**${pyText(manifest.v4_note)}`, '')
  }
  if (pyTruthy(manifest.designer_page)) {
    lines.push(`> **Designer 实机页**：\`${pyText(manifest.designer_page)}\`（${elements.length} 组件，即本表渲染）。`, '')
  }
  if (pyTruthy(manifest.variant)) {
    lines.push('## 屏型与配色基准（重要）', '', `- ${pyText(manifest.variant)}`, '')
  }
  const canvas = isRecord(manifest.canvas) ? manifest.canvas : {}
  lines.push(
    '## 元素清单（v4 · 设计分组，z 序 = 设计图层序）',
    '',
    `> \`图片\` 列 = \`assets/design/z*.png\`（设计切片，${pyText(field(canvas, 'w', '?'))}×${pyText(field(canvas, 'h', '?'))} 画布，`
      + '1x 尺寸见「尺寸」列）；',
    '> `基线资源` 列 = 基线 rodata 实机素材与代码锚点（编码按此列实现，渲染按本表逐层还原）。',
    '',
  )
  const rawGroups = manifest.groups
  const groups: Array<{ title: unknown; note?: unknown; names: unknown[] }> = pyTruthy(rawGroups) && Array.isArray(rawGroups)
    ? rawGroups.filter(isRecord).map(group => ({
      title: group.title,
      note: group.note,
      names: Array.isArray(group.names) ? group.names : [],
    }))
    : [{ title: '元素清单', names: elements.map(element => element.name) }]
  for (const group of groups) {
    lines.push(`## ${pyText(group.title)}`, '')
    if (pyTruthy(group.note)) lines.push(`> ${pyText(group.note)}`, '')
    lines.push(`| ${COLS.join(' | ')} |`, `| ${COLS.map(() => '---').join(' | ')} |`)
    for (const elementName of group.names) {
      const element = byName.get(elementName)
      if (element === undefined) {
        throw new ScriptExitError(`[ERR] groups 引用了不存在的元素名：${pyText(elementName)}`)
      }
      const sem = field(element, 'sem', '')
      const dyn = field(element, 'dyn', '')
      const file = field(element, 'file', '—')
      const row = [
        cell(element.name),
        cell(field(element, 'src_layer', '—')),
        `\`${basename(pyText(file))}\``,
        cell(field(element, 'base', '—')),
        `(${pyText(field(element, 'x', undefined))},${pyText(field(element, 'y', undefined))})`,
        `${pyText(field(element, 'w', undefined))}x${pyText(field(element, 'h', undefined))}`,
        pyText(element.z),
        cell(pyTruthy(dyn) ? `${pyText(sem)}；${pyText(dyn)}` : pyText(sem)),
      ]
      lines.push(`| ${row.join(' | ')} |`)
    }
    lines.push('')
  }

  const texts = elements.filter(element => pyTruthy(element.text))
  if (texts.length > 0) {
    lines.push(
      '## 文本内容清单（编码用 · 机读自 manifest `text` 字段）',
      '',
      '> 本表元素在渲染还原时用设计切片图片件；**编码时按 `基线资源` 列的控件实现**，'
        + '文本内容以此表为准。',
      '',
      '| 元素 | 文本内容 | 控件 | 坐标 | 尺寸 | z |',
      '|---|---|---|---|---|---|',
    )
    const ordered = [...texts].sort((left, right) => Number(left.z ?? 0) - Number(right.z ?? 0))
    for (const element of ordered) {
      const base = pyText(field(element, 'base', ''))
      const control = base.includes('label') ? 'label' : pyText(field(element, 'type', ''))
      lines.push(`| ${cell(element.name)} | ${cell(element.text)} | ${control} | `
        + `(${pyText(field(element, 'x', undefined))},${pyText(field(element, 'y', undefined))}) | `
        + `${pyText(field(element, 'w', undefined))}x${pyText(field(element, 'h', undefined))} | ${pyText(element.z)} |`)
    }
    lines.push('')
  }
  if (pyTruthy(manifest.note)) {
    lines.push('## 与基线实现的差异注记', '', pyText(manifest.note), '')
  }
  if (pyTruthy(manifest.overlay_note)) {
    lines.push('## 浮层与隐藏元素', '', `> ${pyText(manifest.overlay_note)}`, '')
  }
  lines.push(
    '## 素材说明',
    '',
    '- `assets/design/z*.png`：**设计切片**（自 `效果图.png` 逐像素裁切，按设计稿原生分组）。',
    '  文字/图形切片经「亮度→alpha」透明化（白 RGB + 由亮度反推 alpha），'
      + '合成回 #181818 底可复原设计像素（实测往返 max ≤1/255）；',
    '  圆环切片为基线 rodata 交付件 `home/power_off_circle.png` 的字节复制'
      + '（经实测与设计环带同源，环带 mean 0.012 / max 1，且环内部 alpha 全 0 = 设计分层真值）。',
    '- `base` 列（= `基线资源`）才是编码交付物；设计切片仅用于本表渲染还原与实机对照。',
    '',
  )

  const blocksPath = join(pageDir, '_verify', 'blocks.json')
  let mean: unknown = null
  if (existsSync(blocksPath)) {
    const parsed: unknown = JSON.parse(readFileSync(blocksPath, 'utf8'))
    if (isRecord(parsed)) mean = parsed.mean
  }
  const meanText = typeof mean === 'number' ? pyFixed(mean, 3) : '—'
  const verify = isRecord(manifest.verify) ? manifest.verify : null
  const verifyDate = verify ? field(verify, 'date', '2026-09-10') : '2026-09-10'
  lines.push(`## 验证记录（${pyText(verifyDate)}）`, '')
  if (verify) {
    if (pyTruthy(verify.tool)) lines.push(`> 工具：${pyText(verify.tool)}`, '')
    if (pyTruthy(verify.independence)) {
      lines.push(`> **验证独立性（§8.11）**：${pyText(verify.independence)}`, '')
    }
    if (pyTruthy(verify.zones) && Array.isArray(verify.zones)) {
      lines.push('### 分区报数', '', '| 分区 | mean_abs_diff | 验收线 |', '| --- | --- | --- |')
      for (const zone of verify.zones) {
        if (!isRecord(zone)) continue
        lines.push(`| ${cell(zone.name)} | **${pyFixed(Number(zone.mean ?? 0), 3)}/255** | ${cell(field(zone, 'gate', '—'))} |`)
      }
      lines.push('')
    }
    if (pyTruthy(verify.acceptance)) lines.push(`> 验收：${pyText(verify.acceptance)}`, '')
    if (pyTruthy(verify.layers) && Array.isArray(verify.layers)) {
      lines.push(
        '### 逐层验证（每层的独立来源）',
        '',
        '| 层 | 独立来源 | 与该层真值差（/255） |',
        '| --- | --- | --- |',
      )
      for (const layer of verify.layers) {
        if (!isRecord(layer)) continue
        lines.push(`| ${cell(layer.name)} | ${cell(layer.source)} | ${cell(layer.diff)} |`)
      }
      lines.push('')
    }
    if (pyTruthy(verify.rounds) && Array.isArray(verify.rounds)) {
      lines.push('### 轮次', '', '| 轮次 | 动作 | 结果 |', '| --- | --- | --- |')
      for (const round of verify.rounds) {
        if (!isRecord(round)) continue
        lines.push(`| ${cell(round.n)} | ${cell(round.action)} | ${cell(round.result)} |`)
      }
      lines.push('')
    }
    if (pyTruthy(verify.conclusion)) lines.push(`**结论**：${pyText(verify.conclusion)}`, '')
    if (pyTruthy(verify.designer_note)) {
      lines.push('### Designer 实机对照说明', '', `> ${pyText(verify.designer_note)}`, '')
    }
  }
  const designer = isRecord(manifest.designer) ? manifest.designer : null
  if (designer) {
    lines.push(
      '### Designer 实机对照三件套（§8.14-2）',
      '',
      `> 页面：\`${pyText(field(designer, 'page', field(manifest, 'designer_page', '—')))}\``,
      '',
      '| 证据 | 结果 |',
      '| --- | --- |',
      `| ① 建页 | ${cell(field(designer, 'build', '—'))} |`,
      `| ② 读回核对 | ${cell(field(designer, 'readback', '—'))} |`,
      `| ③ 当前页缩略图目检 | ${cell(field(designer, 'thumbnail', '—'))} |`,
      '',
    )
  }
  lines.push(
    '| 门控 | 工具 | 结果 |',
    '| --- | --- | --- |',
    '| 文档健康检查（路径/重名/尺寸/越界/z序） | `uiue_verify.py check` | '
      + `${elements.length} 元素；结论见 \`_verify/\` 报告（本表不断言 PASS，§8.11 禁自证） |`,
    '| 拼装复现 vs 效果图 | `uiue_verify.py` | '
      + `mean_abs_diff **${meanText}/255**（热区块归属见 \`_verify/report.md\`） |`,
    '',
  )
  return lines.join('\n')
}

/** Model-facing description of the UI markdown generator. */
export const description = 'Generate the UI element-table markdown for a page manifest (machine-derived '
  + 'tables, text list, verification record, and asset notes).'

/** Operation parameters mirroring the original `gen_ui_md.py` CLI flags. */
export const parameters = {
  pageDir: {
    type: 'string',
    required: true,
    description: 'Page directory containing manifest.json.',
  },
  out: {
    type: 'string',
    description: 'Output markdown path; defaults to <page>/<screen>.md.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Generate the UI markdown from a page manifest.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, `[OK]` line, and the output path.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const pageDir = resolve(ctx.cwd, args.pageDir)
  try {
    const manifestPath = join(pageDir, 'manifest.json')
    const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const manifest: Manifest = isRecord(parsed) ? parsed as Manifest : {}
    const screen = manifest.screen === undefined || manifest.screen === null
      ? basename(pageDir)
      : pyText(manifest.screen)
    const out = args.out ? resolve(ctx.cwd, args.out) : pyJoin(pageDir, `${screen}.md`)
    const content = render(manifest, pageDir)
    mkdirSync(dirname(out), { recursive: true })
    writeFileSync(out, content, 'utf8')
    return { exitCode: 0, output: `[OK] ${out}`, data: { out } }
  } catch (error) {
    if (error instanceof ScriptExitError) return { exitCode: error.exitCode, output: error.message }
    return {
      exitCode: 1,
      output: `[ERR] ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}
