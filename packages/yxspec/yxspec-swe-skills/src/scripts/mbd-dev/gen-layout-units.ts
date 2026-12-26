/**
 * Generate the model workbench `tools/` skeleton (`bcm_layout.py`,
 * `verify_config.m`, `probe_001_9.m`, `proj_smoke.m`) plus Stateflow chart
 * geometry skeletons from a `.slx` model.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/mbd-dev/gen-layout-units
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  isDir,
  iterElements,
  parseXml,
  readZipEntries,
  listDir,
} from './cli-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import { run as runGenChartUnits } from './gen-chart-units.ts'

/** Root system XML entry path. */
export const ROOT_XML = 'simulink/systems/system_root.xml'

/** Per-system XML block summary. */
export interface LayoutBlockInfo {
  nin: number
  nout: number
  n: number
  inports: string[]
  intypes: string[]
  subs: Array<[string, string | undefined]>
  hasSfunc: boolean
}

/** Parsed archive summary. */
export interface LayoutArchiveInfo {
  systems: Map<string, LayoutBlockInfo>
  charts: string[]
}

/**
 * Parse system XML entries and list chart XML entries from a `.slx` archive.
 * @param slxPath - `.slx` path.
 * @returns per-system info and sorted chart entry names.
 */
export function zipParse(slxPath: string): LayoutArchiveInfo {
  const entries = readZipEntries(slxPath)
  const names = entries.map(entry => entry.name)
  const systems = names
    .filter(name => /^simulink\/systems\/system_(root|\d+)\.xml$/.test(name))
    .sort()
  const charts = names
    .filter(name => /^simulink\/stateflow\/chart_\d+\.xml$/.test(name))
    .sort()
  const byName = new Map(entries.map(entry => [entry.name, entry.data]))
  const info = new Map<string, LayoutBlockInfo>()
  for (const systemName of systems) {
    const xmlText = (byName.get(systemName) ?? Buffer.alloc(0)).toString('utf8')
    const root = parseXml(xmlText)
    const blocks = iterElements(root).filter(
      element => element.tag.endsWith('Block') && element.attrs.BlockType !== undefined
        && element.attrs.BlockType !== '',
    )
    const inportTypes = (): string[] => {
      const out: string[] = []
      for (const block of blocks) {
        if (block.attrs.BlockType !== 'Inport') continue
        let type = ''
        for (const element of iterElements(block)) {
          if (element.tag.endsWith('P') && element.attrs.Name === 'OutDataTypeStr') {
            type = (element.text ?? '').trim()
            break
          }
        }
        out.push(type)
      }
      return out
    }
    info.set(systemName, {
      nin: blocks.filter(block => block.attrs.BlockType === 'Inport').length,
      nout: blocks.filter(block => block.attrs.BlockType === 'Outport').length,
      n: blocks.length,
      inports: blocks
        .filter(block => block.attrs.BlockType === 'Inport')
        .map(block => block.attrs.Name ?? ''),
      intypes: inportTypes(),
      subs: blocks
        .filter(block => block.attrs.BlockType === 'SubSystem')
        .map(block => [block.attrs.Name ?? '', block.attrs.SID] as [string, string | undefined]),
      hasSfunc: blocks.some(
        block => block.attrs.BlockType === 'S-Function' || block.attrs.BlockType === 'SFunction',
      ),
    })
  }
  return { systems: info, charts }
}

/**
 * Format a MATLAB single-quoted string literal.
 * @param value - value to quote.
 * @returns MATLAB literal.
 */
export function mstr(value: unknown): string {
  return `'${String(value).replaceAll("'", "''")}'`
}

/**
 * Build a subsystem SID → root path-name chain resolver.
 * @param info - system block info map.
 * @returns resolver returning `?` for unmapped SIDs.
 */
