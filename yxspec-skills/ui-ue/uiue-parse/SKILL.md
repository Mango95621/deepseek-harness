---
name: 'yxspec-uiue-parse'
description: '把 MasterGo 在线文件解析为结构化界面素材（视觉 ui/ + 界面事实 ue/ + 澄清/ + 总览），产出唯一根 project/inputs/parsed_ui_ue/ 与完整性状态卡 project/inputs/extracted/uiue/.uiue_state.json。仅由用户显式调用（须人工提供文件链接 + PAT + CDP 9333 已登录页面）；机械动作（枚举/导出/命名/建目录/复验/置位）全部下放确定性脚本，AI 自由度仅限命名争议与 UE/澄清语义填充。门控/导出/语料/UE/澄清/回填/置位下放各 step cell，主 agent 一次一步派发。'
principle: '第一原则：① 门控先行——每步执行前前置门控 rc≠0 即停并报告缺失项，禁止跳过（前置齐备 = 本步 io 门控 + 策略 rc 双重自判）；② 零臆造——元素/坐标/文本只取自本轮导出的 elements.json + 元素树 + 屏旁备注，图片一律真实导出；UE 语义/动态性由澄清回填（含 baseline_code 佐证）落定，不猜不补；③ 完整性 ≠ 自证——uiue_complete 只由确定性机检脚本置位，禁止 AI/人工「感觉齐了」置位，手写状态文件无效；④ raw 只读 + 历史禁用——不读 raw 内旧 UI 文档，禁止把历史/旧产物（分屏手册、旧语料、旧运行链）当本轮输入或冒充本轮产出，本轮产物只许来自本轮 MasterGo 导出；⑤ 澄清闭环留痕——回填后保留完整问题 + 答案/候选答 + 结论与日期，禁止删成只剩「已回填」；⑥ 受限链式调用——完成后仅建议下一步，不自动进入下游，不放行未闭环的本轮。编排薄壳：主 agent 盲执行、一次一步，每步以落盘产物 + 脚本 rc 为唯一完成依据。运行态三分区：流程产物落 project/inputs/、遥测落 project/traceability/<stage>/、留痕与游标落 project/runtime/——禁止 /tmp、.claude/tmp 与 project/ 外路径（含 PAT 与导出/语料中间态）。'
inputs: '{}'
outputs: '{"gate_snapshot": "project/runtime/uiue-parse/gate.json", "credential_ctx": "project/runtime/uiue-parse/credentials.json", "name_map": "project/runtime/uiue-parse/corpus/_meta/name_map.json", "name_report": "project/runtime/uiue-parse/corpus/name_report.json", "screens_json": "project/runtime/uiue-parse/screens.json", "full_frames": "project/runtime/uiue-parse/full_frames.json", "anno_map": "project/runtime/uiue-parse/anno_map.json", "prefix_tree": "project/runtime/uiue-parse/corpus/prefix_tree.json", "topology": "project/runtime/uiue-parse/topology.json", "reconcile_report": "project/runtime/uiue-parse/export-reconcile.json", "export_dir": "project/runtime/uiue-parse/export", "ui_corpus": "project/inputs/parsed_ui_ue/ui", "ue_docs": "project/inputs/parsed_ui_ue/ue", "clarify_dir": "project/inputs/parsed_ui_ue/澄清", "clarify_index": "project/inputs/parsed_ui_ue/澄清清单.md", "writeback_report": "project/inputs/extracted/uiue/writeback-report.json", "deferred_list": "project/inputs/extracted/uiue/deferred-list.md", "overview_md": "project/inputs/parsed_ui_ue/总览.md", "readme_md": "project/inputs/parsed_ui_ue/README.md", "state_card": "project/inputs/extracted/uiue/.uiue_state.json", "verify_report": "project/inputs/extracted/uiue/uiue-verify.md"}'
disable-model-invocation: true
metadata:
  opencode/autoinvoke: false
---

# ACQ.4 UIUE 素材解析编排命令（MasterGo → UIUE 分屏双文档）

