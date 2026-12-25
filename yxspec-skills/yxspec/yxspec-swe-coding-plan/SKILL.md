---
name: 'yxspec-swe-coding-plan'
description: 'SWE.4 编码计划生成：契约切片/滑窗派发 plan-worker/决议闭环/完成报告，主 agent 一次一步派发。'
principle: '用户显式调用的编排薄壳（非自动触发）：主 agent 盲执行、一次一步，每步以落盘产物 + 策略 rc 为唯一完成依据，不确定即停。门控协议（三阶段每阶段进入前必须三项全过，禁止跳过）：① 上游产物存在（各步 io.inputs 门控自代）② 无 blocking 未闭合（contract-slice ② Gate Check 读 plan_gate.json，status=block 即停）③ 上游审查已通过；上游变更后下游产物标记 stale，不得静默沿用。状态权威 = 批次内 coding-plan-index.md + plan frontmatter（经共享 plan_io）；零阻塞——no_default 未决议不停步（留给 do gate 拦），blocking_for_TASK-* 强制人工拍板；worker 只产 decision.json，plan 由脚本机械组装。'
inputs: '{"registry": "project/specs/sw-arch/<track>/sw-contract-registry-<spec_id>.json", "sw_arch": "project/specs/sw-arch/<track>/", "sw_srs": "project/specs/sw-srs/<track>/sw-srs-<spec_id>-<track>.md", "ue_reference_manual": "project/inputs/baselines/User Guide（可选，辅助参考：用户手册基线，只读，不进硬 gate；设计稿 parsed_ui_ue 为主源，仅引用设计稿未规定的事实；缺失 → UF(ue_reference_manual_missing) 零阻塞）", "implicit_swr_srs_mcu": "project/inputs/baselines/mcu-implicit-swr_srs.md（可选，存在才引用：MCU 轨软件级隐性软件需求，定义 = 正向 SW-SRS 与逆向 SRS 逐域比对产出（口径「逆向有、正向无」），模板与正向 SW-SRS 一致、与其平行独立不合并；与正向 SW-SRS 并列作为需求输入；缺失降级记 UF：implicit_swr_srs_missing）", "implicit_swr_srs_mpu": "project/inputs/baselines/mpu-implicit-swr_srs.md（可选，存在才引用：MPU 轨软件级隐性软件需求，同口径；缺失降级记 UF：implicit_swr_srs_missing）", "sw_if": "project/specs/sw-arch/<track>/sw-if", "track_map": "project/config/swe-track-map.json（存在即双轨项目，承接轨必填）", "track_current": "project/runtime/swe-coding/track_current（driver 进轨写入；缺省回退 project/runtime/swe-arch/track_current）", "source_root": "project/source/<track>/app（MPU/MCU；无轨单仓回退 project/source/app_src）", "mod_mapping": "project/inputs/extracted/swe-arch/<track>/mod-swr-mapping.json", "spec_config": "project/config/yxspec.json", "index": "project/tasks/coding-plan-index.md", "params_dir": "project/tasks", "plan_dir": "project/tasks"}'
outputs: '{"batch_dir": "project/tasks", "arch_modules": "project/tasks/.arch_modules_ref", "plan_gate": "project/tasks/plan_gate.json", "plan_dir": "project/tasks", "resolve_result": "project/tasks/resolution_auto_result.json", "resolve_remain": "project/tasks/resolution_remain.json"}'
disable-model-invocation: true
metadata:
  opencode/autoinvoke: false
---

# SWE.4 编码计划生成编排命令

