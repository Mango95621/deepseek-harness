---
name: 'yxspec-swe-release'
description: '应用层版本发布（仅由用户显式调用）：APP_VERSION seq+1（或 --bump upgrade 让 ver 段 +1）→ 全量编译 → 三层需求追溯发布报告 → changelog 追加 → 打 annotated tag + commit/push → 打包交付 zip → 写版本状态台账；一次调用全完成，所有 git 动作自动执行，失败自动回滚。参数：--bump <seq|upgrade>（缺省 seq）/ --no-build / --no-push / --platform <name> / --customer <name>。main agent 一次一步派发。'
principle: '编排薄壳：主 agent 盲执行、一次一步；每步以落盘产物 + 策略 run.py rc 为唯一完成依据。① 版本事实以宏为单源（reconcile 先行），gate 四项（parse 合法 / bsp_synced（**无条件要求**，口径单源见 bump-macro 策略）/ 非 main·master / 工作区 clean）全过才动宏；② 编译失败还原宏终止、不写 state 不提交；push 失败撤 tag 撤 commit 保留源码改动（不污染主仓）；③ 版本号回退不允许（回退 = 起新 upgrade）；④ 临时文件一律落仓库内 project/traceability/invocations/swe-release/，禁止 /tmp 与仓库外路径；⑤ 机制裁决不下沉为话术：同层规则无法机械消解即停步上报，不合成成功。'
inputs: '{"app_ver_if": "project/source/app_src/config/app_version.h", "version_state": "project/releases/version-state.json", "app_src": "project/source/app_src", "sw_srs": "project/specs/sw-srs", "traceability": "project/traceability", "test_reports": "project/tests/reports", "static_dir": "project/tests/static"}'
outputs: '{"bump_record": "project/traceability/invocations/swe-release/bump.json", "build_record": "project/traceability/invocations/swe-release/build.json", "release_report_dir": "project/build", "publish_record": "project/traceability/invocations/swe-release/publish.json", "release_zip": "project/build"}'
disable-model-invocation: true
metadata:
  opencode/autoinvoke: false
---

# 应用层版本发布命令

> **定位**：编排薄壳。把 gate 收敛/宏 bump/编译/三层追溯报告/changelog 与原子提交/打包/state 账本全部下放给各 step cell（version_state.py 单事实源 + release_pack.py 随策略 scripts/ops 自包含），自身只负责流程契约 + 失败回滚判定。追溯链：version-state.json → APP_VERSION 宏 → _build 产物 → release-report.md → changelog.md → app_src tag → <FULL>_<date>.zip。**链条声明**：`swe-sdk-release → swe-release → swe-release-promote`——三者人工触发、人工衔接，均不入 command-flow 图（本命令不加图内边），发布线路由建议由 `/yxspec-next` 权威映射表提供。

## 会话台账（命令级）

命令开头建统一运行态目录并确认**本次 run**（当前 run = runs/ 下字典序最新目录；最新档已有遥测（跑过）或不存在 → 开新档，否则沿用刚建的空档——与 inject --reset 同一新鲜规则，防两写者顺序歧义）：

```bash
RUNS="project/traceability/swe-release/runs"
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

1. **启动**：`python3 project/traceability/mounts/scripts/inject.py --stage swe-release --reset` → 返回 **Step 0** 正文。
   ⚠ 首次运行 / 刚 `pack_clear` 后：`project/traceability/mounts/scripts/inject.py`（工作区根相对）尚不存在（类型根是脚本首次运行时才挂的）——改跑**本 skill 自己目录**下的同名文件一次（`.claude/skills/yxspec-swe-release/scripts/exec-inject/inject.py` 或 `.agents/skills/...`），之后按上式调用。
2. **执行**：只读当前一步正文（每步详情在该步 SKILL 内，本 driver 不展开）；首判输入就绪 → 跑本步逻辑 → 末判产物落盘，未落盘停步重做。
3. **下一步**：`python3 project/traceability/mounts/scripts/inject.py --stage swe-release --next` → 按 flow 拓扑序发下一步；末步后给 `=== DONE ===`。
4. **判定节点**：正文以「设计内跳转 `<目标步名>`」表达意图（不写命令行）→ 统一跑 `python3 project/traceability/mounts/scripts/inject.py --stage swe-release --goto <目标步名>`。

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
RID="$(basename "$(ls -1d project/traceability/swe-release/runs/RUN-* 2>/dev/null | sort | tail -1)")"
python3 project/traceability/mounts/scripts/ledger-report.py --trace project/traceability/swe-release/runs/$RID/trace.jsonl \
  --metrics project/traceability/swe-release/runs/$RID/metrics.jsonl \
  --out project/traceability/swe-release/runs/$RID/run-report.md
```

跑完向用户复述两行：**最慢节点** + **优化候选**。


**close（命令收口）** —— 全部 step `=== DONE ===` 后提交本命令产物（**不 push**），并记完成行。提交范围 = `project/build project/traceability/invocations/swe-release/build.json project/traceability/invocations/swe-release/bump.json project/traceability/invocations/swe-release/publish.json`（渲染期按各步 io.outputs 派生）；**只 add 清单路径，禁止无路径 `git add -A`**（会扫入源码/无关变更）：

```bash
RUN_ID="$(basename "$(ls -1d project/traceability/swe-release/runs/RUN-* 2>/dev/null | sort | tail -1)" 2>/dev/null || echo unknown)"
EXIT_PATHS="project/build project/traceability/invocations/swe-release/build.json project/traceability/invocations/swe-release/bump.json project/traceability/invocations/swe-release/publish.json"
if [ -n "$EXIT_PATHS" ]; then
  git add -A $EXIT_PATHS
  git commit -m "run(swe-release): <命令标题> — 完成（<关键统计，无则省略>）" \
    || echo "（产物无变更，收口跳过提交）"
else
  echo "（产物清单为空——跳过提交只记台账）"
fi
TR="project/traceability/swe-release/master.md"
printf '| %s | %s | milestone | 命令收口：产物已提交 | <提交哈希或“无变更”> |\n' "$RUN_ID" "$(date +'%F %T')" >> "$TR"
```

任一步未 DONE 不得收口；snapshot 已先提交过各步产物，此处无变更属正常。


## 下一步建议

_（命令编排图无下游出边——本命令为末端/唯一命令；完成即止）_

- **不自动进入下一阶段**（流程路由由人工裁决或按命令编排出边条件执行；无下一步则完成即止）

**与其它命令的关系（命令编排图）**

_（命令编排图中暂无与本命令相连的命令）_
