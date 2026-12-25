# Briefing Pack — {module_name}(MOD-{NNN}) 单元测试

## §1 模块基本信息
- module_id: MOD-{NNN}
- module_name: {module_name}
- baseline_action: {evolve/new}
- effective_test_scope: full / changed-api-lite
- changed_api_list: {func1, func2, ...} / N/A
- changed_source_functions: {func1, func2, ...} / N/A
- minimal_regression_entries: {entry1, entry2, ...} / N/A
- fallback_to_full_reason: N/A / {reason}
- SW-ARCH 文档：{sw_arch_file_path}
- 模块实现源文件 source_files_impl（强制全量）：
  - project/source/app_src/{module_dir}/{module}.c
  - ...（多文件模块必须列出全部 role=impl 的 .c）
- 排除源文件 excluded_source_files：
  - N/A（无排除时固定写 N/A）
  - {source_file} | {exclusion_type: N/A/waiver/blocked} | {reason} | {impact} | {followup_action}

### §1.1 源文件范围自检
| 检查项 | 结果 | 说明 |
|--------|------|------|
| SW-ARCH impl .c 数量 | {N} | 来自 SW-ARCH 模块设计 source_files/source_files_impl/实现文件字段；缺失则 N/A |
| Brief source_files_impl 数量 | {N} | 必须与 SW-ARCH impl .c 一致；若 SW-ARCH 未列源文件，则必须说明 fallback 探测规则 |
| excluded_source_files 数量 | {M} | 无排除则 N/A |
| scope_check | PASS/FAIL | SW-ARCH 已声明 impl .c 时，source_files_impl + excluded_source_files 必须覆盖全部 SW-ARCH impl .c |

> Step 5 写入 Briefing Pack 前必须执行 scope_check：
> expected_sources = SW-ARCH 模块设计中当前模块声明的 impl .c 集合；若 SW-ARCH 未声明源文件，则 expected_sources = fallback 探测到的模块自有 .c 集合；
> actual_sources = Brief §1 source_files_impl 集合；
> excluded_sources = Brief §1 excluded_source_files 集合。
> 若 expected_sources != actual_sources ∪ excluded_sources：禁止 spawn worker，报告 missing_sources/extra_sources。

## §2 Mock 依赖列表
### 需要 Mock 的头文件（完整路径）
- {APP_SRC_DIR}/al/api/ia_power.h
- {APP_SRC_DIR}/common/core/msg_bus_if.h
- ...

### 直接编译的头文件
- base_type.h, base_module.h, {module}_msg_def.h, module_id_def.h

## §3.1 可测入口与函数清单
| 序号 | 函数名 | 分类 | 来源 | 原型/签名 | 暴露/可达路径 | 参数特征 | SWR/接口追溯 | 必须场景摘要 |
|------|--------|------|------|-----------|---------------|----------|---------------|--------------|
| 1 | {func_name} | public_api/lifecycle_api/callback_api/internal_static | SW-IF/source/MODULE_CREATE/callback_registration | INT32S/VOID/... | {header/API/module.init/SID/timer/call_chain} | pointer/buffer/len/enum/none | SWR-FUN-NNNN / SW-IF-MOD{NNN} / TBD | normal, negative, dependency_fail, ... |
| ... |

## §3.2 场景矩阵
| 场景ID | 场景键 | 函数名 | 场景类型 | 输入/触发条件 | Mock/Stub 行为 | 预期结果 | 复用策略 | N/A 理由 |
|--------|--------|--------|----------|---------------|----------------|----------|----------|----------|
| MOD{NNN}-{FUNCTION_KEY}-NORMAL_OK | NORMAL_OK | {func_name} | normal | 合法前置条件与输入 | 依赖 API 返回 RTN_OK | 返回 RTN_OK 或状态符合预期 | keep | — |
| MOD{NNN}-{FUNCTION_KEY}-INVALID_STATE | INVALID_STATE | {func_name} | negative | 未初始化/非法输入/异常条件 | 不调用或 mock 返回错误 | 返回 RTN_ERR / noop / fail-safe | keep | — |
| ... |

