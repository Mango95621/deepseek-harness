/**
 * Vocabulary of the YXSpec capability seam: the ASPICE 4.0 process catalog, the stage
 * model, the dual-track (MCU/MPU) functional-domain map, and the flow-step description a
 * step driver advances through.
 *
 * These are plain host-realm JSON-shaped types. The service that owns them lives in
 * `index.ts`; consumers read them through `ctx.yxspec` and never construct them.
 * @module @deepseek-ai/dsh-yxspec/types
 */

/** The two development tracks a functional domain can be assigned to. */
export type YxspecTrack = 'mcu' | 'mpu' | 'both'

/**
 * One ASPICE 4.0 process group — the standard's own partition of its process reference
 * model, so a process code's prefix names its group without a second lookup.
 */
export type AspiceProcessGroup =
  | 'SYS' | 'SWE' | 'HWE' | 'MLE' | 'VAL'
  | 'MAN' | 'SUP' | 'SPL' | 'ACQ' | 'PIM' | 'REU'

/**
 * How a project's standard takes a process into scope.
 *
 * `required` — in scope for every project of this kind.
 * `conditional` — in scope only when the product carries the feature the process serves,
 * namely machine-learning functionality.
 * `optional` — enabled when the project reaches the process: an external supplier, an
 * organizational improvement program, a reuse approval.
 */
export type AspiceProcessInclusion = 'required' | 'conditional' | 'optional'

/**
 * One process of the ASPICE 4.0 process reference model.
 *
 * The catalog is a closed list because the reference model is one: a stage naming a
 * process outside it is a misconfiguration, not a deployment extension, and the service
 * rejects it when the stage model is resolved.
 */
export interface AspiceProcessDefinition {
  /** The process id the model assigns, e.g. `SWE.4`. */
  readonly code: string
  /** The process group the id belongs to. */
  readonly group: AspiceProcessGroup
  /** The process name in Chinese, as the project's standard names it. */
  readonly title: string
  /** The process name in English. */
  readonly titleEn: string
  /** How the standard takes the process into scope. */
  readonly inclusion: AspiceProcessInclusion
  /**
   * Whether the process belongs to the model's Basic Scope — the subset every assessed
   * project runs regardless of what else it tailors in. Basic Scope is what a project
   * cannot leave out even when it ships no hardware and no machine learning.
   */
  readonly basicScope: boolean
}

/**
 * The ASPICE 4.0 process catalog this toolchain works against: every process the project's
 * standard names, with the group, names, and scope it assigns each.
 *
 * The catalog is the vocabulary's single source of truth. {@link AspiceProcess} derives
 * from it, {@link ASPICE_PROCESSES} lists its codes, and the service validates every
 * declared stage against it.
 */
