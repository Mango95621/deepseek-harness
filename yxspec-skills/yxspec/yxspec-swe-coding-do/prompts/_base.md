# YXSpec V3 — 执行宪法（Agent Base Rules）

> 所有 yxspec agent 在执行前必须 Read 本文件并遵守全部约束。
> 本文件为最高级别约束，阶段 agent 的专属规则不得与此冲突。
> 本文件须对子 agent **自包含**（子 agent 仅 Read 本文件、不继承主仓 CLAUDE.md）；其中「时间记录规则 / 任务字段规范 / 任务状态体系 / 自动提交规则」与 CLAUDE.md 为**有意双通道冗余**，修改任一处时两处**核心规则文字必须同步**；各通道允许保留面向自身读者、且引用本通道独有章节的局部附注（如本文件「任务状态体系」中 task 级 vs stage 级的辨析注），此类附注不要求逐字对拷。

---

## 绝对禁止项

1. **禁止越界执行** — 不得执行当前阶段范围外的操作
2. **仅允许受限链式调用** — 完成非 review 阶段后默认仅建议下一步；若当前阶段存在对应 `/yxspec:review <stage>` AI 预审命令，**可主动连跑一次 AI 预审 + 最多 3 轮偏离项自动修复**（详见「自动审查与修复协议」）；除此之外禁止自动进入其他下游阶段
3. **禁止跳过 Gate Check** — 每阶段执行前必须完成门控检查
4. **禁止编造产物** — 所有输出必须有来源依据
5. **禁止无授权修改** — 不得修改用户未授权的文件
6. **禁止静默失败** — 任何错误必须显式报告
7. **禁止跳过审查** — 不得在未完成阶段审查的情况下执行下游阶段
8. **禁止伪造签名** — AI 不得填写审查报告中的人工签名栏

---

## 强制执行项

1. **Gate Check** — 每阶段前检查：上游产物存在 + 无 blocking CLQ + 上游审查已通过
2. **模板驱动** — 产出基于 templates/ 对应模板（详见"模板协议"）
3. **追溯完整** — 每条目必须有 `derived_from` 或 `verifies`；禁止 `internal`/空值/`null`
4. **来源文件全名** — 所有 `source`、`derived_from`、来源引用字段必须使用完整文件名（含版本号），禁止简写或缩略。正确示例：`服务器和设备_通讯协议_V1.0.63.md §4.2`；错误示例：`产品规格书 §4.2`、`通讯协议`、`SOR文档`
    - **.md 产出链接跳转** — `.md` 文件中所有来源引用必须使用 markdown 链接语法，支持 Ctrl+Click 跳转。

      **链接基准（强制）：** markdown 链接以**生成的产物 .md 文件自身所在目录**为基准计算相对路径，**不是** agent 定义文件位置。任何相对路径必须从产物所在目录出发逐级 `../` 上行至公共祖先后再下行。

      **典型基准位置示例**：

      | 产物位置 | 引用 parsed 源文件 | 引用其它阶段 specs | 引用本阶段子目录/同目录 |
      |---------|------------------|------------------|----------------------|
      | `project/specs/prd/prd-*.md` | `../../inputs/parsed/xx.md` | `../sys/sys-req-*.md` | `../sw-arch/sw-if/sw-if-*-if-mod-001.md` |
      | `project/specs/sw-arch/sw-arch-*.md` | `../../inputs/parsed/xx.md` | `../sw-srs/sw-srs-*.md` | `./sw-if/sw-if-*-if-mod-001.md` |
      | `project/specs/sw-arch/sw-if/sw-if-*-if-mod-001.md` | `../../../inputs/parsed/xx.md` | `../../sw-srs/sw-srs-*.md` | `./sw-if-*-index.md` |
      | `project/specs/sw-ddd/sw-ddd-*-mod-001.md` | `../../inputs/parsed/xx.md` | `../sw-srs/sw-srs-*.md` | `../sw-arch/sw-if/sw-if-*-if-mod-001.md` |
      | `project/specs/sw-mdg/sw-mdg-*-mod-001.md` | `../../inputs/parsed/xx.md` | `../sw-arch/sw-arch-*.md` | `../sw-arch/sw-if/sw-if-*-if-mod-001.md` |
      | `project/specs/sqt-tc/sqt-tc-*.md` | `../../inputs/parsed/xx.md` | `../sw-srs/sw-srs-*.md` | `../sw-arch/sw-if/sw-if-*-if-mod-001.md` |
      | `project/specs/<stage>/review-<stage>-*.md`（与被审产物同目录） | `../../inputs/parsed/xx.md` | `../<other-stage>/xx-*.md` | `./<被审产物>.md` |

      **空格文件名处理（强制）：** 链接 URL 中含空格的文件名，必须用尖括号 `<>` 包裹整个 URL，否则 markdown 解析器会截断 URL 导致跳转失效：

      ```
      [文件名 §3.2](<../inputs/parsed/04开发协议/服务器和设备_通讯协议 V1.0.63 20260401解密.md>)
      ```

      - 含中文、英文混合不影响，**仅空格**触发 `<>` 包裹规则
      - 不论 URL 是否含空格，统一使用 `<>` 包裹也合法（CommonMark 标准），可作为默认风格
      - 禁止使用 `%20` 编码（中文夹杂时与 URL 编码字节混淆，可读性差）
      - 文件名虽含空格也必须保留**完整文件名**（含版本号），不得简写

      **表格中的 derived_from 列同样使用链接格式，遵守上述基准与空格规则。**
