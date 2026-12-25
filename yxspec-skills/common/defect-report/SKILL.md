---
name: 'yxspec-defect-report'
description: '自动化测试缺陷报告生成（仅由用户显式调用）：从 auto_test 执行日志（run.json / console.log / device_asr.log / 每条 TC 的 api_calls.jsonl / assertions.json / protocol_check.log）确定性抽取证据与四类根因/责任归属分类，产出 def-ctx.json（schema 2.0）+ 逐 DEF 的 def-*/report.md + 批次 defect-summary-*.md，并按确定性补丁协议完成 AI 增强锚点的生成/应用/校验/过程文件清零。适用于 SYS-QT / SWE-UT / SWE-IT 各层级测试；产出是下游缺陷反馈闭环（sqt-defect-feedback）的主结构化输入。'
principle: '第一原则：① 脚本决定事实、AI 只补判断——证据抽取、失败聚类、DEF-ID 原子分配、严重度/优先级推导、模块候选定位、报告与 summary 的统计骨架全部由确定性脚本产出，AI 不得代写、不得改统计表/DEF 清单/严重度主表、不得自行分配 DEF-ID；② 数据抽取唯一通道——所有数据必须经 build_def_context.py → def-ctx.json，禁止独立 broad grep run.json / 源码 / 历史报告；③ 结构唯一权威——report.md 章节结构只认 templates/def-report.md.tpl v1.1.0（八章节），禁止恢复旧版 §6/§7/§8/§9；④ 增强必经确定性补丁——增强只能由 generate_enhancement_patches.py 生成、apply_enhancement_patches.py 应用、verify_defect_enhancement.py 校验，禁止手写 patch、禁止临时脚本或自由文本增强器替代、禁止直接改 Markdown 锚点外区域；⑤ 零臆造——证据缺口如实降级（日志不可用 → 不可用/TBD、模块不可定位 → confidence=none），不得编造模块路径、需求 ID 或 DEF 编号。编排薄壳：主 agent 盲执行、一次一步；每步以落盘产物 + run.py rc 为唯一完成依据，不确定即停。运行态三分区：流程产物落 project/inputs/（追溯定稿）与 project/tests/defect-reports/（批次交付物，跨命令 io 契约路径）、遥测落 project/traceability/<stage>/、留痕与游标落 project/traceability/——禁止 /tmp 与 project/ 外路径。Critical/P1-Immediate 缺陷应在完成后立即拉通开发评审（本命令不代行）。'
inputs: '{"logs_dir": "project/tests/auto_test/logs", "defect_reports": "project/tests/defect-reports"}'
outputs: '{"report_context": "project/inputs/extracted/defect-report/def-ctx.json", "defect_reports": "project/tests/defect-reports", "enhance_status": "project/inputs/extracted/defect-report/enhance-status.json"}'
disable-model-invocation: true
metadata:
  opencode/autoinvoke: false
---

# 自动化测试缺陷报告生成命令（SYS-QT / SWE-UT / SWE-IT 各层级）

> **定位**：编排薄壳 + 确定性脚本代理。把证据抽取与分类（build_def_context.py + find_module_candidates.py）、报告与 summary 渲染（generate_defect_reports.py）、增强补丁生成/应用/校验（generate/apply/verify_enhancement_patches）全部下放给各 step cell（运行件与模板随 cell 自包含），自身只负责流程契约 + 一次一步派发 + 停步判定。三子问题分工：Q1「发生了什么」= 确定性证据抽取（零 AI 自由度，脚本从日志独立重解析失败用例，run.json 仅作下限告警）；Q2「是谁的问题」= 单一权威分类器（classify_failure / classify_responsibility_class；提示词级摘要随 cell 的 references/rules/ 携带，冲突以代码为准）；Q3「怎么写给开发看」= 结构模板 + 确定性渲染（AI 只在确定性补丁协议的锚点内补 判定/证据/下一步 三行，锚点外一字不改）。追溯链：auto_test logs/<run_id>/ → def-ctx.json（failures[]/clusters[]/defects[]，一条 failed/errored TC 实例一个 DEF，cluster 仅 summary-only 视图）→ def-*/report.md + defect-summary-*.md →（增强补丁锚点定稿）→ 下游 sqt-defect-feedback 的 Gate 1 输入。

## 会话台账（命令级）

命令开头建统一运行态目录并确认**本次 run**（当前 run = runs/ 下字典序最新目录；最新档已有遥测（跑过）或不存在 → 开新档，否则沿用刚建的空档——与 inject --reset 同一新鲜规则，防两写者顺序歧义）：

```bash
RUNS="project/traceability/defect-report/runs"
mkdir -p "$RUNS"
LATEST="$(ls -1d "$RUNS"/RUN-* 2>/dev/null | sort | tail -1)"
if [ -z "$LATEST" ] || [ -f "$LATEST/trace.jsonl" ]; then
  LATEST="$RUNS/RUN-$(date +%Y%m%d-%H%M%S)"; mkdir -p "$LATEST"
fi
RUN_ID="$(basename "$LATEST")"
python3 project/traceability/mounts/scripts/ledger-command.py
```

执行期间把**命令级关键决策/阶段推进/产物/异常**追加进台账（只记命令级；步级指标与执行遥测各由 step 策略写入，收口统一汇总）——落本次 run 目录，重跑新档互不覆盖：

```bash
TR="$LATEST/master.md"
[ -f "$TR" ] || printf '# 台账 — master（%s）\n| 时间 | kind | 内容 | 产物/状态 |\n|---|---|---|---|\n' "$RUN_ID" > "$TR"
printf '| %s | milestone | %s | %s |\n' "$(date +'%F %T')" "<命令级事件/决策>" "<产物/状态>" >> "$TR"
```