export const ASPICE_PROCESS_CATALOG = [
  // System engineering
  {
    code: 'SYS.1', group: 'SYS', title: '需求获取', titleEn: 'Stakeholder Requirements Elicitation',
    inclusion: 'required', basicScope: false,
  },
  {
    code: 'SYS.2', group: 'SYS', title: '系统需求分析', titleEn: 'System Requirements Analysis',
    inclusion: 'required', basicScope: false,
  },
  {
    code: 'SYS.3', group: 'SYS', title: '系统架构设计', titleEn: 'System Architectural Design',
    inclusion: 'required', basicScope: false,
  },
  {
    code: 'SYS.4', group: 'SYS', title: '系统集成验证', titleEn: 'System Integration Verification',
    inclusion: 'required', basicScope: false,
  },
  {
    code: 'SYS.5', group: 'SYS', title: '系统验证', titleEn: 'System Verification',
    inclusion: 'required', basicScope: false,
  },
  // Software engineering
  {
    code: 'SWE.1', group: 'SWE', title: '软件需求分析', titleEn: 'Software Requirements Analysis',
    inclusion: 'required', basicScope: false,
  },
  {
    code: 'SWE.2', group: 'SWE', title: '软件架构设计', titleEn: 'Software Architectural Design',
    inclusion: 'required', basicScope: false,
  },
  {
    code: 'SWE.3', group: 'SWE', title: '软件详细设计与单元构建',
    titleEn: 'Software Detailed Design and Unit Construction',
    inclusion: 'required', basicScope: false,
  },
  {
    code: 'SWE.4', group: 'SWE', title: '软件单元验证', titleEn: 'Software Unit Verification',
    inclusion: 'required', basicScope: false,
  },
  {
    code: 'SWE.5', group: 'SWE', title: '软件组件验证与集成验证',
    titleEn: 'Software Component Verification and Integration Verification',
    inclusion: 'required', basicScope: false,
  },
  {
    code: 'SWE.6', group: 'SWE', title: '软件验证', titleEn: 'Software Verification',
    inclusion: 'required', basicScope: false,
  },
  // Hardware engineering
  {
    code: 'HWE.1', group: 'HWE', title: '硬件需求分析', titleEn: 'Hardware Requirements Analysis',
    inclusion: 'required', basicScope: false,
  },
  {
    code: 'HWE.2', group: 'HWE', title: '硬件设计', titleEn: 'Hardware Design',
    inclusion: 'required', basicScope: false,
  },
  {
    code: 'HWE.3', group: 'HWE', title: '硬件设计验证', titleEn: 'Hardware Design Verification',
    inclusion: 'required', basicScope: false,
  },
  {
    code: 'HWE.4', group: 'HWE', title: '硬件需求验证', titleEn: 'Hardware Requirements Verification',
    inclusion: 'required', basicScope: false,
  },
  // Machine learning engineering
  {
    code: 'MLE.1', group: 'MLE', title: '机器学习需求分析',
    titleEn: 'Machine Learning Requirements Analysis',
    inclusion: 'conditional', basicScope: false,
  },
  {
    code: 'MLE.2', group: 'MLE', title: '机器学习架构设计',
    titleEn: 'Machine Learning Architectural Design',
    inclusion: 'conditional', basicScope: false,
  },
  {
    code: 'MLE.3', group: 'MLE', title: '机器学习训练', titleEn: 'Machine Learning Training',
    inclusion: 'conditional', basicScope: false,
  },
  {
    code: 'MLE.4', group: 'MLE', title: '机器学习模型测试',
    titleEn: 'Machine Learning Model Testing',
    inclusion: 'conditional', basicScope: false,
  },
  // Product validation
  {
    code: 'VAL.1', group: 'VAL', title: '产品验证', titleEn: 'Product Validation',
    inclusion: 'required', basicScope: false,
  },
  // Management
  {
    code: 'MAN.3', group: 'MAN', title: '项目管理', titleEn: 'Project Management',
    inclusion: 'required', basicScope: true,
  },
  {
    code: 'MAN.5', group: 'MAN', title: '风险管理', titleEn: 'Risk Management',
    inclusion: 'required', basicScope: false,
  },
  {
    code: 'MAN.6', group: 'MAN', title: '度量', titleEn: 'Measurement',
    inclusion: 'required', basicScope: false,
  },
  // Support
  {
    code: 'SUP.1', group: 'SUP', title: '质量保证', titleEn: 'Quality Assurance',
    inclusion: 'required', basicScope: true,
  },
  {
    code: 'SUP.8', group: 'SUP', title: '配置管理', titleEn: 'Configuration Management',
    inclusion: 'required', basicScope: true,
  },
  {
    code: 'SUP.9', group: 'SUP', title: '问题解决管理', titleEn: 'Problem Resolution Management',
    inclusion: 'required', basicScope: true,
  },
  {
    code: 'SUP.10', group: 'SUP', title: '变更请求管理', titleEn: 'Change Request Management',
    inclusion: 'required', basicScope: true,
  },
  {
    code: 'SUP.11', group: 'SUP', title: '机器学习数据管理',
    titleEn: 'Machine Learning Data Management',
    inclusion: 'conditional', basicScope: false,
  },
  // Supply and release
  {
    code: 'SPL.2', group: 'SPL', title: '产品发布', titleEn: 'Product Release',
    inclusion: 'required', basicScope: false,
  },
  {
    code: 'ACQ.4', group: 'ACQ', title: '供方监控', titleEn: 'Supplier Monitoring',
    inclusion: 'optional', basicScope: false,
  },
  // Process improvement and reuse
  {
    code: 'PIM.3', group: 'PIM', title: '过程改进', titleEn: 'Process Improvement',
    inclusion: 'optional', basicScope: false,
  },
  {
    code: 'REU.2', group: 'REU', title: '产品复用管理', titleEn: 'Management of Product Reuse',
    inclusion: 'optional', basicScope: false,
  },
] as const satisfies readonly AspiceProcessDefinition[]

