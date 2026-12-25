---
name: 'yxspec-mbd-dev'
description: 'MBD 内部受控子流程（仅由用户显式调用）：把 MBD 建模任务链 plan/model/codegen 串成可追溯子流程，作为 swe-coding-do 的受控环节（freeze 产 RTE stub → mbd-dev 生成 → build check_mbd_ready 汇合）；阶段顺序由确定性前置门禁保证，布局优化为目检旁路（结果只登记报告、不阻断）。主 agent 一次一步派发，自身不含领域规则。'
principle: '第一原则：① 薄编排——判定重入入口、按序调阶段步骤、各阶段前跑前置门禁、确认报告输出；领域规则住各步策略 cell 与随步 skill，编排层零领域规则。② 状态权威 = 产物存在性（任务书目录 / mbd_gen/<module>/ / ASW_RTE.h 与 rte_contract.json 一致 / 工作台 audit 记录）——不靠记忆、不靠台账推断。③ 零静默降级——MATLAB 会话不可用、Stateflow 原生断言、stub/mock/XML 直写降级交付、rte-signal-map 缺失，一律 fail-closed 停止并呈报用户，禁止静默回退。④ 断点续跑 = 节点幂等——已完成阶段不重跑（产物在即自跳，删该阶段产物即重跑该阶段）。⑤ 布局优化为旁路目检——fail/超时/agent 异常一律仅登记报告，不阻断、不回写 mbd_gen/。⑥ 不自动执行下一步——子流程收口后由宿主编排器决定 slice_state 置位与后续命令。'
inputs: '{"arch_modules": "project/tasks/coding-plan/plan/.arch_modules.json", "coding_index": "project/tasks/coding-plan-index.md", "rte_signal_map": "project/specs/mbd-swe/rte-signal-map.json", "sw_if_dir": "project/specs/sw-arch/sw-if"}'
outputs: '{"mbd_plan": "project/tasks/mbd-dev/plan", "rte_contract": "project/tasks/mbd-dev/.spawn/rte_contract.json", "mbd_gen": "project/source/app_src/mbd_gen", "skill_load": "project/tasks/mbd-dev/.spawn/skill-load.json", "scope_derivation": "project/tasks/mbd-dev/.spawn/scope-derivation.json", "rte_stub": "project/source/app_src/rte/ASW_RTE.h", "codegen_done": "project/tasks/mbd-dev/.spawn/codegen_done.json", "layout_root": "project/source/app_src/mbd_gen"}'
disable-model-invocation: true
metadata:
  opencode/autoinvoke: false
---

# MBD 内部受控子流程（swe-coding-do 内：建模任务书 / MATLAB MCP 建模 / 生成与追溯 / 布局优化旁路）

> **定位**：编排薄壳。把建模任务书编写与 RTE 契约聚合、MATLAB MCP 真实建模与 ERT codegen、RTE 一致与追溯闭合、布局优化派发全部下放给各 step cell（运行件随策略自包含，单源一份），自身只负责流程契约 + 停步/重试判定 + 确认报告。执行位置：本命令由 swe-coding-do 阶段 2（spawn 步骤 7.1b）对含 mbd_model slice 的模块**就地串行驱动**（主会话执行，不 spawn 普通 coding-worker、不占 C 轨并发窗口）；子流程收口后由 spawn 编排器把 slice_state.json 该模块 mbd_model slice 置 done（evidence=codegen_done.json）——本命令不自行写 slice_state。单模块独立驱动（单阶段重入）同样遵守上述收口语义。

## 会话台账（命令级）

命令开头建统一运行态目录并确认**本次 run**（当前 run = runs/ 下字典序最新目录；最新档已有遥测（跑过）或不存在 → 开新档，否则沿用刚建的空档——与 inject --reset 同一新鲜规则，防两写者顺序歧义）：

