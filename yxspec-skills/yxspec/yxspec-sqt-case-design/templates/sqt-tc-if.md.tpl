---
spec_id: "sqt-tc-if-{{spec_id}}"
title: "系统合格性测试用例 - 接口测试（IF）"
version: "{{VERSION}}"
date: "{{DATETIME:YYYY-MM-DD HH:mm:ss}}"
status: "draft"
aspice_process: "SYS.5 BP3"
category: "IF"
derived_from:
  - "sqt-tr-if-{{spec_id}} 接口需求"
  - "sys-arch-{{spec_id}} 接口定义"
  - "sqt-tp-{{spec_id}} §4.2 三分法"
  - "sqt-tp-{{spec_id}} §5.2.3 接口需求层级映射"
  - "sqt-tp-{{spec_id}} §6.2 需求类别×方法映射（协议一致性/信号完整性）"
  - "sqt-tp-{{spec_id}} §6.3 协议一致性测试方法论（PCT）"
  - "协议规范文档（MQTT/BLE/SIF/CAN 等）"
  - "step_capability.md（Gherkin Step 唯一来源）"
format: "Gherkin-BDD / 2-Layer-Model / 4-Tag"
automation_stack: "Python + Behave"
---

<!--
AI 填充硬规则（IF 专属 - 协议一致性测试）：
1. **接口需求（IF）领域 TC 末位至少 1 条外设协议层字段断言**（字段范围 / 字段枚举 / raw_hex 非空）；Step 数不设硬上限，五步法 / IF-穿透六步法按业务时序自然展开
2. **协议一致性 TC 标准五步法**（强制）：
   - Given 前置 → When 显式 send cmd → Then 链路确认 → When 显式 wait msg_type → Then 解析通过 + 至少 1 条字段断言
3. **严格契约原则**：feature 文本 = scenario 与 DUT 的契约。框架（step 库 / MCP）不得自行补发 cmd、抬 timeout、重试
4. **silent-pass 防护**：任何"等待 X 上报"必须至少追加 1 条断言：原始报文非空 或 字段在协议范围内 或 字段枚举命中
5. **ASR / DUT 内部调试日志禁止当做 PASS 判定证据（主证据、辅助证据皆禁，硬禁止）**，只允许外设协议层证据（raw_hex / 字段范围 / 外设 logs API / DUT 上行字段 / DUT 状态迁移 / DUT 回包）；严禁以"ASR 日志出现某关键词/正则匹配"作判据（含设备稳态不打印或臆造的关键词，如 `firmware.*ok|boot.*done`）。详见 controller「阶段专属约束 19」。
6. **协议方向矩阵**：上行（DUT → 外部）→ wait_msg / logs 比对；下行（外部 → DUT）→ 推送后断言 DUT 行为变更
7. **cmd_id 矩阵完备性**：协议族逐 cmd_id 生成一条 TC（即使最终标 known-fail / manual），完备性以协议规范的合法 cmd_id 列表为基线
8. **负向用例隔离**：错误密钥 / 畸形帧 / 越界值禁止与正向断言混在同一 Scenario，必须硬隔离 step（BLE 强制断开重连 / 继电器复位）
9. **字段断言使用业务单位（%、V、A、°），不写 raw byte；字段名用业务名（soc/voltage/latitude），不用内部路径（bms_data.soc）**
10. Gherkin 顶部 4 类标签强制齐全：@REQ-* + @P0|@P1|@P2|@P3 + @smoke|@regression|@full + @automated|@manual
11. Given/When/Then/And 每一步必须直接取自 step_capability.md 中已定义的 step 表达式
    - **参数槽填充规则**：
      - 自由文本槽（如 `{frame_hex}`）：填充必须符合规则 22（协议报文完整性）
      - 枚举槽（如 `{msg_type}`）：仅允许协议文档定义的枚举值
      - 数值槽（如 `{timeout:d}`）：必须是具体数值，禁止使用 "N" / "X" 等占位符
12. 测试目标无对应 step → **保留承载 intent 的原始 Then 断言 step**，标 @untested-by-design + 其上方加 Gherkin 注释 `# capability_gap: <说明>`；**严禁删除原始断言或用 `Then Step capability_gap:` / `Then Step 此TC标记为` 顶替真实断言**（叙述伪 step 仅作 Scenario 末尾可选标记行）
13. 每条 TC 必须包含结构化 **判定准则**（PASS 条件 + FAIL 条件），量化阈值直接引用 Then 步骤

13-A. **标题行必填（强制）**：每条 TC 的 `#### TC-IF-{FD}-{SEQ:3}: <标题文字>` 标题行**冒号 + 标题文字必填**，标题文字须与该 TC Meta 表「标题」字段逐字一致，**禁止**写成裸编号 `#### TC-IF-MQTT-001`（缺冒号/标题），**禁止**冒号后残留 `<!-- AI_FILL -->` 注释或留空，**禁止**只把标题填进 Meta 表而 `####` 行省略。正例：`#### TC-IF-MQTT-001: 0x0A00 查询设备能力值协议一致性`。

