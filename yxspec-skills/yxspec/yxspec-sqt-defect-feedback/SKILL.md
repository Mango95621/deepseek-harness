---
name: 'yxspec-sqt-defect-feedback'
description: 'SUP.8 缺陷反馈闭环：门控/缺陷批次机械生成 SQT-DR（默认单批次与批量分域索引）/AI 审核与受控补充/缺陷生命周期状态机推进，主 agent 一次一步派发。'
principle: '编排薄壳：主 agent 盲执行、一次一步；每步以落盘产物 + 策略 run.py rc 为唯一完成依据。生成与裁决严格分层——分类/路由/渲染/KPI/状态机全部走收编的两个确定性脚本（generate_sqt_dr.py / sqt_defect_lifecycle.py，路径在各策略 config，缺失即停），禁止 AI 替代实现、禁止手工拼装 SQT-DR 全文；AI 只在 ai-review 步做受控补充（§4 判定理由 / §8.2~§8.5 说明 / ASIL [AI_MANUAL]），禁改表头、章节顺序、ID、状态、受控枚举、KPI 名称、Fix Group 编号，补充后必须重跑 validate 失败即 blocked。close 是 release 级负责人动作（verified→closed 须关闭确认证据，负责人确认后 ci 进入 enforced）；deferred 状态禁用（延期以路由字段 blocked_by=deferred_decision 表达）。三模式互斥分流：单轮调用只激活一个模式，非本轮模式的步按参数 absent 幂等自跳。本命令只产 SQT-DR 与状态推进，不直接修复代码、不直接执行回归；上游反馈只产候选（SQT-DR §8.1），不落盘 UF-*.md（UF 文件与索引归 feedback 命令）。'
inputs: '{"spec_config": "project/config/yxspec.json", "defect_reports": "project/tests/defect-reports", "tc_dir": "project/specs/sqt-tc", "tp_dir": "project/specs/sqt-tp", "sys_dir": "project/specs/sys", "feedback_index": "project/feedback/feedback-index.json", "sqt_dr_dir": "project/specs/sqt-dr"}'
outputs: '{"gate_status": "project/inputs/extracted/sqt-defect-feedback/gate-status.json", "dr_dir": "project/specs/sqt-dr", "review_status": "project/inputs/extracted/sqt-defect-feedback/ai-review-status.json", "lifecycle_status": "project/inputs/extracted/sqt-defect-feedback/lifecycle-status.json"}'
disable-model-invocation: true
metadata:
  opencode/autoinvoke: false
---

# SUP.8 缺陷反馈闭环编排命令（SQT 链收口）

> **定位**：编排薄壳。把 Gate 0~3 门控/缺陷批次消费与 SQT-DR 生成（路由判定序 9 条 + fix-group 聚合 + 分域索引）/AI 受控补充与复检/生命周期状态机推进全部下放各 step cell（双脚本与模板随 cell 自包含，fcntl→跨平台锁、yaml→fm_yaml 两处 stdlib 改造；三字段中文规范值与路由判定序权威收编 dr-authority.md（ai-review 步 review/supplement cell references/rules/）；状态机权威 vendor 引用 sqt-strategy §0.22/§0.23），自身只负责流程契约 + 模式分流 + 一次一步派发。追溯链：defect-reports/{imei}_{ts}/def-ctx.json + def-*/report.md → sqt-dr-{spec_id}-{fd}.md（§5 追溯矩阵 → §6 ci 回归计划 → §8 闭环命令，下游 review sqt_defect_feedback 阶段审查 + app-coding 修复闭环 + feedback 上游候选）。

## 会话台账（命令级）

命令开头建统一运行态目录并确认**本次 run**（当前 run = runs/ 下字典序最新目录；最新档已有遥测（跑过）或不存在 → 开新档，否则沿用刚建的空档——与 inject --reset 同一新鲜规则，防两写者顺序歧义）：

