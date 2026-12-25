> 归属：swe-coding-verify-pc 专属规则（PC plan 阶段判定口径）；随策略 cell references/rules 走。

# VP 模块过滤与 Worker 返回防御（PC plan 阶段下沉）

## baseline_action 过滤（仅 spawn new/evolve）

retain 模块（`baseline_action=retain`）本次未变更，VP 产出在 run 阶段被 G1 关键词过滤丢弃、报告标 `n_a`。
spawn 前读 plan frontmatter `baseline_action` 字段过滤：
- `new` / `evolve` → spawn verify-plan-worker
- `retain` → 跳过，不 spawn（纯浪费）

## 用户预期①：仅验证本次变动模块
G1 启动组仅要求新增/演进模块正常 init + start，未变更模块的 init 不在本次 verify 范围。
G1 关键词清单由 plan 步骤 3 派生时按 `baseline_action ∈ {new, evolve}` 过滤；其它模块在报告矩阵标 `n_a`。

## Worker 返回解析防御

对每个 verify-plan-worker 返回做最小校验后合并：

| 返回特征 | 判定 | 动作 |
|----------|------|------|
| 含 `status: done` + `vp_list:` | 正常 | 解析 vp_list，合并 |
| 含 `status: failed` | Worker 主动报失败 | 记录该模块 VP 为 failed，不重试 |
| 无上述标记 / 格式无法识别 | 解析异常 | 该模块单独重试一次 spawn（附格式纠正提示）；重试仍失败记 `parse_error` |
