
> **本步原则**：本步是全命令 gate：三门判定任一不过 → run.py rc≠0 停步上报，不得带病进入清单提取（.c 缺失=编码未完成先跑 swe-coding-do；SW-ARCH 缺失=先跑 swe-arch；CMakeLists 缺失=测试框架未初始化需手动搭建 project/tests/）。Gate 3 追加基建可用性探测（ISS-033）——「文件在、基建不在」的主机必须在 Gate 阶段 BLOCK，不得放行到编译期才失败：cmake/ctest/Unity 只做「可执行/路径可解析」判定（不编译、不联网、不创建目录），Unity 根解析顺序与业务 project/tests/CMakeLists.txt 同源（-DUNITY_ROOT 注入 > UNITY_ROOT 环境变量 > 默认），任一缺失按「缺什么+装什么+命令」三要素报告后停步；CMock/lcov 属非门禁后段依赖，只记录缺失、沿 Step 6/7 失败路径显式可见。SW-ARCH 是模块清单唯一权威来源：baseline_action ∈ {new,evolve,reuse,delete,deprecated}，缺失标 unknown 且默认不进目标清单（--module 显式指定例外，且必须记 arch_metadata_gap）；status 不作过滤条件。测试范围是契约不是建议——auto 决策结果必须落队列 effective_test_scope，new 模块指定 changed-api-lite 一律自动降级 full 并记录 scope_override_reason，下游步骤只认队列字段不再自行判定。模块清单向用户展示后必须确认（[Y/n]）才可 --next：确认的是待测模块集与各自测试范围，调整即改队列再确认。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-unit-verify --node module-list-confirm \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/specs/sw-arch project/source project/tests; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（3 项）"
```

**策略：table-extract（gate 三门 + 模块清单提取 + 测试范围决策 + 用户确认）** —— ① gate 三门 + Gate 3 基建探测（确定性脚本，rc≠0 停步）→ ② 模块表提取与过滤 → ③ test-scope 决策 → ④ 队列落盘 → ⑤ 清单展示与用户确认。**编排器是事实抄录者不是设计者**——模块清单只认 SW-ARCH，零臆造。

> **运行时前提（source 事实；不随 cell、不由本命令创建）**——被测输入：`project/source/**/*.c` 下的 `.c`（Gate 1）；`project/specs/sw-arch/sw-arch-*.md` 与 `project/specs/sw-arch/sw-if/`（Gate 2、dep-analysis/scenario-derive 消费）；`project/tests/CMakeLists.txt` 测试框架入口（Gate 3；含 Unity/CMock/CMockGenerate 配置、support 桩等单元测试基础设施）。工具链：cmake、C 编译器、`unity` + `cmock_lib` 测试目标；覆盖率采集 `lcov`（含 gcov，`lcov_branch_coverage=1`）；Windows 主机为 MSYS2 UCRT64 环境（`/c/msys64/usr/bin/bash.exe` wrapper），Linux 主机为 POSIX shell。运行期输出与中间产物落 `project/tests/{unit,reports/coverage,reports/traceability}`、`project/inputs/extracted/swe-ut`、`project/tasks/task_sw_ut.json`、`project/specs/ts-ut-*.md`；工具链缺失按各失败路径显式报告，不静默通过。

**① gate 三门 + Gate 3 基建探测**（旧文 Gate Check 与「环境前提与探测（ISS-033）」逐字收编；任一不过 rc=1 停步上报，issues 即阻塞原因话术）：

```bash
python3 project/traceability/mounts/scripts/scope_scan.py --source-c-glob "project/source/**/*.c" \
  --sw-arch-glob "project/specs/sw-arch/**/sw-arch-*.md" --tests-cmake project/tests/CMakeLists.txt \
  --module-columns "module_id,模块ID,module_name,模块名,baseline_action,module_type,类型,source_files,source_files_impl,实现文件,源文件,source_hint,module_path,interface_doc,接口文档" \
  --baseline-actions "new,evolve,reuse,delete,deprecated" --target-actions "evolve,new" \
  --queue-out project/tasks/task_sw_ut.json --unity-root "/opt/test-frameworks/Unity" \
  --cmake-min 3.16 [--probe-env|--no-probe-env] \
  [--module MOD-NNN] [--scope <actions>] [--test-scope auto|full|changed-api-lite] [--api func_name ...] --json
