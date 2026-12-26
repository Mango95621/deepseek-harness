/**
 * Designer asset import preflight, contract, and reconciliation ledger:
 * check designer installation and bridge reachability, print the MCP import
 * contract, reconcile MCP call results against import_list, and resolve a
 * Windows-accessible bridge temp directory.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/mcp-import-record
 */

import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import net from 'node:net'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  errorMessage,
  formatDateTime,
  isDirectory,
  isFile,
  isRecord,
  pyJsonDumps,
  pyListRepr,
  pyRepr,
  pyStr,
  readImageSize,
  sharpVersion,
  textOf,
  writeJsonFile,
} from './asset-metrics.ts'
import type { JsonRecord } from './asset-metrics.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Exit code: all checks passed. */
export const EXIT_OK = 0
/** Exit code: non-compliant entries or missing image toolchain. */
export const EXIT_ISSUES = 1
/** Exit code: unreadable input or missing required arguments. */
export const EXIT_INPUT = 2
/** Exit code: Designer bridge unreachable. */
export const EXIT_NO_BRIDGE = 3

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const IMG_CREATED_COUNT = 4
const PUBLIC_TOOLS = [
  'get_editor_state',
  'batch_get',
  'batch_update',
  'update_component',
  'add_component_tree',
  'get_current_page_screenshot',
  'create_image_asset',
]
const OPS = ['check-env', 'schema', 'record', 'extract-dir'] as const

/** Model-facing description of the MCP import ledger. */
export const description = 'Preflight Designer/bridge readiness, print the MCP asset-import contract, '
  + 'reconcile recorded MCP calls against import_list, or resolve a bridge temp directory.'

/** Operation parameters mirroring the original `mcp_import_record.py` CLI flags. */
export const parameters = {
  op: {
    type: 'string',
    required: true,
    enum: OPS,
    description: 'Subcommand to run.',
  },
  designerHome: {
    type: 'string',
    description: 'Explicit Designer installation directory.',
  },
  bridgePort: {
    type: 'integer',
    description: 'Designer bridge port (default 39001).',
  },
  bridgeTimeout: {
    type: 'number',
    description: 'Bridge connection timeout in seconds (default 2.0).',
  },
  resizeScript: {
    type: 'string',
    description: 'Explicit official resize-image.py path.',
  },
  snapshot: {
    type: 'string',
    description: 'Preflight snapshot output path for check-env.',
  },
  calls: {
    type: 'string',
    description: 'Recorded MCP call results JSON path for record.',
  },
  importList: {
    type: 'string',
    description: 'import_list.json path for record.',
  },
  staging: {
    type: 'string',
    description: 'Staging directory for record (default: import_list parent).',
  },
  out: {
    type: 'string',
    description: 'asset-import-log.json output path for record.',
  },
  json: {
    type: 'boolean',
    description: 'Emit protocol JSON instead of human-readable lines.',
  },
  windowsUser: {
    type: 'string',
    description: 'Windows user name used by extract-dir on WSL.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Error name used in diagnostic strings. */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'Exception'
}

/** Probe Designer home candidates: explicit, env, then common drives/directories. */
function probeDesignerHome(explicit: string): { home: string; candidates: string[] } {
  const candidates: string[] = []
  if (explicit.length > 0) candidates.push(explicit)
  const env = process.env.LVGL_DESIGNER_HOME ?? ''
  if (env.length > 0) candidates.push(env)
  if (process.platform === 'win32') {
    for (const drive of 'CDEFGH') {
      for (const sub of ['lvgl_designer', 'lvgl_ui_designer']) {
        candidates.push(join(`${drive}:\\`, sub))
      }
    }
  } else {
    for (const root of ['/mnt/c', '/mnt/d', '/mnt/e', '/mnt/f', '/mnt/g', '/mnt/h']) {
      for (const sub of ['lvgl_designer', 'lvgl_ui_designer']) {
        candidates.push(join(root, sub))
      }
    }
  }
  for (const candidate of candidates) {
    if (!isDirectory(candidate)) continue
    if (isFile(join(candidate, 'LVGL-UI-Designer.exe')) || isDirectory(join(candidate, 'resources', 'mcp'))) {
      return { home: candidate, candidates }
    }
    let names: string[] = []
    try {
      names = readdirSync(candidate, { withFileTypes: true })
        .filter(entry => entry.isDirectory())
        .map(entry => entry.name)
        .sort()
        .reverse()
    } catch (_error) {
      // Unreadable candidate directories are skipped.
      continue
    }
    for (const name of names) {
      const sub = join(candidate, name)
      if (isDirectory(join(sub, 'resources', 'mcp')) || isFile(join(sub, 'LVGL-UI-Designer.exe'))) {
        return { home: sub, candidates }
      }
    }
  }
  return { home: '', candidates }
}

/** Probe whether the Designer bridge port accepts a TCP connection. */
function probeBridge(port: number, timeout: number): Promise<{ ok: boolean; error: string }> {
  return new Promise((resolvePromise) => {
    let settled = false
    const socket = net.connect({ host: '127.0.0.1', port })
    const finish = (ok: boolean, error: string): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolvePromise({ ok, error })
    }
    const timer = setTimeout(() => { finish(false, 'TimeoutError: timed out') }, Math.max(0, timeout * 1000))
    socket.once('connect', () => { finish(true, '') })
    socket.once('error', (error: Error) => { finish(false, `${error.name}: ${error.message}`) })
  })
}

