---
name: 'yxspec-prd-analysis'
description: 'SYS.1 PRD 生成确定性管线（V2.4 锚点线）：gen-config 配置派生 → gate → build-anchor-index → gen-batch-plan → gen-briefs → Extract 滑窗提取 → domain-judge 归类+supplement 补提取 → merge → merge-judge 七类裁决 → pre-gate 前置闸门 → Generate 生成+splice → pre/post Review → verify 四层校验+sign-off → finalize 定稿；主 agent 一次一步派发，5 处 AI 受控窄口子（Extract/domain-judge+补提取/merge-judge/Generate/Review）。'
principle: '锚点线为需求骨架（anchor_id 全集唯一源=anchor_index.json）+ 配置驱动确定性（$CFG 由 gen-config 三源合成，禁手编）+ AI 只做语义（结构归脚本）+ 六类需求体系（F/P/H/M/T/R 独立编号域）+ 单一事实源 + 证据驱动（derived_from 指向 parsed 真实段落）+ 禁止臆造（模糊处标 [NEEDS CLARIFICATION]）+ UNANCHORED/UNMATCHED 保留不丢弃。编排薄壳：主 agent 盲执行、一次一步；每步以落盘产物 + 脚本 rc 为唯一完成依据；质量门由 worker 自检 + 确定性脚本裁决。仅由用户显式调用；不自动进入下一阶段。'
inputs: '{"spec_config": "project/config/yxspec.json", "parsed": "project/inputs/parsed"}'
outputs: '{"task_file": "project/tasks/task_prd.md", "cfg": "project/inputs/clarify/prd/prd-pipeline-config.yaml", "anchor_index": "project/inputs/extracted/prd/anchor_index.json", "batch_plan": "project/inputs/extracted/prd/batch-plan.yaml", "briefs": "project/inputs/extracted/prd/briefs", "partial_extract": "project/inputs/extracted/prd/partial", "prd_merged": "project/inputs/extracted/prd/prd-merged.md", "prd_dir": "project/specs/prd"}'
disable-model-invocation: true
metadata:
  opencode/autoinvoke: false
---

# SYS.1 PRD 生成编排命令（V2.4 锚点线确定性管线）

> **定位**：编排薄壳。确定性 10 步（session-init / gen-config / gate / build-anchor-index / gen-batch-plan / gen-briefs / merge / pre-gate / verify / finalize）全部下放 $PIPE 子命令；AI 5 处受控窄口子（extract-spawn / anchor-judge（domain-judge+补提取）/ merge-judge / generate-spawn / review-spawn）按派发协议盲派发；人工决策点 1 处（verify 失败处置 + review RQ-11 三通道复核确认）。派发协议与反例黑名单唯一源：project/traceability/mounts/references/dispatch-protocol.md（各 spawn 步先读后派发）。追溯链：SOR → parsed → anchor_index → batch-plan → brief → partial-extract →（domain_judge/supplement）→ prd-merged(+drift-report) → prd-{project_id} → review-report。执行环境纪律：Windows Git Bash 下 python3 常为 Microsoft Store 别名（不可用），全部 python3 命令等价替换为 python 或 py -3。

## 会话台账（命令级）

命令开头建统一运行态目录并确认**本次 run**（当前 run = runs/ 下字典序最新目录；最新档已有遥测（跑过）或不存在 → 开新档，否则沿用刚建的空档——与 inject --reset 同一新鲜规则，防两写者顺序歧义）：

