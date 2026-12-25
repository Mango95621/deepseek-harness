# 决议分流规则与 UF 处理（swe-coding-plan-resolve·下沉知识）

> 决议分流规则 + UF 处理。规则，非执行步骤。
> 共享脚本（auto_resolve / resolution_dialog / transition）的落位：`auto_resolve.py` / `resolution_dialog.py`（原宿主技能 `coding-resolution-interact`）/ `transition.py`（原宿主技能 `coding-state-transition`）全部随包 vendored 于 `scripts/`（运行期 `project/traceability/mounts/scripts/`，`plan_io.py` 与 `helpers/` 同目录；旧 `$SHARED_ROOT` 共享根与 `.claude/skills/coding-*` 宿主目录均已废除），环境变量 `YXSPEC_RESOLUTION_DIALOG` / `YXSPEC_TRANSITION_SCRIPT` 仍可覆盖。

## 三类 severity 的决议规则（核心，零阻塞）

| severity | proposed_default 语义 | 默认模式处置 |
|----------|---------------------|-------------|
| `advisory` | 建议 accept | 步骤 11 auto_resolve 自动 accept_default（decided_by=auto） |
| `blocking`（模块级） | 建议 accept | 步骤 12b 有 default → accept_default（auto）；无 default → no_default 保留 |
| `blocking_for_TASK-XXX` | **参考 / A-B 候选，非建议 accept** | **一律强制人工拍板**，不论有无 default（W6-X1/W6-X2 不可逆决策） |

> blocking_for_TASK-* 的 proposed_default 是「参考值/A-B 候选」而非「建议 accept」。
> 自动放行会绕过 W6-X1/W6-X2 强制人工决议 → blocking_split.py 对 `severity.startswith('blocking_for_TASK')`
> 一律判 no_default。

## scan-pending 输出契约

`resolution_dialog.py scan-pending --json` 返回 **JSON 数组**（`list[dict]`），非 `{"pending": [...]}` 字典。
正确消费：`items = json.load(f); for it in items:`。每条 item 字段：
`module_id` / `u_id` / `severity` / `topic` / `why` / `source_anchors` / `proposed_default` / `related_modules`。

默认行为：scan-pending 跳过 `resolution[].decided_by` 非空项（已决议不返出），
避免与步骤 11 auto_resolve 重复处理。

## apply-decision 副作用（共享脚本内部自动）

每条 `apply-decision`（accept_default/custom/skip/downgrade）触发：
1. `plan_io.write_resolution` / `downgrade_unresolved`（`decided_by=auto` 可追溯）
2. **msgbus 冲突自动修复**：若 unresolved 含 `msgbus_conflict_metadata` 且
   `conflict_type ∈ {sid_lparam_mismatch, dsc_share_data_mismatch}`，自动统一 subscriber 字面到 publisher；
   返回 `msgbus_auto_fix: {fixed: N, updated_plans: [...]}`，commit 时一并加入 git add
3. 决议关键句注入对应 TASK `done_check`
4. `transition.py` 走 D→B 单笔 commit（Doc 前缀）
5. `followup_arch_update` 由 unresolved 字段自动透传
6. **懒决议 warning（M-X15，不阻断）**：apply 前检查 decision 文本（accept_default 取 `proposed_default`、custom 取 `decision_text`），命中 `coding-do / 编码阶段 / do 阶段 … 查找 / 确认 / 提取 / 落地` 模式 → 输出 `lazy_resolution_warning: {u_id, message, decision_snippet, hint}`。决议**照常写入不阻断**，提示编排器/人工回 plan 当场 grep 出具体签名进 `upstream_apis[]`。例外：依赖**同轮其他模块产出**的确认（如同轮 do 才落地的字段）属合法推迟，warning 不触发（plan-worker 须在 proposed_default 指向具体模块+字段名，不得泛化）

## UF（上游反馈）处理规则