> **定位**：编排薄壳。把 gate 校验/模块切片/批次定位/滑窗派发/watchdog 收口/机械组装/决议分流/UF 候选全部下放给各 step cell（worker role prompt 随策略 assets 自包含，注入制 + 盲派发），自身只负责流程契约 + sliding-window 调度 + 零阻塞推进。追溯链：sw-contract-registry → project/traceability/spawn/*.params.json → project/traceability/spawn/*.decision.json → coding-plan-mod-{nnn}.md → coding-plan-index.md。决议后不自动执行下游（下一步建议由命令编排图 advise 动态渲染）；legacy 资源保留为基线（回滚/复验依据），本命令不自动删除。
>
> **需求输入（两路并列，非合并）**：① **正向 SW-SRS** `project/specs/sw-srs/<track>/`（主体）；② **软件级隐性软件需求** `project/inputs/baselines/<track>-implicit-swr_srs.md`（存在即强制承载：每条 IMP 的承载模块取自 swe-arch 承载台账 `implicit-coverage.json`，01-contract-slice 校验台账完整、04-report 机械核对 C-IMP 覆盖，均为硬门）——定义 = 正向 SW-SRS 与逆向 SRS 逐域比对产出（判定口径「**单向：逆向有、正向无**」，即基线已实现/已交付但正向需求未言明的实现级契约），模板与正向 SW-SRS 一致、与其**平行独立不合并**，两者取并集为本轨完整软件需求集。按本次承接轨绑定取用（MCU 轨读 `mcu-implicit-swr_srs.md`、MPU 轨读 `mpu-implicit-swr_srs.md`），缺 → 记 UF(`implicit_swr_srs_missing`) 后继续，**禁止因缺失停步**。沿参数契约 `params.implicit_swr_srs_file` 透传给 plan-worker（与 `srs_file` 并列，**不覆盖** `srs_file`——后者是下游 coding-do 的单值指针）。

> **双轨（MCU/MPU）承接约定**：
> - **一次命令 = 一轨 = 一批次**。启动前 driver 先**进轨**：`mkdir -p project/runtime/swe-coding && printf '%s' "<mcu|mpu>" > project/runtime/swe-coding/track_current`（用户未指定时取 `project/runtime/swe-arch/track_current` 并向用户复述确认；两者皆无且存在 `project/config/swe-track-map.json` → 停步问轨，禁止猜）。
> - 承接轨与全部上游路径（registry / SW-ARCH / SW-SRS / SW-IF index / mapping / 隐性需求 / 工程源码根 / 编码域）由包内 `scripts/track_env.py` **单源解析**，各步 bash 块首行 `TE=$(python3 project/traceability/mounts/scripts/track_env.py) || exit $?; eval "$TE"`；禁止在步内手拼 glob。
> - 轨别随批次 INDEX 的 `arch_file` / `project_path` 固化，下游 `/yxspec-swe-coding-do` 据此反推轨。`coding_batch current-batch` 取的是**全局最新批次**——**同轨 plan → do → verify 闭环跑完再换轨**；若先后规划了两轨，do 会以运行态轨比对批次轨并在不一致时停步。
> - 跨轨 MOD-ID 同号异义（MCU MOD-001 ≠ MPU MOD-001），批次目录天然隔离；跨批次引用模块必须带轨限定。
> - plan-worker 并发窗口 = **8**（`--concurrency 8`；质量由 worker 自检 + collect_check schema 兜底，不靠压低并发）。

## 会话台账（命令级）

命令开头建统一运行态目录并确认**本次 run**（当前 run = runs/ 下字典序最新目录；最新档已有遥测（跑过）或不存在 → 开新档，否则沿用刚建的空档——与 inject --reset 同一新鲜规则，防两写者顺序歧义）：

```bash
RUNS="project/traceability/swe-coding-plan/runs"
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

1. **启动**：`python3 project/traceability/mounts/scripts/inject.py --stage swe-coding-plan --reset` → 返回 **Step 0** 正文。
   ⚠ 首次运行 / 刚 `pack_clear` 后：`project/traceability/mounts/scripts/inject.py`（工作区根相对）尚不存在（类型根是脚本首次运行时才挂的）——改跑**本 skill 自己目录**下的同名文件一次（`.claude/skills/yxspec-swe-coding-plan/scripts/inject.py` 或 `.agents/skills/yxspec-swe-coding-plan/scripts/inject.py`；旧写法 `scripts/exec-inject/` 子目录平铺后不存在），之后按上式调用。
2. **执行**：只读当前一步正文（每步详情在该步 SKILL 内，本 driver 不展开）；首判输入就绪 → 跑本步逻辑 → 末判产物落盘，未落盘停步重做。
3. **下一步**：`python3 project/traceability/mounts/scripts/inject.py --stage swe-coding-plan --next` → 按 flow 拓扑序发下一步；末步后给 `=== DONE ===`。
4. **判定节点**：正文以「设计内跳转 `<目标步名>`」表达意图（不写命令行）→ 统一跑 `python3 project/traceability/mounts/scripts/inject.py --stage swe-coding-plan --goto <目标步名>`。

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
RID="$(basename "$(ls -1d project/traceability/swe-coding-plan/runs/RUN-* 2>/dev/null | sort | tail -1)")"
python3 project/traceability/mounts/scripts/ledger-report.py --trace project/traceability/swe-coding-plan/runs/$RID/trace.jsonl \
  --metrics project/traceability/swe-coding-plan/runs/$RID/metrics.jsonl \
  --out project/traceability/swe-coding-plan/runs/$RID/run-report.md
```

跑完向用户复述两行：**最慢节点** + **优化候选**。


**close（命令收口）** —— 全部 step `=== DONE ===` 后提交本命令产物（**不 push**），并记完成行。提交范围 = `project/tasks`（渲染期按各步 io.outputs 派生）；**只 add 清单路径，禁止无路径 `git add -A`**（会扫入源码/无关变更）：

```bash
RUN_ID="$(basename "$(ls -1d project/traceability/swe-coding-plan/runs/RUN-* 2>/dev/null | sort | tail -1)" 2>/dev/null || echo unknown)"
EXIT_PATHS="project/tasks"
if [ -n "$EXIT_PATHS" ]; then
  git add -A $EXIT_PATHS
  git commit -m "run(swe-coding-plan): <命令标题> — 完成（<关键统计，无则省略>）" \
    || echo "（产物无变更，收口跳过提交）"
else
  echo "（产物清单为空——跳过提交只记台账）"
fi
TR="project/traceability/swe-coding-plan/master.md"
printf '| %s | %s | milestone | 命令收口：产物已提交 | <提交哈希或“无变更”> |\n' "$RUN_ID" "$(date +'%F %T')" >> "$TR"
```

任一步未 DONE 不得收口；snapshot 已先提交过各步产物，此处无变更属正常。


## 下一步建议

- 若 coding-plan-index.md 全模块 planned 且 review-swe_coding_plan verdict ∈ {approved, conditional} → 建议执行 `/yxspec:swe-coding-do`

- **不自动进入下一阶段**（流程路由由人工裁决或按命令编排出边条件执行；无下一步则完成即止）

**与其它命令的关系（命令编排图）**

| 方向 | 命令 | 路由条件 |
|---|---|---|
| 下游 | /yxspec:swe-coding-do | coding-plan-index.md 全模块 planned 且 review-swe_coding_plan verdict ∈ {approved, conditional} |
| 上游 | /yxspec:ui-lvgl | specs/ui-lvgl/ui-trigger-map-*.json + ui-ue-mapping-*.md 落盘且 review ui_lvgl_bind verdict ∈ {approved, conditional} |
