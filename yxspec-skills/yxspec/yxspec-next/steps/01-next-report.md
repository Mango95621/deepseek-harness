
> **本步原则**：零交付物落盘：不建索引、不落状态快照、不改任务文件、不自动执行被推荐的命令（台账遥测由引擎自动记，不算产出）；产物是完成权威（全部 io.outputs 落盘才算完成，与 post 同判据），台账只作健康度佐证；入口名只从烘焙注册表的命令清单取——禁用 stage token 拼入口，对不上即标「条件不可判定／本仓无对应命令」，不猜不补造。文件规模大时才派只读 subagent，且必须同一批次一次性发出全部窗口内扫描（禁止逐个阻塞等待，阈值与上下文预算见本步策略 config）；上下文吃紧时压缩产物详情只留状态摘要与阻塞项。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage next --node next-report \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**next（项目状态与下一步建议，只读分析）** —— 新架构没有全局运行时路由——路由**编译在编排图**（正文下方注册表的路由边 + `when:` 磁盘事实条件），执行遥测在**台账**（`project/traceability/<stage>/`），进行中状态在**游标**（`project/traceability/<stage>/`）。本步把注册表静态事实与这几路运行时事实合成为一份**给人看**的项目状态报告 + 唯一下一步推荐；自己不判定任何流程规则，一切状态从磁盘与注册表派生。

## 第一原则

- **只读分析** —— 仅终端输出，**零交付物落盘**（不建索引、不落状态快照、不写任务文件；台账遥测由引擎自动记，不算产出），不自动执行任何被推荐的命令
- **单一事实源** —— 命令全集/入口名/步骤序/产物路径/路由条件只从正文下方烘焙注册表来；审查门控与 stage token 只从注册表的审查矩阵节来；判定规则只从注册表的优先级与降级链表来
- **零臆造** —— 状态判定全部来自磁盘产物 / 审查报告 / 索引 / 台账 / 游标；缺失即如实报「未执行 / 无 / 不可判定 / 未声明」四档，**禁止用 stage token 拼 `yxspec-<token>` 造入口**

## 执行流程（五步）

### 第一步：采集运行时事实

对注册表列出的每个**本仓命令**（`#### <命令名>` 节）：

1. **台账遥测** `project/traceability/<stage>/`：
   - `trace.jsonl` —— run_start / step_open / step_close 事件流（run 标识、每步开关时间与耗时；**有 step_open 无 step_close = 中断步**）
   - `metrics.jsonl` —— 每步结构化指标（input_count / output_count / skipped / error / decision / optimization_signal）
2. **游标** `project/traceability/<stage>/<stage>.cursor` —— 当前 run 与停在哪一步（**进行中状态的唯一权威**；.meta 带 run 标识）
3. **磁盘产物** —— 注册表该命令「产物（名 = 路径）」列逐一查盘（存在且非空 → 落盘；缺失或空 → 未落盘；带 `?` 的条目 = 声明未解析，标「不可判定」不猜）
4. **审查报告**（注册表审查矩阵节给出每个 stage 的报告目录 `RD` 与命名前缀 `RS`）：`RD/$RS-*.md`（单一确定口径——`review` 命令 report-gen 的写盘名 = `{report_dir}/{report_stem}-{yyyy}-{nnn}.md`，**无 `report-` 前缀**）→ 兜底 `find project/specs project/tasks -name "*$RS*.md"` 顺序定位；读到最新一份后取 `final_verdict:` 行与签署状态
5. **索引**（注册表索引与约定路径表）：UF 索引 / CR 索引 / SQT-DR 索引；缺失或解析失败 → **先建议重建（不自动写）**，再按散文件兜底扫；兜底后仍无 → 如实写「无」

**派发粒度纪律**（文件规模大时才派发，非默认）：台账 + 产物 + 审查报告 + 索引文件合计 **≥ 10 个**时，用宿主通用只读 subagent 按文件类型**并行**扫描——**必须在同一批次里一次性发出全部扫描调用**（或 `run_in_background` 后统一等待），**禁止逐个阻塞等待**（逐个等 = 串行，总耗时等于各份之和）；上下文 ≥ 80% 时压缩产物详情，只留各阶段状态摘要与阻塞项清单。派发的 subagent 只读、只回摘要，不回全文。

### 第二步：逐命令状态判定

- **本仓命令**：按注册表该命令的步骤序逐步查产物——步骤完成 = 该步全部产物路径落盘（幂等节点：产物在即算过，与 post 同判据，无论本次 run 是否跑到）；命令完成度 = 已完成步骤数 / 总步骤数（等权）。游标停在本命令且未走完 → 状态「进行中」，并展开每步明细（完成 / 进行中 / 未开始）
- **外部路由目标**（注册表末尾清单）→ 只标「外部路由目标」，不判定状态、不杜撰入口
- **最近 run 健康度**：取 trace.jsonl 末尾 run，step_open / step_close 配对——未闭合 = 中断；metrics 按 run 汇总 error / skipped / 非零 optimization_signal
- **状态枚举六档 + 一档特例**（判定口径，不许自造）：`已完成` / `进行中` / `待审查` / `审查未通过` / `未开始` / `需重做（stale）`；特例：`SQT-DR 已完成，DEF 闭环待处理`（审查通过 ≠ DEF 实际闭环）

### 第三步：阻塞项与「待审查」回溯（供优先级求值）

- **阻塞项**：blocking CLQ（`project/inputs/clarify/clq_index.json` 的 blocking 余量）、critical 级静态扫描发现（`project/tests/static` 最新轮次）、审查 rejected 未修正的命令、未关闭 UF（`open` / `fixed` / `verify_failed`）
- **待审查**：某 stage 被审产物已齐备但报告不存在、或报告 `rejected` / 无人工签名 → 该 stage 处于「审查未通过」或「待审查」（P1/P1.5/P2 的输入）
- **变更请求**：未关闭 CR（`open` / `in_progress`）及其 `pending` stub → P1.3 的 advisory 提醒（**不改推荐动作**）
- **DEF 闭环**：SQT-DR 推荐章节（§8 → §9 → Fix Group → DEF 主表降级链）与未闭环项 → P0.1/P0.2 的输入

### 第四步：路由事实求值 → 唯一推荐

1. **先按注册表「下一步推荐优先级」冻结规则逐条求值**（P0 → P0.1 → P0.2 → P1 → P1.5 → P1.3 → P2 → P3 → P4 → P5，命中即停）：条件成立 → 采用该条动作，`依据` 列写规则档位；推荐动作的**入口名只从注册表命令清单取**
2. **全部规则不命中 → 走编排图出边求值**：
   - **定位当前命令**：游标 > 台账最新 run 所属命令 > 编排图入度为零的首节点（依据如实标注）
   - **进行中优先**：游标未走完 → 推荐「续跑」（inject `--next`）——这是最硬的磁盘事实，压过一切路由判定
   - 取当前命令的出边（注册表编排图表 from = 当前命令的行），逐条把 `when:` 条件对照磁盘求值：条件中的产物名 → 在各命令注册表「产物（名 = 路径）」列对号 → 查盘（存在且非空 → 非空；缺失或空 → 为空）；条件里的字面文件名/目录名 → 直接查盘；**两路都对不上 → 该边标「条件不可判定」**，原样展示条件句，不猜
   - 推荐出 when 成立那条边的 `to`；多条成立 → 按编排图顺序取首条并列出其余；无出边 → 图末端如实输出「无下一步路由」
3. **推荐动作形态**：进行中 → inject 续跑命令行；路由命中/规则命中 → 目标本仓命令给 `steps/commands/<组>/<命令>/_core_vendor/exec/inject/inject.py --stage <命令> --reset` 形态的启动方式；无本仓命令（外部路由目标 / 专项流程）→ 只给编排图原句或触发方式说明，**不杜撰入口**
4. **并列与冲突**：只给一个「立即执行」（并列取首条并列出其余）；P1.5 / P1.3 不抢占立即执行，只进阻塞项与修正要点

### 第五步：输出报告（固定模板，仅终端）

````markdown
# 项目状态报告 — {日期}

## 1. 命令总览

> 按注册表逐行列出**已涉及或处于推进路径上**的命令；尚未触及的可标「未开始」或省略；verify 变体
> （swe-coding-verify / swe-coding-verify-pc）与可选支线只列实际采用的那一条。

| 序 | 命令 | 类型 | 步骤完成 | 完成度 | 审查状态 | 最近 run | 状态 |
|---|---|---|---|---|---|---|---|
| {序} | {命令目录名} | 本仓 / 外部路由目标 | {done}/{total} | {百分比}% | {approved/conditional/rejected/未执行/无门控} | {run 标识 + 走完/中断} | {已完成/进行中/待审查/审查未通过/未开始/需重做/SQT-DR 已完成，DEF 闭环待处理} |

整体进度: {完成命令数}/{本仓命令总数（已去重变体）} 命令完成，加权完成度 {百分比}%

## 2. 阻塞项

{无则写「无」}

| 优先级 | 阶段（命令） | 阻塞原因 | 影响范围 |
|---|---|---|---|
| {P0/P1/P2} | {命令名} | {具体原因（含取数文件与字段）} | {被阻塞的下游命令} |

## Upstream Feedback 阻塞项

{无则写「无」；closed 不列入；数据源 = 索引与约定路径表的 UF 索引，缺失先建议重建再散文件兜底}

| UF-ID | 状态 | 严重度 | 发现阶段 | 上游阶段 | 阻塞阶段 | 建议动作 |
|---|---|---|---|---|---|---|
| {UF-ID} | {open/fixed/verify_failed} | {severity} | {origin_stage} | {upstream_stage} | {blocked_stages} | {recommended_action} |

## 变更请求（CR）状态

{无未关闭 CR 则写「无」；closed 不列入；数据源 = CR 索引（人读/机读）}

| CR-ID | 概述 | 类型 | 状态 | 受影响阶段 | pending stub | 创建日期 |
|---|---|---|---|---|---|---|
| {CR-ID} | {title} | {change_type} | {open/in_progress} | {stage;stage} | {stage(path);…} | {date} |

## 3. 推荐下一步

**立即执行（{优先级或依据}）：**

```
{推荐动作：进行中 → inject 续跑命令行；规则/路由命中 → 目标本仓命令启动方式；
外部路由目标或专项流程 → 编排图原句/触发方式，不杜撰入口}
```

原因：{命中哪一档规则、或关联哪条边、哪个磁盘事实、哪段遥测}

### SQT-DR 下一步推荐摘要

{不存在最新 SQT-DR、或无 §8/Fix Group 则写「无」；Fix Group 聚合不按单 def 铺开}

