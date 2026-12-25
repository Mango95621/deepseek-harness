---
name: 'yxspec-upstream-feedback'
description: '当任一阶段（需求/架构/详设/编码/验证/测试）被卡住、无法在不修改上游权威产物的前提下推进时使用：判定根因归属（local/upstream/scope_change/unknown）+ 根因层级（artifact/tooling），合成精确 /yxspec:feedback create 命令、参数表与 feedback_candidate payload。触发症状：阶段任务/门禁失败且根因不在本阶段；审查偏离项根因位于上游产物；derived_from/verifies 追溯断裂或指向错误；SWR↔模块映射、接口契约、父需求 ID、协议字段来源无法冻结；上游需求/架构/接口/详设/测试策略存在漏写、错写、矛盾、歧义；followup_arch_update=true 或编码/验证阶段产生反向更新建议；同一生成器（command/skill/agent）产出多条同型错误（tooling 层缺陷）。判据：本阶段一旦发现「问题根因在上游、本地修复会绕过权威来源或破坏追溯」，即应主动上报。触发词：上游反馈、上游产物问题、反馈上游、反向更新、卡住无法推进、门禁失败、追溯断裂、契约缺口、upstream feedback、followup_arch_update。主 agent 一次一步派发。'
principle: '第一原则：① 只识别根因归属与合成候选命令——不直接创建 UF-*.md、不更新 feedback-index.json、不写任何台账文件；正式落盘与状态机流转归反馈闭环命令（feedback，UF 四态 open/fixed/verify_failed/closed）。② 零编造——参数不足时只列 missing_required_fields 与 blocking_question，禁止编造上游 artifact、条目 ID、证据锚点，禁止输出看似可执行的命令（机械层由 run.py rc=2 拒绝产出命令段）。③ 三条不适用改道：当前阶段产物可在不破坏追溯的情况下自行修复 → 不产候选，直接修本阶段；客户/SOR/需求范围发生变化 → 改走变更管理（change，CR 建后回 feedback 的 fix.related_cr_id 关联）；缺定位上游产物的必要信息 → 只出 feedback_command_ready=false + 缺字段。④ 把眼光放深点——单条/局部产物错判 artifact，同生成器多条同型错或生成器指令本身错判 tooling，证据不足以证明「系统性/复发」时保守判 artifact（tooling 爆炸半径大、有强制人工门）。编排薄壳：主 agent 盲执行、一次一步；每步以落盘产物为唯一完成依据，不确定即停。'
inputs: '{"root_cause": "project/inputs/upstream-feedback/root-cause.json"}'
outputs: '{"root_cause": "project/inputs/upstream-feedback/root-cause.json", "feedback_candidate": "project/inputs/upstream-feedback/candidate.json"}'
disable-model-invocation: true
metadata:
  opencode/autoinvoke: false
---

# 上游反馈候选生成命令（根因归属判定 + 精确命令/payload 合成）

> **定位**：上游反馈候选生成器（纯判定 + 合成，零写盘副作用）——本命令只产两个回溯性产物：根因归属判定（project/inputs/upstream-feedback/root-cause.json）与反馈候选（project/inputs/upstream-feedback/candidate.json）。前者承载根因归属/根因层级/推荐上游阶段/推荐典型上游产物四类判据，后者即旧 §4 强制输出格式的机器可读落地（feedback_candidate schema 逐键保持），可直接交 `/yxspec:feedback create --payload` 正式落盘。前序：任意阶段被卡住或被审出上游根因时可执行（review 的偏离项识别、swe-coding-plan 的 UF Hook、sqt-defect-feedback 的 UF 候选等均可转交本命令）；边界：范围变化走 change（SUP.10），状态机流转与 UF 落盘走 feedback（SUP.8），本命令止于候选交接——不自动进入下一阶段。

## 会话台账（命令级）

命令开头建统一运行态目录并确认**本次 run**（当前 run = runs/ 下字典序最新目录；最新档已有遥测（跑过）或不存在 → 开新档，否则沿用刚建的空档——与 inject --reset 同一新鲜规则，防两写者顺序歧义）：