```bash
RUNS="project/traceability/sqt-defect-feedback/runs"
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

1. **启动**：`python3 project/traceability/mounts/scripts/inject.py --stage sqt-defect-feedback --reset` → 返回 **Step 0** 正文。
   ⚠ 首次运行 / 刚 `pack_clear` 后：`project/traceability/mounts/scripts/inject.py`（工作区根相对）尚不存在（类型根是脚本首次运行时才挂的）——改跑**本 skill 自己目录**下的同名文件一次（`.claude/skills/yxspec-sqt-defect-feedback/scripts/exec-inject/inject.py` 或 `.agents/skills/...`），之后按上式调用。
2. **执行**：只读当前一步正文（每步详情在该步 SKILL 内，本 driver 不展开）；首判输入就绪 → 跑本步逻辑 → 末判产物落盘，未落盘停步重做。
3. **下一步**：`python3 project/traceability/mounts/scripts/inject.py --stage sqt-defect-feedback --next` → 按 flow 拓扑序发下一步；末步后给 `=== DONE ===`。
4. **判定节点**：正文以「设计内跳转 `<目标步名>`」表达意图（不写命令行）→ 统一跑 `python3 project/traceability/mounts/scripts/inject.py --stage sqt-defect-feedback --goto <目标步名>`。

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
RID="$(basename "$(ls -1d project/traceability/sqt-defect-feedback/runs/RUN-* 2>/dev/null | sort | tail -1)")"
python3 project/traceability/mounts/scripts/ledger-report.py --trace project/traceability/sqt-defect-feedback/runs/$RID/trace.jsonl \
  --metrics project/traceability/sqt-defect-feedback/runs/$RID/metrics.jsonl \
  --out project/traceability/sqt-defect-feedback/runs/$RID/run-report.md
```

跑完向用户复述两行：**最慢节点** + **优化候选**。


**close（命令收口）** —— 全部 step `=== DONE ===` 后提交本命令产物（**不 push**），并记完成行。提交范围 = `project/inputs/extracted/sqt-defect-feedback/ai-review-status.json project/inputs/extracted/sqt-defect-feedback/gate-status.json project/inputs/extracted/sqt-defect-feedback/lifecycle-status.json project/specs/sqt-dr`（渲染期按各步 io.outputs 派生）；**只 add 清单路径，禁止无路径 `git add -A`**（会扫入源码/无关变更）：

```bash
RUN_ID="$(basename "$(ls -1d project/traceability/sqt-defect-feedback/runs/RUN-* 2>/dev/null | sort | tail -1)" 2>/dev/null || echo unknown)"
EXIT_PATHS="project/inputs/extracted/sqt-defect-feedback/ai-review-status.json project/inputs/extracted/sqt-defect-feedback/gate-status.json project/inputs/extracted/sqt-defect-feedback/lifecycle-status.json project/specs/sqt-dr"
if [ -n "$EXIT_PATHS" ]; then
  git add -A $EXIT_PATHS
  git commit -m "run(sqt-defect-feedback): <命令标题> — 完成（<关键统计，无则省略>）" \
    || echo "（产物无变更，收口跳过提交）"
else
  echo "（产物清单为空——跳过提交只记台账）"
fi
TR="project/traceability/sqt-defect-feedback/master.md"
printf '| %s | %s | milestone | 命令收口：产物已提交 | <提交哈希或“无变更”> |\n' "$RUN_ID" "$(date +'%F %T')" >> "$TR"
```

任一步未 DONE 不得收口；snapshot 已先提交过各步产物，此处无变更属正常。


## 下一步建议

- 若 SQT-DR §8.1 产 UF 候选（responsibility_class=上游产物缺陷）——feedback create 正式落盘 → 建议执行 `/yxspec:feedback`

- **不自动进入下一阶段**（流程路由由人工裁决或按命令编排出边条件执行；无下一步则完成即止）

**与其它命令的关系（命令编排图）**

| 方向 | 命令 | 路由条件 |
|---|---|---|
| 下游 | /yxspec:feedback | SQT-DR §8.1 产 UF 候选（responsibility_class=上游产物缺陷）——feedback create 正式落盘 |
| 上游 | /yxspec:defect-report | defect-reports/<imei>_<ts>/def-*/report.md + def-ctx.json 落盘且增强锚点定稿（verify rc=0） |
