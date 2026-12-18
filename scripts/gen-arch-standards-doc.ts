/**
 * Render the architecture standards one package enforces into review documents.
 *
 * The standards themselves live in
 * `packages/yxspec/yxspec-arch-gate/src/standards.ts` — they are what the gate executes, and
 * a change to an architecture is a change to that one table. This script exists so the
 * documents their teams read are rendered from that same table rather than copied out of it:
 * the layer tables and the rules below are generated, and only the prose around them is
 * authored here. A standard changed in the table therefore reaches the documents on the next
 * run, and cannot drift from what the gate actually refuses.
 *
 * The documents are written outside the repository, to the directory the reviewer names, so
 * the repository owns no copy to keep current: `pnpm run gen-arch-standards-doc --out <dir>`.
 * @module scripts/gen-arch-standards-doc
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { ArchProfile } from '../packages/yxspec/yxspec-arch-gate/src/index.ts'
import { skillSection } from '../packages/yxspec/yxspec-arch-gate/src/architecture.ts'
import { ARCH_STANDARDS } from '../packages/yxspec/yxspec-arch-gate/src/standards.ts'

/** The authored prose for one standard: what its project is, and where its rules come from. */
interface StandardDoc {
  /** The project's own name for the architecture. */
  readonly title: string
  /** What the project is, in the terms its own documents use. */
  readonly project: string
  /** The markers, and what a tree holding them means. */
  readonly markers: string
  /** The checkouts this standard was read out of. */
  readonly trees: string
  /** The documents each rule came from. */
  readonly sources: string
  /** Whether the table was checked against a tree, and what that cost if not. */
  readonly verified: string
}

/**
 * The prose for each shipped standard, keyed by the standard's id.
 *
 * A standard with no entry here is refused rather than rendered half-written, so adding a
 * standard to the package means adding its prose in the same change.
 */
const DOC: Record<string, StandardDoc> = {
  'yx-os-app': {
    title: '车机应用矩阵（YX OS App）',
    project: '一个复合 Gradle 根工程：15 个业务 App 与服务中心、公共基础库、私有 SDK、framework jar 组成五层。',
    markers: '标记为 `YX_CommonLib` 与 `YX_framework_libs`——这两个目录在任何一份该工程的检出里都存在，包括随附在平台树里的那份副本。',
    trees: '本机检出 `D:/Projects/yaxon/YX_OS_App`；平台树内随附的副本 `Z:/…/mos-android/YX_OS_App`（该副本没有 `YX_SDK` 目录，SDK 层照样声明、只是在那里永远匹配不上文件）。',
    sources: '工程自己的《app框架设计》§2.2（五层模块分层）。app 层取自带 `yaxon.android.application` 插件的模块：**代码里是 15 个**，文档的模块表列了 13 个，差的是 `YX_FactoryApp` 与 `YX_FotaApp`；`YX_PreInstall_App` 不带应用插件，不属于任何层。',
    verified: '对着本机检出与平台树内的副本这两棵真实的树核过。',
  },
  'yx-os-mcu': {
    title: '项目通用的 MCU 架构',
    project: 'MCU 端（裸机协作式 C）的工程分层，一套架构、所有持有它的树：协处理器应用树与它的 boot 树。',
    markers: '标记为 `source/app`、`source/dal`、`source/hal`——架构自己的三个源码目录，任何一棵持有这套分层的树都有它们。',
    trees: '本机 `D:/Projects/yaxon/ai_linux_da_v3/project/source/mcu/app`（协处理器应用树）与 `…/mcu/boot`（boot 树），各自在自己的根上被识别。',
    sources: '架构自己登记在每棵树携带的 structure.md §1（目录→档位映射表，《MCU端RTOS专项》3.1）；依赖方向出自 `.agents/skills/coding-rules/references/c-mcu.md` §2（“违反即打回”）。',
    verified: '对着两棵真实的树都核过。',
  },
  'yx-os-app-src': {
    title: '固件架构（C 工程树）',
    project: '该工程编码规则所针对的那棵 C 工程树：应用入口、业务模块、公共基础设施、HAL 抽象接口、适配实现与芯片 SDK。',
    markers: '标记为 `osdrv`、`al/api`、`al/c`——该树自己的三个目录。',
    trees: '**本机没有它的检出**（该工程常见位置下均未找到这套布局），因此尚未对树核过。',
    sources: '该工程的《编码规则》§1（项目架构硬约束）。两张调用方名单与该 SDK 的只读性质，都出自同一份文档自己的句子。',
    verified: '**仅照文档陈述、未对检出核过**：写这张表时本机没有它的检出。持有这三个标记的树照样受它约束。',
  },
}

