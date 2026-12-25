
> **本步原则**：分片方案完全来自确定性规则（文件大小/行数 + 锚点关键词预匹配），跨次执行可复现；分批确认无人值守（V1.1 起）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage prd-analysis --node gen-batch-plan \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/extracted/prd/anchor_index.json project/inputs/parsed; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

```bash
CFG=project/inputs/clarify/prd/prd-pipeline-config.yaml
OUT=project/inputs/extracted/prd
PIPE=project/traceability/mounts/scripts/pipeline.py   # 打包后自动改写为包内挂载路径
python3 $PIPE gen-batch-plan --config $CFG --out $OUT/batch-plan.yaml
```

展示分片摘要（N 文件 / M batch / ~K 预估需求，六类分布）后**自动继续**，不阻塞等输入。0 batches → 停步查 parsed/。调分片参数改 `$CFG` `extract.max_lines_per_batch`（默认 1500，换模型 MUST 重跑校准回归）。

**完成条件**：batch-plan.yaml 存在且 batches ≥ 1；`PRDFP-BATCH`、`PRDFP-CONFIRM` → done。后置门控加强：`grep -c "batch_id" $OUT/batch-plan.yaml` ≥ 1。

台账 action：`batch-plan/gen-batch-plan`。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/prd/batch-plan.yaml; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage prd-analysis \
  --node gen-batch-plan --outputs "project/inputs/extracted/prd/batch-plan.yaml" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage prd-analysis \
  --node gen-batch-plan --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
