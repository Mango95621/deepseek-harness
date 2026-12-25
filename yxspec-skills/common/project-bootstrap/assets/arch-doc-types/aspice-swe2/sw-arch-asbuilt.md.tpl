<!--
  sw-arch-asbuilt.md.tpl —— 代码反推架构文档模板（doc-type: aspice-swe2-asbuilt）
  位置：project-bootstrap/assets/arch-doc-types/aspice-swe2/sw-arch-asbuilt.md.tpl

  使用规则（三层标记，纪律与 project-bootstrap Phase 2 一致）：
    双花括号占位符              运行期填充 → 生成成品时全部删除，收尾计数归零
    GUIDE 注释                  挖掘提示 → 生成成品时全部删除，收尾注释计数归零
    VARIANT 条件围栏（成对 BEGIN/END）
                               Phase 1C 按 chapter-plan 机械剪裁（删未命中块与未命中条件章），
                               剪裁后按剩余章节重排编号；残留计数必须为 0（yxspec_bootstrap_check_structure 校验）
    MACHINE 机器段围栏          scan/merge 可原地重渲染（代码基线更新后只刷机器段，人工段不动）

  本头部使用说明块属 BOOTSTRAP 注释：Phase 1C 剪裁产出实例模板时随本块整体删除，不进入实例与成品。

  本模板侧别无关：MPU / MCU 差异全部经条件围栏剪裁体现，模板正文不出现"MPU/MCU"字样。
-->
# {{DOC_ID}} — 软件架构文档（As-Built 代码反推版）

**文档编号:** {{DOC_ID}}
**项目名称:** {{PROJECT_NAME}}
**版本:** V1.0 | **日期:** {{DATE}} | **ASPICE:** SWE.2
**父文档:** 无（代码反推）｜**事实基线** = 代码 `{{CODE_PATH}}` @ `{{CODE_COMMIT}}`（{{CODE_BRANCH}}）
**配套:** 机制画像 `{{PROFILE_PATH}}`（V{{PROFILE_VER}}，{{PROFILE_DATE}}）｜架构约束 `{{ARCH_CONSTRAINTS_PATH}}`
**状态:** Draft

---

## 变更历史

| 版本 | 日期 | 作者 | 变更描述 |
|------|------|------|----------|
| V1.0 | {{DATE}} | code-to-arch-agent | 反推建档：{{N_MODULES}} 模块 / {{N_REGISTRIES}} 注册表，事实基线 {{CODE_COMMIT_SHORT}}；画像 V{{PROFILE_VER}} |

<!-- GUIDE: 代码基线变更后的重推必须在变更历史留痕（commit 前后值 + 重探范围），与画像版本联动。 -->

---

## 1. 目的与范围

本文档是 `{{PROJECT_NAME}}` {{SIDE_LABEL}}侧代码的**实然架构**（as-built）记录：描述代码当前事实，不描述目标设计。
反推方法：以机制画像为唯一事实源，scan 脚本机械抽取结构数据，worker 仅做职责归纳与叙述。

- **适用范围**：`{{SRC_ROOT}}`（{{N_FILES_C}} 个 `.c` / {{N_FILES_H}} 个 `.h`，{{N_LINES}} 行）；排除域见 §2 边界统计。
- **与正向架构文档的关系**：{{FORWARD_DOC_RELATION}} <!-- GUIDE: 有正向 sw-arch 文档时写"互引不合并：本文=实然基线，彼=需求分配"；无则写"本工程无正向架构文档，本文即首份架构基线" -->
- **核心原则**：① 事实可复现（每个数字/宏/路径可 grep）② 否定性断言附实跑证据（附录A）③ 探测不到写待确认（附录B），禁止脑补。

### 1.1 引用文件

| # | 文件 | 角色 |
|---|------|------|
| 1 | {{PROFILE_PATH}} | 事实来源（机制画像 V{{PROFILE_VER}}） |
| 2 | {{ARCH_CONSTRAINTS_PATH}} | 架构约束权威（§{{CITE}}引用不复制） |
| 3 | {{SRS_DOC_RELATION}} | <!-- GUIDE: rtm_mode 三态在此声明：SRS 路径 / PRD 路径 / "无需求源，§RTM 用能力矩阵" -->

---

## 2. 架构概述

**执行模型**：{{EXEC_MODEL_SUMMARY}} <!-- GUIDE: 一句话形态判定，取画像 §一-1/2 结论，如"单进程3任务+显式注册表"或"裸机超级循环+11张编译期注册表" -->

