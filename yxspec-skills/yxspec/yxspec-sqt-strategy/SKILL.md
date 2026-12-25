---
name: 'yxspec-sqt-strategy'
description: 'SYS.5 BP1 测试策略方案：fresh 归档/门控与输入盘点/测试策略章节生成与 SQT-TP 落盘/CR 档案收尾，主 agent 一次一步派发。'
principle: '编排薄壳：主 agent 盲执行、一次一步；每步以落盘产物 + 策略 run.py rc 为唯一完成依据。LLM 章节生成与机械校验严格分层——章节内容（范围/层级/方法/环境/优先级/用例策略/特殊要求）由主 agent 按模板与 §0 常量权威生成，结构（章节存在性/占位残留/FD 短码三处一致）由 run.py 确定性裁决，缺信息填 TBD 不省字段。fresh 红线最高优先：project/specs/sqt-tp/ 下三份跨阶段权威输入严禁 move/改写，严禁触碰 sqt-tr/sys/inputs 与归档区/git 历史。'
inputs: '{"spec_config": "project/config/yxspec.json", "prd_dir": "project/specs/prd", "sys_dir": "project/specs/sys", "parsed": "project/inputs/parsed", "sqt_tp_dir": "project/specs/sqt-tp", "tp_template": "project/traceability/mounts/templates/sqt-tp.md.tpl", "step_cap": "project/specs/sqt-tp/step_capability.md", "stim_map": "project/specs/sqt-tp/stimulus_observation_map.md", "cap_api": "project/specs/sqt-tp/peripheral_skill_capability_api.md", "specs_dir": "project/specs/sqt-tp", "changes_dir": "project/changes"}'
outputs: '{"gate_status": "project/inputs/extracted/sqt-strategy/gate-status.json", "audit_report": "project/inputs/extracted/sqt-strategy/tp-structure-audit.json", "sqt_tp_dir": "project/specs/sqt-tp", "cap_api": "project/specs/sqt-tp/peripheral_skill_capability_api.md", "stim_map": "project/specs/sqt-tp/stimulus_observation_map.md", "step_cap": "project/specs/sqt-tp/step_capability.md", "stub_check": "project/inputs/extracted/sqt-strategy/cr-finalize-status.json"}'
disable-model-invocation: true
metadata:
  opencode/autoinvoke: false
---

# SYS.5 测试策略方案编排命令

> **定位**：编排薄壳。把 fresh 归档/Gate 0~3 与输入盘点/九类策略章节生成/SQT-TP 产物落盘与结构校验/CR 收尾全部下放给各 step cell（模板与 §0 常量随命令级 assets 自包含，后续 tr/case 命令 vendor 引用），自身只负责流程契约 + 一次一步派发。追溯链：prd-{spec_id} + sys-arch-{spec_id} + 协议 references → sqt-tp-{spec_id}（下游 sqt-tr-{fd}-{spec_id} 在 TP 框架内拆解，层级/武器/域划分继承 §5/§6/§11.3）。

## 会话台账（命令级）

命令开头建统一运行态目录并确认**本次 run**（当前 run = runs/ 下字典序最新目录；最新档已有遥测（跑过）或不存在 → 开新档，否则沿用刚建的空档——与 inject --reset 同一新鲜规则，防两写者顺序歧义）：

```bash
RUNS="project/traceability/sqt-strategy/runs"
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

1. **启动**：`python3 project/traceability/mounts/scripts/inject.py --stage sqt-strategy --reset` → 返回 **Step 0** 正文。
   ⚠ 首次运行 / 刚 `pack_clear` 后：`project/traceability/mounts/scripts/inject.py`（工作区根相对）尚不存在（类型根是脚本首次运行时才挂的）——改跑**本 skill 自己目录**下的同名文件一次（`.claude/skills/yxspec-sqt-strategy/scripts/exec-inject/inject.py` 或 `.agents/skills/...`），之后按上式调用。
2. **执行**：只读当前一步正文（每步详情在该步 SKILL 内，本 driver 不展开）；首判输入就绪 → 跑本步逻辑 → 末判产物落盘，未落盘停步重做。
3. **下一步**：`python3 project/traceability/mounts/scripts/inject.py --stage sqt-strategy --next` → 按 flow 拓扑序发下一步；末步后给 `=== DONE ===`。
4. **判定节点**：正文以「设计内跳转 `<目标步名>`」表达意图（不写命令行）→ 统一跑 `python3 project/traceability/mounts/scripts/inject.py --stage sqt-strategy --goto <目标步名>`。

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
RID="$(basename "$(ls -1d project/traceability/sqt-strategy/runs/RUN-* 2>/dev/null | sort | tail -1)")"
python3 project/traceability/mounts/scripts/ledger-report.py --trace project/traceability/sqt-strategy/runs/$RID/trace.jsonl \
  --metrics project/traceability/sqt-strategy/runs/$RID/metrics.jsonl \
  --out project/traceability/sqt-strategy/runs/$RID/run-report.md
```

跑完向用户复述两行：**最慢节点** + **优化候选**。


**close（命令收口）** —— 全部 step `=== DONE ===` 后提交本命令产物（**不 push**），并记完成行。提交范围 = `project/inputs/extracted/sqt-strategy/cr-finalize-status.json project/inputs/extracted/sqt-strategy/gate-status.json project/inputs/extracted/sqt-strategy/tp-structure-audit.json project/specs/sqt-tp`（渲染期按各步 io.outputs 派生）；**只 add 清单路径，禁止无路径 `git add -A`**（会扫入源码/无关变更）：

```bash
RUN_ID="$(basename "$(ls -1d project/traceability/sqt-strategy/runs/RUN-* 2>/dev/null | sort | tail -1)" 2>/dev/null || echo unknown)"
EXIT_PATHS="project/inputs/extracted/sqt-strategy/cr-finalize-status.json project/inputs/extracted/sqt-strategy/gate-status.json project/inputs/extracted/sqt-strategy/tp-structure-audit.json project/specs/sqt-tp"
if [ -n "$EXIT_PATHS" ]; then
  git add -A $EXIT_PATHS
  git commit -m "run(sqt-strategy): <命令标题> — 完成（<关键统计，无则省略>）" \
    || echo "（产物无变更，收口跳过提交）"
else
  echo "（产物清单为空——跳过提交只记台账）"
fi
TR="project/traceability/sqt-strategy/master.md"
printf '| %s | %s | milestone | 命令收口：产物已提交 | <提交哈希或“无变更”> |\n' "$RUN_ID" "$(date +'%F %T')" >> "$TR"
```

任一步未 DONE 不得收口；snapshot 已先提交过各步产物，此处无变更属正常。


## 下一步建议

- 若 sqt-tp-{spec_id}.md 落盘且 review-sqt_strategy verdict ∈ {approved, conditional} → 建议执行 `/yxspec:sqt-tr-analysis`

- **不自动进入下一阶段**（流程路由由人工裁决或按命令编排出边条件执行；无下一步则完成即止）

**与其它命令的关系（命令编排图）**

| 方向 | 命令 | 路由条件 |
|---|---|---|
| 下游 | /yxspec:sqt-tr-analysis | sqt-tp-{spec_id}.md 落盘且 review-sqt_strategy verdict ∈ {approved, conditional} |
| 上游 | /yxspec:sqt-scaffold | 三类跨阶段权威输入就绪（peripheral_skill_capability_api / step_capability / *-field-mapping 落盘） |
| 上游 | /yxspec:swe-integration-verify | ts-it-{spec_id}.md 落盘且 review-swe_integration_verify verdict ∈ {approved, conditional} |
