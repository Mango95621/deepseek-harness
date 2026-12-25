---
name: project-bootstrap
description: |
  项目切换引导：在新代码库上复建"代码逆向"全链能力（代码→SRS→PRD、代码→ARCH）。当用户说"切换项目"、
  "接入新项目/新仓库"、"给这个项目建立 code-to-srs"、"建立 SRS 逆推 PRD"、"生成这个项目的
  架构约束"、"建立代码反推架构文档 code-to-arch"、"初始化逆向文档能力"时触发。
  五阶段：①探测新项目机制画像（框架注册/进程边界/工具库/日志/IPC/共享属性/构建裁剪/架构文档类型）
  ②按资产包落成该项目的 code-to-srs skill（含分 agent 滑窗盲派发编排，render/collect 脚本直接复用）
  ③按资产包落成 swr-srs-to-prd skill（SRS→PRD 逆向提升第二级；PRD 模板与锚点规格自包含蓝图）
  ④按 arch-doc-types 资产包落成 code-to-arch skill（as-built 架构文档反推；chapter-spec 章节变体按
  画像机械裁剪，每代码基一实例：MPU 无后缀 / MCU -mcu，与②③处理范式统一）
  ⑤按模板生成该项目的架构约束文档（7 条款骨架，全部事实 grep 可复现）。
---

# 项目切换引导：建立 code-to-srs、swr-srs-to-prd、code-to-arch 与架构约束

## 1. 适用场景与产出

把一个**新嵌入式 C 项目**接入"代码逆向"工作流，产出五件套：

| 产出 | 位置 | 说明 |
|------|------|------|
| ① 项目机制画像 | `<新项目>/project/inputs/extracted/code-to-srs-mpu/mechanism-profile.md`（MPU）/ `code-to-srs-mcu\mechanism-profile.md`（MCU；或用户指定处） | Phase 0 探测报告，②③④⑤的公共输入；**每代码基一份**（MPU/MCU 各一）；受控事实基线（非草稿，随该侧 code-to-srs 产物目录落位） |
| ② code-to-srs skill | `<新项目>/.agents/skills/code-to-srs/` | 按 `assets/` 蓝图落成，含分 agent 编排 |
| ③ swr-srs-to-prd skill | `<新项目>/.agents/skills/swr-srs-to-prd/` | 按 `assets/` 蓝图落成（Phase 1B；SRS→PRD 逆向提升，输入衔接 ② 的 SRS 成品） |
| ④ code-to-arch skill | `<新项目>/.agents/skills/code-to-arch/`（MPU）与 `code-to-arch-mcu/` | 按 `assets/arch-doc-types/` 资产包落成（Phase 1C；as-built 架构文档反推，每代码基一实例） |
| ⑤ 架构约束文档 | `<新项目>/project/inputs/baselines/implicit-swe-arch/arch-constraints-mpu.md`（MPU）/ `arch-constraints-mcu.md`（MCU） | 按 `references/arch-constraints-template.md` 填充；反推产物，归 `implicit-*` 派生基线族，与 as-built 架构文档同目录 |

**方法论来源**：实战沉淀（29 进程识别 + code-to-srs skill + 架构约束 V1.0），通用部分已抽占位符，项目特化点全部由 Phase 0 探测结果驱动。swr-srs-to-prd 蓝图沉淀自首建：PRD 文档模板与锚点体系（FC 功能域 / NFR 子锚点 / id_format_spec）vendor 自 yxspec-prd-analysis 并自包含（规避项目层锚点模板缺参数段问题）；编排协议（滑窗盲派发 / mailbox / watchdog）与 code-to-srs 同源，仅收口检查由 boundary 换为 leak（层级泄漏）。code-to-arch 蓝图（arch-doc-types/aspice-swe2）沉淀自 tbxs15 首建（2026-09-29）：文档章节体系归纳自三份存量 SWE.2 架构文档形态样本（示例项目 TBOX / 示例项目 BCM / 示例 仪表盘）的共同骨架，章节变体机制由双机制画像（注册表宏/超级循环/RTOS 线程三形态）实测驱动。

## 2. 核心原则

