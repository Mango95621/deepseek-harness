
> **本步原则**：报告是事实汇总不是重写：逐模块与汇总报告按模板章节填充，§5.2/§5.3/§5.4 覆盖率三表逐行对齐 coverage 产物（本命令远端执行面无本机覆盖率采集——coverage_gate 记 skipped 与原因，不粉饰为通过）；报告数据源是 mod-{nnn}-result.json（编排器机械汇总），不是重新解析远端日志。远端执行面的声明义务：报告必须写明本批为**远端 multica 执行面**（issue_id 与结果分支逐一列出），编译/ctest 结论来自 Worker comment 自报（协调器未独立复验时如实标注『Worker 自报』），`local_build_verify` 开启时才标注『协调器本地二次确认』。失败/跳过模块（blocked/failed/timeout）必须在报告与完成摘要中如实呈现，不得粉饰为全绿；未回收产物（分支缺失/冲突）同样如实列出。汇总规格与逐模块报告均由随 cell 报告器确定性生成——不依赖 workspace 既有 project/tests/reports/ 基础设施。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-ut-pipeline --node report \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/tasks project/tests/reports project/tests/reports/traceability project/tests/unit; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（4 项）"
```

**策略：report-audit（逐模块 + 汇总报告生成核对 + 完成摘要）** —— ① 取 SPEC_ID → ② 写逐模块结构化结果 + 逐模块报告（随 cell `ut_report.py`）→ ③ 汇总 TS-UT 规格 → ④ 产物族核对与完成摘要（含远端执行面声明与可选本地二次确认）。

**① 取 SPEC_ID**（spec 动态名，运行期 bash 取——正文零字面 spec；解析链：`--spec-id` 显式 > `ut.spec_id` > `ts-ut-<当前年份>-001` 动态兜底）：

```bash
SPEC_ID=$(python3 -c "import yaml;print(yaml.safe_load(open('project/config/yxspec.json',encoding='utf-8'))['ut']['spec_id'])" 2>/dev/null | tr -d '\r')
[ -z "$SPEC_ID" ] && SPEC_ID=$(date +%Y)-001        # 动态兜底（不提供固定年份字面量）
BASE="ts-ut-${SPEC_ID}"
```

**② 逐模块结构化结果 + 报告**——先按契约写 `project/tests/reports/coverage/mod-{nnn}-result.json`（**报告数据源**，编排器机械汇总本模块数据；`project/tests/reports/coverage/mod-*-result.json`），再调随 cell `project/traceability/mounts/scripts/ut_report.py`：

```bash
for module in $(队列 status=done 模块); do
  python3 project/traceability/mounts/scripts/ut_report.py --module "$module" \
    --build-dir project/tests/.build/unit/build   # --build-dir 为 source 调用形态兼容占位（不消费）
