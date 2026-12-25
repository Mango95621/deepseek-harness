<!-- 占位符映射表（project-bootstrap Phase 1B 填充；来源 = Phase 0 机制画像 + Phase 1 code-to-srs 分组表）：
  {{PROJECT_NAME}}      项目名
  {{SPEC_ID_DEFAULT}}   默认文档编号（与项目 yxspec.json / 配置一致）
  {{SRS_OUT}}           上游 SRS 路径（= Phase 1 落成的 code-to-srs 输出，如 doc/srs/sw-srs.md）
  {{SRS_DOMAINS}}       SRS 功能域数量与组织说明（如"14 功能域，§4/§5 对偶"）
  {{P_GROUP_TABLE}}     PRD 分组表（由 code-to-srs 分组表逐组推导 FC 归属，见 Phase 1B 生成规则）
  {{NO_MODULE_FCS}}     无对应模块的 FC 域注记（如"FC-02 蓝牙/FC-08 控车无模块，缺省不建组走 [SRS-NO-SOURCE]"；全有则删句）
  {{H_EVIDENCE}}        H 类硬件证据源描述（画像平台/模组 + 产品配置文件）
  {{PLATFORM_CONF}}     平台/产品配置文件（Phase 2 骨架变量 PRODUCT_MODEL 填充用）
  {{COMMIT_RULE}}       提交规则（仓库/前缀/中文描述）
  生成时删除本映射表注释块。
-->

---
name: swr-srs-to-prd
description: |
  从 code-to-srs 产出的 SW-SRS 软件需求规格书逆向提升生成 PRD 产品需求规格书（ASPICE SYS.1 逆向路径）。
  当用户要求"从 SRS 逆推 PRD"、"SRS 反推产品需求"、"逆向生成产品需求规格"、"SWR 转 PRD"、
  "从软件需求生成产品需求"时触发。按 FC 功能域分组，经盲派发（spawn-file + sha256）滑窗并发 ≤5 个
  子 agent 抽象提升，mailbox 收口。仅生成 PRD（F/P/H/M/T/R 六类 + 附录A）。
---

# 从 SW-SRS 逆向生成 PRD 产品需求规格书

## 1. 适用场景

{{PROJECT_NAME}} 已由 `code-to-srs` skill 从业务代码逆向产出 SW-SRS（`{{SRS_OUT}}`，{{SRS_DOMAINS}}、FUN/IF 两类 15 字段条目）。本 skill 以该 SRS 为**唯一上游输入**，向上抽象提升为符合 ASPICE SYS.1 的产品需求规格书（PRD）：功能需求（F 类，9 列表格）+ 非功能需求（P/H/M/T/R 五类，6 列表格）+ 附录 A。仅生成 PRD，不改 SRS。

**上游事实基线**（任何条款与本 skill 描述冲突时以下游产物/代码为准）：

- SW-SRS 成品 `{{SRS_OUT}}`（条目 15 字段含：功能描述/输入信息/前置条件/处理规则/预期输出/流程逻辑/异常处理/安全要求/接口依赖/关联需求/约束条件/性能要求/优先级/ASIL等级/需求来源/实现追溯）
- 机制画像（H 类硬件佐证的唯一旁证）
- 产品配置 {{PLATFORM_CONF}}（产品名/版本）

## 2. 核心原则

### 2.1 逆推路径（抽象提升，非搬运）

```
SW-SRS 条目（FUN/IF，15 字段，软件行为语义）
    ↓ 层级提升（SWE.1 → SYS.1）
PRD 条目（REQ-F 9 列表格行 + REQ-P/H/M/T/R 6 列表格行，产品能力语义）
    提升规则：主语从「模块/进程」→「终端/产品」；
             内部消息/属性/导出 API 等实现细节 → 删除或并入触发条件（产品语义化）；
             协议编码 token（0x命令ID/Bit位图/帧字段布局/校验细节）→ 移入验收准则列；
             行为语义级数值（周期/阈值/时长/容量）→ 保留在描述或验收准则列；
             性能要求字段的量化指标 → 拆出独立 REQ-P 条目
```