13-B. **占位符大小写约定（全 sqt-tc 模板通用）**：`{{spec_id}}` = 小写文档编号形态（文件名/frontmatter）；`{{SPEC_ID}}` = Meta「用例ID」/ `@REQ-*` 标签前缀占位符（取值与 `{{spec_id}}` 同源同值，不做大小写转换；前缀投影关系权威见 `常量权威 §0.7`「TC-ID 投影关系」）。生成时两处必须取自同一 spec_id 值（Gate 0 读 project/config/yxspec.json）。

22. **协议报文完整性原则**（IF 领域强制）：
    - **完整性要求**：所有协议报文参数必须是**完整、可执行、可追溯**的，禁止使用省略号（...）、占位符（XX）或语义简写
    - **通用规范**：
      - **二进制协议**（hex 字符串，如 SIF/CAN/Modbus）：必须包含完整字节序列（协议头 + 数据域 + 校验位 + 帧尾）
      - **JSON/XML 协议**（如 MQTT payload）：必须包含完整 JSON 对象或 XML 文档，所有必填字段非空
      - **文本协议**（如 HTTP/NMEA）：必须包含完整的请求/响应行（包含所有必需参数和终止符）
    - **可执行性**：报文可直接用于 MCP 注入或协议工具解析，无需运行时补全、计算或推断
    - **可追溯性**：测试失败时，可从用例文档直接看出注入的完整报文，无需查阅外部文档
    - **正确示例**：
      - 二进制（SIF）：`When 通过 SIF 注入报文 "11 01 02 55 30 31 32 33 34 35 36 37 38 8C AA"` （完整 14 字节含 CRC）
      - 二进制（CAN）：`When 发送 CAN 报文 ID=0x18FF1027 data="01 23 45 67 89 AB CD EF"` （完整 8 字节数据域）
      - JSON（MQTT）：`When 发送 MQTT 消息 payload={"cmd":"lock","timestamp":1609459200,"session_id":"abc123"}` （完整 JSON）
    - **错误示例**：
      - ❌ `"11 01 02 55 30 ... AA"` （省略号）
      - ❌ `ID=0x18FF1027 data="01 23 ... EF"` （数据域省略）
      - ❌ `{"cmd":"lock",...}` （省略字段）
    - **例外情况**：
      - 报文长度 > 100 字节/字符时，允许换行展示（保持完整性）或引用外部数据文件（如 `文件="test_data/mqtt_payload_001.json"`）
      - 参数化数据驱动：允许使用 `<参数槽>`，但 Examples 表中每行必须填充完整值
    - **报文来源优先级**：协议文档原文示例 > 实际设备抓包（需验证格式）> 报文构造器生成
    - **自检项**（Worker 必须执行）：
      - [S1] 无省略符号（... / XX / <待填>）
      - [S2] 长度/格式匹配协议定义
      - [S3] 校验位存在（二进制协议，如 CRC/Checksum）
      - [S4] 终止符存在（如协议要求，如帧尾 0xAA / \r\n / </msg>）
      - [S5] 必填字段完整（协议头 / JSON 必填键 / HTTP 必需参数）

---

**AI 断言规范（强制 - Then 步骤编写规则）**

14. **禁止模糊断言词汇**：Then 步骤禁止使用以下模糊词汇（无法自动化验证）：
    - ❌ "有效值" / "正常" / "合理" / "适当" / "应成功" / "功能正常" / "符合预期" / "差不多" / "一段时间"
    - ❌ "上报字段 X 应为非零有效值" → 无法判定"有效"的标准
    - ❌ "上报应成功或无响应可接受" → 断言永远为真，无测试价值

15. **8 种标准断言类型及 Gherkin 模板**（Then 步骤必须从以下类型中选择）：

    | 断言类型 | Gherkin 模板 | 示例 | 适用场景 |
    |----------|--------------|------|----------|
    | **值相等** | `字段 "{field}" 应等于 "{value}"` | `字段 "result_code" 应等于 "0x00"` | 精确匹配（状态码/枚举值） |
    | **值范围** | `字段 "{field}" 应在 {min} 到 {max} 之间` | `字段 "battery_soc" 应在 0 到 100 之间` | 连续值（电量/电压/温度） |
    | **正则匹配** | `字段 "{field}" 应匹配正则 "{pattern}"` | `字段 "vin" 应匹配正则 "^[A-Z0-9]{17}$"` | 格式校验（VIN/ICCID/MAC） |
    | **类型检查** | `字段 "{field}" 应为 {type} 类型` | `字段 "timestamp" 应为 int64 类型` | 数据类型验证 |
    | **存在性** | `报文应包含字段 "{field}"` | `报文应包含字段 "vehicle_status"` | 必填字段检查 |
    | **位操作** | `字段 "{field}" 第 {bit} 位应为 {value}` | `字段 "vehicle_status" 第 0 位应为 1` | 标志位/位掩码 |
    | **状态变化** | `{entity} 应从状态 "{old}" 变为 "{new}"` | `设备应从状态 "撤防" 变为 "设防"` | 状态机验证（强制，见规则 17） |
    | **时序约束** | `{action} 应在 {timeout} 毫秒内完成` | `DUT 上行响应应在 5000 毫秒内完成` | 超时/性能验证 |