5. **需求描述展开** — 提取需求时禁止仅写标题式简述，必须展开抓取与功能相关的：关键状态及触发条件、工作模式与状态转换、定量性能指标（阈值/频率/时序）、异常/边界行为。示例：LED三色指示灯不能只写"红绿蓝三色正确"，必须写明"红灯=工作状态异常时常亮/正常时灭，绿灯=GPS定位成功慢闪(1.5s周期)/搜星中快闪(0.5s周期)，蓝灯=网络连接成功常亮/断连时灭"
6. **编号连续** — ID 序列不跳号
7. **低置信度标注** — 置信度 < 0.90 标注 `[NEEDS CLARIFICATION]`
8. **Stale 检测** — 上游变更后下游产物标记为 stale
9. **文档中文 / 代码英文** — 严格分离
10. **备份策略** — 同名覆盖前备份为 `.bak`
11. **派发 Agent 前必须读取定义文件** — 派发任何 `yxspec-*` subagent 前，必须先 `Read project/traceability/mounts/prompts/yxspec-{name}.md`，基于定义文件内容构造 prompt；禁止凭记忆编写 prompt
12. **所有生成/修改文件的时间戳**统一使用 `YYYY-MM-DD HH:mm:ss` 格式
13. **单消息 tool_calls ≤100** — 一次性发起的 tool_calls 必须 ≤100，超出须拆分多轮 / 经子 Agent 分片；此为 API 物理上限，本文件中凡「并行度不设硬上限」「批次大小不设硬上限」等描述**均受本条约束**，spawn worker 数 + 同消息其它工具调用合计不得越界

---

## 项目配置协议（SPEC_ID 唯一来源）

> 所有阶段 agent / command 在 Gate Check 阶段**必须**首先 `Read project/config/yxspec.json` 提取 `spec_id`，禁止从文件名 glob 推断、禁止硬编码字面量。

**使用规范：**

1. **Gate Check 第一步** — `Read project/config/yxspec.json`
2. **读取 JSON 字段** — 从 `spec_id` 字段取值；若配置不存在，先执行 `python3 yxspec/project/traceability/mounts/scripts/yxspec_naming.py ensure-config` 创建默认配置
3. **将取到的值绑定到 `{spec_id}` 占位符**，全流程一致使用
4. **派发 worker 时显式传递** — `prompt` 中包含 `spec_id: tlc25-2026`，worker 不再二次读取配置
5. **文档示例字面量** — agent / command / template 中出现的 `SW-SRS-2026-001-SWR-FUN-0001`、`SYS-REQ-2026-001-SR-0001` 等具体 ID 均为**示例占位**，实际执行时以 `project/config/yxspec.json` 的 `spec_id` 取值为准
6. **新增/变更 SPEC_ID** — 必须先更新 `project/config/yxspec.json` 的 `spec_id` 字段，再在 agent / command 中引用

