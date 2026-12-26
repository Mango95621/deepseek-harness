> [yxspec 资产化] 复制自旧仓 `.claude/skills/swe-coding-do-spawn/references/closeout-branches.md`——逐字保留（仅加本溯源行），
> 随所属策略 cell 资产化；归位/退役随主会话统一裁决。
# spawn 阶段收口分支（swe-coding-do-spawn·下沉知识）

> 步骤 10 单模块收口的六分支完整 transition 命令模板。对应原 swe-coding-do 命令 Step 10.1~10.6。
> 状态转换与流水线账本统一走宿主工具 `yxspec_swe_transition` / `yxspec_swe_pipeline_state`；`yxspec_swe_transition` 缺省按 INDEX `project_path` 取源码根（按轨）。

## 10.1 读取结果文件

```
Read $DO_DIR/coding-result-{module_id}.md
```
- 文件存在 → 从中读取 `self_check`、`task_blocked_unresolved`（如有）、`source_files`、`reuse_evidence[]`（如有）、`next_task`（如有）
- 文件不存在 → 视为 `self_check: failed`，备注「结果文件缺失」

按 self_check 走对应分支（10.2~10.6）。

## 10.2 passed 收口（transition --to done --enable-review-gate）

仅当 `self_check == passed`。

**取 LAST_SUCCESS_SHA**（review-gate diff-only 模式起点）。用 `yxspec_swe_pipeline_state` 取 done 集合中任一已 done 模块的 last_success_sha；首次 / 全新项目无 done 模块时回退 `git rev-parse HEAD`：
```
# {done_module_id} = 本轮 done 集合中任一已收口模块（编排器状态机维护）；首个收口模块时为空
yxspec_swe_pipeline_state { command: 'read', module: '{done_module_id}', field: 'last_success_sha' }
# 输出为空时回退：
git rev-parse HEAD
```

```
yxspec_swe_transition {
  module: '{module_id}',
  to: 'done',
  enableReviewGate: true,
  sinceCommit: '$LAST_SUCCESS_SHA',
  sourceFiles: '{逗号分隔 source_files，主仓相对路径（取自 coding-result；transition 自动归一化子模块相对/绝对路径）}',
  reviewSearchRoot: '{effective_path}',
  reuseExemptSymbols: '{从 result reuse_evidence[].baseline_symbol 提取，逗号分隔；无则空}',
  commitFiles: '{同 source_files 坐标系，逗号分隔去重}',
  commitPrefix: 'Added',
  commitMessageBody: '{module_name} 模块编码完成（{baseline_action_actual}）',
  extraField: ['notes={module_name} 编码完成（{baseline_action_actual}），所有 TASK done'],
  markSuccess: true
}
```

transition 内部自动：①取 T_now ②review-gate 双查：扫源文件 TBD/TODO 残留 + **反死代码门**（--review-search-root 启用：本模块 spawn 任务中新增的业务出口函数 pub_/report_/handle_/on_ 若工程内无调用者且未被 &取地址注册即判死代码；--reuse-exempt-symbols 命中的已验证复用出口函数豁免），任一不通过降级 failed 并 mark-review-failed（短路）③plan_io.write-index-row 写 status + coding_done_at + extra_field ④submodule-aware-commit 分组提交 ⑤mark-success 写 last_success_sha。

返回 JSON 含 `forced_to_failed_by_review: true` → 走 10.3。

## 10.3 review-gate 拦截处置（落 failed + mark-review-failed 粘性）

承接 10.2 中 review-gate 拦截（TBD 残留 / 反死代码门失败）的模块：
- transition 已自动写 `status=failed` + `mark-review-failed` 粘性
- **零阻塞**：review-gate 拦截属代码质量问题，rebake 同代码无意义 → **不入步骤 9 rebake 候选**（步骤 9.1 排除 review_failed 粘性模块），落 UF 候选，不拖垮全局；下游 verify 自然跳过 failed

不 commit、不 mark-success（commit 由 transition 在 10.2 短路前已完成或未完成不影响；mark-success 跳过避免污染 last_success_sha）。

## 10.4 failed 收口（self_check==failed）

```
yxspec_swe_transition { module: '{module_id}', to: 'failed', extraField: ['notes={失败原因}'] }
```
不 commit、不 mark-success。模块进步骤 9 rebake 候选（rebake 一轮，仍失败则步骤 9.4 转 blocked + UF）。

> 本子步骤只承接 self_check==failed 的收口；review-gate 拦截已由 10.3 独立处置。

## 10.5 partial_done 收口（追加回 pending 队尾）

```
yxspec_swe_transition { module: '{module_id}', to: 'partial_done', extraField: ['notes=next_task={result.next_task}'] }
```
模块追加回 `pending` 队尾。

## 10.6 done_with_blocked_tasks 收口

```
yxspec_swe_transition { module: '{module_id}', to: 'done_with_blocked_tasks', extraField: ['notes=passed with task_blockers'] }
```

worker 自检通过但存在 task_blockers 跳过的 TASK（处于 blocked 状态）——此时不应标 done，否则下游追踪矩阵误判「全部 TASK 完成」。`done_with_blocked_tasks` 明确传递「业务出口已实现，但 N 个 TASK 因上游未决议被跳过」。`yxspec_swe_plan_io` 写索引时允许此状态，且 tasks[] 含 blocked 不算 pending。
