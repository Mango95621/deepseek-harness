---
name: 'yxspec-flow-migration'
description: '把旧单体 command / pipeline / agent 流程忠实克隆为可显式调用的 controller skill（faithful clone first）：发现事实源 → 冻结基线 → 用户设计检查点 → 裁决登记 → 生成 controller → 迁移 private prompts → 复制并分类 scripts/templates/rules → 装配 flow contract → 终审 validator 验证 target → 交付审计与清理候选。全程产出可审计的迁移证据，审计记录与 target runtime 硬隔离；主 agent 一次一步派发，不确定即停。'
principle: '第一原则：① **faithful clone first**——先把旧入口的真实控制流搬进 user-only controller，优化/抽象/portability 另开 refinement；旧 command/agent/pipeline 是事实基线，本轮不把「迁移」当重写。② **锁定决策前置**——先读决策登记表，表内已拍板项直接落实并在审计记录引用决策 ID，禁止再向用户提问，也不得提出与表内决策相反的推荐；只有表未覆盖的业务语义分叉、白名单外的变更（refinement）与提交/推送时机才问用户；source 事实与表内决策冲突时停并报告冲突本身，不自行改决策。③ **零臆造**——无法证明调用闭包的项标 blocker，不用邻近文件推断，不猜测、不复制「临时正确」的实现。④ **单源自包含**——迁移方法、模板、清单与 validator 只从本命令各策略 cell 的 assets 相对路径读取，不向目标仓库寻找另一套迁移规范；审计记录不被 target 用作配置、约束、hash 清单或恢复状态。⑤ **白名单外零新增**——首轮只做承载方式改编，不自动新增 capability preflight、workflow confirmation、running-session 选择、retry/phase/artifact/commit 语义、prompt 限制或业务抽象。⑥ **不自动 commit/push**——命令内零 git 写语义，收口由 master close 槽承担（提交不 push）。'
inputs: '{}'
outputs: '{"migration_records": "project/inputs/migration-records"}'
disable-model-invocation: true
metadata:
  opencode/autoinvoke: false
---

# YXSpec flow migration —— 旧单体流程迁移为可显式调用的 controller skill

> **定位**：迁移工具（不是业务流程实现）。把旧单体流程克隆成 controller skill 并产出可审计证据：组件盘点/基线哈希/设计检查点/裁决登记/controller 生成/prompt 迁移/资源归属分类/contract 装配/终审验证/审计交付十步，各步能力下放所属 step 的策略 cell（方法与模板随 cell 自包含，运行期零外部规范依赖）。新架构承载：target = 本仓 commands 树（steps/commands 下按 <组>/<stage> 落位；单仓基线，宿主 cwd 即仓根——旧 TARGET_SKILL_DIR 拨盘 + resolve_workspace marker 探测按映射总表删除）；审计记录根 = `project/inputs/migration-records/<target>/`（运行态三分区，旧 `<target 仓>/.agents/migration-records/` 路径按 §10.4 清零）；宿主显式调用由引擎 frontmatter（disable-model-invocation）承载（旧 agents/openai.yaml 删除）；worker 派发走宿主通用 subagent 原语 + 盲派发/瘦回报（旧 named agent / ruflo 系删除）。

## 会话台账（命令级）

命令开头建统一运行态目录并确认**本次 run**（当前 run = runs/ 下字典序最新目录；最新档已有遥测（跑过）或不存在 → 开新档，否则沿用刚建的空档——与 inject --reset 同一新鲜规则，防两写者顺序歧义）：

```bash
RUNS="project/traceability/flow-migration/runs"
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

1. **启动**：`python3 project/traceability/mounts/scripts/inject.py --stage flow-migration --reset` → 返回 **Step 0** 正文。
   ⚠ 首次运行 / 刚 `pack_clear` 后：`project/traceability/mounts/scripts/inject.py`（工作区根相对）尚不存在（类型根是脚本首次运行时才挂的）——改跑**本 skill 自己目录**下的同名文件一次（`.claude/skills/yxspec-flow-migration/scripts/exec-inject/inject.py` 或 `.agents/skills/...`），之后按上式调用。
2. **执行**：只读当前一步正文（每步详情在该步 SKILL 内，本 driver 不展开）；首判输入就绪 → 跑本步逻辑 → 末判产物落盘，未落盘停步重做。
3. **下一步**：`python3 project/traceability/mounts/scripts/inject.py --stage flow-migration --next` → 按 flow 拓扑序发下一步；末步后给 `=== DONE ===`。
4. **判定节点**：正文以「设计内跳转 `<目标步名>`」表达意图（不写命令行）→ 统一跑 `python3 project/traceability/mounts/scripts/inject.py --stage flow-migration --goto <目标步名>`。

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
RID="$(basename "$(ls -1d project/traceability/flow-migration/runs/RUN-* 2>/dev/null | sort | tail -1)")"
python3 project/traceability/mounts/scripts/ledger-report.py --trace project/traceability/flow-migration/runs/$RID/trace.jsonl \
  --metrics project/traceability/flow-migration/runs/$RID/metrics.jsonl \
  --out project/traceability/flow-migration/runs/$RID/run-report.md
```

跑完向用户复述两行：**最慢节点** + **优化候选**。


**close（命令收口）** —— 全部 step `=== DONE ===` 后提交本命令产物（**不 push**），并记完成行。提交范围 = `project/inputs/migration-records`（渲染期按各步 io.outputs 派生）；**只 add 清单路径，禁止无路径 `git add -A`**（会扫入源码/无关变更）：

```bash
RUN_ID="$(basename "$(ls -1d project/traceability/flow-migration/runs/RUN-* 2>/dev/null | sort | tail -1)" 2>/dev/null || echo unknown)"
EXIT_PATHS="project/inputs/migration-records"
if [ -n "$EXIT_PATHS" ]; then
  git add -A $EXIT_PATHS
  git commit -m "run(flow-migration): <命令标题> — 完成（<关键统计，无则省略>）" \
    || echo "（产物无变更，收口跳过提交）"
else
  echo "（产物清单为空——跳过提交只记台账）"
fi
TR="project/traceability/flow-migration/master.md"
printf '| %s | %s | milestone | 命令收口：产物已提交 | <提交哈希或“无变更”> |\n' "$RUN_ID" "$(date +'%F %T')" >> "$TR"
```

任一步未 DONE 不得收口；snapshot 已先提交过各步产物，此处无变更属正常。


## 下一步建议

_（命令编排图无下游出边——本命令为末端/唯一命令；完成即止）_

- **不自动进入下一阶段**（流程路由由人工裁决或按命令编排出边条件执行；无下一步则完成即止）

**与其它命令的关系（命令编排图）**

_（命令编排图中暂无与本命令相连的命令）_