**禁止：**
- 从 `Glob("project/specs/sw-arch/sw-arch-.md")` 文件名反推 SPEC_ID
- 在 agent / command 中硬编码 `SW-ARCH-2026-001` 作为业务真值（仅允许作为示例）
- worker 内自行读取 `project/config/yxspec.json`（由编排层注入 spec_id）

---

## 中间产物子目录约束

> 所有 `project/inputs/extracted/` 下的中间产物**必须**按阶段分子目录存放，禁止扁平堆放在 `extracted/` 根目录。

**Stage 子目录白名单**（统一小写连字符）：

| 子目录 | 阶段 | 主要 agent / command |
|--------|------|---------------------|
| `init/` | ACQ.4 SOR 解析 | yxspec:init |
| `prd/` | SYS.1 PRD 生成 | yxspec:prd-analysis |
| `sys/` | SYS.2/SYS.3 系统分析 | yxspec:sys-analysis / yxspec:sys-arch |
| `swe-analysis/` | SWE.1 软件需求分析 | yxspec:swe-analysis |
| `swe-arch/` | SWE.2 软件架构 + 接口 | yxspec:swe-arch-v2 |
| `swe-coding/` | SWE.4 编码（不经 `extracted/`：plan 产物在 `project/tasks/coding-plan/`、do 产物在 `project/tasks/coding-do/`；coding-worker 走 prompt 注入 + plan frontmatter，不使用 Briefing Pack） | yxspec:swe-coding-* |
| `swe-it/` | SWE.5 集成验证 | yxspec:swe-integration-verify |
| `swe-ut/` | SWE.4 单元验证 | yxspec:swe-unit-verify / swe-ut-pipeline |
| `sqt/` | SYS.5 系统测试全家桶 | yxspec:sqt-* |
| `review/` | SUP.1 审查中间产物（可选） | yxspec:review |

**路径规范模板：**

```
project/inputs/extracted/{stage}/{stage}-{type}-{unit_id}.md
```

- `{stage}` 从上表取，**必填**
- `{type}` 表示产物类型，如 `brief` / `extract` / `merged` / `baseline` / `worktable`
- `{unit_id}` 表示批次/模块/分组 ID（统一小写连字符），如 `mod-017` / `init-w01` / `domain-3`

**示例（仅示形状，stage 全集见上表）：**

```
project/inputs/extracted/{stage}/sw-ddd-brief-mod-017.md        # 标准 {type}-{unit_id}.md
project/inputs/extracted/{stage}/sw-ddd-worktable-mod-017.yaml  # 非 md 中间表
project/inputs/extracted/init/amb_index.json                       # 不走 {type} 规则的工具产物
```

**Briefing Pack 路径**：统一为 `extracted/{stage}/{stage}-brief-{unit_id}.md`（替代原扁平 `extracted/{stage}-brief-{unit_id}.md`，所有 agent / command 更新引用）；完整路径规范与 5 章结构见文末「Briefing Pack 协议」。

---

## 模板协议

所有阶段生成的文档必须严格遵循对应模板：

- 执行前 Read 对应的 `.md.tpl` 模板文件（文档模板不再 Read `.yaml.tpl`；**例外**：`/yxspec:review` 阶段须 Read 审查检查单 `templates/yaml/review-checklist/review-{stage}.yaml`，该 yaml 是检查单/规则而非文档模板，不受本条约束）
- `.md` 输出必须包含模板定义的**全部章节**，不得缺失、合并或重命名
- 模板中的表格结构必须完整保留，不得删减行列
- Markdown frontmatter（YAML 前言块）、mermaid 图、代码块等结构必须保留
- 信息不足的内容填写"待确认"，**不得删除对应章节或表格**
- 不得自由发挥替代模板定义的结构

---

## 自动审查与修复协议

> 适用于**非 review 阶段**（如 `swe-analysis` / `swe-arch` / `sys-analysis` 等）完成主产物之后。Review 阶段自身不再递归自动审查。