/** Probe the sharp image toolchain that replaces Pillow. */
function probePillow(): { ok: boolean; version: string } {
  try {
    return { ok: true, version: sharpVersion() }
  } catch (error) {
    return { ok: false, version: `${errorName(error)}: ${errorMessage(error)}` }
  }
}

/** Resolve the optional official resize-image.py path for diagnostics. */
function findResizeScript(explicit: string, home: string): string {
  if (explicit.length > 0) return explicit
  if (home.length > 0) {
    const candidate = join(home, 'resources', 'ai-skill', 'beken-lvgl-ui-designer', 'scripts', 'resize-image.py')
    if (isFile(candidate)) return candidate
  }
  return ''
}

/** Format a snapshot value like Python `str()`. */
function snapshotText(value: unknown): string {
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  return pyStr(value)
}

/** Execute check-env. */
async function cmdCheckEnv(args: Args, cwd: string): Promise<ScriptResult> {
  const bridgePort = args.bridgePort ?? 39001
  const bridgeTimeout = args.bridgeTimeout ?? 2.0
  const { home, candidates } = probeDesignerHome(args.designerHome ?? '')
  const bridge = await probeBridge(bridgePort, bridgeTimeout)
  const pillow = probePillow()
  const resize = findResizeScript(args.resizeScript ?? '', home)
  const isWsl = Boolean((process.env.WSL_DISTRO_NAME ?? '') || (process.env.WSL_INTEROP ?? ''))
  const snapshot: JsonRecord = {
    generated: formatDateTime(),
    platform: process.platform,
    is_wsl: isWsl,
    designer_home: home,
    designer_home_probed: candidates.slice(0, 12),
    bridge_port: bridgePort,
    bridge_listening: bridge.ok,
    bridge_error: bridge.error,
    python: process.version,
    pillow: pillow.ok,
    pillow_version: pillow.version,
    resize_script: resize,
    bridge_env: {
      WSLENV: process.env.WSLENV ?? '',
      ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE ?? '',
      LVGL_DESIGNER_BRIDGE: process.env.LVGL_DESIGNER_BRIDGE ?? '',
    },
    public_tools: [...PUBLIC_TOOLS],
  }
  let rc: number = EXIT_OK
  const hints: string[] = []
  if (!bridge.ok) {
    rc = EXIT_NO_BRIDGE
    hints.push(`Designer 未启动或 bridge 不可达（127.0.0.1:${bridgePort}）——`
      + '先启动 Designer 并确认端口 LISTENING，再重跑本步；**不要盲试 MCP**')
    if (isWsl) {
      hints.push('WSL 场景：env 不会自动穿透到 Windows 进程，必须按 references/mcp-setup.md '
        + '把 WSLENV=ELECTRON_RUN_AS_NODE:LVGL_DESIGNER_BRIDGE 一并声明（否则 Electron 以 GUI 模式启动）')
    }
  }
  if (!pillow.ok) {
    rc = EXIT_ISSUES
    hints.push('缺 Pillow（暂存/验收/拼装脚本依赖）——`pip install Pillow` 后重试')
  }
  if (resize.length === 0) {
    hints.push('未探测到官方 resize-image.py——@2x 入库前无法缩到 1x，'
      + '用 --resize-script 指定或用 LVGL_RESIZE_SCRIPT/LVGL_DESIGNER_HOME 指路')
  }
  snapshot.hints = hints
  snapshot.ok = rc === EXIT_OK
  const snapshotArg = args.snapshot ?? ''
  if (snapshotArg.length > 0) writeJsonFile(resolve(cwd, snapshotArg), snapshot, 1)
  const lines: string[] = []
  if (args.json !== true) {
    for (const key of ['designer_home', 'bridge_listening', 'pillow', 'resize_script']) {
      lines.push(`  ${key.padEnd(22)}: ${snapshotText(snapshot[key])}`)
    }
    for (const hint of hints) lines.push(`  [HINT] ${hint}`)
  } else {
    lines.push(pyJsonDumps(snapshot, { indent: 1 }))
  }
  return { exitCode: rc, output: lines.join('\n'), data: snapshot }
}

