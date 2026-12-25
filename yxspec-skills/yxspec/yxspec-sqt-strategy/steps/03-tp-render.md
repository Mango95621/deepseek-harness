
> **本步原则**：章节内容由主 agent 生成、结构由 run.py 确定性裁决，严格分层：模板字段无上游信息时填 TBD — 待项目经理确认，禁止自行简化/合并/省略模板定义字段；基线是预估非逐条实数（实数统计由下游 sqt-tr-analysis §5 承载）；逐条 TR 优先级评定移交下游（评定者=需求拆解者）；本阶段不生成具体用例。功能域行数与 PRD 实际分组一致，禁止硬编码；功能域简称全文档一致——§3.2 范围描述、§5.2.1 来源功能域、§11.3 FD 短码三处可追溯到同一套 §11.3 FD 短码，§3.2 禁止另造描述性缩写。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-strategy --node tp-render \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/specs/sqt-tp project/traceability/mounts/templates/sqt-tp.md.tpl project/specs/sqt-tp/step_capability.md project/specs/sqt-tp/stimulus_observation_map.md project/specs/sqt-tp/peripheral_skill_capability_api.md project/inputs/extracted/sqt-strategy/gate-status.json project/specs/prd project/specs/sys project/inputs/parsed; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（9 项）"
```

**策略：chapter-compose（九类策略章节生成 + SQT-TP 落盘）** —— 章节内容由主 agent（LLM）按模板与 §0 常量权威生成，结构由本步 audit 策略裁决。执行时点 SQT-TR 尚未生成（属下游供给）：层级分配是下游软约束、覆盖基线是预估非实数、逐条 TR 优先级评定移交下游、不生成具体用例。幂等：`project/specs/sqt-tp/sqt-tp-*.md` 主文件已存在且 audit rc 过 → 本步自跳。

**备料（Read 唯一权威，缺任一停步——不凭记忆生成结构）**：

1. `project/inputs/extracted/sqt-strategy/gate-status.json` —— 上游 gate 结论与输入摘要（PRD/SYS-ARCH/IF 源清单、spec_id、WARNING/IF blocked 警告文本）。
2. `project/traceability/mounts/templates/sqt-tp.md.tpl` —— SQT-TP 章节与字段结构**唯一权威**：每条策略条目的章节字段必须与模板完全一致，禁止自行简化、合并或省略模板定义的任何字段；模板字段在上游文档无对应信息时填 `TBD — 待项目经理确认`。
3. `project/traceability/mounts/rules/sqt-constants.md` —— §0.1~§0.26 全链常量**唯一权威**：正文任何「§0.x」引用一律定位此文件对应节，禁止内联复述（后续 tr/case 命令 vendor 引用同一份）。
4. （可选）`project/traceability/mounts/templates/sys-arch.md.tpl` —— 仅理解 SYS-ARCH 输入文档字段结构用。

**输入精读**（PRD 三列三源 / SYS-ARCH / IF 协议源，路径取 `project/specs/prd` / `project/specs/sys` / `project/inputs/parsed` 与上游摘要登记一致）：

- PRD 按功能域表头**同取三列**综合提取：需求 ID（REQ-F-NNNNNN）与功能域归属（业务侧命名）/ 需求描述（业务意图全貌）/ 原始需求来源（解析为 project/inputs/parsed|raw 原始文档锚点，补充语境参数细节）/ 验收准则（逐条，§4.2 预估基线分子来源）/ 量化指标（保留原始数值与精度）。记录功能域列表（供 §5.2.1/§11.3 展开，AI 动态推导，禁止硬编码）。
- SYS-ARCH（若存在）：子系统分解表 / 硬件架构组件 / 系统接口设计 / 系统状态机。
- IF 协议源（口径同上游 Gate 3）：按 `project/traceability/mounts/rules/sqt-constants.md` §0.26 计数合法 cmd_id 总数（只计已定义指令行；预留/管理帧/非 cmd_id 下行通道不计），§7.4.1 登记来源节号与排除项。
- **§7.4.1 排除项节号口径（F-004）**：§0.26 要求该槽位填**协议文档表节**——排除项的「来源节号」必须是**被引协议文档自身的节号**；引用其他文档（SQT-TR / PRD / SYS-ARCH 等）的节号时**必须带文档限定词**（如「另见 SQT-TR §3.7 范围外登记」），**禁止把外部文档的裸节号搬入该槽位**（裸节号会被读作协议文档节号，指向错误对象）；排除依据词（「范围外 / 不实现 / 不使用」）必须能在 raw 原文找到同义声明，禁止凭印象加词。
- **溯源与知识库**（源执行纪律 6）：需检索 `project/inputs/raw` 或 `project/inputs/baselines` 范围内源资料时，先读 `project/knowledge/index.md` 定位候选源行，再按出处跳源文件；该文件不存在或对应条目为空则回退直接检索。

**章节生成（旧 Step 3~11 逐节，按模板章节顺序产出）**：

- **§3/§4 测试范围与覆盖基线**（Step 3/4）：被测对象从 SYS-ARCH 子系统分解表提取并评估测试相关性；需求覆盖范围按三分法预估 PRD 验收准则数 + 协议合法 cmd_id 数的覆盖基线；接口测试范围从 SYS-ARCH 接口表提取；排除范围明确不在本轮范围及理由。**§4.4 排除范围须区分两类**：① **永久范围外**（`project/config/yxspec.json` 的 `product_scope.out_of_scope`，产品不做）；② **暂缓**（伪需求清单 `project/specs/sqt-tp/pseudo-requirements.md`，模板 `templates/pseudo-requirements.md.tpl`——**需求保留在 PRD、后续版本要做，本次测试链不生成**）。该清单由下游 `sqt-tr-analysis` 范围门与 `sqt-case-design` 消费；**文件缺失即下游跳过该来源、不阻塞**。分类口径必须与 §0.1 三分法完全对齐（归类优先级 IF>NFR>FUNC，预估级分类仅依赖 §0.1）；NFR 8 子类清单见 §0.2，必须全部出现，OTHER 兜底行无匹配时保留 0 条行不得删除。§4.2 填 10 行骨架 + OTHER 兜底行（大类/子类/预估需求数量/ASIL分布/测试覆盖策略）；**基线口径**：FUNC/NFR 按 PRD 验收准则数分类预估，IF 按协议合法 cmd_id 总数预估（§0.26 计数口径）；本表是全文档 cmd_id 数量唯一权威声明位置，§7.4.1/§11.2 提及时标「口径见 §4.2」不重复展开。
- **§5 层级分配**（Step 5）：测试层级枚举与语义以 §0.9 为全链唯一权威（{MIL, SIL, HIL, SIL+HIL, 实车, 台架} 单值或组合，TP 不得另立）；模板 §5.1 仅承载本项目工具链落地。§5.2.1 FUNC 按 PRD 功能清单逐行展开（功能域数量与 PRD 实际分组一致，TR-ID 范围列填「待 sqt-tr-analysis 完成后回链」）；§5.2.2 NFR 8 子类逐行填层级与 ASIL 约束（SAFE 的信息安全类强制实车验证，安全机制全覆盖量化见 §0.4）；§5.2.3 IF 按协议/总线类型逐行。此分配是下游软约束（TR「测试层级」在本步分配的域内取值）。
- **§6 方法策略**（Step 6，四板块；各表列结构以模板 §6 的 AI_FILL 为唯一权威，不内联表结构）：§6.2 分层定义核心约束——逐条武器唯一数据源是 SQT-TR（下游直供，本节不重复罗列），只定义下游强制遵守的三类方法论决策（武器→Gherkin Logic 结构落地 / oracle 来源归属 / 台架能力裁剪）；§6.2.1 FUNC 三表（(a) 主武器→Logic 结构落地映射，武器取值域权威 §0.10；(b) 逐功能域 oracle 来源——观测点非平凡者登记 stimulus_observation_map.md 并引用其行；(c) 台架方法裁剪）；§6.2.2 NFR 8 子类逐行填采样/容差准则 + 标准依据 + 台架可行性（PERF 多负载四档用词见模板 §6.2.2 PERF 行）；§6.3 PCT——§6.3.0 前置约束 + §6.3.1~§6.3.8 八条原则完整正文与观察者视角约束以模板 §6.3 AI_FILL 为唯一权威；方法缩写对照权威 §0.10，禁幽灵缩写。
- **§8 环境架构与外设能力**（Step 7/8）：§8.1 环境分层模型（三层栈 + 被测边界，统一分层文字单一权威）；§8.2 Mock-DUT 主从关系与观察者视角原则（完整正文以模板 §8.2 为全链单一权威，产出须含完整主从表 + 该 Mandatory 段落并明确为下游强制遵守项）；§8.3 Mock/真机模式（每通道两种模式及切换）；§8.4 环境规格。**执行前必须 Read `project/specs/sqt-tp/peripheral_skill_capability_api.md`**（外设能力 API 权威）：§8.5 拓扑总图（ASCII，分层骨架取 §8.1，DUT 类型与通道按 SYS-ARCH 裁剪，宽度 ≤ `70` 字符）；§8.6 外设能力索引（类别骨架以模板 §8.6 为准，行集按能力清单动态推导——每种外设能力标注项目适用性：必需/可选/不适用）；§8.7 外设依赖矩阵（每测试类别匹配必需/可选外设；自动化可行性以「能否通过 API 接口调用实现」为准，无法实现标 `[需人工介入]` 或 `[需新增API]`）。观测点非平凡的协议接口（DUT 产物字段名/上报通道/触发指令需查表才能确定者）在 §6.4/§7.4 消费 `project/specs/sqt-tp/stimulus_observation_map.md`，缺对应行时登记 capability_gap。
- **§10 优先级框架**（Step 9）：只定义评估**框架**（频率 × 影响范围 → P 级矩阵 + 通过率门槛）与**域/协议级预标注**；取值域/维度判据/门槛权威 §0.12.1，5 域边界与「禁止跨域以 P 值对应」见 §0.12（本框架属 tc_priority 域）；**逐条 TR 优先级评定移交下游 sqt-tr-analysis §4（D1a：评定者=需求拆解者）**，本阶段不逐条打分。§10.4 按功能域/NFR 子类/协议类型给典型频率与影响范围倾向、预期优先级分布、评估依据。
- **§11 用例生成策略**（Step 10）：**不在本阶段生成具体用例**，只定义下游生成所遵循的策略框架。§11.2 用例生成模型七项规则 + 用例数公式与编号格式以模板 §11.2 表为唯一权威（编号格式权威 §0.7；IF 完备性本时点以协议合法 cmd_id 为主基线，TR-IF 为下游完成后的补充下限）；§11.3 功能域映射表（行数与 PRD 实际分组一致禁止硬编码，FD 短码格式权威 §0.3；「TC-FUNC 子章节锚点」列填下游 TR/TC 分文件锚点非本 TP 章节号）；§11.4 AI 可执行性结构化字段 + 用例与 Step 职责切分（单位归一化/字段别名映射由 step 库承担，TC 出现 raw byte/内部嵌套路径视为反例）；§11.5 已知缺陷与能力缺口标签生命周期（含义/入列/清退/是否计入自动化率以模板 §11.5 为准，取值域权威 §0.15；§11.5.2/§11.5.4 固定正文逐字保留）。
- **§12 特殊要求**（Step 11）：§12.1 信息安全（PRD 安全/容错验收准则 + SYS-ARCH 安全机制提取安全等级分布，安全机制全覆盖；PRD 未标注安全等级填 `TBD — 待澄清`）；§12.2 法规合规；§12.3 网络安全；§12.4 性能/压力；§12.5 长期稳定性。

**落盘（旧 Step 12）**：

```text
目标：project/specs/sqt-tp/sqt-tp-<spec_id>.md（spec_id 取自 project/config/yxspec.json，禁止硬编码）
按模板逐章节生成；单次 Write ≤ 50 行，超出用 Edit 追加
字段结构以 project/traceability/mounts/templates/sqt-tp.md.tpl 为唯一权威，禁止省略任何字段
```

生成后回头自检：① **§7.4.1 排除项节号归属（F-005）**：逐条排除项核对「节号 = 协议文档表节」且该节或其子树正文含被排除对象（含 `0xNN` ↔ `NNH` 写法归一）、跨文档节号均带文档限定词——可对照 SQT-TR §3.7「协议文档章节」列逐项比对（该列是既有正确引源）；② §3.2 与 §11.3 功能域简称逐一对应（FD 短码 §0.3 格式，三处一致——§3.2 范围描述 / §5.2.1 来源功能域 / §11.3 FD 短码；§3.2 禁止另造描述性缩写）。IF 类 blocked（上游警告）时 §7.4.1 显式登记阻塞原因与缺失协议清单，不静默。

**跨阶段权威资产骨架（strategy 阶段建骨架，本步产出职责声明）**——同目录三份文件是跨阶段权威**输入**而非普通产物，本步只保证骨架就位（已存在则不覆盖语义内容）：

| 资产 | 骨架职责 | 下游消费 |
|---|---|---|
| `project/specs/sqt-tp/step_capability.md` | step 域清单与 step 表达式契约骨架（§11.4 Step 依赖列引用） | sqt-case-design / sqt-script-gen |
| `project/specs/sqt-tp/stimulus_observation_map.md` | 「激励 step → 观测点定位/判据类型/verified 状态」映射表骨架（§6.3.8 test oracle 落地载体） | sqt-case-design 强制查表 |
| `project/specs/sqt-tp/peripheral_skill_capability_api.md` | 外设能力 API 接口定义骨架（§8.5~§8.7 判定权威） | 本步 §8 + sqt-script-gen |

> 并行话术（有需求类别/子系统需并行处理时，把**子表生成**交给通用 fresh subagent）：本单元内全部待派子表**在同一批次发出**——一条消息里发齐该窗口内所有 subagent 调用（或全部 `run_in_background` 后统一等待结果），**禁止逐个派发后逐个阻塞等待**；子表数 >1 时必须这样发。派发是盲派发：brief 机械拼装（章节范围/输入路径/权威常量与模板路径/产物路径/完成判据 = output contract），subagent 只产出自己 contract 内的子表内容，不写任务文件、不改流程状态、**不回传正文（瘦回报：终局只回状态词 + 计数 + 产物路径）**；返回后由主 agent 定点读取校验结构并对账。brief 以 `prompt_file` + `prompt_sha256` 交付——subagent 首个动作核对 sha256，不符立即 `failed/prompt_hash_mismatch` 上报、不猜测继续；同一工作单元同参数重派，拼装须逐字节一致（同 hash）。
> 幂等：主文件 + 三份资产齐备且 audit rc 过 → 自跳；PRD/SYS-ARCH 更新后删除主文件重跑（三份资产语义内容保留，仅骨架缺失时补建）。

**策略：structure-check（SQT-TP 结构自检）** —— 生成后的机械裁决（rc≠0 停步修正后重跑本步；WARN 不停步但须显式复述）。语义级阶段约束（层级全覆盖/方法匹配完整性/观察者视角强制等）由生成时自检与 review 阶段审查承载，本脚本只判结构：

```bash
python3 project/traceability/mounts/scripts/audit.py \
  --sqt-tp-dir project/specs/sqt-tp --tp-glob "project/specs/sqt-tp/sqt-tp-*.md" \
  --spec-config project/config/yxspec.json --template project/traceability/mounts/templates/sqt-tp.md.tpl \
  --required-sections "1,2,3,4,5,6,7,8,10,11,12" \
  --fd-anchor-section 11.3 \
  --fd-early-section 3 \
  --assets "step_capability.md,stimulus_observation_map.md,peripheral_skill_capability_api.md" --out project/inputs/extracted/sqt-strategy/tp-structure-audit.json --json