```bash
RUNS="project/traceability/prd-analysis/runs"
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

1. **启动**：`python3 project/traceability/mounts/scripts/inject.py --stage prd-analysis --reset` → 返回 **Step 0** 正文。
   ⚠ 首次运行 / 刚 `pack_clear` 后：`project/traceability/mounts/scripts/inject.py`（工作区根相对）尚不存在（类型根是脚本首次运行时才挂的）——改跑**本 skill 自己目录**下的同名文件一次（`.claude/skills/yxspec-prd-analysis/scripts/exec-inject/inject.py` 或 `.agents/skills/...`），之后按上式调用。
2. **执行**：只读当前一步正文（每步详情在该步 SKILL 内，本 driver 不展开）；首判输入就绪 → 跑本步逻辑 → 末判产物落盘，未落盘停步重做。
3. **下一步**：`python3 project/traceability/mounts/scripts/inject.py --stage prd-analysis --next` → 按 flow 拓扑序发下一步；末步后给 `=== DONE ===`。
4. **判定节点**：正文以「设计内跳转 `<目标步名>`」表达意图（不写命令行）→ 统一跑 `python3 project/traceability/mounts/scripts/inject.py --stage prd-analysis --goto <目标步名>`。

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
RID="$(basename "$(ls -1d project/traceability/prd-analysis/runs/RUN-* 2>/dev/null | sort | tail -1)")"
python3 project/traceability/mounts/scripts/ledger-report.py --trace project/traceability/prd-analysis/runs/$RID/trace.jsonl \
  --metrics project/traceability/prd-analysis/runs/$RID/metrics.jsonl \
  --out project/traceability/prd-analysis/runs/$RID/run-report.md
```

跑完向用户复述两行：**最慢节点** + **优化候选**。


**close（命令收口）** —— 全部 step `=== DONE ===` 后提交本命令产物（**不 push**），并记完成行。提交范围 = `project/inputs/clarify/prd/prd-pipeline-config.yaml project/inputs/extracted/prd/anchor_index.json project/inputs/extracted/prd/batch-plan.yaml project/inputs/extracted/prd/briefs project/inputs/extracted/prd/partial project/inputs/extracted/prd/prd-merged.md project/specs/prd project/tasks/task_prd.md`（渲染期按各步 io.outputs 派生）；**只 add 清单路径，禁止无路径 `git add -A`**（会扫入源码/无关变更）：

```bash
RUN_ID="$(basename "$(ls -1d project/traceability/prd-analysis/runs/RUN-* 2>/dev/null | sort | tail -1)" 2>/dev/null || echo unknown)"
EXIT_PATHS="project/inputs/clarify/prd/prd-pipeline-config.yaml project/inputs/extracted/prd/anchor_index.json project/inputs/extracted/prd/batch-plan.yaml project/inputs/extracted/prd/briefs project/inputs/extracted/prd/partial project/inputs/extracted/prd/prd-merged.md project/specs/prd project/tasks/task_prd.md"
if [ -n "$EXIT_PATHS" ]; then
  git add -A $EXIT_PATHS
  git commit -m "run(prd-analysis): <命令标题> — 完成（<关键统计，无则省略>）" \
    || echo "（产物无变更，收口跳过提交）"
else
  echo "（产物清单为空——跳过提交只记台账）"
fi
TR="project/traceability/prd-analysis/master.md"
printf '| %s | %s | milestone | 命令收口：产物已提交 | <提交哈希或“无变更”> |\n' "$RUN_ID" "$(date +'%F %T')" >> "$TR"
```

任一步未 DONE 不得收口；snapshot 已先提交过各步产物，此处无变更属正常。


## 下一步建议

- 若 review-report-prd-{spec_id} final_verdict=passed 且 PRD 存在空白项待澄清 → 建议执行 `/yxspec:sys-clarify`
- 若 review-report-prd-{spec_id} final_verdict=passed 且用户签署通过且无 blocking CLQ → 建议执行 `/yxspec:sys-analysis`

- **不自动进入下一阶段**（流程路由由人工裁决或按命令编排出边条件执行；无下一步则完成即止）

**与其它命令的关系（命令编排图）**

| 方向 | 命令 | 路由条件 |
|---|---|---|
| 下游 | /yxspec:sys-clarify | review-report-prd-{spec_id} final_verdict=passed 且 PRD 存在空白项待澄清 |
| 下游 | /yxspec:sys-analysis | review-report-prd-{spec_id} final_verdict=passed 且用户签署通过且无 blocking CLQ |
| 上游 | /yxspec:clarify | init 完成（parse-summary.md + parsed/ 就绪）且无 blocking 未关闭 CLQ |
