
> **本步原则**：禁止用 LLM 直接给分——LLM/审查员只填二元语义事实，分数一律由确定性引擎算（同输入必同输出）；facts.json 与报告一并存档，重跑引擎必得同分方可复现；评分管健康画像、门控管放行（任一 Blocking 门控不过即 rejected，即使总分 ≥90——评分是均值聚合、集中缺陷可能被稀释，由 verdict 门控兜底）；评分卡不替代逐条核验。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage tr-manual-review --node score-derive \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/tr-review/scope.json project/inputs/tr-review/facts; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：engine（八维加权评分卡，旧 Step 6）** —— 把逐条审查结果量化为**可复现**的 8 维加权评分，作为健康画像与跨版本/跨文件对比基准。评分口径权威 = `project/traceability/mounts/references/score-tr-schema.md`（总分 100 / 8 维等权重 0.125 / 每维 0~100 / 维度内按检查项严重度加权 B=3·M=2·Min=1 / 维度分 = min(加权均值, 100 − 该维最坏缺陷扣分)）。

```bash
python3 project/traceability/mounts/scripts/score-engine.py --scope project/inputs/tr-review/scope.json --facts-dir project/inputs/tr-review/facts \
  --facts-suffix .facts.json --out project/inputs/tr-review/scorecard.md --json
```

1. **机械层（引擎自动，无需 facts）**：覆盖率/分布/模糊词/编号/链接/元信息/§7 自洽等由脚本正则+结构扫描计算，与上下文彻底解耦。
2. **语义事实层**：facts 文件（`project/inputs/tr-review/facts/<file-stem>.facts.json`，item-review 步产出）提供 per-TR 二元事实（可测性三问/原子性/语义对应/冲突重复/风险强度/隐含覆盖等，判据与一锤定音表见 `project/traceability/mounts/references/score-tr-schema.md` §5/§5.1）。**缺 facts 文件 → 该文件按机械模式评分**（卡头标注「仅 X/8 维已评分」），不阻塞；NFR/IF 结构差异导致的 N/A 属结构事实（schema §8 已列明）。
3. **评分产出**：8 维分 + 总分 + 分档（≥90 approved / 80~89 conditional / <80 rejected）+ 每维检查项明细；**多被审文件时逐文件评分后拼成一张集中评分卡**（与「多文件/全量审查只出一份集中报告」口径一致）。
4. **可复现性铁律**：评分是确定性计算——「同文件重审分数漂移」由 facts.json 存档 + 引擎确定性消除；**禁止用 LLM 直接给分**（LLM 只填事实，分数一律由引擎算）。重跑本步必得同分；两次独立提取的语义事实不一致率 >5% 时人工复核差异项（锚到证据行号）。
5. **落点与口径**：评分卡由报告步附入审查报告 **§1 执行摘要之后**，并标注「**评分管画像、门控管放行**」。评分**不替代**逐条核验，也不参与 verdict 推导（verdict 由 verdict-derive 步的计数与 Blocking 门控单源决定）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/tr-review/scorecard.md; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage tr-manual-review \
  --node score-derive --outputs "project/inputs/tr-review/scorecard.md" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage tr-manual-review \
  --node score-derive --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
