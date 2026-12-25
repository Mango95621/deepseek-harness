
> **本步原则**：回收判定不信任 Worker 摘要口播——先独立反检（三产物落盘 + trace.yml 硬性原则 + brief §1 source scope 对账）通过才置 done。**只 add 本模块三产物**：cherry-pick 范围越界就失去模块级隔离语义（Worker 分支里除三产物外的任何改动一律不回收，冲突以工作区为准并记 issues）。合并 CMake 片段必须去重防重入重复追加，并补 `add_dependencies(unit_tests test_{module})` 聚合行；片段是 Worker 的产物、合并是协调器的责任——协调器不修改任何测试代码本体。失败只隔离该模块：某模块分支缺失/push 被拒/产物不全 → 记 issues + 队列该行保持 in_review 或置 failed，不阻塞其他模块回收。分支名形制与 Worker 侧逐字同源（config.branch_prefix + module_id + TS）：同一模块 TS 不同即多次 push 时，取 issue comment 中记录的那一条 branch 为准，不猜最新的。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-ut-pipeline --node finding-recover \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/tasks project/inputs/extracted/swe-ut; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：branch-cherry-pick（结果分支产出回收 + CMake 片段合并）** —— ① 逐模块 fetch 结果分支 → ② 边界内逐文件 checkout 回收三产物 → ③ 逐模块回收反检 → ④ CMake 片段去重合并与聚合 → ⑤ 队列回填与全量自检。片段形制权威 = `project/traceability/mounts/rules/cmake-fragment.md`（与 remote-dispatch 同一份，Worker 侧生成与协调器侧合并共用）。

**① 逐模块 fetch 结果分支**（源 §4 Step 5 逐字 `git fetch origin develop/UT-MOD{NNN}-main-<TS>`）——分支名从**队列行 `branch`** 取（该值由 remote-dispatch 步从 issue 的 `UT_DONE_` comment 解析回填）；该字段为空 → 本模块未回报分支，记 issues 跳过（其队列 status 应已是 failed/blocked/timeout，不改判）。批量 fetch：**一条 bash 循环**跑完窗口内全部模块（禁止逐模块开回合）：`git fetch origin <branch>`；单模块失败（超 `300` 秒/分支不存在）只记该模块 issues，不阻塞其他模块。

**② 边界内逐文件 checkout 回收三产物**（源 §7「Worker 写入边界」硬约束的协调器侧对偶）——**只回收三产物，越界改动一律不入工作区**：

```bash
git checkout FETCH_HEAD -- "project/tests/unit/test_${MODULE_NAME}.c"        # 单文件模式
# 拆分模式：git checkout FETCH_HEAD -- "project/tests/unit/test_${MODULE_NAME}_"*.c
git checkout FETCH_HEAD -- "project/tests/reports/traceability/mod-${MODULE_NNN}_trace.yml"
git checkout FETCH_HEAD -- "project/tests/unit/_cmake_snippet_${MODULE_ID}.txt"
```

> 源给出两法（`git cherry-pick --no-commit FETCH_HEAD` 或逐文件 `git checkout FETCH_HEAD -- …`）；
> 本 cell 取**逐文件**为默认：cherry-pick 整分支会把 Worker 分支上任何越界改动一并带入，
> 破坏「只回收本模块三产物」的模块级隔离不变式。冲突（工作区已有同名文件）以工作区为准并记 issues，
> **不覆盖已回收内容**。

**③ 逐模块回收反检**（rc≠0 按 issues 补正或记 failed；不信任 Worker 摘要口播）：

```bash
python3 project/traceability/mounts/scripts/collect_check.py --module-id ${MODULE_ID} --queue project/tasks \
  --tests-dir project/tests/unit --trace-dir project/tests/reports/traceability \
  --brief project/inputs/extracted/swe-ut/sw-ut-brief-mod-${MODULE_NNN}.md \
  --summary-file project/traceability/invocations/ut-remote-worker/${MODULE_ID}.json --json
```

反检口径（`--json` stats：`test_files / trace_entries / entries_with_source_test_file / snippet_present / summary_present`）：① 三产物落盘（test_*.c / mod-{nnn}_trace.yml / _cmake_snippet_MOD{nnn}.txt）；② trace.yml 硬性原则（每非 N/A 用例一条 entry、`verifies` 不含 `COV-*`/`baseline`/`TBD`、`COV-*` 只出现在 `coverage_obligation_id`、拆分时每条 entry 有 `source_test_file`）；③ brief §1 source scope 与摘要 `source_files_impl_covered` 对账（未覆盖且不在 `excluded_source_files` → 不置 done）；④ 摘要缺失/不可解析 = 非结构化回报 → 记 `failed`，不置 done。rc=0 → 队列行置 `done=true / status=done`，其余字段（test_count 等）取 Worker comment 摘要值。

**④ CMake 片段合并与聚合**（源 §4 Step 6 逐字）——全部片段回收完成后**一条 bash 循环**合并（`True` = 去重：`project/tests/unit/CMakeLists.txt` 已含同模块 `add_executable(test_<module>` 块则跳过该片段，防重入把同一片段追加两遍）：

```bash
for snippet in project/tests/unit/_cmake_snippet_MOD*.txt; do
    MOD=$(basename "$snippet" | sed -E 's/^_cmake_snippet_(MOD[0-9]+)\.txt$/\1/')
    grep -q "test_${MOD}\b" project/tests/unit/CMakeLists.txt && continue   # 去重：已注册过即跳过
    printf '\n' >> project/tests/unit/CMakeLists.txt && cat "$snippet" >> project/tests/unit/CMakeLists.txt
done
# 聚合依赖（源 §4 Step 6 逐字）：
# add_dependencies(unit_tests test_{mod1} test_{mod2} ...)   ← 按已合并模块生成一行，去重后覆盖写
```

> 合并后按 `True` 删除片段文件（防下轮把同一片段当新片段再合并）。
> 合并动作只追加/替换 CMakeLists.txt 的注册块，**不修改任何 test_*.c 本体**（测试代码是 Worker 产物，协调器不重写）。

合并校验按 `project/traceability/mounts/rules/cmake-fragment.md` 形制要点：`generate_mocks(HEADERS ...)` 覆盖 brief §2 mock_headers；`add_executable(test_{module} ...)` 的被测源码覆盖 brief §1 全部非 excluded source_files_impl；`target_link_libraries(... unity cmock_lib)` 与 `add_test(NAME unit_{module} ...)` 在位；一个模块一个 executable（拆分模式只追加 test 源文件，不新增 add_executable）。合并后按 `True` 删除片段文件（防下轮重复合并源）。

**⑤ 队列回填与全量自检**（rc≠0 停步，不得 `--next`）——全部 `in_review` 模块要么 `done=true`、要么带 `failed`/`blocked` 记录；`project/tests/reports/traceability/mod-*_trace.yml` 与队列 done 行 1:1；`project/tests/unit/test_*.c` 计数入摘要（report 步消费）。计数（回收模块数 / 反检通过数 / 合并片段数 / 失败隔离数）抄进步指标台账。

> 幂等：队列 `done=true` 模块重入即跳过（不重复 checkout/合并）；强制重做某模块删其队列 done 标志 + 片段重生成后重跑；CMake 合并去重可重入。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/tests/unit project/tests/reports/traceability project/tests/reports; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（3 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-ut-pipeline \
  --node finding-recover --outputs "project/tests/unit project/tests/reports/traceability project/tests/reports" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-ut-pipeline \
  --node finding-recover --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
