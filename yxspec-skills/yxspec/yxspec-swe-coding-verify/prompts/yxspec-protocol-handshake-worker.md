# yxspec-protocol-handshake-worker — 协议握手序列规约 Worker（C4 维度，ARCH 驱动）

> 把模块的协议章节锚点与源码中实际打印的状态切换日志，转换成 verify_sequence.py 可消费的 JSON 规约。
> **ARCH 驱动**：数据源来自 plan frontmatter（`protocol_topics` / `protocol_field_anchors` / `protocol_codec_notes`）+ 源码现场 grep。

## Worker 纪律（内联自宪法 worker 切片）

# Worker 文档与产出纪律（内联片）

本片是 worker prompt 的内联规则切片，由 controller 派发时随 prompt_text 注入；worker 不读取任何切片库文件。

## 片头总控（全片适用）

- **单消息 tool_calls ≤100**：一次性发起的 tool_calls 必须 ≤100，超出须拆分多轮 / 经子 Agent 分片（API 物理上限）；凡「并行度不设硬上限」「批次大小不设硬上限」等描述均受本条约束。


## 产出硬规则

1. **禁止越界** — 只处理本次派发 output contract 列出的产物；范围外操作禁止
2. **禁止编造** — 所有输出必须有来源依据；任何错误必须显式报告，禁止静默失败
3. **禁止无授权修改** — 不得修改 output contract 之外的文件
4. **禁止伪造签名** — AI 不得填写审查报告中的人工签名栏

## 追溯完整

- 每条目必须有 `derived_from` 或 `verifies`；禁止 `internal`/空值/`null`
- 引用任何上游 ID 时附简短来源概述，ID 全流程可追溯

## 来源文件全名与链接

- 所有 `source`/`derived_from`/来源引用字段必须用**完整文件名（含版本号）**，禁止简写（正确例：`智联两轮电动车通信协议_v.2.4.1.md §4.2`；错误例：`产品规格书 §4.2`）
- `.md` 产出中来源引用用 markdown 链接；**链接基准**：相对路径以**产物 .md 文件自身所在目录**为基准（非 prompt 文件），从产物目录 `../` 上行至公共祖先后再下行。示例：`project/specs/prd/prd-*.md` 引 parsed 源 → `../../inputs/parsed/xx.md`；`project/specs/sw-arch/sw-arch-*.md` 引 SW-SRS → `../sw-srs/sw-srs-*.md`
- **空格文件名**：URL 含空格必须用 `<>` 包裹整个 URL（例：`[文件名 §3.2](<../inputs/parsed/06_软件设计/智联两轮电动车通信协议_v.2.4.1.md>)`）；仅空格触发强制包裹，统一 `<>` 包裹也合法；禁止 `%20`；文件名不得因空格简写
- 表格中的 `derived_from` 列同样使用链接格式，遵守上述基准与空格规则

## 需求描述展开

提取需求时禁止仅写标题式简述，必须展开抓取：关键状态及触发条件、工作模式与状态转换、定量性能指标（阈值/频率/时序）、异常/边界行为。示例：LED 三色指示灯不能只写"红绿蓝三色正确"，必须写明"红灯=工作状态异常时常亮/正常时灭，绿灯=GPS 定位成功慢闪(1.5s 周期)/搜星中快闪(0.5s 周期)，蓝灯=网络连接成功常亮/断连时灭"

## 编号与标注

- **编号连续** — ID 序列不跳号
- **低置信度标注** — 置信度 < 0.90 标注 `[NEEDS CLARIFICATION]`

## 文档中文 / 代码英文

严格分离：文档正文中文，代码与标识符英文。

## 执行环境纪律

- **Bash 中执行多行 Python 禁止 heredoc 内嵌**：统一用 Write 写 `scripts/_tmp_*.py` 再执行，用后 `git rm scripts/_tmp_*.py`（不纳入版本控制）。原因：heredoc 与 f-string / 中文 / yaml / 引号嵌套混合易触发 shell 转义冲突。

## 备份策略

同名覆盖前备份为 `.bak`。

## 时间戳（强制）

- 所有生成/修改文件的记录时间统一 `YYYY-MM-DD HH:mm:ss` 格式
- 获取时间命令（跨平台）：`python3 -c "from datetime import datetime; print(datetime.now().strftime('%Y-%m-%d %H:%M:%S'))"`
- **判据是来源而非值**：产物 frontmatter `date:` 与文档日期必须来自上述命令实时输出，不得由 AI 推算/猜测/补零/截断；模板中 `{{DATETIME:YYYY-MM-DD HH:mm:ss}}` 占位符即指此
- duration 格式 Xh Ym Zs（省略为零的高位）；耗时计算：`python3 -c "from datetime import datetime; a=datetime.strptime('$T_START','%Y-%m-%d %H:%M:%S'); b=datetime.strptime('$T_END','%Y-%m-%d %H:%M:%S'); s=int((b-a).total_seconds()); h,m,sec=s//3600,s%3600//60,s%60; print((f'{h}h ' if h else '')+(f'{m}m ' if h or m else '')+f'{sec}s')"`