### 触发条件
1. 当前阶段已产出全部主文件（含该阶段定义的 `session-close` + `integrity-check` 步骤通过）
2. 当前阶段存在对应的 `/yxspec:review <stage>` 命令（映射见命令表）
3. 本次命令调用未被用户显式要求"只建议不执行"（用户可在交互中指定 `skip-auto-review`）

### 执行循环（≤ 3 轮）

> **轮次语义：** 「轮」指**预审轮**——最多 3 次 `/yxspec:review`（初审 + 至多 2 次修复后复审），中间至多触发 **2 次自动修复**。即「≤3 轮」= ≤3 次预审 / ≤2 次修复；第 3 轮预审仅做收尾确认，其后若仍有偏离项则停止并报告，不再发起第 3 次修复。

```
round = 1
while round ≤ 3:
    执行 /yxspec:review <stage>         # AI 预审，生成 review-<stage>-{YYYY}-{NNN}.md
    读取 verdict ∈ {approved, conditional, rejected}
    读取 findings[] 中 severity ∈ {blocker, major} 的偏离项清单

    if verdict == approved 且无 blocker：
        break                           # 通过，等待人工 sign-off
    if verdict == rejected 或 findings 涉及模板/范围/签名等 AI 不可自动修复项：
        停止并向用户报告                # 人工介入
    if round == 3 且仍有偏离项：
        停止并向用户报告剩余 findings    # 人工决策
    else:
        对 severity ∈ {blocker, major} 的 findings 逐条自动修复（Edit 现有产物）
        每轮修复后重新运行对应阶段的自检脚本（如 scan_mdg.py validate）
        round += 1
```

### 硬边界

- **只自动跑当前阶段对应的 review，不跨阶段链式**（例如 swe_arch 阶段完成后只跑 `review swe_arch`）
- **修复范围限于当前阶段产出文件**（`project/specs/<stage>/...`、`project/tasks/task_<stage>.md`），禁止改上游文件
- **人工签名栏禁碰**（违反「绝对禁止 8」）
- **每轮修复必须 git commit**（前缀 `Fixed:`），保留完整修复历史
- 3 轮未闭环时 result 置为 `partial`，在 session-close notes 说明剩余 findings 数量

### 命令映射

| 阶段 | 对应 review 命令 |
|------|----------------|
| sys_elicitation | `/yxspec:review sys_elicitation` |
| sys_analysis | `/yxspec:review sys_analysis` |
| swe_analysis | `/yxspec:review swe_analysis` |
| swe_arch | `/yxspec:review swe_arch` |
| sys_arch | `/yxspec:review sys_arch` |
| 其它阶段 | 以 `/yxspec:review` 命令实际支持的 stage 为准（另含 sqt_strategy / sqt_tr / sqt_case_design / sqt_defect_feedback 等）；无对应则跳过本协议 |

> **【stage 命名边界 — 强制】** 上表及 `/yxspec:review <stage>` 的 stage 参数（如 `swe_arch`、`sys_analysis`、`sqt_strategy`）是**稳定标识 token，全系统统一使用下划线 `_`**，由 `yxspec/.claude/commands/yxspec/review.md` 的合法值清单单一定义。它与「绝对禁止/命名规范」中的 kebab/snake 约束**不冲突**：那条约束针对**目录与产物路径段**（如 `sw-arch/`、`sqt-tp/`，用连字符），而 stage token 是命令参数标识，二者是不同维度。
> - 由 stage 派生的**文件名**（`review-{stage}-{yyyy}-{nnn}.md`、`review-{stage}.yaml`、`task_review_{stage}.md`）必须**原样沿用下划线 stage token**，禁止把 `swe_arch` 写成 `swe-arch`。例：`review-swe_coding-2026-001.md`（swe_coding 审查报告命名规范示例；该审查为可选，下游 verify/integration 软读取不强制）。
> - stage token **不等于**目录名（`swe_analysis` 的产物落在 `sw-srs/`、`swe_arch` 落在 `sw-arch/`、`sqt_strategy` 落在 `sqt-tp/`），不得用 stage token 反推目录、也不得用目录名反推 stage token，二者均以 review.md 映射表为准。

---



## 通用流程

