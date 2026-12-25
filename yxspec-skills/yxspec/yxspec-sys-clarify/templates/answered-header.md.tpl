# {{matrix_id}} — 已回答固化版

> **固化时间:** {{answered_at}}
> **来源:** {{source_matrix}}
> **回答统计:** 已答 {{answered}} / 未答 {{open}}（其中 48h 超时退避 [CLQ-PENDING] {{pending}}）

## 使用说明

- 本文件是 `{{source_matrix}}` 的作答固化副本：`answer_status.answered > 0` 的条目以本文件为准，
  下游（prd-writeback / SYS.2）只读本文件，不再读未答原件。
- 48h 超时退避条目标注 `[CLQ-PENDING]`：涉及值以待决继续；answer 到达后由 answer-import
  批量替换为决策值并重新评估。
- 未答（open）条目保留在总览中，后续补答后重跑本步刷新固化。