「SRS 里有的软件行为」≠「产品需求」。提升不了产品语义的不硬提，证据缺失的进 A.2 开放问题（OI）。

### 2.2 ID 体系

```
Worker 阶段: D{组号}-PRD-{TYPE}-T{序号}          TYPE ∈ {F, P, H, M, T, R}
merge 阶段:  REQ-F-{fc:02d}{seq:04d}             fc=2位功能域编号（01~12）
             REQ-P-{domain:02d}{seq:04d}         domain=2位子类号（按 nfr_sub_anchors.P 定义顺序）
             REQ-H-{domain:02d}{seq:04d} / REQ-R-{domain:02d}{seq:04d}  同 P
             REQ-M-{seq:04d} / REQ-T-{seq:04d}   无 domain 段，全局连续
```

完整格式定义 = 本包 `references/prd-anchor-spec.yaml → id_format_spec`（自包含单点权威）。

### 2.3 模板驱动 + 锚点自包含 + 证据强制

- 章节结构严格按 `references/prd.md.tpl`（8 章 + 附录 A），不可缺漏——该模板自 `yxspec-prd-analysis/templates/prd.md.tpl` vendor 适配逆向路径（来源列指向 SRS 条目而非 SOR 解析件）。
- **锚点规格自包含** = `references/prd-anchor-spec.yaml`：functional_class（FC 域）、nfr_sub_anchors（P/H/M/T/R 子锚点）、id_format_spec、channel_enum、srs_domain_hints（SRS 域 → FC 映射）。**项目层锚点模板若缺上述参数段（常见：仅有 categories/product_type），本文件即单点权威，worker 不读任何项目层锚点。**
- 「来源」列必须可追溯：`[{SWR-ID} {一句话概述}](../srs/sw-srs.md#{SWR-ID})`（路径按实际 SRS 位置相对化）；数值从 SRS 性能要求/处理规则**逐字照搬**，禁止用行业惯例替换。

### 2.4 并发编排

按 FC 功能域分组派发 `general-purpose` 子 agent：滑窗并发 ≤5、盲派发（渲染产物全文不进主会话）、mailbox 完成信号（decision.json 落盘）、watchdog 超时收口、断点续传（详见 §3 Phase 3）。

### 2.5 层级边界判定（A~F 类排除，规则单点：`references/boundary_rules.json`）

**「软件需求」≠「产品需求」。** 内部接口/实现细节/内部调试是软件架构决策（SWE.2 范畴），不立 PRD 条目。规则权威在 `references/boundary_rules.json`（改规则只改该文件），三层执行：

| 层 | 执行点 | 动作 |
|----|--------|------|
| L1 分组排除 | Phase 1 生成 params.json | 纯内部机制域不派发提升任务；external_iface_whitelist（外部协议族）强制保留 |
| L2 提升排除 | worker prompt 硬性约束 R1~R5 | 已派发条目中的内部接口/实现细节不立 REQ；拿不准 → decision.json `borderline` 数组上报，merge 裁决 |
| L3 merge 校验 | Phase 4 第 1 步 + `collect_check.py --check leak` | 按 leak_patterns 输出描述列实现 token 泄漏清单（`.spawn/leak_report.json`），controller 复核后修正 |

类别：A 内部接口（drop，效果并入使用方 F 条目触发条件）｜B 实现细节（drop，行为语义并入 F 描述）｜C 软件资源约束（产品可观测 → REQ-P；否则 drop）｜D 内部调试支撑（drop；外部诊断 KEEP）｜E 无法提升产品语义（to_tbd → A.2 OI）｜F 同构功能族（merge_hint：>阈值条同构归并 1~2 条）。

**external_iface_whitelist 优先级最高**，任何 scope 下保留。scope：`business`（缺省，A~F 全排除）/ `full`（全量提升，仅资产盘点用）。

### 2.6 H/M/T/R 证据边界（逆向路径特有约束）

SRS 不承载硬件选型/结构/试验/法规内容。H/M/T/R 四类**只立项有证据者**：

