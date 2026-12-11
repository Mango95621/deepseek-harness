/**
 * Service Definition for the YXSpec capability seam. Owns the ASPICE stage model, the
 * dual-track (MCU/MPU) functional-domain map, and spec identity for gated automotive R&D.
 *
 * YXSpec's premise is that process discipline must be enforced by the host, not requested
 * in prose. This service is the read-mostly domain model the enforcement plugins
 * (`yxspec-gate`, `yxspec-freeze`, `yxspec-step`, `yxspec-artifact`) gate on. It performs
 * no enforcement itself.
 *
 * Configuration is deployment-supplied; the default stage model is the ASPICE 4.0 chain
 * the shipped `yxspec-*` skills implement, and the domain map is read from the workspace's
 * `swe-track-map.json` when present.
 * @module @deepseek-ai/dsh-yxspec
 */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import type { KvTable } from '@deepseek-ai/dsh-storage-domain'
// Type-only: pulls the `ctx.web` service merge the URL collection reads.
import type {} from '@deepseek-ai/dsh-web'
import {
  checkDocumentMetadata, conformanceSidecarPath, DOCUMENT_METADATA_LIST_FIELDS, DOCUMENT_STATUSES,
} from './conformance.ts'
import { resolveProjectConfigPath, resolveProjectTree } from './project.ts'
import {
  activeStepDomainSpec, activeStepKey, adoptionDomainSpec, adoptionKey, inputDomainSpec, inputKey,
} from './spec.ts'
import type { ActiveStepRecord, AdoptionRecord, InputRecord } from './spec.ts'
import {
  ASPICE_PROCESSES,
  informationItemByName,
  informationItemByTitle,
} from './types.ts'
import type {
  YxspecAdoption,
  YxspecArtifact,
  YxspecBinding,
  YxspecInput,
  YxspecMetadataRequest,
  YxspecDomainTarget,
  YxspecMode,
  YxspecSnapshot,
  YxspecSpecIdentity,
  YxspecStage,
  YxspecStageStatus,
  YxspecStep,
  YxspecTrack,
} from './types.ts'

export {
  ASPICE_INFORMATION_ITEMS,
  ASPICE_PROCESSES,
  ASPICE_PROCESS_CATALOG,
  aspiceProcessDefinition,
  informationItemByTitle,
  informationItemsByCode,
  informationItemsOf,
  isAspiceProcess,
} from './types.ts'
export type {
  AspiceDocumentClass,
  AspiceInformationItem,
  AspiceProcess,
  YxspecArtifact,
  YxspecAdoption,
  YxspecAdoptionSource,
  YxspecBinding,
  YxspecInput,
  YxspecMetadataField,
  YxspecMetadataRequest,
  YxspecMode,
  AspiceProcessDefinition,
  AspiceProcessGroup,
  AspiceProcessInclusion,
  YxspecDomainTarget,
  YxspecSnapshot,
  YxspecSpecIdentity,
  YxspecStage,
  YxspecStageStatus,
  YxspecStep,
  YxspecTrack,
} from './types.ts'

/**
 * The calls that move the flow: the names the step driver registers and the
 * enforcement plugins must not gate.
 *
 * Both halves read this one table. A gate that denied these calls would hold a
 * step whose inputs are missing with no way to advance, no way to leave for
 * another step, and nothing left to do but be edited by hand — the deadlock the
 * exemption exists to prevent — so the driver's names are not a deployment's to
 * restate.
 */
export const YXSPEC_FLOW_TOOLS = {
  /** Report every stage's position and what has landed. */
  status: 'yxspec_status',
  /** Advance the flow by one step, or jump to a named one. */
  next: 'yxspec_next',
} as const

/** Plugin configuration: every deployment-specific constant lives here. */
export interface Config {
  /** Workspace root the flow operates in. Resolved against cwd when relative. */
  workspaceRoot?: string
  /** The spec identity to report. */
  identity?: Partial<YxspecSpecIdentity>
  /**
   * Path to the dual-track map, workspace-relative. Read on `snapshot()`; a missing file
   * yields an empty domain list rather than a failure, so a workspace that has not declared
   * its domains yet still resolves its stage model.
   */
  trackMapPath?: string
  /**
   * Path to the project's `yxspec.json`, workspace-relative. When present its identity
   * fields seed {@link Config.identity}, so the deployment reads the project's own config
   * instead of restating it. An explicit `identity` key wins over the file.
   */
  projectConfigPath?: string
  /**
   * The declared stage model. An empty or absent list falls back to
   * {@link DEFAULT_STAGES}, the ASPICE 4.0 chain the shipped skills implement. Each stage's
   * `aspice` code is validated against {@link ASPICE_PROCESS_CATALOG}.
   */
  stages?: YxspecStage[]
}

/**
 * One artifact of a declared step. Its path is required; `item` is present only when the
 * artifact is one of the standard's information items.
 */
const ArtifactSchema = z.object({
  item: z.string(),
  path: z.string().required(),
})

/**
 * One step of a declared stage, as the deployment supplies it.
 *
 * Every field the seam reads is required, so a stage missing its artifact contract fails
 * at load rather than at the gate that indexes it.
 */
const StepSchema = z.object({
  id: z.string().required(),
  cell: z.string().required(),
  title: z.string().required(),
  frozen: z.boolean().required(),
  consumes: z.array(ArtifactSchema).required(),
  produces: z.array(ArtifactSchema).required(),
  gateScript: z.string(),
})

/**
 * One declared stage. Its `aspice` field is validated against
 * {@link ASPICE_PROCESS_CATALOG}, so a stage naming a process the standard does not define
 * is rejected when the composition loads instead of rendering as an unknown process.
 */
const StageSchema = z.object({
  id: z.string().required(),
  title: z.string().required(),
  aspice: z.union(ASPICE_PROCESSES.map(code => z.const(code))).required(),
  group: z.string().required(),
  steps: z.array(StepSchema).required(),
})

/** Schemastery configuration for the YXSpec domain service. */
const Config: z<Config> = z.object({
  workspaceRoot: z.string(),
  identity: z.object({
    specId: z.string(),
    projectName: z.string(),
    customer: z.string(),
    productType: z.string(),
  }),
  trackMapPath: z.string(),
  projectConfigPath: z.string(),
  stages: z.array(StageSchema).default([]),
})

/**
 * Reject an artifact naming an information item its stage's process does not own.
 *
 * The stage supplies the process, so `(stage.aspice, artifact.item)` has to resolve in
 * {@link ASPICE_INFORMATION_ITEMS}; a stage model claiming a work product the standard
 * never asks that process for is a misconfiguration, and the flow would otherwise carry a
 * conformance obligation against a document nothing defines.
 * @param stages - the resolved stage model.
 * @throws Error when an artifact names an item the catalog does not hold.
 */
function assertDeclaredItems(stages: readonly YxspecStage[]): void {
  for (const stage of stages) {
    for (const step of stage.steps) {
      for (const artifact of [...step.consumes, ...step.produces]) {
        if (artifact.item === undefined) continue
        if (informationItemByTitle(stage.aspice, artifact.item) !== undefined) continue
        throw new Error(
          `yxspec: 阶段 ${stage.id}（${stage.aspice}）步骤 ${step.id} 的产物声明了信息项`
          + `「${artifact.item}」，但该过程在标准中没有这一项。`,
        )
      }
    }
  }
}

/**
 * The default stage model: the ASPICE 4.0 chain the shipped `yxspec-*` skills implement,
 * from requirement intake through system verification.
 *
 * Every stage names the process it realizes and every step names the cell file that
 * carries it, so `.agents/skills/yxspec-<stage>/steps/<cell>` resolves in a workspace that
 * carries those skills.
 *
 * A step's artifacts name paths the flow's own layout fixes, with `*` where the cell emits
 * one file per module, domain, or batch. Artifacts whose paths the cells compute from the
 * active track (`${SWR}`, `$EX`) are given the path that resolves when no track is
 * selected, which is what the cells themselves do; artifacts whose location the cell never
 * states, and the steps that write no file at all, declare none — a gate that stats a path
 * nothing will create never opens.
 *
 * Deployments override the model wholesale via `Config.stages`.
 */
