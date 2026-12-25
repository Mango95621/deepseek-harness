---
name: 'yxspec-tr-manual-review'
description: '对测试需求（TR）分析产物做逐条人工审查：定位审查对象/范围/模式（A 逐条裁决 / B 过滤 / C 自主终审）与机械预扫 → 每条 TR 逐条完成完整 8 维核验（A 完整性/B 可测性/C 精确性/D 原子性/E 追溯性/F 一致性/G 风险与优先级/H 文档与治理，33 检查项含 4 条 Blocking）+ 证据三元组（依据来源/来源原文/位置）+ 综合判定符号（合理✅/基本合理⚠️/存疑❌/冲突🔀，X/8）→ 计数机械推导 verdict（approved/conditional/rejected）→ 确定性八维加权评分卡（无 LLM，同输入必同输出）→ 按模板渲染集中审查报告 → 默认把内联标注块写回 TR 源文件（问题行固定「待裁决」，由用户统一裁决）。满足 ASPICE SYS.5 BP2 人工审查/评审要求。适用于 sqt-tr-func/nfr/if 及其它任意测试需求分析产物。'
principle: '第一原则：① 逐条不跳步——所有被审 TR 必须逐条完成完整 8 维核验并落到证据，不得以脚本默认 8/8 或机械预扫代替逐条核验（过滤模式只改裁决节奏，不改核验义务）；② 每判必有据——PASS/FAIL/WARN 均附证据三元组，「来源原文」必须引用原始文档（PRD/协议/法规）逐字原文（含行号锚点），禁止引用 TR 文档里的验收准则整理行；③ 问题项默认不裁决——Claude 不代决，报告与写回中固定标「待裁决」，由用户看报告时统一裁决；④ 被审 TR 文件只读，唯一写入口是本命令 writeback 步（默认写回 + 备份 → 最小文件试点 → 脚本验证）；⑤ 计数校验防漏审——逐条小节数 == 汇总行数 == TR 总数 == 综合判定符号总数，任一不符报告降级「未收敛」需补全。编排薄壳：主 agent 盲执行、一次一步；每步以落盘产物为唯一完成依据，不确定即停。'
inputs: '{}'
outputs: '{"scope": "project/inputs/tr-review/scope.json", "items": "project/inputs/tr-review/items.json", "facts": "project/inputs/tr-review/facts", "verdict": "project/inputs/tr-review/verdict.json", "scorecard": "project/inputs/tr-review/scorecard.md", "reports": "project/specs", "tr_sources": "project/specs", "writeback_record": "project/inputs/tr-review/writeback.json"}'
disable-model-invocation: true
metadata:
  opencode/autoinvoke: false
---

# TR 人工审查（8 维逐条核验 + 符号画像 + 评分卡 + 集中报告 + 写回）

> **定位**：编排薄壳。把审查对象定位与机械预扫、逐条 8 维核验（含模式 C 按文件并行派发）、verdict 推导与收敛校验、八维加权评分、报告渲染与回环修复策略、内联标注块写回全部下放给各 step cell（运行件随策略自包含），自身只负责流程契约 + 一次一步派发 + 停步判定。三层权威单源：判定维度权威 = 33 条检查单（审查单 cell 内 references/checklists），流程权威 = 5 步审查手册（同 cell references/guide），评分口径权威 = 确定性评分引擎 + 评分框架（评分 cell 内 scripts/references）。审查框架不依赖任何具体项目术语（也适用于非本项目 TR）。**定位声明：本命令是「人工触发的旁路专项深审」——产物不进下游门控（下游 gate 只认 `review` 命令的 `review-<token>-*.md` verdict）；本命令结论作为 `/yxspec-review` 的输入证据，最终 verdict 由 review 出。**

## 会话台账（命令级）

命令开头建统一运行态目录并确认**本次 run**（当前 run = runs/ 下字典序最新目录；最新档已有遥测（跑过）或不存在 → 开新档，否则沿用刚建的空档——与 inject --reset 同一新鲜规则，防两写者顺序歧义）：

