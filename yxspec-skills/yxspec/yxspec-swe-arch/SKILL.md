---
name: 'yxspec-swe-arch'
description: '五阶段架构设计（仅由用户显式调用）：SWR→模块映射 / 实现度精判 / 双冻结（映射冻结 + 契约冻结）/ 架构文档生成 + CR 收尾，主 agent 一次一步派发。'
principle: '编排薄壳：主 agent 盲执行、一次一步；每步以落盘产物 + 策略 rc 为唯一完成依据；质量门由 worker 自检 + 确定性脚本裁决，编排层只读结果做继续/重试/停步判定。两个冻结点（freeze/contract）必须主会话等用户确认，禁止委派 subagent 代确认、禁止自动跳过，连跑亦不豁免。Gate Check 三项全过才可进入本阶段（禁跳过阶段审查执行下游）。能机械判定的非法配置直接阻断；同层冲突无法机械消解时停步上报（不确定即停 = 源 Authority 的 NEEDS_CONTEXT 语义），不得合成成功。'
inputs: '{"srs_dir": "project/specs/sw-srs", "implicit_swr_srs_mcu": "project/inputs/baselines/mcu-implicit-swr_srs.md（存在即强制承载：MCU 轨**软件级**隐性软件需求，定义 = 正向 SW-SRS 与逆向 SRS 逐域比对产出（口径「逆向有、正向无」），与其平行独立不合并；映射步 ⑩ 逐条分配承载台账 implicit-coverage.json，03-freeze ① 与 05-docgen ⑦ 硬门；缺失降级记 UF：implicit_swr_srs_missing）", "implicit_swr_srs_mpu": "project/inputs/baselines/mpu-implicit-swr_srs.md（存在即强制承载：MPU 轨软件级隐性软件需求，同口径；映射步 ⑩ 逐条分配承载台账，03-freeze ① 与 05-docgen ⑦ 硬门；缺失降级记 UF：implicit_swr_srs_missing）", "arch_constraints_mcu": "project/design/arch-constraints-mcu.md（可选，缺失降级记 UF：MCU 轨架构约束）", "arch_constraints_mpu": "project/design/arch-constraints-mpu.md（可选，缺失降级记 UF：MPU 轨架构约束）", "ai_friendly_arch_mcu": "project/design/ai-friendly-arch-mcu.md（可选，缺失降级记 UF：MCU AI 友好架构评审）", "ai_friendly_arch_mpu": "project/design/ai-friendly-arch-mpu.md（可选，缺失降级记 UF：MPU AI 友好架构评审）", "clq_index": "project/inputs/clarify/clq_index.json", "baseline_dir": "project/inputs/baselines", "source_root": "按轨取自 project/config/swe-arch-tracks.json（arch_track_cfg.py；MPU = project/source/mpu/app，MCU = project/source/mcu/app，各含多子树盘点根与预编译库声明；配置缺失回退 MPU 默认）", "arch_tracks": "project/config/swe-arch-tracks.json（每轨 baseline_doc / features_dirs / sdk_dirs / sdk_modules / src_root / user_constraints）", "mapping": "project/inputs/extracted/swe-arch/<track>/mod-swr-mapping.json", "code_inventory": "project/inputs/extracted/swe-arch/<track>/code-module-inventory.json", "baseline_modules": "project/inputs/extracted/swe-arch/<track>/baseline-modules.json", "impl_candidates": "project/inputs/extracted/swe-arch/<track>/swr-impl-candidates.json", "impl_symbols": "project/inputs/extracted/swe-arch/<track>/swr-impl-symbols.json", "framework_preview": "project/inputs/extracted/swe-arch/<track>/sw-arch-framework-preview.md", "mapping_review": "project/inputs/extracted/swe-arch/<track>/sw-arch-mapping-review.md", "sw_arch_doc": "project/specs/sw-arch/<track>/"}'
outputs: '{"mapping": "project/inputs/extracted/swe-arch/<track>/mod-swr-mapping.json", "baseline_modules": "project/inputs/extracted/swe-arch/<track>/baseline-modules.json", "code_inventory": "project/inputs/extracted/swe-arch/<track>/code-module-inventory.json", "impl_candidates": "project/inputs/extracted/swe-arch/<track>/swr-impl-candidates.json", "impl_symbols": "project/inputs/extracted/swe-arch/<track>/swr-impl-symbols.json", "framework_preview": "project/inputs/extracted/swe-arch/<track>/sw-arch-framework-preview.md", "mapping_review": "project/inputs/extracted/swe-arch/<track>/sw-arch-mapping-review.md", "sw_arch_doc": "project/specs/sw-arch/<track>/", "if_contract": "project/inputs/extracted/swe-arch/<track>/sw-arch-if-contract.json", "arch_modules": "project/inputs/extracted/swe-arch/<track>/sw-arch-modules.json", "stub_check": "project/inputs/extracted/swe-arch/<track>/cr-finalize-status.json"}'
disable-model-invocation: true
metadata:
  opencode/autoinvoke: false