```

五类机械判定：

| # | 判定 | 判据 | 失败处置 |
|---|---|---|---|
| 1 | 章节存在性 | `1,2,3,4,5,6,7,8,10,11,12` 各章级标题在主文件命中（§9 号位作废跳号，按模板冻结结构） | rc=1：补齐缺失章节（内容对照模板 AI_FILL，不得空壳） |
| 2 | 占位残留 | 主文件无 `AI_FILL` 提示残留、无双花括号模板占位泄露（frontmatter `{spec_id}` 字段占位除外） | rc=1：逐处回填或删除残留 |
| 3 | FD 短码三处一致 | §3 早期范围章节提及的功能域简称行数 vs `11.3` 功能域映射表行数可对齐（不一致仅 WARN——语义对齐归 review 深查） | WARN：回头修正 §3.2 缩写，禁止另造描述性缩写 |
| 4 | 权威资产骨架 | `step_capability.md,stimulus_observation_map.md,peripheral_skill_capability_api.md` 三份跨阶段权威输入在 `project/specs/sqt-tp` 存在且非空（骨架即可；已存在语义内容不覆盖） | rc=1：按 chapter-compose 资产职责补建骨架 |
| 5 | IF 阻塞登记 | 上游 `project/inputs/extracted/sqt-strategy/gate-status.json` 记 `if_blocked=true` 时，主文件 §7 须含协议输入源缺失登记（WARNING 字样） | rc=1：补 §7.4.1 阻塞登记（缺失协议清单），不静默 |

`--json` 计数（sections_present / placeholder_leaks / fd_rows_early / fd_rows_anchor / assets_present / if_blocked_registered）抄进步指标台账；自检留痕落 `project/inputs/extracted/sqt-strategy/tp-structure-audit.json`，post 门控可检。

> 全部通过 → 本步完成，`--next` 进 cr-finalize。禁止在 audit 不过时自报完成（不制造假成功）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/sqt-strategy/tp-structure-audit.json project/specs/sqt-tp project/specs/sqt-tp/peripheral_skill_capability_api.md project/specs/sqt-tp/stimulus_observation_map.md project/specs/sqt-tp/step_capability.md; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（5 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-strategy \
  --node tp-render --outputs "project/inputs/extracted/sqt-strategy/tp-structure-audit.json project/specs/sqt-tp project/specs/sqt-tp/peripheral_skill_capability_api.md project/specs/sqt-tp/stimulus_observation_map.md project/specs/sqt-tp/step_capability.md" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-strategy \
  --node tp-render --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