/**
 * One standard's document.
 * @param profile - the standard to render.
 * @param doc - the authored prose for it.
 * @returns the document.
 */
function standardDocument(profile: ArchProfile, doc: StandardDoc): string {
  return [
    `# ${profile.id} — ${doc.title}`,
    '',
    '> 机器可读的源：harness 仓库 `packages/yxspec/yxspec-arch-gate/src/standards.ts`。本文件由它检出，架构变动改那一处。',
    '',
    '## 一、这份规范管什么',
    '',
    doc.project,
    '',
    doc.markers,
    '',
    doc.trees,
    '',
    '会话在自己目录往上的第一个持有全部标记的祖先目录处，被这套规范识别为工程；同一份规范对每一棵持有它的树成立。不持有标记的目录树不受约束。',
    '',
    '## 二、层、规则与架构',
    '',
    // The layers, the rules, and what the project's own documents say about modules and
    // capabilities are rendered from the package: the document and the guidance an agent loads
    // are one text, so a standard changed there reaches both.
    ...skillSection(profile).split('\n').slice(2),
    '',
    '目录是**工程根相对**路径；一个文件属于包含它的**最深的**已声明目录。被拦下时，拒绝理由会点名**被写文件、两端层、以及那条引用**（落在冻结档的写入则点名文件与档位）。确需保留时请操作者就那几条放行一次；属于档位要求的，走工程自己的评审或整体升级。',
    '',
    '## 三、出处与取证',
    '',
    doc.sources,
    '',
    doc.verified,
    '',
  ].join('\n')
}

/**
 * The authored prose for one standard.
 * @param id - the standard's id.
 * @returns the prose.
 * @throws Error when the standard has none: adding a standard to the package means adding its
 *   prose here in the same change, and rendering it half-written is worse than refusing.
 */
function proseOf(id: string): StandardDoc {
  const doc = DOC[id]
  if (doc === undefined) throw new Error(`gen-arch-standards-doc: no authored prose for ${id}`)
  return doc
}

/**
 * One standard's document, paired with the prose rendered into it.
 *
 * The pair is made before anything is written, so a standard with no prose refuses the whole
 * run rather than leaving the directory half updated.
 */
interface Rendered {
  /** The standard. */
  readonly profile: ArchProfile
  /** The prose authored for it. */
  readonly doc: StandardDoc
}

/**
 * The index of every standard.
 * @param rendered - the standards and their prose.
 * @returns the document.
 */
