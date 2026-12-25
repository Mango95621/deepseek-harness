---
name: 'yxspec-sqt-auto-test'
description: 'SYS.5 BP4-BP5 自动化测试执行：设备 profile 解析与环境注入/run_test.sh 三选择器路由（发布快照默认/live 同步/TC 原子复测）/失败用例缺陷报告批次/提交与汇总/可选修复远程刷写回归闭环/并行滑动窗口/长稳常驻采集，主 agent 一次一步派发。'
principle: '编排薄壳 + 业务仓确定性脚本代理：主 agent 盲执行、一次一步；跑测/固化/采集/预分配全部走 auto_test 子模块内脚本与 run_test.sh（路径在各策略 config，缺失即停 rc 语义），禁止 AI 替代实现测试逻辑；缺陷报告**不由本命令生成**——由下游命令 /yxspec-defect-report 全权负责（本命令只声明期望产物 io 路径、不套 DEF 模板、不做严重度分类、不做 DEF-ID 分配，也不经宿主 skill / 子进程调用该命令；命令间连接 = 编排图 + io 契约）；失败用例判定基准 = logs/<RUN_ID>/run.json 的 failed 字段（behave 整体退出码非 0 但有 run.json = 有失败用例继续，run.json 缺失 = 运行器异常硬阻塞）。设备侧门控由 auto_test features/environment.py 自负（MCP 健康检查/设备在线确认），本命令不重复。多 profile 必须经用户选择确认（单 profile 才可静默采用），禁止替用户选台架。修复闭环刷写是破坏性动作：**用户显式授权前不得执行刷写**（runner 强制 --arg authorized=1 显式通道），且仅限程序类缺陷（test_env/test_case 类不靠刷固件修复）。并行模式依赖宿主 Workflow 工具（不可用时停步提示）；同一台架同时只 1 个 behave 进程（同 DUT 并行会 power-cycle/报文交错/状态污染）。长稳常驻采集「启动≠完成」——soak-run 步以启动+首窗存活为完成判据即停（半停止），不等待采集结束。本命令完成后不级联调用下一阶段（仅在汇总建议 --retest-tc 原子回归 / 缺陷反馈闭环）。'
inputs: '{"auto_test_root": "project/tests/auto_test", "run_scope": "project/inputs/extracted/sqt-auto-test/run-scope.json", "run_status": "project/inputs/extracted/sqt-auto-test/run-status.json", "defect_reports": "project/tests/defect-reports", "defect_status": "project/inputs/extracted/sqt-auto-test/defect-status.json", "app_src": "project/source/app_src"}'
outputs: '{"run_scope": "project/inputs/extracted/sqt-auto-test/run-scope.json", "run_status": "project/inputs/extracted/sqt-auto-test/run-status.json", "defect_status": "project/inputs/extracted/sqt-auto-test/defect-status.json", "commit_status": "project/inputs/extracted/sqt-auto-test/commit-status.json", "fix_status": "project/inputs/extracted/sqt-auto-test/fix-status.json", "parallel_status": "project/inputs/extracted/sqt-auto-test/parallel-status.json", "soak_status": "project/inputs/extracted/sqt-auto-test/soak-status.json"}'
disable-model-invocation: true
metadata:
  opencode/autoinvoke: false
---

# SYS.5 自动化测试执行 + 缺陷报告编排命令（强硬件依赖）

