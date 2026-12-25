---
name: 'yxspec-mastergo-to-lvgl'
description: 'UI-UE UI 还原编排（仅由用户显式调用）：把 MasterGo 切图包（manifest.json 1x 坐标权威 + @2x PNG）按元素表精确还原到 Beken LVGL UI Designer 工程，并先以「已验证切图包」为金标准把 UIUE 元素表重建到作业树 project/inputs/parsed_ui_ue/ui-v4（v4 规范，ui 源树只读）、跑收工门控，再实机入库建页、双验收、素材库去重，最后产出《资源命名对照表.md》交 UE 逻辑层，并落下游 ui-lvgl 硬门⑤⑥ 要的上游交接件（pages/<page>/v1 对照表 + 动态元素登记）。贯穿 UIUE 文档验证闭环（文档→实机→效果图对照→回修）。切图包解析/暂存去重/元素表重建/文档校验/收工门控/素材入库/建页/双验收/素材库去重/对照表与上游交接件全部下放各 step cell，主 agent 一次一步派发。'
principle: '第一原则：① 坐标权威单一——manifest 的 x/y/w/h 是 1x 逻辑值、PNG 是 @2x，Designer 内一律用 1x；所有改动走 MCP，禁直接编辑 .bkprj 或工程 assets/；② 真值层级——基线实现（代码 + rodata）＞ 设计效果图 ＞ 设计切片/manifest 坐标，冲突按 §8.4 记录不静默；③ 验证独立性——禁止用「来自效果图的补偿层」充当元素（整屏 + 全不透明 + 与效果图逐像素相同的底图判硬门失败），design-crop 是兜底手段且用过必须在验证记录注明「该屏 diff 不构成独立验证」；④ 均值 diff 不作齐全性判据——局部丢元素会被整图平均稀释（实测 8 个元素消失仍只有 3.376/255），必须配白名单/逐元素/覆盖缺口三类元素级校验；⑤ Designer 边界诚实——MCP 无「事件补 UE 行为」能力，Designer 事件只表达「操作控件→改界面状态」，整车状态机归编码阶段实跑验证；⑥ 未决项交人裁决——机器判不了的差异如实报数并给备选，不自行圆场；⑦ 事务性写入——MCP 改动在 Designer 里是「待保存」，每轮改完必须提醒用户点保存（用户放弃则组件全没，按步骤重放即可恢复，素材库不受影响）；⑧ 严格串行——同一时刻只允许一个会话操作同一 Designer 工程，一屏的 add_page + batch_update + switch_page + 截图必须同轮连续完成；遇 NO_PROJECT_OPEN / NOT_IN_WORKSPACE / AI_WORKSPACE_PATH_REQUIRED / AI_WORKSPACE_MISMATCH 立即停下告知用户，不盲试。编排薄壳：主 agent 盲执行、一次一步，每步以落盘产物 + run.py rc 为唯一完成依据。运行态三分区：流程产物落 project/inputs/ 与 project/specs/、遥测落 project/traceability/<stage>/、留痕与游标落 project/traceability/——禁止 /tmp 与 project/ 外路径。'
inputs: '{"cutout_src": "project/inputs/mastergo-src", "rebuilt_pages": "project/inputs/parsed_ui_ue/ui-v4", "page_docs": "project/inputs/parsed_ui_ue/ui"}'
outputs: '{"staging": "project/inputs/mastergo-lvgl/staging", "import_list": "project/inputs/mastergo-lvgl/staging/import_list.json", "transition_index": "project/inputs/parsed_ui_ue/transition-index.json", "transition_index_md": "project/inputs/parsed_ui_ue/transition-index.md", "rebuilt_pages": "project/inputs/parsed_ui_ue/ui-v4", "rebuild_report": "project/inputs/mastergo-lvgl/rebuild-report.json", "element_audit": "project/inputs/mastergo-lvgl/audit/element-audit.json", "audit_report": "project/inputs/mastergo-lvgl/audit/audit-report.json", "gate_index": "project/inputs/mastergo-lvgl/gate/gate-index.json", "library_report": "project/inputs/mastergo-lvgl/gate/体检表.json", "asset_import_log": "project/inputs/mastergo-lvgl/asset-import-log.json", "preflight": "project/traceability/invocations/mastergo-to-lvgl/preflight.json", "build_plan": "project/traceability/invocations/mastergo-to-lvgl/build-plan.json", "build_report": "project/inputs/mastergo-lvgl/page-build-report.json", "verify_report": "project/inputs/mastergo-lvgl/verify-render-report.json", "dedup_plan": "project/inputs/mastergo-lvgl/asset-dedup-plan.json", "refine_report": "project/inputs/mastergo-lvgl/asset-refine-report.json", "mapping_table": "project/specs/mastergo-lvgl/资源命名对照表.md", "ui_ue_mapping_v1": "project/specs/ui-lvgl/pages/*/ui-ue-mapping-v1.md", "dynamic_elements": "project/specs/ui-lvgl/pages/*/dynamic-elements.json"}'
disable-model-invocation: true
metadata:
  opencode/autoinvoke: false
