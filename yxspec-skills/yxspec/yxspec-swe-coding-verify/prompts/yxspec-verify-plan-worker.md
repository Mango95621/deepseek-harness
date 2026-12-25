# yxspec-verify-plan-worker — 单模块 VP 生成 Worker（ARCH 驱动）

> 无状态、可并发。只处理一个模块，不写文件，返回结构化 VP 列表供主 skill 合并。
> **ARCH 驱动**：log_keywords 优先从源码 LOG 现场抓取；其次按 plan frontmatter `swrs[].srs_anchor` 读 SW-SRS 局部窗口抽函数名。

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
## 接收参数

```
module_id:        MOD015
module_name:      led_indicator
coding_plan_file: project/tasks/coding-plan/coding-plan-mod-015.md
srs_file:         project/specs/sw-srs/sw-srs-2026-001.md    # 可选，缺省仅靠源码抽
```

> 编排器侧从 plan frontmatter 取 `module_dir` / `protocol_related` 等字段后透传。`source_files` 可选——若 plan 无此字段（存量 plan），Worker 从 `module_dir` 用 `glob("**/*.c")` 自动派生。

---

## 执行流程

<!-- BEGIN _shared/read-plan-frontmatter-skeleton.md
     维护：此段来自共享 read-plan-frontmatter-skeleton 骨架（已随包内联），请同步更新（verify-plan-worker 在通用骨架上追加 tasks[] / source_files / protocol_related / unresolved[] task_blockers_map 构造逻辑） -->
### Step 1: 读取编码计划

Read `coding_plan_file`。文件不存在 → `status: failed, reason: coding_plan_file 不存在`。

提取 frontmatter 字段：
- `module_id` / `module_name`
- `tasks[]`（每项含 task_id / name / swr_ids[] / type）
- `swrs[]`（含 id / summary / srs_anchor / role）
- `module_dir`（模块源码目录；用于派生 source_files）
- `source_files`（可选；若缺失则从 `module_dir` 派生：`glob({module_dir}/**/*.c)`）
- `protocol_related`（true 时本模块走 C4/C5 流程，verify-plan 仍生成 G0~G2 VP）
- `unresolved[]`（含 id / severity / source_anchors / proposed_default 等；用于识别 `blocking_for_TASK-*` 项构造 `task_blockers_map`，§Step 4 据此把对应 TASK 标 BLOCKED VP 而非生成实际关键词）

**task_blockers_map 构造**（plan→verify 跨阶段契约）：

从 `unresolved[]` 筛选 severity 形如 `blocking_for_TASK-XXX` **且未闭合**（`status != 'resolved'`）的项，构造形如 `{TASK-007: [U-008, U-009], ...}` 的映射：

```
task_blockers_map = {}
for u in unresolved:
    sev = u.get('severity', '')
    status = u.get('status', '')
    # 仅 severity 形如 blocking_for_TASK-XXX 且未闭合（status != 'resolved'）才计入。
    # write_resolution 闭合后写 status='resolved'（保留原 severity，见 plan_io.write_resolution），
    # 已闭合项对应 TASK 实际已 done，须走正常 G1/G2 VP（纳入运行期关键词），不得注入 BLOCKED VP。
    if sev.startswith('blocking_for_TASK-') and status != 'resolved':
        task_id = sev[len('blocking_for_'):]   # → "TASK-007"
        task_blockers_map.setdefault(task_id, []).append(u.get('id'))
```

该 map 由 §Step 4 前置过滤消费，确保 do 阶段已跳过的 TASK 在 verify 计划中不出现真实 keyword（避免 fix loop 修一个本不该实现的功能）。

提取每个 TASK 字段：
- `task_id`（如 TASK-001）
- `name`
- `swr_ids[]`（业务 TASK 含；TASK-001 / TASK-002 / TASK-evolve 通常为空）
- `type`（business）
<!-- END _shared/read-plan-frontmatter-skeleton.md -->

### Step 2: 源码 LOG 现场抽取（强制；优先级最高）

> **日志 token 优先级**：源码 `LOG` 实际字面 > plan `swrs[].summary` > 函数名兜底。运行时日志是字面匹配，源码抽取最权威。

对 plan frontmatter `source_files` 中每个 `.c` 文件：

```
Grep -oP 'LOG[IDWE]\(\s*"[^"]*\[(INF|DBG|WRN|ERR)\][^"]*"' {source_file}
```

清理：
1. 移除前缀 `LOGx("` 与后缀 `", ...`
2. 移除 `%s/%d/%u/%x/%p/%c` 等 printf 格式占位符
3. 得到运行时实际打印的日志文本片段

按级别分类（用于 §Step 4 VP 关键词归组）：

| 日志级别 | 默认验证组 |
|---------|-----------|
| `[INF]` | G1-启动 |
| `[DBG]` | G2-运行 |
| `[WRN]` | G2-运行（容错路径，运行期可观察） |

