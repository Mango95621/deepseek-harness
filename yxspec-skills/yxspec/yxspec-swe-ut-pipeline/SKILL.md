---
name: 'yxspec-swe-ut-pipeline'
description: 'SWE.4 单元测试远端流水线：编码契约门控/模块清单确认/依赖分析与场景推导/Briefing Pack/批量创建 multica issue 并轮询回收/结果分支回收与 CMake 合并/报告与 TS-UT 汇总，主 agent 一次一步派发。'
principle: '编排薄壳：主 agent 盲执行、一次一步；每步以落盘产物 + 策略 run.py rc 为唯一完成依据。断言纪律——本命令不是 worker，不经任何本地 spawn 或旧 pipeline 重新路由：协调器只做编排、轮询、产出回收与报告，执行面全部在 multica 远端 daemon；multica MCP 不可用即 Gate 失败停步，不静默降级为本地 spawn（降级 = 换命令 swe-unit-verify）。零臆造——模块清单只认 SW-ARCH，编码契约只认 sw-mdg 实例或当前编码批次 plan/ 产物，两条路线皆无即停步。产出格式与 swe-unit-verify 完全一致（test_*.c + mod-{nnn}_trace.yml + _cmake_snippet_MOD{nnn}.txt）——两命令可互换；任一 Worker 失败只隔离该模块，不阻塞其他模块；回收判定不信任 Worker 摘要口播，先独立反检。'
inputs: '{"sw_arch": "project/specs/sw-arch", "source_dir": "project/source/app_src", "tests_dir": "project/tests", "sw_if": "project/specs/sw-arch/sw-if"}'
outputs: '{"task_queue": "project/tasks", "dep_dir": "project/inputs/extracted/swe-ut", "scenario_dir": "project/inputs/extracted/swe-ut", "brief_dir": "project/inputs/extracted/swe-ut", "tests_dir": "project/tests/unit", "trace_dir": "project/tests/reports/traceability", "reports_dir": "project/tests/reports", "specs_dir": "project/specs"}'
disable-model-invocation: true
metadata:
  opencode/autoinvoke: false
---

# SWE.4 单元测试远端流水线命令（multica MCP）

> **定位**：编排薄壳。把编码契约与模块清单门控/依赖分析/场景推导/brief 组装/远端 issue 批量派发与轮询/结果分支回收与 CMake 合并/报告生成核对全部下放给各 step cell（worker role prompt 与 issue 模板随策略 assets 自包含，注入制交付），自身只负责流程契约 + 在飞窗口调度 + 失败隔离。执行面定位：与 swe-unit-verify 同源不同面——swe-unit-verify 在本机 spawn worker（本机编译、本机覆盖率门控），本命令经 multica MCP 把 worker 派到远端 daemon（远端生成+编译+push 结果分支，协调器轮询回收）；两者产出格式完全一致、可互换使用。追溯链：SW-ARCH/SW-IF → task_sw_ut.json → dep-mod-{nnn}.json → mod-{nnn}-scenarios.md → sw-ut-brief-mod-{nnn}.md → （远端 issue）test_{module}*.c + mod-{nnn}_trace.yml + _cmake_snippet_MOD{nnn}.txt → 结果分支 cherry-pick → unit/CMakeLists.txt 合并 → sw-ut-mod-{nnn}.md → ts-ut-{spec_id}.md。宿主依赖（不随本仓交付）：multica MCP 六个原语（daemon_status/agent_list/issue_create/issue_comments/issue_rerun/issue status）——缺失即 Gate 失败停步。

## 会话台账（命令级）

命令开头建统一运行态目录并确认**本次 run**（当前 run = runs/ 下字典序最新目录；最新档已有遥测（跑过）或不存在 → 开新档，否则沿用刚建的空档——与 inject --reset 同一新鲜规则，防两写者顺序歧义）：

```bash
RUNS="project/traceability/swe-ut-pipeline/runs"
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

1. **启动**：`python3 project/traceability/mounts/scripts/inject.py --stage swe-ut-pipeline --reset` → 返回 **Step 0** 正文。
   ⚠ 首次运行 / 刚 `pack_clear` 后：`project/traceability/mounts/scripts/inject.py`（工作区根相对）尚不存在（类型根是脚本首次运行时才挂的）——改跑**本 skill 自己目录**下的同名文件一次（`.claude/skills/yxspec-swe-ut-pipeline/scripts/exec-inject/inject.py` 或 `.agents/skills/...`），之后按上式调用。
2. **执行**：只读当前一步正文（每步详情在该步 SKILL 内，本 driver 不展开）；首判输入就绪 → 跑本步逻辑 → 末判产物落盘，未落盘停步重做。
3. **下一步**：`python3 project/traceability/mounts/scripts/inject.py --stage swe-ut-pipeline --next` → 按 flow 拓扑序发下一步；末步后给 `=== DONE ===`。
4. **判定节点**：正文以「设计内跳转 `<目标步名>`」表达意图（不写命令行）→ 统一跑 `python3 project/traceability/mounts/scripts/inject.py --stage swe-ut-pipeline --goto <目标步名>`。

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
RID="$(basename "$(ls -1d project/traceability/swe-ut-pipeline/runs/RUN-* 2>/dev/null | sort | tail -1)")"
python3 project/traceability/mounts/scripts/ledger-report.py --trace project/traceability/swe-ut-pipeline/runs/$RID/trace.jsonl \
  --metrics project/traceability/swe-ut-pipeline/runs/$RID/metrics.jsonl \
  --out project/traceability/swe-ut-pipeline/runs/$RID/run-report.md
```

跑完向用户复述两行：**最慢节点** + **优化候选**。


**close（命令收口）** —— 全部 step `=== DONE ===` 后提交本命令产物（**不 push**），并记完成行。提交范围 = `project/inputs/extracted/swe-ut project/specs project/tasks project/tests/reports project/tests/unit`（渲染期按各步 io.outputs 派生）；**只 add 清单路径，禁止无路径 `git add -A`**（会扫入源码/无关变更）：

```bash
RUN_ID="$(basename "$(ls -1d project/traceability/swe-ut-pipeline/runs/RUN-* 2>/dev/null | sort | tail -1)" 2>/dev/null || echo unknown)"
EXIT_PATHS="project/inputs/extracted/swe-ut project/specs project/tasks project/tests/reports project/tests/unit"
if [ -n "$EXIT_PATHS" ]; then
  git add -A $EXIT_PATHS
  git commit -m "run(swe-ut-pipeline): <命令标题> — 完成（<关键统计，无则省略>）" \
    || echo "（产物无变更，收口跳过提交）"
else
  echo "（产物清单为空——跳过提交只记台账）"
fi
TR="project/traceability/swe-ut-pipeline/master.md"
printf '| %s | %s | milestone | 命令收口：产物已提交 | <提交哈希或“无变更”> |\n' "$RUN_ID" "$(date +'%F %T')" >> "$TR"
```

任一步未 DONE 不得收口；snapshot 已先提交过各步产物，此处无变更属正常。


## 下一步建议

_（命令编排图无下游出边——本命令为末端/唯一命令；完成即止）_

- **不自动进入下一阶段**（流程路由由人工裁决或按命令编排出边条件执行；无下一步则完成即止）

**与其它命令的关系（命令编排图）**

_（命令编排图中暂无与本命令相连的命令）_