/** Execute schema. */
function cmdSchema(args: Args): ScriptResult {
  const schema = {
    public_tools: [...PUBLIC_TOOLS],
    note: '其余读写全部通过 batch_get / batch_update 的操作类型完成；MCP 工具不可用时停止并请用户重启客户端',
    import_contract: {
      tool: 'create_image_asset',
      args: {
        name: '<ASCII 素材名，不含 .png>',
        imagePath: '<Windows 侧可访问的绝对路径>',
        targetWidth: '<必须与最终 PNG 尺寸完全一致>',
        targetHeight: '<同上>',
        aiWorkspacePath: '<Designer 打开的 .ai-workspace 的 Windows 形态路径>',
      },
      returns_assetName: '形如 xxx.png；后续组件 img_path 一律用返回的 assetName',
      created_count_expected: IMG_CREATED_COUNT,
      created_count_note: '图片 createdCount 应为 4（add + width + height + img_path）；'
        + '为 3 就是 img_path 丢到了 tree 层而非 properties —— 返回 ok:true 但静默失败',
      same_name_no_overwrite: '同名不覆盖，自动加 _copy 后缀；已成功的那批名字与后续计划不一致时，'
        + '以已成功的名字为准回写台账',
    },
    error_codes: {
      DESIGNER_BRIDGE_UNAVAILABLE: 'bridge 不可达：Designer 没启动 / 端口不对 / WSL 侧 env 没穿透',
      NO_PROJECT_OPEN: 'Designer 未打开工程/未进工作台',
      AI_WORKSPACE_PATH_REQUIRED: '未传 aiWorkspacePath',
      NOT_IN_WORKSPACE: '路径形态与 Designer 打开时的不一致（/mnt/... vs UNC）',
      AI_WORKSPACE_MISMATCH: '路径与 Designer 当前打开的工程不一致',
      IMAGE_SIZE_MISMATCH: '入库 PNG 实际尺寸 ≠ target（用官方 resize-image.py 缩放后重试）',
      INVALID_PNG: 'JPEG 内容起了 .png 名，先真转 PNG',
      INVALID_ASSET_NAME: '素材名含中文或非 ASCII',
    },
    stop_rule: '遇 NO_PROJECT_OPEN / NOT_IN_WORKSPACE / AI_WORKSPACE_PATH_REQUIRED / '
      + 'AI_WORKSPACE_MISMATCH 立即停下告知用户，不盲试',
  }
  void args
  return { exitCode: EXIT_OK, output: pyJsonDumps(schema, { indent: 1 }), data: schema }
}

/** Emit a JSON payload only when protocol mode is on. */
function emitJsonPayload(payload: JsonRecord, asJson: boolean): string {
  return asJson ? pyJsonDumps(payload, { indent: 1 }) : ''
}

/** Compare z-map keys like Python's tuple sort key `(key is None, key)`. */
function compareZKeys(a: unknown, b: unknown): number {
  const aNone = a === null || a === undefined
  const bNone = b === null || b === undefined
  if (aNone && bNone) return 0
  if (aNone) return 1
  if (bNone) return -1
  if (typeof a === 'number' && typeof b === 'number') return a - b
  const sa = textOf(a)
  const sb = textOf(b)
  return sa < sb ? -1 : sa > sb ? 1 : 0
}

/** Return the first truthy array field, else an empty array. */
function firstArray(record: JsonRecord, keys: readonly string[]): unknown[] {
  for (const key of keys) {
    const value = record[key]
    if (Array.isArray(value) && value.length > 0) return value
  }
  return []
}