/** One ASPICE 4.0 process code, e.g. `SWE.4`. */
export type AspiceProcess = typeof ASPICE_PROCESS_CATALOG[number]['code']

/**
 * Every process code in the catalog, in catalog order.
 *
 * A stage's `aspice` field must name one of these; {@link aspiceProcessDefinition} resolves
 * the rest of a code's definition.
 */
export const ASPICE_PROCESSES: readonly AspiceProcess[] = ASPICE_PROCESS_CATALOG.map(process => process.code)

/**
 * Resolve one process code against the catalog.
 * @param code - the process code to look up, e.g. `SWE.4`.
 * @returns the process definition, or `undefined` when the catalog names no such process.
 */
export function aspiceProcessDefinition(code: string): AspiceProcessDefinition | undefined {
  return ASPICE_PROCESS_CATALOG.find(process => process.code === code)
}

/**
 * Whether a code is one the catalog defines.
 *
 * The stage model's `aspice` field is validated with this when the model is resolved, so a
 * stage naming a process the standard does not define fails at load rather than rendering
 * as an unknown stage.
 * @param code - the process code to test.
 * @returns true when the catalog defines the code.
 */
export function isAspiceProcess(code: string): code is AspiceProcess {
  return aspiceProcessDefinition(code) !== undefined
}

/**
 * The document class a project's standard assigns to an information item.
 *
 * The classes are the standard's own partition of its documents, and they decide which
 * conformance check applies: a requirement is judged by the requirement-entry rules and a
 * verification result by the result-record rules.
 */
export type AspiceDocumentClass =
  | '需求类' | '分析类' | '设计类' | '实现类' | '验证类'
  | '记录类' | '证据类' | '计划类' | '报告类' | '清单类'

/**
 * One information item of ASPICE 4.0 — what the standard calls a work product.
 *
 * The item, not a file path, is the unit a project's process is required to produce. A
 * step declares which items it consumes and produces; where each item lives in a
 * workspace is a binding, which a project supplies and which records whether this system
 * generated the file or an operator supplied it.
 */
export interface AspiceInformationItem {
  /**
   * The VDA information-item category the standard assigns, e.g. `17-00` for a
   * requirement and `04-06` for an architectural design. Absent for the management and
   * support items, which the standard leaves uncoded and a project names by its own
   * configuration.
   */
  readonly code?: string
  /** The process that owns the item. */
  readonly process: AspiceProcess
  /** The document class the standard assigns. */
  readonly docClass: AspiceDocumentClass
  /** The item's name. */
  readonly title: string
  /** Whether the standard makes the item required of the processes in scope. */
  readonly required: boolean
}

/**
 * The ASPICE 4.0 information-item catalog: every work product the project's standard
 * names, by the process that owns it.
 *
 * Two kinds of entry share the list. Engineering items carry the standard's VDA category
 * code and its document class, and are addressable by code. Management and support items
 * carry no code, so a project identifies them by the owning process and title.
 */