> **定位**：编排薄壳。把屏/域识别、真实导出与复核、ui/ue/澄清语料落盘、完整性机检全部下放给各 step cell（脚本随策略自包含，渲染产物运行时零 core 依赖），自身只负责流程契约 + 停步判定。定位与边界（源 node-flow §一）：本命令 = UI/UE 素材唯一解析方；init/ACQ.4 不做 uiue；协议↔UE（活值←协议信号）绑定在 SWE.1（软件需求）做，本命令不产协议锚点；coding-do 消费同一产物（ue_doc=ue/ 逐屏、screen_md=ui/ 像素）。追溯链：MasterGo 文件链接 + PAT + CDP 9333 会话 → prefix_tree.json → name_map.json（交付名 = qb_ 去前缀，同大仓内重名加 _2）→ export（elements.json idx→file 一一对应 + 真实 PNG + 效果图）→ ui/<大仓>/<小仓>/ + ue/<大仓>/<小仓>.md（八节）+ 澄清/<大仓>/<小仓>-澄清.md → 总览.md/README.md → .uiue_state.json（uiue_complete）。实测形态（不写死）：16 域 / 99 屏 / 澄清 86 屏，屏/域/元素数一律以本轮导出为准。

## 会话台账（命令级）

命令开头建 traceability 目录并生成**本次 run 标识**（各步台账据此关联本次命令）：

```bash
mkdir -p project/traceability/uiue-parse
RUN_ID="RUN-$(date +%Y%m%d-%H%M%S)"
echo "$RUN_ID" > "project/traceability/uiue-parse/.run_id"
python3 scripts/ledger-command.py
```

执行期间把**命令级关键决策/阶段推进/产物/异常**追加进台账（只记命令级；步级指标与执行遥测各由 step 策略写入，收口统一汇总）：

```bash
TR="project/traceability/uiue-parse/master.md"
[ -f "$TR" ] || printf '# 台账 — master\n| run | 时间 | kind | 内容 | 产物/状态 |\n|---|---|---|---|---|\n' > "$TR"
printf '| %s | %s | milestone | %s | %s |\n' "$RUN_ID" "$(date +'%F %T')" "<命令级事件/决策>" "<产物/状态>" >> "$TR"
```


## 执行流程

**执行流程（driver 循环，主 agent 盲执行）**

1. **启动**：`python3 scripts/inject.py --stage uiue-parse --reset` → 返回 **Step 0** 正文。
   ⚠ 首次运行 / 刚 `pack_clear` 后：`scripts/inject.py`（工作区根相对）尚不存在（类型根是脚本首次运行时才挂的）——改跑**本 skill 自己目录**下的同名文件一次（`.claude/skills/yxspec-uiue-parse/scripts/exec-inject/inject.py` 或 `.agents/skills/...`），之后按上式调用。
2. **执行**：只读当前一步正文（每步详情在该步 SKILL 内，本 driver 不展开）；首判输入就绪 → 跑本步逻辑 → 末判产物落盘，未落盘停步重做。
3. **下一步**：`python3 scripts/inject.py --stage uiue-parse --next` → 按 flow 拓扑序发下一步；末步后给 `=== DONE ===`。
4. **判定节点**：正文以「设计内跳转 `<目标步名>`」表达意图（不写命令行）→ 统一跑 `python3 scripts/inject.py --stage uiue-parse --goto <目标步名>`。

**禁止任意跳步/合并**：脚本一次只发一步（纯发纸，不判完成）；本步未完成不得 `--next`，完成判定由 step 自己首尾自判。


## 步协议（每步收尾通用纪律）

> **步协议（每步收尾通用纪律）**——命令见各步正文，步尾「按总纲 §步协议 收尾」即指本节；字段细则、可选参数与回滚配方在 references/step-protocol.md（按需读取）。

**台账**：post 通过后必须追加一行；append-only，重跑记新行；post 未通过停步也照记一行 `--signal other --note "<停步原因>"`，不得空缺；计数抄本步工具/脚本的 `data` 或 `--json` 输出（机械值），没吐的字段填 0。

**快照**：只提交本步产物；零产物步无快照；幂等重跑无变更、不在 git 仓一律记行且 rc=0 不停步。

**失败埋点**：任何失败先记 fault 再停步（不记就停 = 丢现场）；记录前先读 references/step-protocol.md 的埋点节（severity/category 字段纪律与可选参数）。

**gate/post**：缺任一输入/产物停步，不得自报完成；以落盘产物为唯一完成依据。


## 收口（命令级）

**run-report（收口报告，先于 git 提交）** —— 汇总本次 run 遥测成人读报告（每步耗时/规模/跳过/优化信号、最慢节点、优化候选；数据源缺失自动降级）：

```bash
python3 scripts/ledger-report.py --trace project/traceability/uiue-parse/trace.jsonl \
  --metrics project/traceability/uiue-parse/metrics.jsonl \
  --out project/traceability/uiue-parse/run-report.md
```

