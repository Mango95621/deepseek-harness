/**
 * What each shipped standard defines beyond the layers the gate enforces.
 *
 * The gate can refuse a write that runs against a standard, but it cannot tell an agent how to
 * work inside one: the layers say what may depend on what, not what a module contains, how a
 * capability crosses a process, or where a new file belongs. Those facts live in the project's
 * own architecture documents, and this module carries the ones that were read out of them —
 * code-checked against the tree, as the layer tables are — so a project's agents can be given
 * the architecture and the rules from one package.
 *
 * Two different things are called a skill and the text keeps them apart: an **Agent skill**
 * (this module's output) is an instruction set a model loads into its context, while a
 * project's own skill mechanism — the车机 capability framework described under `yxAppSkill`
 * — is application code, and the standard only says where its implementations live.
 *
 * The Agent skill this renders is opt-in: registering a bundled skill adds its name to every
 * Session's catalog, which is a context cost and a behaviour change a deployment should choose
 * rather than inherit, and this package ships no behavior a deployment did not ask for.
 * @module @deepseek-ai/dsh-yxspec-arch-gate/architecture
 */

import { BUNDLED_SKILL_RANK } from '@deepseek-ai/dsh-skill'
import type { SkillCandidate, SkillDefinition, SkillLookupOptions, SkillProvider } from '@deepseek-ai/dsh-skill'
import { ARCH_STANDARDS } from './standards.ts'
import type { ArchProfile } from './index.ts'

/** The name the packaged skill is registered and invoked under. */
export const ARCHITECTURE_SKILL_NAME = 'yx-os-arch'

/**
 * How the packaged skill is discovered.
 *
 * Written the way the skill catalog expects: what the task looks like when this skill applies,
 * and which projects it answers for, so a Session elsewhere does not load it.
 */
export const ARCHITECTURE_SKILL_DESCRIPTION = 'Use when developing code in a project governed by a YXSPEC architecture standard — the车机 application matrix, an MCU tree, or the firmware C tree: adding or changing a module, deciding where a new file or package belongs, wiring a capability across a process, or asking what that project\'s architecture is. Carries the layers, the module layout, the capability channels, and the dependency rules the host gate enforces.'

/** The architecture of one standard, as its project documents state it. */
interface ArchArchitecture {
  /** The runtime shape a change lands in, which decides whether it crosses a process. */
  readonly runtime: readonly string[]
  /** The internal structure every module of the project follows. */
  readonly modules: readonly string[]
  /** The channels a cross-process capability goes through. */
  readonly channels: readonly string[]
  /** Where a developer lands each kind of work. */
  readonly landing: readonly string[]
}

/**
 * The architecture of the standards this package has read out of a project's own documents.
 *
 * A standard without an entry here is rendered from its layers and rules alone, which is what
 * the gate enforces; the module layout and the channels are the part that has to be read out of
 * a document, so they appear where such a document was read.
 */
