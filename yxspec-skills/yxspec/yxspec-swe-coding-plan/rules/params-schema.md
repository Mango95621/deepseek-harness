# params 契约切片 schema（swe-coding-plan-prepare·下沉知识）

> params 契约切片字段 schema + 步骤 3/5 命名约定（按实际机制，非文档照抄）。

## `project/traceability/spawn/{module_id}.params.json` 字段（9 字段：8 必填 + 1 optional）

| 字段 | 类型 | required | 说明 |
|------|------|----------|------|
| `module_id` | string | ✔ | 形如 MOD-NNN |
| `swrs_primary_ids` | array<str> | ✔ | 主属 SWR，可空 |
| `dependency_contract` | array | ✔ | 依赖契约 |
| `cross_module_api_contract` | array | ✔ | 跨模块 API（仅 allowed 权限） |
| `msgbus_contract` | array | ✔ | 消息总线契约 |
| `dsc_contract` | array | ✔ | DSC 契约 |
| `shared_type_contract` | array | ✔ | 共享类型契约 |
| `id_contract` | array | ✔ | ID 契约 |
| `protocol_doc_candidates` | array | ✘(key 必须存在) | 协议文档候选，值可空 |

> 必填 8 项 key 必须存在（值可空）；optional 1 项 key 必须存在。
> 校验由 `yxspec_swe_check_params_schema` 执行（独占工具）。

params 另含 worker/assemble-plan 消费的元字段（非 schema 必填）：
`module_name` / `baseline_action` / `module_type` / `layer` / `swrs_coimpl[]` / `assembly_hint` /
`known_overrides[]`。

## 模块表头（步骤 3 候选表展示）

```
模块ID | 模块名 | 类型 | action | SWR primary | co-impl | upstream
MOD-<id> | <module_name> | mixed | new | 33 | 3 | 7
```

字段约定：模块 ID 占位符 `MOD-<id>`；模块名占位 `<module_name>`（按 */tl_* 命名）；
SWR ID 用 `SWR-FUN-<id>`；unresolved ID 用 `U-<id>`。禁止示例中出现具象数字编号。

## 文件名 slug 约定

- `{nnn}` = module_id 三位数字（MOD-004 → 004）
- plan 产物文件名一律用**小写 slug**：`coding-plan-mod-{nnn}.md` / `repo-interfaces-mod-{nnn}.json`
- `project/traceability/spawn/{module_id}.params.json` / `.decision.json` 保持 module_id **原样大写**（脚本硬约定，不走 slug）
- 与下游 `yxspec_swe_resolution_dialog` canonical 命名一致

## plan frontmatter 格式

`coding-plan-mod-{nnn}.md` 头部必须用 `---` 分隔的 YAML frontmatter（markdown 标准）。
任何其他格式（如 `# 标题 + ```yaml`）视为违规，下游 reader 严格按 `---` 判定。

## INDEX schema

`coding-plan-index.md` schema=`coding-plan-index/v2`，状态中心。模块行字段：
`module_id` / `module_name` / `type` / `baseline_action_arch` / `baseline_action_actual` /
`arch_anchor` / `plan_file` / `status` / `notes` 等。status 枚举见 spawn 阶段 references。
