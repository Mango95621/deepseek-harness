---
name: 'yxspec-swe-arch-if'
description: 'SWE.3 四阶段：public API 分片规划 / IF-MOD 分支生成 / IF-INDEX+共享类型聚合 / 契约注册表与 CR 链尾收尾，主 agent 一次一步派发。'
principle: '编排薄壳：主 agent 盲执行、一次一步；每步以落盘产物 + 策略 rc 为唯一完成依据；质量门由 worker 自检 + 确定性脚本裁决（IG1~IG7 / validation 三态），编排层只读结果做继续/重试/停步判定。❄ 上游契约（sw-arch-if-contract.json / mod-swr-mapping.json）全程只读，架构未冻结（freeze.confirmed != true）禁止提取接口。'
inputs: '{"if_contract": "project/inputs/extracted/swe-arch/<track>/sw-arch-if-contract.json", "mapping": "project/inputs/extracted/swe-arch/<track>/mod-swr-mapping.json", "if_plan": "project/inputs/extracted/swe-arch/<track>/sw-if-plan.json", "spawn_dir": "project/inputs/extracted/swe-arch/<track>/.spawn", "if_mod_dir": "project/specs/sw-arch/<track>/sw-if", "sw_arch_doc": "project/specs/sw-arch/<track>/", "if_index": "project/specs/sw-arch/<track>/sw-if", "shared_types": "project/specs/sw-arch/<track>/sw-shared-types.md", "arch_modules": "project/inputs/extracted/swe-arch/<track>/sw-arch-modules.json", "uiue_api_source": "project/config/uiue-api-source.json（可选，UIUE 接口事实源配置：源工程 uiue-ui-source；缺失或源不存在 → UF(uiue_api_source_missing) 零阻塞）", "uiue_api_facts": "project/inputs/extracted/swe-arch/<track>/uiue-api-facts.json（可选，if-plan 步由 uiue_api_extract.py 机械提取；UIUE/HMI 模块接口候选与命名核对源，契约断言 if_contract ❄ 仍为权威）"}'
outputs: '{"if_plan": "project/inputs/extracted/swe-arch/<track>/sw-if-plan.json", "spawn_dir": "project/inputs/extracted/swe-arch/<track>/.spawn", "if_mod_dir": "project/specs/sw-arch/<track>/sw-if", "if_index": "project/specs/sw-arch/<track>/sw-if", "shared_types": "project/specs/sw-arch/<track>/sw-shared-types.md", "registry": "project/specs/sw-arch", "cr_probe": "project/inputs/extracted/swe-arch/<track>/registry-cr-probe.json", "uiue_api_facts": "project/inputs/extracted/swe-arch/<track>/uiue-api-facts.json", "uiue_api_contract": "project/specs/sw-arch/<track>/sw-uiue-api-contract-<spec_id>.json"}'
disable-model-invocation: true
metadata:
  opencode/autoinvoke: false
---

# SWE.3 软件接口规范编排命令

> **定位**：编排薄壳。把契约断言/分片规划/IF-MOD 分支生成/索引聚合/共享类型三区/注册表生成/CR 链尾回填全部下放给各 step cell（worker role prompt 随策略 assets 自包含，注入制派发），自身只负责流程契约 + sliding-window 调度 + 降级判定。追溯链：sw-arch-if-contract.json（❄）→ sw-if-plan.json → sw-if-{spec}-if-mod-{nnn}.md ×N → sw-if-{spec}-index.md + sw-shared-types.md → sw-contract-registry-{spec}.json（下游 swe-coding-plan 消费）。
>
> **双轨（MCU/MPU）**：本命令全程按 `<track>` 参数化（steps 读 `project/runtime/swe-arch/track_current`），合法值 = `mcu` / `mpu`（轨别归属权威 = `project/config/swe-track-map.json`，tracks 域判定 + 各轨事实源绑定；上游 swe-arch 按轨分别产出到 `project/inputs/extracted/swe-arch/<track>/` 与 `project/specs/sw-arch/<track>/`）。MCU 轨与 MPU 轨各跑一遍本命令（同 spec_id 不同 track 子目录），IF Worker 落码口径参照 编码规则 §0 域路由（mcu → c-mcu 域、mpu → cpp-mpu 域）。

## 会话台账（命令级）

命令开头建统一运行态目录并确认**本次 run**（当前 run = runs/ 下字典序最新目录；最新档已有遥测（跑过）或不存在 → 开新档，否则沿用刚建的空档——与 inject --reset 同一新鲜规则，防两写者顺序歧义）：

