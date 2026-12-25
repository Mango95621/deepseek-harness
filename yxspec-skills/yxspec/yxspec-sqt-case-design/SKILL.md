---
name: 'yxspec-sqt-case-design'
description: 'SYS.5 BP3 测试用例设计：fresh 归档/六门门控/测试需求与架构策略上下文装载/Briefing Pack 分包/case-worker 批次派发/自检收集与缺口汇总/主索引聚合/报文完整性门控/覆盖率验证/CR 档案收尾，主 agent 一次一步派发。'
principle: '编排薄壳：主 agent 盲执行、一次一步；每步以落盘产物 + 策略 run.py rc 为唯一完成依据。生成与裁决严格分层——用例内容（BDD 两层/标签/判定准则）由 case-worker 按分类模板与 §0 常量权威生成（role 正文注入制 + 盲派发 LD-027，禁止逐个阻塞等待），机械门（上游 verdict/报文完整性 S1~S2/覆盖率 100%/防孤儿防悬挂/自检抽查）由 run.py 确定性裁决，不自评通过；worker 回退与失败分诊按 rc 走设计内 --goto，修复重跑直至无 P0 block。fresh 红线最高优先：project/specs/sqt-tr/、project/specs/sqt-tp/（含 step_capability.md / stimulus_observation_map.md）、协议 references、project/inputs/parsed/ 严禁 move/改写；归档后禁读 project/.fresh-archive/、禁 git show/log -p/stash 捞历史产物。通用执行纪律（随命令内联，所有步骤适用）：① 门控先行，缺上游产物不臆造输入；② spec_id 只取自项目宪法（禁 glob 反推/硬编码真值），派发时显式注入 worker；③ 临时件与派发件一律落 project/ 内运行态三分区（inputs/ 产物、traceability/ 遥测、runtime/ 留痕与游标），禁裸 .spawn 与 /tmp；④ 单消息 tool_calls ≤100，spawn 数与同消息其它调用合计不越界，超出拆轮或分片；⑤ 大文件 I/O：单次 Write ≤50 行超出用 Edit 追加、≥2000 行输入按章节分片读、≥3 文件可并行读，分类用例文件按模板章节逐段写；⑥ 溯源先读 project/knowledge/index.md 定位候选源行再跳源文件（缺或空则回退直接检索）；⑦ 任务级/阶段级状态分属两套枚举，引用注明层级（任务台账由 core ledger 三层遥测承载，不再写 task 文件）；⑧ 多行 Python 禁 heredoc 内嵌——写 scripts/_tmp_*.py 执行后清理；⑨ 禁把运行上下文（workspace/attempt/任务状态）写进任何静态规则文件，只住运行记录与派发 payload；⑩ 产物来源引用用完整文件名 markdown 相对链接（文件名含空格用 <> 包裹，禁 %20）；⑪ 解释器兼容：python3 在 Windows 常被 Store 别名抢占（静默 rc=49），执行前探测 PY（python → python3）后全流程复用勿混用。'
inputs: '{"spec_config": "project/config/yxspec.json", "tp_dir": "project/specs/sqt-tp", "tr_dir": "project/specs/sqt-tr", "sys_dir": "project/specs/sys", "invocations": "project/traceability/invocations/sqt-case-worker", "tc_dir": "project/specs/sqt-tc", "specs_dir": "project/specs/sqt-tc", "changes_dir": "project/changes"}'
outputs: '{"gate_status": "project/inputs/extracted/sqt-case-design/gate-status.json", "inventory": "project/inputs/extracted/sqt-case-design/context-inventory.json", "brief_dir": "project/inputs/extracted/sqt-tc", "tc_dir": "project/specs/sqt-tc", "collect_summary": "project/inputs/extracted/sqt-case-design/collect-summary.json", "index_report": "project/inputs/extracted/sqt-case-design/index-audit.json", "integrity_report": "project/inputs/extracted/sqt-case-design/msg-integrity-report.json", "coverage_report": "project/inputs/extracted/sqt-case-design/coverage-report.json", "stub_check": "project/inputs/extracted/sqt-case-design/cr-finalize-status.json"}'
disable-model-invocation: true
metadata:
  opencode/autoinvoke: false
---

# SYS.5 测试用例设计编排命令

> **定位**：编排薄壳。把 fresh 归档/六门门控/三分法上下文装载/brief 分包/worker 备料与盲派发（faithful role 正文落盘 + prompt_sha256 + 派发留痕）/自检收集/主索引聚合/报文完整性门控/覆盖率验证/CR 收尾全部下放给各 step cell（分类模板四件随命令级 assets 自包含；worker role 正文随 dispatch 策略 assets 整体携带、运行期逐字落盘 project/traceability/dispatch/ 注入；§0 常量权威引用 sqt-strategy 命令级单源 vendor），自身只负责流程契约 + 全窗口并发调度 + 瘦回报回收 + 失败分诊。追溯链：sqt-tr-{fd}-{spec_id} + sqt-tp-{spec_id} + sys-arch-{spec_id} + 协议 references → sqt-tc-brief-{cat_key}.md → {func,nfr,if}/sqt-tc-*.md 分文件 → sqt-tc-{spec_id}.md 主索引（下游 sqt-script-gen 消费 §10 缺口聚合与 §11 non-testable 登记）。

