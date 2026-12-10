/**
 * The YXSpec stage gate. YXSpec's ASPICE discipline says a step may not run until its
 * declared inputs exist, and a frozen artifact may not be rewritten without a change
 * request. In the original toolchain those rules lived in each step cell as a bash snippet
 * the agent was asked to run. Here they become host-level interception: every model tool
 * call passes through this plugin's `tools/pre-execute` hook, and a violation returns
 * `deny` — there is no path around it.
 *
 * The hook decides in this order, all of it mechanical:
 * 1. **Frozen-artifact protection** — a write/edit whose target is a frozen output is
 *    denied. Frozen means "owned by a step that required human sign-off".
 * 2. **The flow's control plane** — {@link YXSPEC_FLOW_TOOLS} always runs. A gate that
 *    denied the calls which move a step, or report where the flow stands, would hold a
 *    blocked step with no way forward, back, or sideways.
 * 3. **Input gate** — while a step is the active one, its declared input artifacts must
 *    exist. This is the same `[ -e "$p" ] || exit 1` the cells used to ask for, enforced by
 *    the host instead. A call that cannot complete one of them is denied with the routes
 *    out named; a write onto a missing path stops on `ctx.approval` instead, and a grant
 *    covers that step's repairs, so the operator answers once per step rather than once per
 *    file — and a path no project of this caliber ever holds is answered by the stage
 *    model, not by a placeholder file.
 * 4. **Document conformance** — a document this system generates is held to the standard's
 *    metadata before anything reads it.
 * 5. **Gate script** — a step's `gateScript` runs and is routed on `rc`, because YXSpec's
 *    1239 deterministic gate scripts encode domain rules worth keeping. This plugin calls
 *    them; it does not reimplement them.
 * @module @deepseek-ai/dsh-yxspec-gate
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { RUN_CODE_NAME } from '@deepseek-ai/dsh-tools'
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { YXSPEC_FLOW_TOOLS } from '@deepseek-ai/dsh-yxspec'
import type {} from '@deepseek-ai/dsh-yxspec'
import { checkDocumentMetadata, conformanceSidecarPath } from '@deepseek-ai/dsh-yxspec/conformance'
import type { YxspecFinding } from '@deepseek-ai/dsh-yxspec/conformance'
import type { YxspecArtifact, YxspecService, YxspecStage, YxspecStep } from '@deepseek-ai/dsh-yxspec'
import { agentProject } from '@deepseek-ai/dsh-yxspec-artifact'
// Type-only: pulls the `ctx.workingDirectory` service merge.
import type {} from '@deepseek-ai/dsh-working-directory'
// Type-only: pulls the `ctx.approval` service merge the repair stop reads with `ctx.get`.
import type {} from '@deepseek-ai/dsh-user-approval'

/** Plugin configuration. */
export interface Config {
  /**
   * Tools whose calls may write files and therefore must pass the frozen-artifact check.
   * Defaults to the write/edit family; a deployment with a custom writer adds its name.
   */
  writeTools?: string[]
  /**
   * Tools that move the flow and therefore run whatever the active step's inputs look
   * like. Defaults to {@link YXSPEC_FLOW_TOOLS}, the calls the shipped step driver
   * registers; a deployment with its own driver adds its advance and status calls here.
   */
  flowTools?: string[]
  /**
   * Tools that run a program and may therefore complete an input no argument names: `mkdir`
   * for a missing tree, a generator, a build. Defaults to the shell and the PTC program
   * transport, because a Session whose calls are programs has no path-naming call at all
   * (see {@link DEFAULT_COMMAND_TOOLS}); a deployment with its own executor adds its name.
   */
  commandTools?: string[]
  /**
   * Whether to execute a step's `gateScript` in addition to the structural checks.
   * Disabled by default so a workspace with no Python available still gates correctly on
   * artifact existence.
   */
  runGateScripts?: boolean
  /** Timeout for a gate-script invocation, in milliseconds. */
  gateTimeoutMs?: number
}

/** The built-in write-tool family the frozen check applies to. */
const DEFAULT_WRITE_TOOLS = ['write', 'edit', 'multi_edit', 'apply_patch', 'str_replace']