const DEFAULT_STAGES: readonly YxspecStage[] = [
  {
    id: 'init',
    title: 'SOR 资料解析',
    aspice: 'ACQ.4',
    group: 'ingestion',
    steps: [
      {
        id: 'scan-manifest', cell: '01-scan-manifest.md', title: '❄ 资料清单确认', frozen: true,
        consumes: [{ path: 'project/inputs/raw' }],
        produces: [{ path: 'project/inputs/manifest.json' }],
      },
      {
        id: 'bucket-plan', cell: '02-bucket-plan.md', title: '切桶方案生成', frozen: false,
        consumes: [{ path: 'project/inputs/manifest.json' }],
        produces: [{ path: 'project/inputs/bucket_plan.json' }],
      },
      {
        id: 'pre-copy', cell: '03-pre-copy.md', title: '副本复制落地', frozen: false,
        consumes: [
          { path: 'project/inputs/raw' },
          { path: 'project/inputs/manifest.json' },
          { path: 'project/inputs/bucket_plan.json' },
        ],
        produces: [{ path: 'project/inputs/parsed' }],
      },
      {
        id: 'worker-spawn', cell: '04-worker-spawn.md', title: '歧义识别派发', frozen: false,
        consumes: [
          { path: 'project/inputs/bucket_plan.json' },
          { path: 'project/inputs/manifest.json' },
          { path: 'project/inputs/parsed' },
        ],
        produces: [
          { path: 'project/inputs/extracted/init/bucket_ambiguity_*.json' },
          { path: 'project/inputs/extracted/init/init-brief-*.md' },
        ],
      },
      {
        id: 'ambiguity-merge', cell: '05-ambiguity-merge.md', title: '歧义编号汇总', frozen: false,
        consumes: [{ path: 'project/inputs/extracted/init' }, { path: 'project/inputs/parsed' }],
        produces: [{ path: 'project/inputs/extracted/init/amb_index.json' }],
      },
      {
        id: 'summary-gen', cell: '06-summary-gen.md', title: '解析摘要生成', frozen: false,
        consumes: [
          { path: 'project/inputs/manifest.json' },
          { path: 'project/inputs/extracted/init/amb_index.json' },
          { path: 'project/inputs/bucket_plan.json' },
        ],
        produces: [{ path: 'project/inputs/parse-summary.md' }],
      },
    ],
  },
  {
    id: 'prd-analysis',
    title: 'PRD 生成',
    aspice: 'SYS.1',
    group: 'requirements',
    steps: [
      {
        id: 'session-init', cell: '01-session-init.md', title: '台账初始化', frozen: false,
        consumes: [
          { path: 'project/config/yxspec.json' },
        ],
        produces: [
          { path: 'project/tasks/task_prd.md' },
        ],
      },
      {
        id: 'gen-config', cell: '02-gen-config.md', title: '流水线配置生成', frozen: false,
        consumes: [
          { path: 'project/config/yxspec.json' },
        ],
        produces: [
          { path: 'project/inputs/clarify/prd/prd-pipeline-config.yaml' },
        ],
      },
      {
        id: 'gate', cell: '03-gate.md', title: '前置门控校验', frozen: false,
        consumes: [
          { path: 'project/inputs/clarify/prd/prd-pipeline-config.yaml' },
        ],
        produces: [],
      },
      {
        id: 'build-anchor-index', cell: '04-build-anchor-index.md', title: '锚点索引构建', frozen: false,
        consumes: [
          { path: 'project/inputs/clarify/prd/prd-pipeline-config.yaml' },
        ],
        produces: [
          { path: 'project/inputs/extracted/prd/anchor_index.json' },
        ],
      },
      {
        id: 'gen-batch-plan', cell: '05-gen-batch-plan.md', title: '分批方案生成', frozen: false,
        consumes: [
          { path: 'project/inputs/extracted/prd/anchor_index.json' },
          { path: 'project/inputs/parsed' },
        ],
        produces: [
          { path: 'project/inputs/extracted/prd/batch-plan.yaml' },
        ],
      },
      {
        id: 'gen-briefs', cell: '06-gen-briefs.md', title: '分片简报生成', frozen: false,
        consumes: [
          { path: 'project/inputs/extracted/prd/batch-plan.yaml' },
        ],
        produces: [
          { path: 'project/inputs/extracted/prd/briefs' },
        ],
      },
      {
        id: 'extract-spawn', cell: '07-extract-spawn.md', title: '抽取滑窗派发', frozen: false,
        consumes: [
          { path: 'project/inputs/extracted/prd/briefs' },
          { path: 'project/inputs/extracted/prd/batch-plan.yaml' },
        ],
        produces: [
          { path: 'project/inputs/extracted/prd/partial' },
          { path: 'project/inputs/extracted/prd/worker_prompts/worker_prompts_extract.json' },
        ],
      },
      {
        id: 'anchor-judge', cell: '08-anchor-judge.md', title: '锚点裁决归位', frozen: false,
        consumes: [
          { path: 'project/inputs/extracted/prd/partial' },
        ],
        produces: [],
      },
      {
        id: 'merge', cell: '09-merge.md', title: '条目合并去重', frozen: false,
        consumes: [
          { path: 'project/inputs/extracted/prd/partial' },
          { path: 'project/inputs/extracted/prd/batch-plan.yaml' },
        ],
        produces: [
          { path: 'project/inputs/extracted/prd/prd-merged.md' },
        ],
      },
      {
        id: 'merge-judge', cell: '10-merge-judge.md', title: '合并裁决执行', frozen: false,
        consumes: [
          { path: 'project/inputs/extracted/prd/prd-merged.md' },
        ],
        produces: [
          { path: 'project/inputs/extracted/prd/prd-merged.md' },
          { path: 'project/inputs/extracted/prd/adjudicate-audit.json' },
        ],
      },
      {
        id: 'pre-gate', cell: '11-pre-gate.md', title: '臆造值前置拦截', frozen: false,
        consumes: [
          { path: 'project/inputs/extracted/prd/prd-merged.md' },
        ],
        produces: [],
      },
      {
        id: 'generate-spawn', cell: '12-generate-spawn.md', title: 'PRD 章节生成', frozen: false,
        consumes: [
          { path: 'project/inputs/extracted/prd/prd-merged.md' },
          { path: 'project/inputs/extracted/prd/batch-plan.yaml' },
        ],
        produces: [
          { item: '利益相关方需求清单', path: 'project/specs/prd/prd-*.md' },
        ],
      },
      {
        id: 'review-spawn', cell: '13-review-spawn.md', title: 'PRD 三通道复核', frozen: false,
        consumes: [
          { path: 'project/inputs/extracted/prd/prd-merged.md' },
          { path: 'project/specs/prd' },
        ],
        produces: [
          { path: 'project/specs/prd/review-report-*.md' },
        ],
      },
      {
        id: 'verify', cell: '14-verify.md', title: '全量质量终验', frozen: false,
        consumes: [
          { path: 'project/inputs/extracted/prd/prd-merged.md' },
          { path: 'project/specs/prd' },
        ],
        produces: [],
      },
      {
        id: 'finalize', cell: '15-finalize.md', title: '定稿提交收口', frozen: false,
        consumes: [
          { path: 'project/specs/prd' },
        ],
        produces: [],
      },
    ],
  },
  {
    id: 'sys-analysis',
    title: '系统需求分析',
    aspice: 'SYS.2',
    group: 'requirements',
    steps: [
      {
        id: 'brief-gen', cell: '01-brief-gen.md', title: '❄ 批次方案确认', frozen: true,
        consumes: [
          { path: 'project/specs/prd' },
          { path: 'project/config/yxspec.json' },
          { path: 'project/inputs/clarify' },
        ],
        produces: [
          { path: 'project/inputs/extracted/sys/sys-briefing.yaml' },
        ],
      },
      {
        id: 'worker-spawn', cell: '02-worker-spawn.md', title: '需求派生派发', frozen: false,
        consumes: [
          { path: 'project/inputs/extracted/sys/sys-briefing.yaml' },
          { path: 'project/specs/prd' },
          { path: 'project/config/yxspec.json' },
        ],
        produces: [
          { path: 'project/inputs/extracted/sys/sys-extract-batch*-checked.md' },
          { path: 'project/inputs/extracted/sys/quality-report-batch*.md' },
          { path: 'project/inputs/extracted/sys/prd-valid-ids.txt' },
        ],
      },
      {
        id: 'finalizer-merge', cell: '03-finalizer-merge.md', title: '定稿合并汇总', frozen: false,
        consumes: [
          { path: 'project/inputs/extracted/sys' },
          { path: 'project/specs/prd' },
          { path: 'project/inputs/extracted/sys/prd-valid-ids.txt' },
        ],
        produces: [
          { path: 'project/inputs/extracted/sys/sys-merged.yaml' },
          { path: 'project/inputs/extracted/sys/sys-maps.yaml' },
          { item: '系统需求规格书', path: 'project/specs/sys/sys-req-*.md' },
        ],
      },
      {
        id: 'quality-merge', cell: '04-quality-merge.md', title: '质量汇总判定', frozen: false,
        consumes: [
          { path: 'project/inputs/extracted/sys' },
          { path: 'project/specs/sys' },
        ],
        produces: [
          { item: '系统需求分析结果', path: 'project/inputs/extracted/sys/quality-summary.md' },
        ],
      },
      {
        id: 'cr-close', cell: '05-cr-close.md', title: '变更回填收口', frozen: false,
        consumes: [
          { path: 'project/specs/sys' },
        ],
        produces: [
          { path: 'project/inputs/extracted/sys/cr-close-status.json' },
        ],
      },
    ],
  },
  {
    id: 'sys-arch',
    title: '系统架构设计',
    aspice: 'SYS.3',
    group: 'design',
    steps: [
      {
        id: 'brief-gen', cell: '01-brief-gen.md', title: '❄ 架构备料确认', frozen: true,
        consumes: [
          { path: 'project/specs/sys' },
          { path: 'project/config/yxspec.json' },
        ],
        produces: [
          { path: 'project/inputs/extracted/sys/sys-arch-brief.md' },
        ],
      },
      {
        id: 'arch-spawn', cell: '02-arch-spawn.md', title: '架构设计派发', frozen: false,
        consumes: [
          { path: 'project/inputs/extracted/sys/sys-arch-brief.md' },
          { path: 'project/specs/sys' },
        ],
        produces: [
          { item: '系统架构设计说明书', path: 'project/specs/sys/sys-arch-*.md' },
        ],
      },
      {
        id: 'arch-verify', cell: '03-arch-verify.md', title: '架构独立复核', frozen: false,
        consumes: [
          { path: 'project/specs/sys' },
          { path: 'project/config/yxspec.json' },
        ],
        produces: [
          { path: 'project/specs/sys/sys-arch-qa-*.md' },
        ],
      },
      {
        id: 'cr-close', cell: '04-cr-close.md', title: '变更回填收口', frozen: false,
        consumes: [
          { path: 'project/specs/sys' },
        ],
        produces: [
          { path: 'project/inputs/extracted/sys/cr-close-status.json' },
        ],
      },
    ],
  },
  {
    id: 'swe-analysis',
    title: '软件需求分析',
    aspice: 'SWE.1',
    group: 'requirements',
    steps: [
      {
        id: 'gen-config', cell: '01-gen-config.md', title: '软件配置生成', frozen: false,
        consumes: [
          { path: 'project/specs/parsed_ui_ue' },
          { path: 'project/config/uiue-screen-map.json' },
          { path: 'project/config/swe-track-map.json' },
        ],
        produces: [
          { path: 'project/inputs/extracted/swe-swr/swe-swr-config.base.yaml' },
          { path: 'project/inputs/extracted/swe-swr/prd_index.json' },
        ],
      },
      {
        id: 'parse-prd', cell: '02-parse-prd.md', title: '需求索引解析', frozen: false,
        consumes: [
          { path: 'project/inputs/extracted/swe-swr/swe-swr-config.yaml' },
        ],
        produces: [
          { path: 'project/inputs/extracted/swe-swr/prd_index.json' },
        ],
      },
      {
        id: 'doc-anchor-index', cell: '03-doc-anchor-index.md', title: '文档锚点索引', frozen: false,
        consumes: [
          { path: 'project/inputs/extracted/swe-swr/swe-swr-config.yaml' },
        ],
        produces: [
          { path: 'project/inputs/extracted/swe-swr/doc_anchor_index.json' },
        ],
      },
      {
        id: 'uiue-link', cell: '03a-uiue-link.md', title: '❄ 交互链路挂接', frozen: true,
        consumes: [
          { path: 'project/inputs/extracted/swe-swr/swe-swr-config.yaml' },
          { path: 'project/inputs/extracted/swe-swr/prd_index.json' },
          { path: 'project/config/uiue-screen-map.json' },
          { path: 'project/specs/protocols' },
        ],
        produces: [
          { path: 'project/inputs/extracted/swe-swr/uiue_facts.json' },
          { path: 'project/inputs/extracted/swe-swr/uiue_link_matrix.json' },
        ],
      },
      {
        id: 'shard-plan', cell: '04-shard-plan.md', title: '❄ 分域方案确认', frozen: true,
        consumes: [
          { path: 'project/inputs/extracted/swe-swr/swe-swr-config.yaml' },
        ],
        produces: [
          { path: 'project/inputs/extracted/swe-swr/shard_plan.json' },
        ],
      },
      {
        id: 'brief-gen', cell: '05-brief-gen.md', title: '域简报生成', frozen: false,
        consumes: [
          { path: 'project/inputs/extracted/swe-swr/swe-swr-config.yaml' },
          { path: 'project/inputs/extracted/swe-swr/prd_index.json' },
        ],
        produces: [
          { path: 'project/inputs/extracted/swe-swr/swe-swr-brief-*.md' },
        ],
      },
      {
        id: 'worker-spawn', cell: '06-worker-spawn.md', title: '域并行派发', frozen: false,
        consumes: [
          { path: 'project/inputs/extracted/swe-swr/swe-swr-config.yaml' },
          { path: 'project/inputs/extracted/swe-swr/prd_index.json' },
          { path: 'project/inputs/extracted/swe-swr' },
        ],
        produces: [
          { path: 'project/inputs/extracted/swe-swr/worker_prompts.json' },
          { path: 'project/inputs/extracted/swe-swr/swe-swr-partial-*.md' },
        ],
      },
      {
        id: 'merge', cell: '07-merge.md', title: '需求合并编号', frozen: false,
        consumes: [
          { path: 'project/inputs/extracted/swe-swr/swe-swr-config.yaml' },
          { path: 'project/inputs/extracted/swe-swr/prd_index.json' },
          { path: 'project/inputs/extracted/swe-swr' },
        ],
        produces: [
          { item: '软件需求规格书', path: 'project/specs/sw-srs/sw-srs-*.md' },
          { path: 'project/specs/sw-srs/id-map-*.json' },
        ],
      },
      {
        id: 'verify', cell: '08-verify.md', title: '软件需求终验', frozen: false,
        consumes: [
          { path: 'project/inputs/extracted/swe-swr/swe-swr-config.yaml' },
          { path: 'project/inputs/extracted/swe-swr/prd_index.json' },
          { path: 'project/specs/sw-srs' },
        ],
        produces: [
          { item: '软件需求分析结果', path: 'project/specs/sw-srs/verify-*.md' },
        ],
        gateScript: '.agents/skills/yxspec-swe-analysis/scripts/verify-swr-audit.py',
      },
      {
        id: 'cr-finalize', cell: '09-cr-finalize.md', title: '变更回填定稿', frozen: false,
        consumes: [
          { path: 'project/specs/sw-srs' },
        ],
        produces: [
          { path: 'project/inputs/extracted/swe-swr/cr-finalize-status.json' },
          { path: 'project/specs/sw-srs/sw-srs-*.md' },
        ],
      },
    ],
  },
  {
    id: 'swe-arch',
    title: '软件架构设计',
    aspice: 'SWE.2',
    group: 'design',
    steps: [
      {
        id: 'mapping', cell: '01-mapping.md', title: 'SWR→模块映射', frozen: false,
        consumes: [],
        produces: [
          { path: 'project/inputs/extracted/swe-arch/baseline-modules.json' },
          { path: 'project/inputs/extracted/swe-arch/code-module-inventory.json' },
          { path: 'project/inputs/extracted/swe-arch/mod-swr-mapping.json' },
        ],
      },
      {
        id: 'impl-judge', cell: '02-impl-judge.md', title: '实现度精判', frozen: false,
        consumes: [
          { path: 'project/inputs/extracted/swe-arch/mod-swr-mapping.json' },
        ],
        produces: [
          { path: 'project/inputs/extracted/swe-arch/swr-impl-candidates.json' },
          { path: 'project/inputs/extracted/swe-arch/swr-impl-symbols.json' },
        ],
      },
      {
        id: 'freeze', cell: '03-freeze.md', title: '❄ 映射冻结', frozen: true,
        consumes: [
          { path: 'project/inputs/extracted/swe-arch/mod-swr-mapping.json' },
          { path: 'project/inputs/extracted/swe-arch/swr-impl-candidates.json' },
          { path: 'project/inputs/extracted/swe-arch/swr-impl-symbols.json' },
          { path: 'project/inputs/extracted/swe-arch/baseline-modules.json' },
          { path: 'project/inputs/extracted/swe-arch/code-module-inventory.json' },
        ],
        produces: [
          { path: 'project/inputs/extracted/swe-arch/sw-arch-framework-preview.md' },
          { path: 'project/inputs/extracted/swe-arch/sw-arch-mapping-review.md' },
        ],
        gateScript: '.agents/skills/yxspec-swe-arch/scripts/freeze-user-confirm.py',
      },
      {
        id: 'contract', cell: '04-contract.md', title: '❄ 契约冻结', frozen: true,
        consumes: [
          { path: 'project/inputs/extracted/swe-arch/sw-arch-framework-preview.md' },
        ],
        produces: [
          { path: 'project/inputs/extracted/swe-arch/mod-swr-mapping.json' },
        ],
      },
      {
        id: 'docgen', cell: '05-docgen.md', title: '架构文档生成', frozen: false,
        consumes: [
          { item: '软件接口描述', path: 'project/inputs/extracted/swe-arch/sw-arch-if-contract.json' },
        ],
        produces: [
          { item: '软件架构设计说明书', path: 'project/specs/sw-arch/sw-arch-*.md' },
          { path: 'project/inputs/extracted/swe-arch/sw-arch-if-contract.json' },
        ],
      },
      {
        id: 'cr-finalize', cell: '06-cr-finalize.md', title: 'CR 收尾', frozen: false,
        consumes: [],
        produces: [
          { path: 'project/inputs/extracted/swe-arch/cr-finalize-status.json' },
        ],
      },
    ],
  },
  {
    id: 'swe-coding-plan',
    title: '编码计划',
    aspice: 'SWE.3',
    group: 'implementation',
    steps: [
      {
        id: 'contract-slice', cell: '01-contract-slice.md', title: '模块切片备料', frozen: false,
        consumes: [],
        produces: [
          { path: 'project/tasks/coding-*/coding-plan-index.md' },
        ],
      },
      {
        id: 'plan-dispatch', cell: '02-plan-dispatch.md', title: '编码计划派发', frozen: false,
        consumes: [
          { path: 'project/tasks' },
        ],
        produces: [
          { path: 'project/tasks/coding-*/plan/coding-plan-mod-*.md' },
        ],
      },
      {
        id: 'unresolved-resolve', cell: '03-unresolved-resolve.md', title: '未决项决议', frozen: false,
        consumes: [
          { path: 'project/tasks' },
        ],
        produces: [
          { path: 'project/tasks/coding-*/plan/.spawn/auto_resolve_result.json' },
        ],
      },
      {
        id: 'report', cell: '04-report.md', title: '批次完成报告', frozen: false,
        consumes: [],
        produces: [],
      },
    ],
  },
  {
    id: 'swe-unit-verify',
    title: '单元验证',
    aspice: 'SWE.4',
    group: 'verification',
    steps: [
      {
        id: 'module-list-confirm', cell: '01-module-list-confirm.md', title: '❄ 模块清单确认', frozen: true,
        consumes: [
          { path: 'project/specs/sw-arch' },
          { path: 'project/source' },
          { path: 'project/tests' },
        ],
        produces: [
          { path: 'project/tasks/task_sw_ut.json' },
        ],
      },
      {
        id: 'dep-analysis', cell: '02-dep-analysis.md', title: '依赖原型分析', frozen: false,
        consumes: [
          { path: 'project/tasks' },
          { path: 'project/specs/sw-arch' },
          { path: 'project/specs/sw-arch/sw-if' },
          { caliber: 'c', path: 'project/source/app_src' },
        ],
        produces: [
          { path: 'project/inputs/extracted/swe-ut/dep-mod-*.json' },
        ],
      },
      {
        id: 'scenario-derive', cell: '03-scenario-derive.md', title: '场景矩阵推导', frozen: false,
        consumes: [
          { path: 'project/tasks' },
          { path: 'project/inputs/extracted/swe-ut' },
        ],
        produces: [
          { path: 'project/inputs/extracted/swe-ut/mod-*-scenarios.md' },
        ],
      },
      {
        id: 'brief-pack', cell: '04-brief-pack.md', title: '简报包组装', frozen: false,
        consumes: [
          { path: 'project/tasks' },
          { path: 'project/inputs/extracted/swe-ut' },
        ],
        produces: [
          { path: 'project/inputs/extracted/swe-ut/sw-ut-brief-mod-*.md' },
        ],
      },
      {
        id: 'spawn-ut-workers', cell: '05-spawn-ut-workers.md', title: '单测生成派发', frozen: false,
        consumes: [
          { path: 'project/tasks' },
          { path: 'project/inputs/extracted/swe-ut' },
        ],
        produces: [
          { caliber: 'c', path: 'project/tests/unit/test_*.c' },
          { path: 'project/tests/reports/traceability/mod-*_trace.yml' },
        ],
      },
      {
        id: 'build-coverage-gate', cell: '06-build-coverage-gate.md', title: '编译覆盖率门', frozen: false,
        consumes: [
          { path: 'project/tasks' },
          { path: 'project/inputs/extracted/swe-ut' },
          { path: 'project/tests/unit' },
        ],
        produces: [
          { caliber: 'c', item: '覆盖率报告', path: 'project/tests/reports/coverage/*.info' },
        ],
      },
      {
        id: 'report', cell: '07-report.md', title: '单测报告汇总', frozen: false,
        consumes: [
          { path: 'project/tasks' },
          { path: 'project/tests/reports/coverage' },
          { path: 'project/tests/reports' },
          { path: 'project/tests/reports/traceability' },
        ],
        produces: [
          { path: 'project/tests/reports/coverage/mod-*-result.json' },
          { path: 'project/tests/reports/sw-ut-mod-*.md' },
          { item: '软件单元验证结果记录', path: 'project/specs/ts-ut-*.md' },
        ],
      },
    ],
  },
  {
    id: 'swe-integration-verify',
    title: '集成验证',
    aspice: 'SWE.5',
    group: 'verification',
    steps: [
      {
        id: 'sandbox-prepare', cell: '01-sandbox-prepare.md', title: '❄ 沙盒准备确认', frozen: true,
        consumes: [
          { caliber: 'c', path: 'project/source/app_src' },
          { caliber: 'c', path: 'project/source/app_src/app/app_main.c' },
        ],
        produces: [
          { path: 'project/tasks/.it-sandbox-meta.json' },
        ],
      },
      {
        id: 'gate-check', cell: '02-gate-check.md', title: '五门前置检查', frozen: false,
        consumes: [
          { path: 'project/specs/sw-arch' },
          { path: 'project/specs/sw-arch/sw-if' },
          { caliber: 'c', path: 'project/tests/CMakeLists.txt' },
          { caliber: 'c', path: 'project/tests/integration/CMakeLists.txt' },
          { caliber: 'c', path: 'project/tests/reports/generate_it_report.py' },
          { caliber: 'c', path: 'project/source/app_src/al/linux' },
        ],
        produces: [
          { path: 'project/traceability/invocations/swe-integration-verify/gate.json' },
        ],
      },
      {
        id: 'grouping', cell: '03-grouping.md', title: '❄ 集成分组确认', frozen: true,
        consumes: [
          { path: 'project/specs/sw-arch' },
          { path: 'project/specs/sw-arch/sw-if' },
          { caliber: 'c', path: 'project/source/app_src/app/app_main.c' },
          { path: 'project/tasks/.it-sandbox-meta.json' },
        ],
        produces: [
          { path: 'project/inputs/extracted/swe-it/derive-inventory.json' },
          { path: 'project/inputs/extracted/swe-it/it-grouping-proposal.md' },
        ],
      },
      {
        id: 'brief-pack', cell: '04-brief-pack.md', title: '集成简报包', frozen: false,
        consumes: [
          { path: 'project/inputs/extracted/swe-it' },
          { path: 'project/tasks/.it-sandbox-meta.json' },
          { path: 'project/specs/sw-arch/sw-if' },
        ],
        produces: [
          { path: 'project/inputs/extracted/swe-it/brief-groups.json' },
          { path: 'project/inputs/extracted/swe-it/sw-it-brief-*.md' },
        ],
      },
      {
        id: 'spawn-it-workers', cell: '05-spawn-it-workers.md', title: '❄ 集成用例派发', frozen: true,
        consumes: [
          { path: 'project/inputs/extracted/swe-it' },
          { path: 'project/tasks/.it-sandbox-meta.json' },
          { caliber: 'c', path: 'project/tests/integration/CMakeLists.txt' },
        ],
        produces: [
          { path: 'project/tasks/task_sw_it.json' },
          { caliber: 'c', path: 'project/tests/integration/test_it_*.c' },
        ],
      },
      {
        id: 'build-run', cell: '06-build-run.md', title: '编译运行修复', frozen: false,
        consumes: [
          { path: 'project/tests/integration' },
          { path: 'project/tasks/task_sw_it.json' },
        ],
        produces: [
          { path: 'project/tests/build' },
        ],
      },
      {
        id: 'report', cell: '07-report.md', title: '集成报告汇总', frozen: false,
        consumes: [
          { path: 'project/tasks/task_sw_it.json' },
          { caliber: 'c', path: 'project/tests/reports/generate_it_report.py' },
          { path: 'project/tests/reports/traceability' },
        ],
        produces: [
          { path: 'project/tests/reports/sw-it-*.md' },
          { item: '软件集成验证报告', path: 'project/specs/ts-it-*.md' },
        ],
      },
    ],
  },
  {
    id: 'sqt-strategy',
    title: '测试策略方案',
    aspice: 'SYS.5',
    group: 'verification',
    steps: [
      {
        id: 'fresh-archive', cell: '01-fresh-archive.md', title: '旧产物隔离归档', frozen: false,
        consumes: [
          { path: 'project/config/yxspec.json' },
        ],
        produces: [
          { path: 'project/.fresh-archive' },
        ],
      },
      {
        id: 'gate-check', cell: '02-gate-check.md', title: '策略门控检查', frozen: false,
        consumes: [
          { path: 'project/config/yxspec.json' },
          { path: 'project/specs/prd' },
          { path: 'project/specs/sys' },
          { path: 'project/inputs/parsed' },
        ],
        produces: [
          { path: 'project/inputs/extracted/sqt-strategy/gate-status.json' },
        ],
      },
      {
        id: 'tp-render', cell: '03-tp-render.md', title: '测试策略生成', frozen: false,
        consumes: [
          { path: 'project/specs/sqt-tp' },
          { path: 'project/traceability/mounts/templates/sqt-tp.md.tpl' },
          { path: 'project/specs/sqt-tp/step_capability.md' },
          { path: 'project/specs/sqt-tp/stimulus_observation_map.md' },
          { path: 'project/specs/sqt-tp/peripheral_skill_capability_api.md' },
          { path: 'project/inputs/extracted/sqt-strategy/gate-status.json' },
          { path: 'project/specs/prd' },
          { path: 'project/specs/sys' },
          { path: 'project/inputs/parsed' },
        ],
        produces: [
          { item: '系统验证规范', path: 'project/specs/sqt-tp/sqt-tp-*.md' },
          { path: 'project/inputs/extracted/sqt-strategy/tp-structure-audit.json' },
        ],
      },
      {
        id: 'cr-finalize', cell: '04-cr-finalize.md', title: '变更回填定稿', frozen: false,
        consumes: [
          { path: 'project/specs/sqt-tp' },
          { path: 'project/changes' },
        ],
        produces: [
          { path: 'project/inputs/extracted/sqt-strategy/cr-finalize-status.json' },
        ],
      },
    ],
  },
]