done
```

`mod-{nnn}-result.json` 契约（逐字，供 `ut_report.py` 确定性消费）：`module_id` / `module_name` / `nnn` / `effective_test_scope` / `status` / `self_check` / `test_count` / `tests_passed` / `tests_failed` / `coverage_gate`(PASS|gap|skipped) / `coverage_skipped_reason` / `line_threshold` / `branch_threshold` / `module_info_path` / `trace_yml_path` / `has_gap_report` / `has_unreachable_report` / `fallback_to_full_reason`。

**远端执行面取值口径**：`coverage_gate="skipped"` + `coverage_skipped_reason="远端 issue 内编译验证；协调器未采集 lcov 覆盖率（远端执行面口径）"`（本命令无本机 lcov 采集，如实声明，不填 PASS）；`tests_passed/tests_failed/test_count` 取 finding-recover 步回填的 Worker comment 摘要值；`self_check` 取回收反检结论。

产物（路径逐字按旧源）：`project/tests/reports/sw-ut-mod-{nnn}.md`（每模块，由 `ut_report.py` 从 result JSON + trace.yml 组装）。**报告生成器是随 cell 自研脚本——不依赖 workspace 既有 `project/tests/reports/generate_report.py`**；result JSON 缺失 → 脚本 rc=2 停步（记录 blocker，不合成成功）。

**③ 汇总 TS-UT 规格**——按 `project/traceability/mounts/templates/ts-ut.md.tpl` 填充 `project/specs/${BASE}.md`（**base 含 `ts-ut-` 前缀**；旧源 §4 Step 8 的 `ts-ut-2026-001` 是示例字面量，本流程一律动态取值）：

```bash
python3 project/traceability/mounts/scripts/ut_report.py --summary --spec-id "$BASE"
```

填充纪律：§4 用例矩阵 / §5.1 执行统计 / **§5.2 覆盖率统计 / §5.3 缺口与豁免 / §5.4 执行证据** 逐行对齐
`project/tests/reports/coverage` 产物（本命令覆盖率项按 skipped 声明，表格填「未采集（远端执行面）」）；
§7 追溯矩阵逐行对齐 `project/tests/reports/traceability/mod-{nnn}_trace.yml`（SW-ARCH/SW-IF/SW-SRS 模块 ↔ 用例族）。
**报告必须声明执行面与测试范围**：本批为**远端 multica 执行面**（逐模块列出 issue_id 与结果分支
`develop/UT-{module_id}-main-<TS>`）+ 队列 `effective_test_scope`（full=全模块单元验证；
changed-api-lite=增量单元验证，列出 changed_api_list / changed_source_functions /
minimal_regression_entries，声明 legacy API 未全量重测）。blocked / failed / timeout 模块与未回收产物
如实呈现，不得粉饰为全绿；编译与 ctest 结论标注为 **Worker 自报**（未独立复验时）。

**可选本地二次确认**（旧源 §4 Step 7，源明文「若 Worker 已在远端编译通过，此步骤为二次确认」）——
`local_build_verify=False`：置 true 时在**独立构建目录**
`project/tests/.build/local-verify` 执行 `cmake .. -DAPP_SRC_DIR=../../source/app_src` →
`make unit_tests` → `ctest --output-on-failure`，结论写进报告「本地二次确认」小节并标注来源
（协调器本地复验 vs Worker 自报）；缺省 false（执行面在远端）。构建命令属**外部工具链依赖**
（cmake/ctest + C 编译器），缺失即按失败路径显式报告，不静默通过。

**④ 产物族核对与完成摘要**（rc≠0 按 issues 补做，不得带病收尾）：

```bash
python3 project/traceability/mounts/scripts/report_check.py --queue project/tasks \
  --reports-dir project/tests/reports --coverage-dir project/tests/reports/coverage \
  --trace-dir project/tests/reports/traceability --tests-dir project/tests/unit \
  --spec-glob "project/specs/ts-ut-*.md" --skip-coverage --json
```

核对（`--json` stats：`modules_total / done_total / failed_total / mod_reports / trace_files / result_jsons / coverage_infos / test_files / ts_ut`）：① 每 done 模块 sw-ut-mod-{nnn}.md 在位；② traceability 与队列 done 行 1:1；③ 每 done 模块 `mod-{nnn}-result.json` 在位且含报告必需字段；④ `--skip-coverage` 时覆盖率项降级为「已声明未采集」（issued 行即声明，不计失败）；⑤ `ts-ut-${SPEC_ID}.md` 存在且 §4/§5/§7 表体已填充（非模板占位）；⑥ 队列全部模块 status ∈ {done, failed, blocked, timeout}（无悬空）；⑦ `test_{module}*.c` 计数入摘要产物清单。完成后向用户输出结构化摘要：模块数 / 用例总数 / 通过·失败 / 执行面 / 产物清单（test_{module}*.c、sw-ut-mod-*.md、ts-ut-{spec}.md、task_sw_ut.json、各结果分支）。

> 旧源 §9「建议下一步 review」不在本步手写——路由由 commands/command-flow.yaml 边经 advise 策略动态渲染；
> git 收口 = master 命令级收口策略（master SKILL 的收口槽按各步 io.outputs 派生的产物清单
> `git add`；旧源 §4 Step 8 的 `git commit` 由此承担，本步不提交）。

> 幂等：报告与规格重跑覆盖（确定性再生成）；远端执行面下覆盖率项恒为 skipped 声明，不判失败。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/specs; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-ut-pipeline \
  --node report --outputs "project/specs" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-ut-pipeline \
  --node report --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