步骤 10 命中以下不得在 plan 私自兜底，也不直接推荐 `/yxspec:change`：
- SW-ARCH 缺失真实契约
- SWR 的 `derived_from` / SRS 锚点 / 协议字段来源缺失或矛盾
- `followup_arch_update=true`（需反向更新 SW-ARCH / SW-SRS）
- plan-worker 发现 API 白名单 / DSC / msgbus / type ID 与上游权威来源不一致

处理：调 `yxspec-upstream-feedback` skill 输出精确 `/yxspec:feedback create` 命令 + 参数表 + payload。
参数不足 → `feedback_command_ready=false` + `missing_required_fields`，不编造。
本命令不直接写 UF 文件，正式入口是 `/yxspec:feedback create`。
blocking UF 候选记录到步骤 14 报告，模块照常推进；do 阶段如需严格 UF 门控由 do 自行加。

## 失败模块 UF 分类（spawn 阶段透传）

步骤 10 扫 failed 模块 notes 含 `category=`（取值见 spawn/decision-schema.md）：
`upstream_contract_missing` / `protocol_unresolved` / `api_whitelist_drift` 命中上游关涉词 → 进 UF 判定；
`local_error` 按常规 failed 处理。宽匹配：notes 含 upstream/SW-ARCH/SW-SRS/DSC/msgbus/protocol/followup_arch_update 也命中。

## 人工模式交互格式（--interactive 可选，与默认自动模式 12b 互斥）

仅当用户显式 `--interactive` 时进入。先 `resolution_group.py` 按 (module_id, 主题类别) 分组，
批量组（count≥2）优先；再按下方格式交互，逐项/批量调 `resolution_dialog apply-decision`。

### 批量组（count ≥ 2，合并展示）
```
📋 {module_id} {module_name} — {category} ({count}条)
   [U-{u_id}] {topic_short} → proposed: {proposed_default}
   ...
   全部接受? [Y]全部接受  [N]逐个处理  [S]全部跳过
```
- `[Y]`：组内每条**串行** `apply-decision --decision-type accept_default`
- `[N]`：回退单例流程，逐项处理组内每条
- `[S]`：全部 skip（不写 resolution）

### 单例组（count == 1，逐项展示）
按 severity 优先（blocking 优先），逐项展示。`related_modules[]` 非空时先打印 fan-out 提示行：
```
🛑 [{n}/{K}] {u_id} ({module_id} / {severity})
  topic: {topic}
  why:   {why}
  锚点:  {source_anchors[0]} ...
  proposed_default: {proposed_default}
  ⚠ 关联模块（同源 SRS-L{srs_line}）：{module_id} {module_name}（{matched_swr}）
     注：本决议若改变契约（SID/lparam/接口名），关联模块对应 TASK 也需同步调整

  请选择：
  [1] 接受 proposed_default（默认；回车）
  [2] 自定义决议（输入文本）
  [3] 跳过本项（保持 blocking）
  [4] 降级为 blocking_for_TASK-XXX（输入受影响 TASK 列表）

> followup_arch_update（是否触发上游反馈 UF）？[y/N]
```
`related_modules[]` 为空时不打印 fan-out 提示行（保持简洁）。

### apply 落地（每条决议）
```bash
python3 project/traceability/mounts/scripts/resolution_dialog.py \
  apply-decision --plan-file {plan_file} --u-id {u_id} \
  --decision-type {accept_default|custom|skip|downgrade} \
  --decision-text "{决议内容}" --action "{落地动作摘要}" --followup "{后续建议}" \
  $([[ {followup} == y ]] && echo "--followup-arch-update") \
  $([[ {decision_type} == downgrade ]] && echo "--affected-tasks {TASK-IDs}") \
  --module-id {module_id} --plan-dir "$PLAN_DIR/"
```
内部自动 write_resolution/downgrade + msgbus 自动修复 + done_check 注入 + transition D→B commit（见上「apply-decision 副作用」）。
skip 不写 resolution、不 commit。`followup_arch_update=y` 时调 upstream-feedback skill 生成 `/yxspec:feedback create` 候选。