/** Execute record. */
async function cmdRecord(args: Args, cwd: string): Promise<ScriptResult> {
  const asJson = args.json === true
  const callsDisplay = args.calls ?? ''
  const listDisplay = args.importList ?? ''
  const callsPath = resolve(cwd, callsDisplay)
  const listPath = resolve(cwd, listDisplay)
  if (!isFile(callsPath)) {
    return { exitCode: EXIT_INPUT, output: emitJsonPayload({ ok: false, error: `calls_not_found: ${callsDisplay}` }, asJson) }
  }
  if (!isFile(listPath)) {
    return { exitCode: EXIT_INPUT, output: emitJsonPayload({ ok: false, error: `import_list_not_found: ${listDisplay}` }, asJson) }
  }
  let callsRaw: unknown
  let layersRaw: unknown
  try {
    callsRaw = JSON.parse(readFileSync(callsPath, 'utf8'))
    layersRaw = JSON.parse(readFileSync(listPath, 'utf8'))
  } catch (error) {
    return { exitCode: EXIT_INPUT, output: emitJsonPayload({ ok: false, error: `unreadable: ${errorMessage(error)}` }, asJson) }
  }
  let callsList: unknown[]
  if (Array.isArray(callsRaw)) callsList = callsRaw
  else if (isRecord(callsRaw)) callsList = firstArray(callsRaw, ['calls', 'assets'])
  else callsList = []
  const layersList: unknown[] = Array.isArray(layersRaw) ? layersRaw : []

  const stagingDisplay = (args.staging ?? '').length > 0 ? (args.staging ?? '') : (listDisplay.includes('/') || listDisplay.includes('\\') ? listDisplay.slice(0, Math.max(listDisplay.lastIndexOf('/'), listDisplay.lastIndexOf('\\'))) : '.')
  const stagingAbs = (args.staging ?? '').length > 0
    ? resolve(cwd, args.staging ?? '')
    : resolve(listPath, '..')

  const byZ = new Map<unknown, JsonRecord>()
  for (const layer of layersList) {
    if (isRecord(layer)) byZ.set(layer.z ?? null, layer)
  }
  const uniq = new Map<unknown, JsonRecord>()
  for (const layer of layersList) {
    if (!isRecord(layer) || Boolean(layer.dup_of)) continue
    uniq.set(layer.asset ?? null, layer)
  }

  const issues: string[] = []
  const assets: JsonRecord[] = []
  const seen = new Map<string, JsonRecord>()
  for (const call of callsList) {
    if (!isRecord(call)) continue
    const name = pyStr(Object.hasOwn(call, 'name') ? call.name : '')
    const rec: JsonRecord = {
      name,
      assetName: call.assetName ?? null,
      z: call.z ?? null,
      targetWidth: call.targetWidth ?? null,
      targetHeight: call.targetHeight ?? null,
      createdCount: call.createdCount ?? null,
      ok: Object.hasOwn(call, 'ok') ? call.ok : true,
    }
    if (!NAME_RE.test(name)) {
      issues.push(`素材名不合规（须字母/下划线起首、字母数字下划线）: ${pyRepr(name)}（§8.21 禁中文）`)
      rec.illegal_name = true
    }
    const pngDisplay = join(stagingDisplay, `${name}.png`)
    const pngPath = resolve(stagingAbs, `${name}.png`)
    if (isFile(pngPath)) {
      try {
        const size = await readImageSize(pngPath)
        if (size.width !== rec.targetWidth || size.height !== rec.targetHeight) {
          issues.push(`target 尺寸与实际 PNG 不符: ${name} `
            + `target=${pyStr(rec.targetWidth)}x${pyStr(rec.targetHeight)} `
            + `实际=${size.width}x${size.height}（会报 IMAGE_SIZE_MISMATCH）`)
          rec.size_mismatch = true
        }
      } catch (error) {
        issues.push(`PNG 不可读: ${name}（${errorName(error)}）`)
      }
    } else {
      issues.push(`暂存目录缺对应 PNG: ${pngDisplay}`)
    }
    const createdCount = rec.createdCount
    if (typeof createdCount === 'number' && Number.isInteger(createdCount) && createdCount !== IMG_CREATED_COUNT) {
      issues.push(`createdCount=${createdCount} ≠ ${IMG_CREATED_COUNT}: ${name} —— `
        + 'img_path 很可能丢到了 tree 层而非 properties（返回 ok:true 但静默失败，§8.31）')
      rec.created_count_suspect = true
    }
    const assetNameRaw = rec.assetName
    const assetName = assetNameRaw === null || assetNameRaw === undefined || assetNameRaw === ''
      ? ''
      : (typeof assetNameRaw === 'string' ? assetNameRaw : pyStr(assetNameRaw))
    if (assetName.length > 0 && !assetName.endsWith('.png')) {
      issues.push(`assetName 未以 .png 结尾: ${assetName}（组件 img_path 必须用返回的 assetName）`)
    }
    seen.set(name, rec)
    assets.push(rec)
  }

  const missing: unknown[] = []
  for (const layer of uniq.values()) {
    const asset = layer.asset ?? null
    if (typeof asset === 'string' && seen.has(asset)) continue
    missing.push(asset)
  }
  if (missing.length > 0) {
    issues.push(`以下唯一素材没有入库记录（${missing.length} 张）: ${pyListRepr(missing.slice(0, 10))}`)
  }

  const dupMap: Record<string, JsonRecord> = {}
  const sortedByZ = [...byZ.entries()].sort((a, b) => compareZKeys(a[0], b[0]))
  for (const [z, layer] of sortedByZ) {
    if (!isRecord(layer)) continue
    if (layer.dup_of) {
      const target = byZ.get(layer.dup_of)
      const tgt = target !== undefined ? target : {}
      const reuseAsset = tgt.asset ?? null
      const seenEntry = typeof reuseAsset === 'string' ? seen.get(reuseAsset) : undefined
      dupMap[pyStr(z)] = {
        layer_name: layer.name ?? null,
        reuse_asset: reuseAsset,
        assetName: seenEntry?.assetName ?? null,
      }
    } else {
      const reuseAsset = layer.asset ?? null
      const seenEntry = typeof reuseAsset === 'string' ? seen.get(reuseAsset) : undefined
      dupMap[pyStr(z)] = {
        layer_name: layer.name ?? null,
        reuse_asset: reuseAsset,
        assetName: seenEntry?.assetName ?? null,
      }
    }
  }

  const log = {
    schema: 'yxspec.mastergo-asset-import/1',
    generated: formatDateTime(),
    staging: stagingDisplay,
    import_list: listDisplay,
    unique_count: uniq.size,
    recorded_count: assets.length,
    layer_count: byZ.size,
    assets,
    z_to_asset: dupMap,
    issues,
    note: '组件名取层名、img_path 取被复用素材的 assetName；同名不覆盖（Designer 自动加 _copy）',
  }
  if ((args.out ?? '').length > 0) writeJsonFile(resolve(cwd, args.out ?? ''), log, 1)
  const lines: string[] = []
  if (!asJson) {
    if (issues.length > 0) {
      for (const issue of issues) lines.push(`  [ERR] ${issue}`)
    } else {
      lines.push(`  唯一素材 ${uniq.size} 张全部入库，记录 ${assets.length} 条，无问题`)
    }
  }
  const payload = {
    ok: issues.length === 0,
    rc: issues.length === 0 ? EXIT_OK : EXIT_ISSUES,
    unique_count: uniq.size,
    recorded_count: assets.length,
    issue_count: issues.length,
    issues,
    out: args.out ?? '',
  }
  if (asJson) lines.push(pyJsonDumps(payload, { indent: 1 }))
  return { exitCode: issues.length === 0 ? EXIT_OK : EXIT_ISSUES, output: lines.join('\n'), data: payload }
}