export const ASPICE_INFORMATION_ITEMS: readonly AspiceInformationItem[] = [
  // SYS.1
  { code: '17-00', process: 'SYS.1', docClass: '需求类', title: '利益相关方需求清单', required: true },
  { code: '15-51', process: 'SYS.1', docClass: '分析类', title: '利益相关方需求分析结果', required: true },
  { code: '13-52', process: 'SYS.1', docClass: '记录类', title: '需求沟通与基线记录', required: true },
  // SYS.2
  { code: '17-00', process: 'SYS.2', docClass: '需求类', title: '系统需求规格书', required: true },
  { code: '17-54', process: 'SYS.2', docClass: '需求类', title: '系统需求属性表', required: true },
  { code: '15-51', process: 'SYS.2', docClass: '分析类', title: '系统需求分析结果', required: true },
  { code: '13-51', process: 'SYS.2', docClass: '证据类', title: '需求一致性证据', required: true },
  // SYS.3
  { code: '04-06', process: 'SYS.3', docClass: '设计类', title: '系统架构设计说明书', required: true },
  { code: '04-08', process: 'SYS.3', docClass: '设计类', title: '系统接口描述', required: true },
  { code: '04-06', process: 'SYS.3', docClass: '设计类', title: '动态行为与资源分配描述', required: true },
  { code: '15-51', process: 'SYS.3', docClass: '分析类', title: '系统架构分析报告', required: true },
  // SYS.4
  { code: '08-50', process: 'SYS.4', docClass: '验证类', title: '系统集成验证规范', required: true },
  { code: '13-50', process: 'SYS.4', docClass: '验证类', title: '系统集成验证报告', required: true },
  { code: '08-50', process: 'SYS.4', docClass: '计划类', title: '系统集成序列与构建计划', required: true },
  // SYS.5
  { code: '08-50', process: 'SYS.5', docClass: '验证类', title: '系统验证规范', required: true },
  { code: '13-50', process: 'SYS.5', docClass: '验证类', title: '系统验证报告', required: true },
  // SWE.1
  { code: '17-00', process: 'SWE.1', docClass: '需求类', title: '软件需求规格书', required: true },
  { code: '17-54', process: 'SWE.1', docClass: '需求类', title: '软件需求属性与非功能需求表', required: true },
  { code: '15-51', process: 'SWE.1', docClass: '分析类', title: '软件需求分析结果', required: true },
  { code: '15-51', process: 'SWE.1', docClass: '分析类', title: '运行环境影响分析', required: true },
  // SWE.2
  { code: '04-06', process: 'SWE.2', docClass: '设计类', title: '软件架构设计说明书', required: true },
  { code: '04-08', process: 'SWE.2', docClass: '设计类', title: '软件接口描述', required: true },
  { code: '04-06', process: 'SWE.2', docClass: '设计类', title: '动态行为与时序描述', required: true },
  { code: '15-51', process: 'SWE.2', docClass: '分析类', title: '软件架构分析报告', required: true },
  // SWE.3
  { code: '05-06', process: 'SWE.3', docClass: '设计类', title: '软件详细设计说明书', required: true },
  { code: '05-06', process: 'SWE.3', docClass: '实现类', title: '软件单元与源代码', required: true },
  { code: '13-52', process: 'SWE.3', docClass: '证据类', title: '编码规范与静态分析报告', required: true },
  // SWE.4
  { code: '08-50', process: 'SWE.4', docClass: '验证类', title: '软件单元验证规范与用例', required: true },
  { code: '13-50', process: 'SWE.4', docClass: '验证类', title: '软件单元验证结果记录', required: true },
  { code: '13-52', process: 'SWE.4', docClass: '证据类', title: '覆盖率报告', required: true },
  { code: '13-52', process: 'SWE.4', docClass: '证据类', title: '代码评审记录', required: true },
  // SWE.5
  { code: '08-50', process: 'SWE.5', docClass: '验证类', title: '软件集成验证规范', required: true },
  { code: '08-50', process: 'SWE.5', docClass: '验证类', title: '软件组件行为验证措施', required: true },
  { code: '13-50', process: 'SWE.5', docClass: '验证类', title: '软件集成验证报告', required: true },
  { code: '08-50', process: 'SWE.5', docClass: '计划类', title: '软件构建与集成计划', required: false },
  // SWE.6
  { code: '08-50', process: 'SWE.6', docClass: '验证类', title: '软件验证规范', required: true },
  { code: '13-50', process: 'SWE.6', docClass: '验证类', title: '软件验证报告', required: true },
  { code: '13-52', process: 'SWE.6', docClass: '证据类', title: '需求覆盖率矩阵', required: true },
  { code: '13-50', process: 'SWE.6', docClass: '验证类', title: '非功能验证记录', required: true },
  { code: '13-50', process: 'SWE.6', docClass: '验证类', title: '回归验证记录', required: true },
  // HWE
  { code: '17-00', process: 'HWE.1', docClass: '需求类', title: '硬件需求规格书', required: true },
  { code: '15-51', process: 'HWE.1', docClass: '分析类', title: '硬件需求分析结果', required: true },
  { code: '04-06', process: 'HWE.2', docClass: '设计类', title: '硬件设计文档', required: true },
  { code: '15-51', process: 'HWE.2', docClass: '分析类', title: '硬件 FMEA 与可靠性分析报告', required: true },
  { code: '13-50', process: 'HWE.3', docClass: '验证类', title: '硬件设计验证计划与报告', required: true },
  { code: '13-50', process: 'HWE.4', docClass: '验证类', title: '硬件需求验证报告', required: true },
  // MLE, with its data-management plan under SUP.11
  { code: '17-00', process: 'MLE.1', docClass: '需求类', title: '机器学习需求规格', required: false },
  { code: '04-06', process: 'MLE.2', docClass: '设计类', title: '机器学习架构设计文档', required: false },
  { code: '13-52', process: 'MLE.3', docClass: '记录类', title: '模型训练与评估记录', required: false },
  { code: '13-50', process: 'MLE.4', docClass: '验证类', title: '模型测试与泛化验证报告', required: false },
  { code: '08-60', process: 'SUP.11', docClass: '计划类', title: '数据集与数据管理计划', required: false },
  { code: '13-50', process: 'VAL.1', docClass: '验证类', title: '产品验证计划与报告', required: false },
  // Management and support items, which the standard leaves uncoded
  { process: 'MAN.3', docClass: '计划类', title: '项目计划', required: true },
  { process: 'MAN.3', docClass: '报告类', title: '进度与偏差报告', required: true },
  { process: 'MAN.3', docClass: '记录类', title: '里程碑评审记录', required: true },
  { process: 'MAN.3', docClass: '清单类', title: '项目接口清单', required: true },
  { process: 'MAN.5', docClass: '清单类', title: '风险登记册', required: true },
  { process: 'MAN.5', docClass: '记录类', title: '风险处置与跟踪记录', required: true },
  { process: 'MAN.6', docClass: '计划类', title: '度量计划与指标定义', required: true },
  { process: 'MAN.6', docClass: '报告类', title: '度量数据分析报告', required: true },
  { process: 'SUP.1', docClass: '计划类', title: '质量保证计划', required: true },
  { process: 'SUP.1', docClass: '报告类', title: 'QA 审计与检查报告', required: true },
  { process: 'SUP.1', docClass: '记录类', title: '不符合项跟踪记录', required: true },
  { process: 'SUP.8', docClass: '计划类', title: '配置管理计划', required: true },
  { process: 'SUP.8', docClass: '清单类', title: '配置项清单与基线', required: true },
  { process: 'SUP.8', docClass: '记录类', title: '配置变更历史记录', required: true },
  { process: 'SUP.9', docClass: '记录类', title: '问题报告与缺陷单', required: true },
  { process: 'SUP.9', docClass: '报告类', title: '问题趋势分析报告', required: true },
  { process: 'SUP.9', docClass: '记录类', title: '问题升级记录', required: true },
  { process: 'SUP.10', docClass: '记录类', title: '变更请求单', required: true },
  { process: 'SUP.10', docClass: '分析类', title: '变更影响分析记录', required: true },
  { process: 'SUP.10', docClass: '记录类', title: '变更审批记录', required: true },
  { process: 'SUP.11', docClass: '记录类', title: '数据合规与安全记录', required: false },
  { process: 'SPL.2', docClass: '计划类', title: '产品发布计划', required: true },
  { process: 'SPL.2', docClass: '报告类', title: '产品发布说明', required: true },
  { process: 'SPL.2', docClass: '清单类', title: '交付清单', required: true },
  { process: 'ACQ.4', docClass: '计划类', title: '供方监控计划与评价记录', required: false },
  { process: 'PIM.3', docClass: '计划类', title: '过程改进计划与记录', required: false },
  { process: 'REU.2', docClass: '记录类', title: '复用对象分析与批准记录', required: false },
]

