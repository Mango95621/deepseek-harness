---
name: 'yxspec-swe-coding-do'
description: 'SWE.4 编码执行：接口冻结（stub 骨架 + module_id 宏 + 装配序）/滑窗派发 coding-worker 编码（含 rebake + 二波补码各一轮）/编译验证 + 修复循环（≤3 轮）+ 最终报告，主 agent 一次一步派发。'
principle: '编排薄壳：主 agent 盲执行、一次一步；每步以落盘产物 + 策略 rc 为唯一完成依据。零阻塞总则：门槛（输入物存在性 + planned>0 + submodule）是唯一阻塞点，通过后一切问题（registry 漂移/freeze 失败/toolchain/review-gate 拦截/worker 超时）降级为单模块 blocked/failed 隔离 + UF 候选事后闭环，不中断不等用户。模块状态权威 = INDEX modules[]（写经宿主 transition）；子模块内提交不更新主仓指针。'
inputs: '{"index": "project/tasks/coding-plan-index.md", "registry": "project/specs/sw-arch/<track>/sw-contract-registry-<spec_id>.json", "track": "批次 INDEX frontmatter arch_file / project_path 反推（运行态 project/runtime/swe-coding/track_current 仅作一致性比对）", "source_root": "INDEX project_path（ project/source/<track>/app；C 工程 project/source/app_src）", "freeze_result": "project/tasks/freeze_result.json", "results_dir": "project/tasks"}'
outputs: '{"do_gate": "project/tasks/do_gate.json", "freeze_result": "project/tasks/freeze_result.json", "results_dir": "project/tasks", "build_result": "project/tasks/build_result.json", "final_report": "project/tasks"}'
disable-model-invocation: true
metadata:
  opencode/autoinvoke: false
---

# SWE.4 编码执行编排命令（freeze/spawn/build）

> **定位**：编排薄壳。把 gate 校验/接口冻结/自愈重建/滑窗派发/共享文件互斥/收口状态机/重试波次/编译修复循环/最终报告全部下放给各 step cell（worker prompt 与收口/重试规则随策略 assets 自包含），自身只负责流程契约 + 滑窗调度 + 零阻塞推进。追溯链：coding-plan-index.md → freeze_result.json → coding-result-MOD-*.md → build_result.json → 最终报告。

> **双轨（MCU/MPU）承接约定**：
> - **轨与路径以批次为权威**：`coding_batch current-batch` 定位批次后，各步序幕 `TE=$(python3 project/traceability/mounts/scripts/track_env.py --index "$INDEX") || exit $?; eval "$TE"` 从 INDEX（coding-plan 步 01 ⑧ 固化的 `arch_file` / `project_path`）反推轨、工程源码根、编码域与编译路由；运行态 `project/runtime/swe-coding/track_current` 与批次轨不一致即停步（current-batch 取全局最新批次——**同轨 plan → do → verify 闭环后再换轨**）。
> - **接口冻结按编码域分流**：freeze-interfaces 的 stub 模板与装配锚点是 C 模块框架口径，仅 `CODE_DOMAIN=c-basic`（C 工程）执行； cpp-mpu / c-mcu 轨落 `skipped` 结果，接口由 coding-worker 按 编码规则 §0 域文档直接落码、装配走 plan 的 M-X13「集成装配」task。
> - **编译按轨路由**：MPU 轨 `build_check.py --platform mpu`（不传会默认锚定 c-platform）；MCU 轨 `build_mcu_check.py` → 宿主 `编译验证技能` 远程 Keil，结果规整为同构 JSON 进同一修复循环。
> - **子模块就绪门只看本批次工程路径**：无关子模块（如 `project/source/mpu/sdk`）未检出不拦本轨。
> - coding-worker 并发窗口 = **8**（③ 主派发 / ⑥ rebake / ⑦ 二波补码）；fix-worker 并发沿宿主 coding-fix-loop 口径。

## 会话台账（命令级）

命令开头建统一运行态目录并确认**本次 run**（当前 run = runs/ 下字典序最新目录；最新档已有遥测（跑过）或不存在 → 开新档，否则沿用刚建的空档——与 inject --reset 同一新鲜规则，防两写者顺序歧义）：