/**
 * The built-in command-tool family whose calls may complete an input no argument names.
 *
 * The PTC program transport belongs here with the shell and for the same reason: a program is
 * handed no path the gate can read, yet it is how a Session that runs programs does its work —
 * creating a tree, generating a file, building. Leaving it out left those Sessions with no
 * route to the operator's decision at all.
 */
const DEFAULT_COMMAND_TOOLS = ['bash', RUN_CODE_NAME]

/** Schemastery configuration for the stage gate. */
export const Config: z<Config> = z.object({
  // schemastery materializes a bare `z.array(z.string())` as `[]`, which would make the
  // caller's `?? DEFAULT_WRITE_TOOLS` fallback unreachable and silently disable the frozen
  // check. Defaulting here keeps the resolved config honest and inspectable.
  writeTools: z.array(z.string()).default([...DEFAULT_WRITE_TOOLS]),
  flowTools: z.array(z.string()).default(Object.values(YXSPEC_FLOW_TOOLS)),
  commandTools: z.array(z.string()).default([...DEFAULT_COMMAND_TOOLS]),
  runGateScripts: z.boolean().default(false),
  gateTimeoutMs: z.natural().default(30_000),
})

export const name = 'yxspec-gate'
export const inject = ['tools', 'yxspec', 'yxspecArtifacts', 'workingDirectory']

/**
 * One step's permission to work while the inputs it was missing are still absent.
 *
 * The grant is scoped to the step the operator was looking at when they gave it: another
 * step of the same agent asks again, and so does an input that only turns out to be
 * missing later. It covers the step's commands, which is how an input no argument names —
 * a tree, a generated file — is completed at all.
 */
interface RepairWaiver {
  /** The granted step, as `stageId/stepId`. */
  readonly step: string
  /** Every declared input the step was missing when the operator answered. */
  readonly paths: ReadonlySet<string>
}

/**
 * Whether one write target completes one missing input, by writing it or by writing inside
 * it when the missing input is a directory.
 * @param target - workspace-relative path the call is about to write.
 * @param path - the declared input the step is missing.
 * @returns whether the write is a repair of that input.
 */
function completesInput(target: string, path: string): boolean {
  return target === path || target.startsWith(`${path}/`)
}

/**
 * The reason a call that cannot complete the step's inputs is denied.
 *
 * It names every missing path and every route out — a file written onto a missing path or
 * inside a missing directory, a command that makes one, and the driver's own calls — because
 * a denial that only reports the absence is what left an operator creating files by hand. The
 * routes that complete an input ask the operator first; this reason says so, so the agent
 * proposes the completion instead of reporting a wall.
 * @param stage - the stage the active step belongs to.
 * @param step - the step whose inputs are missing.
 * @param missing - the absent declared inputs.
 * @returns the model-facing denial.
 */
function inputDenial(stage: YxspecStage, step: YxspecStep, missing: readonly string[]): string {
  return `gate: 阶段 ${stage.id} 步骤 ${step.id}（${step.title}）的输入缺失 → ${missing.join(', ')}。`
    + '补齐由你完成，但每次都会先请操作者确认：把文件写到这些路径上、或写在缺失目录里面（写其中的文件即建出该目录），'
    + `或用命令建出它们；要跳到别的步骤或查看进度，用 ${YXSPEC_FLOW_TOOLS.next} / ${YXSPEC_FLOW_TOOLS.status}。`
}

/** Workspace-relative paths a tool call is about to write, if any. */
function writeTargets(exec: ToolExecution, writeTools: readonly string[]): readonly string[] {
  if (!writeTools.includes(exec.name)) return []
  const args = exec.arguments
  /* v8 ignore next -- the tool pipeline validates arguments against the tool's schema before
   * dispatch, so a non-object can only arrive from a caller driving this hook directly; the
   * guard repeats the pipeline's own precondition rather than trusting that. */
  if (typeof args !== 'object' || args === null) return []
  const out: string[] = []
  for (const key of ['file_path', 'path', 'filePath', 'target']) {
    const value = (args as Record<string, unknown>)[key]
    if (typeof value === 'string' && value.length > 0) out.push(value)
  }
  return out
}

/** Normalize a possibly-absolute path to a workspace-relative POSIX path. */
function relativize(root: string, target: string): string {
  const abs = resolve(root, target)
  if (abs === root) return ''
  if (abs.startsWith(root + '\\') || abs.startsWith(root + '/')) {
    return abs.slice(root.length + 1).replace(/\\/g, '/')
  }
  return target.replace(/\\/g, '/')
}

