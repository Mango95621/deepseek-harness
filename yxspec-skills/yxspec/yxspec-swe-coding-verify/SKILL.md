---
name: 'yxspec-swe-coding-verify'
description: 'SWE.4 设备级编码验证（仅由用户显式调用）：验证计划（VP 矩阵 + C4 握手规约滑窗生成）/编译 G0/烧录/日志判定 G1 G2 C4 S1（可选 M1 mqtt M2 rs485）/失败修复循环（≤8 轮 + 收官确认门）/报告收尾，主 agent 一次一步派发。'
principle: '编排薄壳：主 agent 盲执行、一次一步；每步以落盘产物 + 策略 rc 为唯一完成依据（所有 Bash 以仓根为 cwd，批次目录经 coding_batch 反查）。判定权威分层（源 Authority）：规范 = references/rules/ 与 role prompt 原文；实例 = 参数/批次 INDEX 模块状态；裁决 = 各脚本退出码与 gate JSON；同层冲突无法机械消解时返回 NEEDS_CONTEXT 上报，不猜。测试不通过 = 代码问题：Assert/复位硬门命中即全部 ❌，禁止以环境受限放过失败 VP；firmware_stale 一经置位连锁门控 report 禁 mark-verified；all_passed ≠ 设备级通过，收官门强制重编重烧重验；M1 --mqtt-imei / M2 --rs485-port 缺失必须停下问用户（真机 HIL 禁默认）。'
inputs: '{"index": "project/tasks/coding-plan-index.md", "verify_plan": "project/tasks", "build_result": "project/tasks", "sequence_dir": "project/tasks", "run_state": "project/tasks", "failures": "project/tasks"}'
outputs: '{"verify_plan": "project/tasks", "sequence_dir": "project/tasks", "build_result": "project/tasks", "run_state": "project/tasks", "g1_result": "project/tasks", "g2_result": "project/tasks", "c4_results": "project/tasks", "s1_result": "project/tasks", "round_results": "project/tasks", "final_build": "project/tasks", "report": "project/tasks"}'
disable-model-invocation: true
metadata:
  opencode/autoinvoke: false
---

# SWE.4 编码验证编排命令（嵌入式 HIL）

> **定位**：编排薄壳。把 gate 校验/VP 矩阵生成/C4 规约抽取/编译/烧录/日志判定/根因分类/修复循环/收尾报告全部下放给各 step cell（三判定规则随 log-verify 策略 references/rules/ 自包含，worker role prompt 原文随派发 cell templates/prompts/），自身只负责流程契约 + 滑窗调度 + 回边路由 + 人工确认点停步。追溯链：coding-plan-index.md → coding-verify-plan.md → sequence/*_handshake.json → *_result.json + s1_stability.json → run_state.json → coding-verify-report.md。

## 会话台账（命令级）

命令开头建统一运行态目录并确认**本次 run**（当前 run = runs/ 下字典序最新目录；最新档已有遥测（跑过）或不存在 → 开新档，否则沿用刚建的空档——与 inject --reset 同一新鲜规则，防两写者顺序歧义）：

```bash
RUNS="project/traceability/swe-coding-verify/runs"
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

1. **启动**：`python3 project/traceability/mounts/scripts/inject.py --stage swe-coding-verify --reset` → 返回 **Step 0** 正文。
   ⚠ 首次运行 / 刚 `pack_clear` 后：`project/traceability/mounts/scripts/inject.py`（工作区根相对）尚不存在（类型根是脚本首次运行时才挂的）——改跑**本 skill 自己目录**下的同名文件一次（`.claude/skills/yxspec-swe-coding-verify/scripts/exec-inject/inject.py` 或 `.agents/skills/...`），之后按上式调用。
2. **执行**：只读当前一步正文（每步详情在该步 SKILL 内，本 driver 不展开）；首判输入就绪 → 跑本步逻辑 → 末判产物落盘，未落盘停步重做。
3. **下一步**：`python3 project/traceability/mounts/scripts/inject.py --stage swe-coding-verify --next` → 按 flow 拓扑序发下一步；末步后给 `=== DONE ===`。
4. **判定节点**：正文以「设计内跳转 `<目标步名>`」表达意图（不写命令行）→ 统一跑 `python3 project/traceability/mounts/scripts/inject.py --stage swe-coding-verify --goto <目标步名>`。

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
RID="$(basename "$(ls -1d project/traceability/swe-coding-verify/runs/RUN-* 2>/dev/null | sort | tail -1)")"
python3 project/traceability/mounts/scripts/ledger-report.py --trace project/traceability/swe-coding-verify/runs/$RID/trace.jsonl \
  --metrics project/traceability/swe-coding-verify/runs/$RID/metrics.jsonl \
  --out project/traceability/swe-coding-verify/runs/$RID/run-report.md
```

跑完向用户复述两行：**最慢节点** + **优化候选**。


**close（命令收口）** —— 全部 step `=== DONE ===` 后提交本命令产物（**不 push**），并记完成行。提交范围 = `project/tasks`（渲染期按各步 io.outputs 派生）；**只 add 清单路径，禁止无路径 `git add -A`**（会扫入源码/无关变更）：

```bash
RUN_ID="$(basename "$(ls -1d project/traceability/swe-coding-verify/runs/RUN-* 2>/dev/null | sort | tail -1)" 2>/dev/null || echo unknown)"
EXIT_PATHS="project/tasks"
if [ -n "$EXIT_PATHS" ]; then
  git add -A $EXIT_PATHS
  git commit -m "run(swe-coding-verify): <命令标题> — 完成（<关键统计，无则省略>）" \
    || echo "（产物无变更，收口跳过提交）"
else
  echo "（产物清单为空——跳过提交只记台账）"
fi
TR="project/traceability/swe-coding-verify/master.md"
printf '| %s | %s | milestone | 命令收口：产物已提交 | <提交哈希或“无变更”> |\n' "$RUN_ID" "$(date +'%F %T')" >> "$TR"
```

任一步未 DONE 不得收口；snapshot 已先提交过各步产物，此处无变更属正常。


## 下一步建议

- 若 coding-verify-report.md mark-verified（firmware_stale 未置位） → 建议执行 `/yxspec:swe-unit-verify`

- **不自动进入下一阶段**（流程路由由人工裁决或按命令编排出边条件执行；无下一步则完成即止）

**与其它命令的关系（命令编排图）**

| 方向 | 命令 | 路由条件 |
|---|---|---|
| 下游 | /yxspec:swe-unit-verify | coding-verify-report.md mark-verified（firmware_stale 未置位） |
| 上游 | /yxspec:swe-static-verify | static-verify-index.md 本批次轮次收口（嵌入式 HIL 路线） |