16. **位操作断言强制前置状态复位**（针对规则 15.6）：
    - 如 Then 步骤使用位操作断言（如 `字段 "vehicle_status" 第 0 位应为 1`），必须在 Background 或 Given 中显式声明**初始状态复位**
    - ✅ 正确示例：
      ```gherkin
      Background:
        Given Mock设备状态已重置为: | 设防 | false | 电门 | false |

      Scenario: 验证 0x0A02 设防指令
        When Mock云平台向DUT下发MQTT消息，cmd_id为"0x0A02"
        Then 字段 "vehicle_status" 第 0 位应为 1  # 有前置复位，可验证状态变化
      ```
    - ❌ 错误示例（缺少前置复位）：
      ```gherkin
      Scenario: 验证 0x0A02 设防指令
        Given 设备在线  # 初始状态不明确
        When Mock云平台向DUT下发MQTT消息，cmd_id为"0x0A02"
        Then 字段 "vehicle_status" 第 0 位应为 1  # 无法判断是指令生效还是状态未变
      ```

17. **状态变化断言强制要求**（针对规则 15.7）：
    - 涉及状态机的用例，Then 步骤**必须使用状态变化断言**，禁止仅验证最终状态
    - ✅ 正确：`设备应从状态 "撤防" 变为 "设防"`（体现变化）
    - ❌ 错误：`设备状态应为 "设防"`（无法判断是状态变化还是状态未变）

18. **集成/状态机场景 Background 与状态观测规范**：
    - **Background 必须包含**：
      - Mock 设备初始化：`Given Mock TSP云平台已启动，监听端口 1883`
      - DUT 连接状态：`And DUT 已完成 MQTT 登录，client_id 为 "XXX"，连接状态为 "CONNECTED"`
      - Mock 设备订阅：`And Mock云平台订阅 Topic "/v1/dn/XXX"，QoS 为 1`
      - **状态复位**：`And Mock设备状态已重置为: | 设防 | false | 电门 | false |`（强制）
    - **Given 必须包含状态配置**：`Given Mock设备状态配置为: | 设防 | <initial_guard> |`
    - **Then 必须包含状态变化观测**：`And Mock云平台观察到 DUT 的内部状态变化：设备状态由 "IDLE" 转为 "EXECUTING"`
    - **禁止使用仅结果断言**：不得仅验证"上报内容正确"，必须暴露 Mock 设备观测到的中间状态

19. **QoS=0 特殊处理规则**（MQTT QoS=0 无 ACK 保证）：
    - QoS=0 指令拆分为**两类测试**，不得混合：
      - **类型 A：协议格式验证**（条件断言）：
        ```gherkin
        Scenario: QoS=0 指令 0xXXXX 的协议格式验证
          When Mock云平台向 DUT 下发 MQTT 消息，cmd_id 为 "0xXXXX"，QoS 为 0
          Then 如果 DUT 在 5000 毫秒内返回上行响应，则验证：
            And 字段 "result_code" 应等于 "0x00"
            And 字段 "msg_id" 应等于 "0x8XXX"
          # 如果无响应，测试 PASS（符合 QoS=0 语义）
        ```
      - **类型 B：响应率统计**（非阻塞，生成统计报告）：
        ```gherkin
        @manual @needs-onsite-verify
        Scenario: QoS=0 指令 0xXXXX 的响应率统计（100 次重复测试）
          When 重复执行 100 次：Mock云平台向 DUT 下发 MQTT 消息，cmd_id 为 "0xXXXX"，QoS 为 0
          Then 统计响应成功次数，生成报告：
            | 总次数 | 成功次数 | 响应率 | 告警阈值 |
            | 100    | XX       | XX%    | < 80%    |
          # 响应率低于告警阈值时标记为 WARNING，不阻塞发布
        ```
    - **禁止使用宽松断言**：❌ `上报应成功或无响应可接受` → 此断言永远为真，无测试价值

19-A. **协议单元/字段级断言（可选，无独立分层）**：协议格式/字段解析类断言并入对应 cmd_id 的五步法 TC（末位字段断言已由 silent-pass 覆盖），不再单设纯 Stub 解析层；端到端业务全链路场景归 FUNC 领域（SQT-TC §5.x），IF 不重复生成。
-->

# 系统合格性测试用例 - 接口测试（IF）

## 1. 文档信息

| 字段 | 值 |
|------|-----|
| 文档编号 | sqt-tc-if-{{spec_id}} |
| 版本 | {{VERSION}} |
| 日期 | {{DATETIME:YYYY-MM-DD HH:mm:ss}} |
| 状态 | draft |
| ASPICE 过程 | SYS.5 BP3 |
| 测试类别 | 接口测试（IF） |
| 上游追溯 | sqt-tr-if-{{spec_id}} IF / sys-arch-{{spec_id}} 接口定义 / sqt-tp-{{spec_id}} / 协议规范 |
| 用例格式 | Gherkin BDD（两层数据模型 Meta+Logic + 4 类标签） |
| 自动化技术栈 | Python + Behave |
| 测试方法 | 协议一致性（PCT）+ 信号完整性 + 通信鲁棒性 |
| 组织结构 | 按协议类型分节（§5.1 MQTT / §5.2 BLE / §5.3 SIF / ...） |

