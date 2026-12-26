/**
 * profile strategy runner: line-oriented devices.yaml parsing, behave.ini
 * userdata fallback, env mapping, and mode/selector mutual-exclusion checks.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-auto-test/profile-yaml-lite-profile
 */

import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  formatStamp,
  isDirectory,
  isFile,
  isRecord,
  prettyJson,
  pyPosix,
  pyRepr,
  pyStr,
  pyTruthy,
  readTextSig,
  recordOrEmpty,
  splitLines,
  valueOr,
  writeJsonFile,
  SHARED_KEY_PARAMETER_SCHEMAS,
} from './common.ts'
import type { JsonObject } from './common.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

const MODES = ['single', 'parallel', 'soak'] as const

/** Whether text names one of the three supported round modes. */
function isMode(value: string): value is (typeof MODES)[number] {
  return (MODES as readonly string[]).includes(value)
}

/** Model-facing description of the profile parsing and normalization operation. */
export const description = 'Parse devices.yaml / behave.ini profiles, resolve device and env overrides, '
  + 'validate selector/mode exclusivity, and write run-scope.json with env mappings and active modes.'

/** Operation parameters mirroring the original `profile_yaml_lite_profile.py` CLI flags. */
export const parameters = {
  autoTestRoot: {
    type: 'string',
    required: true,
    description: 'auto_test project root directory.',
  },
  devicesYaml: {
    type: 'string',
    required: true,
    description: 'Device profile registry path.',
  },
  behaveIni: {
    type: 'string',
    required: true,
    description: 'behave.ini path providing userdata fallback defaults.',
  },
  serversYaml: {
    type: 'string',
    required: true,
    description: 'Parallel-mode bench registry path checked for existence.',
  },
  soakConfig: {
    type: 'string',
    required: true,
    description: 'Soak-mode config path checked for existence.',
  },
  envMap: {
    type: 'string',
    required: true,
    description: 'Comma-separated env mapping entries in field:VAR form.',
  },
  mcpEnvPrefix: {
    type: 'string',
    required: true,
    description: 'Prefix for exported MCP_* environment variables.',
  },
  selectorKeys: {
    type: 'string',
    required: true,
    description: 'Comma-separated selector key names.',
  },
  modeKey: {
    type: 'string',
    default: 'mode',
    description: 'Argument key for the round mode.',
  },
  ...SHARED_KEY_PARAMETER_SCHEMAS,
  retestTcKey: {
    type: 'string',
    default: 'retest_tc',
    description: 'Argument key for --retest-tc.',
  },
  noDefectReportKey: {
    type: 'string',
    default: 'no_defect_report',
    description: 'Argument key for --no-defect-report.',
  },
  noCommitKey: {
    type: 'string',
    default: 'no_commit',
    description: 'Argument key for --no-commit.',
  },
  arg: {
    type: 'array',
    items: { type: 'string' },
    description: 'Repeatable K=V round arguments.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Status JSON output path (run-scope.json).',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** One parsed profile block from devices.yaml. */
export type DeviceProfile = JsonObject

/**
 * Parse devices.yaml with the original line-oriented grammar.
 * @param text - devices.yaml text.
 * @returns parsed profiles and parse error lines.
 */
export function parseDevicesYaml(text: string): [Record<string, DeviceProfile>, string[]] {
  const profiles: Record<string, DeviceProfile> = {}
  const errors: string[] = []
  let cur: string | null = null
  let inPorts = false
  let lineNo = 0
  for (const raw of splitLines(text)) {
    lineNo += 1
    const line = raw.trimEnd()
    if (line.trim().length === 0 || line.trim().startsWith('#')) continue
    const indent = /^ */.exec(line)?.[0].length ?? 0
    const match = /^([A-Za-z0-9_.-]+):\s*(.*)$/.exec(line.trim())
    if (match === null) {
      errors.push(`devices.yaml:${lineNo} 无法解析的行: ${pyRepr(line.trim())}`)
      continue
    }
    const key = match[1] ?? ''
    const value = (match[2] ?? '').trim()
    if (indent === 0) {
      cur = key
      profiles[cur] = {}
      inPorts = false
    } else if (indent === 2 && cur !== null) {
      const profile = profiles[cur] ?? {}
      if (key === 'mcp_ports' && value.length === 0) {
        profile['mcp_ports'] = {}
        inPorts = true
      } else {
        profile[key] = value
        inPorts = false
      }
    } else if (indent === 4 && cur !== null && inPorts) {
      const profile = profiles[cur] ?? {}
      const ports = recordOrEmpty(profile['mcp_ports'])
      ports[key] = value
      profile['mcp_ports'] = ports
    } else {
      errors.push(`devices.yaml:${lineNo} 不支持的缩进层级（${indent} 空格）: ${pyRepr(line.trim())}`)
    }
  }
  return [profiles, errors]
}

/**
 * Parse behave.ini [behave.userdata] flat keys.
 * @param text - behave.ini text.
 * @returns parsed key/value map.
 */
export function parseBehaveIni(text: string): JsonObject {
  const vals: JsonObject = {}
  let inUserdata = false
  for (const raw of splitLines(text)) {
    const s = raw.trim()
    if (s.startsWith('[') && s.endsWith(']')) {
      inUserdata = s.toLowerCase() === '[behave.userdata]'
      continue
    }
    if (!inUserdata || s.length === 0 || s.startsWith('#') || (!s.includes(';') && !s.includes('='))) continue
    if (s.includes('=')) {
      const index = s.indexOf('=')
      const key = s.slice(0, index)
      const value = s.slice(index + 1)
      vals[key.trim()] = value.trim()
    }
  }
  return vals
}

/** Append a field name to stats.override_fields. */
function appendOverride(stats: JsonObject, field: string): void {
  const raw = stats['override_fields']
  const existing: unknown[] = Array.isArray(raw) ? raw : []
  stats['override_fields'] = [...existing, field]
}

/**
 * Run profile resolution and mode normalization.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON result, and structured data.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const issues: string[] = []
  const warnings: string[] = []
  const stats: JsonObject = {}
  const envMap = args.envMap.split(',').map(item => item.trim()).filter(item => item.length > 0)
  const selectorKeys = args.selectorKeys.split(',').map(item => item.trim()).filter(item => item.length > 0)
  const modeKey = args.modeKey ?? 'mode'
  const deviceKey = args.deviceKey ?? 'device'
  const imeiKey = args.imeiKey ?? 'imei'
  const mcpBaseKey = args.mcpBaseKey ?? 'mcp_base'
  const relayKey = args.relayKey ?? 'relay_host'
  const retestTcKey = args.retestTcKey ?? 'retest_tc'
  const noDefectReportKey = args.noDefectReportKey ?? 'no_defect_report'
  const noCommitKey = args.noCommitKey ?? 'no_commit'

  const params: Record<string, string> = {}
  for (const pair of args.arg ?? []) {
    const index = pair.indexOf('=')
    if (index < 0) {
      issues.push(`入参格式非法（须 键=值）: ${pyRepr(pair)}`)
      continue
    }
    const key = pair.slice(0, index).trim()
    const value = pair.slice(index + 1).trim()
    params[key] = value
  }
  const rawMode = params[modeKey]
  const modeText = (typeof rawMode === 'string' && rawMode.length > 0 ? rawMode : 'single').trim().toLowerCase()
  let mode: (typeof MODES)[number] = 'single'
  if (isMode(modeText)) {
    mode = modeText
  } else {
    issues.push(`入参 ${modeKey} 非法: ${pyRepr(modeText)}（允许 ${MODES.join('/')}；缺省语义 = single）`)
  }
  stats['mode'] = mode
  stats['run_parameters'] = params

  const rootOk = args.autoTestRoot.length > 0 && isDirectory(resolve(ctx.cwd, args.autoTestRoot))
  stats['auto_test_root'] = rootOk ? pyPosix(args.autoTestRoot) : null
  if (!rootOk) {
    issues.push('Gate: project/tests/auto_test 工程不存在（独立 git 子模块，冷启动依赖）')
  }

  const selectors: JsonObject = {}
  for (const key of selectorKeys) {
    selectors[key] = Object.hasOwn(params, key) ? params[key] : ''
  }
  stats['selectors'] = selectors
  const active = Object.entries(selectors).filter(([, value]) => pyTruthy(value)).map(([key]) => key)
  stats['selectors_given'] = active
  if (mode === 'parallel') {
    if (pyTruthy(params[retestTcKey])) {
      issues.push('模式互斥：--parallel 与 --retest-tc 互斥（复测是单 DUT 原子动作，不进并行）——中止')
    }
    if (active.length > 1) {
      issues.push('模式互斥：--tag/--released/--retest-tc 三选择器互斥，同时传 ≥2 个 → run_test.sh 亦会中止')
    }
    if (pyTruthy(selectors['tag']) && !pyTruthy(selectors['released'])) {
      stats['tag_as_domain'] = selectors['tag']
    }
  }
  if (mode === 'soak') {
    const conflicts = [...active]
    if (conflicts.length > 0) {
      issues.push('模式互斥：--soak 与 --tag/--released/--retest-tc/--parallel 互斥——中止（给定: '
        + `${conflicts.join(', ')}）`)
    }
  }
  if (mode === 'single' && active.length === 0) {
    stats['default_applied'] = true
    warnings.push('三个选择器都未传 → 默认 --released：跑最新发布快照（冻结版回归）')
  }

  let devices: Record<string, JsonObject> = {}
  const yamlPath = args.devicesYaml
  stats['devices_yaml'] = pyPosix(yamlPath)
  if (yamlPath.length > 0 && isFile(resolve(ctx.cwd, yamlPath))) {
    const [profiles, errs] = parseDevicesYaml(readTextSig(resolve(ctx.cwd, yamlPath)))
    devices = profiles
    issues.push(...errs)
    stats['profile_names'] = Object.keys(profiles).sort()
    stats['profile_count'] = Object.keys(profiles).length
  } else {
    stats['profile_count'] = 0
  }

  let env: JsonObject = {}
  const deviceNameRaw = valueOr(params, deviceKey, '')
  const imeiArg = valueOr(params, imeiKey, '')
  stats['device_requested'] = pyTruthy(deviceNameRaw) ? deviceNameRaw : null
  if (pyTruthy(deviceNameRaw)) {
    const deviceName = typeof deviceNameRaw === 'string' ? deviceNameRaw : pyStr(deviceNameRaw)
    if (!Object.hasOwn(devices, deviceName)) {
      issues.push(`--device=${deviceName} 在 devices.yaml 中找不到；可用 profile: `
        + Object.keys(devices).sort().join(', '))
    } else {
      env = { ...(devices[deviceName] ?? {}) }
      stats['device_profile'] = deviceName
    }
  } else if (!pyTruthy(imeiArg) && Object.keys(devices).length > 0) {
    const names = Object.keys(devices)
    if (names.length === 1) {
      const profile = names[0] ?? ''
      stats['device_profile'] = profile
      env = { ...(devices[profile] ?? {}) }
      warnings.push(`单 profile + 未给 --device → 静默采用 ${profile}`)
    } else {
      stats['needs_user_choice'] = true
      warnings.push('多 profile 且 --device/--imei 均未给 → AskUserQuestion 列出让用户选（禁止替用户选台架）')
    }
  }
  if (Object.keys(env).length === 0 && !pyTruthy(imeiArg) && Object.keys(devices).length === 0 && rootOk) {
    const ini = args.behaveIni
    if (ini.length > 0 && isFile(resolve(ctx.cwd, ini))) {
      const userdata = parseBehaveIni(readTextSig(resolve(ctx.cwd, ini)))
      env = {
        imei: valueOr(userdata, 'imei', ''),
        product_key: valueOr(userdata, 'product_key', ''),
        relay_host: valueOr(userdata, 'relay_host', ''),
        mcp_base: valueOr(userdata, 'mcp_base', ''),
      }
      if (!Object.hasOwn(env, 'mcp_ports')) env['mcp_ports'] = ''
      stats['fallback'] = 'behave.ini userdata'
      warnings.push('devices.yaml 不存在 → 回退 behave.ini userdata 默认值'
        + (pyTruthy(env['imei'])
          ? '（含 imei）'
          : '（userdata 亦无 imei——设备未配置，跑测将在设备侧失败）'))
    } else {
      warnings.push('devices.yaml 与 behave.ini 均不存在——环境变量留空，由 run_test.sh 侧默认值兜底')
    }
  }

  if (pyTruthy(imeiArg)) {
    env['imei'] = imeiArg
    appendOverride(stats, 'imei')
  }
  if (pyTruthy(params[mcpBaseKey])) {
    env['mcp_base'] = params[mcpBaseKey]
    appendOverride(stats, 'mcp_base')
  }
  if (pyTruthy(params[relayKey])) {
    env['relay_host'] = params[relayKey]
    appendOverride(stats, 'relay_host')
  }

  const exported: JsonObject = {}
  for (const pair of envMap) {
    const index = pair.indexOf(':')
    const field = (index < 0 ? pair : pair.slice(0, index)).trim()
    const variable = (index < 0 ? '' : pair.slice(index + 1)).trim()
    const raw = env[field]
    const value = pyTruthy(raw) ? pyStr(raw) : ''
    if (value.length > 0) exported[variable] = value
  }
  const base = pyTruthy(env['mcp_base']) ? pyStr(env['mcp_base']) : ''
  const ports = pyTruthy(env['mcp_ports']) ? env['mcp_ports'] : {}
  if (isRecord(ports)) {
    for (const [name, port] of Object.entries(ports)) {
      const portText = pyStr(port)
      if (base.length > 0 && portText.length > 0) {
        exported[`${args.mcpEnvPrefix}${name.toUpperCase()}`] = `http://${base}:${portText}`
      }
    }
  } else if (base.length > 0) {
    warnings.push('profile 未给 mcp_ports——MCP_* 环境变量未导出（run_test.sh/environment.py 侧默认兜底）')
  }
  stats['env'] = exported
  stats['env_count'] = Object.keys(exported).length
  if (mode === 'single' && !pyTruthy(exported['TEST_IMEI'])) {
    warnings.push('TEST_IMEI 未解析（profile/behave.ini/入参三源皆空）——设备侧链路将失败，请确认台架配置')
  }

  if (mode === 'parallel') {
    if (args.serversYaml.length === 0 || !isFile(resolve(ctx.cwd, args.serversYaml))) {
      issues.push('parallel 前置缺失：servers.yaml（台架注册表）不存在 → 中止，提示先写 servers.yaml（扩容 = 加一段 server，worker 数自动 = 台架数）')
    } else {
      stats['servers_yaml'] = pyPosix(args.serversYaml)
    }
  }
  if (mode === 'soak') {
    if (args.soakConfig.length === 0 || !isFile(resolve(ctx.cwd, args.soakConfig))) {
      issues.push('soak 前置缺失：config/soak.yaml 不存在 → 中止（长稳运行配置：台架↔场景↔IMEI 映射）')
    } else {
      stats['soak_config'] = pyPosix(args.soakConfig)
    }
  }

  const modesActive = {
    single: ['run-behave', 'gen-defect-reports', 'commit-run'],
    parallel: ['parallel-run'],
    soak: ['soak-run'],
  }[mode]
  if (mode === 'single' && pyTruthy(params[noDefectReportKey])) {
    warnings.push('--no-defect-report：gen-defect-reports 步将幂等自跳（仅跑测试不生成 DEF）')
  }
  if (pyTruthy(params[noCommitKey])) {
    warnings.push('--no-commit：commit-run 步将幂等跳过提交（只记台账）')
  }
  stats['modes_active'] = modesActive

  const rc = issues.length > 0 ? 1 : 0
  const result: JsonObject = {
    ok: rc === 0,
    rc,
    stats,
    issues,
    warnings,
    checked_at: formatStamp(),
  }
  writeJsonFile(args.out, ctx.cwd, result)
  const output = prettyJson(result)
  return { exitCode: rc, output, data: result }
}