/**
 * The information items one process owns, in catalog order.
 * @param process - the process code to look up.
 * @returns the items the process owns; empty when the catalog names none.
 */
export function informationItemsOf(process: AspiceProcess): readonly AspiceInformationItem[] {
  return ASPICE_INFORMATION_ITEMS.filter(item => item.process === process)
}

/**
 * Resolve one information item by the process that owns it and the name the standard gives
 * it.
 *
 * The name is what identifies an item: a VDA category code is shared by several items of
 * one process — SYS.3 owns two designs under `04-06` — so an artifact naming an item names
 * the title, and the stage it belongs to supplies the process.
 * @param process - the owning process code.
 * @param title - the item's name.
 * @returns the item, or `undefined` when the process owns none by that name.
 */
export function informationItemByTitle(
  process: AspiceProcess,
  title: string,
): AspiceInformationItem | undefined {
  return ASPICE_INFORMATION_ITEMS.find(item => item.process === process && item.title === title)
}

/**
 * Resolve one information item by the name the standard gives it.
 *
 * The name is unique across the catalog, which is what lets an adoption name its item by
 * title alone: the artifact that carries the item already names the process, and an
 * operator binding a document has the title in front of them rather than the code.
 * @param title - the item's name.
 * @returns the item, or `undefined` when the catalog names none.
 */