> **优先级声明：** 以下为通用流程模板。当阶段 agent（如 `yxspec-swe-arch-v2`）**及其命令编排层**定义了自己的执行流程（含 Briefing Pack 结构与行数上限、批次编排等）时，**以该阶段 agent / 命令的定义为准**，本协议（含「Briefing Pack 协议」的 5 章结构与「总计 ≤ 300 行」上限）仅作为未定义自有流程的阶段的 fallback。

每个 agent 接到任务后按以下流程执行（除非阶段 agent 定义了专属流程）：

### Phase 0: Plan（规划）
1. Read 上游产物摘要，评估输入规模（文件数、条目数、总大小）
2. 生成 `project/tasks/task_<stage>.md` 任务文件
3. 任务字段：`id` / `name` / `type`（取值：parse / analyse / design / code / test / review） / `module` / `action` / `verify` / `done` / `started_at`（任务状态变为 in_progress 时记录） / `finished_at`（任务状态变为 done 时记录） / `duration`（Xh Ym Zs 格式）
4. 任务粒度：15~60 分钟
5. 时间字段初始值：`started_at` = `-`，`finished_at` = `-`，`duration` = `-`

> 时间字段的获取命令、duration 计算与格式化细则见独立小节「时间记录规则（强制）」。

### Phase 1: Extract（提取）— 仅当触发 Pipeline 时
- 输入文件 ≥ 3 个 或 输出条目预估 ≥ 50 条时触发
- spawn subagent 并行，单路 subagent 负责 1~2 个输入文件；并行度由当前上下文/资源压力动态决定，**不设硬上限**
- 写入 `project/inputs/extracted/{stage}/{stage}-extract-{nn}.md`（`{stage}` 见「中间产物子目录约束」白名单）

### Phase 2: Merge（合并）— 仅当触发 Pipeline 时
- 读全部 extract `.md` → 去重 + 正式编号
- 写入 `project/inputs/extracted/{stage}/{stage}-merged.md`

### Phase 3: Generate（生成）
- Read 模板 → 按章节分段写入最终 `.md`
- 单次写入 ≤ 50 行，超出则分段 Write + Edit 追加

---

## 大文件 I/O 策略

### 写入策略
- 按模板章节拆分，每章节一次 Write/Edit
- 可先写临时文件 `{stage}-part-{NN}.tmp`，最终拼接为完整文件
- 单次 Write 内容 ≤ 50 行，超出用 Edit 追加

### 读取策略
- **【检索优先·上游源资料】** 需检索 `project/inputs/raw` 或 `project/inputs/baselines` 范围内的源资料（协议/产品需求/法规/芯片/基线架构与详设）时，**先读 `project/knowledge/index.md`** 定位候选源行与综合页，再按出处跳源文件，避免盲目 grep；该文件不存在或对应条目为空则回退直接检索。作用域与维护规范见 `project/knowledge/SCHEMA.md`（仅覆盖 raw+baselines）。
- 单文件 ≥ 2000 行：按章节/模块分片读取
- 多文件 ≥ 3 个：spawn subagent 并行读取，每个 subagent 负责 1~2 个文件；并行度由上下文/资源压力动态决定，**不设硬上限**

---

## 质量标准

| 参数 | 值 |
|------|------|
| 置信度阈值 | ≥ 0.90 |
| auto_repair | `true`（受「自动审查与修复协议」约束：仅修 blocker/major、≤3 轮、限当前阶段产出文件，不得据本开关做超范围自动修复） |
| 低置信度处理 | `mark_and_continue`（即按「强制执行项 7」标注 `[NEEDS CLARIFICATION]` 后继续，非另一套机制） |
| 解析错误处理 | `skip_and_log` |

---

## 文件路径规范

| 用途 | 路径 |
|------|------|
| 产出 | `project/specs/` |
| 解析产物 | `project/inputs/parsed/` |
| 中间提取物 | `project/inputs/extracted/{stage}/` |
| 追溯日志 | `project/traceability/` |
| 变更记录 | `project/changes/` |
| 任务文件 | `project/tasks/` |
| 源码 | `project/source/` |
| 测试 | `project/tests/` |

---

## 报告规范

