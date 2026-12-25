
> **本步原则**：无任何填写痕迹即停步（等用户，禁止空跑导入）；导入幂等（重复解析同模板结果一致）；blocking 余量如实上报不阻塞收段。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage clarify --node clq-import \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/clarify/clq_index.json project/inputs/clarify/batches; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：batch（答题模板批量导入）** —— 扫 `project/inputs/clarify/batches/clq-batch-*.md` 的已填答案回填 `project/inputs/clarify/clq_index.json`（留空=接受 default / skip / deferred 三态，confidence/answered_by 同步记录），刷新 `project/inputs/clarify/clq-index.md` 应答状态。

```bash
python3 project/traceability/mounts/scripts/import-batch.py --clq project/inputs/clarify/clq_index.json --batch-dir project/inputs/clarify/batches \
  --index-out project/inputs/clarify/clq-index.md --answered-by "${ANSWERED_BY:-unknown}" --json
```

- **半停止闸（rc=3）**：显式填写/跳过/推迟计数为零（与旧人工判定对齐——「至少一个模板含非空 answer 行」；留空触发的接受默认**不算**填写痕迹，否则刚生成的模板首轮即被空导入）→ rc=3 `batches_no_answers`——**这是设计内停步**：向用户复述分发物路径与 blocking 分布后结束本轮 run，等填写后 `--goto clq-import` 重入；不是故障，不得伪造空导入继续。
- **柔性导入**：部分填写也导入已填部分（`remaining_blocking_open` 如实上报；blocking 未清不阻塞本步，收段日志会标 can_advance=false）。
- **幂等**：重复导入同一批模板结果一致（同答案覆盖同值）；只刷新索引状态，不重写 batches/ 模板。
- **解析容错**：`- **answer**: x` / `- **answer** : x` / `- **answer** x` 均识别；模板占位说明行不算填写。`errors[]` 非空（CLQ-ID 拼写错/被删）→ 对照 clq_index.json 人工修模板后重跑本步。
- **台账**：`explicit_count`/`default_accepted_count`/`skipped_count`/`deferred_count`/`remaining_blocking_open` 从 `--json` 抄；answered_by 取环境变量 `ANSWERED_BY`（无则 unknown）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/clarify/clq-index.md; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage clarify \
  --node clq-import --outputs "project/inputs/clarify/clq-index.md" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage clarify \
  --node clq-import --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
