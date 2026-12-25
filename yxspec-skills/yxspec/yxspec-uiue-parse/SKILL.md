---
name: 'yxspec-uiue-parse'
description: '把 MasterGo 在线文件解析为结构化界面素材（视觉 ui/ + 界面事实 ue/ + 总览），产出唯一根 project/inputs/parsed_ui_ue/ 与完整性状态卡 project/inputs/extracted/uiue/.uiue_state.json。仅由用户显式调用（须人工提供文件链接 + PAT + CDP 9333 已登录页面）；机械动作（枚举/导出/命名/建目录/复验/置位）全部下放确定性脚本，AI 自由度仅限命名争议与 UE 语义填充。澄清子系统已撤销：不产澄清文件；MasterGo 没写的事实不进 ue 正文、不放占位（缺口进覆盖报告 ue-coverage.md），〔待确认：<冲突>〕仅用于 MasterGo 数据冲突/错挂。门控/导出/语料/UE/置位下放各 step cell，主 agent 一次一步派发。'
principle: '第一原则：① 门控先行——每步执行前前置门控 rc≠0 即停并报告缺失项，禁止跳过（前置齐备 = 本步 io 门控 + 策略 rc 双重自判）；② 零臆造——元素/坐标/文本只取自本轮导出的 elements.json + 元素树 + 屏旁备注，图片一律真实导出；UE 语义/动态性只由 MasterGo 设计注/组件变体状态佐证落定，MasterGo 没写的不写不放占位（缺口进覆盖报告），不猜不补；③ 完整性 ≠ 自证——uiue_complete 只由确定性机检脚本置位，禁止 AI/人工「感觉齐了」置位，手写状态文件无效；④ raw 只读 + 历史禁用——不读 raw 内旧 UI 文档，禁止把历史/旧产物（分屏手册、旧语料、旧运行链）当本轮输入或冒充本轮产出，本轮产物只许来自本轮 MasterGo 导出；⑤ 冲突留痕——〔待确认：<冲突>〕（仅 MasterGo 数据冲突/错挂）与设计注原文成对保留，裁决后把事实写进正文并去标记，禁止静默消解；⑥ 受限链式调用——完成后仅建议下一步，不自动进入下游，不放行未闭环的本轮。澄清子系统已于 2026-10-23 撤销（用户裁决：MasterGo 已承载完整 UE 信息，不再铺澄清文件），存量澄清产物同日清理。编排薄壳：主 agent 盲执行、一次一步，每步以落盘产物 + 脚本 rc 为唯一完成依据。运行态三分区：流程产物落 project/inputs/、遥测落 project/traceability/<stage>/、留痕与游标落 project/traceability/——禁止 /tmp、.claude/tmp 与 project/ 外路径（含 PAT 与导出/语料中间态）。'
inputs: '{}'
outputs: '{"gate_snapshot": "project/traceability/uiue-parse/gate.json", "credential_ctx": "project/traceability/uiue-parse/credentials.json", "name_map": "project/traceability/uiue-parse/corpus/_meta/name_map.json", "name_report": "project/traceability/uiue-parse/corpus/name_report.json", "screens_json": "project/traceability/uiue-parse/screens.json", "full_frames": "project/traceability/uiue-parse/full_frames.json", "anno_map": "project/traceability/uiue-parse/anno_map.json", "prefix_tree": "project/traceability/uiue-parse/corpus/prefix_tree.json", "topology": "project/traceability/uiue-parse/topology.json project/traceability/uiue-parse/ue-aliases.json project/traceability/uiue-parse/ue-fragments.json", "reconcile_report": "project/traceability/uiue-parse/export-reconcile.json", "export_dir": "project/traceability/uiue-parse/export", "ui_corpus": "project/inputs/parsed_ui_ue/ui", "ue_docs": "project/inputs/parsed_ui_ue/ue", "overview_md": "project/inputs/parsed_ui_ue/总览.md", "readme_md": "project/inputs/parsed_ui_ue/README.md", "state_card": "project/inputs/extracted/uiue/.uiue_state.json", "verify_report": "project/inputs/extracted/uiue/uiue-verify.md"}'
disable-model-invocation: true
metadata:
  opencode/autoinvoke: false
---

# ACQ.4 UIUE 素材解析编排命令（MasterGo → UIUE 分屏双文档）

> **定位**：编排薄壳。把屏/域识别、真实导出与复核、ui/ue 语料落盘、完整性机检全部下放给各 step cell（脚本随策略自包含，渲染产物运行时零 core 依赖），自身只负责流程契约 + 停步判定。定位与边界（源 node-flow §一）：本命令 = UI/UE 素材唯一解析方；init/ACQ.4 不做 uiue；协议↔UE（活值←协议信号）绑定在 SWE.1（软件需求）做，本命令不产协议锚点；coding-do 消费同一产物（ue_doc=ue/ 逐屏、screen_md=ui/ 像素）。追溯链：MasterGo 文件链接 + PAT + CDP 9333 会话 → prefix_tree.json → name_map.json（交付名 = `<域NN>-<屏NN>` + qb_ 层名）→ export（elements.json idx→file 一一对应 + 真实 PNG + 效果图）→ ui/<大仓>/<小仓>/ + ue/<大仓>/<小仓>.md（五节；组件切片帧并入宿主、同构屏写别名、状态栏归 ue/_公共/，分类清单 ue-fragments.json / ue-aliases.json；MasterGo 没写的不落正文，缺口进覆盖报告）→ 总览.md/README.md → .uiue_state.json（uiue_complete）。实测形态（不写死）：12 域 / 220 帧 / UE 184 份（2026-10-22），屏/域/元素数一律以本轮导出为准。