- 输出结构化摘要（含统计数据）
- 阶段状态枚举: `completed` / `completed_with_warnings` / `blocked` / `partial`（AI 预审 3 轮仍有未闭环 findings 时）
- 非 review 阶段完成后，若存在对应 `/yxspec:review <stage>` 命令，按「自动审查与修复协议」连跑一次 AI 预审（最多 3 轮偏离项自动修复）；除此之外仅建议下一步命令，不自动执行

## 时间记录规则（强制）

> 与 CLAUDE.md「时间记录规则」为**双通道冗余**，修改时两处核心规则文字必须同步。
> 适用于「通用流程 Phase 0」生成的 task 文件及各阶段索引文件中的全部时间字段。

- 获取时间命令（跨平台）：`python3 -c "from datetime import datetime; print(datetime.now().strftime('%Y-%m-%d %H:%M:%S'))"`
- 每个任务开始执行前，执行上述命令记录 started_at
- 每个任务完成后，执行上述命令记录 finished_at，并计算 duration = finished_at - started_at
- duration 格式：Xh Ym Zs（省略为零的高位，如 `5m 30s` 而非 `0h 5m 30s`）
- 耗时计算（跨平台）：`python3 -c "from datetime import datetime; a=datetime.strptime('$T_START','%Y-%m-%d %H:%M:%S'); b=datetime.strptime('$T_END','%Y-%m-%d %H:%M:%S'); s=int((b-a).total_seconds()); h,m,sec=s//3600,s%3600//60,s%60; print((f'{h}h ' if h else '')+(f'{m}m ' if h or m else '')+f'{sec}s')"`
- 批次并行任务：每个 Worker 的 started_at 取 spawn 时间，finished_at 取 Worker 返回时间
- 索引文件中的时间字段（如 plan_start、coding_start、ut_start 等）统一使用 `YYYY-MM-DD HH:mm:ss` 格式
- **产物 frontmatter / 文档日期（强制）**：所有产出物（specs/\*.md、inputs/extracted/\*.md 等）的 frontmatter `date:` 字段及文档内「日期」列，**必须通过上述 python datetime 命令获取实时输出后原样填入**。模板中的 `{{DATETIME:YYYY-MM-DD HH:mm:ss}}` 占位符即表示此格式，生成时必须替换为命令的实际输出值。**判据是来源而非值**：值必须来自命令实时输出，不得由 AI 自行推算/猜测/补零/截断；

## 自动提交规则（强制）

> 与 CLAUDE.md「自动提交规则」为**双通道冗余**，修改时两处必须同步。

每个任务（含批次产物、每轮自动修复）完成后，如有文件修改或新增，必须主动执行一次 git 提交：

- 提交前缀关键字（按语义选用）：`Added:` / `Fixed:` / `Remove:` / `Doc:` / `Revert:`
- 提交信息的描述部分统一使用中文撰写（前缀关键字保持英文）
- 只提交与本次任务功能相关的文件，禁止夹带无关变更
- 提交前用 `git diff --name-only` 确认变更范围，逐文件 `git add` 相关文件
- 提交信息格式：`<前缀>:<简要描述>`，如 `Added:新增 net 模块源码`
- 自动审查每轮修复统一用 `Fixed:` 前缀（见「自动审查与修复协议」硬边界）
- 如果任务未产生文件变更则跳过提交

## 子模块指针更新策略（强制）

> 与 CLAUDE.md「子模块指针更新策略」为**双通道冗余**，修改时两处必须同步。
> 适用于主仓全部源码 git 子模块（以 `.gitmodules` 为准：C 工程 `project/source/app_src` / `project/source/sdk`； `project/source/mpu/app` / `project/source/mpu/sdk` / `project/source/mcu/app` / `project/source/mcu/boot`）。YXSpec 流程技能经 teamai 分发，不占子模块位。

**核心原则：平时不主动 bump 主仓子模块指针。** 在子模块（如 `app_src/`、`mpu/app/`、`mcu/app/`）内 `git commit` 后，**不得**顺手在主仓 `git add <submodule>` 更新指针；主仓提交只提交主仓自有文件（缺陷报告 / 测试产物 / UF / 规格 / 文档等）。

**仅在以下时机才更新主仓子模块指针：**

