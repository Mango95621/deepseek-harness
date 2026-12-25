
> **本步原则**：回填 = 答 + **产物落地**（源 V4.3 口径）：结构性动作（补拉 / 去重 / 标 alias / 转设计）必须在 `ui/`、`ue/` 或 `总览.md` 的机检里看得见才算销账；只写了结论而产物没动，状态只许 `⏳`，不得标已闭环。闭环留痕（硬规则）：回填后**必须保留完整问题 + 答案/候选答 + 结论与日期**，禁止删成只剩一句「已回填」——同一规则适用于用手册/代码批量回填的屏，**不得覆盖或截断原澄清问答**。零臆造：只搬澄清答案里**明写**的值（字体/坐标/语义），脚本不做推断补全；`【待确认】`/开放项保持开放，交工业设计部答，不因「看起来齐了」自行消解。能按「域/屏名」对齐的屏允许用既往已回填基准回填正文（并把页头链接换成指向本项目 ui/ 与总览），**对不上（重复/fallback/基准无此屏）的屏保持澄清开放**。本步只管「答了并落地」；完成后是否放行下游由 complete-gate 步的确定性机检说了算。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 scripts/ledger-step.py --trace-root project/traceability --stage uiue-parse --node resolve-clarify \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/parsed_ui_ue/澄清 project/inputs/parsed_ui_ue/澄清清单.md project/inputs/parsed_ui_ue/ue project/inputs/parsed_ui_ue/ui project/runtime/uiue-parse/corpus/_meta/name_map.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（5 项）"
```

**策略：close-loop（A8 澄清回填，语义 + 脚本）** —— 本步是半停止的**回收段**：澄清文件已由 `build-clarify` 落盘，这里逐条回收答案、写回正文、销账、复验。重跑本步即幂等回收（已回填条目不再当开放项）。

**回收纪律（每条都要过）**：
1. 在 `project/inputs/parsed_ui_ue/澄清` 对应条的 `答：` 后保留人工答案（**不覆盖原问题、不截断历史**）；
2. 把答案**写回**该屏 `project/inputs/parsed_ui_ue/ue` 正文（语义/动态性 → 八节对应表行；字体/坐标 → 由下方脚本机械写回）；
3. **销账要有产物证据**（源 V4.3）：结构性动作（补拉 / 去重 / 标 alias / 转设计）必须在 `ui/`、`ue/`、`总览.md` 的机检里看得见才销账；只见结论不见产物 → 状态保持 `⏳`；
4. 闭环条目保留「问题 + 答案/候选答 + 结论 + 日期」；标 `✅ 已回填闭环`；
5. 对不上的屏（重复 / fallback / 基准无此屏）**保持开放**，交工业设计部，不自行消解。

**机械写回与复验（脚本；rc 非 0 即停）**：

```bash
python3 scripts/mg_fix_coords.py --live project/runtime/uiue-parse/live-truth.json --tree project/runtime/uiue-parse/corpus/prefix_tree.json --root project/inputs/parsed_ui_ue --apply
python3 scripts/mg_apply_font.py --root project/inputs/parsed_ui_ue --apply
python3 scripts/mg_fix_residue.py --tree project/runtime/uiue-parse/corpus/prefix_tree.json --name-map project/runtime/uiue-parse/corpus/_meta/name_map.json --export project/runtime/uiue-parse/export --root project/inputs/parsed_ui_ue --apply
python3 scripts/mg_doc_normalize.py --root project/inputs/parsed_ui_ue --apply
python3 scripts/mg_doc_sync.py --root project/inputs/parsed_ui_ue --out project/inputs/extracted/uiue/writeback-report.json
python3 scripts/mg_list_deferred.py --root project/inputs/parsed_ui_ue --out project/inputs/extracted/uiue/deferred-list.md
```

- `mg_fix_coords.py` 需要现场真值快照 `project/runtime/uiue-parse/live-truth.json`（`mg_verify_live.js --out <snapshot> --cdp <port>` 产出；读操作，不受只读模式影响）；快照缺失时先补快照，**不得**用旧快照顶替（坐标会写错）。
- **回填法（沉淀口径，可用）**：能按「域/屏名」对齐的屏，可把既往已回填基准的完整内容回填进本屏 `ue/<小仓>.md`（**替换页头**为指向本项目 `ui/` 与总览的链接），并把该屏澄清标 `✅ 已回填闭环`；基准自身仍带的『待确认』项继续保留为开放澄清。
- **零臆造**：脚本只搬澄清里**明写**的值；语义列与澄清目录**不触碰**（`mg_fix_coords` 自身即声明不碰 澄清/ 与 ue 语义列）。
- 字体答案写回后须复跑 `mg_doc_sync` 复验六方一致；不一致即停步报告，不静默。
- 故障留痕归属（源 §5）：效果图黄圈清理的启发式工具已退役（源 §6，见语料 cell 的 legacy 说明）；配图错位走 idx→file 重建；命名/域归并不确定 → 进澄清，不静默改。

**产出**：`project/inputs/extracted/uiue/writeback-report.json`（逐屏回填/销账/开放计数 + 六方对齐结论）与 `project/inputs/extracted/uiue/deferred-list.md`（「交需求/工业设计确认」类范围提示单列——这些**不是未答项**，但下游 SWE.1 需要看见）。

> 本步不做完成判定：`uiue_complete` 只由下一屏的确定性机检脚本置位。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/uiue/writeback-report.json project/inputs/extracted/uiue/deferred-list.md; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（2 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage uiue-parse \
  --node resolve-clarify --outputs "project/inputs/extracted/uiue/writeback-report.json project/inputs/extracted/uiue/deferred-list.md" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 scripts/fault-capture.py record --trace-root project/traceability --stage uiue-parse \
  --node resolve-clarify --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
