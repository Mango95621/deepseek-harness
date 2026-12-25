---
name: 'yxspec-ui-autotune'
description: 'UI 位置自动调优（仅由用户显式调用）：渲染目标屏 → 检测实际位置（像素亮区质心 / LVGL dump 权威坐标）→ 逐元素偏差报告（SHIFTED/MISSING/MISMATCH/DUP）→ 出补丁或 --apply 门控改码 + 重编译重检测收敛，主 agent 一次一步派发。配套规格通道：UE 位置笔记导出 spec / 手写 spec 校验规范化 / 截图反推候选位置 / .c 坐标宏提取 fix-map 候选。引擎（包内确定性脚本）是唯一权威，本命令是其薄封装。'
principle: '第一原则：① 引擎唯一权威——测量（检测/偏差/补丁）与规格 schema、适配器契约全部以 `references/autotune-engine.md` + `scripts/engine/` 脚本为准，本命令只按参数调引擎并展示结论，不复述、不重造引擎逻辑；② 门控改码——`--fix --apply` 必给 `--iters` 上限，收敛即停；改码范围只限 fix-map 登记文件的坐标行，改前记 git 基线、改后以 `git diff --name-only` 审计夹带；③ 零臆造——fix-map 元素→宏映射缺失即登记待确认候选，不自动臆造映射；④ 精度通道诚实——`auto` 有 dump 走 lvgl（权威坐标，驱动修复），像素通道文本元素质心受字号偏移，仅作存在性/粗位置验证；⑤ 不静默降级——适配器缺失/通道能力不足直接停步报错，不带病出结论。编排薄壳：主 agent 盲执行、一次一步；每步以落盘产物 + run.py rc 为唯一完成依据，不确定即停。运行态三分区：流程产物落 `project/inputs/ui-autotune/`、遥测落 `project/traceability/ui-autotune/`、留痕与游标落 `project/traceability/invocations/ui-autotune/`——除 fix-map 登记文件的坐标行改码外，禁止 project/ 外路径。'
inputs: '{}'
outputs: '{"ui_autotune_dir": "project/inputs/ui-autotune", "autotune_report": "project/inputs/ui-autotune/ui-autotune-report.md", "autotune_summary": "project/inputs/ui-autotune/run-summary.json", "autotune_runtime": "project/traceability/invocations/ui-autotune"}'
disable-model-invocation: true
metadata:
  opencode/autoinvoke: false
---

# UI 位置自动调优编排命令（识别 + 偏差检测 + 门控修复闭环）

> **定位**：编排薄壳（薄封装）。把规格生成/校验/截图反推、渲染检测、偏差分析、补丁生成与门控应用全部下放给两个 step cell（引擎脚本随 cell 自包含，运行期零 core 依赖），自身只负责流程契约（顺序/产物/门控/停步语义）与命令级收口。追溯链：UE 位置笔记 / 手写 spec / 截图 → `project/inputs/ui-autotune/spec.json`（+ `fixmap.yaml`）→ 适配器渲染截图（`autotune_snapshot`）或 `[DUMP]` 日志（`autotune_dump`）→ 检测 `detected_<n>.json` → 偏差 `deviations_<n>.json/md` → 〔可选〕`patch_<n>.md` → 〔`--apply`〕fix-map 登记文件坐标改码 + `autotune_build` 重编译 → 收敛判定 → `ui-autotune-report.md` + `run-summary.json`。适配器（`autotune_snapshot` 必需，`autotune_dump` / `autotune_build` 可选）是业务仓运行时前提，本命令不代实现、缺失即停。

## 会话台账（命令级）

命令开头建统一运行态目录并确认**本次 run**（当前 run = runs/ 下字典序最新目录；最新档已有遥测（跑过）或不存在 → 开新档，否则沿用刚建的空档——与 inject --reset 同一新鲜规则，防两写者顺序歧义）：

```bash
RUNS="project/traceability/ui-autotune/runs"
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

1. **启动**：`python3 project/traceability/mounts/scripts/inject.py --stage ui-autotune --reset` → 返回 **Step 0** 正文。
   ⚠ 首次运行 / 刚 `pack_clear` 后：`project/traceability/mounts/scripts/inject.py`（工作区根相对）尚不存在（类型根是脚本首次运行时才挂的）——改跑**本 skill 自己目录**下的同名文件一次（`.claude/skills/yxspec-ui-autotune/scripts/exec-inject/inject.py` 或 `.agents/skills/...`），之后按上式调用。
2. **执行**：只读当前一步正文（每步详情在该步 SKILL 内，本 driver 不展开）；首判输入就绪 → 跑本步逻辑 → 末判产物落盘，未落盘停步重做。
3. **下一步**：`python3 project/traceability/mounts/scripts/inject.py --stage ui-autotune --next` → 按 flow 拓扑序发下一步；末步后给 `=== DONE ===`。
4. **判定节点**：正文以「设计内跳转 `<目标步名>`」表达意图（不写命令行）→ 统一跑 `python3 project/traceability/mounts/scripts/inject.py --stage ui-autotune --goto <目标步名>`。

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
RID="$(basename "$(ls -1d project/traceability/ui-autotune/runs/RUN-* 2>/dev/null | sort | tail -1)")"
python3 project/traceability/mounts/scripts/ledger-report.py --trace project/traceability/ui-autotune/runs/$RID/trace.jsonl \
  --metrics project/traceability/ui-autotune/runs/$RID/metrics.jsonl \
  --out project/traceability/ui-autotune/runs/$RID/run-report.md
```

跑完向用户复述两行：**最慢节点** + **优化候选**。


**close（命令收口）** —— 全部 step `=== DONE ===` 后提交本命令产物（**不 push**），并记完成行。提交范围 = `project/inputs/ui-autotune project/traceability/invocations/ui-autotune`（渲染期按各步 io.outputs 派生）；**只 add 清单路径，禁止无路径 `git add -A`**（会扫入源码/无关变更）：

```bash
RUN_ID="$(basename "$(ls -1d project/traceability/ui-autotune/runs/RUN-* 2>/dev/null | sort | tail -1)" 2>/dev/null || echo unknown)"
EXIT_PATHS="project/inputs/ui-autotune project/traceability/invocations/ui-autotune"
if [ -n "$EXIT_PATHS" ]; then
  git add -A $EXIT_PATHS
  git commit -m "run(ui-autotune): <命令标题> — 完成（<关键统计，无则省略>）" \
    || echo "（产物无变更，收口跳过提交）"
else
  echo "（产物清单为空——跳过提交只记台账）"
fi
TR="project/traceability/ui-autotune/master.md"
printf '| %s | %s | milestone | 命令收口：产物已提交 | <提交哈希或“无变更”> |\n' "$RUN_ID" "$(date +'%F %T')" >> "$TR"
```

任一步未 DONE 不得收口；snapshot 已先提交过各步产物，此处无变更属正常。


## 下一步建议

_（命令编排图无下游出边——本命令为末端/唯一命令；完成即止）_

- **不自动进入下一阶段**（流程路由由人工裁决或按命令编排出边条件执行；无下一步则完成即止）

**与其它命令的关系（命令编排图）**

_（命令编排图中暂无与本命令相连的命令）_
