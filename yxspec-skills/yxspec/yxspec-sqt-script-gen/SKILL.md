---
name: 'yxspec-sqt-script-gen'
description: 'SYS.5 BP4 测试脚本生成编排：门控/能力文档同步/step 能力清单同步/测试用例同步/step 录制生成/发布冻结，主 agent 一次一步派发。仅由用户显式调用。'
principle: '编排薄壳 + 确定性脚本代理：主 agent 盲执行、一次一步；每步以落盘产物 + 策略 run.py rc 为唯一完成依据；所有提取/翻译/渲染/冻结必须走 auto_test 子模块内 gen_code/tools 确定性脚本（路径在各策略 config，缺失即停），禁止 AI 替代实现绕过脚本。执行规范：①能力文档变更先 sync-api 再 sync-tc（flow 拓扑序固定即 sync-api 优先）；②sync-api 完成自动 chain sync-capability（flow 边序表达，禁跳过）；③gen-steps dry-run 前置，0 undefined 自跳；④confirm 后 dry-run 后置，0 undefined 才算完成；⑤端点合规后置 lint 0 违规（dry-run 查不出幽灵端点）；⑥hand-fixed 段保护不覆盖，输出警告由人工决定；⑦每步完成后在 auto_test 子模块内独立 git 提交（前缀 Added:/Fixed:，平时不 bump 主仓指针）；⑧release-freeze 不代打 tag（tag 是用户对已测完的签字，本命令只消费）；⑨交互确认停步语义：sync-api 差异清单 / sync-capability 预览 / gen-steps preview 落盘即停等用户确认，未经确认禁止写入与提交。门控纪律：每阶段执行前完成门控、禁止跳过门控、上游审查未通过不得执行依赖它的子流程；上游产物变更后下游产物标 stale（重跑即重建）。SQT 全链常量（§0.1~§0.26）单源 = sqt-strategy 命令级 references/rules/sqt-constants.md（各引用步 config `constants` 指路，正文只引节号、禁止内联重述取值；workspace 顶层 `_sqt-constants.md` 项目覆盖件存在时优先）。临时文件一律用 auto_test 的 `_temp/`（子模块内 gitignore）或 `project/traceability/`，禁止 `/tmp/*`；多行 Python 禁止 heredoc 内嵌——先 Write 临时脚本再执行、用后删除。收口按 completed / completed_with_warnings / blocked / partial 报告（与任务级 pending/coding/done/failed/blocked 五态是两套维度，引用须注明层级）。'
inputs: '{"auto_test_root": "project/tests/auto_test", "tc_dir": "project/specs/sqt-tc", "tp_dir": "project/specs/sqt-tp", "cap_api_doc": "project/specs/sqt-tp/peripheral_skill_capability_api.md", "steps_dir": "project/tests/auto_test/features/steps", "step_cap": "project/specs/sqt-tp/step_capability.md", "features_dir": "project/tests/auto_test/features"}'
outputs: '{"gate_status": "project/inputs/extracted/sqt-script-gen/gate-status.json", "sync_api_diff": "project/inputs/extracted/sqt-script-gen/sync_api_diff.json", "sync_cap_status": "project/inputs/extracted/sqt-script-gen/sync_capability_status.json", "sync_tc_status": "project/inputs/extracted/sqt-script-gen/sync_tc_status.json", "gen_steps_status": "project/inputs/extracted/sqt-script-gen/gen_steps_status.json", "freeze_status": "project/inputs/extracted/sqt-script-gen/release_freeze_status.json"}'
disable-model-invocation: true
metadata:
  opencode/autoinvoke: false
---

# SYS.5 测试脚本生成编排命令（AutoGenesis 唯一入口）

