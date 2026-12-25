
> **本步原则**：从各桶 JSON 汇总编号：按 (bucket_id, local_id) 桶序**恒从 AMB-001 确定性编号**（同输入同号、重跑幂等；M4 全幂等，无增量续号）；回写副本前先清旧 `## Clarification Notes` 段，不留双份；有 clarify 答案索引（clq_index.json）时把已答项渲染为 `[CLARIFIED: CLQ-… | AMB-…]`，该文件缺失即降级（不阻塞、不停步）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage init --node ambiguity-merge \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/extracted/init project/inputs/parsed; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：amb（AMB 合并编号）** —— 合并各桶 `project/inputs/extracted/init/bucket_ambiguity_*.json`，按 (bucket_id, local_id) 桶序**从 AMB-001 确定性编号**（同输入同号，重跑幂等），回写副本末尾 `## Clarification Notes` 段（写入前清旧注记，不留双份）。`project/inputs/clarify/clq_index.json` 若存在（上游 clarify 已答索引），已答项渲染为 `[CLARIFIED: CLQ-… | AMB-…]`；**缺失即空表降级**，不停步。下游 parse-summary 由 summary-gen 产出，与本步无关。

```bash
python3 project/traceability/mounts/scripts/merge-amb.py --extracted project/inputs/extracted/init --parsed project/inputs/parsed \
  --out project/inputs/extracted/init/amb_index.json --clq-index project/inputs/clarify/clq_index.json --json
```

幂等口径：编号与产物完全由输入桶 JSON 决定（不读旧 amb_index、不续号）；重跑同一批桶结果逐字一致。编号连续性由 `assign_global_ids` 保证——若出现断号，检查是否有桶 JSON 丢失。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/init/amb_index.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage init \
  --node ambiguity-merge --outputs "project/inputs/extracted/init/amb_index.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage init \
  --node ambiguity-merge --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