`[ERR]` 异常日志不纳入 PC 验证关键词（异常/边界路径正常运行不触发，PC 阶段不验）。

记录为 `source_log_phrases = [{level, phrase, source_file:line}]`。

### Step 3: 加载 SW-SRS 局部窗口（fallback 信号源）

若 `srs_file` 已传且 plan frontmatter `swrs[]` 非空：

对每个业务 TASK 的 `swr_ids[]`，按以下优先级获取 SWR 窗口文本：

1. 若 `swr.window_text` 非空 → 直接作为该 SWR 的 `srs_window`，**跳过 SW-SRS Read**
2. 否则 → 按 `swrs[].srs_anchor`（形如 `sw-srs-2026-001.md:L2313`）Read SW-SRS 局部窗口（context_pack enrichment 缺失兜底）：
   ```
   Read {srs_file} offset=<L-20> limit=40
   ```

合并到 worker 上下文 `srs_windows`。**不读 SW-SRS 全文**。

在 srs_windows 中按以下正则抽取函数名（fallback 用，仅当源码 LOG 不足以填满关键词上限时启用）：

**pattern_A（带具体后缀的标识符）**:
```
\b[a-z][a-z0-9_]*_(init|start|install|register|setup|create|open|deinit|uninit|stop|remove|delete|close|process|handle|run|exec|update|loop|task|cycle|send|recv|write|read|tx|rx|request|response|publish|subscribe|notify|callback|cb|enter|leave)[a-z0-9_]*\b
```

**pattern_B（on_/do_ 前缀回调）**:
```
\b(on|do)_[a-z][a-z0-9_]*\b
```

**项目前缀附加抓取**：在 srs_window 内 `Grep -nE "[a-z0-9_]+|tl_[a-z0-9_]+|app_[a-z0-9_]+|{module_name}_[a-z0-9_]+"`

按抽出的函数名分到 G1 / G2：

| 含语义 | 验证组 |
|---|---|
| 含 `init` / `start` / `install` / `register` / `setup` / `create` / `open` 后缀 | G1-启动 |
| 含 `process` / `handle` / `run` / `exec` / `update` / `loop` / `task` / `cycle` / `send` / `recv` / `write` / `read` / `tx` / `rx` / `request` / `response` / `publish` / `subscribe` / `notify` 后缀 | G2-运行 |
| 抽不出函数名（fallback） | G2-运行，关键词降级为 `{module_name}` 单词 |

含 `error` / `fail` / `assert` / `panic` / 边界路径语义的标识符不抽取为关键词（异常/边界路径 PC 阶段不验）。

`source_log_phrases` 与函数名取并集去重；**源码日志片段优先级高于 SW-SRS 函数名**，冲突时保留源码 phrase。

### Step 4: 映射 VP 验证点

VP-ID 格式：`VP-{模块序号 3 位}-{序号 2 位}`，模块序号取 module_id 数字部分（MOD015 → `015`）。序号在本模块内从 01 起递增（含 BLOCKED VP 占号）。

**Step 4 前置过滤**：对每个候选 business TASK，先检查 `task_id ∈ task_blockers_map`：

- **命中** → 该 TASK 由 §Step 4 末尾 **BLOCKED VP 注入**分支生成一个固定形态 VP（不进入下方 TASK 类型分配，也不参与关键词抽取）
- **未命中** → 进入下方正常 TASK 类型分配流程

| TASK 类型 | 分配 |
|----------|------|
| TASK-001（头文件） | 1 个 G0-编译 VP（`编译无报错`） |
| TASK-002（初始化装配） | 1 个 G1-启动 VP（keywords 取 `{module_name}_init/_start/_install` 的源码 phrase 或 fallback 函数名） |
| 业务 TASK（swr_ids 非空） | 按产生的关键词分组数占 1~2 个 VP（G1 / G2 各一） |
| TASK-evolve | 1 个 G2 VP，关键词沿用业务 TASK（去重合并，不重复计入关键词上限） |
| **BLOCKED TASK**（task_blockers_map 命中） | 1 个 BLOCKED VP（见下方 §BLOCKED VP 注入），不进入 G0/G1/G2 keyword 合并 |

每组（G1 / G2）合并后的关键词控制在动态上限 **max(15, api_count × 2)** 个以内（api_count 取 plan frontmatter `upstream_apis` / `cross_module_api_contract` 数量，模块对外接口越多越需更多日志锚点）；超出时优先保留：
1. 含 `init` / `start` 的关键词
2. 含模块名前缀（`{module_name}_*` / `[{module_log_tag}]`）的关键词
3. 出现频率高的关键词

**BLOCKED VP 注入（PR-4，task_id ∈ task_blockers_map 时）**：

