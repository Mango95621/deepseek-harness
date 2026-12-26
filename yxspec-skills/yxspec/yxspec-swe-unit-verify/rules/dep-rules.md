# dep-rules —— 依赖分析六段判定规则（旧单体 swe-unit-verify.md Step 3 规则体逐字迁移）

> 本文件是 dep-analysis 步的**规则数据源**：LLM 语义判定逐条依据；确定性扫描（`yxspec_dep_scan`）只收编其中
> 可机械化的子集（各节标注【机械】）。任何本文件未写的判定不得引入。

## §1 解析模块实现源文件清单（强制，SW-ARCH 模块设计驱动）

数据源优先级：
a. 优先从 SW-ARCH 模块设计中当前 module_id/module_name 对应条目的 `source_files` / `source_files_impl` / `实现文件` / `源文件` 字段读取：
   - 仅选取 role=impl 或语义为实现文件且 path 以 `.c` 结尾的文件【机械】
   - 路径统一归一化为 `project/source/app_src/...` 工程相对路径【机械】
b. 若 SW-ARCH 未给出 impl .c 文件，则从模块源码目录 fallback【机械】：
   - 根据 SW-ARCH 中的 source_hint/module_path/目录字段推导后 Glob("project/source/app_src/{dir}/*.c")
   - 或根据 module_name fallback 到 Glob("project/source/app_src/**/{module_name}/*.c")
c. 禁止默认只选择 `{module_name}.c`【机械】

源文件清单完整性规则（LLM 确认，写进 dep json 的 excluded_source_files / fallback_note）：
- 若发现模块 impl .c 数量 > 1，必须全部进入 source_files_impl。
- 不允许因"复杂""子模块""后续补充"等原因静默裁剪。
- 如某个 .c 确实无法纳入本轮单元测试，必须写入 excluded_source_files，并填写：
  source_file / exclusion_type(N/A|waiver|blocked) / reason / impact / followup_action。
- excluded_source_files 不得用于规避测试；只有平台强绑定、不可构造、外设强耦合且有明确证据时允许。

## §2 grep '#include' 所有 source_files_impl 中的 .c 文件 → 分类【机械】

- mock_headers:   所有 ia_*.h + *_if.h → 需要 CMock 生成 Mock
- direct_headers: base_type.h, base_module.h, *_msg_def.h, module_id_def.h → 直接编译
- 其余归 other_headers（记录不裁决；worker/brief 阶段按需消费）

## §3 构建函数清单（SW-IF + 源码双源）

函数来源原则：
- public_api 以 `project/specs/sw-arch/sw-if/` 中当前模块 SW-IF 为准。
- lifecycle_api / callback_api / internal_static 以 source_files_impl 源码扫描为准。
- SW-IF 与源码不一致时，不静默取其一，必须记录 interface_gap。
- static 函数不要求直接调用，但必须分析可达路径并纳入 coverage obligations。
- 未在 SW-IF 中声明的非 static 函数不得自动视为合规对外接口，需记录 undocumented_public_candidate。

### 3.1 模块对外接口 public_api
- 数据源：project/specs/sw-arch/sw-if/
- 匹配规则：优先按 module_id 匹配 SW-IF-MOD 文档；若无 module_id，则按 module_name、接口头文件名、API 前缀匹配。
- 提取：函数名、原型、返回类型、参数列表、接口说明、SWR/上游追溯。

### 3.2 生命周期入口 lifecycle_api
- 数据源：模块自有 source_files_impl 源码。
- 识别 MODULE_CREATE / MODULE_REGISTER 暴露的 init/start/uninit 等入口；即使源码中为 static，也纳入可测入口。

### 3.3 回调/消息入口 callback_api
- 数据源：模块自有 source_files_impl 源码。
- 识别 msg_bus_register_handler、storage_pp_register_change_cb、reg*cb、register*callback、timer_install 等注册点。
- 记录注册点、SID/PP ID/timer 名称、callback 函数名、触发方式。

### 3.4 内部 static 函数 internal_static
- 数据源：模块自有 source_files_impl 源码。
- 提取所有 static 函数定义，建立 public_api/lifecycle_api/callback_api → internal_static 可达关系。
- 可达 static 函数作为覆盖义务；不可达 static 函数记录 N/A 候选或 dead_code_candidate。

