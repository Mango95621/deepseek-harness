
> **本步原则**：结论自动判定——verdict 只由计数推导，AI 禁改判定结果；severity=blocking|major 且上游反馈未关闭时不得绕过反馈放行下游；推荐命令须由 skill 合成，参数不足列缺失字段、不得编造。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage review --node verdict-derive \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**策略：auto（verdict 自动推导）** —— 把 item-review 的判定计数（`counts.major/minor/na/pass`，从各 `--json` 输出机械汇总）落 `project/traceability/review/counts-{stage}.json` 后机械推导，**verdict 由 Major/Minor 计数自动推导，不得人工覆盖**：

```bash
python3 project/traceability/mounts/scripts/verdict-auto.py --counts-file project/traceability/review/counts-${REVIEW_STAGE}.json \
  --matrix project/traceability/mounts/assets/stage-router-matrix/stage_matrix.json --json
```

- **rc=0**（全部 pass/na）→ 直接放行；**rc=3**（Major=0, Minor>0）→ 附条件放行（需人工逐项确认 + 技术负责人签名）；**rc=4**（Major>0）→ 不放行，需修正后重新审查（AI 向用户复述 verdict 与 Major 偏离清单）。
- **上游反馈候选识别（旧 A4.5，宿主 skill 依赖声明）**：对每条 `deviation` 判断根因归属——当前阶段产物可局部修复 → 普通偏离；**上游权威产物漏写/错写/矛盾/不可追溯 → 调用宿主 `yxspec-upstream-feedback` skill**，传入 stage、目标产物、检查项编号、偏离描述、证据锚点、推定上游 artifact/ID；skill 须回 `feedback_command_ready` + 精确 `/yxspec:feedback create` 命令 + 参数表 + `feedback_candidate` payload，参数不足列 `missing_required_fields` 不得编造命令；客户/SOR/需求范围变化 → 推荐变更管理（后续 UF `fix.related_cr_id` 关联 CR）。**本流程不直接落盘 UF 文件**（正式写盘归反馈闭环命令）；`severity=blocking|major` 且 UF 未关闭 → 该候选计入 `uf_candidates[]`，run.py 判其未关闭时 verdict 不为 approved。

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage review \
  --node verdict-derive --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