---

# SWE.2 软件架构设计编排命令

> **定位**：编排薄壳。把 Gate Check（含上游审查门）/CLQ 门禁/基线盘点/骨架/分片映射/实现度精判/冻结盖章/契约分析与证据缓存/文档生成/CR 收尾全部下放给各 step cell（worker role prompt 随策略 assets 自包含，注入制派发），自身只负责流程契约 + sliding-window 调度 + 冻结点交互。需求参照 = yxspec-swe-analysis 产出的**正向 SW-SRS**（`project/specs/sw-srs`，MCU/MPU 双轨分份承接）+ **软件级隐性软件需求**（`project/inputs/baselines/mcu-implicit-swr_srs.md` / `mpu-implicit-swr_srs.md`——定义 = 正向 SW-SRS 与逆向软件需求（`project/design/srs-mcu` / `srs-mpu`）**逐域比对**产出的隐性软件需求，判定口径「**单向：逆向有、正向无**」（基线已实现/已交付但正向需求未言明的行为契约），文档模板与**正向 SW-SRS 一致**、与其**平行独立不合并**（两者取并集为本轨完整软件需求集）；按本次承接轨绑定取用，MCU 轨读 `mcu-implicit-swr_srs.md`、MPU 轨读 `mpu-implicit-swr_srs.md`），**与正向 SW-SRS 并列**是 mapping 裁决「该模块架构须承载的隐性能力」/ user-constraints 约束源的**第二需求输入**；架构约束参照 = `project/design/arch-constraints-mcu.md` / `arch-constraints-mpu.md`（架构约束）+ `project/design/ai-friendly-arch-mcu.md` / `ai-friendly-arch-mpu.md`（AI 友好架构评审），四份按本次承接轨绑定取用（MCU 轨读 `-mcu`、MPU 轨读 `-mpu`），是 mapping 裁决 / user-constraints 约束源 / docgen 符合性核对的通用输入——**两类参照均「存在才参照，缺失降级记 UF 零阻塞」**（隐性需求与架构约束未产出属正常路径，不得停步）。追溯链：SW-SRS → mod-swr-mapping.json（impl_status 回写 + module_action 回填）→ preview/review（❄冻结）→ cross_module_contract（❄冻结）→ sw-arch-{spec}.md + sw-arch-if-contract.json + sw-arch-modules.json →（CR 场景）cr-{id}-impact.md + 变更历史版本行。

## 会话台账（命令级）

命令开头建统一运行态目录并确认**本次 run**（当前 run = runs/ 下字典序最新目录；最新档已有遥测（跑过）或不存在 → 开新档，否则沿用刚建的空档——与 inject --reset 同一新鲜规则，防两写者顺序歧义）：