- H 类：{{H_EVIDENCE}} 可佐证的硬件构成（模组/平台/接口）；
- M/T/R 类：SRS 与画像通常无源 → 缺省全部 `[SRS-NO-SOURCE]` 登记 A.2 OI，**禁止臆造**；
- P 类：主要来自 FUN「性能要求」字段（周期/超时/重试/容量），证据充分。

空锚点不生成子节不留占位；第 4~8 章任一章无条目时保留章标题 + 一行 `[SRS-NO-SOURCE]` 注记并同步 A.2 OI。

## 3. 执行流程

### 目录约定

```bash
WORKSPACE=$(git rev-parse --show-toplevel)   # 业务仓根（含 .agents/ 与 project/）
SRC_ROOT="<代码根>"                           # SRS/画像/配置所在
SKILL_ROOT="$WORKSPACE/.agents/skills/swr-srs-to-prd"
SRS_FILE="$SRC_ROOT/{{SRS_OUT}}"             # 唯一上游输入（code-to-srs 产物）
BDIR="$SRC_ROOT/doc/prd"                     # 输出目录（与 SRS 目录同级）
OUT="$BDIR/prd-{spec_id}.md"
SPAWN="$BDIR/.spawn"                         # 邮箱目录（草稿不入库，加入 .gitignore 忽略）
```

### Phase 0: SRS 盘点

```bash
mkdir -p "$SPAWN"
python3 "$SKILL_ROOT/scripts/scan_srs.py" --srs-file "$SRS_FILE" --out "$SPAWN/srs_scan.md"
```

脚本输出各功能域的 FUN/IF 条目计数与标题抽样。**rc=2（SRS 为骨架无条目）→ 停步**，提示先完成 `code-to-srs`（含 merge）再运行本 skill。

人工补充：核对 SRS 封面版本与统计一致；确认 SRS 条目总量（预估 worker 组数与阅读预算）。

### Phase 1: FC 分组策略 + params.json 落盘

分组原则（**先过 §2.5 边界 L1 层**，`--scope business` 缺省）：每个 FC 域至少归属一组；每组吸收 SRS 条目 ≤60 条；同一 SRS 子节可按条目语义面拆给多组（params.json 注明过滤条件）；总组数 8~12。FC 域与 SRS 子节的映射依据 = `references/prd-anchor-spec.yaml → srs_domain_hints`。

**参考分组表**：

{{P_GROUP_TABLE}}

{{NO_MODULE_FCS}}

每组落盘 params.json（worker 权威数据源）并校验：

```bash
python3 "$SKILL_ROOT/scripts/collect_check.py" --check params \
    --params-file "$SPAWN/P03.params.json"
```

params.json 字段：group_id / group_name / spec_id / scope / fc_list（FC 编号+名称数组）/ srs_sections（本组负责的 SRS 子节号+过滤说明数组）/ temp_id_prefix。

### Phase 2: 文档骨架初始化

复制 `references/prd.md.tpl` 到 `$OUT`（`cp "$SKILL_ROOT/references/prd.md.tpl" "$OUT"`）；把模板里的双花括号变量替换成实值——共 10 个：SPEC_ID（`--spec-id`，缺省 {{SPEC_ID_DEFAULT}}）、VERSION（V1.0）、DATETIME（实时命令）、PROJECT_NAME（{{PROJECT_NAME}}）、CUSTOMER_NAME（`[待确认：客户名称]`→OI，禁止臆造）、PRODUCT_MODEL（{{PLATFORM_CONF}}）、PROJECT_ID（`[待确认：项目编号]`→OI）、AUTHOR（AI 逆向生成标识）、PARENT_ID（上游 SRS 文档编号）、SRS_BASELINE（SRS 版本+日期+doc 子模块 commit）。

§3.1 总览行、§3.2/§4~§8 子节由 Phase 4 从 fragment 插入；骨架期不放每组追加标记。

### Phase 3: 逐组提升（滑窗盲派发）