export function informationItemByName(title: string): AspiceInformationItem | undefined {
  return ASPICE_INFORMATION_ITEMS.find(item => item.title === title)
}

/**
 * Resolve one information item by the process that owns it and the VDA category code the
 * standard assigns.
 *
 * A code is not unique on its own — `17-00` names a requirement under SYS.1, SYS.2, SWE.1,
 * and HWE.1 alike — so the process is part of the identity.
 * @param process - the owning process code.
 * @param code - the VDA category code, or `undefined` for an uncoded item.
 * @returns the matching items, which is more than one when a process owns several items of
 *   the same category.
 */
export function informationItemsByCode(
  process: AspiceProcess,
  code: string | undefined,
): readonly AspiceInformationItem[] {
  return ASPICE_INFORMATION_ITEMS.filter(
    item => item.process === process && item.code === code,
  )
}

/**
 * One ASPICE stage definition, as declared by the deployment. YXSpec's stage model is
 * project configuration — the immutable part is the ASPICE process identity, which this
 * record names.
 */
export interface YxspecStage {
  /** Short kebab-case stage id (the skill suffix, e.g. `swe-arch`). */
  readonly id: string
  /** The Chinese display name used across the toolchain. */
  readonly title: string
  /**
   * The ASPICE 4.0 process this stage realizes (e.g. `SWE.2`). The service resolves it
   * against {@link ASPICE_PROCESS_CATALOG} when the stage model is built, so a code the
   * standard does not define fails at load.
   */
  readonly aspice: AspiceProcess
  /** The worktable group that owns this stage (e.g. `design`). */
  readonly group: string
  /** The ordered step ids this stage decomposes into. */
  readonly steps: YxspecStep[]
}

/**
 * One artifact a step consumes or produces.
 *
 * An artifact is one of two things. It is either an information item the standard
 * requires — in which case `item` names it, a conformance check applies, and the file is
 * part of what an assessment reads — or an intermediate product the flow passes from one
 * step to the next, which no process owns and which therefore carries a path and nothing
 * else. Both are artifacts; only the first is evidence.
 */