## 会话台账（命令级）

命令开头建统一运行态目录并确认**本次 run**（当前 run = runs/ 下字典序最新目录；最新档已有遥测（跑过）或不存在 → 开新档，否则沿用刚建的空档——与 inject --reset 同一新鲜规则，防两写者顺序歧义）：

```bash
RUNS="project/traceability/sqt-case-design/runs"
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

1. **启动**：`python3 project/traceability/mounts/scripts/inject.py --stage sqt-case-design --reset` → 返回 **Step 0** 正文。
   ⚠ 首次运行 / 刚 `pack_clear` 后：`project/traceability/mounts/scripts/inject.py`（工作区根相对）尚不存在（类型根是脚本首次运行时才挂的）——改跑**本 skill 自己目录**下的同名文件一次（`.claude/skills/yxspec-sqt-case-design/scripts/exec-inject/inject.py` 或 `.agents/skills/...`），之后按上式调用。
2. **执行**：只读当前一步正文（每步详情在该步 SKILL 内，本 driver 不展开）；首判输入就绪 → 跑本步逻辑 → 末判产物落盘，未落盘停步重做。
3. **下一步**：`python3 project/traceability/mounts/scripts/inject.py --stage sqt-case-design --next` → 按 flow 拓扑序发下一步；末步后给 `=== DONE ===`。
4. **判定节点**：正文以「设计内跳转 `<目标步名>`」表达意图（不写命令行）→ 统一跑 `python3 project/traceability/mounts/scripts/inject.py --stage sqt-case-design --goto <目标步名>`。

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
RID="$(basename "$(ls -1d project/traceability/sqt-case-design/runs/RUN-* 2>/dev/null | sort | tail -1)")"
python3 project/traceability/mounts/scripts/ledger-report.py --trace project/traceability/sqt-case-design/runs/$RID/trace.jsonl \
  --metrics project/traceability/sqt-case-design/runs/$RID/metrics.jsonl \
  --out project/traceability/sqt-case-design/runs/$RID/run-report.md
```

跑完向用户复述两行：**最慢节点** + **优化候选**。


**close（命令收口）** —— 全部 step `=== DONE ===` 后提交本命令产物（**不 push**），并记完成行。提交范围 = `project/inputs/extracted/sqt-case-design/collect-summary.json project/inputs/extracted/sqt-case-design/context-inventory.json project/inputs/extracted/sqt-case-design/coverage-report.json project/inputs/extracted/sqt-case-design/cr-finalize-status.json project/inputs/extracted/sqt-case-design/gate-status.json project/inputs/extracted/sqt-case-design/index-audit.json project/inputs/extracted/sqt-case-design/msg-integrity-report.json project/inputs/extracted/sqt-tc project/specs/sqt-tc`（渲染期按各步 io.outputs 派生）；**只 add 清单路径，禁止无路径 `git add -A`**（会扫入源码/无关变更）：

```bash
RUN_ID="$(basename "$(ls -1d project/traceability/sqt-case-design/runs/RUN-* 2>/dev/null | sort | tail -1)" 2>/dev/null || echo unknown)"
EXIT_PATHS="project/inputs/extracted/sqt-case-design/collect-summary.json project/inputs/extracted/sqt-case-design/context-inventory.json project/inputs/extracted/sqt-case-design/coverage-report.json project/inputs/extracted/sqt-case-design/cr-finalize-status.json project/inputs/extracted/sqt-case-design/gate-status.json project/inputs/extracted/sqt-case-design/index-audit.json project/inputs/extracted/sqt-case-design/msg-integrity-report.json project/inputs/extracted/sqt-tc project/specs/sqt-tc"
if [ -n "$EXIT_PATHS" ]; then
  git add -A $EXIT_PATHS
  git commit -m "run(sqt-case-design): <命令标题> — 完成（<关键统计，无则省略>）" \
    || echo "（产物无变更，收口跳过提交）"
else
  echo "（产物清单为空——跳过提交只记台账）"
fi
TR="project/traceability/sqt-case-design/master.md"
printf '| %s | %s | milestone | 命令收口：产物已提交 | <提交哈希或“无变更”> |\n' "$RUN_ID" "$(date +'%F %T')" >> "$TR"
```

任一步未 DONE 不得收口；snapshot 已先提交过各步产物，此处无变更属正常。


## 下一步建议

- 若 sqt-tc-{spec_id}.md 落盘且 msg-integrity-gate 与 coverage-gate 均过且 review-sqt_case_design verdict ∈ {approved, conditional} → 建议执行 `/yxspec:sqt-script-gen`

- **不自动进入下一阶段**（流程路由由人工裁决或按命令编排出边条件执行；无下一步则完成即止）

**与其它命令的关系（命令编排图）**

| 方向 | 命令 | 路由条件 |
|---|---|---|
| 下游 | /yxspec:sqt-script-gen | sqt-tc-{spec_id}.md 落盘且 msg-integrity-gate 与 coverage-gate 均过且 review-sqt_case_design verdict ∈ {approved, conditional} |
| 上游 | /yxspec:sqt-tr-analysis | sqt-tr 三类产物落盘且覆盖率 ≥90% 且 review-sqt_tr verdict ∈ {approved, conditional} |
