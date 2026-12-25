---
name: 'yxspec-swe-analysis'
description: 'PRD 直达 SWE.1 双轨版（MCU/MPU 两份 SW-SRS）：config 生成+双轨拆分+隐性需求可选注入/PRD 解析/锚点预扫/分片确认/逐域 brief/并发派发 worker/确定性合并/V1~V41 终验（含 UI+UE+协议 三源挂钩·触发源闭环·显示层接口闭环）/CR 收尾，主 agent 一次一步派发、每轨跑满全流程。'
principle: '编排薄壳：主 agent 盲执行、一次一步；每步以落盘产物 + 策略 run.py rc 为唯一完成依据。确定性设计——分片/约束/索引全部写在 config 与派生产物中（同 config ⇒ 同 brief ⇒ 同 merge ⇒ 同 verify），AI 自由度仅在 worker 需求分解一步；verify fail==0 才允许收口。双轨机制——gen-config 步产出母版 config（全功能域超集）后按 project/config/swe-track-map.json 拆为 <track>/ 子目录轨 config（域过滤 + 轨文档绑定 + 轨 Scope 约束），后续每步经 bash 序幕的 $SWR/$SRS（由 project/runtime/swe-analysis/track_current 派生）只落本轨目录，spec_id 由 swr_io.load_config 依 config `track` 字段自动追加 -<track> 后缀，两轨产物互不串扰。Gate Check 三项纪律（每阶段执行前完成，禁止跳过）：① 上游产物存在 = 本步 io.inputs 门控自代；② 无 blocking CLQ = gen-config 策略 run.py rc；③ 上游审查已通过 = command-flow 编排图边 when 条件（review verdict ∈ {approved, conditional}）——上游变更后下游产物视为 stale，须重跑到失效点。配置能机械判定非法即直接 block；同层冲突无法机械消解时停步上报（NEEDS_CONTEXT），不猜测。运行态三分区：流程产物落 project/inputs/、遥测落 project/traceability/、留痕与游标落 project/runtime/——禁止 /tmp 与 project/ 外路径。'
inputs: '{"prd": "project/specs/prd/prd-<spec_id>.md", "protocol": "project/inputs/raw/<协议文档>.md", "hw_alloc_mcu": "project/inputs/baselines/<MCU 资源分配表>.md", "hw_alloc_mpu": "project/inputs/baselines/<SOC 资源分配表>.md", "implicit_prd_mcu": "project/inputs/baselines/mcu-implicit-prd.md（可选，存在才引用：MCU 轨产品级隐性软件需求）", "implicit_prd_mpu": "project/inputs/baselines/mpu-implicit-prd.md（可选，存在才引用：MPU 轨产品级隐性软件需求）", "uiue_tree": "project/inputs/parsed_ui_ue（MPU 轨 UI/UE 双树：ue 界面行为事实源 + ui 外观权威源，uiue_tracks 决定注入轨）", "uiue_screen_map": "project/config/uiue-screen-map.json（屏目录→PRD 功能域映射，UI/UE 挂载单源）", "track_map": "project/config/swe-track-map.json"}'
outputs: '{"config_base": "project/inputs/extracted/swe-swr/swe-swr-config.base.yaml", "prd_index_base": "project/inputs/extracted/swe-swr/prd_index.json", "config_per_track": "project/inputs/extracted/swe-swr/<track>/swe-swr-config.yaml（mcu/mpu 各一份）", "per_track_extracts": "project/inputs/extracted/swe-swr/<track>/（anchor_index/shard_plan/brief/worker_prompts/partial/cr-finalize-status）", "srs_mcu": "project/specs/sw-srs/mcu/sw-srs-<裸 spec_id>-mcu.md（+id-map+tbd+verify）", "srs_mpu": "project/specs/sw-srs/mpu/sw-srs-<裸 spec_id>-mpu.md（+id-map+tbd+verify）"}'
disable-model-invocation: true
metadata:
  opencode/autoinvoke: false
---

# SWE.1 软件需求分析编排命令（PRD 直达 · MCU/MPU 双轨版）