```bash
RUNS="project/traceability/mbd-dev/runs"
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

1. **启动**：`python3 project/traceability/mounts/scripts/inject.py --stage mbd-dev --reset` → 返回 **Step 0** 正文。
   ⚠ 首次运行 / 刚 `pack_clear` 后：`project/traceability/mounts/scripts/inject.py`（工作区根相对）尚不存在（类型根是脚本首次运行时才挂的）——改跑**本 skill 自己目录**下的同名文件一次（`.claude/skills/yxspec-mbd-dev/scripts/exec-inject/inject.py` 或 `.agents/skills/...`），之后按上式调用。
2. **执行**：只读当前一步正文（每步详情在该步 SKILL 内，本 driver 不展开）；首判输入就绪 → 跑本步逻辑 → 末判产物落盘，未落盘停步重做。
3. **下一步**：`python3 project/traceability/mounts/scripts/inject.py --stage mbd-dev --next` → 按 flow 拓扑序发下一步；末步后给 `=== DONE ===`。
4. **判定节点**：正文以「设计内跳转 `<目标步名>`」表达意图（不写命令行）→ 统一跑 `python3 project/traceability/mounts/scripts/inject.py --stage mbd-dev --goto <目标步名>`。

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
RID="$(basename "$(ls -1d project/traceability/mbd-dev/runs/RUN-* 2>/dev/null | sort | tail -1)")"
python3 project/traceability/mounts/scripts/ledger-report.py --trace project/traceability/mbd-dev/runs/$RID/trace.jsonl \
  --metrics project/traceability/mbd-dev/runs/$RID/metrics.jsonl \
  --out project/traceability/mbd-dev/runs/$RID/run-report.md
```

跑完向用户复述两行：**最慢节点** + **优化候选**。


**close（命令收口）** —— 全部 step `=== DONE ===` 后提交本命令产物（**不 push**），并记完成行。提交范围 = `project/source/app_src/mbd_gen project/source/app_src/rte/ASW_RTE.h project/tasks/mbd-dev/.spawn/codegen_done.json project/tasks/mbd-dev/.spawn/rte_contract.json project/tasks/mbd-dev/.spawn/scope-derivation.json project/tasks/mbd-dev/.spawn/skill-load.json project/tasks/mbd-dev/plan`（渲染期按各步 io.outputs 派生）；**只 add 清单路径，禁止无路径 `git add -A`**（会扫入源码/无关变更）：

```bash
RUN_ID="$(basename "$(ls -1d project/traceability/mbd-dev/runs/RUN-* 2>/dev/null | sort | tail -1)" 2>/dev/null || echo unknown)"
EXIT_PATHS="project/source/app_src/mbd_gen project/source/app_src/rte/ASW_RTE.h project/tasks/mbd-dev/.spawn/codegen_done.json project/tasks/mbd-dev/.spawn/rte_contract.json project/tasks/mbd-dev/.spawn/scope-derivation.json project/tasks/mbd-dev/.spawn/skill-load.json project/tasks/mbd-dev/plan"
if [ -n "$EXIT_PATHS" ]; then
  git add -A $EXIT_PATHS
  git commit -m "run(mbd-dev): <命令标题> — 完成（<关键统计，无则省略>）" \
    || echo "（产物无变更，收口跳过提交）"
else
  echo "（产物清单为空——跳过提交只记台账）"
fi
TR="project/traceability/mbd-dev/master.md"
printf '| %s | %s | milestone | 命令收口：产物已提交 | <提交哈希或“无变更”> |\n' "$RUN_ID" "$(date +'%F %T')" >> "$TR"
```

任一步未 DONE 不得收口；snapshot 已先提交过各步产物，此处无变更属正常。


## 下一步建议

- 若 check_mbd_ready 放行（mbd_gate 每门 rc=0、三阶段产物就绪、追溯链闭合；MBD 路线的 build 汇合点） → 建议执行 `/yxspec:swe-coding-do`

- **不自动进入下一阶段**（流程路由由人工裁决或按命令编排出边条件执行；无下一步则完成即止）

**与其它命令的关系（命令编排图）**

| 方向 | 命令 | 路由条件 |
|---|---|---|
| 下游 | /yxspec:swe-coding-do | check_mbd_ready 放行（mbd_gate 每门 rc=0、三阶段产物就绪、追溯链闭合；MBD 路线的 build 汇合点） |