```

- `.c` 缺失 → 「编码未完成，请先执行 /yxspec:swe-coding-do」；SW-ARCH 缺失 → 「软件架构设计文档未完成，请先执行 /yxspec:swe-arch」；`project/tests/CMakeLists.txt` 缺失 → 「测试框架未初始化，请先手动搭建 project/tests/ 基础设施」。
- **Gate 3 基建探测（ISS-033，与文件存在性同批复判、不代替文件存在性）**——只做「可执行 / 路径可解析」判定（**不编译、不联网、不创建目录**）：cmake 可执行（≥ `3.16`）+ ctest 可执行（与 cmake 同源分发，一并探测，避免 Gate 3 过而 Step 7 ctest 才失败）+ Unity 根含 `${UNITY_ROOT}/src/unity.h`。Unity 根解析顺序**与业务 `project/tests/CMakeLists.txt` 一致、不得另立一套**：`-DUNITY_ROOT=<path>` 注入 > 环境变量 `UNITY_ROOT` > 默认 `/opt/test-frameworks/Unity`（本轮拟用注入时须先把同一路径导出为 `UNITY_ROOT` 再探测，保证探测取值与 CMake 实际取值同源）。任一缺失 → `GATE3=BLOCK`，按「缺什么 + 装什么 + 命令」三要素报告后停止，**不进入 ⑤ 清单确认**。开关 `gate3_probe_env=True`：`false` 时（或 `--no-probe-env`）仍打印 OK/MISSING 行 + `GATE3=BLOCK` 结论，但**不阻塞**——缺件绝不静默。
- **非门禁后段依赖**（`cmock,lcov`；ISS-033 明确不加门禁）：CMock（+ Ruby ≥2.7）→ Step 6/7 `generate_mocks` 生成 Mock；lcov → Step 7 覆盖率采集与门槛。缺失只记录（`stats.gate3_probe.non_gate_missing`）；后续按 Step 7 失败路径显式可见，或用 `--skip-coverage`。
- 三门与基建探测 rc=0 才继续；②~④ 由同一脚本一次完成（`--json` stats：`gate_passed / c_sources / sw_arch_docs / module_total / target_total / full_scope / lite_scope / scope_overrides / arch_metadata_gaps / done_kept / gate3_probe`）。探测结论记入 Gate 3 阻塞报告与队列 `notes`；完整安装指引（安装来源权威）见框架仓 `docs/用户手册/集成和单元测试环境安装手册.md`——本命令只内联探测命令与缺失处置，不复制全文。

**② 模块表提取与过滤**（旧文 §1 提取规则逐字）——只以 `project/specs/sw-arch/sw-arch-*.md` 为模块清单权威来源：识别 SW-ARCH 模块设计表/软件模块分解表/模块清单（列名命中 `module_id,模块ID,module_name,模块名,baseline_action,module_type,类型,source_files,source_files_impl,实现文件,源文件,source_hint,module_path,interface_doc,接口文档` 词表），提取 module_id / module_name / baseline_action / module_type / source_files(source_hint) / interface_doc。`baseline_action ∈ new,evolve,reuse,delete,deprecated`（缺失标 unknown，默认不进目标清单）；status 不作过滤条件（存在 review/status 仅记 notes）。过滤集 = `--scope`（默认 `evolve,new`）；`--module` 单选例外允许 unknown 进入但必须记 `arch_metadata_gap`。source_files 原样带进队列行（dep-analysis 步按其优先消费；此处不展开文件级判定）。

**③ test-scope 决策**（旧文 §1 逐字）——`--test-scope` 缺省 auto：`baseline_action=new → full`、`evolve → changed-api-lite`；显式 `full` 强制全量；`new` 且指定 changed-api-lite → **自动降级 full** 并记录 `scope_override_reason`；`--api` 清单原样落队列行（changed-api-lite 模式手动指定接口，可重复）。

**④ 队列落盘**（旧文 Step 2 task_sw_ut.md 列名逐字保留，本仓对齐 task_sw_ddd.json 先例落 JSON）——每行 `module_id / module_name / baseline_action / effective_test_scope / api_list / function_count / status / test_count / ut_start / ut_done_at / duration / done`（function_count=0 占位，dep-analysis 步回填；done 标志 + 各下游步幂等过滤 = 断点续传语义，不立独立 resume 检测步——对账见 step-flow.yaml 头注释）。重入：队列已存在且模块集一致 → 保留 done 行；模块集漂移 → rc=2 停步等用户裁决（重置或合并）。

**⑤ 清单展示与用户确认**（本步完成前置，旧文 Step 1 确认框话术逐字）——向用户复述：`本次将为以下模块生成单元测试（共 N 个）` + 表格（模块ID / 模块名 / 类型 / 测试范围 / 接口/入口数 / SW-ARCH 文档）。**用户确认（[Y/n]）后才可 `--next`**；用户要求调整（增删模块/改范围）→ 改队列后重新展示再确认，不得带确认跳过直接推进。确认结果（模块数 N / 各模块入口数 / SW-ARCH 文档 / Gate 3 探测结论）原样写回队列行 `notes`，使「已确认」与「探查事实」在产物里可见（不靠对话记忆）。

> 幂等：队列 done 行重入即跳过；强制重测某模块删其行状态字段重跑；换 SW-ARCH 基线 → 删队列重跑全链。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/tasks; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-unit-verify \
  --node module-list-confirm --outputs "project/tasks" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-unit-verify \
  --node module-list-confirm --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
