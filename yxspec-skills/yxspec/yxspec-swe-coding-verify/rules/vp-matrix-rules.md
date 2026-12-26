> [yxspec 资产化] 复制自旧仓 `.claude/skills/swe-coding-verify-plan/references/vp-matrix-rules.md`——判定正确性之根，逐字保留（仅加本溯源行）。
> 原型多命令共用（verify / verify-pc 双平台变体），归位随主会话统一裁决；正文未做任何删改。

# VP 矩阵生成规则（plan 阶段下沉）

## reconcile drift 处置（`yxspec_swe_gate_check` 返回 drift_count>0 时）

| drift reason | 判定 | 动作 |
|--------------|------|------|
| `self_check=partial` | 核对模块 review verdict | approved→降级继续；conditional→检查 coding-result partial 原因是否已在修复覆盖 |
| `worktree=clean, sha=empty` | worker 未提交产物 | coding-result 存在→继续；缺失→block |
| `verdict != approved` | 审查回归 | advisory（提示审查状态回归，不 block；review swe_coding 为编码完成机械门禁，缺位不影响 verify） |

## plan_incomplete 降级（frontmatter 关键字段缺失）

任一模块 plan frontmatter 缺 `protocol_related` / `source_files` / `protocol_docs`：
- **不硬停**。该模块在 VP 矩阵标记 `plan_incomplete`，C4 握手跳过（worker 不 spawn）。
- 其他模块正常进入 run 阶段。
- plan.md「人工介入点」段登记 `plan_incomplete` 模块 ID + 缺失字段清单。

## Worker 返回解析防御

对每个 verify-plan-worker / handshake-worker 返回做最小校验后合并：

| 返回特征 | 判定 | 动作 |
|----------|------|------|
| 含 `status: done` + `vp_list:` | 正常 | 解析 vp_list，合并到 VP 矩阵 |
| 含 `status: failed` | Worker 主动报失败 | 记录该模块 VP 为 failed，不重试 |
| 无上述标记 / 格式无法识别 | 解析异常 | 该模块单独重试一次 spawn（附格式纠正提示）；重试仍失败记 `parse_error` |

## VP-S1 自动注入

编排器在 plan 渲染末尾对每份计划自动追加一行：
```
| VP-S1 | (全局) | - | 设备复位检测 + 默认 120s 稳定性窗口 | S1 | (none) | verdict==stable | (待执行) |
```
该 VP 不归属任何模块，跨模块共用一行。窗口时长由 `VERIFY_S1_DURATION`（默认 120s）控制。

## BLOCKED VP 注入与渲染

verify-plan-worker 检测到 plan frontmatter `unresolved[]` 含 `severity: blocking_for_TASK-*` 时，
对应 TASK 直接生成 `group=BLOCKED` 的 VP。编排器渲染 VP 矩阵时：
- 验证组列填 `BLOCKED`；预期日志关键词列填 `N/A`
- 通过条件列填 worker 返回的 `pass_condition`（含 `blocked_by_unresolved: {U-IDs}`）
- **结果列直接填 `⏭️ blocked_by_unresolved`**（不进入「待执行」）
- BLOCKED VP 不进入 run 阶段 G1/G2 keywords 文件（worker 已确保 keywords=N/A）
- BLOCKED VP 不进入 fix loop（即使整轮失败也不重派对应 TASK）
- 跨阶段契约：plan 阶段用户拍板的「降级 blocking_for_TASK-XXX」决定在此处自动尊重，
  避免 verify 修一个编码阶段已跳过的功能