> **定位**：编排薄壳。把设备 profile 注入/跑测路由/健康检查/缺陷批次触发/提交汇总/修复刷写闭环/并行滑动窗口/长稳常驻采集全部下放各 step cell： 业务仓确定性脚本（run_test.sh + tools/*）声明式调用（config 路径 + subprocess），宿主 skill（OTA 固件烧录 / Workflow）按能力声明不搬，缺陷报告改由本仓下游命令 /yxspec-defect-report 承接（编排图 + io 契约，非进程调用）， 机械判定（profile 解析/模式互斥/run.json 校验/跳过条件/计数提交/ 存活验证）沉各 runner rc，模式归一落 run-scope.json 供范围外步幂等自跳。追溯链：profiles/devices.yaml + released/<tag>/ → logs/<RUN_ID>/{run.json,console.log,device_asr.log} → project/tests/defect-reports/{imei}_{ts}/ （由下游命令 /yxspec-defect-report 产出 → 下游 sqt-defect-feedback Gate 1 输入 → SQT-DR 闭环）→ 修复回归 --retest-tc 原子循环。 运行根绑定（旧 Runtime binding）：本仓单仓基线，**执行 cwd 即仓根**，旧 resolve_workspace.py / WORKSPACE_ROOT_* 已删；旧 markers（project/tests/auto_test/run_test.sh + project/tests/auto_test/profiles/devices.yaml，须同仓同时满足）即各策略 config 的 auto_test_root 声明面， 缺任一 = 对应步 runner rc 停；运行时输入仅限本 stage 目录 + 业务 workspace + 已登记宿主能力，package root 不参与业务路径推导（路径一律 workspace 相对）。 执行纪律（旧 worker-doc-base 内联）：只处理各步列出的产物与范围，范围外操作禁止；所有输出必须有来源依据， 引用上游 ID 附简短来源概述且 ID 全流程可追溯，`.md` 产出来源引用用 markdown 链接；错误显式报告（各步 rc + 步骨架自带的 fault 埋点），禁止静默失败、禁止合成成功、禁止伪造签名；时间记录统一 `YYYY-MM-DD HH:mm:ss`，duration 用 `Xh Ym Zs`；多行 Python 禁止 bash heredoc 内嵌，统一写临时 `_tmp_*.py` 再执行、用后即删（不入版本控制）， 同名覆盖前先备份 `.bak`。

## 会话台账（命令级）

命令开头建统一运行态目录并确认**本次 run**（当前 run = runs/ 下字典序最新目录；最新档已有遥测（跑过）或不存在 → 开新档，否则沿用刚建的空档——与 inject --reset 同一新鲜规则，防两写者顺序歧义）：

```bash
RUNS="project/traceability/sqt-auto-test/runs"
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

1. **启动**：`python3 project/traceability/mounts/scripts/inject.py --stage sqt-auto-test --reset` → 返回 **Step 0** 正文。
   ⚠ 首次运行 / 刚 `pack_clear` 后：`project/traceability/mounts/scripts/inject.py`（工作区根相对）尚不存在（类型根是脚本首次运行时才挂的）——改跑**本 skill 自己目录**下的同名文件一次（`.claude/skills/yxspec-sqt-auto-test/scripts/exec-inject/inject.py` 或 `.agents/skills/...`），之后按上式调用。
2. **执行**：只读当前一步正文（每步详情在该步 SKILL 内，本 driver 不展开）；首判输入就绪 → 跑本步逻辑 → 末判产物落盘，未落盘停步重做。
3. **下一步**：`python3 project/traceability/mounts/scripts/inject.py --stage sqt-auto-test --next` → 按 flow 拓扑序发下一步；末步后给 `=== DONE ===`。
4. **判定节点**：正文以「设计内跳转 `<目标步名>`」表达意图（不写命令行）→ 统一跑 `python3 project/traceability/mounts/scripts/inject.py --stage sqt-auto-test --goto <目标步名>`。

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
RID="$(basename "$(ls -1d project/traceability/sqt-auto-test/runs/RUN-* 2>/dev/null | sort | tail -1)")"
python3 project/traceability/mounts/scripts/ledger-report.py --trace project/traceability/sqt-auto-test/runs/$RID/trace.jsonl \
  --metrics project/traceability/sqt-auto-test/runs/$RID/metrics.jsonl \
  --out project/traceability/sqt-auto-test/runs/$RID/run-report.md
```

跑完向用户复述两行：**最慢节点** + **优化候选**。


**close（命令收口）** —— 全部 step `=== DONE ===` 后提交本命令产物（**不 push**），并记完成行。提交范围 = `project/inputs/extracted/sqt-auto-test/commit-status.json project/inputs/extracted/sqt-auto-test/defect-status.json project/inputs/extracted/sqt-auto-test/fix-status.json project/inputs/extracted/sqt-auto-test/parallel-status.json project/inputs/extracted/sqt-auto-test/run-scope.json project/inputs/extracted/sqt-auto-test/run-status.json project/inputs/extracted/sqt-auto-test/soak-status.json`（渲染期按各步 io.outputs 派生）；**只 add 清单路径，禁止无路径 `git add -A`**（会扫入源码/无关变更）：

```bash
RUN_ID="$(basename "$(ls -1d project/traceability/sqt-auto-test/runs/RUN-* 2>/dev/null | sort | tail -1)" 2>/dev/null || echo unknown)"
EXIT_PATHS="project/inputs/extracted/sqt-auto-test/commit-status.json project/inputs/extracted/sqt-auto-test/defect-status.json project/inputs/extracted/sqt-auto-test/fix-status.json project/inputs/extracted/sqt-auto-test/parallel-status.json project/inputs/extracted/sqt-auto-test/run-scope.json project/inputs/extracted/sqt-auto-test/run-status.json project/inputs/extracted/sqt-auto-test/soak-status.json"
if [ -n "$EXIT_PATHS" ]; then
  git add -A $EXIT_PATHS
  git commit -m "run(sqt-auto-test): <命令标题> — 完成（<关键统计，无则省略>）" \
    || echo "（产物无变更，收口跳过提交）"
else
  echo "（产物清单为空——跳过提交只记台账）"
fi
TR="project/traceability/sqt-auto-test/master.md"
printf '| %s | %s | milestone | 命令收口：产物已提交 | <提交哈希或“无变更”> |\n' "$RUN_ID" "$(date +'%F %T')" >> "$TR"
```

任一步未 DONE 不得收口；snapshot 已先提交过各步产物，此处无变更属正常。


## 下一步建议

- 若 auto_test run.json 存在且 failed+errored > 0（缺陷报告生成入口） → 建议执行 `/yxspec:defect-report`

- **不自动进入下一阶段**（流程路由由人工裁决或按命令编排出边条件执行；无下一步则完成即止）

**与其它命令的关系（命令编排图）**

| 方向 | 命令 | 路由条件 |
|---|---|---|
| 下游 | /yxspec:defect-report | auto_test run.json 存在且 failed+errored > 0（缺陷报告生成入口） |
| 上游 | /yxspec:sqt-script-gen | features/*.feature + steps/*_steps.py 落盘且 dry-run 0 undefined（sync-tc 全量路径需 review-sqt_case_design 通过） |
