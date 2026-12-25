---
name: 'yxspec-sqt-scaffold'
description: 'SQT 链（strategy → tr-analysis → case-design → script-gen → auto-test）**前置基础设施资产**的生成/再生成唯一入口：把「三类跨阶段权威输入（外设能力 API 手册 / step 能力清单骨架 / 激励字段映射文档）靠人工经验生成」规范化为「门控 → 扫描发现 → 人工决策点（DP-1~3）→ 模板驱动生成 → 校验收口 → 升格登记」。'
principle: '第一原则：① 产物是「跨阶段权威输入/测试基础设施资产」，不参与阶段 review 门控，质量由本流程自带验收清单与人工决策点保障；② 零臆造——端点来自部署代码/wiki 实证、映射关系来自两份协议原文或澄清记录，找不到源的字段标 ⚠️ 写「无源」，禁止猜测填充；③ TP_DIR 下三类资产严禁 move/改写归档，step_capability 的 AUTOGEN 区段 AI 严禁手写预填，field-mapping 禁止直写 TP_DIR 定版；④ DP-1/2/3 是阻塞式人工决策——汇总证据、给出推荐、**不代裁**，未获裁决不得推进对应产物；⑤ 通用化红线——本命令源（正文/模板/规则）禁止出现任何项目特定字段值（一律以占位符或通用描述表达）。编排薄壳：主 agent 盲执行、一次一步；每步以落盘产物为唯一完成依据，不确定即停。'
inputs: '{"spec_source": "project/config/yxspec.json", "scope": "project/traceability/sqt-scaffold/scope.json", "readiness_report": "project/inputs/sqt-scaffold/readiness-report.md", "raw": "project/inputs/raw", "parsed": "project/inputs/parsed", "readiness_summary": "project/inputs/sqt-scaffold/readiness-summary.json", "capability_api": "project/specs/sqt-tp/peripheral_skill_capability_api.md", "pair_ledger": "project/specs/sqt-tp/field-mapping-pairs.md", "clarify": "project/inputs/clarify"}'
outputs: '{"scope": "project/traceability/sqt-scaffold/scope.json", "capability_api": "project/specs/sqt-tp/peripheral_skill_capability_api.md", "readiness_report": "project/inputs/sqt-scaffold/readiness-report.md", "readiness_summary": "project/inputs/sqt-scaffold/readiness-summary.json", "step_capability": "project/specs/sqt-tp/step_capability.md", "approval_lane": "project/traceability/sqt-scaffold/mapping-discovery.json", "pair_report": "project/inputs/extracted/field-mapping/field-mapping-pairs.md", "promote_lane": "project/traceability/sqt-scaffold/mapping-derive.json", "field_mapping_drafts": "project/inputs/extracted/field-mapping"}'
disable-model-invocation: true
metadata:
  opencode/autoinvoke: false
---

# SQT 链前置测试基础设施脚手架命令

> **定位**：编排薄壳 + 模板驱动生成。把就绪盘点/能力手册/step 骨架/协议对发现/映射派生全部下放给各 step cell（路径与阈值住 cell config、模板与规则住 cell assets，运行件随 cell 自包含），自身只负责流程契约（顺序/产物/门控/停步语义/人工决策点处置）。上游真相源跨出本项目：capability-api 吃部署机服务代码 + 部署 wiki（用户会话内提供定位），step-capability 吃 auto_test 跨项目载体，field-mapping 吃协议 SOR + 澄清记录——三者的定位缺失一律降级登记 pending/[待确认]，不阻塞主线、不臆造内容。

## 会话台账（命令级）

命令开头建统一运行态目录并确认**本次 run**（当前 run = runs/ 下字典序最新目录；最新档已有遥测（跑过）或不存在 → 开新档，否则沿用刚建的空档——与 inject --reset 同一新鲜规则，防两写者顺序歧义）：

