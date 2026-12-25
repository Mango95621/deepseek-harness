
> **本步原则**：V2.2 契约 = 零全量读取（worker 唯一输入 slice_path 分片包 ≤20KB）；AI 不可用/超时 → 降级维持现状折叠 + OI，不阻塞（红线②）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage prd-analysis --node merge-judge \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/extracted/prd/prd-merged.md; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

> **派发协议与反例黑名单唯一源**：`project/traceability/mounts/references/dispatch-protocol.md`（先读后派发）。

```bash
CFG=project/inputs/clarify/prd/prd-pipeline-config.yaml
OUT=project/inputs/extracted/prd
PIPE=project/traceability/mounts/scripts/pipeline.py   # 打包后自动改写为包内挂载路径

# 1. 七类候选切片（确定性；内联 entry_snippet + 域锚点候选 + 域码归一化）
python3 $PIPE judge-prep --config $CFG
#    → adjudicate-prep.json：unmatched_high_confidence / semantic_divergence_groups /
#      cross_anchor_same_values / manual_review_dups / auto_merge_dups / anchor_dups /
#      cross_source_conflicts / cross_domain_dups, counts
# 2. 按组分片（组 A 合并类 manual_review+divergence+cross_anchor+cross_domain /
#    组 B 归位类 unmatched / 组 C 一致性类 cross_source / 组 D 锚点多义类 anchor_dups），
#    滑窗 spawn merge-judge（角色 = project/traceability/mounts/prompts/merge-judge-worker.md；调度协议同派发协议；
#    动作集 MERGE/RESOLVE/KEEP_BOTH·CONFIRM/SPLIT/ASSIGN_ANCHOR）→ 各分片输出裁决 JSON
# 3. 执行裁决 + auto_merge 直执行（脚本；audit 全落盘）
python3 $PIPE judge-apply --config $CFG --adjudication <合并后的裁决JSON> \
  --merged $OUT/prd-merged.md --out $OUT/prd-merged.md --audit $OUT/adjudicate-audit.json
```

**完成条件**：`PRDFP-JUDGE` → done；adjudicate-audit.json 落盘（或降级路径显式记录后放行）。

台账 action：`merge-judge/judge-prep+分片 spawn+judge-apply`。

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage prd-analysis \
  --node merge-judge --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