**状态机**：pending（组号升序）/ in_flight（≤5）/ done；完成信号 = `$SPAWN/P{NN}.decision.json` 落盘。
**顺序约束**：组间无依赖（F/NFR 互引在 merge 阶段统一重排），直接滑窗。

#### 3.1 渲染（锚点 = 含花括号完整占位符串；--require 缺失 rc=3 拒绝派发）

```bash
DISPATCH="$SPAWN/dispatch/prd-worker-P03.md"; mkdir -p "$SPAWN/dispatch"
python3 "$SKILL_ROOT/scripts/render_prompt.py" --prompt "$SKILL_ROOT/prompts/prd-worker-prompt.md" \
  --map '{group_id}=P03' --map '{group_name}=<组名>' --map "{spawn_dir}=$SPAWN" \
  --map "{srs_file}=$SRS_FILE" \
  --map "{template_file}=$SKILL_ROOT/references/prd.md.tpl" \
  --map "{anchor_spec}=$SKILL_ROOT/references/prd-anchor-spec.yaml" \
  --map "{mapping_guide}=$SKILL_ROOT/references/field-mapping-guide.md" \
  --map "{boundary_rules}=$SKILL_ROOT/references/boundary_rules.json" \
  --map '{epoch}=<int(time.time())>' \
  --require '{group_id}' --require '{group_name}' --require '{spawn_dir}' \
  --require '{srs_file}' --require '{template_file}' --require '{anchor_spec}' \
  --require '{mapping_guide}' --require '{boundary_rules}' --require '{epoch}' \
  > "$DISPATCH"
PROMPT_SHA256=$(sha256sum "$DISPATCH" | cut -d" " -f1)   # 主会话禁止 Read 渲染产物全文
```

#### 3.2 打点 + 3.3 派发（payload ~1KB，spawn-file 通道）

```
Agent(subagent_type="general-purpose", description="prd P03 …", run_in_background=true, prompt=YAML):
  worker_role: prd-worker
  prompt_path: <SKILL_ROOT>/prompts/prd-worker-prompt.md   # 未渲染原件，worker 禁读
  prompt_file: <$SPAWN/dispatch/prd-worker-P03.md 绝对路径>
  prompt_sha256: <PROMPT_SHA256>                            # worker 首个动作 Read+核对
  workspace_root: <WORKSPACE>  /  srs_file: <SRS_FILE>
  spawn_dir / group_id / attempt: 1
  run_parameters: 见 params.json（worker 自行 Read）
  output_contract: fragment（F/NFR 分节标记）+ decision（status/计数/oi/tbd）+ 瘦回报
```

打点：spawn 前 `{"group_id","start_ts","status":"spawning"}` 追加 runtime 与 timeouts 两个 jsonl。
重派：渲染 {epoch} 复用首次值（同 sha256）；timeouts 追加新行（watchdog 重置）。

#### 3.4 滑窗循环与收口四关

```
取 ≤5 成批 → 逐组【渲染→打点→后台 spawn】→ 轮询（decision.json 落盘 或 agent 终止）
→ 四关收口 → 补位直至 pending 空
```

```bash
python3 "$SKILL_ROOT/scripts/collect_check.py" --check watchdog  --group-id P03 --spawn-dir "$SPAWN" --timeout 1800  # rc=1 超时→failed
python3 "$SKILL_ROOT/scripts/collect_check.py" --check decision  --group-id P03 --spawn-dir "$SPAWN"                 # rc=1/2→failed
python3 "$SKILL_ROOT/scripts/collect_check.py" --check fragment  --group-id P03 --spawn-dir "$SPAWN"                 # rc=1/3→failed
# 关4：status==done 且 f_count>0 → done；每组最多重派 1 次，二次失败保留 failed 零阻塞推进
```

#### 3.5 断点续传

重跑按产物存在性定位：decision+fragment 存在且四关过 = done 不重跑。

### Phase 4: 收尾（merge）