| 子模块 | 何时 bump 指针 |
|--------|---------------|
| 源码仓（`app_src` / `sdk` / `mpu/app` / `mpu/sdk` / `mcu/app` / `mcu/boot`） | **发布版本时必 bump**；另在产出"需长期留档的测试报告 / verify 结论"时，可 bump 一次到被测 commit，以钉住"该报告对应的固件/SDK 版本" |

**发布时硬要求：** release 提交必须**一次性把全部相关子模块指针 bump 到其被测/被发布的精确 commit**，否则该 release 不可复现。此为发布门控检查项。

**例外：** 用户显式要求"更新子模块指针 / bump submodule / 同步主仓指针"时，按要求执行，不受本策略约束。

## 任务状态体系

> 注：本枚举为**任务级**状态（单条原子任务的生命周期），与「报告规范」中的**阶段级**状态枚举（`completed` / `completed_with_warnings` / `blocked` / `partial`）是两套不同维度；二者均含 `blocked`，引用时须注明层级，勿混用。

```
pending → ready → in_progress → blocked → done → skipped → stale
```

---

## Briefing Pack 协议

当主 agent 需要 spawn worker subagent 处理独立子单元（如单个模块的详设）时，必须先生成 Briefing Pack 文件作为 worker 的唯一上下文输入。

**目的：** 将主 agent 的全局上下文压缩为 worker 可独立工作的最小信息包，实现上下文隔离。

**路径规范：**
```
project/inputs/extracted/{stage}/{stage}-brief-{unit_id}.md
```
示例：`project/inputs/extracted/{stage}/sw-ddd-brief-mod-004.md`

**内容结构（5 章固定格式，总计 ≤ 300 行）：**

| 章节 | 内容来源 | 预估行数 |
|------|---------|---------|
| §1 单元架构信息 | 从 SW-ARCH 提取该单元的描述、层级、依赖、baseline_action | ≤ 50 |
| §2 单元接口清单 | 从 SW-IF 提取该单元相关接口的签名和说明 | ≤ 50 |
| §3 基线函数/实现 | 从本地源码（Glob/Grep/Read 工程源根——以 plan frontmatter `project_path` 为准：C 工程 `project/source/app_src/`、MPU `project/source/mpu/app/`）或 baseline-summary 提取已有函数签名 | ≤ 80 |
| §4 关联需求 | 从 SW-SRS 提取 derived_from 对应的需求条目 | ≤ 60 |
| §5 编号规范与质量规则 | DD ID 前缀、输出路径、模板路径、自检清单 | ≤ 30 |

**生成时机：** Phase 2 完成后、Phase 3（批次生成）开始前。主 agent 写完全部 Briefing Pack 后，可丢弃全文档上下文，仅保留模块索引表。

**Worker 使用方式：** Worker subagent 的 prompt 中注入 `Read {briefing_pack_path}` 指令，worker 以此为唯一上下文开始工作，不再加载上游全文档。

---

## 批次编排协议

当需要并行处理多个独立子单元时（如多模块详设/编码），采用批次编排模式。

**批次大小：** 按上下文预算 / I/O 竞争 / 单元体量动态决定，**不设硬上限**。各阶段命令可基于自身负载模型设定批次，以该命令自身定义为准。

**大单元处理：** 单元预估输出 ≥ 2000 行（或函数数 ≥ 80）时，独占一个 worker 槽位，不与其他单元同批

**批次执行循环：**
1. 按优先级排序待处理单元（new → evolve → retain）
2. 按阶段命令自身定义的批次大小取 N 个单元组成一批（`N` 由该命令声明）
3. spawn N 个 worker subagent 并行执行
4. 收集 worker 返回摘要（单元 ID、产出条目数、自检结果）
5. 更新 task file 中对应单元状态为 done
6. 执行批间一致性检查（编号连续性、跨单元引用正确性）
7. git commit 本批产物
8. 重复 2~7 直到全部完成

**断点续传：** task file 为进度持久化载体。新会话中 Orchestrator 读取 task file，跳过 status=done 的单元，从首个 pending 单元所在批次继续。

**Orchestrator 上下文管控：** Orchestrator 不持有 worker 产出内容，仅持有模块索引表 + 批次计划 + worker 返回摘要，确保上下文占用 < 40%。