> **定位**：编排薄壳。把 gate 判定/config 生成/双轨拆分/PRD 解析/锚点预扫/分片/brief/worker 派发/合并/终验/CR 收尾全部下放给各 step cell（worker role prompt 随策略 assets 自包含，注入制派发），自身只负责流程契约 + 全窗口并发调度 + 失败分诊。追溯链（每轨一套）：prd-{spec_id} → swe-swr-config.base.yaml → swe-track-map.json → <track>/swe-swr-config.yaml → <track>/prd_index.json → <track>/doc_anchor_index.json →（uiue_tracks 轨，V2.20）<track>/uiue_facts.json → <track>/uiue_link_matrix.json + sw-srs/{track}/uiue-link-matrix-*.md（人工过目门）→ <track>/shard_plan.json → <track>/swe-swr-brief-<domain> → <track>/swe-swr-partial-<domain> → sw-srs/{track}/sw-srs-{裸 spec_id}-{track}.md(+id-map+tbd) → verify-{spec_id}-{track} →（显示层接入时）display-api-closure →（CR 场景）cr-{id}-impact.md。需求拆分口径：MCU 轨 = 协处理器（CORTEX-M0/M3，硬件资源扩展——串口/CAN/AD/传感器/按键采集、电源时序、喂狗、升级、UDS）侧需求，事实源 = 通信协议 V2.0 + C25 MCU-IO 资源分配表；MPU 轨 = 主处理器（应用业务/显示/声音/音视频）侧需求，事实源 = 通信协议 V2.0 + C25 SOC 平台逻辑 IO 分配表 + `project/inputs/parsed_ui_ue` UI/UE 双树（仅 mpu 轨挂载，uiue_tracks 控制）；both 域两轨各派各侧。链路完整性（worker 规则 27 + C26）：凡跨处理器数据流/外部输入信号的 FUN，处理规则必须写端到端五段链路——输入源（引脚/报文 ID/业务事件）→ 传输通道与协议（命令码+方向+§锚）→ 本侧接收/采集机制 → 处理逻辑 → 输出去向（MPU 界面锚 UE/UI 屏元素、MCU 锚 GPIO 执行/回执），两轨命令码一致供跨轨追溯。显示层清单单源 = `project/config/uiue-display.json`（gen-config 步注入 / verify 步 V40·V41 闭环消费）；信号绑定表 = `project/config/signal-binding.json`（verify 步 V38·V39 分母）。**产品级隐性需求引用机制**——产品级隐性软件需求文档统一放 `project/inputs/baselines/`，命名 `mcu-implicit-prd.md` / `mpu-implicit-prd.md`（模板与产品 PRD 需求保持一致；定义（暂定方案）= 正向 SW-SRS 与逆向软件需求 `project/design/srs-mcu/`、`project/design/srs-mpu/` 比对得出的隐性软件需求），gen-config 步策略 ④ `config-inject-implicit` 逐轨探测：**存在才引用**（constraint_files 追加 → SW-SRS §3.1「项目级约束」引用链 + 各域 docs[] 追加 → Worker 派生时对照吸收），未产出降级跳过零阻塞、禁止因缺失停步。

## 会话台账（命令级）

命令开头建统一运行态目录并确认**本次 run**（当前 run = runs/ 下字典序最新目录；最新档已有遥测（跑过）或不存在 → 开新档，否则沿用刚建的空档——与 inject --reset 同一新鲜规则，防两写者顺序歧义）：

```bash
RUNS="project/traceability/swe-analysis/runs"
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

**执行流程（driver 循环，主 agent 盲执行；双轨 = 轨外循环 × 步内循环）**

0. **双轨循环（外层，driver 职责）**：本命令按 `project/config/swe-track-map.json` 的 `tracks`（mcu → mpu）逐轨跑满下方 1~4 步循环，每轨产出一套 SW-SRS：
   - 进轨：`mkdir -p project/runtime/swe-analysis && printf '%s' "<track>" > project/runtime/swe-analysis/track_current`（各步 bash 序幕据此派生 $SWR/$SRS 轨目录）
   - 整轨跑完（`=== DONE ===`）→ 收轨：在台账 master.md 记一行轨完成里程碑 → 若还有未跑轨，`--reset` 重开步循环进下一轨
   - 全轨完成 → 跑「收口（命令级）」→ 清轨标：`rm -f project/runtime/swe-analysis/track_current`
   - 轨内失败停步：只影响当前轨，按失败分诊处理；换轨前当前轨必须 DONE 或用户明示跳过
1. **启动**：`python3 project/traceability/mounts/scripts/inject.py --stage swe-analysis --reset` → 返回 **Step 0** 正文。
   ⚠ 首次运行 / 刚 `pack_clear` 后：`project/traceability/mounts/scripts/inject.py`（工作区根相对）尚不存在（类型根是脚本首次运行时才挂的）——改跑**本 skill 自己目录**下的同名文件一次（`.claude/skills/yxspec-swe-analysis/scripts/inject.py` 或 `.agents/skills/...`），之后按上式调用。
2. **执行**：只读当前一步正文（每步详情在该步 SKILL 内，本 driver 不展开）；首判输入就绪 → 跑本步逻辑 → 末判产物落盘，未落盘停步重做。gen-config 是唯一同时产出母版与两轨 config 的步骤；其余步骤天然只作用于当前轨（$SWR/$SRS 已轨化）。
3. **下一步**：`python3 project/traceability/mounts/scripts/inject.py --stage swe-analysis --next` → 按 flow 拓扑序发下一步；末步后给 `=== DONE ===`。
4. **判定节点**：正文以「设计内跳转 `<目标步名>`」表达意图（不写命令行）→ 统一跑 `python3 project/traceability/mounts/scripts/inject.py --stage swe-analysis --goto <目标步名>`。

**禁止任意跳步/合并**：脚本一次只发一步（纯发纸，不判完成）；本步未完成不得 `--next`，完成判定由 step 自己首尾自判。**禁止跨轨混合**：同一时刻只有一条轨在跑，禁止两轨步骤交错执行（游标/幂等过滤都按单轨设计）。


## 步协议（每步收尾通用纪律）

> **步协议（每步收尾通用纪律）**——命令见各步正文，步尾「按总纲 §步协议 收尾」即指本节；字段细则、可选参数与回滚配方在 project/traceability/mounts/references/step-protocol.md（按需读取）。

**台账**：post 通过后必须追加一行；append-only，重跑记新行；post 未通过停步也照记一行 `--signal other --note "<停步原因>"`，不得空缺；计数抄本步 run.py 的 `--json` 输出（机械值），没吐的字段填 0。

**快照**：只提交本步产物；零产物步无快照；幂等重跑无变更、不在 git 仓一律记行且 rc=0 不停步。

**失败埋点**：任何失败先记 fault 再停步（不记就停 = 丢现场）；记录前先读 project/traceability/mounts/references/step-protocol.md 的埋点节（severity/category 字段纪律与可选参数）。

**gate/post**：缺任一输入/产物停步，不得自报完成；以落盘产物为唯一完成依据。


## 收口（命令级）

**run-report（收口报告，先于 git 提交）** —— 汇总本次 run 遥测成人读报告（每步耗时/规模/跳过/优化信号、最慢节点、优化候选；数据源缺失自动降级）。数据取当前 run 目录（runs/ 下字典序最新）：

```bash
RID="$(basename "$(ls -1d project/traceability/swe-analysis/runs/RUN-* 2>/dev/null | sort | tail -1)")"
python3 project/traceability/mounts/scripts/ledger-report.py --trace project/traceability/swe-analysis/runs/$RID/trace.jsonl \
  --metrics project/traceability/swe-analysis/runs/$RID/metrics.jsonl \
  --out project/traceability/swe-analysis/runs/$RID/run-report.md