## 2. 变更履历

| 版本 | 日期 | 作者 | 变更说明 |
|------|------|------|----------|
| 0.1 | {{DATETIME:YYYY-MM-DD HH:mm:ss}} | | 初始版本 |

## 3. 测试用例范围与目标

### 3.1 目的

本文档**直接基于客户原始协议文档**（或通过协议解析 skill 提取的协议元数据）和测试策略方案（SQT-TP §7.4 接口测试策略 + §6.3 协议一致性测试方法论），采用 Gherkin BDD 语法生成接口测试用例，覆盖协议一致性、信号完整性和通信鲁棒性。

**输入源说明**：
- **主输入源**：协议解析 skill 的 references 目录（项目协议解析能力 references 目录（`*-parser/references/*.md`，路径以当轮输入源清单注入为准），含 cmd_id 列表 / 帧格式 / 字段定义 / topic 映射的设计期权威目录，强制消费）
- **辅助输入源（备用/降级）**：客户原始协议文档（`project/inputs/parsed/` 解析结果），仅当对应 `*-parser/references/*.md` 缺失时降级使用
- **追溯关系**：SQT-TR IF 需求仅用于 Meta 层的 verifies 字段，不作为用例生成的输入源（**含禁止读 SQT-TR §3.4 内嵌 cmd_id 表当数据源**）
- **覆盖基线**：测试用例数量以**协议文档中定义的合法 cmd_id 总数**为准（而非 SQT-TR IF 需求条数）

### 3.2 两层数据模型（Meta + Logic）

```
+-----------------------------------------------------+
|                  元数据层 (Meta)                     |
|  TC 元数据字段集（完整 14 字段以 §5 各协议 Meta 表 / |
|  sqt-tc-if.md.tpl 为唯一权威，此处不枚举）|
+-----------------------------------------------------+
|                  逻辑层 (Logic)                      |
|  Gherkin BDD：顶部 4 类标签 + Feature / Background /  |
|  Scenario Outline + Examples（参数化承载数据）                      |
|  硬规则：协议一致性 TC 末位强制外设协议层字段断言；   |
|  Step 数不设硬上限；标准五步法（显式 send → 链路确认 →  |
|  显式 wait → 解析 → 字段断言 + raw_hex）             |
+-----------------------------------------------------+
```

### 3.3 接口测试范围

> 下表协议行为**常见协议类型的示例骨架**，生成时按项目实际 `*-parser/references/` 协议集增删行；「如 0xXXXX 指令集」等 hex 区间均为示例语气，实际以 references 的 cmd_id 全集为准（FD 全集权威见 `常量权威 §0.3`）。

| 协议类型 | 输入来源 | 生成规则 | 编号格式 |
|----------|----------|----------|----------|
| MQTT | 客户原始协议文档（MQTT 协议规范）中的 cmd_id 列表（如 0x0Axx 指令集） | 逐 cmd_id 生成 TC（协议一致性 + 正常/异常通信） | {{SPEC_ID}}-TC-IF-MQTT-{SEQ:3} |
| BLE | 客户原始协议文档（BLE 组网协议）中的 cmd_id 列表（如 0x30Fx/0x31Fx 指令集） | 逐 cmd_id 生成 TC（协议一致性 + 鉴权/控车） | {{SPEC_ID}}-TC-IF-BLE-{SEQ:3} |
| SIF | 客户原始协议文档（SIF 一线通协议）中的 cmd_id 列表（如 0x01/0x3A 指令集，含 BMS 通信） | 逐 cmd_id 生成 TC（协议一致性 + 周期上报 + BMS 通信） | {{SPEC_ID}}-TC-IF-SIF-{SEQ:3} |
| CAN | 客户原始协议文档（CAN 协议/DBC 文件）+ SYS-ARCH 接口定义 | 信号完整性 + 总线 off/错误帧/超时 | {{SPEC_ID}}-TC-IF-CAN-{SEQ:3} |
| RS485/UART | 客户原始协议文档（串口协议）中的帧格式和命令集 | 按协议类型动态扩展 | {{SPEC_ID}}-TC-IF-{FD}-{SEQ:3} |
| HTTP/HTTPS | 客户原始协议文档（HTTP API 接口规范）中的 endpoint 列表 | REST API 接口一致性测试 | {{SPEC_ID}}-TC-IF-{FD}-{SEQ:3} |
| 其他 | 客户原始协议文档或 SYS-ARCH 接口定义（降级） | 按协议类型动态扩展 | {{SPEC_ID}}-TC-IF-{FD}-{SEQ:3} |