```bash
RUNS="project/traceability/upstream-feedback/runs"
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

1. **启动**：`python3 project/traceability/mounts/scripts/inject.py --stage upstream-feedback --reset` → 返回 **Step 0** 正文。
   ⚠ 首次运行 / 刚 `pack_clear` 后：`project/traceability/mounts/scripts/inject.py`（工作区根相对）尚不存在（类型根是脚本首次运行时才挂的）——改跑**本 skill 自己目录**下的同名文件一次（`.claude/skills/yxspec-upstream-feedback/scripts/exec-inject/inject.py` 或 `.agents/skills/...`），之后按上式调用。
2. **执行**：只读当前一步正文（每步详情在该步 SKILL 内，本 driver 不展开）；首判输入就绪 → 跑本步逻辑 → 末判产物落盘，未落盘停步重做。
3. **下一步**：`python3 project/traceability/mounts/scripts/inject.py --stage upstream-feedback --next` → 按 flow 拓扑序发下一步；末步后给 `=== DONE ===`。
4. **判定节点**：正文以「设计内跳转 `<目标步名>`」表达意图（不写命令行）→ 统一跑 `python3 project/traceability/mounts/scripts/inject.py --stage upstream-feedback --goto <目标步名>`。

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
RID="$(basename "$(ls -1d project/traceability/upstream-feedback/runs/RUN-* 2>/dev/null | sort | tail -1)")"
python3 project/traceability/mounts/scripts/ledger-report.py --trace project/traceability/upstream-feedback/runs/$RID/trace.jsonl \
  --metrics project/traceability/upstream-feedback/runs/$RID/metrics.jsonl \
  --out project/traceability/upstream-feedback/runs/$RID/run-report.md
```

跑完向用户复述两行：**最慢节点** + **优化候选**。


**close（命令收口）** —— 全部 step `=== DONE ===` 后提交本命令产物（**不 push**），并记完成行。提交范围 = `project/inputs/upstream-feedback/candidate.json project/inputs/upstream-feedback/root-cause.json`（渲染期按各步 io.outputs 派生）；**只 add 清单路径，禁止无路径 `git add -A`**（会扫入源码/无关变更）：

```bash
RUN_ID="$(basename "$(ls -1d project/traceability/upstream-feedback/runs/RUN-* 2>/dev/null | sort | tail -1)" 2>/dev/null || echo unknown)"
EXIT_PATHS="project/inputs/upstream-feedback/candidate.json project/inputs/upstream-feedback/root-cause.json"
if [ -n "$EXIT_PATHS" ]; then
  git add -A $EXIT_PATHS
  git commit -m "run(upstream-feedback): <命令标题> — 完成（<关键统计，无则省略>）" \
    || echo "（产物无变更，收口跳过提交）"
else
  echo "（产物清单为空——跳过提交只记台账）"
fi
TR="project/traceability/upstream-feedback/master.md"
printf '| %s | %s | milestone | 命令收口：产物已提交 | <提交哈希或“无变更”> |\n' "$RUN_ID" "$(date +'%F %T')" >> "$TR"
```

任一步未 DONE 不得收口；snapshot 已先提交过各步产物，此处无变更属正常。


## 下一步建议

- 若 候选 feedback_command_ready=true，人工裁决后由 feedback create 正式落盘 → 建议执行 `/yxspec:feedback`

- **不自动进入下一阶段**（流程路由由人工裁决或按命令编排出边条件执行；无下一步则完成即止）

**与其它命令的关系（命令编排图）**

| 方向 | 命令 | 路由条件 |
|---|---|---|
| 下游 | /yxspec:feedback | 候选 feedback_command_ready=true，人工裁决后由 feedback create 正式落盘 |
| 上游 | /yxspec:sqt-scaffold | 存在 pending 待确认项，需上游反馈流程跟踪闭环 |