<!-- MACHINE:boundary-stats BEGIN -->
| 边界归类 | 目录数 | .c | .h | 行数 | 说明 |
|----------|-------:|---:|---:|-----:|------|
| 自研业务 | {{...}} | | | | 建档模块，§modules 逐条 |
| 平台机制 | {{...}} | | | | kernel/注册表/装配，§assembly 承载 |
| 厂商 SDK | {{...}} | | | | **引用不建档**（证据：版权头/工程清单） |
| 未编译死代码 | {{...}} | | | | 在仓不在编（证据：工程文件计数） |
| **合计** | | | | | 与 §modules 表合计一致 |
<!-- MACHINE:boundary-stats END -->

---

## 3. 分层架构

<!-- MACHINE:layer-model BEGIN -->
| 层 | 名称 | 源码目录 | 职责 | 模块数 |
|----|------|----------|------|-------|
{{LAYER_TABLE_ROWS}}

```mermaid
graph TD
{{LAYER_MERMAID}}
```
<!-- MACHINE:layer-model END -->
<!-- GUIDE: 层模型由 scan 产出，不硬编码（范本：s7 §2 源码目录映射表）；职责一句话人工复核。 -->

### 3.1 依赖方向反证

<!-- GUIDE: 对"上层不得反向依赖下层"给出 grep 反证（命中=0 的实跑命令与结果），登记附录A。 -->

---

## 4. 架构特性

| 特性 | 描述 | 代码证据（文件:行号） |
|------|------|----------------------|
<!-- GUIDE: ≥4 行（实时性/可靠性/低功耗/可移植…按项目实况取）；**每行证据列强制**，抽查 grep 可复现。范本：s7 §4 代码证据列。 -->

---

## 5. 装配与启动链

<!-- VARIANT(assembly=registry-macro) BEGIN -->
### 5.1 中央注册表清单

| # | 注册表 | 路径 | 宏族 | 条目数 | 生成物 | 展开点 |
|---|--------|------|------|-------:|--------|--------|
{{REGISTRY_TABLE_ROWS}}

### 5.2 启动链

```text
{{BOOT_CHAIN}}   <!-- GUIDE: 入口→逐级 init，每级带 文件:行号；范本：双侧画像 §四 装配链 -->
```
<!-- VARIANT(assembly=registry-macro) END -->

<!-- VARIANT(assembly=self-reg-order) BEGIN -->
### 5.1 装配入口与序列
<!-- GUIDE: 范本 bdw §5.1：装配宏/注册函数/两段式序列表 + 顺序约束规则表。 -->
<!-- VARIANT(assembly=self-reg-order) END -->

<!-- VARIANT(assembly=init-chain) BEGIN -->
### 5.1 初始化链步序表
<!-- GUIDE: 范本 s7 §5.1.2：步序/调用/所属模块/职责 四列表 + 顺序约束 R1~Rn。 -->
<!-- VARIANT(assembly=init-chain) END -->

<!-- VARIANT(assembly=none) BEGIN -->
### 5.1 无框架装配说明
<!-- GUIDE: playbook 形态C：边界退化为目录/链接边界；本节降级为构建链接说明并互引 §build-trim。 -->
<!-- VARIANT(assembly=none) END -->

---

## 6. 并发调度与通信

<!-- VARIANT(scheduling=task-msgqueue) BEGIN -->
### 6.1 任务与调度
| 任务 ID | init 序列 | 消息数 | 证据 |
|---------|-----------|-------:|------|

### 6.2 消息清单（注册表机械提取）
| 消息 ID | 宿主任务 | 处理函数 | 证据 |
|---------|----------|----------|------|

### 6.3 投递调用点
<!-- GUIDE: API 名+调用点计数（如 OS_PostMsg ×12）；业务/框架内部分开计。 -->
<!-- VARIANT(scheduling=task-msgqueue) END -->

<!-- VARIANT(scheduling=superloop-isr) BEGIN -->
### 6.1 主循环与入口
<!-- GUIDE: for(;;) 各入口职责+行号；范本：MCU 画像 §一-1 / §四。 -->
### 6.2 中断服务与临界区
<!-- GUIDE: ISR 清单（向量/绑定外设）+ 临界区实现（关中断宏）；业务循环与错误死等分开计。 -->
<!-- VARIANT(scheduling=superloop-isr) END -->

<!-- VARIANT(scheduling=rtos-threads) BEGIN -->
### 6.1 线程模型
<!-- GUIDE: 线程/栈/优先级表（范本 s7 §10.1）；与 §resource 线程表同源单份。 -->
<!-- VARIANT(scheduling=rtos-threads) END -->

<!-- GUIDE: ipc=none 时：6.2/6.3 删除并在附录A留反证（如 subscribe grep=0），本章标题降级为"调度"。 -->

---

## 7. 模块清单

