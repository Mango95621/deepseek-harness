---
name: 'yxspec-feedback'
description: 'SUP.8 上游反馈闭环：UF 登记/查询/修复（执行档派发 + 记账档）/验证（重跑或产物判定 + 记账档）/关闭，open→fixed→verify_failed→closed 四态状态机确定性流转，主 agent 一次一步派发。仅由用户显式调用。'
principle: '编排薄壳：主 agent 盲执行、一次一步；状态机四态（open/fixed/verify_failed/closed）为唯一权威，ALLOWED_TRANSITIONS 之外的转移一律由 run.py rc≠0 拒绝；真实证据才落状态——fixed 须真实改动文件支撑、closed 须真实重跑或产物核对支撑，缺证据（或执行档判不准）停步不落成功态，不误流转；scoped 修复禁全量重生成；tooling 层（生成器缺陷）编辑任何工具文件前强制人工审核批准，AI 无自批路径。'
inputs: '{}'
outputs: '{"feedback_root": "project/feedback", "index_json": "project/feedback/feedback-index.json"}'
disable-model-invocation: true
metadata:
  opencode/autoinvoke: false
---

# SUP.8 上游反馈闭环编排命令（UF 四态状态机）

> **定位**：编排薄壳。把 UF 登记（next-id/根因分层研判/模板渲染/索引更新）、查询投影、修复派发与记账、验证验收与记账全部下放给各 step cell（scan_feedback.py 收编为命令级单源 ops，stdlib 原样保留；TOOLING_TARGET_PREFIXES 白名单保留），自身只负责流程契约与状态机裁决。执行档（fix 派发责任上游 scoped 重生成 / tooling 计划-审核门 / verify 路径 A 重跑·路径 B 产物判定）经宿主通用 subagent 盲派发承载——派发 brief 落盘 + sha256 核对，subagent 只回报状态词+计数+产物路径，状态流转/半停决策/审核门独占归主 agent。前序与边界：任意阶段可执行（建议先经上游反馈候选生成能力产出候选命令与 feedback_candidate payload，再正式落盘）；客户/SOR/需求范围变化 → change（SUP.10）建 CR 后回填 fix.related_cr_id，禁止以本流程代替范围变化处理；本命令闭环 remediation 止于状态落定——fix 不自动接 verify、verify 不自动推进下游。

## 会话台账（命令级）

命令开头建统一运行态目录并确认**本次 run**（当前 run = runs/ 下字典序最新目录；最新档已有遥测（跑过）或不存在 → 开新档，否则沿用刚建的空档——与 inject --reset 同一新鲜规则，防两写者顺序歧义）：

```bash
RUNS="project/traceability/feedback/runs"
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

1. **启动**：`python3 project/traceability/mounts/scripts/inject.py --stage feedback --reset` → 返回 **Step 0** 正文。
   ⚠ 首次运行 / 刚 `pack_clear` 后：`project/traceability/mounts/scripts/inject.py`（工作区根相对）尚不存在（类型根是脚本首次运行时才挂的）——改跑**本 skill 自己目录**下的同名文件一次（`.claude/skills/yxspec-feedback/scripts/exec-inject/inject.py` 或 `.agents/skills/...`），之后按上式调用。
2. **执行**：只读当前一步正文（每步详情在该步 SKILL 内，本 driver 不展开）；首判输入就绪 → 跑本步逻辑 → 末判产物落盘，未落盘停步重做。
3. **下一步**：`python3 project/traceability/mounts/scripts/inject.py --stage feedback --next` → 按 flow 拓扑序发下一步；末步后给 `=== DONE ===`。
4. **判定节点**：正文以「设计内跳转 `<目标步名>`」表达意图（不写命令行）→ 统一跑 `python3 project/traceability/mounts/scripts/inject.py --stage feedback --goto <目标步名>`。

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
RID="$(basename "$(ls -1d project/traceability/feedback/runs/RUN-* 2>/dev/null | sort | tail -1)")"
python3 project/traceability/mounts/scripts/ledger-report.py --trace project/traceability/feedback/runs/$RID/trace.jsonl \
  --metrics project/traceability/feedback/runs/$RID/metrics.jsonl \
  --out project/traceability/feedback/runs/$RID/run-report.md
```

跑完向用户复述两行：**最慢节点** + **优化候选**。


**close（命令收口）** —— 全部 step `=== DONE ===` 后提交本命令产物（**不 push**），并记完成行。提交范围 = `project/feedback`（渲染期按各步 io.outputs 派生）；**只 add 清单路径，禁止无路径 `git add -A`**（会扫入源码/无关变更）：

```bash
RUN_ID="$(basename "$(ls -1d project/traceability/feedback/runs/RUN-* 2>/dev/null | sort | tail -1)" 2>/dev/null || echo unknown)"
EXIT_PATHS="project/feedback"
if [ -n "$EXIT_PATHS" ]; then
  git add -A $EXIT_PATHS
  git commit -m "run(feedback): <命令标题> — 完成（<关键统计，无则省略>）" \
    || echo "（产物无变更，收口跳过提交）"
else
  echo "（产物清单为空——跳过提交只记台账）"
fi
TR="project/traceability/feedback/master.md"
printf '| %s | %s | milestone | 命令收口：产物已提交 | <提交哈希或“无变更”> |\n' "$RUN_ID" "$(date +'%F %T')" >> "$TR"
```

任一步未 DONE 不得收口；snapshot 已先提交过各步产物，此处无变更属正常。


## 下一步建议

- 若 UF fix 后受影响阶段补审（fixed → verify 闭环） → 建议执行 `/yxspec:review`

- **不自动进入下一阶段**（流程路由由人工裁决或按命令编排出边条件执行；无下一步则完成即止）

**与其它命令的关系（命令编排图）**

| 方向 | 命令 | 路由条件 |
|---|---|---|
| 下游 | /yxspec:review | UF fix 后受影响阶段补审（fixed → verify 闭环） |
| 上游 | /yxspec:sqt-defect-feedback | SQT-DR §8.1 产 UF 候选（responsibility_class=上游产物缺陷）——feedback create 正式落盘 |
| 上游 | /yxspec:review | 审查产 UF 候选（verdict-derive 步 A4.5 识别）——feedback create 正式落盘 |
| 上游 | /yxspec:upstream-feedback | 候选 feedback_command_ready=true，人工裁决后由 feedback create 正式落盘 |