export function hostMap(info: Map<string, LayoutBlockInfo>): (sid: string) => string {
  const tree = new Map<string, { name: string; parent: string }>()
  const rootInfo = info.get(ROOT_XML)
  if (rootInfo) {
    for (const [name, csid] of rootInfo.subs) {
      if (csid) tree.set(String(csid), { name, parent: 'root' })
    }
  }
  for (const [systemPath, blockInfo] of info) {
    const match = /system_(\d+)\.xml$/.exec(systemPath)
    if (match === null) continue
    for (const [name, csid] of blockInfo.subs) {
      if (csid) tree.set(String(csid), { name, parent: match[1] ?? '' })
    }
  }
  return (sid: string): string => {
    const chain: string[] = []
    let current = String(sid)
    while (tree.has(current)) {
      const entry = tree.get(current)
      if (entry === undefined) break
      chain.unshift(entry.name)
      if (entry.parent === 'root') break
      current = entry.parent
    }
    return chain.join('/') || '?'
  }
}

/** Compare strings lexicographically. */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

/**
 * Render `tools/bcm_layout.py` skeleton text.
 * @param model - model name.
 * @param info - system info map.
 * @param charts - chart entry names.
 * @param _wd - workbench root (reserved for parity with the Python signature).
 * @returns Python source text.
 */
export function genBcmLayout(
  model: string,
  info: Map<string, LayoutBlockInfo>,
  charts: readonly string[],
  _wd: string,
): string {
  void _wd
  const hostPath = hostMap(info)
  const units: string[] = []
  const canvases: string[] = []
  const entries = [...info.entries()].sort((left, right) => {
    const leftRoot = left[0] !== ROOT_XML
    const rightRoot = right[0] !== ROOT_XML
    if (leftRoot !== rightRoot) return leftRoot ? 1 : -1
    return compareText(left[0], right[0])
  })
  for (const [systemPath, data] of entries) {
    const match = /system_(root|\d+)\.xml$/.exec(systemPath)
    const sid = match?.[1] ?? ''
    let treepath: string
    let desc: string
    if (sid === 'root') {
      treepath = `${model}（根画布）`
      const subNames = data.subs.map(([name]) => name).join('、') || '—'
      desc = `根层：${data.nin} 输入/${data.nout} 输出/${data.subs.length} 子系统（${subNames}）`
    } else {
      treepath = `${model}/${hostPath(sid)}`
      const feat = data.hasSfunc ? '；S-Function 包装骨架' : ''
      desc = `${data.n} 块：${data.nin} 输入/${data.nout} 输出（待001:9核验${feat}）`
    }
    units.push(`    (${mstr(sid)}, ${mstr(systemPath)}, ${mstr(treepath)}, ${mstr(desc)}),`)
    canvases.push(`    (${mstr(systemPath)}, {}),`)
  }
  const chartUnits: string[] = []
  const chartEntries: string[] = []
  for (const chart of charts) {
    const mid = /chart_(\d+)\.xml$/.exec(chart)?.[1] ?? ''
    chartUnits.push(
      `    (${mstr(`chart${mid}`)}, ${mstr(chart)}, ${mstr('（宿主待001:9核验）')}, `
      + `${mstr(`Stateflow 图表 ${mid}（图表内部几何优化对象）`)}),`,
    )
    chartEntries.push(`    (${mstr(chart)}, {}, {}, {}, 0),`)
  }
  return '# -*- coding: utf-8 -*-\n'
    + `# tools/bcm_layout.py — 项目特有布局数据表（${model} 工作台，gen_layout_units.py 生成）\n`
    + '# 约定：9 全局齐备（引擎 load_config 硬检查；缺任一 AttributeError）；\n'
    + '# 待办：① MATLAB probe_001_9.m 核验后回填各画布/图表的 001:9 结论；\n'
    + '#       ② 逐单元布局数据按 SKILL-LAY-001/002 填写（编辑本文件即可，勿改引擎）。\n\n'
    + `CANVAS_LAYO通用 = [\n${canvases.join('\n')}\n]\n`
    + 'BRANCH_POINTS = {}\n'
    + 'OPTIONAL_ROUTES = {}\n'
    + 'OPTIONAL_BRANCH_ROUTES = {}\n'
    + 'SUB_BRANCH_ROUTES = {}\n'
    + 'PORT_OFFSET_OVERRIDES = {}\n'
    + `CHARTS = [\n${chartEntries.join('\n')}\n]\n`
    + 'SF_LAYO通用 = {}\n'
    + `LAYOUT_UNITS = [\n${[...units, ...chartUnits].join('\n')}\n]\n`
    + 'CHART_EXCEPTIONS = {}\n'
}

