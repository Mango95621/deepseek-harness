
> **本步原则**：人工确认是放行的唯一凭证——SIGNOFF 缺失（预审段未完成或人工未填）即停步提示，禁止跳过人工签收伪造放行。不碰签名栏——AI 不得代填/代勾/补造签名与放行条件，人工判定与 AI 建议冲突时以人工为准并如实记。校验不过即停步——逐条列出缺失项（哪条 CHK 未勾、哪条豁免缺理由、哪处签名空缺），禁「大致齐了」放行。rejected 且有「需修正」→ 只引导重跑预审段，不自动执行下游命令；回写前 .bak 备份。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-tp-review --node signoff-verify \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**策略：full-confirm（签收校验 → 回写 → 放行，旧阶段 B1~B5）** —— SIGNOFF = 上轮 run 半停止后人工填写的表单。**先用 `project/specs/sqt-tp/tp-review-*-signoff.md` 取最新一份（mtime）作为签收输入、`project/specs/sqt-tp/tp-review-*-[0-9][0-9][0-9].md` 取同编号审查报告**（`['-decision-args.md']` 所列同前缀异种产物不算报告）：

- **SIGNOFF 不存在** → 本步设计内不达：提示「预审段未完成或人工尚未填写 SIGNOFF（路径见 report-gen 复述）」后**停步**，**不得**跳过人工签收伪造放行。
- **存在但无同编号审查报告** → 报不一致后停步（禁凭 SIGNOFF 单独放行）。

1. **B2 校验填写完整性**（任一不过即逐条报缺失后停步）——§1.1 **每条**检查项「人工确认」列必须为 ['通过', '偏离', '不适用'] 之一（空/pending 不合法）；§2 每条偏离「人工判定」列必须为 ['接受', '豁免', '需修正'] 之一，判「豁免」的条目**必须**填豁免理由；§3 存在流程根因时每条 F-NNN「人工批准」必须为 ['批准', '驳回', '修改'] 之一（选「修改」须附修改意见）；§4 ['技术负责人', '质量负责人'] 的姓名、意见（☑ 标记）、签名、日期**均非空**；§5 放行条件适用条目已勾 `[x]`。
2. **B3 校验签字有效性（逻辑一致性）**——存在未关闭 Major 偏离（判定「需修正」）→ verdict **不得**为 approved；存在**未被人工确认**的检查项 → **不得** approved；技术负责人 verdict 与偏离实际状态矛盾 → 报不一致后停步。
3. **B4 同步回写审查报告**——把人工结果写回审查报告：每条 CHK 的 `human_confirm`（通过/偏离/不适用）+ `human_verdict`（偏离项：接受/豁免/需修正）/ `waiver_reason` / `signoff`（['技术负责人', '质量负责人'] 的 name/verdict/date）+ `release_conditions` 各字段置 true + **SIGNOFF §3 的 F-NNN 批准结论回写报告 §4.2 人工批准列**；回写前备份审查报告为 `.bak`。
4. **B5 放行判定与输出**——按 `verdict=approved → 放行；verdict=conditional 且 tech_lead.verdict ∈ {approved, conditional} → 放行；其他 → 阻塞` 判定：向用户输出「人工审查确认完成，审查结论：{FINAL_VERDICT}」+ 已更新文件清单 + 放行/阻塞理由；rc = 0（放行）或 1（阻塞）。
5. **需修正的闭环**——判定「需修正」的偏离：由**人工**按偏离理由修正 `project/specs/sqt-tp/sqt-tp-{spec_id}.md`（前缀 `Fixed:` 独立提交）后，以 `--goto gate-scan` **重跑预审段**（SIGNOFF 备份 `.bak` 后重入；本命令**不自动修复**，自动修复协议不适用于审查阶段）；重审通过后该偏离的 `human_verdict` 置为已关闭。

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-tp-review \
  --node signoff-verify --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