<!-- MACHINE:module-catalog BEGIN -->
| 模块 | 层 | 源码目录 | 规模(c/h/行) | 对外头文件 | 注册表锚点 | 边界归类 | 追溯单元 | 职责(一句) |
|------|----|----------|--------------|------------|------------|----------|----------|------------|
{{MODULE_TABLE_ROWS}}
<!-- MACHINE:module-catalog END -->
<!-- GUIDE: 考古视角列语义，禁止出现"父需求/已实现/待执行"等正向排产列。边界归类 ∈ {自研业务,平台机制,厂商SDK,未编译}，与 boundary-rules-arch 单点一致。 -->

---

## 8. 跨模块契约

### 8.1 层间依赖矩阵

| 调用方层 | 被调用层 | 依赖类型 | 说明 |
|----------|----------|----------|------|

<!-- VARIANT(ipc=task-msgqueue|msg-bus|event-subscribe|pubsub-crossproc) BEGIN -->
### 8.2 消息/调用契约表

| ID | 发布/调用方 | 订阅/被调方 | 载荷/接口 | 说明 | 证据 |
|----|-------------|-------------|-----------|------|------|
<!-- GUIDE: **从注册表机械提取**（范本 x1 §7.3 的形态，但数据源是本项目的注册表而非映射 JSON）；跨模块直调（_if.h 互调）另行小节。 -->
<!-- VARIANT(ipc=task-msgqueue|msg-bus|event-subscribe|pubsub-crossproc) END -->

<!-- VARIANT(has_data_sharing) BEGIN -->
### 8.3 数据共享契约

| 数据项 | 写方 | 读方 | 权威源 | 证据 |
|--------|------|------|--------|------|
<!-- GUIDE: 范本 bdw/x1 §7.4 DSC 表；tbxs15 对应物=PP 参数池跨任务读写。 -->
<!-- VARIANT(has_data_sharing) END -->

---

## 9. 数据与持久化
<!-- VARIANT(has_persistence) BEGIN -->
### 9.1 参数/记录注册表解析
| 分区/类 | 条目数 | 注册表 | 读写 API 族 | 落盘位置 | 证据 |
|---------|-------:|--------|-------------|----------|------|

### 9.2 分区与落盘语义
<!-- GUIDE: 分区地址/延时写语义/备份属性（范本 bdw §5.3 位域规范 + MCU 画像 Flash PP 区）。条目数必须 grep 复现。 -->
<!-- VARIANT(has_persistence) END -->

---

## 10. 对外接口视图
<!-- VARIANT(has_external_ifaces) BEGIN -->
### 10.1 通道端点表
| 通道 | 端点 | 承载参数 | 编译门控 | 归属域 | 证据 |
|------|------|----------|----------|--------|------|
<!-- GUIDE: 范本：MPU 画像 §8.2（五通道端点表）；内部核间通道不列，其对端见 §cross-chip。 -->

### 10.2 协议命令字锚点
| 协议/对端 | 命令码定义文件 | 条目数 | 挂接模块 | 证据 |
|-----------|----------------|-------:|----------|------|
<!-- GUIDE: 范本 bdw §6"协议锚点"列的模块挂接形态；计数 grep 复现并登记附录A。 -->
<!-- VARIANT(has_external_ifaces) END -->

---

## 11. 跨芯片接口契约
<!-- VARIANT(has_cross_chip_link) BEGIN -->
### 11.1 物理通道与帧格式
<!-- GUIDE: 引脚/波特率/帧头/校验逐字节表（范本：MCU 画像 §5.2 帧格式表）。 -->

### 11.2 命令码表与握手线
| 值域 | 方向 | 主题 | 证据 |
|------|------|------|------|

### 11.3 对端互引与对称性核对
- 对端文档：`{{PEER_DOC}}` §{{PEER_SECTION}}（{{PEER_SIDE}} 侧）
- **对称性核对门**：帧头/波特率/命令码总数与对端逐项一致；不一致 → 停步上报，禁止单侧定稿。
<!-- VARIANT(has_cross_chip_link) END -->

---

## 12. 独立镜像 / Boot
<!-- VARIANT(secondary=with-source) BEGIN -->
<!-- GUIDE: 范本 x1 §6.4：镜像定义表/上电决策状态机/Flash 分区表/跨镜像需求归属 四件套。 -->
<!-- VARIANT(secondary=with-source) END -->
<!-- VARIANT(secondary=external-blob) BEGIN -->
### 12.1 外部镜像事实清单
| 项 | 值 | 证据 |
|----|----|------|
| 镜像文件 | {{...}} | 构建钩子引用行 |
| 运行地址/大小 | {{...}} | 链接脚本/驱动头 |
| 合并机制 | {{...}} | 构建钩子命令行 |

