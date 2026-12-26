/**
 * Verify rte_contract scope items against model element evidence (MATLAB facts
 * file primary channel, generated-code side channel), recording pass/missing/
 * unverifiable verdicts in a derivation table.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/mbd-dev/check-mbd-scope
 */

import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  asArray,
  isFile,
  isRecord,
  pyBool,
  pyRepr,
  toPosixPath,
} from './cli-io.ts'
import type { JsonRecord } from './cli-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

const ALIAS_MID_TAGS: readonly string[] = ['sts', 'evt', 'flg', 'req', 'cmd', 'param', 's']

const M_EXTRACT_TEMPLATE = `% check_mbd_scope model-facts extraction (generated script, run on the MATLAB side)
% UF-20260913-002: this generated .m MUST stay pure ASCII. MATLAB reads .m using the
% platform locale encoding; a UTF-8 Chinese comment here is not valid GBK and makes the
% whole file fail to parse on a GBK-locale (Chinese Windows) install.
% UF-20260913-002 (2): MATLAB identifiers may NOT start with an underscore - naming this
% file/function like the repo's \`_tmp_*\` scratch convention produces the SAME
% "invalid text character" error as an encoding problem, and points at the function name.
function extract_scope_facts(out_json, model_name)
  facts = struct('model', model_name, 'states', {{}}, 'stateLabels', {{}}, ...
                 'transitions', {{}}, 'data', {{}}, 'inports', {{}}, 'outports', {{}});
  rt = sfroot;
  ch = find(rt, '-isa', 'Stateflow.Chart', 'Path', model_name);
  if isempty(ch)
    ch = find(rt, '-isa', 'Stateflow.Chart');
  end
  for c = 1:numel(ch)
    sts = ch(c).find('-isa', 'Stateflow.State');
    for s = 1:numel(sts)
      facts.states{end+1} = sts(s).Name; %#ok<SAGROW>
      % UF-20260913-003: timing/counters live in the state's entry/during/exit actions in
      % the single-state + during form; the transition labels are empty there. Capture the
      % full label text so the timer evidence channel can look at it.
      try
        facts.stateLabels{end+1} = char(string(sts(s).LabelString)); %#ok<SAGROW>
      catch
        facts.stateLabels{end+1} = ''; %#ok<SAGROW>
      end
    end
    trs = ch(c).find('-isa', 'Stateflow.Transition');
    for t = 1:numel(trs)
      try
        facts.transitions{end+1} = char(string(trs(t).ConditionString)); %#ok<SAGROW>
      catch
        facts.transitions{end+1} = ''; %#ok<SAGROW>
      end
    end
    dts = ch(c).find('-isa', 'Stateflow.Data');
    for d = 1:numel(dts)
      facts.data{end+1} = dts(d).Name; %#ok<SAGROW>
    end
  end
  % UF-20260913-003: \`model_element: port\` must be checked against the model ROOT PORTS,
  % not against state/chart-Data names. Root ports usually carry the RTE name verbatim.
  try
    ips = find_system(model_name, 'SearchDepth', 1, 'BlockType', 'Inport');
    for b = 1:numel(ips)
      facts.inports{end+1} = get_param(ips{b}, 'Name'); %#ok<SAGROW>
    end
    ops = find_system(model_name, 'SearchDepth', 1, 'BlockType', 'Outport');
    for b = 1:numel(ops)
      facts.outports{end+1} = get_param(ops{b}, 'Name'); %#ok<SAGROW>
    end
  catch
    % find_system unavailable / model not loaded: leave both lists empty (callers must
    % treat empty root-port lists as "unverifiable", never as "missing").
  end
  fid = fopen(out_json, 'w');
  fwrite(fid, jsonencode(facts));
  fclose(fid);
end
`

/**
 * Load and validate an rte_contract.json (v2).
 * @param path - contract path.
 * @returns parsed contract record.
 */
