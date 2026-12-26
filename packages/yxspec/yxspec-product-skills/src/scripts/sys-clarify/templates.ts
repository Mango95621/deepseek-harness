/**
 * SYS-clarify template loading with workspace overrides and bundled defaults.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/sys-clarify/templates
 */

import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

/** Bundled answered-header.md.tpl content from yxspec-sys-clarify/templates. */
export const DEFAULT_ANSWERED_HEADER_TEMPLATE = '# {{matrix_id}} — 已回答固化版\n\n> **固化时间:** {{answered_at}}\n> **来源:** {{source_matrix}}\n> **回答统计:** 已答 {{answered}} / 未答 {{open}}（其中 48h 超时退避 [CLQ-PENDING] {{pending}}）\n\n## 使用说明\n\n- 本文件是 `{{source_matrix}}` 的作答固化副本：`answer_status.answered > 0` 的条目以本文件为准，\n  下游（prd-writeback / SYS.2）只读本文件，不再读未答原件。\n- 48h 超时退避条目标注 `[CLQ-PENDING]`：涉及值以待决继续；answer 到达后由 answer-import\n  批量替换为决策值并重新评估。\n- 未答（open）条目保留在总览中，后续补答后重跑本步刷新固化。\n'

/** Bundled clq-index.md.tpl content from yxspec-sys-clarify/templates. */
export const DEFAULT_SYS_CLQ_INDEX_TEMPLATE = '# SYS CLQ 索引 — {{matrix_id}}\n\n> **生成时间:** {{generated_at}}\n> **来源矩阵:** {{source_matrix}}（已答固化版）\n> **总条目:** {{total}} · 已答 {{answered}} · 未答 {{open}} · 48h 退避 pending {{pending}}\n\n## 阶段覆盖率\n\n| 阶段 | 条目 | 已答 | 未答 | 覆盖率 |\n|---|---|---|---|---|\n| SYS.2 | {{sys2_total}} | {{sys2_answered}} | {{sys2_open}} | {{sys2_rate}} |\n| SYS.3 | {{sys3_total}} | {{sys3_answered}} | {{sys3_open}} | {{sys3_rate}} |\n| IFACE | {{iface_total}} | {{iface_answered}} | {{iface_open}} | {{iface_rate}} |\n\n## PRD 写回记录\n\n| CLQ | 决策值（摘要） | 写回 PRD | 状态 |\n|---|---|---|---|\n{{writeback_rows}}\n\n## pending 清单（[CLQ-PENDING]）\n\n| CLQ | 阶段标签 | 标题 |\n|---|---|---|\n{{pending_rows}}\n'

/** Bundled template contents keyed by file name. */
const BUNDLED_TEMPLATES: Record<string, string> = {
  'answered-header.md.tpl': DEFAULT_ANSWERED_HEADER_TEMPLATE,
  'clq-index.md.tpl': DEFAULT_SYS_CLQ_INDEX_TEMPLATE,
}

/**
 * Load a SYS-clarify template, preferring workspace overrides over the bundled default.
 * @param cwd - workspace root.
 * @param name - template file name (for example clq-index.md.tpl).
 * @returns the template text.
 */
export function loadSysTemplate(cwd: string, name: string): string {
  const candidates = [
    resolve(cwd, 'project/traceability/mounts/templates', name),
    resolve(cwd, 'yxspec-skills/yxspec/yxspec-sys-clarify/templates', name),
    resolve(cwd, 'yxspec-sys-clarify/templates', name),
    resolve(cwd, 'templates', name),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return readFileSync(candidate, 'utf8')
  }
  const bundled = BUNDLED_TEMPLATES[name]
  if (bundled === undefined) throw new Error('template_missing: ' + name)
  return bundled
}
