# api-boundary — SW-IF 边界与编码规则参照

## 模块范围（§1.4.A）
仅处理 `module_action ∈ {evolve, new}` 的模块。retain 不生成新 IF-MOD，INDEX 引用基线路径。
模块范围、module_action、primary SWR、依赖、资源约束均来自 sw-arch-if-contract.json。**禁止重新判断模块归属，禁止修改 mod-swr-mapping.json 或 SW-ARCH 的 module_action。**

## SW-IF 边界（§1.4.A.1）
SW-IF 只描述**当前模块对外提供的 public API**。禁止写入：
- 当前模块内部函数或内部实现步骤
- 当前模块调用其他模块的 API
- 为每条 SWR 凑出的占位接口

SWR 只作为 public API 的追溯来源。若某条 SWR 由模块内部逻辑实现、或只影响调用其他模块的方式 → 记 `public_api_impact=none`，不得生成 IF-MOD 接口。

## 工程编码规则参照（IF 阶段前向对齐）
IF 阶段（编排器 + IF Worker）参照 **编码规则** skill（工程编码规则文档）。IF-MOD 模板与自检按 编码规则 §1 类型约定 + §6 API 规范 + §7 禁止事项的硬约束设计，使接口契约 SWE.4 plan/do/verify 可直接合规消费。

**参照边界**：IF 阶段只描述模块对外 public API，不落码；编码规则 §3 模块框架 / §4 日志 / §5 消息总线与 DSC / §2 utils 内部细节不在 IF 阶段落地。IF 阶段引用 §1/§6/§7 中**与 public API 契约直接相关**的维度（命名/类型/错误码基址/头文件路径/函数原型风格），以引用 skill 本体为准，不抄录条文（避免章节死链）。

**契约呼应**：本声明与 编码规则 §概述调用契约表双向同步。
