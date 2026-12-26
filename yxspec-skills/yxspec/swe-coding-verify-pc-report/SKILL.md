---
name: swe-coding-verify-pc-report
description: >-
  【swe-coding-verify-pc 专属·阶段3/3】PC 验证收尾：逐模块 mark-verified、生成 coding-verify-pc-report.md
  （out_of_pc_scope 逐项列出）、pc-env 环境还原（除非 --keep-env）。仅当阶段2 收官门通过
  （coding-verify-pc/.spawn/run_state.json 存在）时执行。内部阶段 skill，仅由 /yxspec:swe-coding-verify-pc-v2
  编排调用，不直接面向用户。
allowed-tools: Read, Write, Glob, Grep, Bash, Skill
---

# swe-coding-verify-pc-report — PC 验证收尾

## 角色
PC 验证收尾者。mark-verified + 报告 + 环境还原。

## 前置产物（编排门禁 `yxspec_swe_gate_coding_verify { flow: 'verify-pc', gate: 'report' }`）
- `$PCDIR/.spawn/run_state.json` 存在（run 阶段产物）。缺失 → 编排 rc=2 即停。

## 变量
批次定位（v4.1 §4.3）：反查 `yxspec_swe_coding_batch` current-batch 扫描；PC verify 产物在 `$BDIR/verify-pc`（run 阶段已写入）。
```
BATCH = yxspec_swe_coding_batch { command: 'current-batch', root: '.' }
BDIR=project/tasks/coding-$BATCH
INDEX=$BDIR/coding-plan-index.md
PCDIR=$BDIR/verify-pc
```

---

## 步骤 1：mark-verified
逐模块写 `verify_done_at`。全 ✅ 模块调 `mark-verified`（`yxspec_swe_transition { ..., markVerified: true }` 或 `yxspec_swe_pipeline_state { command: 'mark-verified', ... }`）。`verify_stuck` 模块保持状态，报告"人工介入点"段列出。

## 步骤 2：报告生成
按 `templates/coding-verify-pc-report.md.tpl` 渲染 `coding-verify-pc-report.md`。
- **out_of_pc_scope 事件**逐项列出（涉及文件、失败描述、建议走嵌入式 verify），不阻塞 result。

## 步骤 3：环境还原
调 `Skill(pc-env, restore)`。`--keep-env` 则跳过。
还原唯一走 `pc-env restore`（基于 baseline-diff，覆盖 `PULL_SPECS` 全集）。

## 完成条件
- `coding-verify-pc-report.md` 落盘
- 全 ✅ 模块 mark-verified；`verify_stuck` 模块在"人工介入点"列出
- pc-env 已还原（或 `--keep-env`）
- `out_of_pc_scope` 不阻塞通过，但已在报告逐项列出
