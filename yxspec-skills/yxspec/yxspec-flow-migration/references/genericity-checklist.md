# Genericity checklist（迁移后通用性自查）

> 2026-09-03 从 yxspec-init 归位轮的全量审计（5 镜头）方法论化：这些维度在迁移时自查一遍，
> 后续平台审计就不会再爆出同类问题。在步骤 7（验证 target）随 fixture 验证一起执行，
> 结果写入 `static-validation.md` 的通用性小节。全部只读检查。
>
> **定位边界（与 faithful-first 的关系）**：本清单只做**盘点与标注**，不授权行为变更。
> 把 hardcoded 常量升级为 config 可调、重构覆盖语义，都属于 refinement——须在设计检查点
> 或迁移后由用户批准，与本清单的「如实标注」分开。承载层无语义修正（如多副本收敛为
> 单一常量源）除外，它属于首轮白名单的路径绑定类适配。

## 1. 专名分层扫描

对 target 全包（SKILL.md / scripts / templates / rules / prompts / contracts）扫项目专名词表
（客户名 / 产品型号 / 项目 slug / 芯片平台等，取 `project_binding_tokens` 同源词表，可加扩展词），
按层归档命中并判定：

| 层 | 判定 |
|---|---|
| 控制面（SKILL.md / adapted scripts / templates / rules） | 必须零真实命中；byte-identical 登记的脚本/数据除外（见下行） |
| 顶层 prompts/*.md、manifest 中 transformation: byte-identical 条目 | 允许 source 事实残留，须逐条注明豁免依据（与 validator `_project_binding_exempt` 同口径；validator 机械扫描已预剥离 64-hex 字面——见 lessons-2026-09 §8，本条的 hex 注意事项仅约束人工 grep 自查） |

注：不要在 target 文件内缩写 hash 前缀（如 `fc254a3e…`）——非 64 位长度的 hex 字面不被 validator 预剥离，短 hash 里的 token 子串仍会硬判。

## 2. 行为常量三态盘点

盘点控制面里的全部数值/行为常量（上限、并发、重试次数、超时、分类白名单、扩展名集合等），
每个标注三态之一并**如实登记**（不要求首轮变更）：

```text
config-tunable   # workspace config 可覆盖（config → CLI 实参 → 代码缺省 三级取值链）
fallback-only    # 有包内缺省回退、行为可预期退化，但不可 config 接管
hardcoded        # 写死且不可调 —— source faithful 语义约束为合法；调度调优类标注后
                 # 作为 refinement 候选提交用户拍板（如 init_buckets 三级链即事后批准的 refinement）
```

同一常量在文档/argparse/函数签名出现**多副本**的，收敛到单一常量源（多副本=0）——
这是承载层修正，首轮允许。

## 3. 项目覆盖语义：按键合并，禁整文件替换

凡实现「项目配置覆盖框架默认」的加载逻辑（yaml/json 规则、patterns、normalize、词表），
覆盖粒度必须是**按键合并**（项目某键非空才覆盖该键），禁止 `if pdata: data = pdata` 式
整文件替换——后者会让 patterns-only 的项目文件意外清空框架的其它规则
（实证：init xref_scan 的 patterns-only 覆盖丢失版本尾缀剥离）。
空列表/空 dict 的显式清空语义要单独定义并测试。此条属**行为正确性**（防真缺陷），
迁移中发现即按 Failure policy 报告，不在首轮静默修复。

## 4. 隐式假设排查

> 处置路径同 §3：违规项如实标注为 finding，修法属 refinement 候选（用户拍板）或承载类白名单适配；不在首轮静默修复。

- **cwd 依赖**：脚本不得假设 cwd==workspace_root；从业务路径锚点（如 `project/inputs/...`
  下的已知文件）向上推导 workspace，或显式入参。静默降级（如 knowledge index 缺失返回空）
  必须可观测（输出 `knowledge_loaded=false` 之类的标记）。
- **静默丢弃**：分类/白名单不命中时（如文件格式 unknown）不得无声跳过——须在产物或输出里
  显式声明该边界（计数、skipped 清单或 SKILL.md 边界声明）。
- **死常量与双源**：grep 确认每个路径/格式常量只有一处定义；同名异格式的路径拆成显式双 kind。

## 5. 完成条件

以上各项在 `static-validation.md` 的 `## Genericity` 小节（validator 结构检查项）逐项给出结论：
**达标 / 豁免注明 / 修复（指经用户批准并登记后的修复）**；与 validator 终审一起构成
「迁移完成」的证据。后续平台接管时只需改 workspace config，不改包内代码。
