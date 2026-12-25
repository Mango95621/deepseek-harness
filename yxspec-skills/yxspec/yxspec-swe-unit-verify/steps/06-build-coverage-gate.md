
> **本步原则**：本步是外部工具链的编排面不是替代面：cmake/ctest/lcov/gcov 是宿主环境依赖（缺失即停步上报，冷启动清单：cmake、ctest、lcov、gcov；Windows 主机经 MSYS2 UCRT64 wrapper 保证 lcov/gcov/path 环境一致），编译失败/用例失败/覆盖率缺口各最多 N 轮修复（config），轮次耗尽 → status=failed/blocked 停步人工裁决，不无限重试。coverage build 与普通 build 目录分离防插桩产物互相污染；coverage extract 只统计模块自有生产源码（Unity/CMock/Mock*/support stub/test_*.c 不计入门控），gap 分析保留 source_file 维度；branch 无数据时纯直线代码记 N/A、有条件分支视为采集失败。--skip-coverage 属人工确认项：必须在报告中记录跳过原因。不可达分支必须有证据（源码条件/调用链/Mock-PC 环境限制/上游约束），禁止只写『无法覆盖』。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-unit-verify --node build-coverage-gate \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/tasks project/inputs/extracted/swe-ut project/tests/unit; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（3 项）"
```

**策略：lcov-gate（编译运行 + 覆盖率采集门控 + 修复轮次）** —— ① 环境探测与模式判定 → ② coverage build + ctest → ③ lcov capture/extract/summary → ④ 门控裁决 → ⑤ 修复轮次（编译/用例/缺口各 ≤ 3 轮）→ ⑥ gap/unreachable-analysis 报告族。**外部工具链依赖声明：本步依赖宿主环境安装 cmake、ctest（cmake 附带）、lcov（含 lcov_branch_coverage 支持）、gcov；Windows 主机经 MSYS2 UCRT64 wrapper（`/c/msys64/usr/bin/bash.exe`）保证 lcov/gcov/path 环境一致——任一缺失即停步上报，不得静默降级。** 修复分类规则见 `project/traceability/mounts/rules/repair-playbook.md`。

**① 环境探测与模式判定**——`--skip-build` → 跳过②~⑥直接回 report 步（仅生成测试代码不编译运行）；`--skip-coverage` → 普通 build + ctest，跳过 lcov 采集与门控，**必须在模块报告中记录跳过原因**（阶段审查视为人工确认项）；默认执行 coverage build + ctest + lcov 采集与门控。环境探测输出（写进报告）：`coverage_env`（windows_msys2_ucrt64,linux 之一）/ `lcov_path` / `gcov_tool`（windows=/ucrt64/bin/gcov，linux=gcov）/ `coverage_build_dir`=project/tests/.build/unit/coverage。

**② coverage build + ctest**（独立目录防插桩产物互相污染）：

```bash
cmake -S project/tests -B project/tests/.build/unit/coverage \
  -DCMAKE_C_FLAGS="--coverage" -DCMAKE_EXE_LINKER_FLAGS="--coverage"
cmake --build project/tests/.build/unit/coverage --target unit_tests
ctest --test-dir project/tests/.build/unit/coverage --output-on-failure
```

编译失败 → 修复轮次（规则 playbook §1 四分类：undefined reference→generate_mocks HEADERS 补漏 / unknown type name→sed 预处理覆盖检查 / macro requires N args→`-U` 编译选项 / requires _IgnoreAndReturn→改 _Ignore；轮次 ≤ 3，进入即计数）。编译通过后解析 Unity 输出 `file:line:test_name:PASS/FAIL`；失败用例 → playbook §2 分诊（段错误→输出指针 Mock Callback 检查；FAIL 断言→Mock 返回值/期望设置；≤ 3 轮）。

**③ lcov 主体流程**（Windows/MSYS2 UCRT64 与 Linux 命令一致，仅执行入口分叉——平台分叉全部走 config）：

```bash
# Windows 主机：MSYS2 UCRT64 wrapper 包裹（env MSYSTEM=UCRT64 MSYS2_PATH_TYPE=inherit CHERE_INVOKING=1 /c/msys64/usr/bin/bash.exe -lc '<lcov 主体命令>'）
# Linux 主机：直接 POSIX shell 执行
lcov --rc lcov_branch_coverage=1 --capture \
  --directory project/tests/.build/unit/coverage/unit/CMakeFiles/test_{module}.dir \
  --output-file project/tests/reports/coverage/{module}.raw.info --gcov-tool {gcov_tool}