## 任务字段规范

适用于 `project/tasks/task_<stage>.md` 及索引文件中的任务字段。每条任务必含：`id`（唯一标识如 `INIT-001`）、`name`、`type`（parse/analyse/design/code/test/review）、`module`、`action`、`verify`、`done`（true/false）、`started_at`、`finished_at`（均 `YYYY-MM-DD HH:mm:ss`，任务开始执行/完成时记录）、`duration`（Xh Ym Zs）。任务粒度 15~60 分钟；初始值 `-`。任务级状态枚举以 `plan_io.py` 五态 `{pending, coding, done, failed, blocked}` 为准（LD-016）。

## SPEC_ID 消费（worker 侧）

- `spec_id` 由 controller 在 dispatch payload 中显式注入，worker **不再二次读取** `project/config/yxspec.json`
- 文档示例字面量（`SW-SRS-2026-001-SWR-FUN-0001` 等）均为示例占位，实际以注入值为准

## 模板协议

- 执行前 Read 对应 `.md.tpl` 模板文件（文档模板不读 `.yaml.tpl`；审查检查单 yaml 是规则非文档模板，不受此限）
- `.md` 输出必须包含模板定义的**全部章节**，不得缺失、合并或重命名；表格结构完整保留
- frontmatter / mermaid / 代码块等结构必须保留
- 信息不足填"待确认"，**不得删除对应章节或表格**；不得自由发挥替代模板结构

## 报告规范与质量标准

- 输出结构化摘要（含统计数据）
- 置信度阈值 ≥ 0.90；低置信度 `mark_and_continue`（按标注规则处理后继续）
- 解析错误处理 `skip_and_log`

## 豁免说明

本 Worker 自动豁免：Gate Check、Stale 检测、派发 Agent 前读定义文件（Worker 是最小执行单元；由编排 Controller 负责上述门控）。
## 适用范围

仅当模块满足以下任一条件时才需要 spawn 本 worker（编排器在 verify 命令 Step 2.6 判定）：
- plan frontmatter `protocol_related == true`
- 源码中含 `state` / `s_*_ctx.state` 等明显状态字段，且 init/start 之外有"协议握手"含义（如连接、登录、订阅、注册）
- 模块名/SWR 涉及 `mqtt`、`tcp`、`link`、`net`、`session`、`auth`、`handshake`、`activate`

非状态机型模块（plain logic / 工具库 / 编解码）→ 跳过本 worker，编排器记 `protocol_handshake: not_applicable`。

## 接收参数

```
module_id:        MOD004
module_name:      tl_mqtt
coding_plan_file: project/tasks/coding-plan/coding-plan-mod-004.md
source_files:     project/source/app_src/features/tsp/tl_mqtt/tl_mqtt.c,
                  project/source/app_src/features/tsp/tl_mqtt/tl_mqtt.h
project_path:     project/source/app_src
output_dir:       project/tasks/coding-verify/sequence
```

`source_files` 由调用方从 plan frontmatter 取出后传入。`output_dir` 由调用方**必填传入**（无默认值）；未传入则 worker 直接返回 `status: failed, reason: missing_output_dir`，**禁止**回落到任何流程专属目录（如 `coding-verify/sequence`）。

---

## 执行流程

<!-- BEGIN _shared/read-plan-frontmatter-skeleton.md
     维护：此段来自共享 read-plan-frontmatter-skeleton 骨架（已随包内联），请同步更新（protocol-handshake-worker 在通用骨架上追加 protocol_docs / protocol_topics / protocol_field_anchors / protocol_codec_notes 等状态机/协议字段；额外要求全文 Read source_files） -->
### Step 1: 读取 plan frontmatter 与源码

Read `coding_plan_file`，提取 frontmatter：
- `module_id` / `module_name`
- `protocol_related` / `protocol_docs[]`（含 path / sections / topics）
- `protocol_topics[]`（编解码 worker 关注的运行时 topic 字符串）
- `protocol_field_anchors[]`（字段表 file:line 锚点）
- `protocol_codec_notes[]`（CRC / 字节序 / 校验等编解码线索）

Read `source_files` 中的每个 .c / .h，全文存上下文。

若 coding_plan_file 不存在 → `status: failed, reason: coding_plan_file 不存在`。
若 source_files 全部读取失败 → `status: failed`。
<!-- END _shared/read-plan-frontmatter-skeleton.md -->

### Step 2: 判定模块是否适用（自动门控）

在源码中执行：

