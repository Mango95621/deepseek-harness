# scenario-matrix —— 场景推导与最低场景门规则（旧单体 swe-unit-verify.md Step 4 规则体逐字迁移）

> 本文件是 scenario-derive 步的**规则数据源**：LLM 推导逐条依据；§6 最低场景门的可机械化子集由
> `yxspec_scenario_check` 收编（标注【机械】）。任何本文件未写的判定不得引入。

## §0 目标与输入事实

目标：在写入 Briefing Pack 前，对每个可测入口生成差异化场景矩阵。禁止继续使用全函数一刀切
`ok, error_path` 作为唯一设计依据。

输入事实：
- module_type / baseline_action / protocol_topics_count（来自 SW-ARCH 模块设计）
- source_files_impl 全量源文件清单（来自 SW-ARCH 模块设计 source_files 或源码 fallback）
- public_api 函数清单（来自 project/specs/sw-arch/sw-if）
- lifecycle_api / callback_api / internal_static 函数清单（来自 source_files_impl 源码扫描）
- 真实原型、返回类型、参数列表（SW-IF 与头文件/源码交叉校准）
- SWR 映射、Mock 依赖、include 依赖、协议字段锚点、状态/队列/handler/callback 语义

## §1 参数级推导

- 指针参数 `*` → null_param；输出指针 → output_param_ok + null_output_param
- buffer + len/size/count → buffer_exact_len + buffer_too_small + buffer_max_len
- enum/mode/type → valid_enum + invalid_enum
- len/size/count/range → zero_len + min_len + max_len + overflow_len
- callback 函数指针 → callback_ok + null_callback + duplicate_register

## §2 返回值级推导

- 返回 RTN/ERR/INT32S/BOOLEAN/枚举状态的函数 → normal + returns_error / invalid_state
- void 函数 → normal + noop/idempotent 或 dependency_fail（若存在外部依赖）
- 输出参数承载结果的函数 → output_param_ok + null_output_param + dependency_fail
- 状态/计数返回值 → min/max/empty/full 等边界场景（按返回值语义推导）

## §3 依赖失败场景

- 每个有外部 Mock 依赖或下游 API 调用的函数，至少生成一个 dependency_fail 场景。
- Mock 行为必须明确到 API 名称和返回值。

## §4 协议/状态/并发场景

- protocol 相关模块或涉及 buffer/len/字段编码的函数必须生成 protocol 场景：字段 min/max、
  invalid_field、invalid_len、invalid_crc/checksum（适用时）。
- 有初始化状态、全局状态、队列、缓存、handler/callback 表的函数必须生成 state_transition / noop
  场景：not_initialized、repeated_call、already_started、repeated_uninit_noop。
- 有队列/缓存/handler/callback/共享状态访问的函数必须生成 concurrency 或写明 N/A 理由；PC/Unity
  不支持真实线程时，用顺序化重入模拟（连续调用、回调中修改状态、flush 中队列变化）。

## §5 scenario_id 命名与 reuse_policy

- 场景需分配稳定 scenario_id：`MOD{NNN}-{FUNCTION_KEY}-{SCENARIO_KEY}`。
- scenario_key 使用语义键，不使用顺序号，例如 NORMAL_OK、NULL_PARAM、DEPENDENCY_MQTT_FAIL、
  BOUNDARY_PAYLOAD_MAX。
- reuse_policy 用于重生成合并：keep / new / stale / na。
- FUNCTION_KEY 由函数名规范化得到（大写，非字母数字转 `_`，连续 `_` 合并）【机械】。
- SCENARIO_KEY 与 scenario_key 相同，写入 scenario_id 时保持大写下划线格式【机械】。
- 已存在相同 scenario_id 且触发条件/预期结果未变时必须保留；新增场景只追加；不再适用的场景标记
  reuse_policy=stale 或 N/A，不静默删除。

## §6 最低场景门（硬约束；可机械部分 `yxspec_scenario_check` 裁决）

- full 模式：每个 SW-IF public_api 至少包含 normal + negative，或明确 N/A/waiver 理由。
- changed-api-lite 模式：仅为 changed_api_list 与 minimal_regression_entries 生成/补充场景；
  legacy public_api 默认不新增测试。
- changed-api-lite 模式下，每个 changed_api 至少 normal + negative，或明确 N/A/waiver；
  minimal_regression_entries 至少 smoke/no-crash/idempotent 场景。
- 每个 lifecycle_api 至少包含 normal + dependency_fail/noop 中适用项。
- 每个 callback_api 至少包含 normal + invalid/noop/boundary 中适用项。
- 每个 reachable internal_static 必须被至少一个 public/lifecycle/callback 场景间接覆盖，或记录 N/A。
- 每个 source_files_impl 文件至少存在一个非 N/A 场景、覆盖义务或正式 N/A/waiver。
- 有参数函数必须包含参数相关场景；有外部依赖函数必须包含 dependency_fail。
- 协议/编码/缓冲区相关函数必须包含 protocol/boundary/overflow 中适用项。

场景矩阵表列（brief §3.2 逐字对齐）：场景ID / 场景键 / 函数名 / 场景类型 / 输入·触发条件 /
Mock·Stub 行为 / 预期结果 / 复用策略 / N-A 理由。