/**
 * Every frozen output path across the stage model. A path is frozen when its owning step
 * is a ❄ point; the step's declared inputs are the artifacts that got signed off.
 */
function frozenPaths(domain: YxspecService): readonly string[] {
  const out = new Set<string>()
  for (const stage of domain.stages()) {
    for (const step of stage.steps) {
      if (!step.frozen) continue
      for (const artifact of step.consumes) out.add(artifact.path.replace(/\\/g, '/'))
    }
  }
  return [...out]
}

/**
 * Run one gate script and return its exit code. Scripts are invoked with the workspace root
 * as cwd so their own relative paths resolve the way the cells wrote them.
 */
async function runGateScript(script: string, cwd: string, timeoutMs: number): Promise<number> {
  return await new Promise<number>((resolveCode) => {
    const child = spawn('python3', [script, '--gate'], { cwd, stdio: 'ignore' })
    const timer = setTimeout(() => {
      child.kill()
      // A gate that cannot answer in budget is a failure, not a pass: gate closed.
      resolveCode(124)
    }, timeoutMs)
    child.on('error', () => {
      clearTimeout(timer)
      resolveCode(127)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolveCode(code ?? 1)
    })
  })
}

/**
 * The first consumed document whose metadata departs from the standard.
 *
 * Two kinds of artifact are passed over rather than reported. One that realizes no
 * information item is a flow-internal product the standard says nothing about. One whose
 * item the project adopted is a document the project already held, and holding a document
 * that predates the standard is a migration rather than a defect — blocking it would be
 * the regeneration the adoption exists to avoid.
 *
 * A document with no sidecar is passed over too. Whether the document is there at all is
 * the input gate's question; denying a step for a sidecar the flow never claimed to write
 * would refuse every step of a project that has not taken up the metadata convention.
 * @param ctx - the registrant context.
 * @param artifacts - the artifacts the active step consumes.
 * @param root - the workspace root.
 * @returns the sidecar path and its findings, or `undefined` when nothing failed.
 */
async function nonConforming(
  domain: YxspecService,
  artifacts: readonly YxspecArtifact[],
  root: string,
): Promise<{ path: string; findings: readonly YxspecFinding[] } | undefined> {
  for (const artifact of artifacts) {
    if (artifact.item === undefined || domain.isAdopted(artifact.item)) continue
    const sidecar = conformanceSidecarPath(artifact.path)
    if (sidecar === undefined) continue
    let text: string
    try {
      text = await readFile(resolve(root, sidecar), 'utf8')
    } catch {
      // A document the flow has not written a sidecar for yet is not this rule's business.
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      // A sidecar that is not JSON cannot be read for metadata, which is itself a finding.
      return { path: sidecar, findings: [{ rule: 'metadata', detail: '侧车文件不是合法 JSON。' }] }
    }
    const findings = checkDocumentMetadata(parsed)
    if (findings.length > 0) return { path: sidecar, findings }
  }
  return undefined
}

