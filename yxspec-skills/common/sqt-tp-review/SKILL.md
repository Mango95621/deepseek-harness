---
name: 'yxspec-sqt-tp-review'
description: '对 sqt-strategy 阶段产物 project/specs/sqt-tp/sqt-tp-{spec_id}.md 执行专用审查：10 项机械 GATE 确定性预扫 → 8 决策点 SOR 逐条 ID 论证 → 18 项检查单语义判定（判定协议：摘录事实→固定词表打标→规则推导；关键 CHK 独立上下文事实提取 ×2 收敛 <5%）+ 100 分制评分卡 → REVIEW 报告 + 偏离项 + 强化 SIGNOFF 稿 + 回环修复策略 → 人工签收校验放行，主 agent 一次一步派发。'
principle: '第一原则：① 机械先行——A 类判据一律脚本判定，禁 LLM 目测；任一 GATE fail 即阻塞语义阶段（停步等用户书面裁定，AI 不自裁放行）。② 证据锚 raw——协议/SOR 对比一律锚定 project/inputs/raw/ 对应文档（文件 + 行号），parser references 只作 cmd_id 基线，不作证据原文。③ 零臆造——每条 CHK 必须给 `文件:行号` + 逐字原文摘录 + 判定理由；摘录不足即判协议不满足，禁止凭印象补判定。④ 不碰签名栏——人工签名/放行条件区 AI 不得预填，SIGNOFF 人工签收是放行唯一凭证。⑤ 不改上游——修复建议只针对 sqt-tp 产物与流程（先策略后落地），不修模板/常量/检查单本身。⑥ 轻量模式须显式声明——未声明默认全量；正式放行必须全量重跑。编排薄壳：主 agent 盲执行、一次一步；每步以落盘产物 + run.py rc 为唯一完成依据，不确定即停。运行态三分区：流程产物落 project/specs/sqt-tp/、遥测落 project/traceability/sqt-tp-review/、留痕与游标落 project/traceability/——禁 project/ 外路径。'
inputs: '{"sqt_tp_dir": "project/specs/sqt-tp", "spec_config": "project/config/yxspec.json"}'
outputs: '{"gate_report_dir": "project/specs/sqt-tp", "decision_args_dir": "project/specs/sqt-tp", "scorecard_dir": "project/specs/sqt-tp", "judgment_dir": "project/specs/sqt-tp", "review_dir": "project/specs/sqt-tp"}'
disable-model-invocation: true
metadata:
  opencode/autoinvoke: false
---

# SYS.5 SQT-TP 专用审查编排命令（机械门禁 + 判定协议 + 两段式半停止）

> **定位**：编排薄壳。把 G0~G4 门控与 10 项机械 GATE / 8 决策点 SOR 论证 / 18 项语义 CHK 判定与评分 / REVIEW + SIGNOFF 生成与回环修复 / 人工签收校验全部下放给各 step cell（检查单、模板、判定协议、脚本随 cell 自包含），自身只负责流程契约 + 两段式半停止调度。与通用 review 命令的关系：本命令是 sqt_strategy 阶段的**专用强化通道**（v3.5 检查单 + 10 项机械 GATE + 判定协议 + 专用 SIGNOFF 模板），通用 review 的 `stage token=sqt_strategy` 通道仍在（其检查单为 v2.4）——两版检查单是版本演进不是重复源。**定位声明：本命令是「人工触发的旁路专项深审」——产物不进下游门控（下游 gate 只认 `review` 命令的 `review-<token>-*.md` verdict）；本命令结论作为 `/yxspec-review` 的输入证据，最终 verdict 由 review 出。** 追溯链：sqt-tp-{spec_id}.md + raw SOR/协议 → gate-sqt_strategy-*.md/.json → tp-review-{spec_id}-decision-args.md → facts-{spec_id}.json + scorecard-{spec_id}.md → tp-review-{YYYY}-{NNN}.md + -signoff.md（人工签收）→ `/yxspec-review`（stage token=sqt_strategy）的输入证据，最终 verdict 由 review 出。

## 会话台账（命令级）

命令开头建统一运行态目录并确认**本次 run**（当前 run = runs/ 下字典序最新目录；最新档已有遥测（跑过）或不存在 → 开新档，否则沿用刚建的空档——与 inject --reset 同一新鲜规则，防两写者顺序歧义）：

```bash
RUNS="project/traceability/sqt-tp-review/runs"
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

1. **启动**：`python3 project/traceability/mounts/scripts/inject.py --stage sqt-tp-review --reset` → 返回 **Step 0** 正文。
   ⚠ 首次运行 / 刚 `pack_clear` 后：`project/traceability/mounts/scripts/inject.py`（工作区根相对）尚不存在（类型根是脚本首次运行时才挂的）——改跑**本 skill 自己目录**下的同名文件一次（`.claude/skills/yxspec-sqt-tp-review/scripts/exec-inject/inject.py` 或 `.agents/skills/...`），之后按上式调用。
2. **执行**：只读当前一步正文（每步详情在该步 SKILL 内，本 driver 不展开）；首判输入就绪 → 跑本步逻辑 → 末判产物落盘，未落盘停步重做。
3. **下一步**：`python3 project/traceability/mounts/scripts/inject.py --stage sqt-tp-review --next` → 按 flow 拓扑序发下一步；末步后给 `=== DONE ===`。
4. **判定节点**：正文以「设计内跳转 `<目标步名>`」表达意图（不写命令行）→ 统一跑 `python3 project/traceability/mounts/scripts/inject.py --stage sqt-tp-review --goto <目标步名>`。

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
RID="$(basename "$(ls -1d project/traceability/sqt-tp-review/runs/RUN-* 2>/dev/null | sort | tail -1)")"
python3 project/traceability/mounts/scripts/ledger-report.py --trace project/traceability/sqt-tp-review/runs/$RID/trace.jsonl \
  --metrics project/traceability/sqt-tp-review/runs/$RID/metrics.jsonl \
  --out project/traceability/sqt-tp-review/runs/$RID/run-report.md
```

跑完向用户复述两行：**最慢节点** + **优化候选**。


**close（命令收口）** —— 全部 step `=== DONE ===` 后提交本命令产物（**不 push**），并记完成行。提交范围 = `project/specs/sqt-tp`（渲染期按各步 io.outputs 派生）；**只 add 清单路径，禁止无路径 `git add -A`**（会扫入源码/无关变更）：

```bash
RUN_ID="$(basename "$(ls -1d project/traceability/sqt-tp-review/runs/RUN-* 2>/dev/null | sort | tail -1)" 2>/dev/null || echo unknown)"
EXIT_PATHS="project/specs/sqt-tp"
if [ -n "$EXIT_PATHS" ]; then
  git add -A $EXIT_PATHS
  git commit -m "run(sqt-tp-review): <命令标题> — 完成（<关键统计，无则省略>）" \
    || echo "（产物无变更，收口跳过提交）"
else
  echo "（产物清单为空——跳过提交只记台账）"
fi
TR="project/traceability/sqt-tp-review/master.md"
printf '| %s | %s | milestone | 命令收口：产物已提交 | <提交哈希或“无变更”> |\n' "$RUN_ID" "$(date +'%F %T')" >> "$TR"
```

任一步未 DONE 不得收口；snapshot 已先提交过各步产物，此处无变更属正常。


## 下一步建议

_（命令编排图无下游出边——本命令为末端/唯一命令；完成即止）_

- **不自动进入下一阶段**（流程路由由人工裁决或按命令编排出边条件执行；无下一步则完成即止）

**与其它命令的关系（命令编排图）**

_（命令编排图中暂无与本命令相连的命令）_