| Fix Group | responsibility_class | def 数 | def 列表 | failure_mode | 建议动作来源 | 建议动作 |
|---|---|---|---|---|---|---|
| {fix-grp-xxx} | {responsibility_class} | {N} | {def-id...} | {failure_mode} | {§8.1/§8.2/§8.3/§8.4/§9 fallback/Fix Group fallback} | {动作} |

修正要点（如适用；**P1.3 命中时**追加 CR 提醒 `⚠ CR-{id} 对本阶段有未回填变更影响（specs/{stage}/cr-{id}/…，stub=pending），建议先回填 stub 或按 CR 范围增量执行`）：

1. {要点1}

**后续执行：** {沿编排图再往下的路径，逐段标注 when 条件}

## 4. Stale 产物

{无则写「无」}

| 文件路径 | 类型 | 建议处理 |
|---|---|---|
| {路径} | {备份/临时脚本/过期产物} | {删除/归档/纳入版本控制} |

## 5. 附注

{外部路由目标清单 / 无本仓命令对应的 stage（写明两因之一：本仓无该命令目录，或有命令但未声明可对号的产物路径）/ 不可判定的 when 条件 / 审查矩阵不可用 / 缺遥测的命令 / 索引缺失建议重建的行；无则写「无」}
````

**完成条件六条**（逐条自检后才能收尾）：① 各命令完成度已计算；② 阻塞项已识别；③ 唯一推荐已输出（含优先级档位）；④ 模板全部章节与子节齐全（无内容写「无」，不省章节）；⑤ 若 SQT-DR 已通过但 DEF 未闭环，已按 §8（旧版 §9）推荐闭环动作，且 `sqt_defect_feedback` 未被误判为 DEF 全闭环；⑥ 报告已完整输出到终端、**无任何文件落盘**。

## 纪律

- **注册表是命令权威**：命令全集、入口名、步骤序、产物路径、路由条件、审查矩阵只从正文下方的烘焙注册表来；记忆中的流程与磁盘上的渲染产物不作为依据
- **产物是完成权威**：全部产物路径落盘才算完成（与 post 同判据）；台账只作健康度佐证，不单独作为完成依据
- **推荐唯一**：报告只给一个「立即执行」动作（并列时取首条并列出其余），不输出菜单让用户挑
- **不写不执行**：不建索引、不落状态快照、不改任务文件；索引缺失只建议重建；被推荐命令由人工发起，本命令不代执行
- **停步即停**：注册表缺失（命令编排图/审查矩阵不可用）或工作区未初始化（无 `project/`）时，按可判定的部分出报告并在附注写明不可判定的项，**不猜、不补造**

### 命令注册表（渲染期烘焙——静态事实，重打包再生；勿手改）

**命令编排图**（`command-flow.yaml`——命令全集与路由边；`when` = 完成 from 后路由到 to 的磁盘事实条件）：

| from | to | 路由条件（when） |
|---|---|---|
| init | clarify | amb_index 非空 |
| clarify | prd-analysis | init 完成（parse-summary.md + parsed/ 就绪）且无 blocking 未关闭 CLQ |
| prd-analysis | sys-clarify | review-report-prd-{spec_id} final_verdict=passed 且 PRD 存在空白项待澄清 |
| prd-analysis | sys-analysis | review-report-prd-{spec_id} final_verdict=passed 且用户签署通过且无 blocking CLQ |
| sys-clarify | sys-analysis | clq-sys-matrix 全部 answered 或 48h 退避生效（[CLQ-PENDING] 质量门 YELLOW）且 prd-writeback 完成 |
| sys-analysis | sys-arch | sys-req-{spec_id}.md 落盘且 review-sys_analysis verdict ∈ {approved, conditional} |
| sys-arch | swe-analysis | sys-arch-{spec_id}.md 落盘且 review-sys_arch verdict ∈ {approved, conditional} |
| swe-analysis | swe-arch | sw-srs-{spec_id}.md + id-map 落盘且 verify-{spec_id}.md rc=0 |
| swe-arch | swe-arch-if | sw-arch-{spec_id}.md + sw-arch-if-contract.json 落盘且双冻结 confirmed（mapping+contract）；此边即原 swe-arch-run 命令的遗产（断言已收编 contract 步） |
| swe-arch-if | ui-lvgl | 采用 UI↔LVGL 触发绑定支线（next 权威映射表序 8a，直接承接 swe_arch_if） |
| ui-lvgl | swe-coding-plan | specs/ui-lvgl/ui-trigger-map-*.json + ui-ue-mapping-*.md 落盘且 review ui_lvgl_bind verdict ∈ {approved, conditional} |
| swe-coding-plan | swe-coding-do | coding-plan-index.md 全模块 planned 且 review-swe_coding_plan verdict ∈ {approved, conditional} |
| swe-coding-do | swe-static-verify | build_result.json passed（全部模块 done/verified） |
| swe-static-verify | swe-coding-verify | static-verify-index.md 本批次轮次收口（嵌入式 HIL 路线） |
| swe-static-verify | swe-coding-verify-pc | static-verify-index.md 本批次轮次收口（PC 变体路线，与嵌入式二选一/并行） |
| swe-coding-verify | swe-unit-verify | coding-verify-report.md mark-verified（firmware_stale 未置位） |
| swe-coding-verify-pc | swe-unit-verify | coding-verify-pc-report.md mark-verified |
| swe-unit-verify | swe-integration-verify | ts-ut-{spec_id}.md 落盘且 review-swe_unit_verify verdict ∈ {approved, conditional} |
| mbd-dev | swe-coding-do | check_mbd_ready 放行（mbd_gate 每门 rc=0、三阶段产物就绪、追溯链闭合；MBD 路线的 build 汇合点） |
| sqt-scaffold | sqt-script-gen | 能力手册有变更且工具链就位 → --mode=sync-api；step-capability 半完成且 steps 代码就绪 → --mode=sync-capability |
| sqt-scaffold | sqt-strategy | 三类跨阶段权威输入就绪（peripheral_skill_capability_api / step_capability / *-field-mapping 落盘） |
| sqt-scaffold | upstream-feedback | 存在 pending 待确认项，需上游反馈流程跟踪闭环 |
| swe-integration-verify | sqt-strategy | ts-it-{spec_id}.md 落盘且 review-swe_integration_verify verdict ∈ {approved, conditional} |
| sqt-strategy | sqt-tr-analysis | sqt-tp-{spec_id}.md 落盘且 review-sqt_strategy verdict ∈ {approved, conditional} |
| sqt-tr-analysis | sqt-case-design | sqt-tr 三类产物落盘且覆盖率 ≥90% 且 review-sqt_tr verdict ∈ {approved, conditional} |
| sqt-case-design | sqt-script-gen | sqt-tc-{spec_id}.md 落盘且 msg-integrity-gate 与 coverage-gate 均过且 review-sqt_case_design verdict ∈ {approved, conditional} |
| sqt-script-gen | sqt-auto-test | features/*.feature + steps/*_steps.py 落盘且 dry-run 0 undefined（sync-tc 全量路径需 review-sqt_case_design 通过） |
| sqt-auto-test | defect-report | auto_test run.json 存在且 failed+errored > 0（缺陷报告生成入口） |
| defect-report | sqt-defect-feedback | defect-reports/<imei>_<ts>/def-*/report.md + def-ctx.json 落盘且增强锚点定稿（verify rc=0） |
| sqt-defect-feedback | feedback | SQT-DR §8.1 产 UF 候选（responsibility_class=上游产物缺陷）——feedback create 正式落盘 |
| change | review | CR stub 回填完成后受影响阶段复审查（stub pending → done） |
| feedback | review | UF fix 后受影响阶段补审（fixed → verify 闭环） |
| review | feedback | 审查产 UF 候选（verdict-derive 步 A4.5 识别）——feedback create 正式落盘 |
| upstream-feedback | feedback | 候选 feedback_command_ready=true，人工裁决后由 feedback create 正式落盘 |

**命令清单**（命名 = `commands/<目录名>`；推荐/启动动作的入口名只从本清单取，**禁止**用 stage token 拼 `yxspec-<token>`）：

| 命令（目录名） | 步骤数 | 装载 |
|---|---|---|
| init | 6 | ok |
| clarify | 6 | ok |
| prd-analysis | 15 | ok |
| sys-clarify | 4 | ok |
| sys-analysis | 5 | ok |
| sys-arch | 4 | ok |
| swe-analysis | 9 | ok |
| swe-arch | 6 | ok |
| swe-arch-if | 4 | ok |
| ui-lvgl | 5 | ok |
| swe-coding-plan | 4 | ok |
| swe-coding-do | 3 | ok |
| swe-static-verify | 5 | ok |
| swe-coding-verify | 6 | ok |
| swe-coding-verify-pc | 5 | ok |
| swe-unit-verify | 7 | ok |
| swe-integration-verify | 7 | ok |
| mbd-dev | 4 | ok |
| sqt-scaffold | 5 | ok |
| sqt-strategy | 4 | ok |
| sqt-tr-analysis | 7 | ok |
| sqt-case-design | 10 | ok |
| sqt-script-gen | 6 | ok |
| sqt-auto-test | 7 | ok |
| defect-report | 3 | ok |
| sqt-defect-feedback | 4 | ok |
| change | 5 | ok |
| feedback | 4 | ok |
| review | 6 | ok |
| upstream-feedback | 2 | ok |

**各命令步骤与产物声明**（步骤完成判据 = 该步全部产物路径落盘，与 post 同判据；产物名供 `when` 条件对号查盘；路径带 `?` = 声明未解析，该条不参与判完成）：

#### init（6 步）

| # | 步骤 | 产物（名 = 路径） | 完成语义（post） |
|---|---|---|---|
| 1 | scan-manifest | manifest=`project/inputs/manifest.json` | `project/inputs/manifest.json` 存在 |
| 2 | bucket-plan | bucket_plan=`project/inputs/bucket_plan.json` | `project/inputs/bucket_plan.json` 存在 |
| 3 | pre-copy | parsed=`project/inputs/parsed` | parsed/ 目录就绪（含 native/attachment 副本） |
| 4 | worker-spawn | bucket_ambiguity=`project/inputs/extracted/init` | 每桶 `bucket_ambiguity_*.json` 全部到位；convert 桶 `parsed/` 产物 `table_fidelity.mismatched == 0` |
| 5 | ambiguity-merge | amb_index=`project/inputs/extracted/init/amb_index.json` | `amb_index.json` 存在且 `global_id` 连续（AMB-001..NNN 无断号） |
| 6 | summary-gen | parse_summary=`project/inputs/parse-summary.md` | `parse-summary.md` 存在 |

#### clarify（6 步）