## 执行流程

**执行流程（driver 循环，主 agent 盲执行）**

1. **启动**：`python3 project/traceability/mounts/scripts/inject.py --stage defect-report --reset` → 返回 **Step 0** 正文。
   ⚠ 首次运行 / 刚 `pack_clear` 后：`project/traceability/mounts/scripts/inject.py`（工作区根相对）尚不存在（类型根是脚本首次运行时才挂的）——改跑**本 skill 自己目录**下的同名文件一次（`.claude/skills/yxspec-defect-report/scripts/exec-inject/inject.py` 或 `.agents/skills/...`），之后按上式调用。
2. **执行**：只读当前一步正文（每步详情在该步 SKILL 内，本 driver 不展开）；首判输入就绪 → 跑本步逻辑 → 末判产物落盘，未落盘停步重做。
3. **下一步**：`python3 project/traceability/mounts/scripts/inject.py --stage defect-report --next` → 按 flow 拓扑序发下一步；末步后给 `=== DONE ===`。
4. **判定节点**：正文以「设计内跳转 `<目标步名>`」表达意图（不写命令行）→ 统一跑 `python3 project/traceability/mounts/scripts/inject.py --stage defect-report --goto <目标步名>`。

**禁止任意跳步/合并**：脚本一次只发一步（纯发纸，不判完成）；本步未完成不得 `--next`，完成判定由 step 自己首尾自判。


## 步协议（每步收尾通用纪律）

> **步协议（每步收尾通用纪律）**——命令见各步正文，步尾「按总纲 §步协议 收尾」即指本节；字段细则、可选参数与回滚配方在 project/traceability/mounts/references/step-protocol.md（按需读取）。

**台账**：post 通过后必须追加一行；append-only，重跑记新行；post 未通过停步也照记一行 `--signal other --note "<停步原因>"`，不得空缺；计数抄本步 run.py 的 `--json` 输出（机械值），没吐的字段填 0。

**快照**：只提交本步产物；零产物步无快照；幂等重跑无变更、不在 git 仓一律记行且 rc=0 不停步。

**失败埋点**：任何失败先记 fault 再停步（不记就停 = 丢现场）；记录前先读 project/traceability/mounts/references/step-protocol.md 的埋点节（severity/category 字段纪律与可选参数）。

**gate/post**：缺任一输入/产物停步，不得自报完成；以落盘产物为唯一完成依据。


## 收口（命令级）

**run-report（收口报告，先于 git 提交）** —— 汇总本次 run 遥测成人读报告（每步耗时/规模/跳过/优化信号、最慢节点、优化候选；数据源缺失自动降级）。数据取当前 run 目录（runs/ 下字典序最新）：

```bash
RID="$(basename "$(ls -1d project/traceability/defect-report/runs/RUN-* 2>/dev/null | sort | tail -1)")"
python3 project/traceability/mounts/scripts/ledger-report.py --trace project/traceability/defect-report/runs/$RID/trace.jsonl \
  --metrics project/traceability/defect-report/runs/$RID/metrics.jsonl \
  --out project/traceability/defect-report/runs/$RID/run-report.md
```

跑完向用户复述两行：**最慢节点** + **优化候选**。


**close（命令收口）** —— 全部 step `=== DONE ===` 后提交本命令产物（**不 push**），并记完成行。提交范围 = `project/inputs/extracted/defect-report/def-ctx.json project/inputs/extracted/defect-report/enhance-status.json project/tests/defect-reports`（渲染期按各步 io.outputs 派生）；**只 add 清单路径，禁止无路径 `git add -A`**（会扫入源码/无关变更）：

```bash
RUN_ID="$(basename "$(ls -1d project/traceability/defect-report/runs/RUN-* 2>/dev/null | sort | tail -1)" 2>/dev/null || echo unknown)"
EXIT_PATHS="project/inputs/extracted/defect-report/def-ctx.json project/inputs/extracted/defect-report/enhance-status.json project/tests/defect-reports"
if [ -n "$EXIT_PATHS" ]; then
  git add -A $EXIT_PATHS
  git commit -m "run(defect-report): <命令标题> — 完成（<关键统计，无则省略>）" \
    || echo "（产物无变更，收口跳过提交）"
else
  echo "（产物清单为空——跳过提交只记台账）"
fi
TR="project/traceability/defect-report/master.md"
printf '| %s | %s | milestone | 命令收口：产物已提交 | <提交哈希或“无变更”> |\n' "$RUN_ID" "$(date +'%F %T')" >> "$TR"
```

任一步未 DONE 不得收口；snapshot 已先提交过各步产物，此处无变更属正常。


## 下一步建议

- 若 defect-reports/<imei>_<ts>/def-*/report.md + def-ctx.json 落盘且增强锚点定稿（verify rc=0） → 建议执行 `/yxspec:sqt-defect-feedback`

- **不自动进入下一阶段**（流程路由由人工裁决或按命令编排出边条件执行；无下一步则完成即止）

**与其它命令的关系（命令编排图）**

| 方向 | 命令 | 路由条件 |
|---|---|---|
| 下游 | /yxspec:sqt-defect-feedback | defect-reports/<imei>_<ts>/def-*/report.md + def-ctx.json 落盘且增强锚点定稿（verify rc=0） |
| 上游 | /yxspec:sqt-auto-test | auto_test run.json 存在且 failed+errored > 0（缺陷报告生成入口） |
