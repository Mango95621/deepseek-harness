
> **本步原则**：报告是事实汇总不是重写：逐模块与汇总报告按模板章节填充，覆盖率内容必须引用 build-coverage-gate 步产物（.info/gap/unreachable-analysis），§5.2/§5.3/§5.4 覆盖率三表逐行对齐 coverage 产物；报告数据源是 mod-{nnn}-result.json（编排器机械汇总本模块数据），不是重新解析编译日志——result json 缺失即停步记录 blocker，不合成成功。报告必须声明测试范围——full=全模块单元验证，changed-api-lite=增量单元验证（列出 changed_api_list/changed_source_functions/minimal_regression_entries，声明 legacy API 未全量重测、legacy coverage gap 不作本次阻塞项）。报告生成器随本 cell 自包含（ut_report.py，仅 stdlib + 本 cell 模板）——不依赖 workspace 既有 project/tests/reports/ 基础设施。失败/跳过模块（--skip-build/--skip-coverage、coverage gap、worker failed）必须在报告与完成摘要中如实呈现，不得粉饰为全绿。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-unit-verify --node report \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/tasks project/tests/reports/coverage project/tests/reports project/tests/reports/traceability; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（4 项）"
```

**策略：report-audit（逐模块 + 汇总报告生成核对 + 完成摘要）** —— ① 取 SPEC_ID → ② 写逐模块结构化结果 + 逐模块报告（随 cell `ut_report.py`）→ ③ 汇总 TS-UT 规格 → ④ 产物族核对与完成摘要。

**① 取 SPEC_ID**（spec 动态名，运行期 bash 取——正文零字面 spec；解析链：`--spec-id` 显式 > `ut.spec_id` > `ts-ut-<当前年份>-001` 动态兜底）：

```bash
SPEC_ID=$(python3 -c "import yaml;print(yaml.safe_load(open('project/config/yxspec.json',encoding='utf-8'))['ut']['spec_id'])" 2>/dev/null | tr -d '\r')
[ -z "$SPEC_ID" ] && SPEC_ID=$(date +%Y)-001        # 动态兜底（不提供固定项目示例字面量）
BASE="ts-ut-${SPEC_ID}"
```

**② 逐模块结构化结果 + 报告**——先按旧文契约写 `project/tests/reports/coverage/mod-{nnn}-result.json`（**报告数据源**，编排器在 build-coverage-gate 步结束后机械汇总本模块数据；`project/tests/reports/coverage/mod-*-result.json`），再调随 cell `project/traceability/mounts/scripts/ut_report.py`：

```bash
for module in $(队列 status=done 模块); do
  python3 project/traceability/mounts/scripts/ut_report.py --module "$module" \
    --build-dir project/tests/.build/unit/build   # --build-dir 为 source 调用形态兼容占位（不消费）
done
```

`mod-{nnn}-result.json` 契约（逐字，供 `ut_report.py` 确定性消费）：`module_id` / `module_name` / `nnn` / `effective_test_scope` / `status` / `self_check` / `test_count` / `tests_passed` / `tests_failed` / `coverage_gate`(PASS|gap|skipped) / `coverage_skipped_reason` / `line_threshold` / `branch_threshold` / `module_info_path` / `trace_yml_path` / `has_gap_report` / `has_unreachable_report` / `fallback_to_full_reason`。

产物（路径逐字按旧文）：`project/tests/reports/sw-ut-mod-{nnn}.md`（每模块，由 `ut_report.py` 从 result JSON + lcov `module.info` + trace.yml 组装：测试范围声明、执行统计、覆盖率、数据文件引用、gap/waiver）。**报告生成器是随 cell 自研脚本（UV-3）——不依赖 workspace 既有 `project/tests/reports/generate_report.py`**；result JSON 缺失 → 脚本 rc=2 停步（记录 blocker，不合成成功）。

**③ 汇总 TS-UT 规格**——按 `project/traceability/mounts/templates/ts-ut.md.tpl` 填充 `project/specs/${BASE}.md`（**base 含 `ts-ut-` 前缀**）：

```bash
python3 project/traceability/mounts/scripts/ut_report.py --summary --spec-id "$BASE"
```

填充纪律：§4 用例矩阵 / §5.1 执行统计 / **§5.2 覆盖率统计 / §5.3 缺口与豁免 / §5.4 执行证据**逐行对齐 `project/tests/reports/coverage` 产物（每模块 `module.info` / `-gap.md` / `-unreachable-analysis.md`，数据文件路径原样引用不复制内容）；§7 追溯矩阵逐行对齐 `project/tests/reports/traceability/mod-{nnn}_trace.yml`（SW-ARCH/SW-IF/SW-SRS 模块 ↔ 用例族；SW-DDD 已废弃，`PARENT_ID` 由脚本填「N/A（SW-DDD 已废弃；追溯以 SW-ARCH/SW-IF/SW-SRS 为准）」）。**报告必须声明测试范围**（队列 effective_test_scope）：full=全模块单元验证；changed-api-lite=增量单元验证，列出 changed_api_list / changed_source_functions / minimal_regression_entries，声明 legacy API 未全量重测、legacy coverage gap 不作为本次阻塞项。`--skip-coverage` / worker failed / coverage blocked 模块如实呈现，不得粉饰为全绿。

**④ 产物族核对与完成摘要**（rc≠0 按 issues 补做，不得带病收尾）：

```bash
python3 project/traceability/mounts/scripts/report_check.py --queue project/tasks \
  --reports-dir project/tests/reports --coverage-dir project/tests/reports/coverage \
  --trace-dir project/tests/reports/traceability --tests-dir project/tests/unit \
  --spec-glob "project/specs/ts-ut-*.md" --json
```

核对七项（`--json` stats：`modules_total / done_total / failed_total / mod_reports / trace_files / result_jsons / coverage_infos / test_files / ts_ut_present`）：① 每 done 模块 sw-ut-mod-{nnn}.md 在位；② traceability 与队列 done 行 1:1；③ 每 done 模块 `mod-{nnn}-result.json` 在位且含报告必需字段（`module_id`/`module_name`/`effective_test_scope`/`coverage_gate`）；④ coverage .module.info 与 done 模块对应（`--skip-coverage` 时记录原因替代）；⑤ `ts-ut-${SPEC_ID}.md` 存在且 §4/§5/§7 已填充（非空表体）；⑥ 队列全部模块 status ∈ {done, failed}（无悬空）；⑦ `test_{module}*.c` 计数入摘要产物清单。完成后向用户输出结构化摘要：模块数 / 用例总数 / 通过·失败 / 通过率 / 阶段状态 / 产物清单（test_{module}*.c、sw-ut-mod-*.md、ts-ut-{spec}.md、task_sw_ut.json）。

> 旧 Step 9「建议下一步 review」不在本步手写——路由由 commands/command-flow.yaml 边经 advise 策略动态渲染（本命令当前未登记渲染为「无下游出边」提示）；git 收口 = master 命令级收口策略。

> 幂等：报告与规格重跑覆盖（确定性再生成）；`--skip-build` 会话下 ②④ 的 coverage 项降级为「未编译运行」声明，不判失败。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/specs; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-unit-verify \
  --node report --outputs "project/specs" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-unit-verify \
  --node report --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