> FD 短码规则（含 IF 协议 FD 全集 `MQTT/BLE/CAN/SIF/RS485/1WIRE/UART/ETH`）见 `常量权威 §0.3`（全链权威）；本节仅承载 TC-IF 编号格式 `TC-IF-{FD}-{SEQ:3}` 与本地约束（按 FD 独立计数）。

### 3.4 协议报文完整性检查清单（Worker 自检）

Worker 在生成每条 IF 测试用例后，必须执行以下自检：

| 检查项 | 检查方法 | PASS 条件 | FAIL 处理 |
|--------|---------|----------|----------|
| **S1: 无省略符号** | 正则扫描 Logic 层所有报文参数 | 无 `\.\.\.` / `XX` / `<待填>` 等模式 | 回退重新生成完整报文 |
| **S2: 格式匹配** | 验证报文格式符合协议类型 | 二进制（hex 合法）/ JSON（可解析）/ 文本（编码正确） | 查找协议文档补全 |
| **S3: 校验位存在** | 检查校验位（如协议要求） | CRC/Checksum/XOR 存在且非全 0/全 F | 使用校验算法生成 |
| **S4: 终止符存在** | 检查终止符（如协议要求） | 帧尾（0xAA）/ 换行符（\r\n）/ 闭合标签（</msg>） | 补充协议终止符 |
| **S5: 必填字段完整** | 检查协议必填部分 | 协议头/cmd_id/JSON 必填键/HTTP 必需参数完整 | 修正或补充缺失字段 |

**协议类型适配**：

| 协议类型 | S1 | S2 | S3 | S4 | S5 |
|---------|----|----|----|----|-----|
| **二进制**（SIF/CAN/Modbus） | 无省略号 | hex 长度匹配 | CRC 存在 | 帧尾存在（如 0xAA） | cmd_id + length 正确 |
| **JSON**（MQTT payload） | 无省略字段 | JSON 可解析 | N/A（或 signature） | N/A | 必填键非空（cmd/timestamp） |
| **文本**（HTTP/NMEA） | 无省略参数 | 编码 UTF-8 | N/A（或 checksum） | 终止符存在（\r\n） | 必需参数完整 |

**自检失败处理流程**：
```
IF 用例自检失败：
  ├─ S1/S2/S4 失败 → 标注 WARNING，尝试从协议文档补全
  ├─ S3 失败（校验缺失）→ 查找协议文档校验算法，手工构造
  └─ 无法补全 → 标注 capability_gap: <原因>，输出 TODO 注释
```

**报文完整性正例 / 反例**：完整合法帧的 ✅ 正例（SIF/CAN/MQTT 三类）与残缺帧的 ❌ 反例（省略号/占位符/缺字段）统一见顶部「AI 填充硬规则 22 · 协议报文完整性原则」的「正确示例 / 错误示例」，此处不重复。

> ⚠️ **反例禁止照抄**：规则 22 的 ❌ 帧仅用于说明"何为非法报文"，**严禁**将任何 ❌ 帧字符串复制进 TC 正文 / Worker 中间产物 / 分文件 / 主文件。下游分文件存储与主文件汇编**只允许字节级搬运 Worker 已生成的完整帧**，不得在重渲染时退化成省略号形态。编排器 Step 8.5 报文完整性门控会对产物中的此类残缺帧判 S1/P0 block 并强制阶段 `blocked`。

### 3.5 协议类型汇总

| 协议类型 | FD | TR数 | TC数 | cmd_id 数 | TC用例优先级P0/P1/P2/P3 | 自动化率 |
|----------|-----|------|------|-----------|-----------------|----------|
| MQTT | MQTT | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |
| BLE | BLE | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |
| SIF | SIF | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |
| CAN | CAN | <!-- AI_FILL --> | <!-- AI_FILL --> | N/A | <!-- AI_FILL --> | <!-- AI_FILL --> |
| **合计** | — | **<!-- AI_FILL -->** | **<!-- AI_FILL -->** | **<!-- AI_FILL -->** | **<!-- AI_FILL -->** | **<!-- AI_FILL -->** |

### 3.6 参考文档

| 文档类别 | 文档位置 | 说明 |
|----------|----------|------|
| **协议解析 Skill references（主输入源）** | 项目协议解析能力 references 目录（`*-parser/references/*.md`，路径以当轮输入源清单注入为准） | 设计期协议权威目录：cmd_id 列表 / 帧格式 / 字段定义 / 枚举 / topic 映射；用例设计流程直接消费（强制） |
| 客户原始协议文档（辅助输入源 · 备用） | `project/inputs/parsed/` | 协议规范 Markdown 解析结果；仅当 `*-parser/references/*.md` 缺失时降级使用 |
| 协议解析 Skill（运行期解析器） | 对应 `*-parser` 运行期解析器载体（路径以当轮输入源清单注入为准） | 给定 topic+payload 解析字段的运行期解析器（区别于设计期 references 目录） |
| SQT-TP | `project/specs/sqt-tp/sqt-tp-*.md` | 系统合格性测试策略方案（§7.4 接口测试策略 + §6.3 协议一致性测试方法论） |
| SQT-TR（追溯关系） | `project/specs/sqt-tr/sqt-tr-if-*.md` | 系统合格性测试需求 IF 部分（仅用于 Meta 层 verifies 字段，不作为用例生成输入源） |
| SYS-ARCH（辅助参考） | `project/specs/sys/sys-arch-*.md` | 系统架构设计接口定义（当协议文档缺失时的降级输入源） |
| Step Capability | `project/specs/sqt-tp/step_capability.md` | Gherkin Step 能力契约清单（用例的 Given/When/Then/And 必须从此清单中选取） |