| # | 步骤 | 产物（名 = 路径） | 完成语义（post） |
|---|---|---|---|
| 1 | clq-ingest | clq_index=`project/inputs/clarify/clq_index.json` | `clq_index.json` 存在且全部条目含 severity |
| 2 | clq-template | clq_index_md=`project/inputs/clarify/clq-index.md`<br>batches=`project/inputs/clarify/batches` | `clq-index.md` 与每桶 `clq-batch-*.md` 落盘 |
| 3 | clq-import | clq_index_md=`project/inputs/clarify/clq-index.md` | `clq-index.md` 应答状态刷新（已答/待答/blocking 余量与模板一致） |
| 4 | clq-apply | parsed=`project/inputs/parsed` | parsed/ 副本含 [CLARIFIED] 行（files_touched 与已答分布一致） |
| 5 | clq-export | decisions=`project/inputs/clarify/answered-decisions.md` | `answered-decisions.md` 存在且覆盖全部 answered 条目 |
| 6 | clq-log | clarify_log=`project/traceability/clarify/clarify-log.md` | `clarify-log.md` 存在且统计与 clq_index.json 一致 |

#### prd-analysis（15 步）

| # | 步骤 | 产物（名 = 路径） | 完成语义（post） |
|---|---|---|---|
| 1 | session-init | task_file=`project/tasks/task_prd.md` | task 文件存在且含全部 PRDFP 行 |
| 2 | gen-config | cfg=`project/inputs/clarify/prd/prd-pipeline-config.yaml` | prd-pipeline-config.yaml 存在且 gen-config --check rc=0 |
| 3 | gate | —（纯分析/查询步，无产物） | task 文件 PRDFP-GATE 行 done=true |
| 4 | build-anchor-index | anchor_index=`project/inputs/extracted/prd/anchor_index.json` | anchor_index.json 存在且 total_anchors > 0 |
| 5 | gen-batch-plan | batch_plan=`project/inputs/extracted/prd/batch-plan.yaml` | batch-plan.yaml 存在且 batches ≥ 1 |
| 6 | gen-briefs | briefs=`project/inputs/extracted/prd/briefs` | briefs/brief-batch-NN.md 数量 = batch 数 |
| 7 | extract-spawn | partial_extract=`project/inputs/extracted/prd/partial` | partial-extract 文件数 ≥ batch 数且 verify-partials rc=0 |
| 8 | anchor-judge | —（纯分析/查询步，无产物） | task 文件 PRDFP-ANCHOR 行 done=true 且残留数已记录 |
| 9 | merge | prd_merged=`project/inputs/extracted/prd/prd-merged.md` | prd-merged.md 非空且 merge-drift-report.md 落盘 |
| 10 | merge-judge | —（纯分析/查询步，无产物） | adjudicate-audit.json 落盘（或降级路径显式记录后放行） |
| 11 | pre-gate | —（纯分析/查询步，无产物） | pre-gate rc=0（或 --no-strict 显式降级记录） |
| 12 | generate-spawn | prd_dir=`project/specs/prd` | prd-{project_id}.md 与 .sha256 落盘且 verify-partials generate PASS |
| 13 | review-spawn | —（纯分析/查询步，无产物） | review-report-{spec_id}.md 落盘且 RQ-11 复核完成 |
| 14 | verify | —（纯分析/查询步，无产物） | verify 输出 JSON 全 PASS（无 FAIL issue） |
| 15 | finalize | —（纯分析/查询步，无产物） | task 文件 PRDFP-FINAL 行 done=true |

#### sys-clarify（4 步）

| # | 步骤 | 产物（名 = 路径） | 完成语义（post） |
|---|---|---|---|
| 1 | gen-binding | binding=`project/inputs/extracted/sys/sys-baseline-binding.md` | `sys-baseline-binding.md` 存在且头部含 version 与 generated_at |
| 2 | matrix-gen | matrix_dir=`project/inputs/clarify/clq_sys` | `clq-sys-matrix-*.md` 落盘且策略 verify rc=0（4 项自检 pass + 锚定率 ≥80%） |
| 3 | answer-import | answered_matrix=`project/inputs/clarify/clq_sys` | `-answered.md` 落盘（或 48h 退避分支下 pending 清单落盘） |
| 4 | prd-writeback | clq_index_md=`project/inputs/clarify/clq_sys/clq-index.md`<br>prd_written=`project/specs/prd` | `clq-index.md` 落盘且覆盖率统计与 -answered.md 一致 |

#### sys-analysis（5 步）

| # | 步骤 | 产物（名 = 路径） | 完成语义（post） |
|---|---|---|---|
| 1 | brief-gen | sys_briefing=`project/inputs/extracted/sys/sys-briefing.yaml` | sys-briefing.yaml 落盘且 run.py rc=0，用户已确认批次方案 |
| 2 | worker-spawn | extract_dir=`project/inputs/extracted/sys` | extracted/sys/ 下 sys-extract-batch*-checked.md + quality-report-batch*.md 全部落盘（每 batch 双产物）+ prd-valid-ids.txt 归一去重落盘 |
| 3 | finalizer-merge | sys_req=`project/specs/sys`<br>extract_dir_out=`project/inputs/extracted/sys` | sys-merged.yaml + sys-partition-*.yaml + sys-section-*.md + sys-section-META.md + sys-req-{spec_id}.md 落盘，附录 A.3 非 RED |
| 4 | quality-merge | quality_summary=`project/inputs/extracted/sys/quality-summary.md` | 质量汇总报告落盘且四态判定 ∈ {GREEN, YELLOW, RED→回退轮数≤上限}；无 escalated |
| 5 | cr-close | stub_check=`project/inputs/extracted/sys/cr-close-status.json` | 无 pending stub（自跳）或 cr-{id}-impact.md 已回填 + sys-req 变更历史行已追加 + cr_index.md 已刷新 |

#### sys-arch（4 步）

| # | 步骤 | 产物（名 = 路径） | 完成语义（post） |
|---|---|---|---|
| 1 | brief-gen | brief=`project/inputs/extracted/sys/sys-arch-brief.md` | sys-arch-brief.md 落盘且门禁 rc∈{0,2}（rc=2 为 binding/CLQ 缺席 WARNING 降级，照常放行） |
| 2 | arch-spawn | arch_doc_dir=`project/specs/sys` | sys-arch-{spec_id}.md 落盘且附录质量门报告评级 GREEN/YELLOW |
| 3 | arch-verify | qa_dir=`project/specs/sys` | sys-arch-qa-{spec_id}.md 落盘且独立复核 rc∈{0,2} |
| 4 | cr-close | stub_check=`project/inputs/extracted/sys/cr-close-status.json` | 无 pending stub（自跳，判定留痕 cr-close-status.json 已落）或 cr-{id}-impact.md 已回填（status=done + filled_at）+ sys-arch-{spec_id}.md 变更历史行已追加 + cr_index.md 已刷新 |

#### swe-analysis（9 步）

| # | 步骤 | 产物（名 = 路径） | 完成语义（post） |
|---|---|---|---|
| 1 | gen-config | config=`project/inputs/extracted/swe-swr/swe-swr-config.yaml`<br>prd_index=`project/inputs/extracted/swe-swr/prd_index.json` | swe-swr-config.yaml + prd_index.json 落盘且 selfcheck 通过（domains 非空 + docs 路径可解析） |
| 2 | parse-prd | prd_index=`project/inputs/extracted/swe-swr/prd_index.json` | prd_index.json 落盘（或 skipped=true 新鲜度命中） |
| 3 | doc-anchor-index | anchor_index=`project/inputs/extracted/swe-swr/doc_anchor_index.json` | doc_anchor_index.json 落盘（doc_count 可为 0，0 时提示不阻断） |
| 4 | shard-plan | shard_plan=`project/inputs/extracted/swe-swr/shard_plan.json` | shard_plan.json 落盘且用户确认分片 |
| 5 | brief-gen | brief_dir=`project/inputs/extracted/swe-swr` | swe-swr-brief-<domain>.md ×N 全部落盘 |
| 6 | worker-spawn | worker_prompts=`project/inputs/extracted/swe-swr/worker_prompts.json`<br>partial_dir=`project/inputs/extracted/swe-swr` | 每域 swe-swr-partial-<domain>.md 与 -summary.md 落盘且收尾自检通过 |
| 7 | merge | srs=`project/specs/sw-srs` | sw-srs-{裸 spec_id}.md + id-map + tbd 落盘且 residual_temp_ids==0 |
| 8 | verify | report_dir=`project/specs/sw-srs` | verify-{spec_id}.md 落盘且 fail==0 |
| 9 | cr-finalize | stub_check=`project/inputs/extracted/swe-swr/cr-finalize-status.json` | 无 pending stub（自跳，stub_check 留痕 pending_count=0）或 cr-{id}-impact.md 已回填 + sw-srs 主文档变更履历行已追加 + cr_index.md 已刷新 |

#### swe-arch（6 步）

| # | 步骤 | 产物（名 = 路径） | 完成语义（post） |
|---|---|---|---|
| 1 | mapping | mapping=`project/inputs/extracted/swe-arch/mod-swr-mapping.json`<br>baseline_modules=`project/inputs/extracted/swe-arch/baseline-modules.json`<br>code_inventory=`project/inputs/extracted/swe-arch/code-module-inventory.json` | mod-swr-mapping.json 落盘且 --mode merge rc=0（非 skipped SWR primary 全覆盖）+ mapping-validate --fix rc=0（module_action 三值齐备由脚本回填）+ --mode cohesion rc=0 |
| 2 | impl-judge | impl_candidates=`project/inputs/extracted/swe-arch/swr-impl-candidates.json`<br>impl_symbols=`project/inputs/extracted/swe-arch/swr-impl-symbols.json` | mod-swr-mapping.json 全部 SWR 含 impl_status 判定且 require-impl-status 校验 rc=0 |
| 3 | freeze | framework_preview=`project/inputs/extracted/swe-arch/sw-arch-framework-preview.md`<br>mapping_review=`project/inputs/extracted/swe-arch/sw-arch-mapping-review.md` | preview 含 freeze_status: confirmed + confirmed_at，review 落盘 |
| 4 | contract | —（纯分析/查询步，无产物） | mapping 含 cross_module_contract 且 preview 含 contract_freeze_status: confirmed；if_contract_assert rc=0 |
| 5 | docgen | sw_arch_doc=`project/specs/sw-arch`<br>if_contract=`project/inputs/extracted/swe-arch/sw-arch-if-contract.json`<br>arch_modules=`project/inputs/extracted/swe-arch/sw-arch-modules.json` | sw-arch-{spec}.md + sw-arch-if-contract.json + sw-arch-modules.json 全部落盘且三方一致性通过（或已标 partial + UF） |
| 6 | cr-finalize | stub_check=`project/inputs/extracted/swe-arch/cr-finalize-status.json` | 无 pending stub（自跳，stub_check 留痕 pending_count=0）或 cr-{id}-impact.md 已回填 + sw-arch-{spec_id}.md「## 变更历史」版本行已追加 + cr_index.md 已刷新 |

