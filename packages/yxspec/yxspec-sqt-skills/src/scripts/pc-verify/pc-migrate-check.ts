/**
 * Static migration/onboarding readiness check for the six PC verification groups.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/pc-verify/pc-migrate-check
 */

import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  parseYamlSimple,
  SchemaError,
  validateWithStdlib,
} from './check-params-compat.ts'
import {
  findProjectRoot as sharedFindProjectRoot,
  isDir,
  isFile,
  isRecord,
  pyJsonDumps,
  pyStr,
  pyTruthy,
  resolveFrom,
} from './pc-verify-shared.ts'

/** One migration check result row. */
export interface CheckItem {
  /** Verification group (`cfg`, `env`, `G0`–`G3`, `U`, `V`). */
  group: string
  /** Checked item name. */
  item: string
  /** Status: `ok`, `miss`, `warn`, or `info`. */
  status: 'ok' | 'miss' | 'warn' | 'info'
  /** Optional detail text. */
  detail: string
}

/** Resolve a params relative path; an empty value yields an `<unset>` placeholder. */
function resolveParamPath(root: string, relative: string): string {
  return relative ? resolve(root, relative) : join(root, '<unset>')
}

/** Read a manifest-like string field, defaulting to an empty string. */
function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/**
 * Run all static migration checks against a project root.
 * @param root - Project root directory.
 * @returns Ordered check result rows.
 */
