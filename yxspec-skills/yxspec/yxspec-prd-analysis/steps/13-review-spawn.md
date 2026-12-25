
> **本步原则**：N1 新鲜度——PRD hash ≠ .sha256 记录（补提取/修复后变更）→ review 必须重跑；RQ-11 三通道复核未完成，verdict 不得 PASS。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage prd-analysis --node review-spawn \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/extracted/prd/prd-merged.md project/specs/prd; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

> **派发协议与反例黑名单唯一源**：`project/traceability/mounts/references/dispatch-protocol.md`（先读后派发）。

```bash
CFG=project/inputs/clarify/prd/prd-pipeline-config.yaml
OUT=project/inputs/extracted/prd
PIPE=project/traceability/mounts/scripts/pipeline.py   # 打包后自动改写为包内挂载路径
python3 $PIPE gen-worker-prompts --config $CFG --mode review \
  --prd project/specs/prd/prd-{project_id}.md --merged $OUT/prd-merged.md \
  --out $OUT/worker_prompts/worker_prompts_review.json
```

1. **pre-review**（与 Generate 并行；角色 = `project/traceability/mounts/prompts/review-worker.md`）：基于 prd-merged.md 执行 RQ-2/3/4 → `pre-review-report-{spec_id}.md`
2. **post-review**（PRD 定稿后）：基于完整 PRD 执行 RQ-1/5/6/7/8/9/**11**（三通道处置复核：skips/+clq/ 总账 out_of_scope/non_function skip、table_row_skips"无量化"登记、marginal_match 抽检）→ 合并 pre findings → `review-report-{spec_id}.md`

**完成条件**：review-report 落盘且 RQ-11 复核完成；`PRDFP-REVIEW` → done。

台账 action：`review-spawn/pre+post 双段`。

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage prd-analysis \
  --node review-spawn --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
