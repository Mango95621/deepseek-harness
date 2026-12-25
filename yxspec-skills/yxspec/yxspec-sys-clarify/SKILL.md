---
name: 'yxspec-sys-clarify'
description: 'BASELINE-BINDING 生成 → 盲派发 worker 生成覆盖 SYS.2 / SYS.3 / IFACE 三阶段视图的 CLQ 澄清矩阵 → 分发等答（半停止）→ 导入作答 → 决策值写回 PRD 与 CLQ 索引，主 agent 一次一步派发。'
principle: '第一原则：① 参考材料一次性 consolidated 进 Binding——下游（澄清 worker / SYS.2 / SYS.3 / HWE·SWE）只读 Binding，不重复解析原始文件；② 门控先行——每步执行前以上游产物落盘为准，禁止跳过门控、禁止在未完成上游阶段时执行下游阶段，上游变更后下游产物标记 stale；③ 数值来源锚定门（≥80%）与 worker 4 项自检由确定性脚本裁决，不得合成成功；④ 生成段产物落盘即停等作答，回收段幂等重入，48h 超时按 [CLQ-PENDING] 退避继续，禁止臆造答案；⑤ 编排器不硬编码业务 ID 真值（仅允许示例），本轮实例化值一律取自 workspace 实际产物；⑥ 临时文件（worker 渲染产物、probe 结果）一律落 project/ 内运行态三分区（inputs/traceability/runtime），禁止 /tmp/*；⑦ Bash 中执行多行 Python 禁止 heredoc 内嵌——写 scripts/_tmp_*.py 再执行并清理。编排薄壳：主 agent 盲执行、一次一步；每步以落盘产物为唯一完成依据，不确定即停。'
inputs: '{"prd": "project/specs/prd", "binding": "project/inputs/extracted/sys/sys-baseline-binding.md"}'
outputs: '{"binding": "project/inputs/extracted/sys/sys-baseline-binding.md", "matrix_dir": "project/inputs/clarify/clq_sys", "answered_matrix": "project/inputs/clarify/clq_sys", "clq_index_md": "project/inputs/clarify/clq_sys/clq-index.md", "prd_written": "project/specs/prd"}'
disable-model-invocation: true
metadata:
  opencode/autoinvoke: false
---

# SYS.1 系统澄清矩阵命令（半停止编排）

> **定位**：编排薄壳。把 Binding 五类提取 / 空白识别与阶段标签分配 / 作答导入 / PRD 写回与索引全部下放给各 step cell（worker role prompt 随策略 assets 自包含，LD-027 盲派发：渲染产物落盘 + prompt_sha256 交付，渲染全文不进主 agent 上下文）；断点续传 = 节点幂等，48h 判定沉策略 rc 语义，命令级收口归 master **close（命令收口）** —— 全部 step `=== DONE ===` 后提交本命令产物（**不 push**），并记完成行。提交范围 = `project/inputs/clarify/clq_sys project/inputs/extracted/sys/sys-baseline-binding.md project/specs/prd`（渲染期按各步 io.outputs 派生）；**只 add 清单路径，禁止无路径 `git add -A`**（会扫入源码/无关变更）：

```bash
RUN_ID="$(basename "$(ls -1d project/traceability/sys-clarify/runs/RUN-* 2>/dev/null | sort | tail -1)" 2>/dev/null || echo unknown)"
EXIT_PATHS="project/inputs/clarify/clq_sys project/inputs/extracted/sys/sys-baseline-binding.md project/specs/prd"
if [ -n "$EXIT_PATHS" ]; then
  git add -A $EXIT_PATHS
  git commit -m "run(sys-clarify): <命令标题> — 完成（<关键统计，无则省略>）" \
    || echo "（产物无变更，收口跳过提交）"
else
  echo "（产物清单为空——跳过提交只记台账）"
fi
TR="project/traceability/sys-clarify/master.md"
printf '| %s | %s | milestone | 命令收口：产物已提交 | <提交哈希或“无变更”> |\n' "$RUN_ID" "$(date +'%F %T')" >> "$TR"
```

任一步未 DONE 不得收口；snapshot 已先提交过各步产物，此处无变更属正常。
，路由归命令编排图。Binding（project/inputs/extracted/sys/sys-baseline-binding.md）是下游共享输入，io 契约路径与旧文逐字一致。