#### swe-arch-if（4 步）

| # | 步骤 | 产物（名 = 路径） | 完成语义（post） |
|---|---|---|---|
| 1 | if-plan | if_plan=`project/inputs/extracted/swe-arch/sw-if-plan.json`<br>spawn_dir=`project/inputs/extracted/swe-arch/.spawn` | sw-if-plan.json 落盘且 sw-if-plan-validate rc=0（或 partial + UF） |
| 2 | ifmod | if_mod_dir=`project/specs/sw-arch/sw-if` | sw-if-{spec}-if-mod-{nnn}.md ×N 落盘（changed=worker / none=sw-if-template），批量提交完成 |
| 3 | index-types | if_index=`project/specs/sw-arch/sw-if`<br>shared_types=`project/specs/sw-arch/sw-shared-types.md` | sw-if-{spec}-index.md + project/specs/sw-arch/sw-shared-types.md 落盘，IG1~IG7 通过（或 persistent_fail 标注 + UF） |
| 4 | registry | registry=`project/specs/sw-arch`<br>cr_probe=`project/inputs/extracted/swe-arch/registry-cr-probe.json` | sw-contract-registry-{spec}.json 落盘且 validation.status ∈ {pass, pass_with_override, partial}；CR 链尾（如触发）stub 转 done 且 cr_index.md 已刷新 |

#### ui-lvgl（5 步）

| # | 步骤 | 产物（名 = 路径） | 完成语义（post） |
|---|---|---|---|
| 1 | gate-check | freshness_snapshot=`project/traceability/invocations/ui-lvgl/freshness.json`<br>gate_snapshot=`project/traceability/invocations/ui-lvgl/gate.json` | `project/traceability/invocations/ui-lvgl/gate.json` 与 `project/traceability/invocations/ui-lvgl/freshness.json` 落盘，且 gate rc=0（九项硬门全过；软项可为 WARN） |
| 2 | extract-triggers | ui_lvgl_dir=`project/specs/ui-lvgl` | `project/specs/ui-lvgl/ui-trigger-map-<spec_id>.json` 落盘（entries/unresolved/ui_local/summary/sources 齐备；rc=2 的校验问题以 problems 列如实带出并停步上报） |
| 3 | match-controls | clarify_dir=`project/inputs/clarify/ui_lvgl_bind`<br>ui_lvgl_dir=`project/specs/ui-lvgl` | trigger-map 已回写匹配结果与候选证据，且『待澄清条目 = 0』或澄清卡已投递到 project/inputs/clarify/ui_lvgl_bind/（成对判定见本步 post 策略） |
| 4 | dynamic-apply | apply_log=`project/traceability/invocations/ui-lvgl/dynamic-apply.json`<br>caps=`project/specs/ui-lvgl`<br>runtime_dir=`project/traceability/invocations/ui-lvgl` | `designer-caps-<spec_id>.json` 落盘（四项探测项齐备或如实标 missing）且逐页动态化结论已写入 `project/traceability/invocations/ui-lvgl/dynamic-apply.json`；Designer 未运行/未开工程 → 停步上报（不空转） |
| 5 | bind-registry | ui_lvgl_dir=`project/specs/ui-lvgl` | `ui-ue-mapping-<page>.md`(v2) 与 `registry-diff-<spec_id>.md` 落盘、页切换类条目存在时 `page-switch-matrix-<spec_id>.md` 落盘，且四项绑死校验 rc=0（pending_* 已逐条登记 registry-diff 即闭环） |

#### swe-coding-plan（4 步）

| # | 步骤 | 产物（名 = 路径） | 完成语义（post） |
|---|---|---|---|
| 1 | contract-slice | batch_dir=`project/tasks`<br>arch_modules=`project/tasks/.arch_modules_ref`<br>plan_gate=`project/tasks/plan_gate.json` | coding-plan-index.md（批次内）落盘且 schema=coding-plan-index/v2，每个 confirmed 模块有 project/traceability/spawn/{module_id}.params.json |
| 2 | plan-dispatch | plan_dir=`project/tasks` | INDEX 全模块 status ∈ {planned, failed, blocked}，每个 planned 模块存在 coding-plan-mod-{nnn}.md + repo-interfaces-mod-{nnn}.json |
| 3 | unresolved-resolve | resolve_result=`project/tasks/resolution_auto_result.json`<br>resolve_remain=`project/tasks/resolution_remain.json` | resolution_auto_result.json + resolution_remain.json 落盘，advisory 全部决议（still_blocking 只含非 advisory） |
| 4 | report | —（纯分析/查询步，无产物） | 完成报告已向用户输出（模块摘要 + UF 候选两部分齐全） |

#### swe-coding-do（3 步）

| # | 步骤 | 产物（名 = 路径） | 完成语义（post） |
|---|---|---|---|
| 1 | freeze | do_gate=`project/tasks/do_gate.json`<br>freeze_result=`project/tasks/freeze_result.json` | $BDIR/do/.spawn/do_gate.json status=pass 且 freeze_result.json 落盘；.arch_modules.json 就位 + registry 一致性 rc=0（或冲突模块已隔离 blocked）；new 模块 stub 骨架已生成 + module_id 宏/装配序已落地 + 子模块内提交 |
| 2 | spawn-coding-workers | results_dir=`project/tasks` | INDEX 全模块 status ∈ {done, partial_done, done_with_blocked_tasks, blocked, failed}（无 coding/planning 过渡态）；每 done 模块存在 coding-result-{module_id}.md；failed/blocked 模块 notes 含原因 + UF 候选；rebake 与二波补码各最多一轮 |
| 3 | build-fix-loop | build_result=`project/tasks/build_result.json`<br>final_report=`project/tasks` | $BDIR/do/build_result.json 落盘（done>0 时已跑编译：通过/跳过 toolchain/达最大重试均记入报告，不中断）；最终报告已按 final-report 模板输出（含 freeze/编码/rebake/UF 全阶段汇总）；INDEX 无 coding/planning 过渡态 |

#### swe-static-verify（5 步）

| # | 步骤 | 产物（名 = 路径） | 完成语义（post） |
|---|---|---|---|
| 1 | scan | static_root=`project/tests/static` | 本轮 round-N/analysis.xml 与 round-N/html/index.html 落盘 |
| 2 | translate | static_root_zh=`project/tests/static` | 本轮 round-N/html_zh/index.html 落盘 |
| 3 | fixplan | static_root_plan=`project/tests/static` | 本轮 round-N/fix-plan.json 落盘（仅修复模式；分流跳过时无产物） |
| 4 | fix-workers | static_root_log=`project/tests/static` | 本轮 fix-log.md 追加落盘（源码修复 + 每文件一笔提交） |
| 5 | session-report | report=`project/tests/static/static-verify-index.md` | {最新会话}/SESSION-REPORT.md 落盘且 static-verify-index.md 已含本次会话行 |

#### swe-coding-verify（6 步）

