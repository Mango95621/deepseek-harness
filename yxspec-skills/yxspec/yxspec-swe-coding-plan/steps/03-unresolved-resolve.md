
> **本步原则**：入口门禁不过不进入决议：plan 产物缺失或 frontmatter 缺 schema 必填字段即停步并逐条点名 module_id + 缺失字段（原先拖到 do 阶段才拦，此处即阻断）。零阻塞总则：决议不问不停——advisory 与有 default 的模块级 blocking 自动 accept（decided_by=auto 可追溯）；blocking_for_TASK-* 的 proposed_default 是参考值非建议，强制人工拍板不自动放行；no_default 项不等待用户，落 resolution_auto_result.json 留给 do 阶段 gate 拦相关模块。UF 命中不在 plan 私自兜底、不直推 change：输出 /yxspec:feedback create 候选即推进，闭环归 feedback 事后处理。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```
yxspec_ledger_step { traceRoot: 'project/traceability', stage: 'swe-coding-plan', node: 'unresolved-resolve', action: '<策略标识，<capability>/<impl>>', inputCount: <输入规模>, outputCount: <产出规模>, skipped: <跳过数>, retry: <重试数>, error: <失败数>, summary: '<一句话 + 关键计数>' }
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/tasks; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：zero-block（unresolved 决议闭环，零阻塞）** —— 批次反查定位 `$BDIR` → ⓪ 入口门禁（plan 产物 + frontmatter 必填字段）→ ① UF 关涉判定 → ② advisory 自动决议 → ③ blocking 分流 → ④ 复核残留。决议分流语义（三类 severity 规则 / scan-pending 输出契约 / apply-decision 副作用 / 人工模式交互格式）见 `project/traceability/mounts/rules/resolution-rules.md`。

**宿主依赖（声明不搬，宿主技能库按名加载）**：`yxspec-upstream-feedback`（① UF 候选生成——本命令不直接写 UF 文件，正式入口是 `/yxspec:feedback create`）；`coding-resolution-interact`（scan-pending / apply-decision 经宿主工具 `yxspec_swe_resolution_dialog`；`yxspec_swe_blocking_split` 内部复用同源实现）；`coding-state-transition`（apply-decision 副作用内含 D→B transition，经 `yxspec_swe_transition`）。旧默认宿主路径 `.claude/skills/coding-resolution-interact/` 在本工作区不存在。

**批次定位**：

```
BATCH = yxspec_swe_coding_batch { command: 'current-batch', root: '.' }
BDIR=project/tasks/coding-$BATCH
INDEX=$BDIR/coding-plan-index.md
PLAN_DIR=$BDIR/plan
SPAWN=$PLAN_DIR/.spawn
```

**⓪ 入口门禁**（计划产物齐备 + plan frontmatter schema 必填字段；rc=2 停步——**逐条点名 module_id + 缺失字段**，不笼统报「plan 不合规」）：

```
yxspec_swe_resolve_zero_block {
  codingBatch: 'native',
  tasksRoot: 'project/tasks',
  planIo: 'native',
  planDirName: 'plan',
  planNameGlob: 'coding-plan-mod-*.md',
  json: true
}
```

rc 语义：`0` 放行；`2` 门控不过（无 plan 产物 / 必填字段缺失 / 无批次）；`1` schema 或 plan_io 不可用（门禁失效，停步不静默）。

**① UF Hook——failed 模块关涉判定**：扫 INDEX/plan 中 failed 模块的 notes，命中 `category ∈ {upstream_contract_missing, protocol_unresolved, api_whitelist_drift}` 或宽匹配关涉词（`upstream,SW-ARCH,SW-SRS,API,DSC,msgbus,protocol,followup_arch_update`）→ 对每条调宿主 `yxspec-upstream-feedback` skill 生成 `/yxspec:feedback create` 候选命令 + payload；参数不足输出 `feedback_command_ready=false` + `missing_required_fields`，不编造。**零阻塞**：UF 候选只记录（供 report 步汇总），模块照常推进，不等待闭环。`local_error` 按常规 failed 处理不进 UF。

**② advisory 自动决议**（仅 advisory 有 default → accept_default，decided_by=auto；blocking/blocking_for_TASK-* 不在此处理）：

```
yxspec_swe_auto_resolve { planDir: '$PLAN_DIR/', quiet: true }
# 输出落盘 $SPAWN/auto_resolve_result.json
```

**③ blocking 分流**（按 default 自动分流，不读 stdin、不等用户；`--interactive` 可选人工模式与本命令互斥，进入条件与交互格式见 resolution-rules.md「人工模式交互格式」）：

a) 扫待决议项（默认跳过已决议项，避免与 ② 重复处理）：

```
yxspec_swe_resolution_dialog {
  cmd: 'scan-pending',
  indexFile: '$INDEX',
  severityFilter: 'blocking',
  json: true
}
# 输出落盘 $SPAWN/resolution_pending.json
```

空数组 → 直接跳 ④。

b) 独占脚本分流（有 default 且非 `blocking_for_TASK*` → accept_default（auto）；TASK 级阻塞/无 default → no_default 保留，落 `resolution_auto_result.json` 供 report 步 UF 候选）：apply-decision 内部自动 write_resolution + msgbus 冲突对齐 + done_check 注入 + transition D→B commit（副作用清单见 resolution-rules.md）：

```
yxspec_swe_blocking_split {
  pendingFile: '$SPAWN/resolution_pending.json',
  out: '$SPAWN/resolution_auto_result.json',
  planDir: '$PLAN_DIR/'
}
```

（可选人工模式：`yxspec_swe_resolution_group { pendingFile: '$SPAWN/resolution_pending.json', out: '$SPAWN/resolution_grouped.json' }` 分组后逐项/批量 `yxspec_swe_resolution_dialog { cmd: 'apply-decision', ... }`，用户选项 [1]accept_default [2]custom [3]skip [4]downgrade；followup_arch_update=y 时调 upstream-feedback skill。）

**④ 决议完成后复核**（不等待，零阻塞收尾）：

```
yxspec_swe_resolution_dialog {
  cmd: 'scan-pending',
  indexFile: '$INDEX',
  severityFilter: 'blocking',
  json: true
}
# 输出落盘 $SPAWN/resolution_remain.json
```

残留 blocking 非空 → 输出一行告警 `仍有 N 条 blocking 无 proposed_default（记 resolution_auto_result.json，do gate 拦相关模块），UF 候选见完成报告`，**不停步**。

**收尾自检**（post 判据，rc≠0 本步未完成）：`$SPAWN/auto_resolve_result.json` 存在且 `still_blocking` 只含非 advisory；`$SPAWN/resolution_auto_result.json` 与 `$SPAWN/resolution_remain.json` 已落盘：

```
# 用 Read 核对（$SPAWN）：
#   1. auto_resolve_result.json / resolution_auto_result.json / resolution_remain.json 均已落盘
#   2. auto_applied 每条在对应 plan 的 resolution[] 确有同 id 条目；apply_failed 为空
#   3. 按 plan frontmatter unresolved[] 回查：无 severity=advisory 且 status=pending 残留
#      （注：still_blocking 元素为 "<module_id>.<u_id>"，blocking 残留是零阻塞设计允许的）
# 通过 → 复述 unresolved-resolve 自检通过: 决议闭环零阻塞完成；否则报自检失败并停步
```

> 幂等：scan-pending 与 auto_resolve 均跳过 `decided_by` 非空项——重跑只处理新增 pending；resolution 产物重写同值。

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```
yxspec_fault_record { traceRoot: 'project/traceability', stage: 'swe-coding-plan', node: 'unresolved-resolve', phase: '<gate|execute|post|dispatch|other>', category: '<gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other>', rc: <失败命令退出码，机械抄>, repro: '<可重放的失败命令行，机械抄>', evidence: '<错误输出头几行/缺失路径，机械抄>' }
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