export interface YxspecArtifact {
  /**
   * The information item this artifact realizes, named as {@link ASPICE_INFORMATION_ITEMS}
   * names it. Absent for a flow-internal product.
   */
  readonly item?: string
  /**
   * The toolchain caliber this path belongs to, e.g. `c` for the C template's `app_src`
   * tree or its CMake and coverage files. Absent means every caliber owes the artifact, so
   * a model that names no calibers is enforced exactly as before.
   *
   * A project declares its own caliber, and the artifacts of another one are dropped from
   * the model it reads: a project whose verification never runs a C toolchain does not owe
   * `project/source/app_src/app/app_main.c`, and a gate that asked for it would stop a flow
   * that has nothing to put there.
   */
  readonly caliber?: string
  /**
   * Workspace-relative path. A `*` matches any run of characters within one path segment,
   * so a step that emits one file per module declares `project/…/dep-mod-*.json` rather
   * than a path it cannot know before the modules are known.
   */
  readonly path: string
}

/**
 * One declared artifact path a project keeps under a name of its own.
 *
 * A binding is a rename and nothing else: the model goes on declaring the path, every check
 * reads the path the project bound it to, and whether that path exists stays the ledger's
 * question. It is what a project whose files are named its own way declares instead of
 * restructuring the tree to match the model — including for the flow-internal products no
 * information item covers, which an {@link YxspecAdoption} cannot address.
 */
export interface YxspecBinding {
  /** The workspace-relative path a stage model declares. */
  readonly from: string
  /** The workspace-relative path this project keeps it at. */
  readonly to: string
}

/** One numbered step inside a stage. */
export interface YxspecStep {
  /** Step id within the stage (e.g. `freeze`). */
  readonly id: string
  /** The numbered cell file backing this step (e.g. `03-freeze.md`). */
  readonly cell: string
  /** Short human label. */
  readonly title: string
  /**
   * Whether this step is a frozen ❄ point that MUST be confirmed in the main
   * session by a human. The seam enforces this; the cell only documents it.
   */
  readonly frozen: boolean
  /**
   * Artifacts that must have landed before this step may run. An empty list means the step
   * has no declared input gate.
   */
  readonly consumes: YxspecArtifact[]
  /**
   * Artifacts this step produces — what makes its completion observable. A step that
   * writes nothing (a review, a pure gate, an aggregation reported in the conversation)
   * declares none, and is then complete exactly when the step after it is.
   */
  readonly produces: YxspecArtifact[]
  /** Optional deterministic gate script, workspace-relative. */
  readonly gateScript?: string
}

/** Identity of the spec being produced. */
export interface YxspecSpecIdentity {
  /** The spec id (e.g. `qr-yf-v103-2026`). */
  readonly specId: string
  /** The human project name. */
  readonly projectName: string
  /** The customer. */
  readonly customer: string
  /** The product type token (e.g. `ivi`). */
  readonly productType: string
}

/** One functional domain's track assignment plus the evidence for it. */
export interface YxspecDomainTarget {
  /** The domain key as it appears in the PRD. */
  readonly domain: string
  /** The assigned track. */
  readonly track: YxspecTrack
  /** Why this assignment was made; absent when the map carried none. */
  readonly evidence?: string
}

/**
 * How a project's artifacts come to exist.
 *
 * `greenfield` — the artifacts are this system's output, so every artifact the standard
 * requires is one the flow is expected to write.
 * `brownfield` — the project arrives holding documents, so an artifact the standard
 * requires may be satisfied by a document the project already has rather than regenerated.
 */
export type YxspecMode = 'greenfield' | 'brownfield'

/**
 * Where an adoption came from.
 *
 * `declared` — the project's own `yxspec.json` names it, so the project carries the
 * statement with the tree it describes.
 * `local` — an operator recorded it through the host, pointing at a document the workspace
 * already holds.
 * `url` — an operator recorded it through the host, and the host collected the document
 * from the URL into the item's path.
 *
 * The distinction is what a client acts on: a declaration is edited in the project file,
 * while a recorded adoption can be withdrawn from the surface that made it.
 */