| # | 步骤 | 产物（名 = 路径） | 完成语义（post） |
|---|---|---|---|
| 1 | verify-plan | verify_plan=`project/tasks`<br>sequence_dir=`project/tasks` | $BDIR/verify/coding-verify-plan.md（VP 矩阵 + 验证组定义 + C4 规约节）落盘；protocol_related 模块的 $BDIR/verify/sequence/{module}_handshake.json 落盘；plan_incomplete / BLOCKED VP 已在 plan.md 标注 |
| 2 | g0-build | build_result=`project/tasks` | $BDIR/verify/build_result.json 落盘且 BUILD_RC ∈ {0,1}（rc=2 停步） |
| 3 | flash | run_state=`project/tasks` | 烧录成功（firmware_stale 未置位）；或用户显式选跳过且 run_state.firmware_stale=true 已写入 $BDIR/verify/.spawn/run_state.json |
| 4 | log-verify | g1_result=`project/tasks`<br>g2_result=`project/tasks`<br>c4_results=`project/tasks`<br>s1_result=`project/tasks` | 各模块 $BDIR/verify/*_result.json（g1/g2_wait、sequence/{module}_result.json）+ $BDIR/verify/s1_stability.json（或 firmware_stale 标注）落盘；plan.md「验证执行记录」已追加；M1/M2 产物落 $BDIR/verify/{mqtt,rs485}/ |
| 5 | fix-loop | round_results=`project/tasks`<br>final_build=`project/tasks` | run_state 终态 ∈ {all_passed_after_final_gate, verify_stuck}：收官门全 ✅ 或达 hard_cap/卡死（交 report）；每轮 failures_round{n}.json / spawn_round{n}.json / round{n}_result.json 落盘 |
| 6 | report | report=`project/tasks` | $BDIR/verify/coding-verify-report.md 落盘（验证结果汇总/轮次记录/M1\|M2 段/模块状态/待澄清残留/UF 建议/残留缺陷/人工介入点）；全 ✅ 模块已 mark-verified；verify_stuck 与 firmware_stale 模块在「人工介入点」列出 |

#### swe-coding-verify-pc（5 步）

| # | 步骤 | 产物（名 = 路径） | 完成语义（post） |
|---|---|---|---|
| 1 | pc-plan | g1_keywords=`artifact.g1_keywords` | g1_keywords.txt 落盘（M1 前置若开：imei_idle 判定 rc∈{0,2} 放行） |
| 2 | pc-build | run_state=`artifact.run_state` | run_state.json 落盘（fix_loop init-run-state 产出，fix-loop 与 report-restore 的入口凭据） |
| 3 | pc-run-verify | verify_results=`artifact.verify_results`<br>s1_stability=`artifact.s1_stability`<br>run_log=`artifact.run_log` | verify_results.json + s1_stability.json 落盘（G1/S1/M1 各组判定齐备） |
| 4 | fix-loop | round_last_result=`artifact.round_last_result` | round_last_result.json 落盘且 next_action ∈ {all_passed, halt_*}（收敛或终止） |
| 5 | report-restore | report=`artifact.report` | coding-verify-pc-report.md 落盘（pc-env 已还原或已注明 --keep-env） |

#### swe-unit-verify（7 步）

| # | 步骤 | 产物（名 = 路径） | 完成语义（post） |
|---|---|---|---|
| 1 | module-list-confirm | task_queue=`project/tasks` | `project/tasks/task_sw_ut.json` 落盘且含 ≥1 目标模块（含 baseline_action 与 effective_test_scope）且 Gate 3 基建探测结论已记录（GATE3=PASS，或 probe 关闭时 BLOCK 结论已原样登记）且用户已确认清单 |
| 2 | dep-analysis | dep_dir=`project/inputs/extracted/swe-ut` | 每个待处理模块的 `dep-mod-{nnn}.json` 落盘且 dep_scan rc=0（coverage obligations 覆盖全部 impl .c） |
| 3 | scenario-derive | scenario_dir=`project/inputs/extracted/swe-ut` | 每个待处理模块的 `mod-{nnn}-scenarios.md` 落盘且 scenario_check rc=0（最低场景门全过） |
| 4 | brief-pack | brief_dir=`project/inputs/extracted/swe-ut` | 每个待处理模块的 `sw-ut-brief-mod-{nnn}.md` 落盘且 brief_check rc=0（scope_check PASS + 章节/计数完整） |
| 5 | spawn-ut-workers | tests_dir=`project/tests/unit`<br>trace_dir=`project/tests/reports/traceability`<br>reports_dir=`project/tests/reports` | 每个待处理模块的 `test_{module}*.c` + `mod-{nnn}_trace.yml` + `_cmake_snippet_MOD{nnn}.txt` 落盘且回收反检 rc=0（或 failed 已记录），unit/CMakeLists.txt 已合并全部片段 |
| 6 | build-coverage-gate | coverage_dir=`project/tests/reports/coverage` | coverage summary 达标（或 waiver/增量门槛满足）且 `{module}-gap.md` / `{module}-unreachable-analysis.md` 报告族按需落盘 |
| 7 | report | specs_dir=`project/specs` | `project/specs/ts-ut-{spec_id}.md` 落盘（§4/§5/§7 已填充；base 含 ts-ut- 前缀）且各 done 模块 `sw-ut-mod-{nnn}.md` + `mod-{nnn}-result.json` 齐备、report_check rc=0 |

#### swe-integration-verify（7 步）

| # | 步骤 | 产物（名 = 路径） | 完成语义（post） |
|---|---|---|---|
| 1 | sandbox-prepare | sandbox_meta=`project/tasks/.it-sandbox-meta.json` | `project/tasks/.it-sandbox-meta.json` 存在（或 --skip-pick 手动模式已确认当前分支为 develop/customer/linux/it-sandbox） |
| 2 | gate-check | gate_snapshot=`project/traceability/invocations/swe-integration-verify/gate.json` | run.py rc=0（硬门全过；软门可为 warn）且 gate 逐项结论已向用户展示 |
| 3 | grouping | proposal_dir=`project/inputs/extracted/swe-it` | `project/inputs/extracted/swe-it/it-grouping-proposal.md` 落盘且含 ≥1 分组（逐条含 level/group_id/参与模块/被测接口/理由）且用户已确认 |
| 4 | brief-pack | brief_dir=`project/inputs/extracted/swe-it` | 提案内每个分组的 `project/inputs/extracted/swe-it/sw-it-brief-{group_id}.md` 落盘且 7 节齐全 |
| 5 | spawn-it-workers | task_queue=`project/tasks/task_sw_it.json`<br>integration_dir=`project/tests/integration`<br>trace_dir=`project/tests/reports/traceability` | 队列中全部分组状态 ∈ {done, failed}（无一悬空）且每 done 分组的 test_it_{group_id_lower}.c / it-{group_id_lower}_trace.yml / _cmake_snippet_{group_id}.txt 三件落盘 |
| 6 | build-run | build_dir=`project/tests/build` | `ctest -L integration` 全部通过（或 --skip-build 已声明）且修复轮次未超限 |
| 7 | report | report_dir=`project/tests/reports` | `project/specs/ts-it-{spec_id}.md` 落盘且每 done 分组的 `project/tests/reports/sw-it-{group_id}.md` 存在（或 --skip-build 时如实标注未编译运行） |

#### mbd-dev（4 步）

| # | 步骤 | 产物（名 = 路径） | 完成语义（post） |
|---|---|---|---|
| 1 | mbd-plan | mbd_plan=`project/tasks/mbd-dev/plan`<br>rte_contract=`project/tasks/mbd-dev/.spawn/rte_contract.json` | 每 mbd 模块一份 `project/tasks/mbd-dev/plan/MOD-<nnn>-<domain>.md`；`project/tasks/mbd-dev/.spawn/rte_contract.json` 聚合成功且 modules 非空（任一 mbd 模块 signals==0 → raise） |
| 2 | mbd-model | mbd_gen=`project/source/app_src/mbd_gen`<br>skill_load=`project/tasks/mbd-dev/.spawn/skill-load.json`<br>scope_derivation=`project/tasks/mbd-dev/.spawn/scope-derivation.json` | 每 mbd 模块 `project/source/app_src/mbd_gen/<module>/` 生成结构齐备（manifest 声明的 model_c/model_h/rtwtypes_h 存在非空）+ `mbd_codegen_manifest.json`（origin=matlab-mcp）+ `mbd-model-check-report.md`（五节齐备、scope 推导无 fail）；`project/tasks/mbd-dev/.spawn/skill-load.json` 落盘 |
| 3 | mbd-codegen | rte_stub=`project/source/app_src/rte/ASW_RTE.h`<br>codegen_done=`project/tasks/mbd-dev/.spawn/codegen_done.json` | `project/source/app_src/rte/ASW_RTE.h` 就绪（生成版替换完成或 stub 保留且 check_rte_contract 全过）；`project/tasks/mbd-dev/.spawn/codegen_done.json` 落盘（modules / derived_from / 时间） |
| 4 | layout-opt | layout_root=`project/source/app_src/mbd_gen` | 每 mbd 模型工作台就绪（`<module>/<model>_layout_optimizer/` + `<model>_layout.slx` + `temp/exec_log.md`）；确认报告已输出（含「布局优化（目检旁路）」节：逐模型 done/failed + 工作台产物路径 + audit 结论） |

#### sqt-scaffold（5 步）

| # | 步骤 | 产物（名 = 路径） | 完成语义（post） |
|---|---|---|---|
| 1 | preflight | scope=`project/traceability/sqt-scaffold/scope.json` | `project/traceability/sqt-scaffold/scope.json` 存在（rc 语义：0 放行 / 2 硬阻塞停步） |
| 2 | inventory-capability | capability_api=`project/specs/sqt-tp/peripheral_skill_capability_api.md`<br>readiness_report=`project/inputs/sqt-scaffold/readiness-report.md`<br>readiness_summary=`project/inputs/sqt-scaffold/readiness-summary.json` | `project/specs/sqt-tp/peripheral_skill_capability_api.md` 存在（工具链未就位时 sync_api 校验记 pending，不停步） |
| 3 | scaffold-capability | step_capability=`project/specs/sqt-tp/step_capability.md` | `project/specs/sqt-tp/step_capability.md` 存在且 AUTOGEN 两行 marker 原样保留、区间无预填 |
| 4 | mapping-discovery | approval_lane=`project/traceability/sqt-scaffold/mapping-discovery.json`<br>pair_report=`project/inputs/extracted/field-mapping/field-mapping-pairs.md` | `project/traceability/sqt-scaffold/mapping-discovery.json` 存在（DP-1 裁决留痕；未获批对也须留痕） |
| 5 | mapping-derive | promote_lane=`project/traceability/sqt-scaffold/mapping-derive.json`<br>field_mapping_drafts=`project/inputs/extracted/field-mapping` | `project/traceability/sqt-scaffold/mapping-derive.json` 存在（各相均落留痕；pending 时含未裁决对清单） |

#### sqt-strategy（4 步）

| # | 步骤 | 产物（名 = 路径） | 完成语义（post） |
|---|---|---|---|
| 1 | fresh-archive | —（纯分析/查询步，无产物） | 无 --fresh 请求（自跳，零产物）或 project/.fresh-archive/{run_id}/sqt-tp-{spec_id}.OLD.md 已就位且 .gitignore 含 .fresh-archive |
| 2 | gate-check | gate_status=`project/inputs/extracted/sqt-strategy/gate-status.json` | project/inputs/extracted/sqt-strategy/gate-status.json 落盘（rc 语义：0 全过 / 2 带警告过 / 1 阻塞） |
| 3 | tp-render | audit_report=`project/inputs/extracted/sqt-strategy/tp-structure-audit.json`<br>sqt_tp_dir=`project/specs/sqt-tp`<br>cap_api=`project/specs/sqt-tp/peripheral_skill_capability_api.md`<br>stim_map=`project/specs/sqt-tp/stimulus_observation_map.md`<br>step_cap=`project/specs/sqt-tp/step_capability.md` | project/specs/sqt-tp/sqt-tp-{spec_id}.md 落盘且 structure run.py rc=0（或仅 WARN） |
| 4 | cr-finalize | stub_check=`project/inputs/extracted/sqt-strategy/cr-finalize-status.json` | 无 pending stub（自跳，零产物）或 cr-{id}-impact.md 已回填 + sqt-tp 变更历史行已追加 + cr_index.md 已刷新 |

#### sqt-tr-analysis（7 步）

| # | 步骤 | 产物（名 = 路径） | 完成语义（post） |
|---|---|---|---|
| 1 | fresh-archive | —（纯分析/查询步，无产物） | 无 --fresh 请求（自跳，零产物）或 project/.fresh-archive/{run_id}/ 内归档清单文件已就位且 .gitignore 含 .fresh-archive |
| 2 | gate-check | gate_status=`project/inputs/extracted/sqt-tr-analysis/gate-status.json` | project/inputs/extracted/sqt-tr-analysis/gate-status.json 落盘（rc 语义：0 全过 / 2 带警告过 / 1 阻塞） |
| 3 | tri-classify | sqt_tr_dir=`project/specs/sqt-tr` | 本轮 --top 路由对应类别产物落盘（project/specs/sqt-tr/ 下 func-{fd}-* / nfr-* / if-*，manifest-only glob）且文件内 §1~§8 章节齐备 |
| 4 | quality-diag | metrics=`project/inputs/extracted/sqt-tr-analysis/tr-metrics.json`<br>diag_report=`project/inputs/extracted/sqt-tr-analysis/quality-diag.json` | 本轮路由类别 TR 文件 §7 质量诊断章节已填充且 diag 留痕 JSON 落盘（diag rc：0 PASS/WARN / 1 FAIL 结构缺失） |
| 5 | rollup-d6-d8 | rollup_report=`project/inputs/extracted/sqt-tr-analysis/d6-d8-rollup.json` | rollup 留痕 JSON 落盘（含各文件贡献值与 Σ 结论），各文件 §7.1/§7.7 已回写项目级结论（或触发条件不满足的自跳记录） |
| 6 | coverage-gate | gate_report=`project/inputs/extracted/sqt-tr-analysis/coverage-gate.json` | coverage 留痕 JSON 落盘（各门控项实测值 vs 阈值与缺口清单），gate rc=0（达标或带 WARN） |
| 7 | cr-finalize | stub_check=`project/inputs/extracted/sqt-tr-analysis/cr-finalize-status.json` | 无 pending stub（自跳）或 cr-{id}-impact.md 已回填 + sqt-tr 主文档变更历史行已追加 + cr_index.md 已刷新 |

#### sqt-case-design（10 步）

| # | 步骤 | 产物（名 = 路径） | 完成语义（post） |
|---|---|---|---|
| 1 | fresh-archive | —（纯分析/查询步，无产物） | 无 --fresh 请求（自跳，零产物）或 project/.fresh-archive/{run_id}/ 已按 scope 收纳归档清单且 .gitignore 含 .fresh-archive |
| 2 | gate-check | gate_status=`project/inputs/extracted/sqt-case-design/gate-status.json` | project/inputs/extracted/sqt-case-design/gate-status.json 落盘（rc 语义：0 全过 / 2 带警告过 / 1 阻塞） |
| 3 | load-context | inventory=`project/inputs/extracted/sqt-case-design/context-inventory.json` | project/inputs/extracted/sqt-case-design/context-inventory.json 落盘（rc 语义：0 盘点齐备 / 1 硬缺失） |
| 4 | brief-pack | brief_dir=`project/inputs/extracted/sqt-tc` | 本轮 scope 每个 cat_key 的 `sqt-tc-brief-{cat_key}.md` 落盘（目录级 ref 防动态名自锁） |
| 5 | dispatch-worker | tc_dir=`project/specs/sqt-tc` | 每个待派单元的 output_path 产物落盘（或分片 -p{n} 全部落盘）且 invocations 留痕与 dispatch-plan 已写 |
| 6 | collect-selfcheck | collect_summary=`project/inputs/extracted/sqt-case-design/collect-summary.json` | project/inputs/extracted/sqt-case-design/collect-summary.json 落盘（rc 语义：0 全过 / 1 存在 invalid 未回退） |
| 7 | master-index | index_report=`project/inputs/extracted/sqt-case-design/index-audit.json` | project/specs/sqt-tc/sqt-tc-{spec_id}.md 落盘且 §1~§11 全章节就位 |
| 8 | msg-integrity-gate | integrity_report=`project/inputs/extracted/sqt-case-design/msg-integrity-report.json` | project/inputs/extracted/sqt-case-design/msg-integrity-report.json 落盘（rc 语义：0 无 P0 block / 1 存在 P0 block） |
| 9 | coverage-gate | coverage_report=`project/inputs/extracted/sqt-case-design/coverage-report.json` | project/inputs/extracted/sqt-case-design/coverage-report.json 落盘（rc 语义：0 达标 / 2 带警告达标 / 1 blocked） |
| 10 | cr-finalize | stub_check=`project/inputs/extracted/sqt-case-design/cr-finalize-status.json` | 无 pending stub（自跳，零产物）或 cr-{id}-impact.md 已回填 + 主索引变更历史行已追加 + cr_index.md 已刷新 |

#### sqt-script-gen（6 步）

| # | 步骤 | 产物（名 = 路径） | 完成语义（post） |
|---|---|---|---|
| 1 | gate-check | gate_status=`project/inputs/extracted/sqt-script-gen/gate-status.json` | project/inputs/extracted/sqt-script-gen/gate-status.json 落盘（rc 语义：0 全过 / 2 带警告过 / 1 阻塞） |
| 2 | sync-api | sync_api_diff=`project/inputs/extracted/sqt-script-gen/sync_api_diff.json` | project/inputs/extracted/sqt-script-gen/sync_api_diff.json 落盘（比对留痕）且（确认后）补写文件 ast.parse 通过 + 子模块内已独立提交 |
| 3 | sync-capability | sync_cap_status=`project/inputs/extracted/sqt-script-gen/sync_capability_status.json` | project/inputs/extracted/sqt-script-gen/sync_capability_status.json 落盘（extract/render/check 三段 rc 留痕）且（确认后）step_capability.md AUTOGEN 段已刷新、区段外无 diff |
| 4 | sync-tc | sync_tc_status=`project/inputs/extracted/sqt-script-gen/sync_tc_status.json` | project/inputs/extracted/sqt-script-gen/sync_tc_status.json 落盘（自检留痕）且（非 --dry/--check-drift 时）features 更新 + _temp/sync_report.md 与 sync_queues/tier_*.txt 生成 |
| 5 | gen-steps | gen_steps_status=`project/inputs/extracted/sqt-script-gen/gen_steps_status.json` | project/inputs/extracted/sqt-script-gen/gen_steps_status.json 落盘（undefined 清单/录制计数/dry-run 后置/lint rc 留痕）且 dry-run 0 undefined + lint 0 违规 |
| 6 | release-freeze | freeze_status=`project/inputs/extracted/sqt-script-gen/release_freeze_status.json` | project/inputs/extracted/sqt-script-gen/release_freeze_status.json 落盘（漂移审计/冻结/dry-run rc 留痕）且 released/<tag>/ + MANIFEST.yaml 存在、冻结版 dry-run 0 undefined |

#### sqt-auto-test（7 步）

| # | 步骤 | 产物（名 = 路径） | 完成语义（post） |
|---|---|---|---|
| 1 | device-profile | run_scope=`project/inputs/extracted/sqt-auto-test/run-scope.json` | project/inputs/extracted/sqt-auto-test/run-scope.json 落盘（env 映射 + modes_active + run_parameters 判定留痕） |
| 2 | run-behave | run_status=`project/inputs/extracted/sqt-auto-test/run-status.json` | project/inputs/extracted/sqt-auto-test/run-status.json 落盘（RUN_ID/计数/健康检查警告留痕）且 logs/<RUN_ID>/run.json 存在（single 模式） |
| 3 | gen-defect-reports | defect_status=`project/inputs/extracted/sqt-auto-test/defect-status.json` | project/inputs/extracted/sqt-auto-test/defect-status.json 落盘（skip 判定 + 期望产物状态留痕：expectation_state=pending\|incomplete\|satisfied） |
| 4 | commit-run | commit_status=`project/inputs/extracted/sqt-auto-test/commit-status.json` | project/inputs/extracted/sqt-auto-test/commit-status.json 落盘（提交哈希或 skip 判定留痕）且（非 --no-commit 时）git commit 已完成 |
| 5 | fix-flash-retest | fix_status=`project/inputs/extracted/sqt-auto-test/fix-status.json` | 自跳（默认，零产物）或 project/inputs/extracted/sqt-auto-test/fix-status.json 落盘（编译/刷写/回归轮次留痕） |
| 6 | parallel-run | parallel_status=`project/inputs/extracted/sqt-auto-test/parallel-status.json` | logs/<BATCH_ID>/parallel-summary.md 落盘（子模块内，管辖豁免）且 project/inputs/extracted/sqt-auto-test/parallel-status.json 落盘（results 聚合留痕）且（非 --no-commit 时）git commit 已完成 |
| 7 | soak-run | soak_status=`project/inputs/extracted/sqt-auto-test/soak-status.json` | 自跳（默认/归档暂停零产物）或 project/inputs/extracted/sqt-auto-test/soak-status.json 落盘（run_id/PID/存活判定留痕） |

#### defect-report（3 步）

| # | 步骤 | 产物（名 = 路径） | 完成语义（post） |
|---|---|---|---|
| 1 | defect-context | report_context=`project/inputs/extracted/defect-report/def-ctx.json` | `project/inputs/extracted/defect-report/def-ctx.json` 存在且 `defects[]` 与 `failures[]` 一一对应（len ≥ run.json failed+errored） |
| 2 | defect-report-gen | defect_reports=`project/tests/defect-reports` | 批次目录 `project/tests/defect-reports/` 下 `<imei>_<ts>/` 落盘（含 def-ctx.json、def-*/report.md、defect-summary-*.md；默认含 logs/ 归档）且模板占位符残留校验 rc=0 |
| 3 | defect-enhance | enhance_status=`project/inputs/extracted/defect-report/enhance-status.json` | `project/inputs/extracted/defect-report/enhance-status.json` 落盘且批次内全部 DEF 的两个 def.* 锚点与 summary 的五个 batch.* 锚点均已定稿（verify rc=0）、enhancement*.json 剩余数为 0 |

