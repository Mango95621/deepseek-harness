
> **本步原则**：滑窗红线——补位循环不可按轮/波切开执行（fixed-batch 退化利用率 ~50%，禁止）；done 判据以 partial 文件为权威（仅 TaskOutput 返回值不作数）；批次零依赖（prev_batch 仅审计信息，F-7 跨批上下文已废弃，同文件跨段去重由 merge 兜底）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage prd-analysis --node extract-spawn \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/extracted/prd/briefs project/inputs/extracted/prd/batch-plan.yaml; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

> **派发协议与反例黑名单唯一源**：`project/traceability/mounts/references/dispatch-protocol.md`（先读后派发）。

```bash
CFG=project/inputs/clarify/prd/prd-pipeline-config.yaml
OUT=project/inputs/extracted/prd
PIPE=project/traceability/mounts/scripts/pipeline.py   # 打包后自动改写为包内挂载路径
```

1. **6a 生成 prompts**（确定性）：
   ```bash
   python3 $PIPE gen-worker-prompts --config $CFG --mode extract \
     --batch-plan $OUT/batch-plan.yaml \
     --out $OUT/worker_prompts/worker_prompts_extract.json
   ```
2. **6b 滑窗 spawn**：按派发协议三集合事件驱动（pending/in_flight≤concurrency/done）；worker 角色 = `project/traceability/mounts/prompts/extract-worker.md`（L1 粗筛→L2 消歧→params 填充；补提取模式复用本角色）；done 判据 = `partial/partial-extract-{bid}*.md` 落盘 + 单文件 G5 自检过：
   ```bash
   python3 $PIPE extract-file --config $CFG --partial $OUT/partial/partial-extract-{bid}*.md   # rc=0
   ```
   G5 检查项：C-G5-1 YAML 单文档 / C-G5-2 锚点成员（全集=anchor_index，自创 anchor_id 拦截）/ C-G5-3 params 格式 / C-G5-4 `<XXX>` 占位符清零 / C-G5-6 模板样例值污染 / C-G5-7 强命中对账硬门 / C-G5-8 Strong 需求句漏提门（三通道核销）。中断恢复：扫 partial + G5 通过记 done 不重跑；单批 >15 min 探测无果记 failed；retry 波 ≤2 次/批。
3. **6c 目录级对账**：
   ```bash
   python3 $PIPE verify-partials --mode extract --partial-dir $OUT/partial/ \
     --worker-reports $OUT/worker_prompts/extract_results.json
   ```
   （entries 非空 + |报告−实际|/max(1,报告) ≤10% + UNANCHORED 统计。）

**完成条件**：全批 done（含 retry 波；仍败报人工 batch_id+原因）；verify-partials PASS；`PRDFP-EXTRACT`（+D{N}）→ done。

台账 action：`extract-spawn/滑窗三集合+G5+verify-partials`。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/prd/partial; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage prd-analysis \
  --node extract-spawn --outputs "project/inputs/extracted/prd/partial" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage prd-analysis \
  --node extract-spawn --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
