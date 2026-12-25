---
name: 'yxspec-sqt-tr-analysis'
description: 'SYS.5 BP2 测试需求分析：fresh 归档/门控与输入盘点/三分法归类与 TR 拆解生成/质量诊断/D6·D8 项目级 rollup/覆盖率门控/CR 档案收尾，主 agent 一次一步派发。'
principle: '编排薄壳：主 agent 盲执行、一次一步；每步以落盘产物 + 策略 run.py rc 为唯一完成依据。LLM 拆解生成与机械校验严格分层——TR 内容（归类/拆解/验证点/量化值）由主 agent 按模板与 §0 常量权威生成，量化门控（五维占比/8 子类齐全度/覆盖率/完备性/D6·D8 rollup）由 run.py 正则计数与 Σ 判定确定性裁决；量化值逐字保留、模糊词零容忍；观察者视角判据（外设协议层证据，禁 DUT 内部日志当 PASS 判据）全流程强制。fresh 红线最高优先：project/specs/prd/、project/inputs/、协议 references 等上游输入严禁 move/改写；归档后禁读 project/.fresh-archive/、禁 git 捞历史产物。'
inputs: '{"spec_config": "project/config/yxspec.json", "prd_dir": "project/specs/prd", "implicit_prd_mcu": "project/inputs/baselines/mcu-implicit-prd.md（可选，存在才引用：MCU 轨**产品级隐性需求**，定义 = 正向 PRD 与逆向 PRD 逐域比对产出（口径「逆向有、正向无」，即基线已实现但正向 PRD 未承载的产品行为），模板与正向 PRD 一致、与其平行独立不合并；作为 FUNC/NFR 派生时的**补充需求源**；缺失降级记 UF：implicit_prd_missing）", "implicit_prd_mpu": "project/inputs/baselines/mpu-implicit-prd.md（可选，存在才引用：MPU 轨产品级隐性需求，同口径；缺失降级记 UF：implicit_prd_missing）", "parsed": "project/inputs/parsed", "sqt_tr_dir": "project/specs/sqt-tr", "specs_dir": "project/specs/sqt-tr", "changes_dir": "project/changes"}'
outputs: '{"gate_status": "project/inputs/extracted/sqt-tr-analysis/gate-status.json", "sqt_tr_dir": "project/specs/sqt-tr", "metrics": "project/inputs/extracted/sqt-tr-analysis/tr-metrics.json", "diag_report": "project/inputs/extracted/sqt-tr-analysis/quality-diag.json", "rollup_report": "project/inputs/extracted/sqt-tr-analysis/d6-d8-rollup.json", "gate_report": "project/inputs/extracted/sqt-tr-analysis/coverage-gate.json", "stub_check": "project/inputs/extracted/sqt-tr-analysis/cr-finalize-status.json"}'
disable-model-invocation: true
metadata:
  opencode/autoinvoke: false
---

# SYS.5 测试需求分析编排命令（SQT-TR）

> **定位**：编排薄壳。把 fresh 归档/Gate 0~3 与输入盘点/三分法归类与三分类 TR 生成/质量诊断/D6·D8 跨类别 rollup/覆盖率门控/CR 收尾全部下放给各 step cell（三件 TR 模板随命令级 assets 自包含；§0 常量权威 vendor 引用 sqt-strategy stage 单源，引用不复制），自身只负责流程契约 + 一次一步派发。追溯链：SOR(inputs/parsed|raw) + 协议文档 → prd-{spec_id} 三源 → sqt-tr-func-{fd}-* / sqt-tr-nfr-{spec_id} / sqt-tr-if-{spec_id}（下游 sqt-case-design 消费 TP+TR 双产物，TC 列回填 §6）。
>
> **产品级隐性需求（第二需求源，给验证组的补充覆盖）**：`project/inputs/baselines/<track>-implicit-prd.md`（可选，存在才引用）——定义 = 正向 PRD 与逆向 PRD **逐域比对**产出（判定口径「**单向：逆向有、正向无**」，即基线已实现/已交付但正向 PRD 未承载的产品行为），模板与正向 PRD 一致、与其**平行独立不合并**。**与 PRD 三源并列**作为 FUNC/NFR 派生的**补充需求源**——正向 PRD 未覆盖的产品行为须一并转为 TR，避免验证盲区。按本次承接轨绑定取用（MCU 轨读 `mcu-implicit-prd.md`、MPU 轨读 `mpu-implicit-prd.md`），缺 → 记 UF(`implicit_prd_missing`) 后继续，**禁止因缺失停步**。**IF 分支不消费本文档**（IF 源恒为客户原始协议文档，见 03 步）。

## 会话台账（命令级）

命令开头建统一运行态目录并确认**本次 run**（当前 run = runs/ 下字典序最新目录；最新档已有遥测（跑过）或不存在 → 开新档，否则沿用刚建的空档——与 inject --reset 同一新鲜规则，防两写者顺序歧义）：

