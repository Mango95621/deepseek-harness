# ui-business-contract — UI 业务接入契约（非 public 消息）规则

## 适用场景

页面/控件已完成，但仍使用模拟数据，需要接入真实请求与反馈链路，而链路载体属于以下任一种时，必须使用受控 UI 业务契约：

- HMI 进程内消息（如 `MSG_REQ_AC` / `MSG_RES_AC`）；
- 既有 IPC 发布/订阅回调（如 `IAcCtrlACTempSet` / `IRefreshAcSetTemp`）；
- 既有控制信号或状态通道（如状态丢失合成信号）。

本契约解决“替换哪个占位、请求交给谁、状态从哪里来、哪些文件负责接入、如何用真实消费者验收”，不得用新增 public API 或占位接口来替代。

## 边界

1. **不改变 public API。** 契约只登记非 public 消息/回调的语义；IF-MOD 的 public API 白名单、模块 action、接口计数保持不变。
2. **private 只作证据。** private 实现函数（如 `CAcControl::SwitchTempValue`）只能写入 `implementation_evidence`，禁止写成 public API、接口行或占位 API。
3. **不新增通道。** 不新增 IPC 方法、CAN 信号或 HMI 消息名；确需新增时回到 SWE.2/SRS 与 IF-MOD 正常流程，先登记需求再新增。
4. **不是第二套需求真值。** 每个端点/绑定必须带 `derived_from`（SWR 或上游决议）；未知值标 `unresolved`，不得补默认值。
5. **不修改产品源码。** 本阶段只写规格资产；任何头文件/实现修改由后续 coding-do 按冻结契约执行。

## 文件与 schema

- 路径：`project/specs/sw-arch/sw-if/sw-ui-business-contract-<spec-id>.json`
- schema：`yxspec.ui-business-contract/v1`
- 顶层必需字段：`schema`、`spec_id`、`source_stage`（`SWE.3`）、`generated_at`、`status`、`source_root`、`owner_if_mod`、`index_document`、`registry_binding`、`scope`、`modules[]`、`endpoints[]`、`bindings[]`、`upstream_gaps[]`、`validation`。
- `registry_binding` 只声明 `field`（`ui_business_contract_ref`）、`generated_by`（`IF-03`）与 `required_fields`（`path` / `schema` / `sha256`），不写摘要值。
- `scope.public_api_impact` 必须为 `none`；`scope.changed_interface_count` 沿用 IF-INDEX §1.1，不得把内部消息计入。

## 端点规则

| 字段 | 约束 |
|------|------|
| `id` | 稳定、大写、带域前缀（如 `UI-AC-TEMP-REQ` / `IPC-AC-TEMP-FB`）；同一文件内唯一 |
| `kind` | `hmi_message` / `ipc_publish` / `ipc_subscribe` |
| `status` | `existing_retain` / `implementation_only` / `unresolved`；后两者不得进入 acceptance |
| `direction` | 使用模块 ID 表示生产者 → 消费者，如 `MOD-023 -> MOD-025` |
| `provider` / `consumer` | 必须含 `module_id` 与 `role`；跨模块时不得省略 |
| `message` / `interface` | 消息常量、字面量、载荷类型、字段、访问器；IPC 接口给完整签名与服务 ID |
| `defined_in` | 精确 `path:line`；相对 `source_root` 或仓库根须与既有 IF-MOD 口径一致 |
| `value_semantics` | 意图（绝对目标/状态）、合法域、单位、物理换算、无效哨兵、默认哨兵、请求基准 |
| `threading` | 请求/回调所在线程、队列、是否允许操作 LVGL |
| `lifecycle` | 订阅/注册位置、发布者缓存、页面销毁后的行为 |
| `implementation_evidence` | `file` / `lines` / `symbol`，用于定位既有实现，不构成源码修改 |
| `derived_from` | 非空 SWR 列表；无法追溯时标 `unresolved` 并进入 `upstream_gaps` |

### 值语义

- 0.5 ℃ 步进的温度 raw 必须写清 `E = 0.5 × raw + 17`、合法 `0..30`、`0x1F` 的 Not Set/Invalid 语义。
- 默认哨兵（如 `0x22`）必须显式标为无效，生产者发送前必须覆盖；不得把默认值当目标值。
- 请求基准必须是最近一次合法反馈；页面本地滑条值只能作为显示状态。

