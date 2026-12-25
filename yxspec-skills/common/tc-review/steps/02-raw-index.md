
> **本步原则**：只读原始文档库；源地图是定位辅助不是判定依据——判定证据仍必须落到具体文档行号（源执行层硬约束「溯源必落行号」）。clq_index.json 缺失即降级（clq_present=false 留痕）不阻断；missing-sources.json 只登记「被引用但查无此文档」，不做「无源」结论——是否 G5 由 tc-judge 按证据判。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage tc-review --node raw-index \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/raw; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：map（原始文档源索引，旧 阶段 2）** —— 只读 `project/inputs/raw`，生成源地图与「被引用但缺失」清单：

```bash
python3 project/traceability/mounts/scripts/sources-map.py --raw project/inputs/raw --clq project/inputs/clarify/clq_index.json \
  --out-map project/inputs/extracted/tc-review/raw-source-map.txt --out-missing project/inputs/extracted/tc-review/missing-sources.json \
  --extensions 'md' --heading-max-level 6 \
  --clq-source-field source_path --clq-status-field status --json
```

1. **源地图**：递归 `project/inputs/raw` 下扩展名 ∈ `md` 的文件，逐文件抽 `#`~`######` 标题行 → `project/inputs/extracted/tc-review/raw-source-map.txt`，每行形如 `<文件> 行<N>: <标题文本>`（文件间以 `## <文件>` 分隔）。用途：逐条 TC 溯源时**先在地图里定位候选章节**，再跳原文行——**地图是定位辅助不是证据**，引用一律落具体文档行号。
2. **被引用但缺失的文档清单**：读 `project/inputs/clarify/clq_index.json` 各条目的 `source_path`，凡在 `project/inputs/raw` 下查无此文件（按相对路径与文件名双查）→ 记入 `project/inputs/extracted/tc-review/missing-sources.json`（含 `source_path` / `status` / `reason: not_found`）。这些是「完全无源」的来源（如硬件原理图、工装协议、SDK 指南），对应维1/维2/维5/维10 的 G5 + `no_source`——**本步只登记事实，是否判 G5 由 tc-judge 按该条 TC 的证据判**。
3. **降级自足**：`project/inputs/clarify/clq_index.json` 不存在 → `clq_present=false`、`missing=[]` 写入产物并留痕（不报错不停摆）；tc-judge 消费端对 `clq_present=false` 的处置 = pending 无从核实 → 保守落较低分档并标 `pending`（不得因索引缺失直接判 G0/G5）。
4. **停步语义**：`--raw` 不存在 → rc=1；raw 下零文档 → rc=3（无可溯源权威源，停步上报，不空转到判定步）。
5. **计数**：`--json` 吐 `{doc_count, heading_count, missing_count, clq_present}`。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/tc-review/raw-source-map.txt project/inputs/extracted/tc-review/missing-sources.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（2 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage tc-review \
  --node raw-index --outputs "project/inputs/extracted/tc-review/raw-source-map.txt project/inputs/extracted/tc-review/missing-sources.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage tc-review \
  --node raw-index --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
