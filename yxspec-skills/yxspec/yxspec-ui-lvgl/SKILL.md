---
name: 'yxspec-ui-lvgl'
description: 'UI↔UE 绑定契约编排（仅由用户显式调用）：把 SWE.1 软件需求分析的触发源（CAN 信号/按键/状态机事件）绑到 LVGL UI Designer 控件，再把绑定关系绑死到 SWE.3 契约注册表的 UE public API，产出对照表 v2 作为 SWE.4 编码的 UI 契约面。上游 UI 还原（mastergo-to-lvgl）只读消费、不由本命令编排；门控/提取/匹配/动态化/绑定下放各 step cell，主 agent 一次一步派发。'
principle: '第一原则：① 门控先行——每步执行前前置门控 rc≠0 即停并报告缺失项，禁止跳过（前置齐备 = 本步 io 门控 + gate-check 策略 rc 双重自判）；② 边界自律——不编排、不转发、不重启上游还原（mastergo-to-lvgl）：上游产物缺失即停并报告，不代跑、不用其它手段补；③ Designer 边界诚实——Designer MCP 无事件绑定/信号订阅能力，本命令交付**绑定契约**而非可运行交互，信号订阅/事件回调/页面跳转的实现属 SWE.4 swe-coding-do；④ 零臆造——触发源 token 必须可解析（V38）、消费信号必须 ⊆ signal-binding 接收集（V39），匹配证据不足即出澄清卡，不许猜；⑤ 接口权威单向——msg_ids.h 与 registry 是权威，UI 侧迁就接口，缺口走澄清/CR 通道，不改 registry；⑥ 受限链式调用——完成后仅建议下一步，不自动进入；仅当存在对应 /yxspec-review <stage> 时人工可连跑一次 AI 预审 + ≤3 轮偏离项自动修复；⑦ 不落 C/H 源码——本命令零编码。编排薄壳：主 agent 盲执行、一次一步，每步以落盘产物 + run.py rc 为唯一完成依据。运行态三分区：流程产物落 project/inputs/ 与 project/specs/、遥测落 project/traceability/<stage>/、留痕与游标落 project/traceability/——禁止 /tmp 与 project/ 外路径。'
inputs: '{"ui_dir": "project/specs/ui-lvgl", "srs_dir": "project/specs/sw-srs", "signal_binding": "project/config/signal-binding.json", "registry_dir": "project/specs/sw-arch", "msg_ids": "project/source/app_src/include/msg_ids.h", "restore_pages": "project/specs/ui-lvgl/pages", "pages_dir": "project/specs/ui-lvgl/pages"}'
outputs: '{"freshness_snapshot": "project/traceability/invocations/ui-lvgl/freshness.json", "gate_snapshot": "project/traceability/invocations/ui-lvgl/gate.json", "ui_lvgl_dir": "project/specs/ui-lvgl", "clarify_dir": "project/inputs/clarify/ui_lvgl_bind", "apply_log": "project/traceability/invocations/ui-lvgl/dynamic-apply.json", "caps": "project/specs/ui-lvgl", "runtime_dir": "project/traceability/invocations/ui-lvgl"}'
disable-model-invocation: true
metadata:
  opencode/autoinvoke: false
---

# SWE.3 UI↔UE 绑定契约编排命令（ui_lvgl_bind）

> **定位**：编排薄壳。把九项前置门禁/触发源提取/控件匹配/澄清卡投递/Designer 能力探测与动态化/接口绑定全部下放给各 step cell（运行件随策略自包含），自身只负责流程契约 + 停步判定。追溯链：sw-srs-{spec_id}.md + id-map-{spec_id}.json + signal-binding.json + sw-contract-registry-{spec_id}.json + msg_ids.h → ui-trigger-map-{spec_id}.json →（澄清卡回填）→ designer-caps-{spec_id}.json + Designer 动态控件 → ui-ue-mapping-<page>.md(v2) + registry-diff-{spec_id}.md + page-switch-matrix-{spec_id}.md。三子问题分工：Q1「哪些触发源」= 确定性脚本（零 AI 自由度）；Q2「驱动哪个控件」= 三路证据匹配 + 低置信出澄清卡（本命令唯一大的 AI 自由度）；Q3「绑到哪个接口」= 确定性匹配 registry 与 msg_ids.h（仅 pending 归类）。对照表 v2 以 advisory 参考材料挂入 swe-coding-plan phase-1 prepare 的 params 切片（首期不改 gate_coding_plan.py 硬门——下游命令收口，见迁移报告遗留项）。