export function runChecks(root: string): CheckItem[] {
  const out: CheckItem[] = []
  const add = (
    group: string,
    item: string,
    status: CheckItem['status'],
    detail = '',
  ): void => {
    out.push({ group, item, status, detail })
  }

  const yamlPath = join(root, 'project', 'params.yaml')
  if (!isFile(yamlPath)) {
    add('cfg', 'params.yaml', 'miss', yamlPath)
    return out
  }
  add('cfg', 'params.yaml', 'ok', yamlPath)

  let cfg: Record<string, unknown>
  try {
    cfg = parseYamlSimple(yamlPath)
  } catch (error) {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    add('cfg', 'YAML 解析', 'miss', message)
    return out
  }

  const errors: Array<SchemaError | string> = [...validateWithStdlib(cfg)]
  const pcSim = isRecord(cfg.pc_sim) ? cfg.pc_sim : {}
  const verifyScope = isRecord(pcSim.verify_scope) ? pcSim.verify_scope : {}
  if (!pyTruthy(verifyScope.dirs)) errors.push('pc_sim/verify_scope/dirs 必填缺失')
  const pos = isRecord(cfg.pc_pos_gate) ? cfg.pc_pos_gate : {}
  if (pyTruthy(pos.enabled) && !pyTruthy(pos.screens)) {
    errors.push('pc_pos_gate/screens enabled=true 时必填')
  }
  add(
    'cfg',
    'schema 校验',
    errors.length === 0 ? 'ok' : 'miss',
    errors.length === 0
      ? `${yamlPath} 合法`
      : errors.map(error => (typeof error === 'string' ? error : error.toString())).join('; '),
  )

  const pcEnv = isRecord(cfg.pc_env) ? cfg.pc_env : {}
  const pcVisual = isRecord(cfg.pc_visual) ? cfg.pc_visual : {}

  if (pyTruthy(pcEnv.pull_specs) && Array.isArray(pcEnv.pull_specs)) {
    add('env', 'pc_env.pull_specs', 'ok', `${pcEnv.pull_specs.length} 项拉取物已声明`)
  } else {
    add(
      'env',
      'pc_env.pull_specs',
      'warn',
      '未声明 → pc-env 走 legacy 布局回退清单，新项目必须按自身 PC twins 布局声明',
    )
  }

  for (const key of ['exe_name', 'search_dirs', 'target', 'build_dir']) {
    if (!pyTruthy(pcSim[key])) {
      add('G0', `pc_sim.${key}`, 'miss', '4 必改字段之一缺失（init_pc_verify.sh 生成后需填实）')
    } else {
      add('G0', `pc_sim.${key}`, 'ok')
    }
  }
  const platformDir = stringValue(pcSim.platform_dir)
  if (platformDir) {
    const pd = resolveParamPath(root, platformDir)
    if (isDir(pd)) {
      add('G0', `platform_dir(${platformDir})`, 'ok', pd)
      const buildEntries = ['CMakeLists.txt', 'Makefile'].filter(name => isFile(join(pd, name)))
      add(
        'G0',
        '构建入口',
        buildEntries.length > 0 ? 'ok' : 'miss',
        buildEntries.length > 0
          ? `${pd} 下 ${buildEntries.join('/')}`
          : `${pd} 下无 CMakeLists.txt / Makefile（params.pc_sim.target 指向的构建入口）`,
      )
    } else {
      add('G0', `platform_dir(${platformDir})`, 'miss', `目录不存在: ${pd}`)
    }
  } else {
    const projectCfg = isRecord(cfg.project) ? cfg.project : {}
    const anchor = stringValue(projectCfg.root_anchor)
    if (!anchor) {
      add('G0', 'root_anchor', 'miss', 'project.root_anchor 与 pc_sim.platform_dir 均未声明')
    } else {
      const ap = resolveParamPath(root, anchor)
      const ok = isDir(ap)
      add('G0', `root_anchor(${anchor})`, ok ? 'ok' : 'miss', ok ? 'ok' : `目录不存在: ${ap}`)
    }
  }

  const kwCandidates: string[] = [join(root, 'project', 'tasks', 'coding-verify-pc', 'g1_keywords.txt')]
  const tasksDir = join(root, 'project', 'tasks')
  if (isDir(tasksDir)) {
    let names: string[] = []
    try {
      names = readdirSync(tasksDir)
    } catch (_error) {
      names = []
    }
    for (const name of names.filter(item => item.startsWith('coding-')).sort()) {
      const candidate = join(tasksDir, name, 'verify-pc', 'g1_keywords.txt')
      if (isFile(candidate)) kwCandidates.push(candidate)
    }
  }
  let kwHit: string | null = null
  for (const candidate of kwCandidates) {
    if (!isFile(candidate)) continue
    try {
      if (readFileSync(candidate, 'utf8').trim().length > 0) {
        kwHit = candidate
        break
      }
    } catch (_error) {
      // Unreadable keyword candidates are ignored, matching the original probe.
    }
  }
  if (kwHit !== null) add('G1', 'g1_keywords.txt', 'ok', kwHit)
  else {
    add(
      'G1',
      'g1_keywords.txt',
      'info',
      '未找到非空关键词文件——正常：由 verify plan 阶段派生（勿手抄其它项目日志行）',
    )
  }

  if (pyTruthy(pos.enabled)) {
    const screens = Array.isArray(pos.screens) ? pos.screens : []
    const specsDir = resolveParamPath(root, stringValue(pos.specs_dir))
    if (screens.length > 0) {
      add('U', 'screens 声明', 'ok', `${screens.length} 屏`)
      for (const screen of screens) {
        const sp = join(specsDir, `${pyStr(screen)}.json`)
        const exists = isFile(sp)
        add(
          'U',
          `spec ${pyStr(screen)}`,
          exists ? 'ok' : 'miss',
          exists ? 'ok' : `缺 ${sp}（须源于 UI/UE 设计坐标，sim-contract §2.1）`,
        )
      }
    } else {
      add('U', 'screens 声明', 'miss', 'enabled=true 但 screens 为空')
    }
    const adapter = resolveParamPath(root, stringValue(pos.adapter))
    const adapterOk = isFile(adapter)
    add(
      'U',
      'adapter',
      adapterOk ? 'ok' : 'miss',
      adapterOk ? 'ok' : `缺 ${adapter}（项目侧须实现 autotune_* 接口）`,
    )
    const recipe = join(
      resolveParamPath(root, platformDir || 'pc_sim'),
      'scripts',
      'ui_autotune_screens.yaml',
    )
    const recipeOk = isFile(recipe)
    add(
      'U',
      '渲染配方',
      recipeOk ? 'ok' : 'warn',
      recipeOk ? 'ok' : `未见 ${recipe}（逐屏 env+steps 序列）`,
    )
    const fixmaps = resolveParamPath(root, 'project/posgate/fixmaps')
    const fixmapsOk = isDir(fixmaps)
    add(
      'U',
      'fixmaps 目录',
      fixmapsOk ? 'ok' : 'warn',
      fixmapsOk ? 'ok' : '缺 project/posgate/fixmaps/（SHIFTED 自动修复时才需要）',
    )
  } else {
    add('U', 'pc_pos_gate.enabled', 'info', 'false/缺省 → U 组跳过（G2/G3/V 不受其前置门控）')
  }

  const suites = isRecord(pcSim.func_suites) ? pcSim.func_suites : {}
  const pdRoot = platformDir ? resolveParamPath(root, platformDir) : root
  for (const [mode, group] of [['smoke', 'G2'], ['inject_assert', 'G3']] as const) {
    const suiteRaw = suites[mode]
    const sc = isRecord(suiteRaw) ? suiteRaw : {}
    const enabled = ['true', 'yes', '1'].includes(pyStr(sc.enabled ?? 'false').toLowerCase())
    if (enabled) {
      add(group, 'enabled', 'ok')
      add(
        group,
        'sim 侧协议',
        'info',
        'SIM_SMOKE/SIM_INJECT_ASSERT 环境变量 + 退出码 + JSON 行输出为运行时契约，'
          + '静态探测无法验证——按 sim-contract.md §1 实现后逐组实跑',
      )
      if (group === 'G3') {
        const sf = stringValue(sc.spec_file)
        const sfp = resolveParamPath(pdRoot, sf)
        const exists = isFile(sfp)
        add(
          'G3',
          `spec_file(${sf})`,
          exists ? 'ok' : 'miss',
          exists ? 'ok' : `缺 ${sfp}（相对 platform_dir）`,
        )
      }
    } else {
      add(group, 'enabled', 'info', 'false/缺省 → 跳过（报告标 n/a）')
    }
  }

  const visualEnabled = ['true', 'yes', '1'].includes(pyStr(pcVisual.enabled ?? 'false').toLowerCase())
  if (visualEnabled) {
    add('V', 'enabled', 'ok')
    const specCfg = isRecord(pcVisual.spec) ? pcVisual.spec : {}
    const specFiles = Array.isArray(specCfg.files) ? specCfg.files : []
    if (specFiles.length === 0) {
      add('V', 'pc_visual.spec.files', 'miss', 'enabled=true 但未声明 spec 文件')
    }
    for (const sf of specFiles) {
      const sfp = resolveParamPath(root, pyStr(sf))
      const exists = isFile(sfp)
      add(
        'V',
        `spec ${pyStr(sf)}`,
        exists ? 'ok' : 'miss',
        exists ? 'ok' : `缺 ${sfp}（bbox 从 posgate 派生，色值按设计补 expect）`,
      )
    }
    const themes = Array.isArray(pcVisual.themes) && pcVisual.themes.length > 0 ? pcVisual.themes : ['default']
    add('V', 'themes 声明', 'ok', `${themes.length} 主题：${themes.map(item => pyStr(item)).join(', ')}`)
    const bdir = resolveParamPath(root, stringValue(pcVisual.baseline_dir))
    const manifest = join(bdir, 'baseline_manifest.json')
    if (isFile(manifest)) {
      add('V', 'baseline manifest', 'ok', manifest)
    } else {
      add(
        'V',
        'baseline',
        'info',
        '无冻结基线（新项目预期 NO_BASELINE）→ 功能链全绿后走「绿灯自冻结」SOP：'
          + 'cp 快照入 baseline_dir + --refresh-manifest-sha（pc-verify SKILL §6）',
      )
    }
    if (platformDir) {
      const snap = join(
        resolveParamPath(root, platformDir),
        stringValue(pcVisual.snapshot_dir),
      )
      add(
        'V',
        'snapshot_dir',
        'info',
        `${snap}（由 pc_snapshot_run.py 现产；Windows 主机须 --wsl <发行版>）`,
      )
    }
  } else {
    add('V', 'pc_visual.enabled', 'info', 'false/缺省 → 跳过（报告标 n/a）')
  }

  return out
}