## §3.3 源码覆盖义务（coverage-driven V2）
| 覆盖义务ID | 源文件 | 函数 | 函数类型 | 可达路径 | 必须覆盖分支/路径 | 建议场景ID | N/A原因 |
|------------|--------|------|----------|----------|-------------------|------------|---------|
| COV-MOD{NNN}-001 | {module}.c | {func_name} | public_api/lifecycle_api/callback_api/internal_static/file_level_na | public_api / lifecycle_api / msg_bus_register_handler(...) / storage_pp_register_change_cb(...) / timer_install(...) / internal_call_chain / N/A | zero, multi_bit, normal_update, repeated_noop | MOD{NNN}-{FUNCTION_KEY}-* | — |
| ... |

### §3.3.1 生成规则
1. source_files_impl 中每个模块自有 `.c` 文件必须纳入覆盖义务扫描；未纳入者必须在 excluded_source_files 中有正式 N/A/waiver/blocked 记录。
2. 每个 SW-IF public_api 至少生成 normal + negative，或明确 N/A/waiver 理由。
3. 每个 lifecycle_api / callback_api 必须生成可触达场景；每个 reachable internal_static 必须映射到 public/lifecycle/callback 可达路径；无法触达时必须记录 N/A。
4. 每个注册型 callback 必须生成捕获 helper 场景。
5. 每个 bitmask 入口至少分析 zero、multi_bit、valid_single_bit、already_set/already_clear、masked/unmasked 中适用项。
6. 每个状态转换函数至少生成一个能进入下游 normal path 的 setup 场景。
7. 每个外部依赖至少考虑 success/fail 两类路径；若失败返回被源码忽略，也要在报告中说明。

## §3.4 首轮覆盖增强提示（First-pass Coverage Hints）
| Hint ID | 源文件 | 结构类型 | 位置/函数 | 触发方式 | 建议覆盖点 | Worker处理要求 | 优先级 | N/A原因 |
|---------|--------|----------|-----------|----------|------------|----------------|--------|---------|
| FPH-MOD{NNN}-001 | {module}.c | callback_registration/storage_callback/bitmask_guard/state_conversion/dependency_branch/static_reachability | {function_or_api} | {how_to_reach} | zero, multi_bit, valid_single_bit, normal_transition | 生成 capture helper + invoke callback / 根据源码补充适用场景 | high | — |
| ... |

### §3.4.1 处理规则
1. §3.4 不要求首轮直接达到最终覆盖率门槛，但 Worker 必须消费每条 hint。
2. callback_registration / storage_callback：必须生成 capture helper，并至少生成 1 个 invoke callback 用例；无法生成时记录 N/A 原因。
3. bitmask_guard：至少覆盖 zero、multi_bit、valid_single_bit 中适用项；如存在状态变量，至少覆盖一个 state no-op 或 normal transition。
4. state_conversion：必须构造至少一个输入状态，使后续业务路径可进入 normal path。
5. dependency_branch：至少覆盖 success/fail 中一个非主路径。
6. static_reachability：必须说明 static 函数经 public/callback 的可达路径，并生成间接调用场景或 N/A。
7. Worker 返回摘要中必须包含 first_pass_hints_total / handled / na；若 high priority hint 未处理且无 N/A，self_check=failed。

## §3.5 测试文件拆分判定

> 目标：避免复杂模块把全部用例塞进单个 `test_{module}.c`，但不改变模块级追溯边界。

### §3.5.1 拆分判定指标
| 指标 | 实际数量 | 硬门槛 | 中等复杂度门槛 | 判定 |
|------|----------|--------|----------------|------|
| scenario_count | {N} | > 80 | > 50 | split_required / split_factor / no |
| testable_entry_count | {N} | > 35 | > 25 | split_required / split_factor / no |
| callback_api_count | {N} | >= 10 | >= 6 | split_required / split_factor / no |
| estimated_test_lines | {N} | > 1800 | > 1200 | split_required / split_factor / no |
| source_files_impl_count | {N} | 不单独触发 | >= 4 且源文件属于不同功能簇 | split_factor / no |