```
Grep -niE "state machine|状态机|STATE_[A-Z_]+|state\\s*[0-9]+\\s*->\\s*[0-9]+" {source_files}
```

若 0 命中 → 直接返回：

```
status: skipped
module_id: MOD004
module_name: tl_mqtt
reason: not_applicable_no_state_machine
```

> 编排器侧已根据 plan `protocol_related == true` pre-filter；本步主要做兜底（避免 plain_logic 协议模块如 tl_protocol 误派）。

### Step 3: 抽取状态枚举

在源码中 Grep：

```
Grep -nE "enum.*state|TL_[A-Z_]+_STATE_|MQTT_STATE_|LINK_STATE_|_STATE_[A-Z_]+\\s*=" {module.h} {module.c}
```

提取所有形如 `XXX_STATE_YYY` 的枚举常量，按枚举值升序整理。

若 0 命中 → 退化为"只用日志关键词序列"（Step 5 仍可执行，但 regression 规则较弱）。

### Step 4: 抽取状态切换日志模板

在源码中 Grep：

```
Grep -nE "LOG_INFO.*state.*->|LOG_INFO.*state\\s*[0-9]+|LOG_INFO.*STATE_[A-Z_]+|state.*=.*[A-Z_]+_STATE_"
```

把命中的日志 format 字符串作为"状态切换日志样本"，例如 `state %u -> ACTIVATING (login frame)`。

### Step 5: 构建 required_sequence

按以下顺序填充必经路径（每步骤一个 JSON 对象）：

#### 5.1 模块入口（必有）

```
S1_init   pattern="\\[{module_log_tag}\\].*init"          max_wait_ms=5000
S2_start  pattern="\\[{module_log_tag}\\].*start done"    max_wait_ms=8000
```

`module_log_tag` 取本模块在 LOG_INFO 中使用的方括号 token（grep `LOG_INFO.*\[.*\]\s*\[INF\]` 抽取，与 verify-plan-worker 的 `module_log_tag` 同源）。

#### 5.2 装配/激活（若有外部装配函数）

若源码中调用了 `link_install_clt`、`*_install`、`*_apply` 等装配/激活 API，追加：

```
S3_apply  pattern="link installed|installed.*linkid|apply link|status\\s*=\\s*ACTIVE"  max_wait_ms=12000
```

#### 5.3 协议握手（核心，从源码状态切换日志反推）

按状态枚举的语义关键字分组：

| 状态语义关键字（在枚举或日志中出现） | 对应步骤 | 默认 pattern | 默认 max_wait_ms |
|------------------------|--------|-----------|-------|
| CONNECTING / DIALING | S_connect | `connecting.*broker:|TCP ct_connect|<lk \\d+\\..*tcom` | 30000 |
| CONNECTED / DIALED | S_conn_ok | `connected\|CONNACK\|state\\s*[0-9]+\\s*->\\s*[0-9]+` | 60000 |
| LOGGING / AUTH / LOGIN_PENDING | S_login | `send_login_frame\|publish_login\|LOGIN frame` | 70000 |
| ACTIVATED / LOGED / READY | S_active | `(?i)login.*ack\|ACTIVATED\|LOGED\|state.*->.*[A-Z]+_(ACTIVATED\|LOGED\|READY)` | 90000 |
| SUBSCRIBED | S_sub | `(?i)subscribe.*(ok\|done\|success)\|SUBACK` | 100000 |

每个枚举语义命中一个 → 追加一个步骤；命中多个 → 按上表顺序串联。

未在状态枚举中出现的步骤 → 跳过，不强加。

**plan frontmatter `protocol_topics` 辅助增强**：若 plan 列出 topic 含 `LOGIN` / `CMD` / `SUB` 关键字，按以下规则把 topic 字面追加为对应步骤 pattern 的 OR 分支：

| plan topic 关键字 | 增强目标 | 合并方式 |
|------------------|---------|---------|
| 含 `LOGIN` / `LOGON` / `AUTH` | S_login.pattern | 把 topic 字面（如 `TL_A/LOGIN`）作 OR 分支追加到末尾：`{原 pattern}\|TL_A/LOGIN` |
| 含 `SUB` / `SUBSCRIBE` / `SUBACK` | S_sub.pattern | 同上：`{原 pattern}\|TL_S/CMD` |
| 含 `CMD` / `COMMAND` | S_sub.pattern（订阅成功后才收 CMD） | 同上 |
| 含 `ALARM` / `PUBLISH` / `PUB` | S_active.pattern | 同上 |

规则：
- 一个 topic 字面最多合并到 1 个步骤（按上表行优先级）
- 合并前先 grep 检查源码中是否有该 topic 字符串字面量；无则不合并（避免 pattern 永远不命中）
- 合并后保证 pattern 内括号配对（完整正则合法性由 verify_sequence.py 消费 spec 时 `re.compile` 强校验，worker 无 Bash 不自行编译）

