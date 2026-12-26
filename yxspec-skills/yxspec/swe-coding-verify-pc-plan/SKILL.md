---
name: swe-coding-verify-pc-plan
description: >-
  【swe-coding-verify-pc 专属·阶段1/3】PC 验证计划生成：Gate Check（委托 coding-gate-reconcile）、
  仅对 new/evolve 模块 spawn yxspec-verify-plan-worker 派生 G1 启动组关键词。仅当 coding-plan-index.md
  存在且有 done 模块时执行；review swe_coding 为编码完成机械门禁（`yxspec_swe_coding_review` 四项确定性检查，秒级）；
  缺位或未过不阻塞 verify。
  内部阶段 skill，仅由 /yxspec:swe-coding-verify-pc-v2 编排调用，不直接面向用户。
allowed-tools: Read, Write, Glob, Grep, Bash, Agent
---

# swe-coding-verify-pc-plan — PC 验证计划生成

> **目录隔离**：PC verify 唯一写入 `project/tasks/coding-verify-pc/`；`coding-verify/`（嵌入式专属）严禁读写。
> VP 矩阵不跨流程同步——嵌入式 verify 自有 worker 独立生成；本 skill 仅生成 G1 启动组关键词供 run 阶段派生。
> **验证范围**：纯业务逻辑（`app/` `features/` `common/`）；AL 层及以下由嵌入式 verify 保证。

## 角色
PC 验证计划编排者。Gate + VP spawn（仅 new/evolve）+ G1 关键词派生。不做编译/运行（run 阶段）。

## 前置产物（编排门禁 `yxspec_swe_gate_coding_verify { flow: 'verify-pc', gate: 'plan' }`）
- `coding-plan-index.md` 存在 + done 模块（done 计数由步骤 1 `yxspec_swe_gate_check` 判）
- `review-swe_coding-*.md` verdict ∈ {approved, conditional} —— **可选**（编码完成机械门禁，缺位或未过不阻塞 verify）
- INDEX 缺失 → 编排 rc=2 即停

## 变量
`INDEX=$BDIR/coding-plan-index.md`（本批次 INDEX，F' 批次内化）。
批次定位（v4.1 §4.3）：反查 `yxspec_swe_coding_batch` current-batch 扫描；PC verify 产物入 `$BDIR/verify-pc`（与嵌入式 `$BDIR/verify` 隔离）。
```
BATCH = yxspec_swe_coding_batch { command: 'current-batch', root: '.' }
BDIR=project/tasks/coding-$BATCH
INDEX=$BDIR/coding-plan-index.md
PCDIR=$BDIR/verify-pc
```

---

## 步骤 1：Gate Check（委托 `yxspec_swe_gate_check`，原宿主 coding-gate-reconcile）
```
BATCH = yxspec_swe_coding_batch { command: 'current-batch', root: '.' }
INDEX=project/tasks/coding-$BATCH/coding-plan-index.md
PCDIR=project/tasks/coding-$BATCH/verify-pc
mkdir -p "$PCDIR/.spawn"
yxspec_swe_gate_check { command: 'verify', indexFile: '$INDEX', json: true }   # 输出落盘 $PCDIR/.spawn/verify_gate.json
```
读 `verify_gate.json`：`status=block`（done==0 / 必需文件缺）→ 报告 + 停止；`status=pass` → 提取 `project_path`/`modules_by_status`。
对 `review-swe_coding-*.md` 为**软读取**（编码完成机械门禁）：存在则读 verdict 作信息项，缺位/未过不阻塞，直接进入步骤 2。
PC 验证是编码 do 之后的并列可选分支，与 unit/integration/目标板 verify 无先后强制，也不强制 review swe_coding 先行。drift 处置同嵌入式 plan。

### 步骤 1.1：review swe_coding 缺位时的说明（机械门禁降级配套）

触发条件：`review-swe_coding-*.md` 不存在，或 verdict∉{approved,conditional}（编码完成机械门禁未做或未过）。

review swe_coding 已改为纯机械门禁（`yxspec_swe_coding_review` 四项确定性检查：tasks 状态 / TBD 扫描 / 死代码 / 基线漂移），其覆盖范围（计划兑现 / 需求覆盖 / 遗留标记 / 死代码 / 基线保持）由宿主工具保证零误报。功能正确性（接口签名 / 调用传参 / 协议字段 / 架构边界 / 防御性编程）由 PC 编译(G0)、进程启动(G1)、运行时验证承担。

**不 block**：缺位不停止 verify；在 `coding-verify-pc-report.md` 摘要注明「编码完成机械门禁未执行，功能正确性由 PC 运行时验证兜底」，照常进入步骤 2。

## 步骤 2：VP 生成（仅 new/evolve 模块）
retain 模块（`baseline_action=retain`）的 VP 产出在 run 阶段被 G1 关键词过滤丢弃、报告标 `n_a`，对它 spawn 即纯浪费。
spawn 前读 plan frontmatter `baseline_action` 字段过滤，仅对 `new`/`evolve` 的 done 模块 spawn
`yxspec-verify-plan-worker`（滑动窗口，并发上限 5），传 `platform=pc`。Worker 返回解析防御见 references/vp-filter-rules.md。

## 步骤 3：收集 VP → G1 启动组关键词
收集所有 verify-plan-worker 返回的 `vp_list`，G1 启动组关键词限缩到 `baseline_action ∈ {new, evolve}` 模块
（用户预期：仅验证本次变动模块）→ 去重写入 `$PCDIR/g1_keywords.txt`。其它模块在报告矩阵标 `n/a`。

## 完成条件
- `g1_keywords.txt` 落盘（new/evolve 模块 G1 关键词去重）

> 完成后由编排门禁 `yxspec_swe_gate_coding_verify { flow: 'verify-pc', gate: 'run' }` 放行，衔接 swe-coding-verify-pc-run。