export type YxspecAdoptionSource = 'declared' | 'local' | 'url'

/**
 * One information item a project satisfies with a document it already holds.
 *
 * An adoption is what a project declares for an item it is not going to regenerate: the
 * document is bound where the project keeps it, and every check that reads the artifact
 * reads it there. Nothing about the document's conformance is implied — an adopted item is
 * present, not necessarily to standard.
 */
export interface YxspecAdoption {
  /** The information item's name, as {@link ASPICE_INFORMATION_ITEMS} names it. */
  readonly item: string
  /** Workspace-relative path of the document that satisfies the item. */
  readonly path: string
  /** How the adoption came to exist. */
  readonly source: YxspecAdoptionSource
}

/**
 * One field a document's metadata has to state and does not.
 *
 * The name is the standard's own field name, which is also what the conformance check reports
 * as the rule it broke — an operator fixing a document reads the finding and answers it here.
 */
export interface YxspecMetadataField {
  /** The standard's field name, e.g. `doc_id`. */
  readonly name: string
  /** What the document holds and what the standard requires, as the check reported it. */
  readonly detail: string
  /** What the document states now, when it states anything. */
  readonly value?: string
  /** The closed set the standard allows, for a field that has one. */
  readonly choices?: readonly string[]
}

/**
 * What bringing one adopted document's metadata to the standard needs.
 *
 * The request carries both halves so an operator answers one form: the fields the item itself
 * determines, which the host will write, and the fields only the project can state, which are
 * what the form asks for.
 */
export interface YxspecMetadataRequest {
  /** The information item whose document is being brought to standard. */
  readonly item: string
  /** Workspace-relative path of the adopted document. */
  readonly path: string
  /** Workspace-relative path of the sidecar the migration writes. */
  readonly sidecar: string
  /** Fields the item determines; the host writes these whatever the operator answers. */
  readonly derived: readonly { readonly name: string; readonly value: string }[]
  /** Fields the document does not satisfy and the operator has to state. */
  readonly fields: readonly YxspecMetadataField[]
}

/** A snapshot of everything a consumer needs to render or gate on. */
export interface YxspecSnapshot {
  /** The resolved spec identity. */
  readonly identity: YxspecSpecIdentity
  /** How this project's artifacts come to exist. */
  readonly mode: YxspecMode
  /** The items this project satisfies with documents it already holds. */
  readonly adoptions: readonly YxspecAdoption[]
  /** The input documents this project runs its process for, each in its own tree. */
  readonly inputs: readonly YxspecInput[]
  /** Every declared stage, in business order. */
  readonly stages: readonly YxspecStage[]
  /** The functional-domain track map. */
  readonly domains: readonly YxspecDomainTarget[]
  /** The tracks this deployment declares. */
  readonly tracks: readonly YxspecTrack[]
}

/**
 * One input document a project runs its own process for.
 *
 * A project performs its process against what it was given, and a delivery holds several of
 * those — a customer specification, a platform specification, a package from another team.
 * Each one is a flow of its own: its products are its own, its frozen confirmations are its
 * own, and adding one runs the whole chain for it without touching what an earlier one
 * already landed. The instance is a tree, which is why nothing in the model or the ledger
 * had to learn about instances: the tree carries its own declaration and its own products.
 */
export interface YxspecInput {
  /** Stable identity of the input within the project. */
  readonly id: string
  /** Display name the operator reads in the list. */
  readonly title: string
  /** Workspace-relative path of the document this input was read from. */
  readonly document: string
  /** Absolute or workspace-relative path of the tree this input's process runs in. */
  readonly tree: string
}

/** Live progress of one stage: which step is open and what has landed. */
export interface YxspecStageStatus {
  /** The stage id. */
  readonly stage: string
  /** The step id currently open, or `undefined` when the stage is not started. */
  readonly currentStep: string | undefined
  /** Whether the stage has been advanced to its terminal step. */
  readonly complete: boolean
}