/** Shape of the deployment's `swe-track-map.json` we consume. */
interface TrackMapFile {
  tracks?: unknown
  domain_targets?: unknown
  domain_targets_evidence?: unknown
}

/** An error's message, for a value that may be anything. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * What one metadata field holds now, when it holds something a form can start from.
 *
 * Only text is offered back: a field the standard rejected holds a value of the wrong kind, and
 * handing that value to a text input would be offering the wrong starting point rather than none.
 */
function metadataTextOf(metadata: Record<string, unknown>, name: string): { value?: string } {
  const held = metadata[name]
  return typeof held === 'string' && held.length > 0 ? { value: held } : {}
}

/** The subset of a project's `yxspec.json` this service consumes. */
interface ProjectConfigFile {
  spec_id?: unknown
  project_name?: unknown
  customer?: unknown
  product_type?: unknown
  mode?: unknown
  inputs?: unknown
  adopted?: unknown
  bindings?: unknown
  caliber?: unknown
}

/** Coerce a config value to a non-empty string, or `undefined`. */
/**
 * The Session an agent is working in, when it carries one.
 *
 * The step record is keyed by the Session rather than by the agent, because a restart rebuilds
 * the agent and mints it a new identity while the Session id is what survives.
 * @param agent - the agent a call belongs to.
 * @returns the Session id, or undefined for an agent that carries none.
 */
