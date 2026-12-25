# index-format — IF-INDEX 结构与 derived_from 闸门

> 渲染来源：§1.1/§1.2/§2 由 `if_index_aggregate.py` 从落盘 IF-MOD md（单一事实源）机械聚合（§1.2 表头用中文「接口名称（函数名）」与 IF-MOD 一致，可被 `_parse_api_table_rows` 解析，使 IF-INDEX ↔ IF-MOD 对账、消除 P1 warning）；§1.3 接口拓扑由 AI 编写。聚合区禁止手改。

## IF-INDEX 结构（按 sw-if-index.md.tpl 渲染，从零构建）
```
§1.1 基线引用统计 — 从 contract.modules 计算（retain N / evolve M / new K）
§1.2 接口动作表 — 列：api_name / module_id / interface_action / derived_from(contract_id → SWR-XXXX) / signature
     derived_from 列必须列出「contract 接口 ID → 上游 primary_swrs」追溯链；不得为空
     占位：| api_name | MOD-NNN | evolve | DSC.api_id=SWR-XXXX → SWR-XXXX | <module>_init(...) |
§1.3 接口拓扑图 — 从 contract.cross_module_contract.dependencies 生成 Mermaid
§2 模块接口索引 — 按五层分组：
    retain → "接口定义见基线 {路径}"
    evolve/new → 链接 IF-MOD 文件 + 接口数
```

## §1.2 derived_from 列硬约束
每行 derived_from 必须非空，格式为「`contract.api_id` → `SWR-XXXX`」（上游 SWR-ID，子类型不限），禁止仅写 SWR 而缺 contract 接口 ID（追溯链断裂闸门）。由 if_index_check.py 校验：
- 必须含「接口动作表」节标题
- 表格每行 derived_from 列非空且含「SWR-」与「→」
- derived_from 列禁止仅写 SWR 而缺 contract.api_id

**例外（仅 `interface_action=retain`）**：纯基线 carry-over 的 retain 行，本 spec 的 SRS 中确无对应 SWR（接口原样沿袭基线、未因本次变更被需求覆盖），允许改引基线 IF 作为证据，形式为
`基线保留（<基线 IF 路径> IF-APIxxx）`（如 `API708 → 基线保留（[...SW-IF-2026-001-IF-MOD017.md](...) IF-API034）`）
或 `[SW-IF-...](...)（基线 IF，无独立 SWR 追溯）`。判据：该行 `interface_action=retain` 且 derived_from 文本含「基线」或「SW-IF」。
非 retain（evolve/new）行不适用本例外，仍必须满足上面的「SWR-」+「→」+ contract.api_id 三项硬约束。

## IF-INDEX 动作口径
- §1.2 使用接口级 interface_action（retain/evolve/new）
- §2 使用模块级 module_action

## UI 业务契约索引（存在 `sw-ui-business-contract-*.json` 时）

在既有 §1/§2 之后追加独立小节 `## 3. UI 业务契约索引 / UI Business Contract Index`，只做索引，不参与机械聚合：

- 列：契约文件 / schema / 状态 / 提供-消费模块 / 端点 ID / 绑定 ID / 所属 IF-MOD。
- 必须注明 public API 统计不变（模块数、module_action 分布、变更接口数），UI 内部消息与 private 符号不计入。
- 不修改 §1.2 接口动作表；不手写 registry 摘要；registry 的 `ui_business_contract_ref` 由 IF-03 生成。
- 契约规则见 `rules/ui-business-contract.md`。

## 用途边界
- sw-arch-framework-preview.md：审查模块清单/module_action/负载
- sw-arch-mapping-review.md：审查需求映射
- mod-swr-mapping.json：冻结契约与机器校验输入