```bash
RUNS="project/traceability/swe-coding-do/runs"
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

1. **启动**：`python3 project/traceability/mounts/scripts/inject.py --stage swe-coding-do --reset` → 返回 **Step 0** 正文。
   ⚠ 首次运行 / 刚 `pack_clear` 后：`project/traceability/mounts/scripts/inject.py`（工作区根相对）尚不存在（类型根是脚本首次运行时才挂的）——改跑**本 skill 自己目录**下的同名文件一次（`.claude/skills/yxspec-swe-coding-do/scripts/inject.py` 或 `.agents/skills/yxspec-swe-coding-do/scripts/inject.py`；旧写法 `scripts/exec-inject/` 子目录平铺后不存在），之后按上式调用。
2. **执行**：只读当前一步正文（每步详情在该步 SKILL 内，本 driver 不展开）；首判输入就绪 → 跑本步逻辑 → 末判产物落盘，未落盘停步重做。
3. **下一步**：`python3 project/traceability/mounts/scripts/inject.py --stage swe-coding-do --next` → 按 flow 拓扑序发下一步；末步后给 `=== DONE ===`。
4. **判定节点**：正文以「设计内跳转 `<目标步名>`」表达意图（不写命令行）→ 统一跑 `python3 project/traceability/mounts/scripts/inject.py --stage swe-coding-do --goto <目标步名>`。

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
RID="$(basename "$(ls -1d project/traceability/swe-coding-do/runs/RUN-* 2>/dev/null | sort | tail -1)")"
python3 project/traceability/mounts/scripts/ledger-report.py --trace project/traceability/swe-coding-do/runs/$RID/trace.jsonl \
  --metrics project/traceability/swe-coding-do/runs/$RID/metrics.jsonl \
  --out project/traceability/swe-coding-do/runs/$RID/run-report.md
```

跑完向用户复述两行：**最慢节点** + **优化候选**。


**close（命令收口）** —— 全部 step `=== DONE ===` 后提交本命令产物（**不 push**），并记完成行。提交范围 = `project/tasks`（渲染期按各步 io.outputs 派生）；**只 add 清单路径，禁止无路径 `git add -A`**（会扫入源码/无关变更）：

```bash
RUN_ID="$(basename "$(ls -1d project/traceability/swe-coding-do/runs/RUN-* 2>/dev/null | sort | tail -1)" 2>/dev/null || echo unknown)"
EXIT_PATHS="project/tasks"
if [ -n "$EXIT_PATHS" ]; then
  git add -A $EXIT_PATHS
  git commit -m "run(swe-coding-do): <命令标题> — 完成（<关键统计，无则省略>）" \
    || echo "（产物无变更，收口跳过提交）"
else
  echo "（产物清单为空——跳过提交只记台账）"
fi
TR="project/traceability/swe-coding-do/master.md"
printf '| %s | %s | milestone | 命令收口：产物已提交 | <提交哈希或“无变更”> |\n' "$RUN_ID" "$(date +'%F %T')" >> "$TR"
```

任一步未 DONE 不得收口；snapshot 已先提交过各步产物，此处无变更属正常。


## 下一步建议

- 若 build_result.json passed（全部模块 done/verified） → 建议执行 `/yxspec:swe-static-verify`

- **不自动进入下一阶段**（流程路由由人工裁决或按命令编排出边条件执行；无下一步则完成即止）

**与其它命令的关系（命令编排图）**

| 方向 | 命令 | 路由条件 |
|---|---|---|
| 下游 | /yxspec:swe-static-verify | build_result.json passed（全部模块 done/verified） |
| 上游 | /yxspec:swe-coding-plan | coding-plan-index.md 全模块 planned 且 review-swe_coding_plan verdict ∈ {approved, conditional} |
| 上游 | /yxspec:mbd-dev | check_mbd_ready 放行（mbd_gate 每门 rc=0、三阶段产物就绪、追溯链闭合；MBD 路线的 build 汇合点） |