跑完向用户复述两行：**最慢节点** + **优化候选**。


**close（命令收口）** —— 全部 step `=== DONE ===` 后提交本命令产物（**不 push**），并记完成行。提交范围 = `project/inputs/extracted/uiue/.uiue_state.json project/inputs/extracted/uiue/deferred-list.md project/inputs/extracted/uiue/uiue-verify.md project/inputs/extracted/uiue/writeback-report.json project/inputs/parsed_ui_ue/README.md project/inputs/parsed_ui_ue/ue project/inputs/parsed_ui_ue/ui project/inputs/parsed_ui_ue/总览.md project/inputs/parsed_ui_ue/澄清 project/inputs/parsed_ui_ue/澄清清单.md project/runtime/uiue-parse/anno_map.json project/runtime/uiue-parse/corpus/_meta/name_map.json project/runtime/uiue-parse/corpus/name_report.json project/runtime/uiue-parse/corpus/prefix_tree.json project/runtime/uiue-parse/credentials.json project/runtime/uiue-parse/export project/runtime/uiue-parse/export-reconcile.json project/runtime/uiue-parse/full_frames.json project/runtime/uiue-parse/gate.json project/runtime/uiue-parse/screens.json project/runtime/uiue-parse/topology.json`（渲染期按各步 io.outputs 派生）；**只 add 清单路径，禁止无路径 `git add -A`**（会扫入源码/无关变更）：

```bash
RUN_ID=$(cat "project/traceability/uiue-parse/.run_id" 2>/dev/null || echo unknown)
EXIT_PATHS="project/inputs/extracted/uiue/.uiue_state.json project/inputs/extracted/uiue/deferred-list.md project/inputs/extracted/uiue/uiue-verify.md project/inputs/extracted/uiue/writeback-report.json project/inputs/parsed_ui_ue/README.md project/inputs/parsed_ui_ue/ue project/inputs/parsed_ui_ue/ui project/inputs/parsed_ui_ue/总览.md project/inputs/parsed_ui_ue/澄清 project/inputs/parsed_ui_ue/澄清清单.md project/runtime/uiue-parse/anno_map.json project/runtime/uiue-parse/corpus/_meta/name_map.json project/runtime/uiue-parse/corpus/name_report.json project/runtime/uiue-parse/corpus/prefix_tree.json project/runtime/uiue-parse/credentials.json project/runtime/uiue-parse/export project/runtime/uiue-parse/export-reconcile.json project/runtime/uiue-parse/full_frames.json project/runtime/uiue-parse/gate.json project/runtime/uiue-parse/screens.json project/runtime/uiue-parse/topology.json"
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


## mgdoc 出口(2026-09-27 新增,ui-chain ① 节点)

**定位:双出口,同一批导出数据,两种形态,消费方不同——**

| 出口 | 形态 | 消费方 |
|---|---|---|
| A · 人读(既有,不动) | parsed_ui_ue 三棵树(ui/ue/澄清 Markdown) | AI 读文档写需求、人工评审查阅、澄清回填 |
| B · 机器读(新增) | mgdoc.json(数值字段:eid/rect/z/assetFiles) | 下游 Python 脚本直接 diff/聚类/翻译(ui-asset-dedupe → ui-family → ui-visual → 页面骨架生成);AI 仅在分族定案、看稿核对两个人工闸口介入 |

本命令原 11 步与人读产物**零改动**;出口 B 由适配器从同批导出数据转换,零臆造:

```bash
# 输入 A:parsed_ui_ue 文档树(88 屏实测 8s,切图拷入 out/screens/)
python3 scripts/mgdoc_export.py --root project/inputs/parsed_ui_ue --out <outdir> [--domain 域1,域2]
# 输入 B:runtime export 目录(每屏 elements.json + 图片/ + 效果图.png)
python3 scripts/mgdoc_export.py --root project/runtime/uiue-parse/export --out <outdir>
```

产物 `mgdoc.json`:屏清单 + 元素(名称/类型/矩形/层级/可见性/切图引用)。**元素完整性由本命令既有导出链保证**(逐 qt_ 真实导出 + 差集硬门),适配器只做格式转换。

## 下一步建议

_（命令编排图无下游出边——本命令为末端/唯一命令；完成即止）_

- **不自动进入下一阶段**（流程路由由人工裁决或按命令编排出边条件执行；无下一步则完成即止）

**与其它命令的关系（命令编排图）**

_（命令编排图中暂无与本命令相连的命令）_