lcov --rc lcov_branch_coverage=1 --extract project/tests/reports/coverage/{module}.raw.info "{extract_patterns}" \
  --output-file project/tests/reports/coverage/{module}.module.info
lcov --rc lcov_branch_coverage=1 --summary project/tests/reports/coverage/{module}.module.info
```

`extract_patterns` 由 brief §1 source_files_impl 生成——每个 source_file 一个兼容 pattern（*app_src*...* 兼容 Windows 反斜杠路径记录；多文件模块不得只 extract 单一 pattern；Unity/CMock/Mock*.c/support stub/test_*.c 不计入门控）。

**④ 门控裁决**（`project/traceability/mounts/scripts/lcov_gate.py` 解析 .info 与轮次状态，`--json` 吐计数）：

```bash
python3 project/traceability/mounts/scripts/lcov_gate.py --module {module} --info project/tests/reports/coverage/{module}.module.info \
  --line-threshold 80 --branch-threshold 70 \
  --lite-line-gate 0 --max-rounds 3 \
  --coverage-dir project/tests/reports/coverage --json
```

- **full**：`line >= 80 && branch >= 70` → coverage=PASS；否则 coverage_gap。
- **changed-api-lite**：changed_api_list 100% 有测试或 N/A/waiver；changed_source_functions 有覆盖证据或 unreachable/waiver；minimal_regression_entries 执行通过 → PASS；模块级 line/branch 为信息项（legacy gap 记录不阻塞）。
- 函数覆盖率为信息项；未覆盖函数必须有场景或 N/A/waiver 说明。`branch: no data found`：纯直线代码记 N/A；有条件分支视为 coverage 配置/采集失败。

**⑤ 缺口修复轮次**（≤ 3 轮）——gate rc≠0 时按 playbook §3：解析 .info（DA:<line>,0 → uncovered_line / FNDA:0 → uncovered_function / BRDA:...,0 → uncovered_branch）→ 可达缺口回传对应模块 Worker 补定向场景（`--goto spawn-ut-workers`）→ 重新构建/运行/采集；轮次耗尽仍不达标 → 队列行 `status=failed/blocked` 停步上报缺口清单。

**⑥ gap / unreachable-analysis 报告族**（gate 未达标或存在 waiver 时生成，落 `project/tests/reports/coverage`）——`{module}-gap.md`：| Gap ID / 源文件 / 行·分支 / 所属函数 / 缺口类型 / 可达性 / 建议场景 / 处理状态 |；`{module}-unreachable-analysis.md`：| Item ID / 源文件 / 行·分支 / 所属函数 / 源码条件·分支 / 不可达类型 / 证据 / 结论 / 处理建议 |，不可达类型 ∈ {defensive_code, platform_specific, compile_time_guard, impossible_state, hardware_dependent, dead_code_candidate, unknown}，**证据必须引用源码条件、调用链/状态机分析、Mock/PC 环境限制或上游需求/接口约束，禁止只写『无法覆盖』**；防御性/平台特定 → waiver。

> **远端执行模式（旧 --remote）声明**——旧 `swe-ut-pipeline` 的编译验证在远端 daemon 完成（Worker push 结果分支后协调器本地二次确认）。本命令不迁该执行面：multica MCP 是宿主原语。语义等价物 = ② 的 build/ctest 在远端 issue 内执行、⑤ 缺口回补走 issue 重开而非 `--goto spawn-ut-workers`；若启用，另建 `strategies/coverage/<remote-impl>/` 实现 cell（io 契约与本 cell 一致，阈值/轮次 config 同源复用），不改 step 正文与 flow。

> **`mod-{nnn}-result.json` 交接**——旧文 Step 8 契约要求「controller 在 Step 7 结束后写入逐模块结构化结果（`coverage/mod-{nnn}-result.json`），供报告脚本确定性消费」。本架构把该写入动作落在 **report 步**（其数据源 = 本步门控 `--json` 结论 + 队列行 + 本步产物路径，全部在 report 步备齐），因此本步只负责把门控结论以 `--json` 形式完整吐出（`coverage_gate` / `line_pct` / `branch_pct` / `skipped` / 轮次），不预先落 result json——**单源**：同一份结论不在两步各写一次。

> 幂等：{module}.module.info 已存在且 gate rc=0 → 跳过重跑；源码/测试变更 → 删 .info 重采。报告族（gap/unreachable-analysis）按需生成不强制存在。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/tests/reports/coverage; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-unit-verify \
  --node build-coverage-gate --outputs "project/tests/reports/coverage" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-unit-verify \
  --node build-coverage-gate --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