#### sqt-defect-feedback（4 步）

| # | 步骤 | 产物（名 = 路径） | 完成语义（post） |
|---|---|---|---|
| 1 | gate-check | gate_status=`project/inputs/extracted/sqt-defect-feedback/gate-status.json` | project/inputs/extracted/sqt-defect-feedback/gate-status.json 落盘（rc 语义：0 全过 / 2 带警告过 / 1 阻塞） |
| 2 | generate-dr | dr_dir=`project/specs/sqt-dr` | project/specs/sqt-dr/ 下 SQT-DR 产物落盘（批量模式另有 sqt-dr-index-{spec_id}.md）且 validate rc=0 |
| 3 | ai-review | review_status=`project/inputs/extracted/sqt-defect-feedback/ai-review-status.json` | project/inputs/extracted/sqt-defect-feedback/ai-review-status.json 落盘（对账计数/ASIL 标注/复检 rc 留痕）且 validate 复检 rc=0 |
| 4 | lifecycle | lifecycle_status=`project/inputs/extracted/sqt-defect-feedback/lifecycle-status.json` | SQT-DR 状态行/§6 ci 行/§8 推荐命令已刷新且（per-domain 场景）sqt-dr-index 状态计数已同步（status 只读除外，以脚本 stdout JSON 为凭） |

#### change（5 步）

| # | 步骤 | 产物（名 = 路径） | 完成语义（post） |
|---|---|---|---|
| 1 | diff-scan | change_root=`project/changes/cr-active`<br>diff_report=`project/inputs/extracted/change/diff-report.json` | diff-report.json 落盘且每个 input 文件均有比对结论（新增源/修改源/语义待核），策略 run.py rc=0 |
| 2 | stage-infer | impact=`project/inputs/extracted/change/impact.json` | impact.json 落盘且 affected_stages 非空（或显式记录仅 §4 登记），策略 run.py rc=0 |
| 3 | cr-doc | cr_doc=`project/changes/cr-active/cr-active.md` | project/changes/cr-{id}/cr-{id}.md 落盘且 frontmatter affected_stages 与 impact.json 一致，策略 run.py rc=0 |
| 4 | stub-scaffold | specs_root_out=`project/specs` | 每个 specs-owning 受影响阶段的 cr-{id}-impact.md 均落盘（status: pending），策略 run.py rc=0 |
| 5 | index-rebuild | cr_index_md=`project/changes/cr_index.md`<br>index_json=`project/changes/changes-index.json` | cr_index.md 与 changes-index.json 均重建且含本 CR，validate rc=0，策略 run.py rc=0 |

#### feedback（4 步）