```bash
RUNS="project/traceability/sqt-tr-analysis/runs"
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

1. **启动**：`python3 project/traceability/mounts/scripts/inject.py --stage sqt-tr-analysis --reset` → 返回 **Step 0** 正文。
   ⚠ 首次运行 / 刚 `pack_clear` 后：`project/traceability/mounts/scripts/inject.py`（工作区根相对）尚不存在（类型根是脚本首次运行时才挂的）——改跑**本 skill 自己目录**下的同名文件一次（`.claude/skills/yxspec-sqt-tr-analysis/scripts/exec-inject/inject.py` 或 `.agents/skills/...`），之后按上式调用。
2. **执行**：只读当前一步正文（每步详情在该步 SKILL 内，本 driver 不展开）；首判输入就绪 → 跑本步逻辑 → 末判产物落盘，未落盘停步重做。
3. **下一步**：`python3 project/traceability/mounts/scripts/inject.py --stage sqt-tr-analysis --next` → 按 flow 拓扑序发下一步；末步后给 `=== DONE ===`。
4. **判定节点**：正文以「设计内跳转 `<目标步名>`」表达意图（不写命令行）→ 统一跑 `python3 project/traceability/mounts/scripts/inject.py --stage sqt-tr-analysis --goto <目标步名>`。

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
RID="$(basename "$(ls -1d project/traceability/sqt-tr-analysis/runs/RUN-* 2>/dev/null | sort | tail -1)")"
python3 project/traceability/mounts/scripts/ledger-report.py --trace project/traceability/sqt-tr-analysis/runs/$RID/trace.jsonl \
  --metrics project/traceability/sqt-tr-analysis/runs/$RID/metrics.jsonl \
  --out project/traceability/sqt-tr-analysis/runs/$RID/run-report.md
```

跑完向用户复述两行：**最慢节点** + **优化候选**。


**close（命令收口）** —— 全部 step `=== DONE ===` 后提交本命令产物（**不 push**），并记完成行。提交范围 = `project/inputs/extracted/sqt-tr-analysis/coverage-gate.json project/inputs/extracted/sqt-tr-analysis/cr-finalize-status.json project/inputs/extracted/sqt-tr-analysis/d6-d8-rollup.json project/inputs/extracted/sqt-tr-analysis/gate-status.json project/inputs/extracted/sqt-tr-analysis/quality-diag.json project/inputs/extracted/sqt-tr-analysis/tr-metrics.json project/specs/sqt-tr`（渲染期按各步 io.outputs 派生）；**只 add 清单路径，禁止无路径 `git add -A`**（会扫入源码/无关变更）：

```bash
RUN_ID="$(basename "$(ls -1d project/traceability/sqt-tr-analysis/runs/RUN-* 2>/dev/null | sort | tail -1)" 2>/dev/null || echo unknown)"
EXIT_PATHS="project/inputs/extracted/sqt-tr-analysis/coverage-gate.json project/inputs/extracted/sqt-tr-analysis/cr-finalize-status.json project/inputs/extracted/sqt-tr-analysis/d6-d8-rollup.json project/inputs/extracted/sqt-tr-analysis/gate-status.json project/inputs/extracted/sqt-tr-analysis/quality-diag.json project/inputs/extracted/sqt-tr-analysis/tr-metrics.json project/specs/sqt-tr"
if [ -n "$EXIT_PATHS" ]; then
  git add -A $EXIT_PATHS
  git commit -m "run(sqt-tr-analysis): <命令标题> — 完成（<关键统计，无则省略>）" \
    || echo "（产物无变更，收口跳过提交）"
else
  echo "（产物清单为空——跳过提交只记台账）"
fi
TR="project/traceability/sqt-tr-analysis/master.md"
printf '| %s | %s | milestone | 命令收口：产物已提交 | <提交哈希或“无变更”> |\n' "$RUN_ID" "$(date +'%F %T')" >> "$TR"
```

任一步未 DONE 不得收口；snapshot 已先提交过各步产物，此处无变更属正常。


## 下一步建议

- 若 sqt-tr 三类产物落盘且覆盖率 ≥90% 且 review-sqt_tr verdict ∈ {approved, conditional} → 建议执行 `/yxspec:sqt-case-design`

- **不自动进入下一阶段**（流程路由由人工裁决或按命令编排出边条件执行；无下一步则完成即止）

**与其它命令的关系（命令编排图）**

| 方向 | 命令 | 路由条件 |
|---|---|---|
| 下游 | /yxspec:sqt-case-design | sqt-tr 三类产物落盘且覆盖率 ≥90% 且 review-sqt_tr verdict ∈ {approved, conditional} |
| 上游 | /yxspec:sqt-strategy | sqt-tp-{spec_id}.md 落盘且 review-sqt_strategy verdict ∈ {approved, conditional} |
