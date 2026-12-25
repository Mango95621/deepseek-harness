
> **本步原则**：备份友好：只改 Clarification Notes 段里的 AMB 行，不动正文；答案完整不截断（多行续行缩进归属本条）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage clarify --node clq-apply \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/clarify/clq_index.json project/inputs/parsed; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：back（写回 parsed/ 副本）** —— 把 `project/inputs/clarify/clq_index.json` 中 status=answered 的条目按 source_path 分组，在 `project/inputs/parsed` 各副本的 `## Clarification Notes` 段内把 `- AMB-NNN [...]` 行原位替换为 `- [CLARIFIED: CLQ-xxxx | AMB-NNN] <答案>  (severity/by/at)`。

```bash
python3 project/traceability/mounts/scripts/apply-back.py --clq project/inputs/clarify/clq_index.json --parsed project/inputs/parsed --json
```

- **只动 Notes 段 AMB 行**：正文与其余段零接触（备份友好；skipped/deferred/open 条目保留原 AMB 行，下轮可再答再写）。
- **答案完整不截断**：多行答案续行缩进归属本条（与 init 的 amb_merger 注记格式对齐）。
- **skipped 多=告警信号**：`files_skipped` 示例项目常表示 parsed/ 副本被其它流程改过或来源缺失（`parsed_missing`/`not_md`/`no_match` 分类见 `--json`）——对照 skipped 明细 diff 或重跑 init，不静默吞。
- **幂等**：重复执行对已是 [CLARIFIED] 的文件无再匹配（AMB 行已被替换），结果稳定。
- **台账**：`files_touched`/`files_skipped` 从 `--json` 抄。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/parsed; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage clarify \
  --node clq-apply --outputs "project/inputs/parsed" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage clarify \
  --node clq-apply --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
