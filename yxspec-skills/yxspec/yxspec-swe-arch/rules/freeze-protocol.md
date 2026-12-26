# freeze-protocol — 冻结点交互协议

## 冻结点行为
- LLM 在用户回复确认（含「确认/OK/通过/可以/都通过」等笼统词或留空）后，立即盖章 `freeze_status: confirmed`，**不再要求用户逐项产出关键词**。
- 用户实际修改意见可在 swe_arch 阶段审查能力中提出（review 命令兜底审查 4 个 confirmed_scope + cross_module_contract，后者由 contract skill 单独冻结）。

## 整体 vs 单项
- 整体：`确认` / `OK` / `都通过` / `可以` / 留空 → 立即 freeze。
- 单项示例：`模块清单：MOD-005 改名 xxx` / `SWR 映射：SWR-FUN-0042 移到 MOD-007` / `C2：MOD-003 改为否` → 改写 preview 后再确认。

## 冻结 scope（4 项，写入 confirmed_scope）
- module_catalog
- module_action
- swr_primary_mapping
- quality_decisions

## freeze YAML 形态（由 `yxspec_swe_arch_freeze_stamp { kind: 'mapping', ... }` 写入）
```yaml
freeze_status: confirmed
confirmed_at: YYYY-MM-DD HH:mm:ss
confirmed_scope:
  - module_catalog
  - module_action
  - swr_primary_mapping
  - quality_decisions
```

## confirmed_at 捕获（缺陷修正）
原流程 confirmed_at 只写文件未捕获到 shell 变量，任务 10.4 引用 `$CONFIRMED_AT` 时丢失。改由 `yxspec_swe_arch_freeze_stamp` 写入 preview 的同时回显到 stdout，编排器直接捕获（与 preview 写入值同源同一次）。

## 用途边界
- sw-arch-framework-preview.md：审查模块清单/module_action/负载分布
- sw-arch-mapping-review.md：审查"识别到哪些需求、映射到哪些模块"
- mod-swr-mapping.json：冻结契约与机器校验输入
