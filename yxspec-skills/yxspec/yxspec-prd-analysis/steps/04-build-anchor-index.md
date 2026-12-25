
> **本步原则**：anchor_id 全集唯一源 = anchor_index.json（锚点线 V2.0）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage prd-analysis --node build-anchor-index \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/clarify/prd/prd-pipeline-config.yaml; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

```bash
CFG=project/inputs/clarify/prd/prd-pipeline-config.yaml
OUT=project/inputs/extracted/prd
PIPE=project/traceability/mounts/scripts/pipeline.py   # 打包后自动改写为包内挂载路径
python3 $PIPE build-anchor-index --config $CFG --out $OUT/anchor_index.json
```

6 大板块锚点模板索引 + form_factor 形态裁剪；条目主键 anchor_id（保持大写），FORM-EXCLUDED 条目打 `form_excluded=true` 保留。

**完成条件**：`$OUT/anchor_index.json` 存在，total_anchors > 0；`PRDFP-FPINDEX` → done。后置门控加强：`python3 -c "import json;d=json.load(open('$OUT/anchor_index.json'));assert d['total_anchors']>0"`。

台账 action：`anchor-index/build-anchor-index`。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/prd/anchor_index.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage prd-analysis \
  --node build-anchor-index --outputs "project/inputs/extracted/prd/anchor_index.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage prd-analysis \
  --node build-anchor-index --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