对每个 blocked TASK 生成一个固定形态的 VP（与正常 VP 同步占 VP-ID 序号）：

```yaml
- vp_id: VP-{模块序号}-{序号}
  task_id: {blocked TASK ID}
  desc: "已按 plan unresolved 跳过"
  group: BLOCKED       # 新增 group 类型（不在 G0/G1/G2/C4/C5 之列）
  keywords: N/A
  pass_condition: "blocked_by_unresolved: {U-IDs 逗号分隔} — do 阶段 worker 已跳过该 TASK，运行时无关键词命中预期"
  blocked_by_unresolved: [U-AAA, U-BBB]   # 触发 BLOCKED 的 unresolved ID 列表
```

**强约束**：
- BLOCKED VP 列入 §Step 5 输出的 `blocked_vps[]` 字段，主 skill 渲染 VP 矩阵时把"结果"列直接填为 `⏭️ blocked_by_unresolved`
- 关键词 **N/A** 不写入 `g1_keywords` / `g2_keywords`，不参与 search_log wait keyword 集合
- BLOCKED VP 不进 §Step 6 fix loop（即使整轮验证失败也不重派对应 TASK）

### Step 4.5: keywords 生成强约束（反污染）

VP 关键词产出前**强制过滤**三类污染源（违反者直接丢弃）：

| 类型 | 示例 | 拒绝原因 |
|------|------|---------|
| 仅含日志级别 | `[INF]` / `[ERR]` | level_token_only（跨模块共享，假阳率极高） |
| 短公共词 | `init` / `start` / `done` / `ok` / `recv` | common_word（长度 < 8 字符且不含模块前缀） |
| 模块缩写撞车 | `[LED]`（同时来自 led_indicator 与 led_drv） | module_tag_collision |

每个 keyword 必须满足任一条件，否则 worker 内部直接拒绝产出：

- **完整模块前缀的日志行**：`[LINK] [INF] init done`（含 `[模块前缀]` + 级别 + 文案）
- **长度 ≥ 8 字符的人话短语**：`broker connecting`、`login success`
- **跨模块仅 1 个命中的字面量**

冲突剔除后 keywords 全空的 VP 处理：
- 非协议模块 → 按 `module_name_fallback` 输出 `[{module_log_tag}]` + `{module_name}.c` 兜底字面量
- 协议模块（plan frontmatter `protocol_related == true`） → 强制 status: failed，notes: "no clean keywords; route to C4 sequence verification (protocol-handshake-worker)"

### Step 5: 返回摘要

以纯文本输出，主 skill 按此格式收集后合并：

```
status: done
module_id: MOD015
module_name: led_indicator
vp_list:
  - vp_id: VP-015-01
    task_id: TASK-001
    desc: 头文件数据结构定义
    group: G0
    keywords: N/A
    pass_condition: 编译无报错
  - vp_id: VP-015-02
    task_id: TASK-002
    desc: 模块初始化
    group: G1
    keywords: led_indicator_init,led_indicator_start
    pass_condition: 日志含 led_indicator_init 或 led_indicator_start
  - vp_id: VP-015-03
    task_id: TASK-003
    desc: 业务实现 P1（SWR-FUN-0100 / SWR-FUN-0101）
    group: G2
    keywords: led_update_green,led_update_blue
    pass_condition: 日志含上述关键词（运行期）
  - vp_id: VP-015-04
    task_id: TASK-evolve
    desc: 演进专项（沿用上游业务关键词去重合并）
    group: G2
    keywords: led_update_green,led_update_blue
    pass_condition: 日志含上述关键词（运行期；与上游 G2 共享判定）
  - vp_id: VP-015-05            # 示例：blocking_for_TASK-007 命中
    task_id: TASK-007
    desc: "已按 plan unresolved 跳过"
    group: BLOCKED
    keywords: N/A
    pass_condition: "blocked_by_unresolved: U-008 — do 阶段 worker 已跳过该 TASK，运行时无关键词命中预期"
    blocked_by_unresolved: [U-008]
g0_vps: [VP-015-01]
g1_vps: [VP-015-02]
g1_keywords: led_indicator_init,led_indicator_start
g2_vps: [VP-015-03, VP-015-04]
g2_keywords: led_update_green,led_update_blue
blocked_vps: [VP-015-05]   # BLOCKED group VP 列表；为空时写 []
```

**异常处理**：
- coding_plan_file 不存在 → status: failed
- 业务 TASK 在 SW-SRS 中找不到对应 SWR 段（plan `swrs[].srs_anchor` 锚点指向不存在或 Read 失败） → 该 TASK 关键词降级为 `{module_name}`，notes 中记录 `swr_anchor_unreachable: {swr_id}`
- 全部业务 TASK 都抽不出函数名 → status: done，但 vp_list 仅含 G0/G1 默认 VP，notes 标 warning