1. **边界过滤（L3 层，先于拼接）**：`collect_check.py --check leak --prd-file <拼接前中间态> --out-report $SPAWN/leak_report.json`；controller 复核——描述列实现 token 逐条改写为产品语义或移入验收准则列；borderline 条目逐条裁决（KEEP 须给理由）；F 类 merge_hint 归并同构条目
2. fragment 机械拼接：F 块小节 → §3.2 下（按 FC 升序）、NFR 块小节 → §4~§8 对应章（P/H/M/R 按锚点定义序、T → §7.2），剥离分节标记与 `3.2.[FC-XX]`/`4.[P-xxx]` 定位标签并重编为 3.2.1~N / 4.N~8.N
3. ID 重排：D{N}-PRD-{TYPE}-T{x} → 正式 ID（按 §2.2 id_format_spec；连续唯一，被删编号不留空洞），更新交叉引用
4. 收尾章节：§3.1 功能清单总览（每 FC 域取首条 REQ-F 代表行，全部 FC 域——无条目域列 `[SRS-NO-SOURCE]` 行）、A.1 需求统计摘要、A.2 开放问题（合并各组 decision 的 oi + tbd + E 类登记 + 封面待确认字段 + M/T/R 无源项）、A.3 关键参数审计表（P 类规格值 + SWR 来源 + fidelity）、A.5 六维自评（逆向路径仅 CMP/VER/TRC/CLR 四维实评，CON/PRI 记 N/A 并注明）
5. 清理校验：`grep -c '<!-- '` = 0、`grep -c 'FRAGMENT'` = 0、`grep -cE '\| D[0-9]+-PRD-'` = 0、`grep -c '{{'` = 0

### Phase 5: 提交

{{COMMIT_RULE}}（如：在文档所在子模块提交，前缀 `Doc:`，描述中文，只提交本次相关文件；不 bump 主仓子模块指针）。`$SPAWN/` 草稿不入库。

## 4. 失败与停止

| 触发 | 动作 |
|------|------|
| Phase 0 rc=2（SRS 无条目） | 停止，提示先运行 code-to-srs 完成 SRS |
| render rc=3 | 补锚点重渲染 |
| prompt_hash_mismatch / watchdog 超时 / decision 未落盘或 schema 不合 / fragment 空或标记不全 | failed + attempt+1 重派一次（可上调 --timeout 或拆组） |
| worker blocked | 保留进 A.2 OI（SRS 语义不足/需产品决策，不猜测） |
| 二次失败 | 保留 failed 零阻塞推进 |
| 全部 failed | 停止，首查组粒度过大或 SRS 质量问题 |

## 5. 质量检查清单

- [ ] 章节与模板一致（8 章 + 附录 A）；全部 FC 域在 §3.1 总览出现（无条目域带 `[SRS-NO-SOURCE]` 注记）
- [ ] SRS 每条 FUN（扣除 boundary_rules.json 排除类）至少提升 1 条 REQ-F 或有 borderline 裁决记录；external_iface_whitelist 外部协议接口条目全部保留
- [ ] FUN「性能要求」字段中的量化指标（扣除排除类）至少 1 条对应 REQ-P；数值与 SRS 逐字一致（A.3 审计表抽查）
- [ ] **层级零泄漏**：`--check leak` 复跑描述列候选为 0；描述列无模块宏/内部消息路径/属性 ID/函数原型/源文件路径/协议编码 token
- [ ] 每条 REQ 来源列 = SWR-ID 链接 + 概述；优先级映射正确（SWR P0/P1→must、P2→should、P3→could）
- [ ] H/M/T/R 仅证据条目立项，无源项全部收拢 A.2 OI；A.1 统计与条目数一致；全组 done
- [ ] 四条 grep 归零（注释标记、FRAGMENT、D[0-9]+-PRD-、{{）；待确认项全收拢 A.2

## 6. 输入参数

| 参数 | 缺省 |
|------|------|
| --srs-file | {{SRS_OUT}} |
| --spec-id | {{SPEC_ID_DEFAULT}} |
| --out | doc/prd/prd-{spec_id}.md |
| --scope | `business`（A~F 类层级排除；`full` 全量提升仅盘点用） |
| --concurrency | 5 |
| --timeout | 1800 |