## 会话台账（命令级）

命令开头建统一运行态目录并确认**本次 run**（当前 run = runs/ 下字典序最新目录；最新档已有遥测（跑过）或不存在 → 开新档，否则沿用刚建的空档——与 inject --reset 同一新鲜规则，防两写者顺序歧义）：

```bash
RUNS="project/traceability/sys-clarify/runs"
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

1. **启动**：`python3 project/traceability/mounts/scripts/inject.py --stage sys-clarify --reset` → 返回 **Step 0** 正文。
   ⚠ 首次运行 / 刚 `pack_clear` 后：`project/traceability/mounts/scripts/inject.py`（工作区根相对）尚不存在（类型根是脚本首次运行时才挂的）——改跑**本 skill 自己目录**下的同名文件一次（`.claude/skills/yxspec-sys-clarify/scripts/exec-inject/inject.py` 或 `.agents/skills/...`），之后按上式调用。
2. **执行**：只读当前一步正文（每步详情在该步 SKILL 内，本 driver 不展开）；首判输入就绪 → 跑本步逻辑 → 末判产物落盘，未落盘停步重做。
3. **下一步**：`python3 project/traceability/mounts/scripts/inject.py --stage sys-clarify --next` → 按 flow 拓扑序发下一步；末步后给 `=== DONE ===`。
4. **判定节点**：正文以「设计内跳转 `<目标步名>`」表达意图（不写命令行）→ 统一跑 `python3 project/traceability/mounts/scripts/inject.py --stage sys-clarify --goto <目标步名>`。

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
RID="$(basename "$(ls -1d project/traceability/sys-clarify/runs/RUN-* 2>/dev/null | sort | tail -1)")"
python3 project/traceability/mounts/scripts/ledger-report.py --trace project/traceability/sys-clarify/runs/$RID/trace.jsonl \
  --metrics project/traceability/sys-clarify/runs/$RID/metrics.jsonl \
  --out project/traceability/sys-clarify/runs/$RID/run-report.md
```

跑完向用户复述两行：**最慢节点** + **优化候选**。


**close（命令收口）** —— 全部 step `=== DONE ===` 后提交本命令产物（**不 push**），并记完成行。提交范围 = `project/inputs/clarify/clq_sys project/inputs/extracted/sys/sys-baseline-binding.md project/specs/prd`（渲染期按各步 io.outputs 派生）；**只 add 清单路径，禁止无路径 `git add -A`**（会扫入源码/无关变更）：

```bash
RUN_ID="$(basename "$(ls -1d project/traceability/sys-clarify/runs/RUN-* 2>/dev/null | sort | tail -1)" 2>/dev/null || echo unknown)"
EXIT_PATHS="project/inputs/clarify/clq_sys project/inputs/extracted/sys/sys-baseline-binding.md project/specs/prd"
if [ -n "$EXIT_PATHS" ]; then
  git add -A $EXIT_PATHS
  git commit -m "run(sys-clarify): <命令标题> — 完成（<关键统计，无则省略>）" \
    || echo "（产物无变更，收口跳过提交）"
else
  echo "（产物清单为空——跳过提交只记台账）"
fi
TR="project/traceability/sys-clarify/master.md"
printf '| %s | %s | milestone | 命令收口：产物已提交 | <提交哈希或“无变更”> |\n' "$RUN_ID" "$(date +'%F %T')" >> "$TR"
```

任一步未 DONE 不得收口；snapshot 已先提交过各步产物，此处无变更属正常。


## 下一步建议

- 若 clq-sys-matrix 全部 answered 或 48h 退避生效（[CLQ-PENDING] 质量门 YELLOW）且 prd-writeback 完成 → 建议执行 `/yxspec:sys-analysis`

- **不自动进入下一阶段**（流程路由由人工裁决或按命令编排出边条件执行；无下一步则完成即止）

**与其它命令的关系（命令编排图）**

| 方向 | 命令 | 路由条件 |
|---|---|---|
| 下游 | /yxspec:sys-analysis | clq-sys-matrix 全部 answered 或 48h 退避生效（[CLQ-PENDING] 质量门 YELLOW）且 prd-writeback 完成 |
| 上游 | /yxspec:prd-analysis | review-report-prd-{spec_id} final_verdict=passed 且 PRD 存在空白项待澄清 |