| # | 步骤 | 产物（名 = 路径） | 完成语义（post） |
|---|---|---|---|
| 1 | uf-create | feedback_root=`project/feedback`<br>index_json=`project/feedback/feedback-index.json` | project/feedback/ 下出现本条 UF-*.md（status=open，validate rc=0）且 feedback-index.json 已重建含本条 |
| 2 | uf-query | —（纯分析/查询步，无产物） | — |
| 3 | uf-fix | —（纯分析/查询步，无产物） | 目标 UF frontmatter status=fixed 且 fix.fixed_artifacts 非空（tooling 层另含 plan_summary/plan_approved_at），索引 next_action 已刷新为 verify |
| 4 | uf-verify | —（纯分析/查询步，无产物） | 目标 UF frontmatter status ∈ {closed, verify_failed} 且 verification.evidence 非空，索引 next_action 已刷新（closed→none / verify_failed→fix） |

#### review（6 步）

| # | 步骤 | 产物（名 = 路径） | 完成语义（post） |
|---|---|---|---|
| 1 | stage-router | —（纯分析/查询步，无产物） | matrix run.py rc=0（门控全过）且 stats.mechanical_gates 已宣示 |
| 2 | artifact-load | —（纯分析/查询步，无产物） | 审查对象路径 + 检查单已加载确认（模块化 stage：选定模块名与产物路径回显） |
| 3 | item-review | —（纯分析/查询步，无产物） | 逐项判定完成（检查单每条均有结果）且模块化 stage 的累加报告已落盘 |
| 4 | verdict-derive | —（纯分析/查询步，无产物） | verdict 已推导且回显（rc 语义：approved=0 / conditional=3 / rejected=4） |
| 5 | report-gen | review_specs_reports=`project/specs`<br>review_tasks_reports=`project/tasks` | REVIEW 报告与 SIGNOFF 表单均已落盘（-signoff.md 存在且签名栏为空） |
| 6 | signoff-verify | —（纯分析/查询步，无产物） | SIGNOFF 校验通过且 REVIEW 报告 signoff/deviations/release_conditions 已同步（放行结论已输出） |

#### upstream-feedback（2 步）

| # | 步骤 | 产物（名 = 路径） | 完成语义（post） |
|---|---|---|---|
| 1 | resolve-cause | root_cause=`project/inputs/upstream-feedback/root-cause.json` | `project/inputs/upstream-feedback/root-cause.json` 存在且含 root_cause_owner / root_cause_layer / recommended_upstream_stage / blocking_question 四键 |
| 2 | build-candidate | feedback_candidate=`project/inputs/upstream-feedback/candidate.json` | `project/inputs/upstream-feedback/candidate.json` 存在且顶层含 feedback_command_ready 与 feedback_candidate 两键 |

**审查门控与路由**：_（审查矩阵资产缺失——`review` 命令 stage-router 的 stage_matrix.json 读不到：`D:\project\yxspec_framework\steps\commands\common\test\review\steps\stage-router\strategies\stage-router\matrix\assets\stage_matrix.json`；报告该项如实标注「审查矩阵不可用」，全部 stage 的审查门控不可判定）_

**索引与约定路径**（阻塞项 / Upstream Feedback / 变更请求 / 缺陷闭环判定的取数点）：

| 用途 | 路径 |
|---|---|
| UF 索引 | `project/feedback/feedback-index.json` |
| UF 散文件兜底 | `project/feedback/UF-*.md` |
| CR 机读索引 | `project/changes/changes-index.json` |
| CR 人读索引 | `project/changes/cr_index.md` |
| CR 文档与 stub | `project/changes/cr-{id}/cr-{id}.md + project/specs/{stage}/cr-{id}/cr-{id}-impact.md` |
| SQT-DR 索引（批量模式优先） | `project/specs/sqt-dr/sqt-dr-index-*.md` |
| SQT-DR 分域单份（无索引时） | `project/specs/sqt-dr/sqt-dr-*.md` |
| 缺陷报告（无 SQT-DR 时兜底） | `project/tests/defect-reports/<imei>_<ts>/def-*/report.md` |
| 编码三子阶段模块状态机 | `project/tasks/coding-*/pipeline_state.json（当前批次；缺失 → 退回「产物 + 审查」判定）` |
| 台账遥测 | `project/traceability/<stage>/{trace.jsonl,metrics.jsonl,run.log?}` |
| 步进游标 | `project/traceability/<stage>/<stage>.cursor` |

索引缺失/过期 → 建议执行重建（变更索引重建 = change 命令；上游反馈索引重建 = feedback 命令），**不自动写**；散文件兜底扫描后仍无 → 如实写「无」，不臆造。

**下一步推荐优先级（冻结规则，逐条按序求值，命中即停；全部不命中 → 走编排图出边求值）**：

| 优先级 | 条件（磁盘事实） | 推荐动作 | 推荐理由 |
|---|---|---|---|
| P0 | 存在 severity ∈ {blocking, major} 且状态 ∈ {open, fixed, verify_failed} 的 Upstream Feedback | 上游反馈修复（feedback，fix UF-...）或上游反馈验证（feedback，verify UF-...） | UF 是跨阶段真实阻塞，必须先处理；被该 UF 阻塞的阶段不得推荐为立即执行，除非推荐动作本身即 UF 处理 |
| P0.1 | 最新 SQT-DR 审查已通过/待签，且存在未闭环 DEF（Fix Group 未完成 / local_fix / env_retest / regression_verify / close） | 按 SQT-DR 推荐章节的 fix-grp 动作闭环；本仓对应命令 = extract.cmds（优先 §8 → fallback §9 → Fix Group） | SQT-DR 分析已完成，但 DEF 实际修复/复测/回归/关闭未完成；stage 审查通过不等于 DEF 闭环完成 |
| P0.2 | 最新 SQT-DR 审查 final_verdict=rejected | 阶段审查流程（review，sqt_defect_feedback）修正后重新审查 | 缺陷分析文档未过门控，不能进入 DEF 修复闭环 |
| P1 | 当前主线阶段对应命令存在审查 rejected，且该 rejected 明确影响当前推荐动作依据（其被审产物即推荐动作的输入） | 阶段审查流程（review <对应 stage_token>）修正后重新审查 | 必须先解决影响当前动作依据的门控问题 |
| P1.5 | 历史阶段存在 rejected，但已被后续 approved 产物 / SQT-DR 路由覆盖 | 照常推荐当前动作；在阻塞项与修正要点中提示补审/补签 | 避免历史门控记录压过当前 DEF 闭环主线 |
| P1.3 | 待推荐阶段命中未关闭 CR 的 pending stub（CR 索引 + 各 project/specs/{stage}/cr-{id}/cr-{id}-impact.md 的 stub status=pending） | 照常推荐原阶段动作，「修正要点」追加 CR 提醒（advisory，不改推荐动作） | CR 影响未消化，提示先回填 stub 或按 CR 范围增量执行；非硬阻塞 |
| P2 | 某 stage 被审产物已齐备，但审查报告不存在（该 stage 审查门控=是） | 阶段审查流程（review <对应 stage_token>） | 门控：产物完成后必须先审查 |
| P3 | 最新阶段已审查通过（或为无门控阶段）且下游阶段未开始 | 编排图出边 when 成立的那条边的本仓命令（给该命令启动方式） | 正常推进至下游阶段；**入口名只从上文命令清单取**，禁止用 stage token 拼 yxspec-<token> |
| P4 | 工作区刚开始（所有本仓命令产物均未落盘） | 编排图入度为零的首节点的本仓命令（init — SOR 文档解析） | 初始化项目 |
| P5 | 全部阶段完成且 DEF 全部闭环 | comp（合规检查）+ traceability（追溯矩阵）——经专用流程触发，标注触发方式；如需发布再走发布链 | 合规检查 + 追溯矩阵；无独立用户入口的阶段如实标注，不杜撰入口 |

**SQT-DR 缺陷闭环路由纪律（冻结顺序；P0.1/P0.2 命中后按本纪律选推荐哪个 fix-grp 动作）**：

> 旧单体 SKILL.md「Step 5.6 SQT 缺陷闭环路由扫描」的**冻结路由纪律**（迁移补齐：原表只在 context_map 里声称『责任分类顺序保留于 P0.1/P0.2 理由列』，实际理由列未含顺序——本条即该顺序的单源）。求值顺序与 P0~P5 同档：先按本纪律定「推荐哪个 fix-grp / 哪条闭环动作」，再由 P0.1/P0.2 决定是否进入 DEF 闭环。
- 多个责任分类同时存在时，推荐顺序**固定为**：`uncertain / test_env` → `test_case` → `test_script` → `app_code` → `regression_verify` → `close`；只有全部 DEF 修复/复测/回归/关闭项完成后，才建议进入 `comp` / `traceability`。
- `responsibility_class=待确定/uncertain` → 推荐补证据 / 人工 triage，**不得直接编码修复**。
- `responsibility_class=测试环境/test_env` → 推荐环境修复/复测（必要时对目标 TC 原子复测）；自治档走 `env_retest` 裸复测。
- `responsibility_class=测试用例/test_case` → 推荐 SQT-TC 修订（上游阶段=sqt_case_design）或向上游创建反馈；自治档走 `fix_test_case`，**⚠️ 禁 `--all`**（整批编排会重生成大片用例、冲掉回归基线；改后必复测）；此步绕过 SQT 评审门，残余风险记录在案，确需整批改则回落人工。
- `responsibility_class=测试脚本/test_script` → 推荐脚本增量同步（`--mode=sync-tc --fd=<FD>`，作用域锁定受影响功能域）或脚本修复；自治档走 `fix_test_script`，同样绕过 SQT 评审门，残余风险记录在案；改后必复测。Tier D 回流场景改用用例设计流程。
- `responsibility_class=编码修复/app_code` 且 Fix Group 未闭环 → 优先推荐 SQT-DR `## 8. 下一步推荐修复命令`（旧版 fallback `## 9`）中对应 fix-grp 的完整编码修复动作（编码修复流程 app-coding）；动作必须含 SQT-DR 路径、Fix Group ID、def 列表、失败模式、应定位的协议/逻辑链路、处理要求、完成条件。**自治档 triage_retest 先行**：app_code 组 `open` DEF 第一步是裸复测探真假（不改码/不刷写，在正确台架按 IMEI 绑定对目标 TC 原子复测）——pass → 判环境假失败（`triage_pass`，open→verified + 反分类 `测试环境`，省整轮诊断/刷写）；fail → 才进 `fix_start` 走编码修复链；证据校验强度同 regression_pass，防间歇 pass 误闭真缺陷。
- `regression_verify` → 优先推荐 SQT-DR `## 8.4 测试复测与关闭命令`（旧版 fallback `## 9.3`）中按 Fix Group 的回归 TC 原子复测（**不整跑 feature**）；章节缺失再按 `## 6. CI 回归计划`（旧版 fallback `## 7`）拼装。
- `close` → 优先推荐 SQT-DR `## 8.4 测试复测与关闭命令`（旧版 fallback `## 9.3`）中的 close 动作：更新质量趋势、closure_evidence 与 SQT-DR §6 CI 回归状态。
- Fix Group 优先：推荐必须以 `fix-grp-xxx` 聚合输出，**不按单个 def 铺开**；读取字段优先级 = `responsibility_class` / `def列表` / `失败模式` / `建议定位链路` / `推荐处理` / `完成条件` / `def报告位置`，其次才参考 Fix Group 明细里的 `next_action` / `target_root_cause` / `trace_status`。责任分类读取顺序同样以 `responsibility_class` 优先。
- 状态语义必须区分：`sqt_defect_feedback` 阶段 `approved/conditional + signoff` **仅表示 SQT-DR 分析文档完成**，不表示 DEF 实际闭环完成；仍存在 `local_fix` / `env_retest` / `regression_verify` / `close` 待处理项时，阶段状态必须表达为 `SQT-DR 已完成，DEF 闭环待处理` 或 `分析阶段已完成，待执行 DEF 修复/复测/关闭`。