---

# UI-UE MasterGo 切图 → LVGL Designer 还原编排命令

> **定位**：编排薄壳。把切图包解析与像素哈希去重（入库前）、v4 元素表重建（以已验证切图包为金标准）、文档机械校验（健康检查/拼装 diff/白名单/逐元素坐标/冗余/覆盖缺口/墨迹差分）、收工门控（单屏 8 项 + 全库体检）、Designer 工程操作（环境预检 + 素材入库 + 按 z 序建页 + 文本双模式）、双验收（合成差值 + 截图目检）、素材库去重（入库后全链）与资源命名对照表全部下放给各 step cell（运行件随策略自包含），自身只负责流程契约 + 停步判定。产物追溯链：切图包 manifest.json + 图片/z*.png → import_list.json + 唯一 1x 暂存集 → UIUE 元素表 v4（`project/inputs/parsed_ui_ue/ui-v4/`：manifest.json + <屏>.md + <屏>/assets/design/zNNN_*.png + state-visibility.json）+ UE md/transition-index → _verify/ 校验报告树 → gate.json/体检表 → Designer 工程 project/specs/mastergo-lvgl/（.bkprj + assets/ + 导出 C/H）→ 双验收报告 → 素材去重清单 →《资源命名对照表.md》+ ui-lvgl 上游交接件（`project/specs/ui-lvgl/pages/<page>/`：v1 对照表 ui-ue-mapping-v1.md + 动态元素登记 dynamic-elements.json，交下游 ui-lvgl 硬门⑤⑥）。输入物两类：切图包（外部提供，默认根 project/inputs/mastergo-src/）与 UIUE 双文档（project/inputs/parsed_ui_ue/：ui/<域>/<屏>/ 效果图与元素表、ue/<域>/*.md）——**ui 源树归 uiue-parse 独占、本命令只读**，本命令把 ui 树复制为作业树 `project/inputs/parsed_ui_ue/ui-v4/`（本命令独占产出，重建/去重/校验/建页全部作用于它）。Designer 与 MCP 为外部依赖（只读探测、缺失即停并提示用户，不代跑上游）。

## 会话台账（命令级）

命令开头建统一运行态目录并确认**本次 run**（当前 run = runs/ 下字典序最新目录；最新档已有遥测（跑过）或不存在 → 开新档，否则沿用刚建的空档——与 inject --reset 同一新鲜规则，防两写者顺序歧义）：

```bash
RUNS="project/traceability/mastergo-to-lvgl/runs"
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

1. **启动**：`python3 project/traceability/mounts/scripts/inject.py --stage mastergo-to-lvgl --reset` → 返回 **Step 0** 正文。
   ⚠ 首次运行 / 刚 `pack_clear` 后：`project/traceability/mounts/scripts/inject.py`（工作区根相对）尚不存在（类型根是脚本首次运行时才挂的）——改跑**本 skill 自己目录**下的同名文件一次（`.claude/skills/yxspec-mastergo-to-lvgl/scripts/exec-inject/inject.py` 或 `.agents/skills/...`），之后按上式调用。
2. **执行**：只读当前一步正文（每步详情在该步 SKILL 内，本 driver 不展开）；首判输入就绪 → 跑本步逻辑 → 末判产物落盘，未落盘停步重做。
3. **下一步**：`python3 project/traceability/mounts/scripts/inject.py --stage mastergo-to-lvgl --next` → 按 flow 拓扑序发下一步；末步后给 `=== DONE ===`。
4. **判定节点**：正文以「设计内跳转 `<目标步名>`」表达意图（不写命令行）→ 统一跑 `python3 project/traceability/mounts/scripts/inject.py --stage mastergo-to-lvgl --goto <目标步名>`。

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
RID="$(basename "$(ls -1d project/traceability/mastergo-to-lvgl/runs/RUN-* 2>/dev/null | sort | tail -1)")"
python3 project/traceability/mounts/scripts/ledger-report.py --trace project/traceability/mastergo-to-lvgl/runs/$RID/trace.jsonl \
  --metrics project/traceability/mastergo-to-lvgl/runs/$RID/metrics.jsonl \
  --out project/traceability/mastergo-to-lvgl/runs/$RID/run-report.md
```

跑完向用户复述两行：**最慢节点** + **优化候选**。


**close（命令收口）** —— 全部 step `=== DONE ===` 后提交本命令产物（**不 push**），并记完成行。提交范围 = `project/inputs/mastergo-lvgl/asset-dedup-plan.json project/inputs/mastergo-lvgl/asset-import-log.json project/inputs/mastergo-lvgl/asset-refine-report.json project/inputs/mastergo-lvgl/audit/audit-report.json project/inputs/mastergo-lvgl/audit/element-audit.json project/inputs/mastergo-lvgl/gate/gate-index.json project/inputs/mastergo-lvgl/gate/体检表.json project/inputs/mastergo-lvgl/page-build-report.json project/inputs/mastergo-lvgl/rebuild-report.json project/inputs/mastergo-lvgl/staging project/inputs/mastergo-lvgl/verify-render-report.json project/inputs/parsed_ui_ue/transition-index.json project/inputs/parsed_ui_ue/transition-index.md project/inputs/parsed_ui_ue/ui-v4 project/specs/mastergo-lvgl/资源命名对照表.md project/specs/ui-lvgl/pages/*/dynamic-elements.json project/specs/ui-lvgl/pages/*/ui-ue-mapping-v1.md project/traceability/invocations/mastergo-to-lvgl/build-plan.json project/traceability/invocations/mastergo-to-lvgl/preflight.json`（渲染期按各步 io.outputs 派生）；**只 add 清单路径，禁止无路径 `git add -A`**（会扫入源码/无关变更）：

```bash
RUN_ID="$(basename "$(ls -1d project/traceability/mastergo-to-lvgl/runs/RUN-* 2>/dev/null | sort | tail -1)" 2>/dev/null || echo unknown)"
EXIT_PATHS="project/inputs/mastergo-lvgl/asset-dedup-plan.json project/inputs/mastergo-lvgl/asset-import-log.json project/inputs/mastergo-lvgl/asset-refine-report.json project/inputs/mastergo-lvgl/audit/audit-report.json project/inputs/mastergo-lvgl/audit/element-audit.json project/inputs/mastergo-lvgl/gate/gate-index.json project/inputs/mastergo-lvgl/gate/体检表.json project/inputs/mastergo-lvgl/page-build-report.json project/inputs/mastergo-lvgl/rebuild-report.json project/inputs/mastergo-lvgl/staging project/inputs/mastergo-lvgl/verify-render-report.json project/inputs/parsed_ui_ue/transition-index.json project/inputs/parsed_ui_ue/transition-index.md project/inputs/parsed_ui_ue/ui-v4 project/specs/mastergo-lvgl/资源命名对照表.md project/specs/ui-lvgl/pages/*/dynamic-elements.json project/specs/ui-lvgl/pages/*/ui-ue-mapping-v1.md project/traceability/invocations/mastergo-to-lvgl/build-plan.json project/traceability/invocations/mastergo-to-lvgl/preflight.json"
if [ -n "$EXIT_PATHS" ]; then
  git add -A $EXIT_PATHS
  git commit -m "run(mastergo-to-lvgl): <命令标题> — 完成（<关键统计，无则省略>）" \
    || echo "（产物无变更，收口跳过提交）"
else
  echo "（产物清单为空——跳过提交只记台账）"
fi
TR="project/traceability/mastergo-to-lvgl/master.md"
printf '| %s | %s | milestone | 命令收口：产物已提交 | <提交哈希或“无变更”> |\n' "$RUN_ID" "$(date +'%F %T')" >> "$TR"
```

任一步未 DONE 不得收口；snapshot 已先提交过各步产物，此处无变更属正常。


## 下一步建议

_（命令编排图无下游出边——本命令为末端/唯一命令；完成即止）_

- **不自动进入下一阶段**（流程路由由人工裁决或按命令编排出边条件执行；无下一步则完成即止）

**与其它命令的关系（命令编排图）**

_（命令编排图中暂无与本命令相连的命令）_
