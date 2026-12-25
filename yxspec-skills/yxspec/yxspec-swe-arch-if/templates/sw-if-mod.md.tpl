# {{MOD_NAME}} 模块接口定义

**文件编号：** {{SPEC_ID}}-IF-MOD{{MOD_SEQ}}
**模块ID：** MOD-{{MOD_SEQ}}
**模块名称：** {{MOD_NAME}}
**所属层级：** <!-- AI_FILL: APP / SRV / HAL / DRV / BSP -->
**头文件：** <!-- AI_FILL: 头文件路径，相对 source_root（以 features//common//al//srv/ 等顶层目录起始），严禁含 project/source/app_src/ 前缀；如 srv/api/core_msg.h 或 features/tsp/tsp_mqtt/tsp_mqtt_if.h -->
**源码目录：** <!-- AI_FILL: 模块源码目录，相对 source_root，如 features/xxx/ -->
**模块描述：** <!-- AI_FILL: 模块功能概述 -->
**生成者 (generated_by)：** <!-- AI_FILL: yxspec-swe-arch-if (Agent Worker 生成) / sw-if-template (模板化生成) -->
**接口动作 (interface_action)：** <!-- AI_FILL: retain / evolve / new / none（delta=none 时填 none） -->
**public API 变化 (public_api_delta)：** <!-- AI_FILL: none / changed -->
**父架构文档：** [SW-ARCH-{{SPEC_ID}}](../sw-arch-{{spec_id}}.md)
**接口索引：** [{{SPEC_ID}}-IF-INDEX](./sw-if-{{spec_id}}-index.md)
**契约注册表：** [SW-CONTRACT-REGISTRY-{{SPEC_ID}}](../sw-contract-registry-{{spec_id}}.json)
**日期：** {{DATETIME:YYYY-MM-DD HH:mm:ss}}
**状态：** Draft

---

## 接口契约约定 / Interface Contract Conventions

> 本模块接口契约遵循工程编码规则手册（`编码规则` skill）。IF 阶段只引用 §1 类型约定 + §6 API 规范 + §7 禁止事项中与 public API 直接相关的维度，以**章节引用**形式标注，不抄录条文。

| 维度 | 约束 | 编码规则 引用 |
|------|------|-------------------|
| 头文件位置 | `features/<x>/<x>_if.h` 或 `common/<x>/<x>_if.h` 等，以模块顶层目录起始，严禁含 `project/source/app_src/` 前缀或绝对路径 | §6 头文件模板 + §1 分层 |
| 函数命名 | `<module>_<action>(...)` 形式，如 `mqtt_publish` | §6 命名约定 |
| 类型约定 | 参数与返回值使用 `INT32U` / `INT32S` / `BOOLEAN` 等项目类型，禁止直接用 C 原生类型 | §1 类型约定 |
| 错误码基址 | `0x8000 + <模块编号>` 左移 16 位，模块编号取自 `module_id_def.h` / `app_module_id_def.h` | §6 错误码基址 |
| 函数原型风格 | Doxygen 三段式注释（`@brief` / `@param[in]` / `@return` / `@retval`） | §6 头文件模板 |
| 禁止占位 API | 禁止 `*_api` / `*_api_N` / `const void *request` | §7 禁止事项 + swe-arch-if §A.1 SW-IF 边界 |

---

## 接口列表

| 接口名称（函数名） | 接口描述 | interface_action | derived_from |
|------------------|----------|------------------|--------------|
| <!-- AI_FILL: 函数名，如 msg_bus_register_handler --> | <!-- AI_FILL: 功能描述 --> | <!-- retain / evolve / new --> | <!-- AI_FILL: SWR-ID --> |

<!-- AI_FILL: 根据实际接口数量继续扩展 -->

---

## 接口定义

### <!-- AI_FILL: 函数名，如 msg_bus_register_handler -->: <!-- AI_FILL: 接口功能描述 -->

**函数原型：**

```c
<!-- AI_FILL: 完整函数原型，如：
int32_t msg_bus_register_handler(uint16_t msg_id, msg_handler_fn handler);
-->
```

**参数说明：**

| 参数名 | 类型 | 方向 | 取值范围 | 说明 |
|--------|------|------|----------|------|
| <!-- AI_FILL: param1 --> | <!-- AI_FILL: 数据类型 --> | IN | <!-- AI_FILL: 有效取值范围 --> | <!-- AI_FILL: 参数用途 --> |
| <!-- AI_FILL: param2 --> | <!-- AI_FILL: 数据类型 --> | IN/OUT | <!-- AI_FILL: 有效取值范围 --> | <!-- AI_FILL: 参数用途 --> |

**返回值：**

| 返回值 | 含义 |
|--------|------|
| 0 (E_OK) | <!-- AI_FILL: 成功描述 --> |
| -1 (E_NOT_OK) | <!-- AI_FILL: 失败描述 --> |

**调用约束：** <!-- AI_FILL: 任务级/中断级 | 可重入/不可重入 | 前置条件（如：须在模块初始化后调用） -->

**接口动作：** interface_action: <!-- AI_FILL: retain / evolve / new -->

**追溯：** derived_from: <!-- AI_FILL: SW-SRS 需求 ID -->

---

### <!-- AI_FILL: 函数名 -->: <!-- AI_FILL: 接口功能描述 -->

**函数原型：**

```c
<!-- AI_FILL: 完整函数原型 -->
```

**参数说明：**

| 参数名 | 类型 | 方向 | 取值范围 | 说明 |
|--------|------|------|----------|------|
| <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |

**返回值：**

| 返回值 | 含义 |
|--------|------|
| <!-- AI_FILL --> | <!-- AI_FILL --> |

**调用约束：** <!-- AI_FILL -->

**接口动作：** interface_action: <!-- AI_FILL: retain / evolve / new -->

**追溯：** derived_from: <!-- AI_FILL: SW-SRS 需求 ID -->

<!-- AI_FILL: 继续按相同格式添加本模块更多接口 -->