## 4. 通过/失败判定标准（P0/P1/P2/P3 = tc_priority 四档门槛，域边界见 常量权威 §0.12）

> 通过率门槛取值权威见 `常量权威 §0.12.1`；执行率/未解决缺陷/cmd_id 覆盖率行为 TC 文档级扩展指标（cmd_id 完备性基线见 §3.1 输入源说明）。

| 指标 | P0 要求 | P1 要求 | P2 要求 | P3 要求 |
|------|---------|---------|---------|---------|
| 测试用例执行率 | 100% | 100% | ≥ 80% | ≥ 70% |
| 测试通过率 | 100% | ≥ 98% | ≥ 95% | ≥ 90% |
| 未解决缺陷（严重/阻塞） | 0 | 0 | ≤ 2（需豁免） | ≤ 3（需豁免） |
| 协议 cmd_id 覆盖率 | 100%（含 @known-fail） | - | - | - |
| 需求覆盖率 | SQT-TR IF 100% 覆盖 | - | - | - |

## 5. 接口测试用例（TC-IF，按协议类型分节）

> **生成规则**（对齐 SQT-TP §6.3 协议一致性测试方法论）：
> - 协议族逐 cmd_id 生成一条 TC（即使最终标 @known-fail / @manual）
> - 标准五步法：Given 前置 → When 显式 send cmd → Then 链路确认 → When 显式 wait msg_type → Then 解析通过 + 至少 1 条外设协议层字段断言
> - Step 数说明：不设硬上限，末位至少 1 条外设协议层字段断言（字段范围 / 字段枚举 / raw_hex 非空）作为合规底线
> - 负向用例隔离：错误密钥 / 畸形帧 / 越界值必须硬隔离 step（BLE 强制断开重连 / 继电器复位）

### 5.1 TC-IF-MQTT（MQTT 协议一致性）

#### TC-IF-MQTT-001: <!-- AI_FILL: 测试名称（如 0x0A00 登录指令协议一致性） -->

**Meta（元数据层）**

| 字段 | 值 |
|------|-----|
| 用例ID | {{SPEC_ID}}-TC-IF-MQTT-001 |
| 标题 | <!-- AI_FILL --> |
| 需求追溯 | TR-IF-xxx |
| 关联 TC-FUNC | <!-- AI_FILL: {{SPEC_ID}}-TC-FUNC-{FD}-xxx，无关联填 N/A --> |
| 优先级 | <!-- AI_FILL: P0/P1/P2/P3（tc_priority 域，列名锁定为「优先级」是下游统计工具的解析契约（禁止改名），域边界见 常量权威 §0.12） --> |
| 测试方法 | <!-- AI_FILL: 格式「<主>; <辅>」，无辅助填 —。IF 候选：PCT（协议一致性 8 原则）+ ECP（合法/非法帧） / BVA（字段边界）/ FI（错误帧/丢包/乱序/延迟）。例：PCT + ECP; BVA + FI --> |
| 测试层级 | <!-- AI_FILL: 取自关联 TR 的测试层级（枚举权威见 `常量权威 §0.9`，单值或组合；IF 典型 SIL+HIL） --> |
| Step 依赖 | <!-- AI_FILL: step_capability.md 域（如 TL_MQTT） --> |
| 测试观察角色 | <!-- AI_FILL: 观察角色（取值见 `常量权威 §0.18`：black-box-platform / black-box-device-io / gray-box-log / white-box-internal / mixed） --> |
| 主判定证据 | <!-- AI_FILL: 主判定证据（如外设协议层字段 / raw_hex 非空 / 协议解析通过） --> |
| 协议/接口依据 | <!-- AI_FILL: 协议/接口依据（如 MQTT 协议规范 §X.X / BLE 组网协议 §Y.Y / SIF 一线通协议 §Z.Z） --> |
| 环境依赖 | <!-- AI_FILL: Mock/真机模式 + Mock 设备类型，如 Mock模式/Mock-MQTT、真机/真实GPS --> |
| 自动化覆盖等级 | <!-- AI_FILL: full-auto / partial-auto / manual / blocked_by_capability_gap（取值见 `常量权威 §0.17`） --> |
| 能力缺口ID | <!-- AI_FILL: 若存在 capability_gap 则填写 GAP-{DOMAIN}-{SEQ}，否则填 N/A --> |

**Logic（逻辑层）**

