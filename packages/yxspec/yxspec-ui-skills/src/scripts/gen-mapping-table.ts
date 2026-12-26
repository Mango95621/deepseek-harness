/**
 * Generate the UI-to-UE resource naming mapping table markdown from a cutout
 * manifest and staging import list. Converted from `gen_mapping_table.py`.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/gen-mapping-table
 */

import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  isRecord,
  pyText,
  writeTextFile,
} from './uiue-verify.ts'
import type { JsonRecord, Manifest, ManifestElement } from './uiue-verify.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Model-facing description of the mapping table generator. */
export const description = 'Generate the UI<->UE resource naming mapping table markdown from the cutout '
  + 'manifest and staging import_list.json.'

/** Operation parameters mirroring the original `gen_mapping_table.py` CLI flags. */
export const parameters = {
  src: {
    type: 'string',
    required: true,
    description: 'Cutout directory containing manifest.json.',
  },
  staging: {
    type: 'string',
    required: true,
    description: 'Staging directory containing import_list.json.',
  },
  page: {
    type: 'string',
    required: true,
    description: 'Page name used in the table heading.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Output mapping table markdown path.',
  },
  descMap: {
    type: 'string',
    description: 'Optional JSON map of asset name to Chinese description.',
  },
  textLike: {
    type: 'string',
    description: 'Comma-separated text-like asset names.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Generate the resource naming mapping table.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, `written:` line, and layer count.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const src = resolve(ctx.cwd, args.src)
  const staging = resolve(ctx.cwd, args.staging)
  const out = resolve(ctx.cwd, args.out)
  try {
    const manifestRaw: unknown = JSON.parse(readFileSync(join(src, 'manifest.json'), 'utf8'))
    const manifest: Manifest = isRecord(manifestRaw) ? manifestRaw as Manifest : {}
    const elements: ManifestElement[] = Array.isArray(manifest.elements) ? manifest.elements : []
    const xy = new Map<unknown, [number, number]>()
    for (const element of elements) {
      xy.set(element.z, [Math.trunc(Number(element.x ?? 0)), Math.trunc(Number(element.y ?? 0))])
    }
    const layersRaw: unknown = JSON.parse(readFileSync(join(staging, 'import_list.json'), 'utf8'))
    const layers: JsonRecord[] = Array.isArray(layersRaw) ? layersRaw.filter(isRecord) : []
    let descriptions: JsonRecord = {}
    if (args.descMap) {
      const descRaw: unknown = JSON.parse(readFileSync(resolve(ctx.cwd, args.descMap), 'utf8'))
      descriptions = isRecord(descRaw) ? descRaw : {}
    }
    const textLike = new Set((args.textLike ?? '').split(',').map(item => item.trim()).filter(item => item.length > 0))
    const lines: string[] = [
      `# 资源命名对照表（${args.page}）`,
      '',
      'UI 贴图与 UE 逻辑层的命名对齐基准。',
      '- **组件名**：Designer 中的组件标识，导出代码中的控件引用由它派生',
      '- **素材名**：资源库文件名，导出 C 代码中的图片资源标识由它派生（去 `.png` 后缀）',
      '- 标注【文本类】的元素当前用贴图占位；换文本控件时命名规则：`img_*` → `lbl_*`（label）/ `dclock_time`（时钟），素材名不变',
      '',
      '## 全部图层（按 z 序，低→高）',
      '',
      '| z | 组件名 | 素材名 | 坐标(x,y) | 尺寸(w×h) | 说明 |',
      '| --- | --- | --- | --- | --- | --- |',
    ]
    let textCount = 0
    const ordered = [...layers].sort((left, right) => {
      const a = left.z
      const b = right.z
      if (typeof a === 'number' && typeof b === 'number') return a - b
      return pyText(a) < pyText(b) ? -1 : pyText(a) > pyText(b) ? 1 : 0
    })
    for (const layer of ordered) {
      const name = pyText(layer.name)
      let tag = ''
      if (textLike.has(name)) {
        tag = '【文本类】'
        textCount += 1
      }
      if (layer.dup_of) tag += `（与 ${pyText(layer.dup_of)} 同图，共享素材）`
      let description = Object.hasOwn(descriptions, name) ? descriptions[name] : (tag || '')
      if (tag && description !== tag) description = `${pyText(description)} ${tag}`
      const coordinate = xy.get(layer.z)
      if (coordinate === undefined) throw new Error(`KeyError: ${pyText(layer.z)}`)
      lines.push(`| ${pyText(layer.z)} | img_${name} | ${name}.png | (${coordinate[0]},${coordinate[1]}) | `
        + `${pyText(layer.w)}×${pyText(layer.h)} | ${pyText(description)} |`)
    }
    lines.push(
      '',
      `共 ${layers.length} 层，其中文本类贴图 ${textCount} 个。`,
      '',
      '## 动态数据 ↔ 逻辑接口（UE 按此找控件）',
      '',
      '| UI 元素（组件名前缀） | 驱动数据 | 建议逻辑接口 |',
      '| --- | --- | --- |',
      '| 时钟组件（dclock_time） | 系统时间 | 文本控件后自动走时 |',
      '| battery_fill / text_soc | SOC 电量 | 填充宽度按百分比伸缩 |',
      '| text_range / text_trip_val / text_odo_val | 里程数据 | 数值刷新，异常显 `---` |',
      '| text_kw / text_pwr | 功率 kW / %PWR | 数值刷新（0.1kW，可负） |',
      '| gear_p | 挡位 P/D/R | 切字符/切图，D 挡切车速表盘页 |',
      '| ind_turn_left / ind_turn_right | 转向灯 | 点亮 + 500ms 闪烁 |',
      '| icon_gps / icon_phone / icon_bt | 连接状态 | 状态显隐 |',
      '| signal_bar_1..4 / net_4g / wifi_* | 网络信号 | 按档位显隐 |',
      '| seat_heat_lv + seat_heat_line1..3 | 座椅加热档位 | 按档位点亮 |',
    )
    writeTextFile(out, lines.join('\n'))
    return {
      exitCode: 0,
      output: `written: ${out} (${layers.length} layers)`,
      data: { out, layers: layers.length },
    }
  } catch (error) {
    return {
      exitCode: 1,
      output: `[ERR] ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}