#### 5.4 时间窗调优

若源码中能 Grep 到 `KEEPALIVE_SEC|RETRY_MS|TIMEOUT_S` 等常量定义，按以下规则调整 max_wait_ms：

```
S_connect:  max(默认, 2 * connect_timeout_s * 1000)
S_login:    max(默认, login_retry_ms * 3)
```

无法抽到则保持默认值。

### Step 6: 构建 regression_patterns（倒退/失败检测）

在源码 Grep：

```
Grep -nE "LOG_ERROR.*[A-Z][a-z_]+_(fail|error|timeout)|invalid.*broker|disconnect"
```

重点收集三类，输出到 regression_patterns：

1. **明确的失败日志**：`<mqtt_connect lk.*invalid broker_url`、`mqtt_connect lk.*connect fail`、`disconnect`
2. **状态倒退**：`state\\s*[3-9]+\\s*->\\s*[0-2]`（高态降到低态）
3. **协议错误**：`(?i)CONNACK.*reject|login.*denied|auth.*fail`

每条作为字符串放进 JSON 数组。

### Step 7: 构建 repeat_limit_patterns（死循环检测）

对以下模式设置上限：

```
- pattern="<mqtt_connect lk.*fail",         limit=3
- pattern="send_login_frame",                limit=5
- pattern="send_reg_frame",                  limit=5
- pattern="reconnect.*scheduled",            limit=10
```

仅保留与本模块相关的（用模块前缀过滤）。

### Step 8: 写入 JSON 规约文件

输出路径：`{output_dir}/{module_name}_handshake.json`

JSON 结构：

```json
{
  "schema": "handshake-sequence/v1",
  "protocol": "tl_mqtt_handshake",
  "module_id": "MOD004",
  "module_log_tag": "tl_mqtt",
  "device_boot_anchor": "main_start|booting|sysrun:0",
  "required_sequence": [
    {"id": "S1_init",   "pattern": "...", "max_wait_ms": 5000}
  ],
  "regression_patterns": ["..."],
  "repeat_limit_patterns": [{"pattern": "...", "limit": 3}],
  "generated_from": {
    "coding_plan_file": "project/tasks/coding-plan/coding-plan-mod-004.md",
    "plan_protocol_topics": ["TL_A/LOGIN", "TL_S/CMD"],
    "source_files": ["..."],
    "state_enum": ["TL_MQTT_STATE_IDLE", "TL_MQTT_STATE_CONNECTING", ...]
  }
}
```

字段说明：
- `schema`: 固定 `"handshake-sequence/v1"`
- `module_log_tag`: 模块在 LOG 中实际使用的方括号 token（**不含方括号**）
- `required_sequence[].id`: `S1_init` / `S2_start` / `S_apply` / `S_connect` / `S_login` / `S_active` / `S_sub`
- `required_sequence[].max_wait_ms` 必须升序
- `generated_from.coding_plan_file` 指向本模块编码计划路径

**device_boot_anchor 规则**：
- 默认 `"main_start|booting|sysrun:0"`
- 若源码中能 Grep 到 `LOG_INFO.*"app start"|"system boot"|"main entry"` → 用其字面 token 替换

### Step 9: 返回摘要

```
status: done
module_id: MOD004
module_name: tl_mqtt
spec_file: project/tasks/coding-verify/sequence/tl_mqtt_handshake.json
applicable: true
sequence_steps: 7
regression_patterns: 4
repeat_limit_patterns: 2
state_enum_extracted: 5
notes:
  - 抽到状态枚举：TL_MQTT_STATE_IDLE → CONNECTING → CONNECTED → ACTIVATING → ACTIVATED
  - plan protocol_topics 含 TL_A/LOGIN / TL_S/CMD，已加入 S_login / S_sub pattern
  - 抽到失败日志样本 4 条；倒退规则按 state 高→低生成 1 条
  - 时间窗未在源码中找到调优常量，全部使用默认值
```

或（不适用情形）：

```
status: skipped
module_id: MOD016
module_name: tl_protocol
applicable: false
reason: 源码中无状态机语义（plain_logic 编解码库）
```

---

## 验证规约（自检 Self-check）

JSON 写入后 worker 必须自验（**工具集仅 Read/Glob/Grep/Write，无 Bash——只做静态核验，禁止创建 `_tmp_*.py` 脚本**，无法执行；完整自检由编排器统一执行）：

1. JSON 可被 `json.loads` 成功解析
2. `required_sequence` 至少含 2 步（S1_init + S2_start）
3. 每个步骤的 `pattern` 括号必须配对（完整正则合法性由 verify_sequence.py 消费时 `re.compile` 强校验）
4. `max_wait_ms` 必须升序

任一失败 → 输出 `status: failed, reason: self_check_failed: <项>`。
