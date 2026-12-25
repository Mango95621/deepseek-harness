
> **本步原则**：写回条目与作答一一对应（不重排 PRD、只动决策值与追溯字段）；[CLQ-PENDING] 条目不写值只记 pending（answer 到达后由 answer-import 替换再写回）；索引覆盖率统计全部来自产物事实现算，不手编。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sys-clarify --node prd-writeback \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/clarify/clq_sys project/specs/prd; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：prd-index（决策写回 PRD + CLQ 索引）** —— 读 `project/inputs/clarify/clq_sys/clq-sys-matrix-*-answered.md` 的已答条目：决策值写回对应 PRD 条目 + 追溯字段 + 生成 `project/inputs/clarify/clq_sys/clq-index.md`（旧 phase-7 write-back 语义逐项保留）。

**① PRD 写回**（模型执行，逐条对位）：

1. 对每条 `status=answered` 的 CLQ：按其 `derived_from`（PRD ID + 来源引用）定位 `project/specs/prd/prd-*.md` 中对应条目；
2. 将作答决策值写回该条目（只动决策值，不重排 PRD 结构、不改其余条目）；
3. 在该条目追加 `clq: {clq_id}` 追溯字段（已存在则不重复追加）；
4. `[CLQ-PENDING]` 条目**不写值**，只在条目旁记 pending 标注——answer 到达后由 answer-import 固化新答案，再跑本步补写。

**② 索引生成**（机械核验 + 覆盖率统计）：

```bash
python3 project/traceability/mounts/scripts/writeback-prd-index.py --matrix-dir project/inputs/clarify/clq_sys --prd-dir project/specs/prd \
  --index-out project/inputs/clarify/clq_sys/clq-index.md --json
```

- **一一对应校验（rc=3）**：answered 条目在 PRD 中定位不到对应条目（`derived_from` 悬空/PRD 被改）→ `writeback_unmatched` 列出未落条目并停步——写回条目与作答必须一一对应，不得跳过静默。
- **覆盖率事实现算**：SYS.2 / SYS.3 / IFACE 三阶段条目数/已答/未答/覆盖率全部从 `-answered.md` 现算（`--json` 的 `coverage` 抄进台账），不手编；旧文「索引中记录各阶段条目覆盖率」即此表。
- **幂等**：重复执行对已含决策值的条目无再匹配（幂等重跑稳定）；`clq-index.md` 整文件覆盖刷新。
- **索引版式**：`project/traceability/mounts/templates/clq-index.md.tpl`（覆盖率表/写回记录/pending 明细，改版式改资产不改流程）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/clarify/clq_sys/clq-index.md project/specs/prd; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（2 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sys-clarify \
  --node prd-writeback --outputs "project/inputs/clarify/clq_sys/clq-index.md project/specs/prd" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sys-clarify \
  --node prd-writeback --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