/**
 * Render `tools/verify_config.m` skeleton text.
 * @param model - model name.
 * @param info - system info map.
 * @param workdir - absolute workbench root.
 * @param doublePercent - whether escaped cell separators render as `%%` (plan-from-arch variant).
 * @returns MATLAB source text.
 */
export function genVerifyConfig(
  model: string,
  info: Map<string, LayoutBlockInfo>,
  workdir: string,
  doublePercent = false,
): string {
  const root = info.get(ROOT_XML)
  const inports = root?.inports ?? []
  const intypes = root?.intypes ?? []
  const names = inports.length > 0 ? `{${inports.map(mstr).join(',')}}` : '{}'
  const exprs: string[] = []
  for (let i = 0; i < inports.length; i++) {
    const type = intypes[i] ?? ''
    let base = 'double(ts>=0.5 & ts<8.0)'
    if (type === 'boolean') base = `logical(${base})`
    else if (type && type !== 'double' && type !== 'auto') base = `${type}(${base})`
    exprs.push(mstr(base))
  }
  const exprsj = exprs.length > 0 ? `{${exprs.join(',')}}` : '{}'
  const cell = doublePercent ? '%%' : '%'
  return 'function cfg = verify_config()\n'
    + `${cell} tools/verify_config.m — ${model} 模型对+波形（gen_layout_units.py 生成）\n`
    + `${cell} 约定：oldMdl=temp/${model}_baseline.slx（工作台初始化时从源模型复制）；`
    + 'inWaves 按根层 Inport 名生成（脉冲常量）。\n'
    + `${cell} 修改模型对/波形/步长直接编辑本文件。\n`
    + 'cfg = struct();\n'
    + `cfg.proj = ${mstr(workdir)};\n`
    + `cfg.newMdl = ${mstr(`${model}_layout`)};\n`
    + `cfg.oldMdl = ${mstr(join('temp', `${model}_baseline`))};\n`
    + "cfg.stopTime = '10';\n"
    + "cfg.tsStep = '0.001';\n"
    + "cfg.portsJson = fullfile(cfg.proj, 'tools', 'ports.json');\n"
    + `cfg.inWaves = struct('name', ${names}, 'expr', ${exprsj});\n`
    + 'end\n'
}

/**
 * Render `tools/probe_001_9.m` skeleton text.
 * @param model - model name.
 * @param info - system info map.
 * @param workdir - absolute workbench root.
 * @param doublePercent - whether escaped cell separators render as `%%`.
 * @returns MATLAB source text.
 */