```bash
RUNS="project/traceability/swe-arch/runs"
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

0. **双轨循环（外层，driver 职责）**：本命令按 `project/config/swe-track-map.json` 的 `tracks`（mcu → mpu）逐轨跑满下方 1~4 步循环，每轨产出一套 SW-ARCH（`sw-arch-<spec>-<track>.md` + `<track>/` 中间产物）：
   - **进轨**：`mkdir -p project/runtime/swe-arch && printf '%s' "<track>" > project/runtime/swe-arch/track_current`（各步 bash 序幕据此派生本轨目录 `project/inputs/extracted/swe-arch${TRACK:+/$TRACK}` 与文档 `sw-arch/<track>/`）
   - 整轨跑完（`=== DONE ===`）→ 收轨：在台账 master.md 记一行轨完成里程碑 → 若还有未跑轨，`--reset` 重开步循环进下一轨
   - 全轨完成 → 跑「收口（命令级）」→ 清轨标：`rm -f project/runtime/swe-arch/track_current`
   - 轨内失败停步：只影响当前轨，按失败分诊处理；换轨前当前轨必须 DONE 或用户明示跳过
1. **启动**：`python3 project/traceability/mounts/scripts/inject.py --stage swe-arch --reset` → 返回 **Step 0** 正文。
   ⚠ 首次运行 / 刚 `pack_clear` 后：`project/traceability/mounts/scripts/inject.py`（工作区根相对）尚不存在（类型根是脚本首次运行时才挂的）——改跑**本 skill 自己目录**下的同名文件一次（`.claude/skills/yxspec-swe-arch/scripts/exec-inject/inject.py` 或 `.agents/skills/...`），之后按上式调用。
2. **执行**：只读当前一步正文（每步详情在该步 SKILL 内，本 driver 不展开）；首判输入就绪 → 跑本步逻辑 → 末判产物落盘，未落盘停步重做。
3. **下一步**：`python3 project/traceability/mounts/scripts/inject.py --stage swe-arch --next` → 按 flow 拓扑序发下一步；末步后给 `=== DONE ===`。
4. **判定节点**：正文以「设计内跳转 `<目标步名>`」表达意图（不写命令行）→ 统一跑 `python3 project/traceability/mounts/scripts/inject.py --stage swe-arch --goto <目标步名>`。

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
RID="$(basename "$(ls -1d project/traceability/swe-arch/runs/RUN-* 2>/dev/null | sort | tail -1)")"
python3 project/traceability/mounts/scripts/ledger-report.py --trace project/traceability/swe-arch/runs/$RID/trace.jsonl \
  --metrics project/traceability/swe-arch/runs/$RID/metrics.jsonl \
  --out project/traceability/swe-arch/runs/$RID/run-report.md
```

跑完向用户复述两行：**最慢节点** + **优化候选**。


**close（命令收口）** —— 全部 step `=== DONE ===` 后提交本命令产物（**不 push**），并记完成行。提交范围 = `project/inputs/extracted/swe-arch/{mcu,mpu} project/specs/sw-arch`（双轨产物；各轨 JSON 落 `<track>/`，文档落 `project/specs/sw-arch/<track>/`）（渲染期按各步 io.outputs 派生）；**只 add 清单路径，禁止无路径 `git add -A`**（会扫入源码/无关变更）：

```bash
RUN_ID="$(basename "$(ls -1d project/traceability/swe-arch/runs/RUN-* 2>/dev/null | sort | tail -1)" 2>/dev/null || echo unknown)"
EXIT_PATHS="project/inputs/extracted/swe-arch/mcu project/inputs/extracted/swe-arch/mpu project/specs/sw-arch"
if [ -n "$EXIT_PATHS" ]; then
  git add -A $EXIT_PATHS
  git commit -m "run(swe-arch): <命令标题> — 完成（<关键统计，无则省略>）" \
    || echo "（产物无变更，收口跳过提交）"
else
  echo "（产物清单为空——跳过提交只记台账）"
fi
TR="project/traceability/swe-arch/master.md"
printf '| %s | %s | milestone | 命令收口：产物已提交 | <提交哈希或“无变更”> |\n' "$RUN_ID" "$(date +'%F %T')" >> "$TR"
```

任一步未 DONE 不得收口；snapshot 已先提交过各步产物，此处无变更属正常。


## 下一步建议

- 若 sw-arch-{spec_id}.md + sw-arch-if-contract.json 落盘且双冻结 confirmed（mapping+contract）；此边即原 swe-arch-run 命令的遗产（断言已收编 contract 步） → 建议执行 `/yxspec:swe-arch-if`

- **不自动进入下一阶段**（流程路由由人工裁决或按命令编排出边条件执行；无下一步则完成即止）

**与其它命令的关系（命令编排图）**

| 方向 | 命令 | 路由条件 |
|---|---|---|
| 下游 | /yxspec:swe-arch-if | sw-arch-{spec_id}.md + sw-arch-if-contract.json 落盘且双冻结 confirmed（mapping+contract）；此边即原 swe-arch-run 命令的遗产（断言已收编 contract 步） |
| 上游 | /yxspec:swe-analysis | sw-srs-{spec_id}.md + id-map 落盘且 verify-{spec_id}.md rc=0 |

## V2 变更记录（2026-10-08）
- 新增 `scripts/arch_consistency_gate.py`（C1–C7），挂入 05-docgen ④b：映射 / 契约 / sw-arch-modules / 架构文档 / SRS 标记五方一致性阻塞校验。
- `rules/consistency-gates.md` 新增 arch-consistency 段（阻塞类，区别于零阻塞 UF 桶）。
- 冻结修订记录（freeze.cross_track_revision）未纳入本版，仍需人工在 04-contract 冻结步骤确认；本门禁只判定 `freeze.confirmed`。