## §4 构建需求/接口追溯映射（LLM）

- public_api 的接口追溯来自 SW-IF。
- SWR 映射来自 SW-ARCH 模块设计、SW-IF、SW-SRS 摘录和源码语义校准。
- 若函数无法精确映射 SWR，允许标记 requirement=TBD，并在 Brief 中列为 traceability_gap。

## §5 源码覆盖义务预扫描（V2 coverage-driven）

对 source_files_impl 中所有模块自有 .c 文件执行轻量源码结构扫描【骨架机械 + 语义补全】，输出
coverage_obligations 与 first_pass_coverage_hints：
- public_api / lifecycle_api / callback_api / internal_static 函数清单
- callback 注册点：msg_bus_register_handler、storage_pp_register_change_cb、reg*cb、register*callback、timer_install
- static 函数可达路径：public_api/lifecycle_api/callback_api 调用链或注册入口；不可达必须记录 N/A 候选
- 条件分支：if/else if/else/switch；尤其 zero/non-zero、success/fail、state/noop
- bitmask 判断：x == 0、x & bit、x & (x - 1)、already set/clear、masked/unmasked
- 状态转换：boot 配置读取、运行态缓存、共享数据初始化、handler/callback 表
- 外部依赖：Mock API 的 success/fail 路径；若源码忽略返回值也要记录说明

覆盖义务完整性规则（rc 语义硬门【机械】）：
- coverage_obligations.source_file 的去重集合必须覆盖 source_files_impl 中每一个 .c。
- 每个 source_files_impl 文件至少有一条 coverage_obligation。
- 对于只有注册/胶水逻辑的 .c，也必须记录 lifecycle/callback/indirect/N/A obligation。
- 如果某个 .c 没有任何可测函数，必须写一条 function=N/A、function_type=file_level_na、reachability=N/A、na_reason={具体原因}。
- 禁止因为该 .c 被其他 .c 调用、属于"子模块"、或"后续补充"而省略。

coverage_obligation 条目字段（brief §3.3 与 trace.yml COV 编号来源）：

```yaml
- obligation_id: COV-MOD{NNN}-001
  source_file: {module}.c
  function: {func_name}
  function_type: public_api / lifecycle_api / callback_api / internal_static / file_level_na
  source_of_truth: SW-IF / source / MODULE_CREATE / callback_registration / N/A
  interface_ref: SW-IF-MOD{NNN} / N/A
  reachability: public_api / lifecycle_api / msg_bus_register_handler(...) / storage_pp_register_change_cb(...) / timer_install(...) / internal_call_chain / N/A
  reachable_via: {api_or_entry_or_callback_path}
  required_paths:
    - zero
    - multi_bit
    - normal_update
    - repeated_noop
  suggested_scenarios:
    - MOD{NNN}-{FUNCTION_KEY}-ZERO_TYPE_NOOP
  na_reason: ""
```

first_pass_coverage_hint 条目字段（首轮覆盖增强提示；用于提升首次生成质量，不等同最终门控）：

```yaml
- hint_id: FPH-MOD{NNN}-001
  source_file: {module}.c
  structure_type: callback_registration / storage_callback / bitmask_guard / state_conversion / dependency_branch / static_reachability
  location: {function_or_line_or_api}
  trigger: {how_worker_can_reach_it}
  suggested_points:
    - zero
    - multi_bit
    - valid_single_bit
    - normal_transition
  worker_requirement: "生成 capture helper + 至少 1 个 invoke callback 用例 / 根据源码补充适用场景"
  priority: high / medium / low
  na_reason: ""
```

## §6 轻量增量识别（effective_test_scope=changed-api-lite 时启用）

- changed_api_list：优先使用 --api；否则比较当前 SW-IF 与最近 baseline/历史报告中的接口清单，识别新增/变更接口。
- changed_source_functions：定位 changed_api_list 对应实现函数及第一层直接调用 static；git diff 可用时补充新增/变更函数。
- minimal_regression_entries：若变更涉及共享状态、全局变量、callback 表、公共结构体/枚举/宏，则加入相关 lifecycle/callback 入口做 smoke；无法判断时最多加入模块 init/start 或主 callback 入口。
- 若无法可靠识别 changed_api_list，回退 full，并记录 fallback_to_full_reason（同步改队列行 effective_test_scope）。