### §3.5.1.1 拆分判定规则
1. 命中任一硬门槛时，必须拆分，`split_required=true`。
2. 未命中硬门槛时，中等复杂度门槛命中项数 >= 2，必须拆分，`split_required=true`。
3. 仅命中 1 项中等复杂度门槛时，标记 `split_recommended=true`，不强制拆分。
4. `source_files_impl_count` 不得单独触发强制拆分；只有源文件数量较多且对应不同功能簇时，才计入中等复杂度门槛。
5. 若保持单文件，必须填写 `single_file_reason`，说明为什么单文件更易维护。

### §3.5.2 判定结论
- test_file_layout: single / split
- split_required: true / false
- split_recommended: true / false
- split_reason:
  - hard_threshold:{metric} / combined_factors:{metric1,metric2,...} / N/A
- split_factors:
  - scenario_count > 50 / testable_entry_count > 25 / estimated_test_lines > 1200 / callback_api_count >= 6 / source_files_impl_count >= 4 且不同功能簇 / N/A
- single_file_reason: {不拆分时说明；split_required=true 但不拆分则 self_check=failed；split_recommended=true 但保持单文件时必须说明}

### §3.5.3 文件布局
单文件模式：
- test_{module_name}.c

拆分模式（按适用项生成，不要求每类都存在）：
- test_{module_name}_api.c
- test_{module_name}_lifecycle.c
- test_{module_name}_callback.c
- test_{module_name}_state.c
- test_{module_name}_dependency.c
- test_{module_name}_support.c

### §3.5.4 拆分约束
1. 拆分后仍只能生成一个 module executable：`test_{module_name}`。
2. 拆分后仍只能生成一个 trace 文件：`mod-{nnn}_trace.yml`。
3. 拆分后仍只能生成一个模块报告：`sw-ut-mod-{nnn}.md`。
4. `trace.yml` 中每条非 N/A 测试必须记录 `source_test_file`。
5. 每个非 support 测试文件至少包含 1 个 Unity test case。
6. `test_{module_name}_support.c` 不允许包含 Unity test case，只放 helper / fake / capture。
7. 禁止按 SWR、API、场景生成独立 executable 或独立 trace 文件。

### 函数清单（按可测入口分类；internal_static 通过 public/lifecycle/callback 间接覆盖）
| 序号 | 函数名 | 分类 | 来源 | 暴露/可达路径 | 说明 |
| ... |

## §4 测试框架规则

### Mock API 使用规则
1. CMock 配置在 `:cmock:` 键下，用 `-o` 传递（非 --mock_config）
2. VOID → void 通过 MockGenerate.cmake 的 sed 预处理自动处理
3. TIMER_DEBUG → 被测 .c 用 `-include support/undef_timer_debug.h`
4. 输出指针参数函数 → `_IgnoreAndReturn + _IgnoreArg_xxx + _AddCallback` 三连
5. 返回值函数用 `_IgnoreAndReturn(val)`，void 函数用 `_Ignore()`

### 测试文件拆分规则
1. 默认生成单文件 `test_{module_name}.c`。
2. 若 §3.5 判定 `split_required=true`，必须生成 `test_{module_name}_*.c` 多文件布局。
3. 若 §3.5 判定 `split_recommended=true` 但保持单文件，必须填写 `single_file_reason`。
4. 拆分只改变测试源码组织方式，不改变模块级 executable、trace、报告和任务状态。
5. 若 `split_required=true` 但 Worker 仍生成单文件，必须返回 `self_check=failed`。

### CMakeLists.txt 注册模板
（controller 在 Step 5 填充本节 CMake 注册模板正文；权威为 controller 控制面『CMake 注册模板』）

### trace.yml 格式
以本流程单元测试 Worker 角色的「Phase 4: 生成追溯映射」为单一权威 schema。
本 Brief 仅提供生成 trace.yml 所需输入：module/module_name/source_files_impl/test_file_layout/executable/场景矩阵/覆盖义务/首轮覆盖增强提示。

### 测试命名规范
test_{func_name}_{scenario}
scenario ∈ {ok, returns_ok, returns_error, null_param, overflow,
            boundary, noop, registers_callbacks, ...}
