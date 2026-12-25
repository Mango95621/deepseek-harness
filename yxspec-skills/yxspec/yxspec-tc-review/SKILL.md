---
name: 'yxspec-tc-review'
description: '对测试用例文档逐条放回原始需求/协议文档溯源核对，做 10 维 G 等级（G0~G5）加权量化评分（满分 100）+ 测试价值闸门（V0~V3）+ 质量结论（缺陷驱动：最差维等级决定，不被加权平均稀释）；产出审查结果文件（原始溯源审查 + 强制检查清单 + 10 维评判表 + 用例总评分 + 质量结论 + risk_flags）、每文件汇总多维评分表、跨文件总汇总与核定清单「多维度评判」列更新、问题用例清单，主 agent 一次一步派发、按文件全窗口并发判官。触发说法：审查/审核/核查测试用例、测试用例审查、测试用例溯源、原始文档溯源、核实用例、评判/判定用例合理性、更新核定清单、review test cases / test case review / test case audit / tc 审查。'
principle: '编排薄壳：主 agent 盲执行、一次一步；每步以落盘产物 + 策略 run.py rc 为唯一完成依据。AI 只判不排版——判定走结构化 JSON，Markdown 渲染归 run.py（渲染不回算）。判定确定性：每维等级由 G 锚定表唯一确定（不自由给数），质量结论由最差维等级推出再经 V 闸门压上限，任一维 G3/G4/G5 或 V2/V3 强制进问题清单，不因加权总分或高分数豁免；G0 必附直接证据、pending 必查澄清状态、G3~G5 必附 ≥1 条具体依据，给不出依据保守落较低分档并标 pending 留痕；同一根因只归属一维（优先级 维5 数值口径 > 维8 引用一致性 > 维1 需求追溯 > 维2 因果映射）。幂等/覆盖——判定、渲染、汇总表、问题清单一律按本次整批重算并覆盖，不追加、不累加。运行态三分区：流程产物 project/inputs/extracted/tc-review/ 与 project/specs/sqt-tc/tc-review/、遥测 project/traceability/tc-review/、留痕与游标 project/traceability/——禁把任何产物落到 project/ 外（禁 /tmp、禁裸 runtime/、禁 .inject/）。'
inputs: '{"tc_case_root": "project/specs/sqt-tc", "raw_root": "project/inputs/raw", "clq_index": "project/inputs/clarify/clq_index.json", "sqt_tr_root": "project/specs/sqt-tr", "sqt_tp_root": "project/specs/sqt-tp", "protocol_fields": "project/specs/sqt-tp/protocol-fields.yaml"}'
outputs: '{"tc_blocks_dir": "project/inputs/extracted/tc-review/blocks", "tc_source_map": "project/inputs/extracted/tc-review/raw-source-map.txt", "tc_missing_sources": "project/inputs/extracted/tc-review/missing-sources.json", "tc_results_dir": "project/inputs/extracted/tc-review/results", "judge_log": "project/traceability/invocations/tc-review/judge.json", "tc_review_reports": "project/specs/sqt-tc/tc-review", "render_report_log": "project/traceability/invocations/tc-review/render-report.json", "tc_redteam_dir": "project/inputs/extracted/tc-review/redteam", "redteam_log": "project/traceability/invocations/tc-review/redteam.json", "tc_problem_list": "project/specs/sqt-tc/tc-review/problem-list.md"}'
disable-model-invocation: true
metadata:
  opencode/autoinvoke: false
---

# 测试用例原始文档溯源审查编排命令

