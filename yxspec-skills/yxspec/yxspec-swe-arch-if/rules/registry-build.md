# registry-build — sw-contract-registry 聚合与收尾 UF

## registry 聚合内容（§1.4.E）
`sw-contract-registry-{spec}.json` 是 SWE.2/SWE.3 对 SWE.4 的正式机器契约注册表，IF-INDEX/IF-MOD/sw-shared-types 定版后生成。聚合：
- `module_catalog`：来自 sw-arch-if-contract.json，并用 sw-arch-modules.json 补充 module_type / arch_anchor_line / assembly_hint
- `swr_ownership`：来自冻结 mod-swr-mapping.json
- `dependency_contract` / `dsc_contract` / `resource_contract`：来自 SW-ARCH 语义表与 sw-arch-if-contract.json
- `interface_contract`：来自 IF-INDEX + IF-MOD，附 API 质量分级
- `shared_type_contract`：来自 sw-shared-types.md
- `ui_business_contract_ref`（可选）：UI 业务契约的 path/schema/sha256/spec_id/status/frozen/validation_status；只在契约存在时登记，不复制端点/绑定语义
- `module_catalog[*].ui_consumption_eligibility`（可选）：契约声明的模块逐项消费资格（eligible/blocked）、绑定/端点、pending_source_endpoints、block_reasons；未声明模块不写该字段

顶层输出固定为当前真实布局的 `project/specs/sw-arch/sw-contract-registry-{spec}.json`（有 track 时才在 track 子目录）。禁止因技能默认路径另生成第二份权威 registry。

## validation 三项（零阻塞·IF-B11）
1. module_catalog 对账：module_catalog ⊆ mapping.module_catalog ⊆ contract.modules（集合相等）
2. DSC 完整性：dsc_contract[] 非空；与 SW-ARCH yxspec:table:dsc 行数一致
3. API 白名单：allowed 类接口总数 == IF-INDEX interface_action ∈ {retain,evolve,new} 行数（白名单不漏放）

任一缺 → 标 validation.status=partial + UF(`registry_validation_partial`) + continue（下游 plan Gate Check 会拦）。
- module_catalog/mapping.module_catalog/contract.modules 集合不一致 → partial + UF
- dsc_contract[] 不得因 contract 空 dsc=[] 而丢失 SW-ARCH 的 yxspec:table:dsc
- IF-MOD 占位式 API 必须标 provider_only / needs_review，不得进 allowed 白名单

## UI 业务契约校验（独立第四组，不改三项语义）

存在 `sw-ui-business-contract-*.json`（或 registry 已登记 ref）时，生成器登记 `ui_business_contract_ref`，校验器执行：

1. 摘要/身份：path、schema、spec_id、sha256 与契约文件一致；契约 status=frozen/approved 且 ref.frozen=true；旧摘要（源漂移）→ 全 UI 模块 blocked。
2. 模块解析：契约 modules 与 endpoints 的 provider/consumer/co_* module_id 必须存在于 registry.module_catalog；未知模块 → blocked。
3. 端点解析：HMI 消息的 name_constant/payload_field/accessors 与 `defined_in` 源码一致；IPC 的 interface 方法在头文件可解析，registration/subscription/handler 文件存在；designed_new/pending_source 允许尚无头文件，记 pending_source_endpoints，不判失败。
4. 绑定闭合：binding 的 request/command/feedback/display/state endpoint 必须解析；command_feedback 必须有 feedback_endpoint 且 `is_confirmation_source=true`；implementation_only/unresolved 端点不得进入验收绑定；缺反馈/悬空引用 → 相关模块 blocked。
5. public API 边界：UI 端点不得声明 api_id（public_api 类型除外）；`scope.public_api_impact=none`；契约 changed_interface_count 必须等于 IF-INDEX 本次变更接口数；allowed API 计数只来自 IF-INDEX 动作行，内部消息/IPC 回调不得进入白名单。
6. 回链：owner_if_mod 与 IF-INDEX 必须引用契约文件名；registry 的 `ui_consumption_eligibility` 必须与复算一致。