> **源码不在本仓**，内部逻辑不可考；相关行为以"可观察契约"（跳转条件/标志区/合并参数）为限，未知项登记附录B 待确认。
<!-- VARIANT(secondary=external-blob) END -->

---

## 13. 状态机
<!-- VARIANT(has_explicit_fsm) BEGIN -->
### 13.x {{FSM_NAME}}
| 状态 | 进入条件 | 退出条件 | 证据 |
|------|----------|----------|------|

```mermaid
stateDiagram-v2
{{FSM_MERMAID}}
```
<!-- GUIDE: 每机一小节；状态数与代码枚举一致（范本 s7 §9）。tbxs15 素材：收帧状态机/电源流程/链路管理。 -->
<!-- VARIANT(has_explicit_fsm) END -->

---

## 14. 资源分配
<!-- VARIANT(resource=rtos-threads) BEGIN -->
| 资源 | 分配对象 | 预算 | 证据 |
|------|----------|------|------|
<!-- VARIANT(resource=rtos-threads) END -->
<!-- VARIANT(resource=superloop-isr) BEGIN -->
### 14.1 Flash / RAM 静态布局
| 区段 | 起址 | 大小 | 内容 | 证据 |
|------|------|------|------|------|
<!-- GUIDE: 地址与链接脚本+驱动头三方交叉（范本 MCU 画像 §四 表）。 -->
<!-- VARIANT(resource=superloop-isr) END -->
<!-- GUIDE: resource=fold 时本章删除，§2 统计注记留痕。 -->

---

## 15. 构建与裁剪

<!-- MACHINE:build-trim BEGIN -->
| 项 | 值 | 证据 |
|----|----|------|
| 构建入口 | {{...}} | |
| 工程/链接边界 | {{...}} | 在编文件计数 |
| 特性开关 | {{N_SWITCHES}} 个（on={{...}} / off={{...}}） | 开关文件:行 |
| 质量门 | {{...}} | |
<!-- MACHINE:build-trim END -->
<!-- GUIDE: 死开关（无读者）逐个注记；未编译目录附工程文件计数证据。 -->

---

## 16. 架构约束引用

| 条款 | 主题 | 强制级 | 出处 |
|------|------|--------|------|
{{CONSTRAINT_CLAUSE_ROWS}}
<!-- GUIDE: 只列表不复制正文；出处= arch-constraints(-mcu).md 章节号。正文若有出入，以约束文档为准并在此登记差异。 -->

---

## 17. 追溯矩阵 / 能力矩阵
<!-- VARIANT(rtm=srs-backlink) BEGIN -->
| 模块 | 关联 SRS 条目 | 方向核对 |
|------|----------------|----------|
<!-- GUIDE: 模块→SWR 回链 + 抽查反向（SRS 条目→模块）双向一致性；不一致登记附录B。 -->
<!-- VARIANT(rtm=srs-backlink) END -->
<!-- VARIANT(rtm=prd-domain) BEGIN -->
| 需求域 | 需求 ID 范围 | 架构模块 |
|---------|--------------|----------|
<!-- GUIDE: 范本 s7 §13 功能域聚合表。 -->
<!-- VARIANT(rtm=prd-domain) END -->
<!-- VARIANT(rtm=capability-matrix) BEGIN -->
| 能力域 | 模块 | 说明 |
|---------|------|------|
<!-- GUIDE: 无需求源时的纯 as-built 能力矩阵；每模块至少归属一行（覆盖率 100%）。 -->
<!-- VARIANT(rtm=capability-matrix) END -->

---

## 附录A 反证 grep 留痕

| # | 断言 | grep 命令 | 实跑结果 | 裁定 |
|---|------|-----------|----------|------|
<!-- GUIDE: 所有否定性断言（"无 X"/"不存在 Y"）必须在本表留痕；范本：MCU 画像 §六。 -->

## 附录B 未探明与待确认

| # | 项 | 状态 | 待查方式 |
|---|----|------|----------|
<!-- GUIDE: 从画像 §七/§八 继承 + 本次新增；禁止编造。 -->

## 附录C 文档自检（交付门）

- [ ] 章节与 chapter-plan 一致（无多章/漏章；N/A 章有留痕）
- [ ] `grep -c '{{'` = 0 且 `grep -c '<!-- ' ` = 0
- [ ] 关键数字三处一致：本文档 ↔ 机制画像 ↔ 架构约束（模块数/注册表条目/开关数/命令码数）
- [ ] 跨芯片章对称性核对通过（若适用）
- [ ] 机器段重渲染幂等（同 commit 重跑 scan 输出同 sha256）
