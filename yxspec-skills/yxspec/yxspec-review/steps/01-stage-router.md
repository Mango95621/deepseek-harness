
> **本步原则**：门控先行：任一不通过即报阻塞原因停步，禁止跳过门控、禁止缺上游产物时臆造输入；非法 stage 报错并列出全部合法值；15-stage 矩阵是数据表不是 prose——AI 禁改表、禁凭记忆背清单。审查独立性硬约束：审查过程不得修改被审规格文件。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage review --node stage-router \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/config/yxspec.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：matrix（15-stage 审查矩阵路由）** —— stage 合法性与门控全部由权威映射表 `project/traceability/mounts/assets/stage-router-matrix/stage_matrix.json` 判定（AI 禁改表、禁在正文记忆 stage 清单）：

```bash
python3 project/traceability/mounts/scripts/stage-router-matrix.py --stage "${REVIEW_STAGE:?}" --workspace . \
  --matrix project/traceability/mounts/assets/stage-router-matrix/stage_matrix.json --spec-id "$(python3 -c "import json;print(json.load(open('project/config/yxspec.json',encoding='utf-8'))['spec_id'])")" --json
```

- **rc=0** → 门控全过；`stats.report_dir`/`stats.report_stem`/`stats.mechanical_gates` 供后续步消费（报告落点与门禁清单只从 JSON 抄，不手拼路径）。
- **rc=1** → stage 参数非法：向用户列出 `valid_stages` 全部合法值后停步（禁止猜近音值）。
- **rc=2** → `issues[]` 逐条复述阻塞原因（产物缺失/检查单缺失/模块化 INDEX 缺失）后停步；检查单缺失即阻塞（禁臆造检查单补齐门控）。
- **per_module stage**（`stats.per_module=true`：swe_coding_plan / swe_coding）→ 后续步走模块化累加语义（artifact-load 的模块选择 + item-review 的单模块审查 + 累加报告）。
- **机械门禁清单**（`stats.mechanical_gates`）：swe_arch 四项 SCAN（layout-check / arch-if-consistency-check / shared-types-validate / mapping-validate）、swe_coding_plan 两项（GATE-PLAN-VALIDATE / GATE-PLAN-LINT）、swe_coding 四项（GATE-TASKS-STATUS / GATE-TBD-SCAN / GATE-ORPHAN / GATE-BASELINE-DIFF）——**重跑而非信任生成期结果**（阶段内手改/局部重跑可绕过生成闸门，审查时复跑兜住）；任一 fail 记为该 stage/模块 Major 偏离并定位到具体规则/产物，不进入逐项判定。
- **模块化审查补充收编件**：`project/traceability/mounts/scripts/` 下 scan_arch.py（swe_arch 四门禁；**swe-arch 家族共用件——本副本为原型，主会话统一归位**）、probe_module_state.py（模块现状探针，D0 模块发现辅助）。

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage review \
  --node stage-router --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
