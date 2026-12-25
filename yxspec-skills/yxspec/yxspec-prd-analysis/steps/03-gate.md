
> **本步原则**：门控先行；gate 第 1 步即 load_config，任何 FAIL 即停不进入下游。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage prd-analysis --node gate \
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
PIPE=project/traceability/mounts/scripts/pipeline.py   # 打包后自动改写为包内挂载路径
python3 $PIPE gate --config $CFG
```

检查项：parsed/ 含 .md、parse-summary.md、锚点模板目录 + 功能模板存在与可加载性（数据源 = 包内 `@pkg/templates/anchor-templates`）、anchor_id 全库唯一、product_type 已声明、无 blocking CLQ。FAIL → 停止并按提示补前置。

**完成条件**：rc=0 全 PASS；`PRDFP-GATE` → done。

台账 action：`gate/pipeline gate`。

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage prd-analysis \
  --node gate --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