function sessionIdOf(agent: object): string | undefined {
  const session = (agent as { readonly session?: { readonly id?: unknown } }).session?.id
  return typeof session === 'string' ? session : undefined
}

function asText(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * Read the project's own `yxspec.json` and project out the identity fields. A missing or
 * malformed file yields `undefined` rather than throwing: identity is reporting metadata,
 * and a deployment without it still gates correctly on the stage model.
 * @param path - absolute path to the project config.
 * @returns the identity fields the file declares, or `undefined`.
 */
function readProjectDeclaration(path: string): ProjectConfigFile | undefined {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  return typeof parsed === 'object' && parsed !== null ? parsed as ProjectConfigFile : undefined
}

/**
 * How a project's artifacts come to exist, as its own file declares it.
 *
 * An undeclared mode is `greenfield`: a project that says nothing about holding documents
 * is one whose artifacts are this system's output, which is the stricter reading.
 * @param declared - the `mode` value the file carried.
 * @returns the mode.
 * @throws Error when the file names a mode the seam does not define.
 */
function asMode(declared: unknown): YxspecMode {
  if (declared === undefined) return 'greenfield'
  if (declared === 'greenfield' || declared === 'brownfield') return declared
  throw new Error(`yxspec: yxspec.json 的 mode 只能是 greenfield 或 brownfield，收到「${String(declared)}」。`)
}

/**
 * The information items a project satisfies with documents it already holds, as the project's
 * own file declares them.
 *
 * An adoption naming an item the standard does not define is rejected rather than
 * ignored: the project is claiming a conformance obligation against nothing, and a silent
 * skip would leave the gate reading the declared path the operator meant to replace.
 * @param declared - the `adopted` value the file carried.
 * @returns the adoptions, each declared by the project.
 * @throws Error when an entry is malformed or names an unknown item.
 */
function asAdoptions(declared: unknown): readonly YxspecAdoption[] {
  if (declared === undefined) return []
  if (!Array.isArray(declared)) {
    throw new Error('yxspec: yxspec.json 的 adopted 必须是数组，每项形如 { "item": "…", "path": "…" }。')
  }
  return declared.map((entry) => {
    const record = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<string, unknown>
    const item = asText(record.item)
    const path = asText(record.path)
    if (item === undefined || path === undefined) {
      throw new Error('yxspec: adopted 的每一项都必须同时给出 item 与 path。')
    }
    // The name is the identity: a VDA category code is shared by several items of one
    // process, so only the name says which work product the project is binding.
    if (informationItemByName(item) === undefined) {
      throw new Error(`yxspec: adopted 声明了信息项「${item}」，但标准目录中没有这一项。`)
    }
    return { item, path, source: 'declared' }
  })
}

/**
 * Point every adopted item's artifact at the document the project bound it to.
 *
 * An adoption replaces where the artifact is looked for, so the ledger, the gate, and the
 * step driver all read the document the project actually holds without any of them
 * learning what an adoption is. The path a greenfield project would have generated is
 * dropped for that item: a project that has the document is not going to produce it again,
 * and a check that read both would pass on whichever landed first.
 * @param stages - the resolved stage model.
 * @param adoptions - the project's adoptions.
 * @returns the stage model with adopted artifacts bound to their documents.
 */
function applyAdoptions(
  stages: readonly YxspecStage[],
  adoptions: readonly YxspecAdoption[],
): readonly YxspecStage[] {
  if (adoptions.length === 0) return stages
  const bound = new Map(adoptions.map(adoption => [adoption.item, adoption.path]))
  return stages.map(stage => ({
    ...stage,
    steps: stage.steps.map(step => ({
      ...step,
      consumes: step.consumes.map(artifact => bindArtifact(artifact, bound)),
      produces: step.produces.map(artifact => bindArtifact(artifact, bound)),
    })),
  }))
}

/** Rebind one artifact when the project adopted the item it realizes. */
function bindArtifact(artifact: YxspecArtifact, bound: ReadonlyMap<string, string>): YxspecArtifact {
  const to = artifact.item === undefined ? undefined : bound.get(artifact.item)
  return to === undefined ? artifact : { ...artifact, path: to }
}

/**
 * Point every bound artifact at the path this project keeps it under.
 *
 * A binding addresses the paths no information item covers — the products a flow passes
 * between its own steps — so a project that names them its own way is read where it wrote
 * them. Like an adoption it is a rebinding at model resolution: the gate, the ledger, the
 * step driver, and the Remote view read the resolved model and none of them learns what a
 * binding is. Unlike an adoption it claims nothing about the artifact existing; that stays
 * the ledger's answer for the bound path.
 * @param stages - the resolved stage model.
 * @param bindings - the project's declared bindings.
 * @returns the stage model with every bound path replaced.
 */
function applyBindings(
  stages: readonly YxspecStage[],
  bindings: readonly YxspecBinding[],
): readonly YxspecStage[] {
  if (bindings.length === 0) return stages
  const bound = new Map(bindings.map(binding => [binding.from, binding.to]))
  const rebind = (artifact: YxspecArtifact): YxspecArtifact => {
    const to = bound.get(artifact.path)
    return to === undefined ? artifact : { ...artifact, path: to }
  }
  return stages.map(stage => ({
    ...stage,
    steps: stage.steps.map(step => ({
      ...step,
      consumes: step.consumes.map(rebind),
      produces: step.produces.map(rebind),
    })),
  }))
}

/**
 * The paths a project keeps under names of its own, as its file declares them.
 *
 * A binding is rejected rather than ignored when it is malformed, and rejected at
 * construction when it names a path no step declares: a binding that matched nothing would
 * leave the flow reading a path the project meant to replace, which is the misconfiguration
 * the loud failure exists to surface.
 * @param declared - the `bindings` value the file carried.
 * @returns the bindings, each declared by the project.
 * @throws Error when an entry is malformed.
 */
function asBindings(declared: unknown): readonly YxspecBinding[] {
  if (declared === undefined) return []
  if (!Array.isArray(declared)) {
    throw new Error('yxspec: yxspec.json 的 bindings 必须是数组，每项形如 { "from": "…", "to": "…" }。')
  }
  return declared.map((entry) => {
    const record = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<string, unknown>
    const from = asText(record.from)
    const to = asText(record.to)
    if (from === undefined || to === undefined) {
      throw new Error('yxspec: bindings 的每一项都必须同时给出 from 与 to。')
    }
    return { from, to }
  })
}

/**
 * The input documents a project runs its process for, as its file declares them.
 *
 * An entry that is malformed is rejected rather than ignored, and so is one whose id repeats:
 * the id addresses an input everywhere it is read — the tree it runs in, the row an operator
 * clicks, the instance a session works in — so a duplicate would silently make two inputs one.
 * @param declared - the `inputs` value the file carried.
 * @returns the declared inputs, in declaration order.
 * @throws Error when an entry is malformed or an id repeats.
 */
function asInputs(declared: unknown): readonly YxspecInput[] {
  if (declared === undefined) return []
  if (!Array.isArray(declared)) {
    throw new Error('yxspec: yxspec.json 的 inputs 必须是数组，每项形如 { "id": "…", "title": "…", "document": "…", "tree": "…" }。')
  }
  const seen = new Set<string>()
  return declared.map((entry) => {
    const record = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<string, unknown>
    const id = asText(record.id)
    const title = asText(record.title)
    const document = asText(record.document)
    const tree = asText(record.tree)
    if (id === undefined || title === undefined || document === undefined || tree === undefined) {
      throw new Error('yxspec: inputs 的每一项都必须同时给出 id、title、document 与 tree。')
    }
    if (seen.has(id)) throw new Error(`yxspec: inputs 的 id「${id}」重复。`)
    seen.add(id)
    return { id, title, document, tree }
  })
}

/**
 * Reject a binding that names a path no stage declares.
 *
 * Every declared path in the model is a path some reader gates on, so a binding whose `from`
 * matches nothing is a statement about nothing: the operator meant to move an artifact and
 * would otherwise keep reading the path they meant to replace.
 * @param stages - the declared stage model.
 * @param bindings - the project's declared bindings.
 * @throws Error when a binding names a path the model does not declare.
 */
function assertBoundPaths(stages: readonly YxspecStage[], bindings: readonly YxspecBinding[]): void {
  if (bindings.length === 0) return
  const declared = new Map<string, number>()
  for (const stage of stages) {
    for (const step of stage.steps) {
      for (const artifact of [...step.consumes, ...step.produces]) {
        declared.set(artifact.path, (declared.get(artifact.path) ?? 0) + 1)
      }
    }
  }
  for (const binding of bindings) {
    if (declared.has(binding.from)) continue
    throw new Error(
      `yxspec: yxspec.json 的 bindings 声明了路径「${binding.from}」，但阶段模型没有声明它。`,
    )
  }
}

/**
 * The toolchain caliber a project declares for itself.
 *
 * The vocabulary is open — a deployment tags its own model, and this service never validates a
 * caliber against a catalog — so only the declaration's kind is checked. A value that is not
 * text is a malformed statement rather than a caliber no artifact carries, and reading it as
 * "none declared" would silently enforce paths the project meant to exclude.
 * @param declared - the `caliber` value the file carried.
 * @returns the caliber, or `undefined` when the file declares none.
 * @throws Error when the file states one that is not a non-empty string.
 */
function asCaliber(declared: unknown): string | undefined {
  if (declared === undefined) return undefined
  const text = asText(declared)
  if (text === undefined) {
    throw new Error(`yxspec: yxspec.json 的 caliber 必须是非空字符串，收到「${String(declared)}」。`)
  }
  return text
}

/**
 * Drop the artifacts of a toolchain caliber the project does not work in.
 *
 * The shipped stage model carries one template's paths beside the caliber-neutral ones, and a
 * project declares the caliber its sources, tests, and verification tooling belong to. An
 * artifact tagged with another caliber leaves the model the project reads, so no step
 * declares it and no gate asks for it: a project that will never hold
 * `project/source/app_src/app/app_main.c` is not stopped by a step that wanted it.
 *
 * An adopted item stays whatever its caliber, because an adoption answers exactly the
 * question the caliber was raised for — the project holds that document already.
 * @param stages - the resolved stage model.
 * @param caliber - the caliber the project declared, or `undefined` to keep every artifact.
 * @param adopted - the information items the project satisfies with a document it holds.
 * @returns the stage model without the artifacts of another caliber.
 */
function applyCaliber(
  stages: readonly YxspecStage[],
  caliber: string | undefined,
  adopted: ReadonlySet<string>,
): readonly YxspecStage[] {
  if (caliber === undefined) return stages
  const kept = (artifact: YxspecArtifact): boolean =>
    artifact.caliber === undefined || artifact.caliber === caliber
    || (artifact.item !== undefined && adopted.has(artifact.item))
  return stages.map(stage => ({
    ...stage,
    steps: stage.steps.map(step => ({
      ...step,
      consumes: step.consumes.filter(kept),
      produces: step.produces.filter(kept),
    })),
  }))
}

function readProjectIdentity(path: string): Partial<YxspecSpecIdentity> | undefined {
  const parsed = readProjectDeclaration(path)
  if (parsed === undefined) return undefined
  const out: { specId?: string; projectName?: string; customer?: string; productType?: string } = {}
  const specId = asText(parsed.spec_id)
  const projectName = asText(parsed.project_name)
  const customer = asText(parsed.customer)
  const productType = asText(parsed.product_type)
  if (specId !== undefined) out.specId = specId
  if (projectName !== undefined) out.projectName = projectName
  if (customer !== undefined) out.customer = customer
  if (productType !== undefined) out.productType = productType
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * The YXSpec domain service. Read-mostly: consumers gate on it, it does not gate on them.
 */
export class YxspecService extends Service {
  // The Loader reads config metadata from the class for a service plugin, so the
  // schema lives here rather than as a module-level `export const Config` — the
  // latter would be a fifth value export beside the default-exported class.
  static Config = Config

  private readonly workspaceRoot: string
  private readonly mode: YxspecMode
  /** The adoptions the project's own file declares; recorded ones are merged over them. */
  private readonly declaredAdoptions: readonly YxspecAdoption[]
  /** The paths the project keeps under names of its own, as its file declares them. */
  private readonly bindings: readonly YxspecBinding[]
  /** The input documents this project runs its own process for. */
  private readonly declaredInputs: readonly YxspecInput[]
  /** The inputs an operator added through the host; merged over the file's own declarations. */
  private recordedInputs: readonly YxspecInput[] = []
  /** The input records this host holds; absent on a deployment that mounts no domain storage. */
  private inputsTable?: KvTable<string, InputRecord>
  /** Resolves when the input store has opened, or while none is mounted. */
  private inputStoreOpening?: Promise<void>
  /** Why the store did not open, when it failed; reported instead of "not mounted". */
  private inputStoreError?: string
  /** The step records this host holds; absent on a deployment that mounts no domain storage. */
  private activeStepTable?: KvTable<string, ActiveStepRecord>
  /** Steps restored from those records, by Session — what arms the gate again after a restart. */
  private readonly restoredSteps = new Map<string, { stageId: string; stepId: string }>()
  /** The toolchain caliber the project works in, or `undefined` for a model that names none. */
  private readonly caliber: string | undefined
  /** The stage model as declared, before any adoption rebinds an artifact path. */
  private readonly declaredStages: readonly YxspecStage[]
  private adoptions: readonly YxspecAdoption[]
  private stageModel: readonly YxspecStage[]
  /** The adoption records this host holds; absent on a deployment that mounts no domain storage. */
  private adoptionsTable?: KvTable<string, AdoptionRecord>
  /** Resolves when the adoption store has opened, or while none is mounted. */
  private adoptionStoreOpening?: Promise<void>
  /** Why the adoption store did not open, when it failed; reported instead of "not mounted". */
  private adoptionStoreError?: string
  private readonly trackMapPath: string
  private readonly identity: YxspecSpecIdentity
  private domainCache: readonly YxspecDomainTarget[] | undefined
  /** Per-agent active step, keyed by an identity minted onto the agent object. */
  private readonly activeSteps = new Map<string, { stageId: string; stepId: string }>()
  private agentSeq = 0

  /**
   * @param ctx - the owning context.
   * @param config - resolved deployment configuration.
   */
  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'yxspec')
    // The configured root is the project's repository; the process itself lives in the tree
    // that carries the project's declaration, which is that root or the documentation tree
    // beside it (§PROJECT_TREE_ROOTS). Every path this service resolves — the model, the
    // identity, the artifacts a step declares — is relative to that tree, so a project that
    // keeps its deliveries under `YX_Docs` is read where it wrote them.
    const registered = resolve(config.workspaceRoot ?? process.cwd())
    this.workspaceRoot = resolveProjectTree(registered) ?? registered
    this.trackMapPath = config.trackMapPath ?? 'project/config/swe-track-map.json'

    // Identity resolution order: explicit config → project's own yxspec.json → placeholder.
    // Reading the project file means a deployment does not restate what the project already
    // declares, while an explicit config key still wins for a test or an override.
    //
    // The file itself is located through the shared candidate resolution rather than a single
    // literal path, so this service, the tool guards that call `declaresYxspecProcess`, and the
    // wizard's document enumeration all read the *same* file. An explicit `projectConfigPath`
    // is honored verbatim: a deployment naming its own location is not asking for the fallback
    // to be searched underneath it.
    const projectPath = config.projectConfigPath !== undefined
      ? resolve(this.workspaceRoot, config.projectConfigPath)
      : resolveProjectConfigPath(this.workspaceRoot)
    const declaration = projectPath === undefined ? undefined : readProjectDeclaration(projectPath)
    // The project's own mode, adoptions, and caliber are read before the stage model is
    // bound: an adoption decides where the model's artifacts are looked for, and the caliber
    // decides which of them the project owes at all.
    this.mode = asMode(declaration?.mode)
    this.declaredAdoptions = asAdoptions(declaration?.adopted)
    this.bindings = asBindings(declaration?.bindings)
    this.declaredInputs = asInputs(declaration?.inputs)
    this.caliber = asCaliber(declaration?.caliber)

    const stageModel = config.stages && config.stages.length > 0 ? config.stages : DEFAULT_STAGES
    assertDeclaredItems(stageModel)
    assertBoundPaths(stageModel, this.bindings)
    this.declaredStages = stageModel
    this.adoptions = this.declaredAdoptions
    this.stageModel = this.resolveStageModel(this.adoptions)

    // The adoptions an operator records through the host live in domain storage. A child fiber
    // registered on the facility rather than a property read, so a deployment that mounts no
    // domain storage keeps working on the file's own declarations, and one that supplies the
    // facility after this service still gets its records.
    ctx.inject(['storageDomain'], (scope) => {
      let opened: () => void = () => {}
      // The opening is what a write arriving first waits on, for the inputs' reason: a domain the
      // deployment has mounted but is still opening is not a deployment that mounts none.
      this.adoptionStoreOpening = new Promise<void>((resolve) => { opened = resolve })
      scope.effect(async () => {
        try {
          const domain = scope.storageDomain.get(adoptionDomainSpec.name) ?? await scope.storageDomain.open(adoptionDomainSpec)
          const table = domain.table('adoptions') as KvTable<string, AdoptionRecord>
          this.adoptionsTable = table
          this.rebind(table)
          return () => { domain.close(); opened() }
        } catch (error: unknown) {
          this.adoptionStoreError = error instanceof Error ? error.message : String(error)
          throw error
        } finally {
          // Settled either way: a store that failed to open is reported as the absent store it is,
          // rather than leaving the caller waiting for an answer that will not come.
          opened()
        }
      }, 'yxspec.adoptionStore')
    })

    // The inputs an operator adds through the host live the same way the recorded adoptions do:
    // the project's file is hand-maintained, so adding an input must not rewrite it.
    ctx.inject(['storageDomain'], (scope) => {
      let opened: () => void = () => {}
      // The opening is what a write arriving first waits on: the store exists from this line, and
      // reporting it absent because it is still opening is the wrong answer to give an operator.
      this.inputStoreOpening = new Promise<void>((resolve) => { opened = resolve })
      scope.effect(async () => {
        try {
          const domain = scope.storageDomain.get(inputDomainSpec.name) ?? await scope.storageDomain.open(inputDomainSpec)
          const table = domain.table('inputs') as KvTable<string, InputRecord>
          this.inputsTable = table
          this.refreshInputs(table)
          return () => { domain.close(); opened() }
        } catch (error: unknown) {
          this.inputStoreError = error instanceof Error ? error.message : String(error)
          throw error
        } finally {
          // Settled either way: a store that failed to open is reported as the missing store it
          // is, rather than leaving the caller waiting for an answer that will not come.
          opened()
        }
      }, 'yxspec.inputStore')
    })

    // The step a Session is working lives in domain storage for the adoptions' reason and one
    // more: it is what arms the gate again after a restart, when the agent object that held the
    // in-memory step is gone.
    ctx.inject(['storageDomain'], (scope) => {
      scope.effect(async () => {
        const domain = scope.storageDomain.get(activeStepDomainSpec.name) ?? await scope.storageDomain.open(activeStepDomainSpec)
        const table = domain.table('steps') as KvTable<string, ActiveStepRecord>
        this.activeStepTable = table
        this.restoreActiveSteps(table)
        return () => domain.close()
      }, 'yxspec.activeStepStore')
    })

    const fromFile = projectPath === undefined ? undefined : readProjectIdentity(projectPath)
    const pick = (key: keyof YxspecSpecIdentity): string =>
      asText(config.identity?.[key]) ?? asText(fromFile?.[key]) ?? 'unspecified'
    this.identity = {
      specId: pick('specId'),
      projectName: pick('projectName'),
      customer: pick('customer'),
      productType: pick('productType'),
    }
  }

  /** The resolved workspace root every path in this service is relative to. */
  get root(): string {
    return this.workspaceRoot
  }

  /**
   * Whether the project adopted one information item, so its document is one the project
   * already held rather than one this system generates.
   * @param item - the information item's name.
   * @returns true when an adoption binds the item.
   */
  isAdopted(item: string): boolean {
    return this.adoptionOf(item) !== undefined
  }

  /**
   * The adoption binding one information item, if any.
   *
   * The binding is in effect: a record the host holds wins over the project file's
   * declaration of the same item, because recording is the later act.
   * @param item - the information item's name.
   * @returns the binding, or `undefined` when the item is one this system generates.
   */
  adoptionOf(item: string): YxspecAdoption | undefined {
    return this.adoptions.find(adoption => adoption.item === item)
  }

  /**
   * Record an adoption: bind one information item to a document the workspace already holds,
   * so the ledger, the gate, and the step driver read the document the project keeps instead
   * of the path this flow would have generated.
   *
   * The record is durable before this resolves, and the stage model is rebound only once the
   * write landed, so a rejected write leaves every consumer reading exactly what it read
   * before.
   *
   * An item the standard does not define is refused rather than stored — the project would be
   * claiming a conformance obligation against nothing — and so is a path that is not a
   * document in this workspace, because an adoption naming one the flow cannot read buys the
   * step nothing.
   * @param item - the information item's name, as the standard gives it.
   * @param path - the document's path: workspace-relative, or absolute inside the workspace;
   *   stored relative.
   * @returns the recorded adoption.
   * @throws Error when the item is unknown, the path is not a document in this workspace, or
   *   the deployment mounts no domain storage.
   */
  async recordAdoption(item: string, path: string): Promise<YxspecAdoption> {
    const table = await this.requireAdoptionsTable()
    if (informationItemByName(item) === undefined) {
      throw new Error(`yxspec: 标准目录中没有信息项「${item}」，无法为其记录采纳。`)
    }
    const document = await this.workspaceDocument(path)
    const adoption: YxspecAdoption = { item, path: document, source: 'local' }
    await table.put(adoptionKey(this.workspaceRoot, item), {
      workspaceRoot: this.workspaceRoot,
      item,
      path: document,
      source: 'local',
      recordedAt: new Date().toISOString(),
    })
    this.rebind(table)
    return adoption
  }

  /**
   * Collect one information item's document from a URL, and record the adoption.
   *
   * The retrieval belongs to the host rather than to a model-driven tool call: the operator
   * names a URL, the host fetches it, and the document lands at the path this flow declares
   * for the item, so the ledger, the gate, and the step driver read it exactly as they read
   * one the flow generated. What is stored is the text the URL served — collected and read,
   * never executed, and never interpreted as anything but a document. The report says the item
   * is adopted, not that it conforms; a page that is not the document the item names is the
   * operator's to check.
   *
   * A path that already holds a document is refused rather than overwritten: collecting over
   * a document the flow generated would destroy it, and an operator who already has a document
   * at that path records a local adoption instead. The document is staged beside its target
   * and renamed into place, so a failed write leaves no half document for the gate to read as
   * landed and a retry starts from a free path.
   *
   * A non-2xx response, a body the provider truncated, and an empty one are all refused: each
   * would otherwise land as a document the gate reads as present.
   * @param item - the information item's name, as the standard gives it.
   * @param url - the URL to collect the document from.
   * @returns the recorded adoption.
   * @throws Error when the item is unknown or unplaced, its path already holds a document, the
   *   deployment mounts no web service, the fetch failed or answered with no usable document,
   *   or the deployment mounts no domain storage.
   */
  async collectAdoption(item: string, url: string): Promise<YxspecAdoption> {
    const table = await this.requireAdoptionsTable()
    if (informationItemByName(item) === undefined) {
      throw new Error(`yxspec: 标准目录中没有信息项「${item}」，无法为其收集文档。`)
    }
    const document = this.declaredDocument(item)
    if (await stat(resolve(this.workspaceRoot, document)).catch(() => undefined) !== undefined) {
      throw new Error(`yxspec: 工作区已有「${document}」，不再用 URL 收集覆盖它。`)
    }
    const web = this.ctx.get('web')
    if (web === undefined) {
      throw new Error('yxspec: 本部署未挂载 web，无法按 URL 收集文档。')
    }
    const fetched = await web.fetch({ url }).catch((error: unknown) => {
      throw new Error(`yxspec: 收集 ${url} 失败：${messageOf(error)}`)
    })
    if (fetched.statusCode < 200 || fetched.statusCode >= 300) {
      throw new Error(`yxspec: ${url} 应答 HTTP ${fetched.statusCode}，没有可收集的文档。`)
    }
    if (fetched.truncated) {
      throw new Error(`yxspec: ${url} 的正文超出抓取上限而被截断，不能作为文档收集。`)
    }
    if (fetched.body.content.length === 0) {
      throw new Error(`yxspec: ${url} 没有返回正文。`)
    }
    await this.placeCollected(document, fetched.body.content)
    const adoption: YxspecAdoption = { item, path: document, source: 'url' }
    await table.put(adoptionKey(this.workspaceRoot, item), {
      workspaceRoot: this.workspaceRoot,
      item,
      path: document,
      source: 'url',
      url,
      recordedAt: new Date().toISOString(),
    })
    this.rebind(table)
    return adoption
  }

  /**
   * Write one collected document at the path this flow declares for its item.
   * @param document - the document's workspace-relative path.
   * @param content - the text to write.
   */
  private async placeCollected(document: string, content: string): Promise<void> {
    const absolute = resolve(this.workspaceRoot, document)
    // Staged beside its target and renamed into place, so the target only ever holds a complete
    // document: a partial one would land as a document the gate reads as present.
    const staged = `${absolute}.collecting-${randomUUID()}`
    try {
      await mkdir(dirname(absolute), { recursive: true })
      await writeFile(staged, content, 'utf8')
      await rename(staged, absolute)
    } finally {
      // The rename leaves nothing behind on success; a failed write leaves the staged copy to go,
      // and the target untouched, so a retry starts from a free path.
      await rm(staged, { force: true })
    }
  }

  /**
   * The path this flow declares for one information item's document.
   *
   * A `produces` placement outranks a `consumes` one, and the first placement of each kind
   * wins: a step that writes the document names where it belongs, while a step that reads it
   * only names where it expects to find it.
   * @param item - the information item's name.
   * @returns the workspace-relative path.
   * @throws Error when the model places no artifact for the item, or places it at a pattern.
   */
  private declaredDocument(item: string): string {
    let consumed: string | undefined
    for (const stage of this.declaredStages) {
      for (const step of stage.steps) {
        for (const artifact of step.produces) {
          if (artifact.item !== item) continue
          return this.documentPathOf(item, artifact.path)
        }
        for (const artifact of step.consumes) {
          if (artifact.item === item && consumed === undefined) consumed = artifact.path
        }
      }
    }
    if (consumed === undefined) {
      throw new Error(`yxspec: 阶段模型没有为信息项「${item}」声明文档路径，无法按 URL 收集。`)
    }
    return this.documentPathOf(item, consumed)
  }

  /**
   * Resolve one declared artifact path as the place a collected document lands.
   *
   * A path may be a pattern — the ledger matches `*` against what the flow generated — and a
   * pattern names no single place to write: a document collected there would land under a
   * filename carrying the `*` itself. Those items are bound locally instead, where the project
   * holds the document.
   * @param item - the information item the artifact realizes.
   * @param path - the declared artifact path.
   * @returns the workspace-relative document path.
   * @throws Error when the declared path is a pattern.
   */
  private documentPathOf(item: string, path: string): string {
    if (path.includes('*')) {
      throw new Error(
        `yxspec: 阶段模型为信息项「${item}」声明的是路径模式「${path}」，落不下收集来的文档；`
        + '请改为绑定项目已有的那份文档。',
      )
    }
    return path
  }

  /**
   * What bringing one adopted document's metadata to the standard needs.
   *
   * A document the project adopted is reported against the standard rather than blocked on it,
   * and the answer the standard gives for one that departs is to migrate it: fill what the
   * information item itself determines, and ask the project for what only it can state. This
   * reads the sidecar the document carries and answers with both halves, so the operator
   * answers one form and the host writes one file.
   *
   * The document's own bytes are never touched: its metadata is a sidecar beside it, which is
   * what this migrates.
   * @param item - the information item whose document to migrate.
   * @returns the derived fields and the fields the operator has to state.
   * @throws Error when the item is not adopted, its document is not a document path, or the
   *   sidecar cannot be read as JSON.
   */
  async metadataRequestOf(item: string): Promise<YxspecMetadataRequest> {
    const adoption = this.adoptionOf(item)
    if (adoption === undefined) {
      throw new Error(`yxspec: 信息项「${item}」没有被采纳，没有可迁移的元数据。`)
    }
    const sidecar = conformanceSidecarPath(adoption.path)
    if (sidecar === undefined) {
      throw new Error(`yxspec: 「${adoption.path}」不是一个文档文件，没有元数据侧车可迁移。`)
    }
    const catalog = informationItemByName(item)
    const derived = [
      { name: 'doc_name', value: item },
      ...catalog === undefined ? [] : [{ name: 'process', value: catalog.process }],
      ...catalog?.code === undefined ? [] : [{ name: 'info_item', value: catalog.code }],
    ]
    const current = await this.readSidecar(sidecar)
    const proposed: Record<string, unknown> = { ...current }
    for (const entry of derived) proposed[entry.name] = entry.value
    return {
      item,
      path: adoption.path,
      sidecar,
      derived,
      fields: checkDocumentMetadata(proposed).map(finding => ({
        name: finding.rule,
        detail: finding.detail,
        ...metadataTextOf(current, finding.rule),
        // A field the standard closes is answered from that set rather than from memory.
        ...finding.rule === 'status' ? { choices: DOCUMENT_STATUSES } : {},
      })),
    }
  }

  /**
   * Write the metadata an adopted document needs to meet the standard.
   *
   * Everything the request derived is written whatever the operator answered, and only the
   * fields the request named are taken from the answers: a document's other statements — its
   * references, its version — are the project's, and a migration that rewrote them would be
   * editing text nobody asked it to edit.
   *
   * The result is checked before it is written. A migration that would leave the document
   * short of the standard is refused with the fields still missing rather than written as a
   * half-conforming sidecar.
   * @param item - the information item whose document to migrate.
   * @param values - what the operator stated for the fields the request named.
   * @returns the metadata that was written.
   * @throws Error when the request cannot be built, an answer is missing, or the result still
   *   departs from the standard.
   */
  async migrateMetadata(item: string, values: Readonly<Record<string, string>>): Promise<Record<string, unknown>> {
    const request = await this.metadataRequestOf(item)
    const current = await this.readSidecar(request.sidecar)
    const written: Record<string, unknown> = { ...current }
    for (const entry of request.derived) written[entry.name] = entry.value
    for (const field of request.fields) {
      const answer = values[field.name]?.trim() ?? ''
      const list = (DOCUMENT_METADATA_LIST_FIELDS as readonly string[]).includes(field.name)
      // A list left blank is written as an empty list: "this document references nothing" is an
      // answer the standard's reader asks for, and a document with no references is not a
      // document whose references are unrecorded. A scalar left blank is not an answer, and the
      // migration refuses rather than inventing one.
      if (answer.length === 0 && !list) {
        throw new Error(`yxspec: 元数据仍需填写字段「${field.name}」（${field.detail}）。`)
      }
      written[field.name] = list
        ? answer.split(',').map(part => part.trim()).filter(part => part.length > 0)
        : answer
    }
    const findings = checkDocumentMetadata(written)
    if (findings.length > 0) {
      throw new Error(
        `yxspec: 迁移后的元数据仍不符合标准：${findings.map(finding => finding.detail).join('；')}`,
      )
    }
    await this.writeSidecar(request.sidecar, written)
    return written
  }

  /** Read one sidecar, answering an empty record when the document carries none. */
  private async readSidecar(sidecar: string): Promise<Record<string, unknown>> {
    let text: string
    try {
      text = await readFile(resolve(this.workspaceRoot, sidecar), 'utf8')
    } catch {
      // A document with no sidecar yet is the ordinary case for a project that predates the
      // metadata convention; the migration writes one.
      return {}
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new Error(`yxspec: 侧车「${sidecar}」不是合法 JSON，无法在其上迁移元数据。`)
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error(`yxspec: 侧车「${sidecar}」不是 JSON 对象，无法在其上迁移元数据。`)
    }
    return parsed as Record<string, unknown>
  }

  /**
   * Write one sidecar, staged and renamed into place.
   *
   * The same reason the collected document is staged: a sidecar the flow reads is a JSON
   * document, and a half-written one reads as a document whose metadata is malformed rather
   * than as one whose migration failed.
   * @param sidecar - the sidecar's workspace-relative path.
   * @param metadata - the record to write.
   */
  private async writeSidecar(sidecar: string, metadata: Record<string, unknown>): Promise<void> {
    const absolute = resolve(this.workspaceRoot, sidecar)
    const staged = `${absolute}.migrating-${randomUUID()}`
    try {
      await mkdir(dirname(absolute), { recursive: true })
      await writeFile(staged, `${JSON.stringify(metadata, null, 2)}\n`, 'utf8')
      await rename(staged, absolute)
    } finally {
      await rm(staged, { force: true })
    }
  }

  /**
   * Drop the adoption recorded for one item.
   *
   * Only what the host recorded is removed. A declaration in the project's own file is not
   * affected: that statement belongs to the project, and the operator who wants it gone edits
   * the file.
   * @param item - the information item's name.
   * @returns true when a record was there to remove.
   * @throws Error when the deployment mounts no domain storage.
   */
  async forgetAdoption(item: string): Promise<boolean> {
    const table = await this.requireAdoptionsTable()
    const removed = await table.delete(adoptionKey(this.workspaceRoot, item))
    if (removed) this.rebind(table)
    return removed
  }

  /**
   * Rebuild the effective bindings and the stage model they produce, from the project file's
   * declarations and the records this host holds.
   *
   * Records are ordered by name rather than left in the store's own order, so what the
   * snapshot reports does not depend on the sequence a backend happens to hand rows back in.
   * @param table - the adoption records this host holds.
   */
  private rebind(table: KvTable<string, AdoptionRecord>): void {
    const recorded: YxspecAdoption[] = []
    for (const [, record] of table.entries()) {
      if (record.workspaceRoot !== this.workspaceRoot) continue
      recorded.push({ item: record.item, path: record.path, source: record.source })
    }
    recorded.sort((left, right) => left.item < right.item ? -1 : left.item > right.item ? 1 : 0)
    // Recorded adoptions come last so that, for one item the file also declares, the record
    // decides where the artifact is looked for.
    this.adoptions = [...this.declaredAdoptions, ...recorded]
    this.stageModel = this.resolveStageModel(this.adoptions)
  }

  /**
   * The stage model one set of adoptions and the declared caliber produce.
   * @param adoptions - the project's adoptions, declared and recorded.
   * @returns the model every reader of the domain service sees.
   */
  private resolveStageModel(adoptions: readonly YxspecAdoption[]): readonly YxspecStage[] {
    // Bindings read the model as declared; adoptions then speak for the items they bind, so an
    // adoption still decides where an item's document is looked for.
    return applyCaliber(
      applyAdoptions(applyBindings(this.declaredStages, this.bindings), adoptions),
      this.caliber,
      new Set(adoptions.map(adoption => adoption.item)),
    )
  }

  /**
   * Resolve one operator-supplied path to the workspace-relative document it names.
   * @param path - a workspace-relative path, or an absolute path inside the workspace.
   * @returns the workspace-relative POSIX path.
   * @throws Error when the path is not a regular file inside the workspace.
   */
  private async workspaceDocument(path: string): Promise<string> {
    const absolute = resolve(this.workspaceRoot, path)
    const inside = relative(this.workspaceRoot, absolute)
    // `relative` answers with the root itself for the root, with `..` for an ancestor, and with
    // an absolute path for another volume on Windows; all three are the same refusal.
    if (inside.length === 0 || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
      throw new Error(`yxspec: 采纳的文档必须是本工作区内的文件，收到「${path}」。`)
    }
    const document = inside.split(sep).join('/')
    // A path that is absent or unreadable is the answer this method reports, not a failure of
    // its own: the caller turns it into the refusal below.
    const found = await stat(absolute).catch(() => undefined)
    if (found?.isFile() !== true) {
      throw new Error(`yxspec: 工作区中没有可采纳的文件「${document}」。`)
    }
    return document
  }

  /**
   * The adoption records this host holds, once the store that holds them is open.
   *
   * A write may arrive while the store is still opening, which is not the same thing as a
   * deployment that mounts none: the first waits, the second is told so.
   * @returns the table to write to.
   * @throws Error when the deployment mounts no domain storage.
   */
  private async requireAdoptionsTable(): Promise<KvTable<string, AdoptionRecord>> {
    await this.adoptionStoreOpening
    if (this.adoptionsTable !== undefined) return this.adoptionsTable
    // The two cases answer differently, because they are different problems: a deployment with no
    // storage seam at all, and one whose storage seam is there but refused or is still opening.
    if (this.ctx.get('storageDomain') === undefined) {
      throw new Error('yxspec: 本部署未挂载领域存储（storageDomain），采纳记录无处存放。')
    }
    throw new Error(`yxspec: 采纳记录存储未能打开：${this.adoptionStoreError ?? '仍在打开中'}。`)
  }

  /**
   * Rebuild the recorded inputs this project's readers see, from the records this host holds.
   *
   * Rows are ordered by id rather than left in the store's own order, so what the snapshot
   * reports does not depend on the sequence a backend happens to hand rows back in.
   * @param table - the input records this host holds.
   */
  private refreshInputs(table: KvTable<string, InputRecord>): void {
    const recorded: YxspecInput[] = []
    for (const [, record] of table.entries()) {
      if (record.workspaceRoot !== this.workspaceRoot) continue
      recorded.push({ id: record.id, title: record.title, document: record.document, tree: record.tree })
    }
    recorded.sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
    this.recordedInputs = recorded
  }

  /**
   * The input records this host holds, once the store that holds them is open.
   *
   * A write may arrive while the store is still opening, which is not the same thing as a
   * deployment that mounts none: the first waits, the second is told so.
   * @returns the table to write to.
   * @throws Error when the deployment mounts no domain storage.
   */
  private async requireInputsTable(): Promise<KvTable<string, InputRecord>> {
    await this.inputStoreOpening
    if (this.inputsTable !== undefined) return this.inputsTable
    // The two cases answer differently, because they are different problems: a deployment with no
    // storage seam at all, and one whose storage seam is there but refused or is still opening.
    if (this.ctx.get('storageDomain') === undefined) {
      throw new Error('yxspec: 本部署未挂载领域存储（storageDomain），输入物记录无处存放。')
    }
    throw new Error(`yxspec: 输入物存储未能打开：${this.inputStoreError ?? '仍在打开中'}。`)
  }

  /** The declared spec identity. */
  get spec(): YxspecSpecIdentity {
    return this.identity
  }

  /**
   * Every declared stage, in business order — requirement intake through system
   * verification.
   * @returns the stage model; never empty.
   */
  stages(): readonly YxspecStage[] {
    return this.stageModel
  }

  /**
   * Resolve one stage by id.
   * @param id - the stage id.
   * @returns the stage, or `undefined` when the deployment declares no such stage.
   */
  stage(id: string): YxspecStage | undefined {
    return this.stageModel.find(s => s.id === id)
  }

  /**
   * Resolve one step across the whole model. Enumerated so a caller holding only a step id
   * (as a gate hook does) can find its stage and frozen-ness.
   *
   * Step ids repeat across stages — `report`, `verify`, and `brief-gen` each appear in more
   * than one — so this answers with the first stage that declares one and is only
   * unambiguous for a step id a deployment keeps unique. Resolving one the model can place
   * exactly is {@link stageStep}.
   * @param stepId - the step id to scan for.
   * @returns the step and its owning stage, or `undefined`.
   */
  step(stepId: string): { stage: YxspecStage; step: YxspecStep } | undefined {
    for (const stage of this.stageModel) {
      const step = stage.steps.find(s => s.id === stepId)
      if (step) return { stage, step }
    }
    return undefined
  }

  /**
   * Resolve one step inside the stage that declares it.
   * @param stageId - the stage to search.
   * @param stepId - the step id within that stage.
   * @returns the step and its stage, or `undefined` when either id is unknown.
   */
  stageStep(stageId: string, stepId: string): { stage: YxspecStage; step: YxspecStep } | undefined {
    const stage = this.stage(stageId)
    const step = stage?.steps.find(s => s.id === stepId)
    return stage === undefined || step === undefined ? undefined : { stage, step }
  }

  /**
   * Whether a step is a frozen ❄ point requiring main-session human confirmation.
   * @param stageId - the stage that declares the step.
   * @param stepId - the step id within that stage.
   * @returns true when the step is frozen; false when unknown or not frozen.
   */
  isFrozenStep(stageId: string, stepId: string): boolean {
    return this.stageStep(stageId, stepId)?.step.frozen === true
  }

  /**
   * The step a given agent is currently on, as set by the step driver. The gate hook reads
   * this to decide which step's input contract to enforce; with no active step, no step
   * gate applies.
   *
   * Ownership is per-agent so a fan-out workflow's workers do not gate on each other's
   * progress.
   * @param agent - the agent whose active step to read.
   * @returns the active step and its stage, or `undefined` when the agent has none.
   */
  activeStep(agent: object): { stage: YxspecStage; step: YxspecStep } | undefined {
    const held = this.activeSteps.get(this.agentKey(agent)) ?? this.restoredStep(agent)
    if (held === undefined) return undefined
    return this.stageStep(held.stageId, held.stepId)
  }

  /**
   * Set the step an agent is working on. The step driver calls this when it hands out a
   * step; the gate hook reads it.
   *
   * The stage is a parameter because a step id alone does not identify a step: the model
   * declares the same ids in several stages, and an owner that resolved by id would report
   * — and gate on — whichever stage the scan reached first.
   * @param agent - the agent taking the step.
   * @param stageId - the stage that declares the step.
   * @param stepId - the step id within that stage.
   * @returns true when the stage and step resolved in the stage model.
   */
  setActiveStep(agent: object, stageId: string, stepId: string): boolean {
    if (this.stageStep(stageId, stepId) === undefined) return false
    this.activeSteps.set(this.agentKey(agent), { stageId, stepId })
    const session = sessionIdOf(agent)
    if (session === undefined) return true
    // The record is what arms the gate again after a restart; a deployment that mounts no domain
    // storage keeps the in-memory step alone, which is the behaviour it had before the record.
    this.restoredSteps.set(session, { stageId, stepId })
    this.recordActiveStep(session, stageId, stepId)
    return true
  }

  /**
   * Clear the step an agent is working on, so no step gate applies to its calls.
   * @param agent - the agent whose active step to clear.
   */
  clearActiveStep(agent: object): void {
    this.activeSteps.delete(this.agentKey(agent))
    const session = sessionIdOf(agent)
    if (session === undefined) return
    this.restoredSteps.delete(session)
    void this.activeStepTable?.delete(activeStepKey(this.workspaceRoot, session)).catch((error: unknown) => {
      console.error('[yxspec] forgetting the active step failed:', error)
    })
  }

  /**
   * Write one step record behind the call that took it.
   *
   * The record is a durability aid, not the running process's source of truth: this process keeps
   * governing from memory exactly as it did before, and a deployment that mounts no domain storage
   * simply has no record to restore. A failed write is reported rather than thrown, because the
   * step the agent just took is already in effect.
   * @param session - the Session that took the step.
   * @param stageId - the stage that declares it.
   * @param stepId - the step within that stage.
   */
  private recordActiveStep(session: string, stageId: string, stepId: string): void {
    void this.activeStepTable?.put(activeStepKey(this.workspaceRoot, session), {
      workspaceRoot: this.workspaceRoot,
      session,
      stage: stageId,
      step: stepId,
      recordedAt: new Date().toISOString(),
    }).catch((error: unknown) => {
      console.error('[yxspec] recording the active step failed:', error)
    })
  }

  /**
   * Load this project's recorded steps, so the first call after a restart reads them.
   * @param table - the active-step records this host holds.
   */
  private restoreActiveSteps(table: KvTable<string, ActiveStepRecord>): void {
    for (const [, record] of table.entries()) {
      if (record.workspaceRoot !== this.workspaceRoot) continue
      this.restoredSteps.set(record.session, { stageId: record.stage, stepId: record.step })
    }
  }

  /**
   * The step this agent's Session was working when the process last recorded one.
   * @param agent - the agent whose Session to read.
   * @returns the recorded position, or  when the Session has none.
   */
  private restoredStep(agent: object): { stageId: string; stepId: string } | undefined {
    const session = sessionIdOf(agent)
    return session === undefined ? undefined : this.restoredSteps.get(session)
  }

  private agentKey(agent: object): string {
    const symbol = Symbol.for('@deepseek-ai/dsh-yxspec/agent')
    const held = (agent as Record<symbol, unknown>)[symbol]
    if (typeof held === 'string') return held
    const minted = `agent-${this.agentSeq++}`
    ;(agent as Record<symbol, unknown>)[symbol] = minted
    return minted
  }

  /**
   * The whole declarative model plus the read track map, for a UI or a step driver that
   * wants one call.
   * @returns an immutable snapshot.
   */
  async snapshot(): Promise<YxspecSnapshot> {
    return {
      identity: this.identity,
      mode: this.mode,
      adoptions: this.adoptions,
      inputs: this.inputs(),
      stages: this.stageModel,
      domains: await this.domains(),
      tracks: await this.declaredTracks(),
    }
  }

  /**
   * The input documents this project runs a process for.
   *
   * The file's declarations come first and a record of the same id replaces one: recording is
   * the later act, exactly as a recorded adoption outranks a declared one.
   * @returns the declared and recorded inputs, one entry per id.
   */
  inputs(): readonly YxspecInput[] {
    const byId = new Map<string, YxspecInput>()
    for (const input of this.declaredInputs) byId.set(input.id, input)
    for (const input of this.recordedInputs) byId.set(input.id, input)
    return [...byId.values()]
  }

  /**
   * Record one input document an operator added through the host.
   *
   * What is stored is the statement, never the instance: the tree, its declaration, and its
   * products are the operator's files, and the host only remembers that this project runs an
   * input there. Recording an id the project's file also declares replaces that declaration for
   * every reader, which is how an operator retitles or relocates an input without editing a
   * hand-maintained file.
   * @param input - the input to record.
   * @returns the recorded input.
   * @throws Error when an entry is incomplete or the deployment mounts no domain storage.
   */
  async recordInput(input: YxspecInput): Promise<YxspecInput> {
    const table = await this.requireInputsTable()
    const id = asText(input.id)
    const title = asText(input.title)
    const document = asText(input.document)
    const tree = asText(input.tree)
    if (id === undefined || title === undefined || document === undefined || tree === undefined) {
      throw new Error('yxspec: 记录输入物必须同时给出 id、title、document 与 tree。')
    }
    await table.put(inputKey(this.workspaceRoot, id), {
      workspaceRoot: this.workspaceRoot,
      id,
      title,
      document,
      tree,
      recordedAt: new Date().toISOString(),
    })
    this.refreshInputs(table)
    return { id, title, document, tree }
  }

  /**
   * Drop one recorded input.
   *
   * Only what the host recorded is removed, and only the statement: the instance's tree and
   * every product in it are left exactly as they are, because an input that was run is evidence
   * and forgetting it here is not a reason to destroy it. A declaration in the project's own
   * file is not affected either — that statement belongs to the project.
   * @param id - the input's identity within this project.
   * @returns true when a record was there to remove.
   * @throws Error when the deployment mounts no domain storage.
   */
  async forgetInput(id: string): Promise<boolean> {
    const table = await this.requireInputsTable()
    const removed = await table.delete(inputKey(this.workspaceRoot, id))
    if (removed) this.refreshInputs(table)
    return removed
  }

  /**
   * The functional-domain → track map, read from the workspace's track-map file. Results are
   * cached for the process lifetime; the map is deployment configuration, not live state.
   * @returns the domain assignments; empty when the file is absent or malformed.
   */
  async domains(): Promise<readonly YxspecDomainTarget[]> {
    if (this.domainCache !== undefined) return this.domainCache
    this.domainCache = await this.readTrackMap()
    return this.domainCache
  }

  /**
   * Assign a functional domain to its track.
   * @param domain - the domain key.
   * @returns the assigned track, defaulting to `both` when unmapped.
   */
  async trackOf(domain: string): Promise<YxspecTrack> {
    const hit = (await this.domains()).find(d => d.domain === domain)
    return hit?.track ?? 'both'
  }

  /**
   * Progress of one stage, derived from the artifacts on disk rather than from any agent
   * self-report.
   *
   * A step is complete once the artifacts it produces have landed. A step producing none —
   * a review, a pure gate, an aggregation reported in the conversation — writes nothing
   * anyone can observe, so it is complete exactly when the step after it is; a terminal
   * such step is complete on arrival. That is what keeps a stage from reading complete
   * before its work is done: the reading comes from artifacts, not from a step merely
   * declaring no inputs.
   *
   * This is the seam `yxspec-step` and `yxspec-artifact` cooperate on; the domain service
   * exposes the hook so a UI can read the same answer without duplicating the rule.
   * @param stageId - the stage id.
   * @param landed - predicate answering whether a workspace-relative path has landed.
   * @returns the stage's status.
   */
  async status(stageId: string, landed: (path: string) => Promise<boolean>): Promise<YxspecStageStatus> {
    const stage = this.stage(stageId)
    if (!stage) return { stage: stageId, currentStep: undefined, complete: false }
    let currentStep: string | undefined
    for (let at = 0; at < stage.steps.length; at++) {
      if (!(await this.stepComplete(stage, at, landed))) break
      currentStep = stage.steps[at]?.id
    }
    const last = stage.steps.at(-1)
    return {
      stage: stageId,
      currentStep,
      complete: currentStep !== undefined && last !== undefined && currentStep === last.id,
    }
  }

  /**
   * Whether one step is complete.
   *
   * A step that declares outputs is complete when they have all landed. A step that
   * declares none is complete when the step after it is, which is the only reading the
   * ledger can support for a step that writes nothing.
   * @param stage - the stage that declares the step.
   * @param at - the step's index within the stage.
   * @param landed - the path predicate.
   * @returns whether the step is complete.
   */
  async stepComplete(
    stage: YxspecStage,
    at: number,
    landed: (path: string) => Promise<boolean>,
  ): Promise<boolean> {
    const step = stage.steps[at]
    if (step === undefined) return true
    if (step.produces.length > 0) return await this.producedLanded(step, landed)
    const next = stage.steps[at + 1]
    return next === undefined ? true : await this.stepComplete(stage, at + 1, landed)
  }

  /**
   * Whether every artifact one step produces has landed.
   * @param step - the step whose products to test.
   * @param landed - the path predicate.
   * @returns true when all products are present (or the step declares none).
   */
  async producedLanded(step: YxspecStep, landed: (path: string) => Promise<boolean>): Promise<boolean> {
    for (const artifact of step.produces) {
      if (!(await landed(artifact.path))) return false
    }
    return true
  }

  /**
   * Whether every artifact a step consumes has landed.
   * @param step - the step whose inputs to test.
   * @param landed - the path predicate.
   * @returns true when all inputs are present (or the step declares none).
   */
  async inputsLanded(step: YxspecStep, landed: (path: string) => Promise<boolean>): Promise<boolean> {
    for (const artifact of step.consumes) {
      if (!(await landed(artifact.path))) return false
    }
    return true
  }

  private async declaredTracks(): Promise<readonly YxspecTrack[]> {
    const raw = await this.readTrackMapRaw()
    const tracks = raw?.tracks
    if (!Array.isArray(tracks)) return ['mcu', 'mpu']
    const kept = tracks.filter((t): t is YxspecTrack => t === 'mcu' || t === 'mpu' || t === 'both')
    return kept.length > 0 ? kept : ['mcu', 'mpu']
  }

  private async readTrackMap(): Promise<readonly YxspecDomainTarget[]> {
    const raw = await this.readTrackMapRaw()
    const targets = raw?.domain_targets
    if (typeof targets !== 'object' || targets === null || Array.isArray(targets)) return []
    const evidence = raw?.domain_targets_evidence
    const evidenceMap = (typeof evidence === 'object' && evidence !== null && !Array.isArray(evidence))
      ? evidence as Record<string, unknown>
      : {}
    const out: YxspecDomainTarget[] = []
    for (const [domain, value] of Object.entries(targets as Record<string, unknown>)) {
      if (typeof value !== 'string') continue
      if (value !== 'mcu' && value !== 'mpu' && value !== 'both') continue
      const why = evidenceMap[domain]
      out.push({
        domain,
        track: value,
        ...(typeof why === 'string' && why.length > 0 ? { evidence: why } : {}),
      })
    }
    return out
  }

  private async readTrackMapRaw(): Promise<TrackMapFile | undefined> {
    const path = resolve(this.workspaceRoot, this.trackMapPath)
    try {
      const text = await readFile(path, 'utf8')
      const parsed: unknown = JSON.parse(text)
      if (typeof parsed !== 'object' || parsed === null) return undefined
      // Every TrackMapFile member is optional and untyped, so a checked object already
      // satisfies it; an assertion here would only restate what the guard proved.
      return parsed
    } catch {
      // Absent or malformed deployment configuration is not a service failure: a workspace
      // that has not declared its domains simply has no map yet, and callers fall back to
      // `both`.
      return undefined
    }
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    yxspec: YxspecService
  }
}

export default YxspecService