1. **机制先于文档**：一切条款/流程必须锚定新项目的真实机制（探测不到的条款宁缺毋滥，标注 N/A）。
2. **事实可复现**：架构约束里每个 API 名/宏/容量/路径都要能 grep 复现；探测阶段就要核实，禁止凭相似项目经验脑补。
3. **通用与特化分离**：分 agent 编排协议（`references/agent-dispatch-protocol.md`）与五个脚本（`scripts/yxspec_bootstrap_render_prompt`、`scripts/yxspec_bootstrap_collect_check`（SRS 侧）、`scripts/yxspec_bootstrap_scan_srs`、`scripts/yxspec_bootstrap_collect_check_prd`（PRD 侧，落地时改名）、`scripts/yxspec_bootstrap_check_structure`（ARCH 侧结构校验））是**项目无关**的，直接复用；扫描脚本正则/分组表/域映射/追溯字段语义是**项目特化**的，按画像适配。

## 3. 执行流程

### Phase 0: 项目机制探测

按 `references/probe-playbook.md` 十项清单逐项探测（框架注册机制、进程/入口、模块 ID、边界权威源、工具库、日志宏、IPC、共享属性、构建裁剪、**架构文档类型**），产出**机制画像表**；**每代码基执行一次**（多代码基项目 MPU/MCU 各一份画像，后续各阶段按侧实例化）。

关键判定（决定 ②③ 的形态）：
- 注册机制是"自注册+order 表"、"显式注册表"还是"无框架裸 main"——决定进程边界的权威源与扫描脚本写法；
- 无框架项目：模块边界退化为"目录/链接库"边界，架构约束 §装配条款降级为目录与链接约束，画像中注明。

### Phase 1: 落成 code-to-srs skill

1. 复制本 skill `scripts/yxspec_bootstrap_render_prompt`、`scripts/yxspec_bootstrap_collect_check` 到目标 skill（byte-faithful，禁止改动）。
2. 复制 `references/boundary_rules.json` 到目标 skill `references/`，并**按机制画像特化**：A~D 类的 `modules` 列表替换为该项目的模块 ID 体系（A=平台机制模块、B=内部数据中间件、C=文件/日志设施、D=测试调试模块；无对应类别则置空数组）；`keep_whitelist` 填该项目的电源/安全核心类模块；规则文本（A~F 类定义/action/judge_order/scopes）保持不动。目标 skill 的 SKILL.md §2.5、worker prompt R1~R5、`yxspec_bootstrap_collect_check --check boundary` 三层共同引用该文件。
3. 复制 `assets/sw-srs.md.tpl`（模板本身通用；仅按画像调整 §1.3 术语与"实现追溯"字段语义）。
4. 按 `assets/code-to-srs-skill.template.md` 生成 SKILL.md：填充占位符（扫描命令、模块 ID 头文件、特性开关文件、分组表、输出目录、提交规则、keep_whitelist 描述）——占位符清单见模板头部映射表。生成的 SKILL.md 必须包含 §2.5 需求边界判定（A~F 类三层执行）与 `--scope` 参数（缺省 business）。
5. 按 `assets/srs-worker-prompt.template.md` 生成 worker prompt（锚点体系不变：`{group_id}{group_name}{spawn_dir}{template_file}{mining_guide}{epoch}`；bootstrap 占位符 {{MIDDLEWARE_MODULES}}/{{KEEP_WHITELIST_SHORT}} 按画像填充，无中间件层删 R3 整条）。
6. 按 `assets/field-mining-guide.template.md` 生成 15 字段挖掘指南：把 通用 特化证据源（topic_def/spp_usage/osia）替换为画像中该项目的对应物。
7. 编写进程扫描脚本 `scripts/scan_processes.sh`：按画像的注册机制改写抽取正则（范本见 playbook 第 2 项；显式注册表型改抽注册表函数体；无框架型改抽可执行 Makefile/CMake target + 链接库）。
8. **冒烟验证**（四项全过才算建成）：
   - 扫描脚本跑通且进程清单数与人工 `find` 一致；
   - 用 yxspec_bootstrap_render_prompt 渲染 worker prompt 一次：rc=0、零残留锚点、重渲染同 sha256；
   - `yxspec_bootstrap_collect_check --check params` 对样例 params.json 通过；
   - `yxspec_bootstrap_collect_check --check boundary --swrs-file <任一含条目样式的 md>` 跑通（报告型 rc=0；特化后的 boundary_rules.json 已被正确解析）。

