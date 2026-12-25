
> **本步原则**：模板结构唯一权威——严格按 .tpl 生成不增删节；签名不可伪造——签名栏初始为空、AI 禁填签名、放行条件不代勾；单次 Write ≤ 50 行超出用 Edit 追加；幂等重跑覆盖前 .bak 备份。本步落盘即本轮 run 半停止——等待人工填写 SIGNOFF 后按头部注释以 --goto signoff-verify 重入。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage review --node report-gen \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**策略：render（REVIEW + SIGNOFF 生成，旧 A5/A6）** —— 产物路径与文件名只从矩阵表 `project/traceability/mounts/assets/stage-router-matrix/stage_matrix.json` 的 `stats.report_dir`/`stats.report_stem` 取（编号 `{yyyy}` 取审查年份、`{nnn}` 同目录同名前缀递增三位序号；`review_token_exception=coding_do` 的 swe_coding 落 `project/tasks/coding-do/`）：

1. **生成 REVIEW 报告**：Read `project/traceability/mounts/templates/review.md.tpl`，**严格按模板结构**生成 `{stem}-{yyyy}-{nnn}.md`（**无 `report-` 前缀**——文件名即 `report_dir/report_stem-{yyyy}-{nnn}.md`，与源口径及下游 gate glob `{report_dir}/{report_stem}-*.md` 逐字一致）；头部字段（审查对象/审查依据/ASPICE/plan_baseline_sha 等）从 stage-router stats 与 item-review 门禁 JSON 抄；§1 摘要（含 verdict）/§2 检查明细（**全部检查项逐条**）/§3 偏离项明细（偏离描述 + AI 建议修正 + feedback_candidate 摘要）/§6 备注；人工签名栏**初始为空，AI 不得填写**；单次 Write ≤ `50` 行，超出用 Edit 追加。
2. **生成 SIGNOFF 人工审查表单**：Read `project/traceability/mounts/templates/review-signoff.md.tpl`，生成 `{stem}-{yyyy}-{nnn}-signoff.md`（同上，无 `report-` 前缀）；**§1.1 检查项明细（必填）**从 REVIEW 提取**全部**检查项（含 pass/deviation/na）逐条列入——即使全部通过也必须列出，供审查人确认审查范围与判定依据；§2 偏离项判定表从 REVIEW 同步（人工判定/豁免理由列留空）；§1 只读区摘要同步；**§3 签名栏与 §4 放行条件保持空白**供人工填写——**签名不可伪造，AI 禁填签名**。
3. **幂等**：重复执行（设计内重入）覆盖前备份旧报告与 SIGNOFF 为 `.bak`。
4. **模块化 stage**：全部非 AL 层模块审完后才生成本步产物（REPORT §4~§6 由累加报告补齐）；SIGNOFF 对应全模块汇总。

**post（后置门控，两文件落盘 = 预审段半停止闸）** —— 按矩阵表 `stats` 回显的 `report_dir`/`report_stem` 确认产物成对落盘（`{nnn}` 取本次编号）：

```bash
RD="<stats.report_dir 回显>"; RS="<stats.report_stem 回显>"; NNN="<本次编号>"
for p in "$RD/$RS-{yyyy}-$NNN.md" "$RD/$RS-{yyyy}-$NNN-signoff.md"; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: REVIEW + SIGNOFF 已落盘（2 项）——预审段完成，本轮 run 到此为止"
```

两文件落盘 = **预审段半停止**：本轮 run 结束，不再 `--next`；向用户复述两份产物路径并提示——

> AI 预审完成。请填写人工审查表单（SIGNOFF 路径见上）；填写完毕后执行
> 设计内跳转 `signoff-verify`（跳转机制见本命令执行流程段）
> 完成签收放行。**签名栏由人工填写，AI 禁填。**

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage review \
  --node report-gen --outputs "project/specs project/tasks" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage review \
  --node report-gen --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