```gherkin
@REQ-{{SPEC_ID}}-TR-IF-xxx
@P0
@smoke
@automated
Feature: <!-- AI_FILL: MQTT 协议特性（如 0x0A00 登录指令） -->

  验证 <!-- AI_FILL: TR-IF-xxx / 协议规范 cmd_id 定义 -->

  Background:
    Given <!-- AI_FILL: DUT 在线前置（step_capability.md step，如 设备已上电且 MQTT 连接已建立类受控 step） -->
    And <!-- AI_FILL: 协议版本/会话前置（step_capability.md step；无则删除本行） -->

  Scenario Outline: <!-- AI_FILL: 正常通信场景（协议一致性标准五步法） -->
    Given <!-- AI_FILL: 前置条件（step_capability.md step） -->
    When <!-- AI_FILL: 显式发送下行指令 cmd_id=0xXXXX（step_capability.md action step） -->
    Then 下行指令应发送成功
    When 显式等待上报 msg_type="<!-- AI_FILL -->" 超时 <!-- AI_FILL --> 秒
    Then 等待上报应成功
    Then 上报数据协议解析应通过 msg_type="<!-- AI_FILL -->"
    And <!-- AI_FILL: 字段范围断言（如 status 字段值应在 [0x00, 0x01] 范围内） -->
    And <!-- AI_FILL: 或字段枚举断言（如 result 字段值应为 "success" 或 "failure"） -->
    And <!-- AI_FILL: 或 raw_hex 非空断言（如 上报数据应包含原始报文且长度 >= 10 字节） -->

    # 数据驱动：Examples 列名须与 step 内 <槽> 同名；纯存在性单值 1 行即可，存在可区分边界/等价类/负向取值时 ≥2 行且禁同值；负向变体另起独立 Scenario Outline
    Examples:
      | 参数槽1 | 参数槽2 | 说明 |
      | <!-- AI_FILL: 上提自上方 step 的 <参数槽1> 字面值 --> | <!-- AI_FILL --> | 典型值 |
```

**判定准则：**
- **PASS 条件**：<!-- AI_FILL: 协议一致性 + 字段断言全部满足（如 链路确认成功 且 解析通过 且 字段值在协议范围内） -->
- **FAIL 条件**：<!-- AI_FILL: 链路失败 或 解析失败 或 字段值超出协议范围 -->

---

<!-- AI_FILL: 继续添加 TC-IF-MQTT-002... 逐 cmd_id 生成 -->

### 5.2 TC-IF-BLE（BLE 协议一致性）

#### TC-IF-BLE-001: <!-- AI_FILL: 测试名称（如 0x30F0 鉴权指令协议一致性） -->

**Meta（元数据层）**

| 字段 | 值 |
|------|-----|
| 用例ID | {{SPEC_ID}}-TC-IF-BLE-001 |
| 标题 | <!-- AI_FILL --> |
| 需求追溯 | TR-IF-xxx |
| 关联 TC-FUNC | <!-- AI_FILL: {{SPEC_ID}}-TC-FUNC-{FD}-xxx，无关联填 N/A --> |
| 优先级 | <!-- AI_FILL: P0/P1/P2/P3（tc_priority 域，列名锁定为「优先级」是下游统计工具的解析契约（禁止改名），域边界见 常量权威 §0.12） --> |
| 测试方法 | <!-- AI_FILL: 格式「<主>; <辅>」，无辅助填 —。IF 候选：PCT（协议一致性 8 原则）+ ECP（合法/非法帧） / BVA（字段边界）/ FI（错误帧/丢包/乱序/延迟）。例：PCT + ECP; BVA + FI --> |
| 测试层级 | <!-- AI_FILL: 取自关联 TR 的测试层级（枚举权威见 `常量权威 §0.9`，单值或组合；IF 典型 SIL+HIL） --> |
| Step 依赖 | <!-- AI_FILL: step_capability.md 域（如 BLE） --> |
| 测试观察角色 | <!-- AI_FILL: 观察角色（取值见 `常量权威 §0.18`：black-box-platform / black-box-device-io / gray-box-log / white-box-internal / mixed） --> |
| 主判定证据 | <!-- AI_FILL: 主判定证据（如外设协议层字段 / raw_hex 非空 / 协议解析通过） --> |
| 协议/接口依据 | <!-- AI_FILL: 协议/接口依据（如 MQTT 协议规范 §X.X / BLE 组网协议 §Y.Y / SIF 一线通协议 §Z.Z） --> |
| 环境依赖 | <!-- AI_FILL: Mock/真机模式 + Mock 设备类型，如 Mock模式/Mock-MQTT、真机/真实GPS --> |
| 自动化覆盖等级 | <!-- AI_FILL: full-auto / partial-auto / manual / blocked_by_capability_gap（取值见 `常量权威 §0.17`） --> |
| 能力缺口ID | <!-- AI_FILL: 若存在 capability_gap 则填写 GAP-{DOMAIN}-{SEQ}，否则填 N/A --> |

**Logic（逻辑层）**