## 会话台账（命令级）

命令开头建统一运行态目录并确认**本次 run**（当前 run = runs/ 下字典序最新目录；最新档已有遥测（跑过）或不存在 → 开新档，否则沿用刚建的空档——与 inject --reset 同一新鲜规则，防两写者顺序歧义）：

```bash
RUNS="project/traceability/uiue-parse/runs"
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

1. **启动**：`python3 project/traceability/mounts/scripts/inject.py --stage uiue-parse --reset` → 返回 **Step 0** 正文。
   ⚠ 首次运行 / 刚 `pack_clear` 后：`project/traceability/mounts/scripts/inject.py`（工作区根相对）尚不存在（类型根是脚本首次运行时才挂的）——改跑**本 skill 自己目录**下的同名文件一次（`.claude/skills/yxspec-uiue-parse/scripts/exec-inject/inject.py` 或 `.agents/skills/...`），之后按上式调用。
2. **执行**：只读当前一步正文（每步详情在该步 SKILL 内，本 driver 不展开）；首判输入就绪 → 跑本步逻辑 → 末判产物落盘，未落盘停步重做。
3. **下一步**：`python3 project/traceability/mounts/scripts/inject.py --stage uiue-parse --next` → 按 flow 拓扑序发下一步；末步后给 `=== DONE ===`。
4. **判定节点**：正文以「设计内跳转 `<目标步名>`」表达意图（不写命令行）→ 统一跑 `python3 project/traceability/mounts/scripts/inject.py --stage uiue-parse --goto <目标步名>`。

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
RID="$(basename "$(ls -1d project/traceability/uiue-parse/runs/RUN-* 2>/dev/null | sort | tail -1)")"
python3 project/traceability/mounts/scripts/ledger-report.py --trace project/traceability/uiue-parse/runs/$RID/trace.jsonl \
  --metrics project/traceability/uiue-parse/runs/$RID/metrics.jsonl \
  --out project/traceability/uiue-parse/runs/$RID/run-report.md
```

跑完向用户复述两行：**最慢节点** + **优化候选**。


**close（命令收口）** —— 全部 step `=== DONE ===` 后提交本命令产物（**不 push**），并记完成行。提交范围 = `project/inputs/extracted/uiue/.uiue_state.json project/inputs/extracted/uiue/uiue-verify.md project/inputs/parsed_ui_ue/README.md project/inputs/parsed_ui_ue/ue project/inputs/parsed_ui_ue/ui project/inputs/parsed_ui_ue/总览.md project/traceability/uiue-parse/anno_map.json project/traceability/uiue-parse/corpus/_meta/name_map.json project/traceability/uiue-parse/corpus/name_report.json project/traceability/uiue-parse/corpus/prefix_tree.json project/traceability/uiue-parse/credentials.json project/traceability/uiue-parse/export project/traceability/uiue-parse/export-reconcile.json project/traceability/uiue-parse/full_frames.json project/traceability/uiue-parse/gate.json project/traceability/uiue-parse/screens.json project/traceability/uiue-parse/topology.json project/traceability/uiue-parse/ue-aliases.json project/traceability/uiue-parse/ue-fragments.json`（渲染期按各步 io.outputs 派生）；**只 add 清单路径，禁止无路径 `git add -A`**（会扫入源码/无关变更）：

```bash
RUN_ID="$(basename "$(ls -1d project/traceability/uiue-parse/runs/RUN-* 2>/dev/null | sort | tail -1)" 2>/dev/null || echo unknown)"
EXIT_PATHS="project/inputs/extracted/uiue/.uiue_state.json project/inputs/extracted/uiue/uiue-verify.md project/inputs/parsed_ui_ue/README.md project/inputs/parsed_ui_ue/ue project/inputs/parsed_ui_ue/ui project/inputs/parsed_ui_ue/总览.md project/traceability/uiue-parse/anno_map.json project/traceability/uiue-parse/corpus/_meta/name_map.json project/traceability/uiue-parse/corpus/name_report.json project/traceability/uiue-parse/corpus/prefix_tree.json project/traceability/uiue-parse/credentials.json project/traceability/uiue-parse/export project/traceability/uiue-parse/export-reconcile.json project/traceability/uiue-parse/full_frames.json project/traceability/uiue-parse/gate.json project/traceability/uiue-parse/screens.json project/traceability/uiue-parse/topology.json project/traceability/uiue-parse/ue-aliases.json project/traceability/uiue-parse/ue-fragments.json"
if [ -n "$EXIT_PATHS" ]; then
  git add -A $EXIT_PATHS
  git commit -m "run(uiue-parse): <命令标题> — 完成（<关键统计，无则省略>）" \
    || echo "（产物无变更，收口跳过提交）"
else
  echo "（产物清单为空——跳过提交只记台账）"
fi
TR="project/traceability/uiue-parse/master.md"
printf '| %s | %s | milestone | 命令收口：产物已提交 | <提交哈希或“无变更”> |\n' "$RUN_ID" "$(date +'%F %T')" >> "$TR"
```

任一步未 DONE 不得收口；snapshot 已先提交过各步产物，此处无变更属正常。


## 下一步建议

_（命令编排图无下游出边——本命令为末端/唯一命令；完成即止）_

- **不自动进入下一阶段**（流程路由由人工裁决或按命令编排出边条件执行；无下一步则完成即止）

**与其它命令的关系（命令编排图）**

_（命令编排图中暂无与本命令相连的命令）_