**降级链**（取数缺失时逐级 fallback；报告须标注 fallback 层级）：
- SQT-DR 推荐章节缺失：## 8. 下一步推荐修复命令 → ## 9. 下一步推荐修复命令（旧版） → ## 2. 开发定位视图（Fix Group） → 旧版缺陷闭环路由表 / DEF 主表
- 审查报告定位失败：<报告目录>/<report_stem>-*.md（review 命令写盘名，无 report- 前缀） → find project/specs project/tasks -name '*<stage_token>*.md' → 记「审查未执行」（P2）
- UF/CR 索引缺失或解析失败：读索引（见上方索引与约定路径表） → 扫描散文件（project/feedback/UF-*.md / project/changes/cr_*/cr-*.md）兜底 → 在报告附注建议执行索引重建（不自动写）
- 当前命令产物名与 when 条件对不上：按产物名在各命令注册表对号 → 按条件原句中的字面文件名/目录名直接查盘 → 标「条件不可判定」并原样展示条件句（不猜）
- 遥测/游标缺失：台账 trace/metrics → 游标 project/traceability/<stage>/<stage>.cursor → 命令完成度以产物落盘为唯一判据（遥测只作健康度佐证）

**旧单体（yxspec-next）语义 → 新架构落位对照**（迁移对账：旧内容每一行都有去向；标「已废除」= 被机制取代、不再实现）：

| 旧单体内容 | 新架构落位 |
|---|---|
| Runtime binding：随包 scripts/ 定位 + package root 不参与 workspace 推导 | **已废除**——单仓基线，宿主 cwd 即仓根；无随包定位、无 marker 探测（旧 resolve_workspace.py 删除理由） |
| resolve_workspace.py --require project/tasks（零候选/多候选停步报 WORKSPACE_ROOT_NOT_FOUND / AMBIGUOUS） | **已废除**——推荐「续跑/启动」改成读 `project/traceability/<stage>/<stage>.cursor`（宿主注入的步进游标）；工作区不适用时在报告附注如实标注，不再有 resolver JSON envelope |
| Authority：V+ 工作流阶段顺序与审查门控（下方权威映射表为单一事实源） | 本注册表（编排图 + 各命令产物声明 + 审查门控与路由节）= 同类单一事实源；重打包再生，运行期零仓依赖 |
| 权威映射表 26 行｜stage_token 列 | **唯一权威 = review 命令 stage-router 的 stage_matrix.json**（审查门控与路由节全文烘焙）；本命令不另立阶段清单 |
| 权威映射表｜下一步表达列（能力描述 + 已迁移流程附实指 skill 名） | **本注册表命令清单**（命名 = commands/<目录名>）；stage_token → 本仓命令的对号由「被审产物路径证据」给出，**禁止用 stage token 拼 yxspec-<token>** |
| 权威映射表｜spec 产物（glob）列 | 烘焙进本注册表：审查门控与路由节的 target_glob + 各命令「产物（名 = 路径）」列；运行期直接 glob/查盘，不靠记忆 |
| 权威映射表｜任务文件/目录列（task_init.md / task_prd.md / task_sw_req.md 等别名） | **完成度口径变更**：新架构完成权威 = 命令各步产物落盘（步完成数/总步数，与 post 同判据）；旧「任务文件 done=true / total」不再作为完成依据（任务文件只作历史注释与别名的对照来源） |
| 权威映射表｜review 门控列（是/否） | 审查门控与路由节的 stage 清单（有审查 stage 即门控=是，无审查 stage 的流程按无门控处理） |
| 权威映射表｜下游 stage 列 | 编排图出边的 `when` + `to`（`to` 已按路径证据换成命令名） |
| 权威映射表备注：命名三分离（stage_token ≠ 流程标识 ≠ 产物目录） | 保留于本对照；正文只输出命令清单名与 stage_token 两列，不混用 |
| 权威映射表备注：审查报告与产物同目录、swe_coding_do token 例外、find 兜底 | 审查门控与路由节的「审查报告定位」两口径 glob + find 兜底命令（原文口径收编） |
| 权威映射表备注：SWE.3→SWE.4 无独立详设节点 / swe_coding plan→do→verify 三子阶段 / comp·traceability·hwe 无独立用户入口 / MBD 替代路线 | 各命令自身的 step-flow.yaml 与 assets（swe-coding-plan/do/verify 步骤序在本注册表各命令节）；无本仓命令的 stage 在审查门控与路由节标「本仓无对应命令」；MBD 路线由 mbd-dev 命令承载（本命令不判路线互斥） |
| Preserved flow step-1 扫描任务文件（统计完成状态） | 第一步采集（台账/游标）+ 第二步逐命令判定（产物落盘为完成权威）；任务文件完成率见上行「完成度口径变更」 |
| Preserved flow step-2 扫描产物（多根，不只 specs/ 顶层；coding-*/pipeline_state.json） | 第二步逐命令判定「产物（名 = 路径）」列逐一查盘；模块状态机索引见索引与约定路径表 |
| Preserved flow step-3 扫描审查报告（{report_stem}-*.md 定位 + find 兜底） | 审查门控与路由节的报告落点/命名单一口径 + find 兜底 |
| Preserved flow step-4 阶段状态判定（六态） | 第二步状态枚举：已完成 / 进行中 / 待审查 / 审查未通过 / 未开始 / 需重做（stale）+ SQT-DR 已完成·DEF 闭环待处理 |
| Preserved flow step-5 阻塞检查（blocking CLQ / critical 静态发现 / rejected / 未关闭 UF） | 第三步 P0/P1/P2 优先级 + 报告「2. 阻塞项」节（CLQ blocking 取数：project/inputs/clarify/clq_index.json 的 blocking 余量；静态发现取 project/tests/static 最新轮次） |
| Preserved flow step-5.5 Upstream Feedback 扫描 + UF 阻塞表 | 索引与约定路径表 + 报告「Upstream Feedback 阻塞项」节 + P0/P0.1 规则 + 降级链（索引缺失先建议重建） |
| Preserved flow step-5.6 SQT 缺陷闭环路由扫描（第八章优先 / Fix Group 优先 / 责任分类优先 / 状态语义区分 / DEF 闭环优先 / 自治档 triage_retest） | P0.1/P0.2 规则 + 降级链 + 报告「SQT-DR 下一步推荐摘要」节（Fix Group 聚合列：def 数 / failure_mode / 建议动作来源）；责任分类固定顺序 + 自治档 triage_retest/禁 --all 等纪律 = 本资产 `sqt_routing_discipline` 单源（渲染进「SQT-DR 缺陷闭环路由纪律」节），「审查通过≠DEF 闭环」纪律保留于 P0.1、P0.2 的理由列 |
| Preserved flow step-5.7 变更请求（CR）扫描 + CR 状态表 + P1.3 提醒 | 索引与约定路径表 + 报告「变更请求（CR）状态」节 + P1.3 规则（advisory，不改推荐动作） |
| Preserved flow step-6 Stale 检查 | 报告「4. Stale 产物」节（本命令零交付物，不写清理动作，只提示） |
| Preserved flow step-7 推荐下一步（P0~P5 判定） | 注册表「下一步推荐优先级（冻结规则）」表 + 前四步求值（全不命中 → 编排图出边求值） |
| Preserved flow step-8 计算完成度（任务完成率 / 模块阈值 / 去重变体 / 加权平均） | 第二步命令完成度（已完成步数/总步数，等权）+ 报告整体进度；模块阈值由 pipeline_state.json 承载；verify 变体去重：编排图入边并列的两条（swe-coding-verify / swe-coding-verify-pc）按实际采用一条计入分母 |
| Preserved flow step-9 输出建议（固定模板四章节） | 第四步报告模板（结构含旧四章 + UF/CR/DEF 三小节，逐节保留） |
| Gate Check：无门控条件（可随时执行） | 无 io 输入 → 本步 gate/post 空渲染（随时可执行）；执行前提改为「工作区存在 project/」——不存在即如实输出「工作区未初始化」并建议 init，不报错不臆造 |
| 第一原则 只读分析 / 单一事实源 / 零臆造 | step.yaml node.principle + 策略「第一原则」节（话术收编） |
| 阶段专属约束 1~6（进度分析 / 阻塞检测 / 输出格式 / 不写文件 / 不自动执行 / UF 优先级） | node.principle（不写文件、不自动执行）+ 策略「纪律」节 + 注册表规则表（UF 优先级 = P0） |
| Subagent 策略（task+spec+review ≥10 文件 → 只读 subagent 并行扫描；上下文 ≥80% → 压缩产物详情） | node.principle（派发批粒度纪律：同一批次发出全部扫描窗口，禁止逐个阻塞等待）+ 策略「第一步」派发段（计数阈值与压缩口径） |
| Failure：审查报告定位失败 / SQT-DR 章节缺失 / UF·CR 索引缺失 / 文件写入 / 提交 | 注册表降级链 + 报告附注节；文件写入=零交付物落盘；提交=只读元命令无提交语义 |
| 输出文件（无文件输出） | io.outputs 为空 → post 空渲染；与「无交付物」保持同义（完成条件即本步 post） |
| 完成条件 1~6 | 报告模板「完成条件」自检块（六条逐条对应） |
| 完成后建议（动态建议对应流程；不自动执行下一阶段） | 编排图出边 + advise 策略（command-flow.yaml 派生）+ 本命令零路由话语 |
| 阶段状态：completed | 本命令单步走到 inject `=== DONE ===` 即完成（无中间产物交接） |
| 前置：agents/openai.yaml（命名 agent / 固定模型） | **已废除**——宿主通用 subagent 原语 + 提示注入制（只读扫描按 node.principle 的批粒度纪律派发） |

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage next \
  --node next-report --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
