
> **本步原则**：~33 项 EQ/MQ/GQ/RQ 全 PASS 才可定稿；失败按路由表回对应步修复重跑，禁止直编 PRD。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```
yxspec_ledger_step { traceRoot: 'project/traceability', stage: 'prd-analysis', node: 'verify', action: '<策略标识，<capability>/<impl>>', inputCount: <输入规模>, outputCount: <产出规模>, skipped: <跳过数>, retry: <重试数>, error: <失败数>, summary: '<一句话 + 关键计数>' }
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/extracted/prd/prd-merged.md project/specs/prd; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

```
yxspec_product_pipeline { command: 'verify', config: 'project/inputs/clarify/prd/prd-pipeline-config.yaml', prd: 'project/specs/prd/prd-{project_id}.md', merged: 'project/inputs/extracted/prd/prd-merged.md' }
# 定版前三层：
yxspec_product_pipeline { command: 'sign-off', config: 'project/inputs/clarify/prd/prd-pipeline-config.yaml', prd: 'project/specs/prd/prd-{project_id}.md' }
yxspec_product_pipeline { command: 'recall-check', config: 'project/inputs/clarify/prd/prd-pipeline-config.yaml', prd: 'project/specs/prd/prd-{project_id}.md' }
yxspec_product_pipeline { command: 'diff', config: 'project/inputs/clarify/prd/prd-pipeline-config.yaml', baseline: '<上次定版快照>' }   # MISSING/VALUE-SHIFT>0 须人工确认回填 A.4
```

verify 自动落盘三通道总账（`skips/{bid}.json` + `clq/{bid}.json`，供 RQ-11 人工复核）+ GQ 层 source_recall 门（`source_recall_strong` 硬指标 0.85 缺省 / `source_recall_fail=true` 后转 issue 阻断）+ A.6 附录锚点映射（键 {req_id, anchor_id, type_code, domain, params}）。

**失败处置路由**（设计内跳转 `yxspec_skill_inject { ..., goto: '<目标步>' }`）：EQ fail / C-G5-8 → 跳转 `extract-spawn`（或 anchor-judge supplement 补提）；MQ fail / ANCHOR-DUP / cross-source 未裁决 → 跳转 `merge-judge`；source_loop AC / RQ-8 / GQ-8 → `pre-gate` 定位条目打回 partial 重 merge；GQ fail → 跳转 `generate-spawn`；RQ fail → 跳转 `review-spawn` 或人工裁决；SRC-RECALL warning → 按 source-recall-report.json 缺口补处置。

**完成条件**：EQ/MQ/GQ/RQ 全 PASS + sign-off 三层（inputs_hash/全绿/审查报告时效）+ recall-check + diff 确认；`PRDFP-VERIFY` → done。

台账 action：`verify/EQ-MQ-GQ-RQ+sign-off+recall-check+diff`。

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```
yxspec_fault_record { traceRoot: 'project/traceability', stage: 'prd-analysis', node: 'verify', phase: '<gate|execute|post|dispatch|other>', category: '<gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other>', rc: <失败命令退出码，机械抄>, repro: '<可重放的失败命令行，机械抄>', evidence: '<错误输出头几行/缺失路径，机械抄>' }
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