export function genProbe0019(
  model: string,
  info: Map<string, LayoutBlockInfo>,
  workdir: string,
  doublePercent = false,
): string {
  const hostPath = hostMap(info)
  const candidates: string[] = []
  for (const systemPath of info.keys()) {
    const match = /system_(\d+)\.xml$/.exec(systemPath)
    if (match === null) continue
    candidates.push(`${model}/${hostPath(match[1] ?? '')}`)
  }
  const candj = candidates.length > 0 ? `{${candidates.map(mstr).join(',')}}` : '{}'
  const cell = doublePercent ? '%%' : '%'
  return `${cell} tools/probe_001_9.m — 001:9 宿主性核验（SKILL-LAY-001 适用边界；gen 生成）\n`
    + `${cell} 判定：SFBlockType=Chart/SF（Stateflow 宿主）（SFBlockType &isin; {Chart, SF}）`
    + '→ 数据层包装画布（取消执行，标"无可见优化对象"）；\n'
    + `${cell}      否则真实画布（可优化对象）。结论人工写回 tools/bcm_layout.py 的 LAYOUT_UNITS 说明。\n`
    + `mdl = ${mstr(model)};\n`
    + `load_system(fullfile(${mstr(workdir)}, [mdl '.slx']));\n`
    + `cands = ${candj};\n`
    + 'for i = 1:numel(cands)\n'
    + '    p = cands{i};\n'
    + "    try, sfbt = char(get_param(p, 'SFBlockType')); catch, sfbt = ''; end\n"
    + '    try\n'
    + "        inner = find_system(p, 'SearchDepth', 1, 'LookUnderMasks', 'all', "
    + "'FollowLinks', 'on', 'IncludeCommented', 'on', 'Type', 'block');\n"
    + '        inner = setdiff(inner, {p});\n'
    + "    catch, inner = {'<err>'}; end\n"
    + "    ishost = any(strcmpi(sfbt, {'Chart', 'SF'}));\n"
    + '    if ishost\n'
    + "        fprintf('[001:9] %s -> 包装画布(数据层・取消执行) [SFBlockType=%s]\\n', p, sfbt);\n"
    + '    else\n'
    + "        fprintf('[001:9] %s -> 真实画布(可优化) [SFBlockType=%s inner=%d]\\n', p, sfbt, numel(inner));\n"
    + '    end\n'
    + 'end\n'
    + 'bdclose all;\n'
}

/**
 * Render `tools/proj_smoke.m` skeleton text.
 * @param _model - model name.
 * @param workdir - absolute workbench root.
 * @param doublePercent - whether escaped cell separators render as `%%`.
 * @returns MATLAB source text.
 */
export function genProjSmoke(_model: string, workdir: string, doublePercent = false): string {
  const cell = doublePercent ? '%%' : '%'
  const sd = join(workdir, '.claude', 'skills', 'slx-layout-optimizer', 'scripts')
  return `${cell} tools/proj_smoke.m — junction 工程根语义冒烟（gen 生成；无模型加载，可不加锁）\n`
    + `sd = ${mstr(sd)};\n`
    + 'addpath(sd);\n'
    + "v = which('verify_layout.m');\n"
    + 'if ~isempty(v) && strncmp(v, sd, numel(sd))\n'
    + "    fprintf('[SMOKE] OK: 经工作台 junction 路径解析: %s\\n', v);\n"
    + 'else\n'
    + "    fprintf('[SMOKE] FAIL: which 解析为 %s（预期前缀 %s）——MATLAB 可能规范化了 junction，"
    + "该工作台需回退 skill 实体副本\\n', v, sd);\n"
    + 'end\n'
}

/** Model-facing description of the layout skeleton generator. */
export const description = 'Generate the model workbench tools/ skeleton files and Stateflow chart geometry '
  + 'skeletons from a .slx model.'