### Phase 1B: 落成 swr-srs-to-prd skill（SRS→PRD 逆向第二级）

与 Phase 1 同源同协议（同一套 render/collect 机制、同款滑窗盲派发），上游输入衔接 ② 的 SRS 成品。目标 skill 共 9 个文件，全部有蓝图，缺一即验收不通过：

| 目标文件（`<新项目>/.agents/skills/swr-srs-to-prd/`） | 蓝图来源（本 skill） |
|---|---|
| SKILL.md | `assets/swr-srs-to-prd-skill.template.md`（占位符映射表见模板头部） |
| prompts/prd-worker-prompt.md | `assets/prd-worker-prompt.template.md`（9 锚点体系不变） |
| references/prd.md.tpl | `assets/prd.md.tpl`（通用，原样复制） |
| references/prd-anchor-spec.yaml | `assets/prd-anchor-spec.template.yaml`（三处特化，见步骤 3） |
| references/field-mapping-guide.md | `assets/field-mapping-guide.template.md`（特化 §3 通道推断表） |
| references/boundary_rules.json | `assets/boundary-rules-srs-to-prd.template.json`（特化见步骤 4） |
| scripts/yxspec_bootstrap_render_prompt | `scripts/yxspec_bootstrap_render_prompt`（byte-faithful，与 ② 共用同源） |
| scripts/yxspec_bootstrap_scan_srs | `scripts/yxspec_bootstrap_scan_srs`（byte-faithful，SPEC_ID 无关） |
| scripts/yxspec_bootstrap_collect_check | `scripts/yxspec_bootstrap_collect_check_prd`（复制后**改名** yxspec_bootstrap_collect_check；其 leak 检查按相对路径读目标 skill 自己的 references/boundary_rules.json） |

步骤：

1. 复制三个脚本（yxspec_bootstrap_render_prompt / yxspec_bootstrap_scan_srs 原名，yxspec_bootstrap_collect_check_prd → yxspec_bootstrap_collect_check），与分发件 sha256 一致，禁止顺手改动。
2. 复制 `assets/prd.md.tpl` 原样到目标 `references/prd.md.tpl`；仅按画像调整模板 §2.1"产品形态"的 AI_FILL 提示词（双花括号运行期变量保留）。
3. 按 `assets/prd-anchor-spec.template.yaml` 生成 `references/prd-anchor-spec.yaml`，三处特化：
   - `srs_domain_hints`：由 Phase 1 生成的 code-to-srs 分组表**逐组推导**——每个 SRS 功能域一行，`fc` = 该域进程/模块语义匹配 functional_class.keywords 的结果（一域可映射多 FC，如"NGTP 链路管理（含 TLS）"→ 蜂窝通信+安全认证）；域级 hints 只是起点，条目级归属由 worker 按关键词复判；
   - `external_iface_whitelist.protocols`：画像对外协议清单（IPC 探测项 + 协议佐证文档）；内部核间/片间协议不列入，但其承载业务照常立项；
   - `product_type` 与 FC/NFR 子锚点增删：无对应能力的 FC 域**保留域**（FC 编号是产品需求分类体系，不随单项目实现裁剪；条目为空是正常逆向结论），在目标 SKILL.md 注记"无模块不建组走 [SRS-NO-SOURCE]"。
