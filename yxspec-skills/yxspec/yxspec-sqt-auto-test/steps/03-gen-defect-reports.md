
> **本步原则**：契约对齐后的分工：**本命令不生成缺陷报告**——不套用任何 DEF 模板、不做严重度/优先级分类、不做模块反查、不做 DEF-ID 分配（设计约束 3 逐字），这些全部属于下游命令 /yxspec-defect-report（其 defect-context 步内由 build_def_context.py 统一处理：DEF-ID 全局递增、历史复现检测、失败聚类仅作 summary-only 视图、每个 failed/errored TC 实例一个 DEF 不生成伞 DEF）。命令间连接是 command-flow 编排图 + io 契约（声明式），**不是进程调用**：本步禁止经宿主 Skill 工具按名调用缺陷报告技能、禁止起子进程执行 /yxspec-defect-report。跳过分支是设计内幂等：failed==0 或 --no-defect-report 时零调用直接落留痕完成（仍执行后续提交日志）；skip=0 时本步同样零调用完成（留痕记 skip=0 + 期望产物状态）。run-status 不可读 / 缺 run_id = 本步硬阻塞 → 保留 logs 全量证据记 fault 后停步，不得静默吞错、不得 AI 代写报告凑产物。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-auto-test --node gen-defect-reports \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/extracted/sqt-auto-test/run-status.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：host-skill（命令语义：run.json / run-scope 就绪 + 落 defect_status 留痕 + 判定 skip）** —— 本步**只做机械留痕**：不调宿主 skill、不生成缺陷报告、不起子进程调命令。缺陷报告由下游命令 `/yxspec-defect-report` 产出（命令间契约 = 编排图边 + io 路径声明，见 ②/③）；`failed==0` / `--no-defect-report` 仍是设计内跳过分支（照落留痕完成，不是跳过整个命令）。幂等：重跑只覆盖写留痕 JSON。

**⇨ scope 自跳**：读 `project/inputs/extracted/sqt-auto-test/run-scope.json` 的 `modes_active`；未含 `gen-defect-reports`（parallel/soak 模式）→ 本步自跳（零产物零写入，直接 `--next`）。

**① skip 机械判定 + 留痕（本步唯一的机器动作）**：

```bash
python3 project/traceability/mounts/scripts/defect_host_skill_check.py --phase check \
  --run-status project/inputs/extracted/sqt-auto-test/run-status.json --defect-reports project/tests/defect-reports \
  --no-defect-report "<本轮 --arg no_defect_report 值，未给传空>" \
  --out project/inputs/extracted/sqt-auto-test/defect-status.json --json
```

判定口径（旧文逐字条件保留）：`--no-defect-report` 给定 **或** `run.json.failed == 0` → `skip=1`（跳过缺陷报告生成）；否则 `skip=0`。**两种情形本步都按零调用完成**（留痕已落 `project/inputs/extracted/sqt-auto-test/defect-status.json`，post 可检），直接 `--next` 进 commit-run（仍提交日志）——`skip=0` 不再意味着「本步去生成报告」。

**② 本步不调用任何东西（红线）**：不得经宿主 Skill 工具按名调用缺陷报告技能，也**不得**起子进程执行 `/yxspec-defect-report`——新架构里命令之间的连接是 `command-flow.yaml` 的编排图 + io 契约（声明式），不是进程调用。缺陷报告的生成动作全部属于下游命令 `/yxspec-defect-report` 的 3 步（defect-context → defect-report-gen → defect-enhance）。

**③ 期望产物 = 声明式 io 引用（产出方：命令 `/yxspec-defect-report`）**：

- 期望产物（命令间 io 契约路径，旧文逐字）：`project/tests/defect-reports/<imei>_<ts>/`，内含 `def-ctx.json` + `def-*/report.md` + `defect-summary-{ts}.md`——该批次目录即下游 sqt-defect-feedback 的 Gate 1 输入。
- 该路径在 `io.inputs.defect_reports` 以 `check: false` 声明（登记进 io / 清单 / 正文取数，**不参与 gate 存在性判据**）：本步不产它，首轮或命令尚未执行时它本就不存在，不能拿它当前置门。
- 产出方与入参面（源调用面逐字形态）：`/yxspec-defect-report` `--run-id=<RUN_ID> --batch --env=<ENV 默认 HIL> [--version=<VER>]`——其中 `--batch` / `--env`（缺省 `HIL`）/ `--version` 已被 defect-report 侧收编为 **no-op 兼容别名**（`run.json` 为唯一权威），`--run-id` 是**真语义**（定位 `logs/<run-id>/`）。
- **本步不自动进入下一阶段**：是否执行 `/yxspec-defect-report` 由人工 / advise 路由决定（命令出边与下一步建议由主控 command-flow 渲染，本步正文零路由话语）。

**④ 期望产物状态登记（非判据，不停步）**：

```bash
python3 project/traceability/mounts/scripts/defect_host_skill_check.py --phase record \
  --run-status project/inputs/extracted/sqt-auto-test/run-status.json --defect-reports project/tests/defect-reports \
  --no-defect-report "" --allow-missing-batch --out project/inputs/extracted/sqt-auto-test/defect-status.json --json
```

批次已存在（下游命令已跑过 / 人工补跑后重入本步）→ 登记 `batch_dir` + `report_count`，`expectation_state=satisfied`；批次尚不存在（常态：命令还没跑）→ `expectation_state=pending` + `warnings`，**rc=0 不停步**（本步不产批次，不得因此自锁）。不带 `--allow-missing-batch` 时保持旧口径（批次缺失 = rc=1，提示「未产出不得自报完成」），供旧调用面对照。

**⑤ 报错处置**：仅「run-status 不可读 / 缺 run_id」属本步硬阻塞 → 保留 logs 全量证据、按 on-failure 协议记 fault 后停步；用户侧补救提示 `手动补救命令：/yxspec-defect-report --run-id=<RUN_ID> --batch（兼容面 --env=<ENV 默认 HIL>）`——**禁止静默吞错、禁止 AI 代写报告凑产物**（缺陷报告一字不由本命令生成）。

**⑥ 台账**：skip 判定 / run_id / failed 计数 / 期望产物状态（`pending` | `incomplete` | `satisfied`）抄进 step 指标台账；`--summary` 一句话结论后 `--next`。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/sqt-auto-test/defect-status.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-auto-test \
  --node gen-defect-reports --outputs "project/inputs/extracted/sqt-auto-test/defect-status.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-auto-test \
  --node gen-defect-reports --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
