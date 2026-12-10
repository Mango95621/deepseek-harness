/**
 * The YXSpec step driver. YXSpec's `inject.py` is a paper-feeding machine: it prints one
 * step's body and advances a cursor, checking nothing (the cells self-judge). This plugin
 * keeps the one-step-at-a-time discipline — the property that makes the flow auditable —
 * but moves the advance decision onto the artifact ledger, so the driver itself refuses to
 * advance past a step whose outputs never landed.
 *
 * Two model-facing tools:
 * - `yxspec_status` — read-only view of every stage's progress.
 * - `yxspec_next` — advance the current stage by one step, returning the step contract.
 *
 * Advancing is refused when the current step's declared outputs are absent. The driver
 * reports which paths are missing rather than accepting the agent's word that it finished.
 * @module @deepseek-ai/dsh-yxspec-step
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { sessionDeclaresYxspecProcess } from '@deepseek-ai/dsh-yxspec/project'
import { JSON_TOOL_OUTPUT } from '@deepseek-ai/dsh-yxspec/tool-output'
import { YXSPEC_FLOW_TOOLS } from '@deepseek-ai/dsh-yxspec'
import type {} from '@deepseek-ai/dsh-yxspec'
import { agentProject } from '@deepseek-ai/dsh-yxspec-artifact'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-workspace'
import type { YxspecStage, YxspecStep } from '@deepseek-ai/dsh-yxspec'

/** Plugin configuration. */
export interface Config {
  /**
   * The stage the driver starts on when a call omits one. Absent means the driver starts at
   * the first declared stage.
   */
  defaultStage?: string
}

/** Schemastery configuration for the step driver. */
export const Config: z<Config> = z.object({
  defaultStage: z.string(),
})

export const name = 'yxspec-step'

/**
 * Services this plugin consumes.
 *
 * `workingDirectory` and `workspaceRegistry` are what
 * {@link whenYxspecProject} reads to answer "is this session in a project that
 * declares a YXSpec process?", and a service read without a matching `inject`
 * entry throws rather than falling back. Declaring them also makes the row wait
 * for the pair instead of registering a guard that cannot answer.
 */
export const inject = ['tools', 'yxspec', 'yxspecArtifacts', 'workingDirectory', 'workspaceRegistry']

/**
 * The step-time activation guard for both tools: the preparing agent works in a
 * project that declares a YXSpec process.
 *
 * A `false` result excludes the tool from both the step's declarations and its
 * dispatch, so the reduction is real at the model boundary rather than advisory.
 * The marker is the project's own `yxspec.json`, read through the
 * same predicate the domain service and the build-server tools use — so "the
 * wizard showed me YXSpec steps" and "the model has the step tools" cannot
 * disagree.
 * @param ctx - the registrant context.
 * @returns the activation condition.
 */
function whenYxspecProject(ctx: Context) {
  return ({ agent }: { agent: Agent }): boolean =>
    sessionDeclaresYxspecProcess(ctx, agent.session)
}

/**
 * The working directory of the agent a call belongs to, or undefined when the hook was driven
 * without one. The resolution the guard and this driver share reads it from here.
 * @param ctx - the plugin's context.
 * @param exec - the tool execution, when the caller supplied one.
 * @returns the directory, or undefined.
 */
function directoryOf(ctx: Context, exec: { readonly agent?: { readonly session: unknown } } | undefined): string | undefined {
  const agent = exec?.agent
  if (agent === undefined) return undefined
  return ctx.workingDirectory.get(agent.session as never)
}

/** The declared outputs of a step, which the driver requires before advancing. */
function stepOutputs(step: YxspecStep): readonly string[] {
  // A step declares what it produces, so advancing past it means exactly that those
  // artifacts are on disk. A step producing none has nothing to hold the flow.
  return step.produces.map(artifact => artifact.path)
}

/** Render the step contract the agent is to execute. */
function renderStep(stage: YxspecStage, step: YxspecStep, cellDir: string): string {
  const lines = [
    `阶段：${stage.id}（${stage.title}，ASPICE ${stage.aspice}）`,
    `步骤：${step.id} — ${step.title}`,
    `单元：${cellDir}/${step.cell}`,
  ]
  if (step.frozen) {
    lines.push('❄ 本步为冻结点：必须由主会话向用户确认，禁止委派 subagent、禁止自动跳过。')
  }
  if (step.consumes.length > 0) {
    lines.push(`输入（须已落盘）：${step.consumes.map(artifact => artifact.path).join('、')}`)
  }
  if (step.produces.length > 0) {
    lines.push(`产出（须落盘）：${step.produces.map(artifact => artifact.path).join('、')}`)
  }
  if (step.gateScript) {
    lines.push(`门脚本：${step.gateScript}`)
  }
  return lines.join('\n')
}