```bash
RUNS="project/traceability/swe-arch-if/runs"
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

1. **启动**：`python3 project/traceability/mounts/scripts/inject.py --stage swe-arch-if --reset` → 返回 **Step 0** 正文。
   ⚠ 首次运行 / 刚 `pack_clear` 后：`project/traceability/mounts/scripts/inject.py`（工作区根相对）尚不存在（类型根是脚本首次运行时才挂的）——改跑**本 skill 自己目录**下的同名文件一次（`.claude/skills/yxspec-swe-arch-if/scripts/exec-inject/inject.py` 或 `.agents/skills/...`），之后按上式调用。
2. **执行**：只读当前一步正文（每步详情在该步 SKILL 内，本 driver 不展开）；首判输入就绪 → 跑本步逻辑 → 末判产物落盘，未落盘停步重做。
3. **下一步**：`python3 project/traceability/mounts/scripts/inject.py --stage swe-arch-if --next` → 按 flow 拓扑序发下一步；末步后给 `=== DONE ===`。
4. **判定节点**：正文以「设计内跳转 `<目标步名>`」表达意图（不写命令行）→ 统一跑 `python3 project/traceability/mounts/scripts/inject.py --stage swe-arch-if --goto <目标步名>`。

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
RID="$(basename "$(ls -1d project/traceability/swe-arch-if/runs/RUN-* 2>/dev/null | sort | tail -1)")"
python3 project/traceability/mounts/scripts/ledger-report.py --trace project/traceability/swe-arch-if/runs/$RID/trace.jsonl \
  --metrics project/traceability/swe-arch-if/runs/$RID/metrics.jsonl \
  --out project/traceability/swe-arch-if/runs/$RID/run-report.md
```

跑完向用户复述两行：**最慢节点** + **优化候选**。


**close（命令收口）** —— 全部 step `=== DONE ===` 后提交本命令产物（**不 push**），并记完成行。提交范围 = `project/inputs/extracted/swe-arch/<track>/.spawn project/inputs/extracted/swe-arch/<track>/registry-cr-probe.json project/inputs/extracted/swe-arch/<track>/sw-if-plan.json project/specs/sw-arch`（渲染期按各步 io.outputs 派生）；**只 add 清单路径，禁止无路径 `git add -A`**（会扫入源码/无关变更）：

```bash
RUN_ID="$(basename "$(ls -1d project/traceability/swe-arch-if/runs/RUN-* 2>/dev/null | sort | tail -1)" 2>/dev/null || echo unknown)"
EXIT_PATHS="project/inputs/extracted/swe-arch/<track>/.spawn project/inputs/extracted/swe-arch/<track>/registry-cr-probe.json project/inputs/extracted/swe-arch/<track>/sw-if-plan.json project/inputs/extracted/swe-arch/<track>/uiue-api-facts.json project/inputs/extracted/swe-arch/<track>/uiue-api-digest.json project/inputs/extracted/swe-arch/<track>/uiue-plan-check.json project/specs/sw-arch"
# UIUE 产物仅在源工程可用时存在：只纳入实际存在的路径（git add 遇到不存在的 pathspec 会整体失败）
EXIST=""
for p in $EXIT_PATHS; do [ -e "$p" ] && EXIST="$EXIST $p"; done
EXIT_PATHS="$EXIST"
if [ -n "$EXIT_PATHS" ]; then
  git add -A $EXIT_PATHS
  git commit -m "run(swe-arch-if): <命令标题> — 完成（<关键统计，无则省略>）" \
    || echo "（产物无变更，收口跳过提交）"
else
  echo "（产物清单为空——跳过提交只记台账）"
fi
TR="project/traceability/swe-arch-if/master.md"
printf '| %s | %s | milestone | 命令收口：产物已提交 | <提交哈希或“无变更”> |\n' "$RUN_ID" "$(date +'%F %T')" >> "$TR"
```

任一步未 DONE 不得收口；snapshot 已先提交过各步产物，此处无变更属正常。


## 下一步建议

- 若 采用 UI↔LVGL 触发绑定支线（next 权威映射表序 8a，直接承接 swe_arch_if） → 建议执行 `/yxspec:ui-lvgl`

- **不自动进入下一阶段**（流程路由由人工裁决或按命令编排出边条件执行；无下一步则完成即止）

**与其它命令的关系（命令编排图）**

| 方向 | 命令 | 路由条件 |
|---|---|---|
| 下游 | /yxspec:ui-lvgl | 采用 UI↔LVGL 触发绑定支线（next 权威映射表序 8a，直接承接 swe_arch_if） |
| 上游 | /yxspec:swe-arch | sw-arch-{spec_id}.md + sw-arch-if-contract.json 落盘且双冻结 confirmed（mapping+contract）；此边即原 swe-arch-run 命令的遗产（断言已收编 contract 步） |