```bash
RUNS="project/traceability/sqt-scaffold/runs"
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

1. **启动**：`python3 project/traceability/mounts/scripts/inject.py --stage sqt-scaffold --reset` → 返回 **Step 0** 正文。
   ⚠ 首次运行 / 刚 `pack_clear` 后：`project/traceability/mounts/scripts/inject.py`（工作区根相对）尚不存在（类型根是脚本首次运行时才挂的）——改跑**本 skill 自己目录**下的同名文件一次（`.claude/skills/yxspec-sqt-scaffold/scripts/exec-inject/inject.py` 或 `.agents/skills/...`），之后按上式调用。
2. **执行**：只读当前一步正文（每步详情在该步 SKILL 内，本 driver 不展开）；首判输入就绪 → 跑本步逻辑 → 末判产物落盘，未落盘停步重做。
3. **下一步**：`python3 project/traceability/mounts/scripts/inject.py --stage sqt-scaffold --next` → 按 flow 拓扑序发下一步；末步后给 `=== DONE ===`。
4. **判定节点**：正文以「设计内跳转 `<目标步名>`」表达意图（不写命令行）→ 统一跑 `python3 project/traceability/mounts/scripts/inject.py --stage sqt-scaffold --goto <目标步名>`。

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
RID="$(basename "$(ls -1d project/traceability/sqt-scaffold/runs/RUN-* 2>/dev/null | sort | tail -1)")"
python3 project/traceability/mounts/scripts/ledger-report.py --trace project/traceability/sqt-scaffold/runs/$RID/trace.jsonl \
  --metrics project/traceability/sqt-scaffold/runs/$RID/metrics.jsonl \
  --out project/traceability/sqt-scaffold/runs/$RID/run-report.md
```

跑完向用户复述两行：**最慢节点** + **优化候选**。


**close（命令收口）** —— 全部 step `=== DONE ===` 后提交本命令产物（**不 push**），并记完成行。提交范围 = `project/inputs/extracted/field-mapping project/inputs/sqt-scaffold/readiness-report.md project/inputs/sqt-scaffold/readiness-summary.json project/specs/sqt-tp/peripheral_skill_capability_api.md project/specs/sqt-tp/step_capability.md project/traceability/sqt-scaffold/mapping-derive.json project/traceability/sqt-scaffold/mapping-discovery.json project/traceability/sqt-scaffold/scope.json`（渲染期按各步 io.outputs 派生）；**只 add 清单路径，禁止无路径 `git add -A`**（会扫入源码/无关变更）：

```bash
RUN_ID="$(basename "$(ls -1d project/traceability/sqt-scaffold/runs/RUN-* 2>/dev/null | sort | tail -1)" 2>/dev/null || echo unknown)"
EXIT_PATHS="project/inputs/extracted/field-mapping project/inputs/sqt-scaffold/readiness-report.md project/inputs/sqt-scaffold/readiness-summary.json project/specs/sqt-tp/peripheral_skill_capability_api.md project/specs/sqt-tp/step_capability.md project/traceability/sqt-scaffold/mapping-derive.json project/traceability/sqt-scaffold/mapping-discovery.json project/traceability/sqt-scaffold/scope.json"
if [ -n "$EXIT_PATHS" ]; then
  git add -A $EXIT_PATHS
  git commit -m "run(sqt-scaffold): <命令标题> — 完成（<关键统计，无则省略>）" \
    || echo "（产物无变更，收口跳过提交）"
else
  echo "（产物清单为空——跳过提交只记台账）"
fi
TR="project/traceability/sqt-scaffold/master.md"
printf '| %s | %s | milestone | 命令收口：产物已提交 | <提交哈希或“无变更”> |\n' "$RUN_ID" "$(date +'%F %T')" >> "$TR"
```

任一步未 DONE 不得收口；snapshot 已先提交过各步产物，此处无变更属正常。


## 下一步建议

- 若 能力手册有变更且工具链就位 → --mode=sync-api；step-capability 半完成且 steps 代码就绪 → --mode=sync-capability → 建议执行 `/yxspec:sqt-script-gen`
- 若 三类跨阶段权威输入就绪（peripheral_skill_capability_api / step_capability / *-field-mapping 落盘） → 建议执行 `/yxspec:sqt-strategy`
- 若 存在 pending 待确认项，需上游反馈流程跟踪闭环 → 建议执行 `/yxspec:upstream-feedback`

- **不自动进入下一阶段**（流程路由由人工裁决或按命令编排出边条件执行；无下一步则完成即止）

**与其它命令的关系（命令编排图）**

| 方向 | 命令 | 路由条件 |
|---|---|---|
| 下游 | /yxspec:sqt-script-gen | 能力手册有变更且工具链就位 → --mode=sync-api；step-capability 半完成且 steps 代码就绪 → --mode=sync-capability |
| 下游 | /yxspec:sqt-strategy | 三类跨阶段权威输入就绪（peripheral_skill_capability_api / step_capability / *-field-mapping 落盘） |
| 下游 | /yxspec:upstream-feedback | 存在 pending 待确认项，需上游反馈流程跟踪闭环 |