/** Model-facing description of the migration checker. */
export const description = 'Statically check pc-verify onboarding readiness: params schema plus '
  + 'per-group prerequisite files, reporting missing items as JSON or grouped text.'

/** Operation parameters mirroring the original `pc_migrate_check.py` CLI flags. */
export const parameters = {
  projectRoot: {
    type: 'string',
    description: 'Project root; defaults to the nearest ancestor containing project/.',
  },
  json: {
    type: 'boolean',
    description: 'Emit the JSON report consumed by orchestrators.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the migration readiness checks through the skill tool contract.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, report text, and structured check rows.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const root = args.projectRoot
    ? resolveFrom(ctx.cwd, args.projectRoot)
    : sharedFindProjectRoot(ctx.cwd, 6)
  const results = runChecks(root)
  const miss = results.filter(item => item.status === 'miss')
  const warn = results.filter(item => item.status === 'warn')

  if (args.json) {
    const payload = {
      project_root: root,
      summary: {
        ok: results.filter(item => item.status === 'ok').length,
        miss: miss.length,
        warn: warn.length,
        info: results.filter(item => item.status === 'info').length,
      },
      checks: results,
    }
    return {
      exitCode: miss.length > 0 ? 1 : 0,
      output: pyJsonDumps(payload, { ensureAscii: false, indent: 2 }),
      data: payload,
    }
  }

  const icons: Record<CheckItem['status'], string> = {
    ok: '✓',
    miss: '✗',
    warn: '⚠',
    info: 'ℹ',
  }
  const lines: string[] = []
  let currentGroup: string | null = null
  for (const item of results) {
    if (item.group !== currentGroup) {
      currentGroup = item.group
      lines.push(`\n[${item.group}]`)
    }
    let line = `  ${icons[item.status]} ${item.item}`
    if (item.detail) line += ` — ${item.detail}`
    lines.push(line)
  }
  const okCount = results.filter(item => item.status === 'ok').length
  const infoCount = results.filter(item => item.status === 'info').length
  lines.push(`\n[pc_migrate_check] ${root}`)
  lines.push(`  ok=${okCount} miss=${miss.length} warn=${warn.length} info=${infoCount}`)
  if (miss.length > 0) {
    lines.push('  结论：存在缺项（上述 ✗）；补齐后重跑本命令，再按 sim-contract.md §5 逐组实跑')
    return { exitCode: 1, output: lines.join('\n'), data: { project_root: root, checks: results } }
  }
  lines.push('  结论：静态前置物齐备；sim 侧协议正确性需逐组实跑验证（G0 → G1/S1 → U → G2 → G3 → V）')
  return { exitCode: 0, output: lines.join('\n'), data: { project_root: root, checks: results } }
}
