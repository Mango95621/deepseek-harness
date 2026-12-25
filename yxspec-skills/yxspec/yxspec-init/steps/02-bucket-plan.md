
> **本步原则**：切桶结果随策略；worker 派发/事件记入本步 traceability。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage init --node bucket-plan \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/manifest.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：volume-greedy 贪心装填** —— 按 manifest 文件体积切桶：单桶 ≤ `15` 个文件、≤ `300` KB；按分区分组深度 `1` 归族（1=同顶层分区尽量同桶；0=整树单分区，适用无顶层分区目录的 flat raw/）；A2 引用连通分量优先同桶。

```bash
python3 project/traceability/mounts/scripts/bucket-volume-greedy.py --manifest project/inputs/manifest.json --out project/inputs/bucket_plan.json \
  --max-files 15 --max-kb 300 \
  --partition-depth 1 \
  --xref-map ""
```

跑完向用户复述桶汇总（`--json` 的 `summary`：total_buckets / native_buckets / convert_buckets / attachment_buckets / worker_buckets）。产品现场需改上限/深度时走 `yxspec.json overrides.cells.bucket-plan.bucket.config`，不改本 cell。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/bucket_plan.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage init \
  --node bucket-plan --outputs "project/inputs/bucket_plan.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage init \
  --node bucket-plan --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