/**
 * Register the gate hook.
 * @param ctx - the registrant context carrying tools, the domain model, and the ledger.
 * @param config - deployment configuration.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const writeTools = config.writeTools ?? DEFAULT_WRITE_TOOLS
  const flowTools = config.flowTools ?? Object.values(YXSPEC_FLOW_TOOLS)
  const commandTools = config.commandTools ?? DEFAULT_COMMAND_TOOLS
  const runScripts = config.runGateScripts ?? false
  const gateTimeoutMs = config.gateTimeoutMs ?? 30_000
  /** The steps the operator has allowed to proceed despite their missing inputs, per agent. */
  const waivers = new WeakMap<Agent, RepairWaiver>()

  ctx.on('tools/pre-execute', async (exec, next): Promise<PreToolDecision> => {
    const agent = exec.agent
    // Everything below reads the project the calling agent works in: a gate that enforced the
    // deployment's root would check paths from another project's model.
    const directory = agent === undefined ? undefined : ctx.workingDirectory.get(agent.session)
    const { root, domain, artifacts } = await agentProject(ctx, directory)
    // 1. Frozen-artifact protection: a signed-off artifact is not rewritten in place.
    const targets = writeTargets(exec, writeTools)
    if (targets.length > 0) {
      const frozen = frozenPaths(domain)
      for (const target of targets) {
        const rel = relativize(root, target)
        if (frozen.includes(rel)) {
          return {
            kind: 'deny',
            reason: `产物已冻结：${rel}。冻结点产物不得就地改写；请走变更请求（CR）流程。`,
          }
        }
      }
    }

    // 2. The flow's own control plane: the calls that move a step or report where the flow
    // stands. Nothing about a step's inputs may deny them — a gate that did would hold a
    // blocked step with no way to leave it, which is the deadlock this exemption prevents.
    if (flowTools.includes(exec.name)) return next()

    // 3. Input gate: the active step's declared inputs must exist on disk.
    if (agent !== undefined) {
      const active = domain.activeStep?.(agent)
      if (active === undefined) return next()
      const { step, stage } = active
      const missing = await artifacts.missingOf(step.consumes.map(artifact => artifact.path))
      if (missing.length > 0) {
        const stepKey = `${stage.id}/${step.id}`
        const written = targets.map(target => relativize(root, target))
        const repaired = missing.filter(path => written.some(target => completesInput(target, path)))
        // A command completes what no argument names — `mkdir` for a missing tree, a generator,
        // a build — so it is the second route to the same decision rather than a denial.
        const runsCommand = commandTools.includes(exec.name)
        // A call that completes nothing cannot change the answer, so it is denied with the
        // routes that can: a write onto the missing paths, a command, or the flow's own calls.
        if (repaired.length === 0 && !runsCommand) {
          return { kind: 'deny', reason: inputDenial(stage, step, missing) }
        }
        const held = waivers.get(agent)
        // The step's own grant covers its commands; a write must still be one of the repairs
        // the operator saw when they granted it.
        const granted = held?.step === stepKey && (runsCommand || repaired.every(path => held.paths.has(path)))
        if (!granted) {
          // Read through `ctx.get`: a deployment that composes no approval service keeps the
          // historical posture — the completion is denied, and the flow still moves through
          // its own calls — instead of the whole gate refusing to mount.
          const approval = ctx.get('approval')
          if (approval === undefined) {
            return {
              kind: 'deny',
              reason: `输入补齐需要人工确认，但本部署没有可用的授权通道：${stepKey} → ${missing.join(', ')}`,
            }
          }
          // The operator decides, once per step: the grant covers every input the step was
          // missing when they answered, and the next step asks again.
          const outcome: ApprovalOutcome = await approval.request({
            agent,
            toolName: exec.name,
            callId: exec.callId,
            reason: `阶段 ${stage.id} 步骤 ${step.id}（${step.title}）的声明输入缺失：${missing.join(', ')}`,
            displayReason: {
              en: `Step ${stage.id}/${step.id} (${step.title}) declares inputs that are not on disk: ${missing.join(', ')}. Let the agent complete them and continue?`,
              zh: `阶段 ${stage.id} 步骤 ${step.id}（${step.title}）的声明输入缺失：${missing.join('、')}。是否允许 agent 补齐这些输入并继续？`,
            },
            signal: exec.signal,
          })
          if (outcome !== 'allowed-once') {
            return {
              kind: 'deny',
              reason: `输入补齐未获人工确认（${String(outcome)}）：${stepKey} → ${missing.join(', ')}`,
            }
          }
          waivers.set(agent, { step: stepKey, paths: new Set(missing) })
        }
      }
      // 4. Conformance of the documents the step builds on. A document this system
      // generates is held to the standard before anything reads it; an adopted document is
      // not, because a project keeping a document that predates the standard is a migration
      // rather than a defect, and blocking it would be the regeneration the adoption exists
      // to avoid.
      const failing = await nonConforming(domain, step.consumes, root)
      if (failing !== undefined) {
        return {
          kind: 'deny',
          reason: `gate: 阶段 ${stage.id} 步骤 ${step.id} 的产物不符合标准（${failing.path}）→ `
            + failing.findings.map(finding => `${finding.rule}: ${finding.detail}`).join('；'),
        }
      }

      // 5. Optional deterministic gate script, routed on rc.
      if (runScripts && step.gateScript !== undefined) {
        const code = await runGateScript(resolve(root, step.gateScript), root, gateTimeoutMs)
        if (code !== 0) {
          return { kind: 'deny', reason: `gate: ${step.gateScript} rc=${code}` }
        }
      }
    }

    return next()
  })
}
