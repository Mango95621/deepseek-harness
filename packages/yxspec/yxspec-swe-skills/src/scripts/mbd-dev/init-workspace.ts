/**
 * Initialize one model layout-optimization workbench: tools/temp directories,
 * `.claude` skill host (copy or junction), model/baseline copies, generated
 * tools skeleton, and engine version check.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/mbd-dev/init-workspace
 */

import { execFileSync } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { isDir, isFile, pyStr } from './cli-io.ts'
import { runLayoutUnits } from './gen-layout-units.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

const BS = String.fromCharCode(92)

/** Options shared by both init-workspace variants. */
export interface InitWorkspaceOptions {
  /** Model name (= workbench directory name). */
  model: string
  /** Source directory containing the `.slx` (default .). */
  srcDir?: string
  /** Workbench root (default <srcDir>/<model>_layout_optimizer). */
  base?: string
  /** Skill host `.claude` directory (default <srcDir>/.claude). */
  skillSrc?: string
  /** Share `.claude` via a Windows junction instead of copying. */
  junction?: boolean
  /** Print planned actions without running them. */
  dryRun?: boolean
  /** Plan-from-arch variant: copy the whole `.claude` host. */
  fullClaude?: boolean
  /** Plan-from-arch variant: include the skill's assets directory. */
  withAssets?: boolean
}

/** Model-facing description of the workbench initializer. */
export const description = 'Initialize a single-model layout optimization workbench (directories, skill host, '
  + 'model copies, tools skeleton, and engine version check).'