## 绑定规则

| 字段 | 约束 |
|------|------|
| `id` | kebab-case（如 `ac-temp-set`）；同一文件内唯一 |
| `kind` | `command_feedback` / `state_only` / `local` |
| `request_endpoint` | `command_feedback` 必填；`state_only` / `local` 为 `null` |
| `command_endpoint` | 有下行命令时必填，否则 `null` |
| `feedback_endpoint` | 有真实反馈时必填；`local` 可引用其输入反馈 |
| `display_endpoint` / `state_endpoint` | 至少一个非空；断连与字段无效分离时分别引用 |
| `behavior_summary` | 一段话说明页面行为到真实消费者的路径 |
| `state` | 确认来源、correlation、重复/晚到、无效反馈、无反馈、初始状态 |
| `errors` | 字段无效、整链路丢失、请求门控、超时；未定义项标 `unresolved` |
| `threading` / `lifecycle` | 与端点一致，必须写明 GUI 主线程约束 |
| `acceptance` | `normal` / `invalid_feedback` / `status_lost` / `no_feedback` / `observation_points` / `excluded` |
| `target_files` | 每项 `path` + `role`（primary / shared_consumer / review / read_only）；共享文件必须有 `owner_note` |
| `derived_from` | 非空 SWR 列表 |

### 确认与失败

- 只有明确的反馈端点可作为 `confirmation_source`；无 correlation ID 时禁止声明“按请求 ID 匹配成功”。
- 乐观同步（如 `AC_RES_SYNC_TEMP_VALUE`）与超时消息（如 `AC_RES_UPDATE_TEMP_VALUE`）都不是确认，不得进入 acceptance。
- 未冻结的超时值（1 s / 2 s）不得写入默认验收；`ProtocolProxy.cpp` 缺失时标 `unresolved`。
- 字段级无效（`0x1F`）与整链路丢失（全 0xFF 帧）必须分开：前者保持上一有效读数，后者才走断连呈现。
- 无反馈时保持最后确认值，不得臆造失败提示；`GetIsRelease` 等未定义内部开关不写入契约。

## 与 registry / IF-INDEX 的关系

1. IF-03 在 registry 顶层新增 `ui_business_contract_ref`：`{path, schema, sha256}`，由生成器机械写入并冻结摘要。
2. 禁止手改 registry 或把契约语义复制进 registry；registry 只做引用与摘要。
3. IF-INDEX 增加独立的 `## UI 业务契约索引` 小节，列出契约路径、schema、状态、模块、端点、绑定与所属 IF-MOD；不得修改 §1.2 接口动作表或 public API 统计。
4. public API 统计不包含 UI 内部消息；`CAcControl::SwitchTempValue` 等 private 符号不得出现在 public API 计数中。

## 校验清单

1. JSON 可解析；端点 ID、绑定 ID 唯一。
2. 所有绑定的端点引用可解析；`command_feedback` 必须有 request/command/feedback/display。
3. 每个端点的 `defined_in` 路径存在且行号可定位。
4. private 符号只出现在 `implementation_evidence` / `validation.private_symbols_excluded_from_public_api`。
5. 每个端点/绑定 `derived_from` 非空；未知项进入 `upstream_gaps`。
6. `scope.public_api_impact == none`，`changed_interface_count` 与 IF-INDEX §1.1 一致。
7. IF-03 生成的 `ui_business_contract_ref.sha256` 与文件字节一致。
8. 产品头文件/实现未被本阶段修改；registry 未被手改。

## 禁止事项

- 把 private 函数改成 public，或为 UI 接入新增占位 API。
- 用乐观同步/超时消息冒充 MCU 确认；用请求 ID 匹配不存在的 correlation。
- 臆造超时值、失败 UX、发送频率或重发次数。
- 把内部消息计入 public API 统计或 IF-INDEX §1.2。
- 手改 registry 制造通过；复制业务语义到 registry。
- 修改产品 C/C++ 头文件/实现、MCU、驱动或板端配置。
