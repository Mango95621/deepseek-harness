# plan-schema — sw-if-plan.json schema 与硬规则

每个 evolve/new 模块必填：
- `module_id` / `module_name` / `module_action`
- `primary_swrs`
- `existing_public_apis[]`：来自 contract/source headers/baseline IF 的真实对外接口证据
- `public_api_delta`：`none` / `changed`
- `public_api_decisions[]`
  - `decision`：`retain` / `evolve` / `new`（接口级动作）
  - `api_name`
  - `reason`
  - `derived_from`
  - `no_existing_api_reason`（仅 decision=new 必填）
- `non_public_swr_coverage[]`
  - `swr_id`
  - `public_api_impact`：`none`
  - `reason`
- `shared_type_candidates[]`（元素为 object；schema 与 `yxspec_swe_scan_arch`（`variant: 'arch-if'`）的 `_collect_plan_candidates` 对齐）
  - `type_name`（必填，如 `bms_info_t`）。**格式约束（ISSUE-12，sw-if-plan-validate 强校验）**：
    必须是 C 标识符（`^[A-Za-z_][A-Za-z0-9_]*$`，推荐以 `_t` 结尾）；禁止中文、括号
    注记与长描述（如 `tl_config_para_t（暂定名，…长描述…）`）——解释性内容放
    `category`/`derived_from`/备注字段，非法 type_name 会流入 shared-types-classify
    成为超长类型名并连锁导致 validate missing
  - `category`（可选）
  - `derived_from`（可选）
  - 正例：`"type_name": "ft_param_id_table_t"`
  - 反例：`"type_name": "FT_* 参数类型 ID 表扩展（授权码/…）"` ← 拒绝
- `retain_refs[]`

## 硬规则
- 禁止使用 `generated_from_primary_swrs`
- 禁止每条 `primary_swrs` 生成一个 API
- `reuse` 只可作为证据字段（如 `reuse_source`），不得进入当前模块 IF-MOD API 列表
- 内部实现只写入 `non_public_swr_coverage[]`，不得进入当前模块 IF-MOD API 列表

## evolve/new 模块 public API 无变化
允许 `public_api_decisions=[]` 并标 `public_api_delta: none`。这类模块可不生成新 IF-MOD，或只生成说明型 IF-MOD；**不得生成占位 API**。

## 解析优先级（禁止章节号耦合）
1. sw-arch-if-contract.json
2. SW-ARCH Markdown 的 yxspec:block:* / yxspec:table:* 语义锚点
3. 标题关键字 fallback
章节序号（§3.2、§6 等）只可出现在人读说明，不得作为机器解析契约。