/** Execute extract-dir. */
function cmdExtractDir(args: Args): ScriptResult {
  const cand = (args.designerHome ?? '') || (process.env.LVGL_DESIGNER_HOME ?? '')
  let out = ''
  let hint = ''
  if (process.platform === 'win32') {
    out = (process.env.TEMP ?? '') || 'C:\\Windows\\Temp'
    hint = 'Windows 原生：直接用 %TEMP%（Designer 同机可访问）'
  } else {
    const user = (args.windowsUser ?? '') || (process.env.USER ?? '') || 'user'
    for (const drive of ['c', 'd']) {
      const base = `/mnt/${drive}/Users/${user}/AppData/Local/Temp`
      if (isDirectory(base)) {
        out = base
        hint = `WSL：用 Windows 侧临时目录 ${base}（/tmp 不可达）`
        break
      }
    }
    if (out.length === 0) {
      hint = '未找到 /mnt/<盘>/Users/<用户>/AppData/Local/Temp——请用 --windows-user 指定用户名，'
        + '或手工给出 Windows 侧可写目录'
    }
  }
  const payload = {
    ok: out.length > 0,
    rc: out.length > 0 ? EXIT_OK : EXIT_INPUT,
    dir: out,
    designer_home: cand,
    hint,
  }
  const lines: string[] = []
  if (args.json === true) {
    lines.push(pyJsonDumps(payload, { indent: 1 }))
  } else {
    lines.push(`  ${hint}`, `  ${out}`)
  }
  return { exitCode: payload.rc, output: lines.join('\n'), data: payload }
}

/**
 * Run one MCP import ledger subcommand.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed lines, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  switch (args.op) {
    case 'check-env':
      return cmdCheckEnv(args, ctx.cwd)
    case 'schema':
      return cmdSchema(args)
    case 'record':
      return cmdRecord(args, ctx.cwd)
    case 'extract-dir':
      return cmdExtractDir(args)
    default:
      return { exitCode: EXIT_INPUT, output: `ERROR: invalid choice: ${pyRepr(args.op)}` }
  }
}
