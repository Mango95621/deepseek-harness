
> **本步原则**：本文件是澄清答案的单一事实源：下游 SPEC 生成本文件决策优先级高于原始文档，冲突以本文件为准并标注 [CLQ-xxxx]。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage clarify --node clq-export \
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

**策略：decisions（澄清决策导出）** —— 把 `project/inputs/clarify/clq_index.json` 中 status=answered 条目导出为 `project/inputs/clarify/answered-decisions.md`：一、硬决策（blocking 置顶）；二、按来源文档归组。与副本尾部 [CLARIFIED] 单行的区别：完整答案不截断、按主题归组，作为下游阶段的主动注入源（非副本被动读取）。

```bash
python3 project/traceability/mounts/scripts/export-decisions.py --clq project/inputs/clarify/clq_index.json --out project/inputs/clarify/answered-decisions.md --json
```

- **幂等**：整文件重生成（固定路径覆盖更新），answered 集合变化即反映。
- **下游消费规则**（写进产物头部）：本文件优先级高于原始文档，冲突以本文件为准并标注 `[CLQ-xxxx]`——prd/sys/swe 各 SPEC 生成阶段的最高优先级约束。
- **台账**：`answered_count`/`blocking_count` 从 `--json` 抄。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/clarify/answered-decisions.md; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage clarify \
  --node clq-export --outputs "project/inputs/clarify/answered-decisions.md" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage clarify \
  --node clq-export --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