> **定位**：编排薄壳。把建块索引 / 原始文档源地图 / 逐条溯源与 10 维判定 / 红队对抗复核 / 机械渲染与汇总 / 问题清单归类全部下放给各 step cell：评分模型（A 评分协议 / B 逐维 G0~G5 锚定描述 + G0 硬门槛 / B2 测试价值闸门 / C 证据层与值口径分级表 / D risk_flag）、检查点（检查项表 + 维度独有判定点 + 检查动作文件来源）与质量守则随 tc-judge 策略 cell 自包含，红队按兄弟 cell 相对路径共享同一份规则单源（禁各自副本漂移）。追溯链：project/specs/sqt-tc/{func,nfr,if}/*.md（TC 用例：Meta 表 + Gherkin Logic + 判定准则）+ project/inputs/raw/（权威原文）+ project/specs/sqt-tr|sqt-tp/（TR 验证点 / step 能力清单 / 观测通道 / 跨协议字段映射）→ 逐条溯源证据（doc + 行号 + 原文剪辑）+ 10 维等级 + 测试价值 → 审查结果文件 + 汇总多维评分表 + 问题用例清单（下游用例整改 / 复测与脚本生成消费）。**定位声明：本命令是「人工触发的旁路专项深审」——产物不进下游门控（下游 gate 只认 `review` 命令的 `review-<token>-*.md` verdict）；本命令结论作为 `/yxspec-review` 的输入证据，最终 verdict 由 review 出。**

## 会话台账（命令级）

命令开头建统一运行态目录并确认**本次 run**（当前 run = runs/ 下字典序最新目录；最新档已有遥测（跑过）或不存在 → 开新档，否则沿用刚建的空档——与 inject --reset 同一新鲜规则，防两写者顺序歧义）：

```bash
RUNS="project/traceability/tc-review/runs"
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

1. **启动**：`python3 project/traceability/mounts/scripts/inject.py --stage tc-review --reset` → 返回 **Step 0** 正文。
   ⚠ 首次运行 / 刚 `pack_clear` 后：`project/traceability/mounts/scripts/inject.py`（工作区根相对）尚不存在（类型根是脚本首次运行时才挂的）——改跑**本 skill 自己目录**下的同名文件一次（`.claude/skills/yxspec-tc-review/scripts/exec-inject/inject.py` 或 `.agents/skills/...`），之后按上式调用。
2. **执行**：只读当前一步正文（每步详情在该步 SKILL 内，本 driver 不展开）；首判输入就绪 → 跑本步逻辑 → 末判产物落盘，未落盘停步重做。
3. **下一步**：`python3 project/traceability/mounts/scripts/inject.py --stage tc-review --next` → 按 flow 拓扑序发下一步；末步后给 `=== DONE ===`。
4. **判定节点**：正文以「设计内跳转 `<目标步名>`」表达意图（不写命令行）→ 统一跑 `python3 project/traceability/mounts/scripts/inject.py --stage tc-review --goto <目标步名>`。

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
RID="$(basename "$(ls -1d project/traceability/tc-review/runs/RUN-* 2>/dev/null | sort | tail -1)")"
python3 project/traceability/mounts/scripts/ledger-report.py --trace project/traceability/tc-review/runs/$RID/trace.jsonl \
  --metrics project/traceability/tc-review/runs/$RID/metrics.jsonl \
  --out project/traceability/tc-review/runs/$RID/run-report.md
```

跑完向用户复述两行：**最慢节点** + **优化候选**。


**close（命令收口）** —— 全部 step `=== DONE ===` 后提交本命令产物（**不 push**），并记完成行。提交范围 = `project/inputs/extracted/tc-review/blocks project/inputs/extracted/tc-review/missing-sources.json project/inputs/extracted/tc-review/raw-source-map.txt project/inputs/extracted/tc-review/redteam project/inputs/extracted/tc-review/results project/specs/sqt-tc/tc-review project/traceability/invocations/tc-review/judge.json project/traceability/invocations/tc-review/redteam.json project/traceability/invocations/tc-review/render-report.json`（渲染期按各步 io.outputs 派生）；**只 add 清单路径，禁止无路径 `git add -A`**（会扫入源码/无关变更）：

```bash
RUN_ID="$(basename "$(ls -1d project/traceability/tc-review/runs/RUN-* 2>/dev/null | sort | tail -1)" 2>/dev/null || echo unknown)"
EXIT_PATHS="project/inputs/extracted/tc-review/blocks project/inputs/extracted/tc-review/missing-sources.json project/inputs/extracted/tc-review/raw-source-map.txt project/inputs/extracted/tc-review/redteam project/inputs/extracted/tc-review/results project/specs/sqt-tc/tc-review project/traceability/invocations/tc-review/judge.json project/traceability/invocations/tc-review/redteam.json project/traceability/invocations/tc-review/render-report.json"
if [ -n "$EXIT_PATHS" ]; then
  git add -A $EXIT_PATHS
  git commit -m "run(tc-review): <命令标题> — 完成（<关键统计，无则省略>）" \
    || echo "（产物无变更，收口跳过提交）"
else
  echo "（产物清单为空——跳过提交只记台账）"
fi
TR="project/traceability/tc-review/master.md"
printf '| %s | %s | milestone | 命令收口：产物已提交 | <提交哈希或“无变更”> |\n' "$RUN_ID" "$(date +'%F %T')" >> "$TR"
```

任一步未 DONE 不得收口；snapshot 已先提交过各步产物，此处无变更属正常。


## 下一步建议

_（命令编排图无下游出边——本命令为末端/唯一命令；完成即止）_

- **不自动进入下一阶段**（流程路由由人工裁决或按命令编排出边条件执行；无下一步则完成即止）

**与其它命令的关系（命令编排图）**

_（命令编排图中暂无与本命令相连的命令）_