```bash
RUNS="project/traceability/tr-manual-review/runs"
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

1. **启动**：`python3 project/traceability/mounts/scripts/inject.py --stage tr-manual-review --reset` → 返回 **Step 0** 正文。
   ⚠ 首次运行 / 刚 `pack_clear` 后：`project/traceability/mounts/scripts/inject.py`（工作区根相对）尚不存在（类型根是脚本首次运行时才挂的）——改跑**本 skill 自己目录**下的同名文件一次（`.claude/skills/yxspec-tr-manual-review/scripts/exec-inject/inject.py` 或 `.agents/skills/...`），之后按上式调用。
2. **执行**：只读当前一步正文（每步详情在该步 SKILL 内，本 driver 不展开）；首判输入就绪 → 跑本步逻辑 → 末判产物落盘，未落盘停步重做。
3. **下一步**：`python3 project/traceability/mounts/scripts/inject.py --stage tr-manual-review --next` → 按 flow 拓扑序发下一步；末步后给 `=== DONE ===`。
4. **判定节点**：正文以「设计内跳转 `<目标步名>`」表达意图（不写命令行）→ 统一跑 `python3 project/traceability/mounts/scripts/inject.py --stage tr-manual-review --goto <目标步名>`。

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
RID="$(basename "$(ls -1d project/traceability/tr-manual-review/runs/RUN-* 2>/dev/null | sort | tail -1)")"
python3 project/traceability/mounts/scripts/ledger-report.py --trace project/traceability/tr-manual-review/runs/$RID/trace.jsonl \
  --metrics project/traceability/tr-manual-review/runs/$RID/metrics.jsonl \
  --out project/traceability/tr-manual-review/runs/$RID/run-report.md
```

跑完向用户复述两行：**最慢节点** + **优化候选**。


**close（命令收口）** —— 全部 step `=== DONE ===` 后提交本命令产物（**不 push**），并记完成行。提交范围 = `project/inputs/tr-review/facts project/inputs/tr-review/items.json project/inputs/tr-review/scope.json project/inputs/tr-review/scorecard.md project/inputs/tr-review/verdict.json project/inputs/tr-review/writeback.json project/specs`（渲染期按各步 io.outputs 派生）；**只 add 清单路径，禁止无路径 `git add -A`**（会扫入源码/无关变更）：

```bash
RUN_ID="$(basename "$(ls -1d project/traceability/tr-manual-review/runs/RUN-* 2>/dev/null | sort | tail -1)" 2>/dev/null || echo unknown)"
EXIT_PATHS="project/inputs/tr-review/facts project/inputs/tr-review/items.json project/inputs/tr-review/scope.json project/inputs/tr-review/scorecard.md project/inputs/tr-review/verdict.json project/inputs/tr-review/writeback.json project/specs"
if [ -n "$EXIT_PATHS" ]; then
  git add -A $EXIT_PATHS
  git commit -m "run(tr-manual-review): <命令标题> — 完成（<关键统计，无则省略>）" \
    || echo "（产物无变更，收口跳过提交）"
else
  echo "（产物清单为空——跳过提交只记台账）"
fi
TR="project/traceability/tr-manual-review/master.md"
printf '| %s | %s | milestone | 命令收口：产物已提交 | <提交哈希或“无变更”> |\n' "$RUN_ID" "$(date +'%F %T')" >> "$TR"
```

任一步未 DONE 不得收口；snapshot 已先提交过各步产物，此处无变更属正常。


## 下一步建议

_（命令编排图无下游出边——本命令为末端/唯一命令；完成即止）_

- **不自动进入下一阶段**（流程路由由人工裁决或按命令编排出边条件执行；无下一步则完成即止）

**与其它命令的关系（命令编排图）**

_（命令编排图中暂无与本命令相连的命令）_