```

跑完向用户复述两行：**最慢节点** + **优化候选**。


**close（命令收口，双轨全部 DONE 后执行一次）** —— 全轨 step `=== DONE ===` 后提交本命令产物（**不 push**），并记完成行。提交范围 = `project/inputs/extracted/swe-swr project/specs/sw-srs`（父目录覆盖母版 + 两轨全部产物）；**只 add 清单路径，禁止无路径 `git add -A`**（会扫入源码/无关变更）：

```bash
RUN_ID="$(basename "$(ls -1d project/traceability/swe-analysis/runs/RUN-* 2>/dev/null | sort | tail -1)" 2>/dev/null || echo unknown)"
EXIT_PATHS="project/inputs/extracted/swe-swr project/specs/sw-srs"
if [ -n "$EXIT_PATHS" ]; then
  git add -A $EXIT_PATHS
  git commit -m "run(swe-analysis): <命令标题> — 完成（<关键统计，无则省略>）" \
    || echo "（产物无变更，收口跳过提交）"
else
  echo "（产物清单为空——跳过提交只记台账）"
fi
rm -f project/runtime/swe-analysis/track_current
TR="project/traceability/swe-analysis/master.md"
printf '| %s | %s | milestone | 命令收口：产物已提交 | <提交哈希或“无变更”> |\n' "$RUN_ID" "$(date +'%F %T')" >> "$TR"
```

任一步未 DONE 不得收口；snapshot 已先提交过各步产物，此处无变更属正常。


## 下一步建议

- 若 `project/specs/sw-srs/mcu/sw-srs-{裸 spec_id}-mcu.md` 与 `project/specs/sw-srs/mpu/sw-srs-{裸 spec_id}-mpu.md` 两份主文档 + id-map 齐落盘，且两轨 `verify-{spec_id}-{track}.md` 均 rc=0 → 建议执行 `/yxspec:swe-arch`（分 MCU/MPU 双份承接）

- **不自动进入下一阶段**（流程路由由人工裁决或按命令编排出边条件执行；无下一步则完成即止）

**与其它命令的关系（命令编排图）**

| 方向 | 命令 | 路由条件 |
|---|---|---|
| 下游 | /yxspec:swe-arch | 双轨 sw-srs-{spec_id}-{mcu,mpu}.md + id-map 齐落盘且两轨 verify rc=0 |
| 上游 | /yxspec:sys-arch | sys-arch-{spec_id}.md 落盘且 review-sys_arch verdict ∈ {approved, conditional} |

## V2 变更记录（2026-10-08）
- 新增原则 28「跨轨归属与越侧标记」：越侧 SWR 不删除，标题标 `[跨轨归属 X 轨承载，本轨无需实现]` + 约束条件裁决指向；商业指标 / PRD 不符各有标记。
- `config-split-tracks.py`：每域 `constraint_focus` 首段写入轨别职责边界（`TRACK_BOUNDARY`）与标记规则。
- `merger.py`：「无需实现」归档识别覆盖全部标记家族（不再仅 PRD 不符一种）。
- 新增 `scripts/cross_track_gate.py`，挂入 08-verify「cross-track」策略（X1–X4 fail 阻断，W1/W2 warn）。