const ARCHITECTURE: Record<string, ArchArchitecture> = {
  'yx-os-app': {
    runtime: [
      '**13 个业务 App 各自独立进程**（进程名 = `applicationId`），彼此不共享内存，只能走 IPC。',
      '**WorkCenter 是单进程**（`com.yaxon.work.center`，persistent + coreApp）：6 个服务模块共进程（manifest 均未声明 `android:process`），服务间调用退化为进程内方法调用。',
    ],
    modules: [
      '最小形态（`YX_AirApp`，工程模板指定的参考标准）：`ModuleApp.kt`（继承 `BaseApp`、`@HiltAndroidApp`）+ `data/`（数据访问）+ `di/`（Hilt 绑定）+ `skill/`（跨进程能力）+ `ui/{activity,screen,viewmodel}`（`BaseComposeActivity` / Compose 页面 / `BaseVM`）。',
      '规模大时按需加：`domain/`（领域层）、`data/{model,repository}/`、`ui/components/`、`util/`、`widget/`；模板另列可选 `core/{helper,manager,value,controller}`、`utils/`、`extend/`、`provider/`、`receiver/`、`service/`。',
    ],
    channels: [
      '**yxAppSkill**（工程的跨进程能力机制；代码里的 `Skill` 接口、`SkillClient`、`SkillProvider` 等类型属于它）：提供方实现 `Skill` 接口并以 `@Binds @IntoMap @SkillIdKey(...)` 注册，调用方走 `SkillClient`；静态 json 落 `/sdcard/yaxon/skill/` 热加载 + 动态 IPC 注册（动态覆盖静态），目标离线走静态占位 `awaitConnection(4s)` 冷启动，长任务用 `FlowSkill`。',
      '**Value**：车辆属性等值的共享与订阅，与 yxAppSkill 并列的第二条通道。',
      '另有 `YxIPC`（P2P 消息）、`ContentProvider`（`SkillProvider`/`ValueProvider` 同步查询）、`MMKV`（跨进程 KV）、`Broadcast`（系统级事件）。',
    ],
    landing: [
      '新业务 App → 目录 + `yaxon.android.application` 约定插件 + 该 App 的 `applicationId`/`namespace`，并加进 app 层。',
      '新增 yxAppSkill 能力 → `skill/` 实现 + `di/` 绑定（+ 需要静态兜底时补 json）。',
      '新界面 → `ui/{activity,screen,viewmodel}`；新数据访问 → `data/`；出现领域规则再开 `domain/`。',
      '公共能力 → `YX_CommonLib` 或 `YX_Core_SDK` 的子模块；业务域封装 → `YX_SDK/<域>_SDK`。',
    ],
  },
  'yx-os-mcu': {
    runtime: [
      '**裸机、单核**（Cortex-M4）：无 RTOS 内核，`main()` 为 `for(;;)` 主循环，轮转三段协作式调度（定时器 → 消息 → 错误管理）。',
      '同一套分层由多棵树承载（应用树与 boot 树），各自在自己的根上被识别。',
    ],
    modules: [
      '档位由工程自己的 `structure.md` §1 登记：`source/app` 是唯一常规开发层，`source/hal`（kernal/driver/toolbox/debug/main）与 `source/dal/device` 受控冻结，`source/hal/aclib`（芯片 SDK 整包）完全冻结。',
      '应用对信号、IO、存储、诊断的一切访问只经 `source/dal/device` 声明的接口；其上不出现芯片 SDK 头文件，其内不出现业务规则。',
    ],
    channels: [
      '模块框架与通信范式随该工程的编码规则分发：显式注册表（`os_reg.c` 的 `s_msg_tbl_*` / `s_init_tbl_*`）、`OS_MSG_TBL_T` 消息、`LOG_*` 分级日志、DAL_PP 掉电保存。',
    ],
    landing: [
      '业务代码写进 `source/app`；要动板级或接口层先出变更提案（受控冻结档），SDK 整体替换而非局部散改。',
      '新增 `.c` 必须同时加进 Keil 工程对应分组，否则不参与编译。',
    ],
  },
  'yx-os-app-src': {
    runtime: [
      '该工程的分层与调用方名单出自其《编码规则》§1；本机没有它的检出，因此模块内部与运行形态尚未对代码核过。',
    ],
    modules: [
      '`app/`（入口与模块装配）→ `features/`（业务模块）→ `common/`（消息总线/定时器/存储等公共设施）→ `al/api/`（HAL 抽象接口，仅 `.h`）→ `al/c/`（适配实现，唯一可引 SDK）→ `osdrv/`（芯片 SDK，只读）。',
    ],
    channels: [
      '模块框架三件套（`DECLARE_MODULE` / `CREATE_MODULE` / 模块 ID）、`yx_utils_*` 工具库（内存/字符串/链表/队列一律不直接调 C 标准库）、`YX_LOG*` 日志、`yx_core_msg_*` 消息总线与 DSC 通信范式。',
    ],
    landing: [
      '业务模块放 `features/`，只经 `al/api/` 或 `common/` 触及下层；`al/c/` 之外任何地方都不引用 `osdrv/`。',
    ],
  },
}

/**
 * The layer table of one standard, as a skill reads it.
 * @param profile - the standard to render.
 * @returns the table.
 */