function indexDocument(rendered: readonly Rendered[]): string {
  const rows = rendered.map(({ profile, doc }) => {
    const kinds = [
      '方向',
      ...profile.layers.some(layer => layer.onlyFrom !== undefined) ? ['调用方名单'] : [],
      ...profile.layers.some(layer => layer.freeze !== undefined) ? ['冻结档'] : [],
    ]
    return `| [\`${profile.id}\`](${profile.id}.md) | ${doc.title} | ${profile.layers.length} 层 | ${kinds.join(' + ')} | ${doc.verified.replace(/\*\*/g, '')} |`
  })
  return [
    '# YXSPEC 架构规范（检出版）',
    '',
    '本目录是 YXSPEC 架构门控（`@deepseek-ai/dsh-yxspec-arch-gate`）所执行的三份架构规范的检出。',
    '机器可读的源是 `packages/yxspec/yxspec-arch-gate/src/standards.ts`：**架构变动改那一处**，再重新运行',
    '`pnpm run gen-arch-standards-doc --out <本目录>`；文档里的层表与规则都是从那里生成的，不会和门控实际执行的东西走偏。',
    '',
    '## 三份规范',
    '',
    '| 档案 | 工程 | 层 | 规则 | 取证 |',
    '|---|---|---|---|---|',
    ...rows,
    '',
    '## 门控怎么执行',
    '',
    '- **识别**：会话在哪棵树里工作，就按那棵树持有的标记决定用哪一份规范；一份都不持有 → 什么都不拦。',
    '- **拦什么**：写入落在冻结档、或写出规范不允许的依赖，都在**写入那一刻**被拦下（工具调用被拒，不是事后报告）。',
    '- **审核方向**：只解析「该引用不得到达的层」，规范允许的依赖根本不查。',
    '- **出口**：被拦的调用停在人工确认——操作者就那几条（文件、引用、或档位）放行一次；无人应答则保持拒绝。',
    '- **无失败路径**：某次检出没有某个已声明目录、或规范与目录树不符，都不会让部署起不来，只是那一层匹配不上文件。',
    '- **给 agent 的指引**：`Config.agentSkill: true` 时，插件把同一份规范注册为一个 **agent 技能**（默认关闭：注册技能会把它的名字加进每个会话的技能目录）。注意与工程自己的能力机制区分——后者在下文写作 `yxAppSkill`。',
    '',
    '## 变更流程',
    '',
    '1. 改 `standards.ts` 里对应的那张表（层、目录、`onlyFrom`、`freeze`）。',
    '2. 跑包的测试与覆盖率：`npx vitest run packages/yxspec/yxspec-arch-gate --coverage`。',
    '3. 重新运行 `pnpm run gen-arch-standards-doc --out <本目录>` 检出本目录。',
    '4. 若是**架构本身**变了（不只是目录改名），同步改工程自己的登记文档（如 structure.md §1），两边保持一致。',
    '',
  ].join('\n')
}

/**
 * Render every standard into the directory the reviewer named.
 * @param out - the absolute directory to write the documents into.
 * @returns the names written, in order.
 * @throws Error when a shipped standard has no authored prose.
 */
export function renderStandards(out: string): readonly string[] {
  const rendered = ARCH_STANDARDS.map(profile => ({ profile, doc: proseOf(profile.id) }))
  mkdirSync(out, { recursive: true })
  const written: string[] = []
  for (const { profile, doc } of rendered) {
    writeFileSync(resolve(out, `${profile.id}.md`), standardDocument(profile, doc))
    written.push(`${profile.id}.md`)
  }
  writeFileSync(resolve(out, 'README.md'), indexDocument(rendered))
  return [...written, 'README.md']
}

/**
 * The directory `--out` names.
 * @param argv - the command line.
 * @returns the absolute directory, or undefined when the flag is missing or bare.
 */
function outDirectory(argv: readonly string[]): string | undefined {
  const index = argv.indexOf('--out')
  if (index === -1) return undefined
  const value = argv[index + 1]
  if (value === undefined || value.startsWith('--')) return undefined
  return resolve(value)
}

if (process.argv[1] !== undefined && import.meta.filename === resolve(process.argv[1])) {
  const out = outDirectory(process.argv)
  if (out === undefined) {
    console.error('gen-arch-standards-doc: --out <directory> names where to write the documents; the repository owns no copy of them')
    process.exit(1)
  }
  const written = renderStandards(out)
  console.log(`gen-arch-standards-doc: wrote ${written.length} file(s) to ${out}: ${written.join(', ')}`)
}