/** Operation parameters mirroring the original `init_workspace.py` CLI flags. */
export const parameters = {
  model: {
    type: 'string',
    required: true,
    description: 'Model name (= workbench directory name).',
  },
  srcDir: {
    type: 'string',
    description: 'Directory containing the source .slx (default .).',
  },
  base: {
    type: 'string',
    description: 'Workbench root (default <src-dir>/<model>_layout_optimizer).',
  },
  skillSrc: {
    type: 'string',
    description: 'Skill host .claude directory (default <src-dir>/.claude).',
  },
  junction: {
    type: 'boolean',
    description: 'Junction-share .claude (only for trials without MATLAB steps).',
  },
  dryRun: {
    type: 'boolean',
    description: 'Print planned actions without executing them.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Script lines printed after successful workbench initialization. */
function executionScriptLines(model: string, ws: string): string[] {
  return [
    '---- 后续执行剧本（每工作台一份，流程见 docs/MULTI-PROJECT-CONCURRENCY-A.md §执行剧本）----',
    '1. 冒烟:           mcp__matlab__run_matlab_file(tools/proj_smoke.m)        '
      + '# junction 语义检测（实体副本应 OK）',
    '2. 001:9 核验(锁): verify_lock.py acquire → tools/probe_001_9.m → release; '
      + '结论写回 bcm_layout.py 的 LAYOUT_UNITS 说明',
    '3. 逐单元执行:     slx_layout.py <src> <dst> --config=tools/bcm_layout.py --only=<key> '
      + '[--no-ports|--ports]',
    '                   # 每次执行后 SHA256(src)≠SHA256(dst) 生效自检；stdout 须 [LAYOUT] VERIFY PASS',
    '4. 整包验证(锁):   verify_layout.m（端口实测→ports.json→计数→仿真 maxdiff=0→状态文本）; '
      + '第2轮 --ports=tools/ports.json 收敛',
    `5. 交付闸门(锁):   audit_model(${ws}${BS}${model}_layout.slx, `
      + `${ws}${BS}temp${BS}${model}_baseline.slx)  r.pass==true 才交付`,
    '6. 报告:           agent §6 分层执行报告（Simulink 层=MATLAB 实测为准；Stateflow 层=verify_charts 为准）',
    '注意: 001:9 标注后不要再跑 gen_layout_units.py --force（R9：会覆盖人工标注）',
  ]
}

/**
 * Shared workbench initialization implementation.
 * @param args - model/options.
 * @param ctx - workspace root and cancellation.
 * @param planVariant - enable plan-from-arch scoped-copy/self-host behavior.
 * @returns exit code, printed lines, and status data.
 */
export async function runInitWorkspace(
  args: InitWorkspaceOptions,
  ctx: ScriptContext,
  planVariant: boolean,
): Promise<ScriptResult> {
  const m = args.model
  const lines: string[] = []
  const src = resolve(ctx.cwd, args.srcDir ?? '.')
  const ws = resolve(ctx.cwd, args.base ?? join(src, `${m}_layout_optimizer`))
  let claudeSrc: string | null = resolve(
    ctx.cwd,
    args.skillSrc ?? join(src, '.claude'),
  )
  const slxSrc = join(src, `${m}.slx`)
  let skillDir = join(claudeSrc, 'skills', 'slx-layout-optimizer')

  if (planVariant) {
    const scriptDir = dirname(fileURLToPath(import.meta.url))
    const stageSelf = dirname(scriptDir)
    const selfHosted = basename(stageSelf) === 'slx-layout-optimizer'
      && isFile(join(stageSelf, 'scripts', 'verify_layout.m'))
    if (!args.skillSrc && !isDir(skillDir) && selfHosted) {
      skillDir = stageSelf
      claudeSrc = null
    }
  }

  const checks: Array<[string, string]> = [[slxSrc, '源模型缺失']]
  if (claudeSrc !== null) {
    checks.push([join(claudeSrc, 'agents'), '技能宿主缺失'])
    checks.push([join(claudeSrc, 'skills'), '技能宿主缺失'])
  }
  for (const [path, why] of checks) {
    if (!existsSync(path)) {
      lines.push(`ERROR: ${path}（${why}）`)
      if (planVariant && claudeSrc !== null && path.startsWith(claudeSrc) && !args.skillSrc) {
        lines.push(
          `       当前技能宿主按 <--src-dir>/.claude 推导（${claudeSrc}）；`
          + '源目录不在框架仓内时请显式传 --skill-src <框架 .claude 路径>。',
        )
      }
      return { exitCode: 2, output: lines.join('\n') }
    }
  }
  if (!isDir(skillDir)) {
    lines.push(`注意: 技能宿主内无 slx-layout-optimizer（${skillDir}）`)
    return { exitCode: 2, output: lines.join('\n') }
  }

  const dryRun = args.dryRun ?? false
  const act = async (desc: string, fn: () => void | Promise<void>): Promise<void> => {
    if (dryRun) {
      lines.push(`[dry] ${desc}`)
      return
    }
    await fn()
    lines.push(`OK: ${desc}`)
  }

  const dstClaude = join(ws, '.claude')
  const dstSkill = join(dstClaude, 'skills', 'slx-layout-optimizer')
  const copyScoped = (): void => {
    mkdirSync(join(dstClaude, 'skills'), { recursive: true })
    const withAssets = args.withAssets ?? false
    cpSync(skillDir, dstSkill, {
      recursive: true,
      filter: source => withAssets || basename(source) !== 'assets',
    })
  }
  try {
    await act(`mkdir ${ws}${BS}tools + ${ws}${BS}temp`, () => {
      mkdirSync(join(ws, 'tools'), { recursive: true })
      mkdirSync(join(ws, 'temp'), { recursive: true })
    })
    if (args.junction) {
      await act(`junction ${ws}${BS}.claude -> ${pyStr(claudeSrc)}`, () => {
        const command = `New-Item -ItemType Junction -Path "${ws}${BS}.claude" `
          + `-Target "${pyStr(claudeSrc)}" | Out-Null`
        execFileSync('powershell', ['-NoProfile', '-Command', command], { stdio: 'inherit' })
      })
    } else if (planVariant && args.fullClaude) {
      await act(`复制整个 .claude -> ${ws}${BS}.claude（实体·全量，逃生舱）`, () => {
        if (claudeSrc === null) throw new Error('自托管模式下无完整 .claude 宿主可复制')
        cpSync(claudeSrc, dstClaude, { recursive: true })
      })
    } else if (planVariant) {
      await act(
        `复制 skills/slx-layout-optimizer -> ${dstClaude}${BS}skills${BS}（实体·收窄，默认）`,
        copyScoped,
      )
    } else {
      await act(`复制 .claude -> ${ws}${BS}.claude（实体，推荐）`, () => {
        if (claudeSrc === null) throw new Error('自托管模式下无完整 .claude 宿主可复制')
        cpSync(claudeSrc, dstClaude, { recursive: true })
      })
    }
    await act(`复制 ${slxSrc} -> ${ws}${BS}${m}.slx`, () => {
      copyFileSync(slxSrc, join(ws, `${m}.slx`))
    })
    await act(`复制基线 ${slxSrc} -> ${ws}${BS}temp${BS}${m}_baseline.slx`, () => {
      copyFileSync(slxSrc, join(ws, 'temp', `${m}_baseline.slx`))
    })
    await act(`gen_layout_units.py --model ${m}（tools/ 四件 + 图表骨架）`, async () => {
      const childCtx: ScriptContext = ctx.signal !== undefined
        ? { cwd: ctx.cwd, signal: ctx.signal }
        : { cwd: ctx.cwd }
      const result = await runLayoutUnits({ model: m, workdir: ws }, childCtx, false)
      if (result.exitCode !== 0) throw new Error(result.output)
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    lines.push(message)
    return { exitCode: 1, output: lines.join('\n'), data: { ws, model: m } }
  }

  if (!dryRun) {
    const vl = join(ws, '.claude', 'skills', 'slx-layout-optimizer', 'scripts', 'verify_layout.m')
    try {
      const sourceText = readFileSync(vl, 'utf8')
      if (!sourceText.includes('c = subs(ci)')) {
        lines.push(
          'WARN: 工作台 verify_layout.m 非最新（card_pitch 修复缺失）——用 robocopy 从宿主同步:',
        )
      } else {
        lines.push('OK: 引擎最新（card_pitch 修复在位）')
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      lines.push(message)
      return { exitCode: 1, output: lines.join('\n'), data: { ws, model: m } }
    }
  }
  lines.push(...executionScriptLines(m, ws))
  return { exitCode: 0, output: lines.join('\n'), data: { ws, model: m } }
}

/**
 * Run the workbench initializer CLI.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed lines, and status data.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  return runInitWorkspace(args, ctx, false)
}