## 会话台账（命令级）

命令开头建统一运行态目录并确认**本次 run**（当前 run = runs/ 下字典序最新目录；最新档已有遥测（跑过）或不存在 → 开新档，否则沿用刚建的空档——与 inject --reset 同一新鲜规则，防两写者顺序歧义）：

```bash
RUNS="project/traceability/ui-lvgl/runs"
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

1. **启动**：`python3 project/traceability/mounts/scripts/inject.py --stage ui-lvgl --reset` → 返回 **Step 0** 正文。
   ⚠ 首次运行 / 刚 `pack_clear` 后：`project/traceability/mounts/scripts/inject.py`（工作区根相对）尚不存在（类型根是脚本首次运行时才挂的）——改跑**本 skill 自己目录**下的同名文件一次（`.claude/skills/yxspec-ui-lvgl/scripts/exec-inject/inject.py` 或 `.agents/skills/...`），之后按上式调用。
2. **执行**：只读当前一步正文（每步详情在该步 SKILL 内，本 driver 不展开）；首判输入就绪 → 跑本步逻辑 → 末判产物落盘，未落盘停步重做。
3. **下一步**：`python3 project/traceability/mounts/scripts/inject.py --stage ui-lvgl --next` → 按 flow 拓扑序发下一步；末步后给 `=== DONE ===`。
4. **判定节点**：正文以「设计内跳转 `<目标步名>`」表达意图（不写命令行）→ 统一跑 `python3 project/traceability/mounts/scripts/inject.py --stage ui-lvgl --goto <目标步名>`。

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
RID="$(basename "$(ls -1d project/traceability/ui-lvgl/runs/RUN-* 2>/dev/null | sort | tail -1)")"
python3 project/traceability/mounts/scripts/ledger-report.py --trace project/traceability/ui-lvgl/runs/$RID/trace.jsonl \
  --metrics project/traceability/ui-lvgl/runs/$RID/metrics.jsonl \
  --out project/traceability/ui-lvgl/runs/$RID/run-report.md
```

跑完向用户复述两行：**最慢节点** + **优化候选**。


**close（命令收口）** —— 全部 step `=== DONE ===` 后提交本命令产物（**不 push**），并记完成行。提交范围 = `project/inputs/clarify/ui_lvgl_bind project/specs/ui-lvgl project/traceability/invocations/ui-lvgl`（渲染期按各步 io.outputs 派生）；**只 add 清单路径，禁止无路径 `git add -A`**（会扫入源码/无关变更）：

```bash
RUN_ID="$(basename "$(ls -1d project/traceability/ui-lvgl/runs/RUN-* 2>/dev/null | sort | tail -1)" 2>/dev/null || echo unknown)"
EXIT_PATHS="project/inputs/clarify/ui_lvgl_bind project/specs/ui-lvgl project/traceability/invocations/ui-lvgl"
if [ -n "$EXIT_PATHS" ]; then
  git add -A $EXIT_PATHS
  git commit -m "run(ui-lvgl): <命令标题> — 完成（<关键统计，无则省略>）" \
    || echo "（产物无变更，收口跳过提交）"
else
  echo "（产物清单为空——跳过提交只记台账）"
fi
TR="project/traceability/ui-lvgl/master.md"
printf '| %s | %s | milestone | 命令收口：产物已提交 | <提交哈希或“无变更”> |\n' "$RUN_ID" "$(date +'%F %T')" >> "$TR"
```

任一步未 DONE 不得收口；snapshot 已先提交过各步产物，此处无变更属正常。


## 下一步建议

- 若 specs/ui-lvgl/ui-trigger-map-*.json + ui-ue-mapping-*.md 落盘且 review ui_lvgl_bind verdict ∈ {approved, conditional} → 建议执行 `/yxspec:swe-coding-plan`

- **不自动进入下一阶段**（流程路由由人工裁决或按命令编排出边条件执行；无下一步则完成即止）

**与其它命令的关系（命令编排图）**

| 方向 | 命令 | 路由条件 |
|---|---|---|
| 下游 | /yxspec:swe-coding-plan | specs/ui-lvgl/ui-trigger-map-*.json + ui-ue-mapping-*.md 落盘且 review ui_lvgl_bind verdict ∈ {approved, conditional} |
| 上游 | /yxspec:swe-arch-if | 采用 UI↔LVGL 触发绑定支线（next 权威映射表序 8a，直接承接 swe_arch_if） |