/**
 * Register the driver tools.
 * @param ctx - the registrant context.
 * @param config - deployment configuration.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const cellDir = '.agents/skills'
  const when = whenYxspecProject(ctx)

  ctx.tools.register(defineTool({
    name: YXSPEC_FLOW_TOOLS.status,
    description:
      'Read the YXSpec flow status: every declared stage, the step each is on, and whether it '
      + 'has completed. Progress is derived from artifacts on disk, not from any prior claim.',
    parameters: {
      stage: {
        type: 'string',
        description: 'Limit the report to one stage id; omit to report every stage.',
      },
    },
    output: JSON_TOOL_OUTPUT,
    async execute(args, exec) {
      const { domain, artifacts, root } = await agentProject(ctx, directoryOf(ctx, exec))
      const wanted = typeof args.stage === 'string' && args.stage.length > 0 ? args.stage : undefined
      const rows = []
      for (const stage of domain.stages()) {
        if (wanted !== undefined && stage.id !== wanted) continue
        const status = await domain.status(stage.id, p => artifacts.landed(p))
        rows.push({
          stage: stage.id,
          title: stage.title,
          aspice: stage.aspice,
          currentStep: status.currentStep ?? null,
          complete: status.complete,
          stepCount: stage.steps.length,
        })
      }
      return {
        identity: domain.spec,
        root,
        stages: rows,
      } as never
    },
  }), { when })

  ctx.tools.register(defineTool({
    name: YXSPEC_FLOW_TOOLS.next,
    description:
      'Advance the YXSpec flow by exactly one step and return that step\'s contract. Refuses to '
      + 'advance while the current step\'s declared outputs are missing, reporting the absent '
      + 'paths. This is the only sanctioned way to move the flow forward.',
    parameters: {
      stage: {
        type: 'string',
        description: 'The stage to advance; omit to use the configured default.',
      },
      step: {
        type: 'string',
        description: 'Jump to a specific step id instead of the next one. Gate still applies.',
      },
    },
    output: JSON_TOOL_OUTPUT,
    async execute(args, exec) {
      const { domain, artifacts } = await agentProject(ctx, directoryOf(ctx, exec))
      const stageId = typeof args.stage === 'string' && args.stage.length > 0
        ? args.stage
        : config.defaultStage ?? domain.stages()[0]?.id
      const stage = stageId === undefined ? undefined : domain.stage(stageId)
      if (stage === undefined) {
        return { ok: false, error: `未知阶段：${String(stageId)}` } as never
      }

      const status = await domain.status(stage.id, p => artifacts.landed(p))
      const explicit = typeof args.step === 'string' && args.step.length > 0 ? args.step : undefined
      let target: YxspecStep | undefined
      if (explicit !== undefined) {
        target = stage.steps.find(s => s.id === explicit)
        if (target === undefined) {
          return { ok: false, error: `阶段 ${stage.id} 无此步骤：${explicit}` } as never
        }
      } else {
        const at = status.currentStep === undefined
          ? -1
          : stage.steps.findIndex(s => s.id === status.currentStep)
        target = stage.steps[at + 1]
        if (target === undefined) {
          return { ok: false, stage: stage.id, complete: true, error: '本阶段已是最后一步。' } as never
        }
      }

      // The advance gate: the step we are leaving must have landed its outputs. When jumping
      // explicitly, the same rule applies to the step being skipped past.
      const leaving = status.currentStep === undefined
        ? undefined
        : stage.steps.find(s => s.id === status.currentStep)
      /* v8 ignore start -- `leaving` is `currentStep`, and `status()` only names a step it
       * can call complete; a step is complete once the artifacts it produces have landed,
       * which is the same list `stepOutputs` returns, so `missing` is empty by construction.
       * The guard stays because the two rules are stated in different places — a future
       * change to either one would otherwise let a step advance on artifacts it never
       * produced, and failing open here is the worst outcome. */
      if (leaving !== undefined && !status.complete) {
        const missing = await artifacts.missingOf(stepOutputs(leaving))
        if (missing.length > 0) {
          return {
            ok: false,
            stage: stage.id,
            blockedAt: leaving.id,
            missing: [...missing],
            error: `上一步 ${leaving.id} 的产物未落盘，不得推进。`,
          } as never
        }
      }
      /* v8 ignore stop */

      // Skipping is visible rather than silent — the ledger keeps the skipped step's products
      // missing — so an explicit jump stays the sanctioned way past a step the flow cannot run.
      // What it must not carry the agent over is a ❄ point: a frozen step is a human's sign-off,
      // and the cells say in as many words that it may not be skipped. That one asks the operator.
      const targetAt = stage.steps.findIndex(candidate => candidate.id === target.id)
      const standingAt = status.currentStep === undefined
        ? -1
        : stage.steps.findIndex(candidate => candidate.id === status.currentStep)
      const skippedFrozen = targetAt > standingAt + 1
        ? stage.steps.slice(standingAt + 1, targetAt).filter(step => step.frozen)
        : []
      if (skippedFrozen.length > 0) {
        const ids = skippedFrozen.map(step => step.id).join('、')
        const approval = ctx.get('approval')
        const outcome = approval === undefined || exec.agent === undefined
          ? undefined
          : await approval.request({
            agent: exec.agent,
            toolName: YXSPEC_FLOW_TOOLS.next,
            callId: exec.callId,
            reason: `阶段 ${stage.id} 的跳步会越过冻结点：${ids} → ${target.id}`,
            displayReason: {
              en: `Step ${stage.id} would jump over the frozen ❄ step(s) ${ids} to ${target.id}. Allow it?`,
              zh: `阶段 ${stage.id} 的跳步会越过冻结点 ${ids} 直接到 ${target.id}。是否允许？`,
            },
            signal: exec.signal,
          })
        if (outcome !== 'allowed-once') {
          return {
            ok: false,
            stage: stage.id,
            error: `越过冻结点未获人工确认（${String(outcome ?? 'unavailable')}）：${stage.id} → ${ids}`,
          } as never
        }
      }

      if (exec.agent !== undefined) domain.setActiveStep(exec.agent, stage.id, target.id)
      return {
        ok: true,
        stage: stage.id,
        step: target.id,
        frozen: target.frozen,
        contract: renderStep(stage, target, `${cellDir}/yxspec-${stage.id}/steps`),
      } as never
    },
  }), { when })
}
