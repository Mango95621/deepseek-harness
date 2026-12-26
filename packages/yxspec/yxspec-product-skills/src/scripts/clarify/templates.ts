/**
 * Clarify template loading with workspace overrides and bundled defaults.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/clarify/templates
 */

import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

/** Bundled clq-batch.md.tpl content from yxspec-clarify/templates. */
export const DEFAULT_CLQ_BATCH_TEMPLATE = '# CLQ 答题模板 — {bucket_id}\n\n> **角色**：本桶共 **{clq_count}** 条 CLQ。**只需必答 blocking 部分即可**（见下方"必答区"）；important 与 minor 可选答。\n> **生成时间**：{generated_at}\n\n---\n\n## 填写约定\n\n| 写法 | 含义 |\n|---|---|\n| `answer:` 留空 | **接受默认推荐**（自动用 default 字段值，confidence=default_accepted） |\n| `answer: <文字>` | 自定义答案（覆盖 default） |\n| `answer: skip` | 显式跳过本条（不影响推进，记 status=skipped） |\n| `answer: deferred` | 推迟决策（status=deferred，下轮再答） |\n| `confidence:` | 可选 high / medium / low；留空默认 medium |\n\n**禁止**：修改 CLQ-ID、删除 default 行、把答案写成多行。\n\n---\n\n## ▶ 必答区（blocking）— {blocking_count} 条\n\n> 这些是阻塞下游 SPEC 生成的关键澄清项，**强烈建议必答**。留空将自动接受推荐默认值。\n\n{blocking_blocks}\n\n---\n\n## ◐ 次答区（important）— {important_count} 条\n\n> 影响产品质量但不阻塞推进。可选答；不答则视为接受默认推荐。\n\n{important_blocks}\n\n---\n\n## ○ 选答区（minor）— {minor_count} 条\n\n> 风格 / 措辞 / 低优先级。**可全部跳过或留空**。\n\n{minor_blocks}\n\n---\n\n## 回收方式\n\n填完后保存本文件，回仓库根续跑 clarify 回收段（导入答案 → 写回副本 → 生成决策与日志）：\n\n```\nyxspec_skill_inject { skill: \'yxspec-clarify\', stage: \'clarify\', goto: \'clq-import\' }\n```\n\n（或直接对主 agent 说「继续 yxspec-clarify 回收段」；不要 `--reset` 重来——已填内容受保护，但 `--goto` 最直接。）\n'

/** Bundled clq-index.md.tpl content from yxspec-clarify/templates. */
export const DEFAULT_CLQ_INDEX_TEMPLATE = '# CLQ 全局索引 — 澄清问题目录\n\n**生成时间**：{generated_at}\n**CLQ 总数**：{total}\n**优先级分布**：blocking={blocking} / important={important} / minor={minor}\n\n---\n\n> **说明**：本索引由 yxspec-clarify 命令的 clq-template 步生成。\n> 所有 CLQ 均来源于上游 init 产出的 amb_index.json（共 {amb_count} 条 AMB），\n> 规则引擎按 category / 来源分区 / 关键词自动判定 severity。\n> **LLM 未参与问题生成**（所有 suggested_question 来自 init 阶段的 worker 输出）。\n\n---\n{body}\n---\n\n## 与其它文件的关系\n\n| 产物 | 位置 | 说明 |\n|---|---|---|\n| 原始 AMB | `project/inputs/extracted/init/amb_index.json` | init 阶段产出 |\n| CLQ 结构化索引 | `project/inputs/clarify/clq_index.json` | 本阶段主数据源（含 severity / status / answer） |\n| 桶级答题模板 | `project/inputs/clarify/batches/clq-batch-*.md` | 分发给负责人填写（每 bucket 一份） |\n| parsed/ 副本 | `project/inputs/parsed/**/*.md` | `## Clarification Notes` 段将被原位替换为 `[CLARIFIED: CLQ-xxxx \\| ...]` |\n| 澄清决策 | `project/inputs/clarify/answered-decisions.md` | 回收段产出，下游 SPEC 生成的最高优先级约束 |\n| 最终日志 | `project/traceability/clarify/clarify-log.md` | 回收段收尾产出（幂等覆盖更新） |\n'

/** Bundled template contents keyed by file name. */
const BUNDLED_TEMPLATES: Record<string, string> = {
  'clq-batch.md.tpl': DEFAULT_CLQ_BATCH_TEMPLATE,
  'clq-index.md.tpl': DEFAULT_CLQ_INDEX_TEMPLATE,
}

/**
 * Load a clarify template, preferring workspace overrides over the bundled default.
 * @param cwd - workspace root.
 * @param name - template file name (for example clq-index.md.tpl).
 * @returns the template text.
 */
export function loadClarifyTemplate(cwd: string, name: string): string {
  const candidates = [
    resolve(cwd, 'project/traceability/mounts/templates', name),
    resolve(cwd, 'yxspec-skills/yxspec/yxspec-clarify/templates', name),
    resolve(cwd, 'yxspec-clarify/templates', name),
    resolve(cwd, 'templates', name),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return readFileSync(candidate, 'utf8')
  }
  const bundled = BUNDLED_TEMPLATES[name]
  if (bundled === undefined) throw new Error('template_missing: ' + name)
  return bundled
}