> **定位**：编排薄壳。ASPICE SYS.5 BP4；本命令是 AutoGenesis 工具链的唯一规则源——不派发 worker subagent，不修改 SQT-TC / SQT-TP / 能力文档原文件（只读消费），不自立第二套业务实现。把 Gate 1~5 门控与五个 AutoGenesis 子流程全部下放各 step cell：机械判定（比对/自检/计数）沉 run.py rc，业务引擎（gen_code/tools）声明式调用（config 路径 + subprocess），交互确认点照半停止先例落盘停等。--mode 五子命令 + all 顺序链 = flow 拓扑序自然表达：gate-check 把本轮 mode 归一成 modes_active scope 记录落盘，范围外步幂等自跳。权威分层：normative = 本命令 io 契约 + 各策略执行书（脚本行为事实以业务 gen_code|tools 为准）；instantiation = project/config/yxspec.json（spec_id）与本轮 run_parameters；adjudication = 各 run.py 的 rc/stdout；机械可判非法配置直接停，语义级同层冲突停步上报。追溯链：sqt-tc-{func,if,nfr}-*.md → features/{func,if,nfr}/*.feature → features/steps/*_steps.py → step_capability.md（AUTOGEN 段）→ released/<tag>/ + MANIFEST.yaml（下游 sqt-auto-test，live 或 --released 冻结版回归）。

## 会话台账（命令级）

命令开头建统一运行态目录并确认**本次 run**（当前 run = runs/ 下字典序最新目录；最新档已有遥测（跑过）或不存在 → 开新档，否则沿用刚建的空档——与 inject --reset 同一新鲜规则，防两写者顺序歧义）：

```bash
RUNS="project/traceability/sqt-script-gen/runs"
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

1. **启动**：`python3 project/traceability/mounts/scripts/inject.py --stage sqt-script-gen --reset` → 返回 **Step 0** 正文。
   ⚠ 首次运行 / 刚 `pack_clear` 后：`project/traceability/mounts/scripts/inject.py`（工作区根相对）尚不存在（类型根是脚本首次运行时才挂的）——改跑**本 skill 自己目录**下的同名文件一次（`.claude/skills/yxspec-sqt-script-gen/scripts/exec-inject/inject.py` 或 `.agents/skills/...`），之后按上式调用。
2. **执行**：只读当前一步正文（每步详情在该步 SKILL 内，本 driver 不展开）；首判输入就绪 → 跑本步逻辑 → 末判产物落盘，未落盘停步重做。
3. **下一步**：`python3 project/traceability/mounts/scripts/inject.py --stage sqt-script-gen --next` → 按 flow 拓扑序发下一步；末步后给 `=== DONE ===`。
4. **判定节点**：正文以「设计内跳转 `<目标步名>`」表达意图（不写命令行）→ 统一跑 `python3 project/traceability/mounts/scripts/inject.py --stage sqt-script-gen --goto <目标步名>`。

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
RID="$(basename "$(ls -1d project/traceability/sqt-script-gen/runs/RUN-* 2>/dev/null | sort | tail -1)")"
python3 project/traceability/mounts/scripts/ledger-report.py --trace project/traceability/sqt-script-gen/runs/$RID/trace.jsonl \
  --metrics project/traceability/sqt-script-gen/runs/$RID/metrics.jsonl \
  --out project/traceability/sqt-script-gen/runs/$RID/run-report.md
```

跑完向用户复述两行：**最慢节点** + **优化候选**。


**close（命令收口）** —— 全部 step `=== DONE ===` 后提交本命令产物（**不 push**），并记完成行。提交范围 = `project/inputs/extracted/sqt-script-gen/gate-status.json project/inputs/extracted/sqt-script-gen/gen_steps_status.json project/inputs/extracted/sqt-script-gen/release_freeze_status.json project/inputs/extracted/sqt-script-gen/sync_api_diff.json project/inputs/extracted/sqt-script-gen/sync_capability_status.json project/inputs/extracted/sqt-script-gen/sync_tc_status.json`（渲染期按各步 io.outputs 派生）；**只 add 清单路径，禁止无路径 `git add -A`**（会扫入源码/无关变更）：

```bash
RUN_ID="$(basename "$(ls -1d project/traceability/sqt-script-gen/runs/RUN-* 2>/dev/null | sort | tail -1)" 2>/dev/null || echo unknown)"
EXIT_PATHS="project/inputs/extracted/sqt-script-gen/gate-status.json project/inputs/extracted/sqt-script-gen/gen_steps_status.json project/inputs/extracted/sqt-script-gen/release_freeze_status.json project/inputs/extracted/sqt-script-gen/sync_api_diff.json project/inputs/extracted/sqt-script-gen/sync_capability_status.json project/inputs/extracted/sqt-script-gen/sync_tc_status.json"
if [ -n "$EXIT_PATHS" ]; then
  git add -A $EXIT_PATHS
  git commit -m "run(sqt-script-gen): <命令标题> — 完成（<关键统计，无则省略>）" \
    || echo "（产物无变更，收口跳过提交）"
else
  echo "（产物清单为空——跳过提交只记台账）"
fi
TR="project/traceability/sqt-script-gen/master.md"
printf '| %s | %s | milestone | 命令收口：产物已提交 | <提交哈希或“无变更”> |\n' "$RUN_ID" "$(date +'%F %T')" >> "$TR"
```

任一步未 DONE 不得收口；snapshot 已先提交过各步产物，此处无变更属正常。


## 下一步建议

- 若 features/*.feature + steps/*_steps.py 落盘且 dry-run 0 undefined（sync-tc 全量路径需 review-sqt_case_design 通过） → 建议执行 `/yxspec:sqt-auto-test`

- **不自动进入下一阶段**（流程路由由人工裁决或按命令编排出边条件执行；无下一步则完成即止）

**与其它命令的关系（命令编排图）**

| 方向 | 命令 | 路由条件 |
|---|---|---|
| 下游 | /yxspec:sqt-auto-test | features/*.feature + steps/*_steps.py 落盘且 dry-run 0 undefined（sync-tc 全量路径需 review-sqt_case_design 通过） |
| 上游 | /yxspec:sqt-scaffold | 能力手册有变更且工具链就位 → --mode=sync-api；step-capability 半完成且 steps 代码就绪 → --mode=sync-capability |
| 上游 | /yxspec:sqt-case-design | sqt-tc-{spec_id}.md 落盘且 msg-integrity-gate 与 coverage-gate 均过且 review-sqt_case_design verdict ∈ {approved, conditional} |