/** Operation parameters mirroring the original `gen_layout_units.py` CLI flags. */
export const parameters = {
  model: {
    type: 'string',
    description: 'Model name (= workbench directory name).',
  },
  workdir: {
    type: 'string',
    description: 'Workbench root (default <cwd>/<model>).',
  },
  all: {
    type: 'boolean',
    description: 'Process all workbench subdirectories containing <name>/<name>.slx.',
  },
  dryRun: {
    type: 'boolean',
    description: 'Print planned outputs without writing.',
  },
  force: {
    type: 'boolean',
    description: 'Overwrite existing skeleton files.',
  },
  genChars: {
    type: 'boolean',
    description: 'Generate Stateflow geometry skeletons (default true).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Shared implementation for the two layout-units CLI variants.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @param doublePercent - render escaped cell separators as `%%` (plan-from-arch variant).
 * @returns exit code, printed lines, and status data.
 */
export async function runLayoutUnits(
  args: Args,
  ctx: ScriptContext,
  doublePercent: boolean,
): Promise<ScriptResult> {
  const lines: string[] = []
  let models: string[]
  if (args.all) {
    const base = resolve(ctx.cwd, args.workdir ?? '.')
    models = listDir(base).filter((name) => {
      const full = join(base, name)
      return isDir(full) && existsSync(join(full, `${name}.slx`))
    })
  } else if (args.model) {
    models = [args.model]
  } else {
    models = []
  }
  if (models.length === 0) {
    return {
      exitCode: 2,
      output: '无模型可处理（--model=<名> 或 --all，工作台须含 <模型>/<模型>.slx）',
    }
  }
  const genChars = args.genChars ?? true
  for (const model of models) {
    const wd = resolve(ctx.cwd, args.workdir ?? model)
    const slx = join(wd, `${model}.slx`)
    if (!existsSync(slx)) return { exitCode: 2, output: `模型缺失: ${slx}` }
    let parsed: LayoutArchiveInfo
    try {
      parsed = zipParse(slx)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { exitCode: 2, output: `模型解析失败: ${message}` }
    }
    const info = parsed.systems
    const charts = parsed.charts
    if (!info.has(ROOT_XML)) {
      return { exitCode: 2, output: `异常：${slx} 无 system_root.xml` }
    }
    const root = info.get(ROOT_XML)
    if (root === undefined) return { exitCode: 2, output: `异常：${slx} 无 system_root.xml` }
    const baseline = join(wd, 'temp', `${model}_baseline.slx`)
    if (!existsSync(baseline)) {
      return { exitCode: 2, output: `ERROR: 基线缺失 ${baseline}（应先在初始化时复制）` }
    }
    if (root.inports.length !== root.intypes.length) {
      return { exitCode: 2, output: "AssertionError: len(root['inports']) != len(root['intypes'])" }
    }
    const files: Array<[string, string]> = [
      [join(wd, 'tools', 'bcm_layout.py'), genBcmLayout(model, info, charts, wd)],
      [join(wd, 'tools', 'verify_config.m'), genVerifyConfig(model, info, wd, doublePercent)],
      [join(wd, 'tools', 'probe_001_9.m'), genProbe0019(model, info, wd, doublePercent)],
      [join(wd, 'tools', 'proj_smoke.m'), genProjSmoke(model, wd, doublePercent)],
    ]
    if (args.dryRun) {
      lines.push(`== ${model}（dry-run）`)
      for (const [path] of files) {
        lines.push(`  产出: ${relative(ctx.cwd, path)}`)
      }
      lines.push(`  inWaves(${root.inports.length}): ${root.inports.join(', ')}`)
      continue
    }
    for (const [path, text] of files) {
      if (existsSync(path) && !(args.force ?? false)) {
        lines.push(`已存在（--force 覆写）: ${path}`)
        continue
      }
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, text, 'utf8')
      lines.push(`生成: ${relative(ctx.cwd, path)}`)
    }
    if (genChars) {
      for (const chart of charts) {
        const chartNumber = /chart_(\d+)\.xml$/.exec(chart)?.[1] ?? ''
        const out = join(wd, 'tools', `_${chartNumber}_chars.py`)
        if (existsSync(out) && !(args.force ?? false)) {
          lines.push(`骨架已存在(--force 覆写): ${relative(ctx.cwd, out)}`)
          continue
        }
        const childCtx: ScriptContext = ctx.signal !== undefined
          ? { cwd: ctx.cwd, signal: ctx.signal }
          : { cwd: ctx.cwd }
        const result = await runGenChartUnits({ slx, chart, out }, childCtx)
        if (result.exitCode !== 0) {
          lines.push(`WARN: 骨架生成失败 ${chart}: ${result.output.slice(-300)}`)
        }
      }
    }
  }
  return { exitCode: 0, output: lines.join('\n'), data: { models } }
}

/**
 * Run the layout skeleton generator CLI.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed lines, and status data.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  return runLayoutUnits(args, ctx, false)
}
