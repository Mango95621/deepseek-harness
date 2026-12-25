
> **本步原则**：cr_index 只由脚本重建，禁止手编表格（确定性维护红线）；schema 逐字保持——next 与下游命令按消费键读取，任何字段增删都是跨命令破坏性变更；质量校验按清单逐项机械可判，修正产物后重跑校验，不制造假成功。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage change --node index-rebuild \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/changes project/specs; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：rebuild（cr_index 确定性重建 + 质量校验收口）** —— ① 脚本重建 → ② 收口校验 → ③ 校验清单对账。

**① 确定性重建**（禁止手编 cr_index.md 表格——索引只由脚本产出）：

```bash
python3 project/traceability/mounts/scripts/scan_changes.py index --changes-dir project/changes --specs-dir project/specs
```

脚本扫全部 `cr-*/cr-*.md` frontmatter + 各 `project/specs/{stage}/cr-*/` stub 状态，重建人读 `project/changes/cr_index.md` 与机读 `project/changes/changes-index.json`（schema `yxspec.change-index/v1` 逐字保持——next 与下游命令按消费键读取，任何字段增删都是跨命令破坏性变更）。rc≠0 → 停步报告脚本输出，不进入 ②。

**② 收口校验**（本步完成判据，rc≠0 停步）：

```bash
python3 project/traceability/mounts/scripts/index-rebuild.py --changes-dir project/changes --specs-dir project/specs \
  --scanner project/traceability/mounts/scripts/scan_changes.py --schema "yxspec.change-index/v1" --json
```

校验口径：`project/changes/cr_index.md` 含本 CR 一行（cr_id + stub 计数）、`project/changes/changes-index.json` schema 正确且本 CR 条目 `pending_stubs` 与 stub-scaffold 产物一致、scanner `validate` 子命令 rc=0（CR frontmatter 枚举值合法 / stub status ∈ pending|done）。不一致 → 修正产物后重跑 ①②，不得改索引迁就产物。

**③ 校验清单对账**（旧单体 Step 8 各项去向，逐项有主）：

| 清单项 | 归位 |
|--------|------|
| 每个差异文件已分类且差异点已提取 | diff-scan 策略 rc（缺失/ambiguous 未消解即非零） |
| 阶段集非空、frontmatter affected_stages 与 §4 一致 | cr-doc 策略 `--verify` rc（同源装配天然一致） |
| 每个 specs-owning 阶段 stub 已建（pending） | stub-scaffold 策略 `--verify` rc + ② 的 pending_stubs 对账 |
| scan_changes.py index 已运行、cr_index.md 含本 CR 一行 | ① + ② |
| 任务文件 finished_at/duration、状态 done | 不迁（本仓无 task_* 台账，master 命令级台账（ledger:command）自代；git 收口归 master 命令级收口（close）槽） |

全部通过 → 本命令完成。**不自动执行下一阶段**——建议执行项目状态与下一步建议能力（next 会检测未关闭 CR + pending stub 并提醒）。

> 幂等：重建是纯函数式重扫（全量重算，无增量状态）；本步重跑安全。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/changes/cr_index.md project/changes/changes-index.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（2 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage change \
  --node index-rebuild --outputs "project/changes/cr_index.md project/changes/changes-index.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage change \
  --node index-rebuild --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
