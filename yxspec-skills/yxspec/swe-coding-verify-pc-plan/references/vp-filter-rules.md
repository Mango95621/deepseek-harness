# VP 返回解析防御（verify-plan-worker 结果过滤规则）

> 说明：原版 `vp-filter-rules.md` 在 M1/Req-Trace 清理中被误删且无 git 历史可恢复（快照工作区），
> 本文件依据 SKILL.md 步骤 2/3 上下文重建，承载同等防御语义；后续如有原版找回可覆盖本文件。

## 1. 过滤范围（与 SKILL 步骤 2 一致）

- 仅 `baseline_action ∈ {new, evolve}` 的 done 模块的 VP 参与收集。
- `baseline_action=retain` 模块的 VP **直接丢弃**（run 阶段 G1 关键词已按 new/evolve 限缩，
  retain 的 VP 即便收集也不会被验证，报告矩阵标 `n/a`）。

## 2. Worker 返回解析防御

| 异常态 | 判定 | 处置 |
|--------|------|------|
| 返回不含 `vp_list` 键 / 非对象 | 结构漂移 | 该模块记 0 条 VP + stderr 告警，不中断其它模块收集 |
| `vp_list` 元素缺 `g1_keywords`（或等价字段） | 字段漂移 | 该条跳过；模块所有条目均无效时告警「该模块 VP 全部无效」 |
| 关键词为空串 / 纯空白 / `#` 注释行 | 无效词 | 逐条剔除；剔除后为空则该模块无 G1 关键词，报告该模块 G1 列标 `n_a` |
| 重复关键词（跨模块/跨 VP） | 冗余 | 步骤 3 落盘前统一去重（`sort -u` 语义） |
| Worker 超时/失败无返回 | spawn 异常 | 该模块记失败并继续；**不得**用其它模块 VP 或凭空词兜顶 |

## 3. 空集语义（防漏检，与 `yxspec_sqt_pc_log_search` 空集守卫同源）

- 全部 new/evolve 模块均无有效 G1 关键词 → `g1_keywords.txt` 允许为空文件落盘，
  但必须在返回摘要中**显式标注**「G1 关键词空集：G1 组将恒 fail（判据缺失），请检查 verify-plan-worker 产出」。
- **禁止**因空集而跳过 `g1_keywords.txt` 落盘——下游编排门禁 `--gate run` 以该文件存在性为放行条件。

## 4. G1 关键词派生口径

- 关键词优先取 VP 中运行时日志判据：`[模块标签]` 形态、`.c` 源文件名、含空格的日志消息片段
  （见 `yxspec_sqt_pc_log_search` 的 `classify_keyword` primary 特征）。
- 纯函数名形态的词归 secondary，落盘不剔除但编排器应知悉其命中不保证（S1/G1 判定以 primary 为主）。