function skillLayerTable(profile: ArchProfile): string {
  return [
    '| rank | 层 | 目录（工程根相对） | 档位 | 允许的调用方 |',
    '|---|---|---|---|---|',
    ...profile.layers
      .slice()
      .sort((left, right) => left.rank - right.rank)
      .map((layer) => {
        const tier = layer.freeze === 'closed' ? '完全冻结（整体替换）'
          : layer.freeze === 'review' ? '受控冻结（评审+登记）'
            : '常规开发'
        const callers = layer.onlyFrom === undefined ? '不限制' : `仅 ${layer.onlyFrom.join('、')}`
        return `| ${layer.rank} | \`${layer.name}\` | ${layer.paths.map(path => `\`${path}\``).join('、')} | ${tier} | ${callers} |`
      }),
  ].join('\n')
}

/** The rules one standard states, as a skill reads them. */
function skillRules(profile: ArchProfile): readonly string[] {
  const out = ['- **依赖只能向下**：rank 小者在上，下层依赖上层一律被拦。同层之间不判方向。']
  for (const layer of profile.layers) {
    if (layer.onlyFrom !== undefined) out.push(`- **\`${layer.name}\` 只接受 ${layer.onlyFrom.join('、')} 引用**（本层自身除外）。`)
  }
  for (const layer of profile.layers) {
    if (layer.freeze === 'closed') out.push(`- **\`${layer.name}\` 完全冻结**：整体替换，直接写入被拦。`)
    else if (layer.freeze === 'review') out.push(`- **\`${layer.name}\` 受控冻结**：改动须评审与登记，直接写入被拦。`)
  }
  return out
}

/**
 * One standard's section of the skill body.
 *
 * A standard whose project documents were not read renders from its layers and rules alone,
 * which is the part the gate itself enforces.
 * @param profile - the standard to render.
 * @returns the section.
 */
export function skillSection(profile: ArchProfile): string {
  const architecture = ARCHITECTURE[profile.id]
  const out = [
    `## ${profile.id}`,
    '',
    '**层**',
    '',
    skillLayerTable(profile),
    '',
    '**规则（宿主门控按此拦截）**',
    '',
    ...skillRules(profile),
    '',
  ]
  if (architecture === undefined) return out.join('\n')
  // Each statement is its own paragraph in both readers, the skill body and the document the
  // generator renders from it, so no two of them merge into one.
  const paragraph = (line: string) => [line, '']
  out.push(
    '**运行形态**',
    '',
    ...architecture.runtime.flatMap(paragraph),
    '**模块内部结构**',
    '',
    ...architecture.modules.flatMap(paragraph),
    '**能力通道**',
    '',
    ...architecture.channels.flatMap(paragraph),
    '**新代码怎么落位**',
    '',
    ...architecture.landing.map(line => `- ${line}`),
    '',
  )
  return out.join('\n')
}

/**
 * The body of the packaged architecture skill.
 *
 * Rendered from the standards the gate enforces, so the guidance an agent reads and the rules a
 * host refuses a write by come from one table: a standard changed here reaches both.
 * @returns the skill body.
 */
export function renderArchitectureSkill(): string {
  return [
    '# YXSPEC 架构规范',
    '',
    '被这套规范约束的工程里，**先判你的改动落在哪一层**：文件所在目录 → 最深命中的已声明层；再按该层的规则决定依赖方向与调用方。',
    '与门控同源：下面每张层表、每条规则都是 `standards.ts` 生成的，也就是宿主在写入那一刻实际执行的规则。',
    '',
    ...ARCH_STANDARDS.map(skillSection),
  ].join('\n')
}

/** The catalog entry of the bundled architecture skill. */
const CANDIDATE: SkillCandidate = {
  name: ARCHITECTURE_SKILL_NAME,
  description: ARCHITECTURE_SKILL_DESCRIPTION,
  invocation: { modelInvocable: true, userInvocable: true },
  provider: ARCHITECTURE_SKILL_NAME,
  source: 'bundled',
  rank: BUNDLED_SKILL_RANK,
  locator: null,
}

/**
 * The bundled architecture skill.
 *
 * The body is rendered per call rather than captured at registration, so a deployment that
 * reloads the plugin after changing a standard serves the changed guidance. The lookup
 * options are ignored: this skill is the same text wherever the Session works, which is what
 * a bundled standard is.
 * @returns the provider to register on `ctx.skills`.
 */
export function architectureSkillProvider(): SkillProvider {
  return {
    name: ARCHITECTURE_SKILL_NAME,
    list: (_options: SkillLookupOptions) => Promise.resolve([CANDIDATE]),
    get: (_candidate: SkillCandidate, _options: SkillLookupOptions) => Promise.resolve<SkillDefinition>({
      name: CANDIDATE.name,
      description: CANDIDATE.description,
      invocation: CANDIDATE.invocation,
      provider: CANDIDATE.provider,
      source: CANDIDATE.source,
      content: renderArchitectureSkill(),
    }),
  }
}