4. 按 `assets/boundary-rules-srs-to-prd.template.json` 生成 `references/boundary_rules.json`：`keep_whitelist.modules` **与 ② 侧 boundary_rules.json 的 keep_whitelist 同源一致**（改一处必改两处）；`leak_patterns.patterns` 按本项目机制专名增删（与 worker prompt R1 的内部接口专名同步）；规则结构（classes/actions/scopes）保持不动；删除 `_bootstrap_note` 键。
5. 按 `assets/field-mapping-guide.template.md` 生成 `references/field-mapping-guide.md`：§3 通道推断表按本项目物理通道改写（证据特征列换成实际协议/进程专名）；§6 改写示例优先替换为本项目实际 SWR→REQ 例。
6. 按 `assets/swr-srs-to-prd-skill.template.md` 生成 SKILL.md——分组表 P01~Pxx 由 srs_domain_hints 聚合（每组吸收 SRS 条目 ≤60、总组数 8~12、每 FC 域至少归属一组）；再按 `assets/prd-worker-prompt.template.md` 生成 worker prompt（`{{EXTERNAL_PROTOCOLS}}`/`{{KEEP_WHITELIST_SHORT}}`/`{{INTERNAL_IF_TERMS}}` 须与锚点规格、boundary_rules 一致）。生成后删除各模板头部 BOOTSTRAP/占位符注释块。
7. **冒烟验证**（四项全过才算建成）：
   - `yxspec_bootstrap_scan_srs` 对含条目样式的 md rc=0（对骨架 md rc=2 属预期准入行为）；
   - `yxspec_bootstrap_render_prompt` 渲染 worker prompt 一次：rc=0、9 个锚点零残留、重渲染同 sha256；
   - `yxspec_bootstrap_collect_check --check params` 对样例 params.json（fc_list/srs_sections 非空）通过；
   - `yxspec_bootstrap_collect_check --check leak` 对含 REQ-F 行的样例 md 报告型 rc=0（特化后的 boundary_rules.json 被正确解析）。

### Phase 1C: 落成 code-to-arch skill（代码反推 as-built 架构文档，每代码基一实例）

与 ②③ 同源同协议（render_prompt/collect_check 复用、同款滑窗盲派发），事实源 = Phase 0 机制画像。**与 Phase 1 的本质差异是边界极性反转**：平台机制在 SRS 侧是排除项（A 类 drop），在 ARCH 侧是建档内容（§装配/§调度章主体）。**分侧处理与 ②③ 统一**：模板与规则侧别无关，每代码基实例化一次（MPU 无后缀 / MCU `-mcu`）。

目标文件（`<新项目>/.agents/skills/code-to-arch[-mcu]/`）与蓝图对应：

| 目标文件 | 蓝图来源（本 skill） |
|---|---|
| SKILL.md | `assets/code-to-arch-skill.template.md`（占位符映射表见模板头部） |
| prompts/arch-worker-prompt.md | `assets/arch-worker-prompt.template.md`（6 锚点体系不变） |
| references/chapter-plan.md | 按 `assets/arch-doc-types/<doc-type>/chapter-spec.yaml` 裁定生成（步骤 2，**人审硬停点**） |
| references/sw-arch-asbuilt.md.tpl | `assets/arch-doc-types/<doc-type>/sw-arch-asbuilt.md.tpl` 按 chapter-plan 机械剪裁（VARIANT 块删净、章节重排号） |
| references/boundary_rules.json | `assets/boundary-rules-arch.template.json`（V/P/D 类 dirs 按画像特化，S 类兜底；落成后删 `_bootstrap_note`） |
| references/structure-guide.md | chapter-spec 各章 evidence/guide 的实例化（证据源换本项目实际路径） |
| scripts/yxspec_bootstrap_render_prompt、yxspec_bootstrap_collect_check、yxspec_bootstrap_check_structure | `scripts/` 同名文件（byte-faithful；boundary 检查不适用于 arch 侧） |
| scripts/scan_arch.sh | 按画像编写（注册表抽取+目录规模+开关表；MCU 侧前置转码与工程在编清单抽取） |

步骤：

