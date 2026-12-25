
> **本步原则**：计数全部来自产物事实（clq_index.json 现算，不手编）；blocking 全部非 open 才标可继续推进；日志幂等覆盖更新。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage clarify --node clq-log \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/clarify/clq_index.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：gen（澄清日志生成）** —— 从 `project/inputs/clarify/clq_index.json` 现算状态生成 `project/traceability/clarify/clarify-log.md`：会话状态表（总数/显式回答/接受默认/跳过/推迟/open/blocking 未处理/**可继续推进**）+ 阻塞项汇总（未处理 ID 列表前 50）+ 全量明细（按 CLQ-ID 升序，含答案/回答人/置信度）。

```bash
python3 project/traceability/mounts/scripts/log-gen.py --clq project/inputs/clarify/clq_index.json --out project/traceability/clarify/clarify-log.md --json
```

- **柔性推进判定**：blocking 全部非 open（answered/skipped/deferred 均可）→ `can_advance=true`；否则 false（建议补答 blocking 或接受默认后重入 clq-import 再收段）。
- **路由不进产物**：「建议下一步」由命令编排图派生（advise 策略渲染），日志只写事实（can_advance 布尔）。
- **项目名**：`--project-name` 缺省时读 `project/config/yxspec.json` 的 `product_scope.product`（再缺省=（未指定）——不硬编码产品名）。
- **幂等**：固定路径整文件覆盖（状态变化即最新）；旧版按日期多文件的行为退役（多轮历史看台账 trace）。
- **落点**：`project/traceability/clarify/`——上游 source 把澄清日志归 traceability（阶段收尾记录），运行态三分区把台账根定为 `project/traceability/<stage>/`；文件名去日期化（固定 `clarify-log.md`）以保幂等，历次轮次看 `master.md`/`metrics.jsonl`。
- **台账**：`summary`（total/explicit_answered/default_accepted/skipped/deferred/remaining_blocking_open/can_advance）从 `--json` 抄。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/traceability/clarify/clarify-log.md; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage clarify \
  --node clq-log --outputs "project/traceability/clarify/clarify-log.md" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage clarify \
  --node clq-log --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
