
> **本步原则**：人工确认是放行的唯一凭证——SIGNOFF 缺失或校验不过即停步，禁止跳过人工签收伪造放行；同步回写前 .bak 备份；rejected 且有需修正项 → 引导重走预审段（stage-router），不自动执行下游。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage review --node signoff-verify \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**策略：verify（签收校验 → 回写 → 提示，旧 B1~B5）** —— SIGNOFF 文件 = 上轮 run 半停止后人工填写的表单（路径 = `project/traceability/mounts/assets/stage-router-matrix/stage_matrix.json` 的 `stats.report_dir`/`stats.report_stem` + `-signoff.md`；SIGNOFF 不存在 = 本步设计内不达，提示先完成预审段后停步，**不得跳过人工签收伪造放行**）：

1. **校验填写完整性（B2，任一不通过即报告具体缺失并停步）**——§2 每条偏离「人工判定」列必须为 `['接受', '豁免', '需修正']` 之一（空/pending 不合法）；判定「豁免」的条目必须填豁免理由；§3 技术负责人与质量负责人的姓名、意见（☑ 标记）、签名、日期均非空；§4 放行条件所有适用条目已勾选 `[x]`。
2. **校验签字有效性（B3，逻辑一致性）**——存在未关闭 Major 偏离（判定「需修正」）→ verdict 不能为 approved；所有 Major 已关闭（接受/豁免）且存在 Minor → verdict 应为 conditional 或 approved；技术负责人 verdict 与偏离实际状态矛盾 → 报告不一致并停步。
3. **同步回 REVIEW 报告（B4）**——把人工结果写回 REVIEW：`deviations[].human_verdict` / `waiver_reason`，`signoff.tech_lead` / `signoff.quality_lead` 的 name/verdict/date，`release_conditions` 各字段置 true；写回前备份 REVIEW 为 `.bak`。
4. **放行判定（命令级门规则，B5）**——verdict=approved → 放行；verdict=conditional 且 `tech_lead.verdict ∈ {approved, conditional}` → 放行；其他 → 阻塞。swe_coding 例外：四项机械门禁全 pass 即放行，下游验证能力不强制读取其 verdict。向用户输出「人工审查确认完成，审查结论：{FINAL_VERDICT}」+ 已更新文件清单；rejected 且有「需修正」→ 建议修正偏离项后按 step-flow 头部注释以 `--goto stage-router` 重新审查（SIGNOFF 备份 `.bak` 后重入预审段）。

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage review \
  --node signoff-verify --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