```gherkin
@REQ-{{SPEC_ID}}-TR-IF-xxx
@P0
@smoke
@automated
Feature: <!-- AI_FILL: BLE 协议特性（如 某鉴权指令协议一致性） -->
  验证 <!-- AI_FILL: TR-IF-xxx / 协议规范 cmd_id 定义 -->

  Background:
    Given <!-- AI_FILL: BLE 激励源就绪前置（step_capability.md step，如 扫描到 DUT BLE 广播类受控 step） -->
    And <!-- AI_FILL: 鉴权/密钥前置（step_capability.md step；无则删除本行） -->

  Scenario Outline: <!-- AI_FILL: 正常场景（按拓扑选结构：请求-响应双向 → 显式 send + 显式 wait DUT 响应帧；穿透型 → IF-穿透六步法，判据取 stimulus_observation_map 对应行） -->
    Given <!-- AI_FILL: 连接前置（step_capability.md step） -->
    When <!-- AI_FILL: 显式发送请求帧 cmd_id=<cmd_hex>（step_capability.md action step） -->
    Then <!-- AI_FILL: 链路确认（step_capability.md step） -->
    When <!-- AI_FILL: 显式等待 DUT 响应帧 超时 <timeout>s（step_capability.md wait step） -->
    Then <!-- AI_FILL: 响应帧协议解析通过（step_capability.md step） -->
    And <!-- AI_FILL: DUT 响应帧字段断言（值/范围/枚举，锚定 DUT 产物，禁工装自证） -->
    And <!-- AI_FILL: raw_hex 非空/长度断言（silent-pass 兜底） -->

    # 数据驱动：Examples 列名须与 step 内 <槽> 同名；纯存在性单值 1 行即可，存在可区分边界/等价类/负向取值时 ≥2 行且禁同值；负向变体另起独立 Scenario Outline
    Examples:
      | cmd_hex | timeout | 参数槽3 | 说明 |
      | <!-- AI_FILL: 完整合法 cmd（规则 22 报文完整性） --> | <!-- AI_FILL --> | <!-- AI_FILL --> | 典型值 |
```

**判定准则：**
- **PASS 条件**：<!-- AI_FILL: 协议一致性 + 字段断言全部满足 -->
- **FAIL 条件**：<!-- AI_FILL: 链路失败 或 解析失败 或 字段值错误 -->

---

<!-- AI_FILL: 继续添加 TC-IF-BLE-002... 逐 cmd_id 生成 -->

### 5.3 TC-IF-SIF（一线通 SIF 协议一致性，含 BMS 通信）
### 5.4 TC-IF-CAN（CAN 信号完整性）

<!-- AI_FILL: 按协议类型动态扩展 §5.x 子章节 -->

## 6. 追溯矩阵

### 6.1 SQT-TR -> SQT-TC-IF（正向追溯）

| SQT-TR ID | 需求描述 | 协议类型 | TC-IF ID | cmd_id | 覆盖状态 |
|------------|----------|----------|----------|--------|----------|
| TR-IF-xxx | <!-- AI_FILL --> | MQTT | {{SPEC_ID}}-TC-IF-MQTT-001 | 0x0A00 | 已覆盖 |

### 6.2 SQT-TC-IF -> SYS-ARCH（架构追溯）

| 详细用例ID | 用例名称 | SYS-ARCH 接口 ID | 追溯状态 |
|------------|----------|------------------|----------|
| {{SPEC_ID}}-TC-IF-MQTT-001 | <!-- AI_FILL --> | <!-- AI_FILL --> | 已追溯 |

### 6.3 协议 cmd_id 覆盖矩阵

| 协议类型 | cmd_id | TC-IF ID | 实现状态 | 标签 |
|----------|--------|----------|----------|------|
| MQTT | 0x0A00 | {{SPEC_ID}}-TC-IF-MQTT-001 | 已实现 | @automated |
| MQTT | 0x0A02 | {{SPEC_ID}}-TC-IF-MQTT-002 | 未实现 | @known-fail @needs-mcp-mqtt-0x0A02 |
| BLE | 0x30F0 | {{SPEC_ID}}-TC-IF-BLE-001 | 已实现 | @automated |

## 7. 覆盖率统计（按协议类型汇总）

| 协议类型 | SQT-TR 需求数 | TC-IF 数量 | cmd_id 覆盖数 | 覆盖率 (%) | 自动化率 (%) |
|----------|----------------|------------|---------------|------------|--------------|
| MQTT | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |
| BLE | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |
| SIF | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |
| CAN | <!-- AI_FILL --> | <!-- AI_FILL --> | N/A | <!-- AI_FILL --> | <!-- AI_FILL --> |
| **合计** | **<!-- AI_FILL -->** | **<!-- AI_FILL -->** | **<!-- AI_FILL -->** | **<!-- AI_FILL -->** | **<!-- AI_FILL -->** |

## 8. 待澄清项

| 编号 | 位置 | 原始描述 | 澄清问题 | 状态 |
|------|------|----------|----------|------|
| SQT-TC-IF-CLQ-001 | | [NEEDS CLARIFICATION] | | open |