1. **选 doc-type**（Phase 0 第 10 项结论，缺省 `aspice-swe2`）：三源判定已记入画像，此处确认并写入 chapter-plan 头部。
2. **生成 chapter-plan.md（章节装配单）**：按 chapter-spec.yaml 的 when/variants 对照画像字段逐章裁定——保留（用哪个变体）/ 降级并入 / 删除（N/A + 画像条目号依据）；每章填 evidence 数据源与验收门。多代码基项目两份 plan 一起送审（一次看清侧间一致性）。**plan 未获用户确认不得进入步骤 3。**
3. 按 plan 机械剪裁 `sw-arch-asbuilt.md.tpl` 成实例模板：删未命中 VARIANT 块与未命中条件章、按剩余章重排编号；剪裁后 `grep -c 'VARIANT('` = 0。
4. 复制三脚本（byte-faithful，与分发件 sha256 一致，禁止顺手改动）。
5. 特化 `boundary_rules.json`（V/P/D 类 dirs + trace_unit_convention 按画像；落成后删 `_bootstrap_note`）。
6. 按 `code-to-arch-skill.template.md` 生成 SKILL.md（占位符映射见模板头部；分组表=结构域，P 类平台机制域不派组、其素材进横切章并注明）；按 `arch-worker-prompt.template.md` 生成 worker prompt（`{{TRACE_SEMANTICS}}`/`{{VENDOR_DIRS_SHORT}}`/`{{REG_HINT}}` 按画像填充，锚点与 --map/--require 严格对应）。生成后删除各模板头部 BOOTSTRAP/占位符注释块。
7. 编写 `scripts/scan_arch.sh`（按画像注册机制改写抽取正则；产出直接供文档机器段引用）。
8. **冒烟验证**（四项全过才算建成）：
   - scan_arch.sh 跑通且模块/注册表计数与人工 `find` 一致；
   - chapter-plan 对 chapter-spec 章节清单全覆盖（每章三态之一，无遗漏）；
   - `yxspec_bootstrap_render_prompt` 渲染 worker prompt 一次：rc=0、6 锚点零残留、重渲染同 sha256；
   - `yxspec_bootstrap_check_structure --plan <chapter-plan> --tpl <剪裁后模板>` rc=0（plan 一致 + VARIANT 残留 0 + MACHINE 围栏配对）。

### Phase 2: 生成架构约束文档

按 `references/arch-constraints-template.md` 执行：

1. 逐条款填充：模板中 `{{...}}` 为填充占位、`<!-- GUIDE: ... -->` 为挖掘提示（**生成成品时必须全部删除**，收尾 `grep -c '<!-- ' ` 归零）。
2. 每条款的规则表（R/U/C 编号）、❌/✅ 示例、合规清单必须保留——这是条款模式的骨架，同类参考文档均为此形态。
3. 事实自检：抽查每条款 ≥2 个 API/宏/数值，grep 复现；无法核实的写进文末"待确认"而不是编造。
4. 交付前把画像表与约束文档互相引用（约束文档头注明事实基线 = 画像探测时间点 + 代码版本）。

### Phase 3: 验收清单

- [ ] 机制画像十项全覆盖（或显式 N/A + 原因）；多代码基项目每代码基一份画像
- [ ] code-to-srs skill 结构完整（SKILL.md + prompts + references×3（sw-srs.md.tpl / field-mining-guide / **boundary_rules.json 已特化**）+ scripts×3）且冒烟四项通过
- [ ] SKILL.md 含 §2.5 需求边界判定（A~F 类三层执行）+ `--scope` 参数；worker prompt 含 R1~R5 与 borderline 上报
- [ ] swr-srs-to-prd skill 结构完整（SKILL.md + prompts + references×4（prd.md.tpl / prd-anchor-spec / field-mapping-guide / boundary_rules）+ scripts×3，共 9 文件与蓝图逐一对应）且冒烟四项通过
- [ ] doc-type 已按 Phase 0 第 10 项判定（三源依据留痕；缺省 aspice-swe2 须注明）
- [ ] 每代码基 chapter-plan.md 已人审；对 chapter-spec 全章节三态裁定无遗漏
- [ ] code-to-arch(-mcu) 结构完整（SKILL.md + prompts + references×4 + scripts×4，与 Phase 1C 蓝图表逐一对应）且冒烟四项通过
- [ ] 边界极性正确：arch 侧 boundary_rules.json 为 V/P/S/D 四类（非 A~F 排除）；P 类平台机制内容落在装配/调度章
- [ ] （多代码基）各实例 chapter-plan 独立裁定；跨芯片章双侧互引且对称性核对门在两侧 SKILL.md 均已声明
- [ ] 锚点规格自包含且三处特化到位：srs_domain_hints 域数 = code-to-srs 分组表域数；external_iface_whitelist 与画像对外协议清单一致；keep_whitelist 与 ② 侧同源；worker prompt 含 R1~R5 与 borderline 上报
- [ ] 架构约束成品：无残留占位符（`grep -c '{{'` = 0）、无 GUIDE 注释、条款事实抽查可复现
- [ ] 两份产物已按新项目的仓库规则提交（或明确告知用户提交方式）