export function loadContract(path: string): JsonRecord {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (!isRecord(parsed)) throw new Error('契约 schema 非法: （根节点非对象）（本工具消费 v2）')
  const schema = typeof parsed.schema === 'string' ? parsed.schema : ''
  if (!schema.startsWith('yxspec.rte-contract/v2')) {
    throw new Error(`契约 schema 非法: ${schema}（本工具消费 v2）`)
  }
  return parsed
}

/**
 * Generate a pure-ASCII MATLAB facts extractor and run it via `matlab -batch`.
 * @param genRoot - generated code root.
 * @param moduleName - module name.
 * @param modelName - model name.
 * @param workdir - working directory for generated script/facts.
 * @returns parsed facts JSON.
 */
export function collectFactsMatlab(
  genRoot: string,
  moduleName: string,
  modelName: string,
  workdir: string,
): JsonRecord {
  const mfile = join(workdir, 'extract_scope_facts.m')
  const payload = Buffer.from(M_EXTRACT_TEMPLATE, 'utf8')
  for (const byte of payload) {
    if (byte > 127) {
      throw new Error(
        `提取脚本模板含非 ASCII 字节（${mfile}）——MATLAB 在 GBK 区域下将无法解析，`
        + '已拒绝写盘。模板必须保持纯 ASCII（UF-20260913-002）',
      )
    }
  }
  writeFileSync(mfile, payload)
  const outJson = join(workdir, `${moduleName}_scope_facts.json`)
  const genDir = join(genRoot, moduleName)
  const modelFile = join(genDir, `${modelName}.slx`)
  if (!isFile(modelFile)) throw new Error(`模型缺失: ${modelFile}`)
  const script = `addpath('${toPosixPath(join(workdir))}'); `
    + `load_system('${toPosixPath(join(genDir, modelName))}'); `
    + `extract_scope_facts('${toPosixPath(outJson)}', '${modelName}');`
  execFileSync('matlab', ['-batch', script], {
    timeout: 600_000,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const parsed: unknown = JSON.parse(readFileSync(outJson, 'utf8'))
  return isRecord(parsed) ? parsed : {}
}

/**
 * Load the codegen pattern pack JSON when present.
 * @param path - pattern pack path.
 * @returns parsed pack or null.
 */
export function loadPatternPack(path: string): JsonRecord | null {
  if (!path || !isFile(path)) return null
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return isRecord(parsed) ? parsed : null
  } catch (_error) {
    return null
  }
}

/**
 * Collect state/transition/port/timer side evidence from generated ERT code.
 * @param genRoot - generated code root.
 * @param moduleName - module name directory.
 * @param modelName - model base name.
 * @param pack - pattern pack record.
 * @returns facts record.
 */
export function collectFactsCodegen(
  genRoot: string,
  moduleName: string,
  modelName: string,
  pack: JsonRecord,
): JsonRecord {
  const genDir = join(genRoot, moduleName)
  let source = ''
  const sourceFiles = pack.source_files === undefined
    ? ['{model}.c']
    : asArray(pack.source_files)
  for (const rawPattern of sourceFiles) {
    const fileName = String(rawPattern).replaceAll('{model}', modelName)
    const path = join(genDir, fileName)
    if (isFile(path)) source += readFileSync(path, 'utf8')
  }
  const states: string[] = []
  const data: string[] = []
  const timers: string[] = []
  const pp = isRecord(pack.patterns) ? pack.patterns : {}
  const statePattern = typeof pp.state === 'string' ? pp.state : 'IN_\\w+'
  for (const match of source.matchAll(new RegExp(statePattern, 'g'))) {
    const name = match[0]
    if (!states.includes(name)) states.push(name)
  }
  const transitionHint = typeof pp.transition_hint === 'string'
    ? pp.transition_hint
    : 'case \\w+_IN_\\w+:'
  const transitionHints = [...source.matchAll(new RegExp(transitionHint, 'g'))].length
  const dataPattern = typeof pp.data === 'string' ? pp.data : '^uint\\w+_T (\\w+);'
  for (const match of source.matchAll(new RegExp(dataPattern, 'gm'))) data.push(match[1] ?? '')
  const timerPattern = typeof pp.timer === 'string' ? pp.timer : '(after|DW\\..*[Cc]ount\\w*)'
  for (const match of source.matchAll(new RegExp(timerPattern, 'g'))) {
    const timer = match[0]
    if (!timers.includes(timer)) timers.push(timer)
  }
  return {
    model: modelName,
    states,
    transitions: [],
    data,
    timers,
    transition_hints: transitionHints,
  }
}

/** Normalize a display name for loose matching. */
function norm(value: unknown): string {
  return String(value).toLowerCase().replace(/[^a-z0-9]/g, '')
}

/** Generate candidate aliases for an RTE bus signal name. */
function aliasesOf(rteName: string): Set<string> {
  const mid = ALIAS_MID_TAGS.join('|')
  const s = String(rteName)
  const out = new Set<string>()
  out.add(norm(s))
  const splitMatch = new RegExp(`_(${mid})_`, 'i').exec(s)
  if (splitMatch !== null) out.add(norm(s.slice(splitMatch.index + splitMatch[0].length)))
  const segments = s.split('_')
  if (segments.length >= 2) out.add(norm(segments.slice(1).join('_')))
  if (segments.length >= 3) out.add(norm(segments.slice(2).join('_')))
  return new Set([...out].filter(value => value.length > 0))
}

/** Whether any alias is contained in one of the joined evidence strings. */
function anyAliasIn(aliases: Set<string>, ...haystacks: string[]): boolean {
  for (const alias of aliases) {
    if (haystacks.some(haystack => haystack.includes(alias))) return true
  }
  return false
}

/**
 * Adjudicate scope items against collected model facts.
 * @param module - contract module record.
 * @param facts - model/codegen facts record.
 * @param options - strictness flags.
 * @returns derivation result for the module.
 */
export function adjudicate(
  module: JsonRecord,
  facts: JsonRecord,
  options: { strictTimer?: boolean } = {},
): JsonRecord {
  const strictTimer = options.strictTimer ?? true
  const stAll = asArray(facts.states).map(norm).join(' ')
  const daAll = asArray(facts.data).map(norm).join(' ')
  const timersAll = asArray(facts.timers).map(norm).join(' ')
  const hasTimerEvidence = asArray(facts.timers).length > 0
  const labelAll = asArray(facts.stateLabels).map(norm).join(' ')
  const tranAll = asArray(facts.transitions).map(norm).join(' ')
  const portAll = [...asArray(facts.inports), ...asArray(facts.outports)].map(norm).join(' ')
  const behaviorSurfaceAvailable = Boolean(labelAll || stAll || daAll)
  const timerSurfaceAvailable = Boolean(labelAll || tranAll || timersAll)
  const portSurfaceAvailable = Boolean(portAll)
  const portByRte = new Map<unknown, string>()
  for (const rawSignal of asArray(module.signals)) {
    if (!isRecord(rawSignal)) continue
    const modelElement = rawSignal.model_element || rawSignal.model_port || ''
    portByRte.set(rawSignal.name, String(modelElement))
  }
  const rows: JsonRecord[] = []
  for (const rawItem of asArray(module.scope)) {
    if (!isRecord(rawItem)) continue
    const it = rawItem
    const swr = it.swr
    const item = it.item
    const elem = it.model_element
    const inModel = it.in_model
    const ref = typeof it.signal === 'string' ? it.signal : ''
    const aliases = ref ? aliasesOf(ref) : new Set<string>()
    const mappedValue = portByRte.get(ref)
    const mapped = Boolean(ref && mappedValue)
    if (mapped) aliases.add(norm(mappedValue))
    const row: JsonRecord = {
      swr,
      item,
      in_model: inModel,
      model_element: elem,
      signal: ref,
      verdict: 'pass',
      evidence: '',
    }
    if (inModel === true) {
      if (elem === 'port' && ref) {
        const hit = anyAliasIn(aliases, portAll, daAll)
        row.evidence = `别名${pyRepr([...aliases].sort())} 命中 根端口/Data: ${pyBool(hit)}`
          + `（根端口面${portSurfaceAvailable ? '可得' : '不可得'}）`
        if (!hit) row.verdict = portSurfaceAvailable ? 'missing' : 'unverifiable'
      } else if ((elem === 'state' || elem === 'transition' || elem === 'subsystem') && ref) {
        const hit = anyAliasIn(aliases, stAll, daAll, labelAll)
        row.evidence = `别名${pyRepr([...aliases].sort())} 命中 state/data/label: ${pyBool(hit)}`
        if (!hit) row.verdict = behaviorSurfaceAvailable ? 'missing' : 'unverifiable'
      } else if (elem === 'timer') {
        if (!ref) {
          row.verdict = 'unverifiable'
          row.evidence = '无 signal 锚点——时序项无法按名核对；'
            + `模型侧行为正文${timerSurfaceAvailable ? '可见' : '不可见'}`
            + '，需人工/上游补锚点或改内容判据（非 missing）'
        } else {
          const hit = hasTimerEvidence || anyAliasIn(aliases, labelAll, tranAll, timersAll)
          row.evidence = `时序证据（label/transition/timers）: ${pyBool(hit)}`
            + `（时序面${timerSurfaceAvailable ? '可得' : '不可得'}）`
          if (strictTimer && !hit) {
            row.verdict = timerSurfaceAvailable ? 'missing' : 'unverifiable'
          }
        }
      } else if (!ref) {
        row.verdict = 'unverifiable'
        row.evidence = '无 signal 锚点——判据无从取证（非 missing，亦非 pass）'
      }
    } else {
      row.verdict = 'pass'
      row.evidence = 'wrapper 承载（不强制模型缺席核对）'
    }
    rows.push(row)
  }
  return {
    module: module.module,
    module_id: module.module_id,
    facts_summary: {
      states: asArray(facts.states).length,
      transition_hints: 'transition_hints' in facts ? facts.transition_hints : 0,
      data: facts.data || [],
      inports: facts.inports || [],
      outports: facts.outports || [],
      timers: facts.timers || [],
    },
    rows,
    unverifiable: rows.filter(row => row.verdict === 'unverifiable'),
    fail: rows.filter(row => row.verdict === 'missing' || row.verdict === 'unexpected'),
  }
}

/** Model-facing description of the scope evidence checker. */
export const description = 'Verify rte_contract scope items against MATLAB model facts or generated-code '
  + 'evidence and write the item-level derivation table.'

/** Operation parameters mirroring the original `check_mbd_scope.py` CLI flags. */
export const parameters = {
  rteContract: {
    type: 'string',
    required: true,
    description: 'rte_contract.json (v2) path.',
  },
  genRoot: {
    type: 'string',
    description: 'Generated code root (default project/source/app_src/mbd_gen).',
  },
  mode: {
    type: 'string',
    enum: ['codegen', 'facts-file'],
    description: 'codegen uses generated-code side evidence; facts-file consumes MATLAB facts JSON.',
  },
  factsDir: {
    type: 'string',
    description: 'Directory holding <module>_scope_facts.json (default project/tasks/mbd-dev/.spawn).',
  },
  patternPack: {
    type: 'string',
    description: 'Codegen side-evidence pattern pack JSON (default project/config/mbd-scope-codegen-patterns.json).',
  },
  out: {
    type: 'string',
    description: 'Derivation table output (default project/tasks/mbd-dev/.spawn/scope-derivation.json).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the scope evidence checker.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed lines, and derivation table.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const genRootRaw = args.genRoot ?? 'project/source/app_src/mbd_gen'
  const genRoot = resolve(ctx.cwd, genRootRaw)
  const factsDirRaw = args.factsDir ?? 'project/tasks/mbd-dev/.spawn'
  const factsDir = resolve(ctx.cwd, factsDirRaw)
  const patternPackRaw = args.patternPack ?? 'project/config/mbd-scope-codegen-patterns.json'
  const outRaw = args.out ?? 'project/tasks/mbd-dev/.spawn/scope-derivation.json'
  const outPath = resolve(ctx.cwd, outRaw)
  const mode = args.mode ?? 'codegen'
  const lines: string[] = []

  let rtc: JsonRecord
  try {
    rtc = loadContract(resolve(ctx.cwd, args.rteContract))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { exitCode: 2, output: `[check_mbd_scope] BLOCK: ${message}` }
  }

  const pack = loadPatternPack(resolve(ctx.cwd, patternPackRaw))
  if (mode === 'codegen' && pack === null) {
    lines.push(
      `[check_mbd_scope] WARN: 证据模式包缺失 ${patternPackRaw}`
      + '——代码旁证降级为仅契约一致性核对',
    )
  }

  const derivation: JsonRecord = {
    schema: 'yxspec.mbd-scope-derivation/v1',
    modules: [],
    fail_count: 0,
  }
  const modulesOut = derivation.modules as JsonRecord[]
  let failCount = 0
  for (const rawMod of asArray(rtc.modules)) {
    if (!isRecord(rawMod)) continue
    const mod = rawMod
    const mn = typeof mod.module === 'string' ? mod.module : ''
    let model: string | null = null
    const manifestPath = resolve(genRoot, mn, 'mbd_codegen_manifest.json')
    if (isFile(manifestPath)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
        if (isRecord(parsed) && typeof parsed.model === 'string') {
          model = parsed.model.endsWith('.slx') ? parsed.model.slice(0, -4) : parsed.model
        }
      } catch (_error) {
        model = null
      }
    }
    let facts: JsonRecord
    if (mode === 'facts-file') {
      const factsDisplay = join(factsDirRaw, `${mn}_scope_facts.json`)
      const factsPath = resolve(factsDir, `${mn}_scope_facts.json`)
      if (!isFile(factsPath)) {
        lines.push(`[check_mbd_scope] BLOCK: 模型事实缺失 ${factsDisplay}（先跑 MATLAB 提取）`)
        return { exitCode: 2, output: lines.join('\n') }
      }
      const parsed: unknown = JSON.parse(readFileSync(factsPath, 'utf8'))
      facts = isRecord(parsed) ? parsed : {}
    } else {
      if (pack === null || !model) {
        const rows = asArray(mod.scope).filter(isRecord).map(it => ({
          swr: it.swr,
          item: it.item,
          in_model: it.in_model,
          model_element: it.model_element,
          verdict: 'unevidenced',
          evidence: '无 MATLAB 事实且无代码旁证模式包',
        }))
        modulesOut.push({
          module: mn,
          module_id: mod.module_id,
          rows,
          fail: rows.filter(row => row.verdict === 'missing'),
        })
        continue
      }
      facts = collectFactsCodegen(genRoot, mn, model, pack)
    }
    const result = adjudicate(mod, facts)
    modulesOut.push(result)
    const fails = asArray(result.fail).length
    failCount += fails
  }
  derivation.modules = modulesOut
  derivation.fail_count = failCount

  let unver = 0
  for (const module of modulesOut) unver += asArray(module.unverifiable).length
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify(derivation, null, 1), 'utf8')
  lines.push(
    `[check_mbd_scope] ${modulesOut.length} modules / fail=${failCount} / `
    + `unverifiable=${unver} → ${outRaw}`,
  )
  if (unver) {
    lines.push(
      `[check_mbd_scope] 注意：${unver} 条**未能核对**（多为 scope 项缺 signal 锚点）——`
      + 'rc=0 只表示未发现矛盾，不等于这些项已核对通过；须人工/上游消解。',
    )
  }
  return { exitCode: failCount > 0 ? 2 : 0, output: lines.join('\n'), data: derivation }
}