UI 失败时 `validation.ui_business_contract.status=fail`、`ui_validation_status=fail`、相关模块 blocked，校验器 rc=1；不受影响模块可保持 eligible。**不得把 UI 失败并入/改写成三项的 partial 或 pass，也不得为了让下游通过而把 blocked 改成 eligible。** 无 UI 契约时 `status=not_configured`，既有三项与 rc 语义不变。

## 通过标准
validation.status ∈ {pass, pass_with_override, partial}（partial = 三项校验有缺，下游 plan Gate Check 拦截，IF-B11）

## 收尾 UF 桶（§8.1，零阻塞产物）
| 桶 | 含义 | 来源点 | 处置 |
|----|------|--------|------|
| auto_passed | 自动 retry / strip 前缀后通过 | IF-B4 retry 通过 / IF-B8 路径修复 / IF-B9 去前缀 | task row notes，不进 UF |
| skipped_with_diag | 模块降级/接口降级/路径无效 | IF-B4 if_mod_status=failed / IF-B5 self_check 仍 fail+delta=none / IF-B6 evolve 缺 baseline / IF-B8 路径无效 / IF-B9 header_path_invalid→provider_only | project/traceability/spawn/uf-if-<bn>.json + UF 候选 |
| failed_items | retry 上限耗尽后 partial/unresolved | IF-B2 plan_validation=partial / IF-B3 三区不等 / IF-B9 derived_from=unresolved→provider_only / IF-B10 ig_persistent_fail / IF-B11 validation.status=partial | 产物 JSON + UF 候选 |
| uf_candidates | UF 命令清单 | skipped_with_diag + failed_items 根因在上游者 | 经上游反馈流程生成 UF create |

UF 类别清单：`worker_spawn_failed` / `worker_self_check_fail` / `retain_evolve_baseline_missing` / `brief_path_invalid` / `header_path_source_root_prefix` / `traceability_broken` / `shared_types_zone_mismatch` / `sw_if_plan_validate_persistent_fail` / `ig_persistent_fail` / `registry_validation_partial` / `unexpected_scan_rc`，UI 业务契约侧：`ui_business_contract_invalid`（端点/绑定/回链/模块解析失败，相关模块 blocked）/ `ui_business_contract_drift`（sha256 或端点定义漂移，受影响 handoff/plan 标 stale）/ `ui_public_api_count_mismatch`（内部消息混入 public API 计数），以及 UIUE 侧：`uiue_api_source_missing`（源工程/配置缺失，UIUE 模块降级冻结契约）/ `uiue_api_facts_invalid`（事实包校验失败）/ `uiue_plan_fact_mismatch`（UIUE 决议与事实不符，重派后仍败）/ `uiue_api_facts_drift`（源已变化未重提取）/ `uiue_baseline_conflict`（基线 API 与 UIUE 事实语义冲突，待人工裁决）。

## UI 业务契约与 UIUE 旁路的关系

UI 业务契约（`sw-ui-business-contract-*.json`）登记 HMI 消息/IPC 回调的请求-反馈语义，由 registry 的 `ui_business_contract_ref` 关联，服务 coding-plan 的页面接入；它不增加 public API 白名单。UIUE 旁路契约是外部 UIUE 接口事实包的冻结与决议对账，二者独立文件、独立门禁，不得互相替代或合并摘要。

## UIUE 旁路契约（不改 registry）

UIUE 接口事实不写入 `sw-contract-registry-*.json`（该文件由宿主工具 `yxspec_swe_scan_arch { variant: 'arch-if', command: 'contract-registry-build', ... }` 生成，不增字段）。UIUE 侧契约独立落盘为 `project/specs/sw-arch/<track>/sw-uiue-api-contract-<spec>.json`（schema `uiue-api-contract/v1`：事实路径、`facts_tree_sha256`、`validation.status`、`bindings`、消费规则），决议对账结果在 `project/inputs/extracted/swe-arch/<track>/uiue-plan-check.json`。下游 swe-coding-plan 的 UIUE 模块闸门读取这两份文件（见 coding-plan UIUE 专项）。
- 契约 `validation.status != pass` → UIUE 模块规划 block；`facts_tree_sha256` 与当前源摘要不一致（`yxspec_swe_uiue_api_extract { check: '<facts>' }` rc=3）→ block 并要求重跑 arch-if if-plan 步。