## 4. 踩坑清单

| # | 坑 | 规避 |
|---|---|------|
| 1 | 拿 通用 机制脑补新项目（如假定都有 g_module_order） | Phase 0 先跑 playbook 第 2 项，确认注册机制再定形态 |
| 2 | 脚本被"顺手改了几行" | render/collect 必须与源 sha256 一致；要改就在目标项目里复制后改并留记录 |
| 3 | 约束文档抄 通用 词（osia/spp 等）出现在新项目 | 模板填充后全文 grep 项目专名残留（osia/spp/liteipc/MODULE_ID 等） |
| 4 | 行尾 CRLF 污染脚本变量 | 扫描脚本提取配置值后 `tr -d '\r'`（通用 实战踩过：产品名带 \r 导致路径拼接失效） |
| 5 | worker prompt 残留锚点派发 | `--require` 全锚点覆盖，rc=3 拒绝派发（协议见 agent-dispatch-protocol.md） |
| 6 | 新项目无文档目录约定 | 询问/沿用最接近的 docs 目录；产物路径写进画像表 |
| 7 | boundary_rules.json 原样照抄 通用 模块清单 | A~D 类 modules 必须按画像特化为新项目模块 ID；特化后跑冒烟第 4 项验证解析 |
| 8 | 落地的 skill 丢失边界层（只复制了旧版 SKILL.md/prompt） | 以本 skill assets/ 模板为准生成，验收清单第 3 条专项检查 §2.5/R1~R5/--scope 三要素 |
| 9 | swr-srs-to-prd 在 SRS 骨架态被误判为坏 skill | Phase 0 `yxspec_bootstrap_scan_srs` rc=2 是预期准入行为（先跑完 code-to-srs 再跑 PRD 侧），不是缺陷 |
| 10 | srs_domain_hints 直接抄示例项目的 14 域表 | 必须从本项目 Phase 1 分组表逐组推导；域数/域名由本项目 code-to-srs 决定 |
| 11 | 两侧 boundary_rules.json 的 keep_whitelist 不同步 | PRD 侧 keep_whitelist 从 code-to-srs 侧同源复制（modules+fc），改一处必改两处 |
| 12 | 新项目锚点规格误指项目层锚点模板 | prd-anchor-spec.yaml 是自包含单点权威（项目层模板常缺 nfr_sub_anchors/id_format_spec 段）；worker prompt 已声明禁读项目层锚点 |
| 13 | PRD 生成期描述列残留实现专名（模块宏/内部消息/0x 命令） | 三层防线：worker R1~R5 + merge `--check leak` 复跑归零 + leak_patterns 按本项目专名增删（踩坑 7 同思路） |
| 14 | 拿 SRS 侧 boundary_rules 直接改造成 arch 侧（保留 A~F 排除逻辑） | 极性反转：arch 侧 V/P/S/D 四类，平台机制=建档内容；以 `assets/boundary-rules-arch.template.json` 为准 |
| 15 | chapter-plan 未人审就剪模板开跑 | Phase 1C 步骤 2 为硬停点；多代码基项目双侧 plan 一起送审 |
| 16 | external-blob 型 Boot 镜像被脑补内部逻辑 | 只写可观察契约（地址/大小/合并钩子/标志区）；未知进附录B 待确认 |
| 17 | 双侧项目只跑一侧就定稿跨芯片章 | 对称性核对门：帧头/波特率/命令码数与对端逐项一致，不一致停步上报 |
| 18 | 团队仓工作树未提交修改被 pull 回退（drift 丢失） | 修改团队资产后尽快走 teamai-push；push 源是安装副本（.agents/skills），团队仓工作树仅作镜像——提交前以安装副本内容为准核对 |
