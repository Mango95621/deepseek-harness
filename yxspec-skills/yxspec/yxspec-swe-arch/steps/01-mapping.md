
> **本步原则**：直接语义映射，禁止 ID 字符串匹配预计算；primary 必须落业务编排模块（默认 APP 层），SRV/HAL/BSP 不承载业务 primary；worker 禁止新建 MOD-ID（只提 proposal，主会话合并后统一分配）、不手填 module_action（该字段由 scan_arch.py:auto_module_action() 经 mapping-validate --fix 就地回填，worker 只填 primary + rationale）。有限状态回报（summary JSON 含 self_check），遇需架构决策/上下文不足时停下以 failed/BLOCKED 上报不猜测（超裁升级）；分片失败 retry 1 次仍败 → 该片回退主会话串行 + UF 继续；preview 已冻结（freeze_status: confirmed）时本步禁止重入，需显式 --rebuild 授权；Gate Check 三项全过才可进入（禁跳过阶段审查执行下游）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-arch --node mapping \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控，mapping 本地）** —— 硬输入缺失停步补料；基线/源码是降级输入（本步 io 契约：「缺 = 首次项目，降级零阻塞」），缺失**不停步**。

硬输入（缺任一 → 停步补料，不得空跑）：

```bash
for p in project/specs/sw-srs project/inputs/clarify/clq_index.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 硬输入就绪（SW-SRS + CLQ 索引）"
```

降级输入（绿地/首次项目合法缺省；缺任一 → 记 UF(`baseline_sw_arch_missing`) 后继续，基线/源码盘点按本步 ② 的无基线降级路径执行，**禁止因缺失停步**）：

```bash
# 本轨源码根/基线经 arch_track_cfg.py 读 project/config/swe-arch-tracks.json（V2.20；配置缺失回退 MPU 旧默认）
SRC_ROOT="$(python3 .agents/skills/yxspec-swe-arch/scripts/arch_track_cfg.py --field src_root)"
for p in project/inputs/baselines "$SRC_ROOT"; do
  [ -e "$p" ] || echo "gate: $p 缺席 → 无基线/无源码降级，记 UF 后继续（零阻塞）"
done
```

架构约束参照（项目级可选输入，按本次承接轨绑定：MCU 轨读 `-mcu`、MPU 轨读 `-mpu`；缺任一 → 记 UF(`arch_constraints_missing`) 后继续，**禁止因缺失停步**）——存在时作为 ③ 项目固定架构约束源 + ⑦ proposal 裁决依据：

```bash
for p in project/design/arch-constraints-mcu.md project/design/arch-constraints-mpu.md \
         project/design/ai-friendly-arch-mcu.md project/design/ai-friendly-arch-mpu.md; do
  [ -e "$p" ] || echo "gate: $p 缺席 → 架构约束/AI 友好架构未交付，记 UF(arch_constraints_missing) 后继续（零阻塞）"
done
```

**软件级隐性需求参照（第二需求输入，按本次承接轨绑定：MCU 轨读 `project/inputs/baselines/mcu-implicit-swr_srs.md`、MPU 轨读 `project/inputs/baselines/mpu-implicit-swr_srs.md`；定义 = 正向 SW-SRS 与逆向软件需求（`project/design/srs-mcu` / `srs-mpu`）**逐域比对**产出的隐性软件需求——判定口径「**单向：逆向有、正向无**」，即基线已实现/已交付但正向需求未言明的行为契约；文档模板与**正向 SW-SRS 一致**，与 `project/specs/sw-srs/<track>/` 正向 SW-SRS **平行独立、不合并、不覆盖**，两者取并集为本轨完整软件需求集；缺 → 记 UF(`implicit_swr_srs_missing`) 后继续，**禁止因缺失停步**）**——存在时与正向 SW-SRS **并列作为映射的第二需求输入**，作为 ③ 需求侧约束源 + ⑦ proposal 裁决依据（该模块架构须承载的隐性能力，避免基线既有契约在架构层丢失）：

```bash
for p in project/inputs/baselines/mcu-implicit-swr_srs.md project/inputs/baselines/mpu-implicit-swr_srs.md; do
  [ -e "$p" ] || echo "gate: $p 缺席 → 软件级隐性需求未产出，记 UF(implicit_swr_srs_missing) 后继续（零阻塞）"
done
```

**策略：shard-parallel（SWR→模块语义映射，分片并发）** —— 前置门禁（Gate Check 三项 + 布局污染门）→
基线/源码盘点 → 骨架 → 连续区间分片 → sliding-window 并发派发 mapping worker → 合并冲突检测 →
proposal 裁决 + module_action 自动回填（`mapping-validate --fix`）。
映射硬规则（primary 分层归属 / 跨模块归属 / 协议内聚 §C.6（组包/解包集中律）/ 负载消化层级 §C.7
（拆文件不拆模块）/ 模块粒度 / module_action 判定 / 零阻塞降级）见
`project/traceability/mounts/rules/`（mapping-rules / module-action / module-granularity / zero-block-policy）。

**① 前置门禁（Gate Check，三项全过才可进入）**（确定性脚本，rc≠0 停步——含旧 gate_arch 反向重入守卫与 CLQ blocking 判定）：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch/scripts/mapping-shard-parallel.py --mode entry \
  --mapping $EX/mod-swr-mapping.json --spawn-dir $EX/.spawn \
  --preview $EX/sw-arch-framework-preview.md \
  --srs-dir project/specs/sw-srs --srs-pattern "*.md" \
  --srs-exclude-prefixes "verify-,tbd-,id-map-,review-,uiue-" \
  --review-glob "project/specs/sw-srs/review-swe_analysis-*.md" \
  --review-verdicts "approved,conditional" \
  --clq-index project/inputs/clarify/clq_index.json --json

# Gate Check 布局污染门（旧 $SCAN layout-check --phase pre：禁旧顶层 SW-IF 路径继续承载文档）
python3 .agents/skills/yxspec-swe-arch/scripts/mapping_shard_parallel_scan_arch.py layout-check --spec <spec_id> --phase pre --strict --pretty
```

三项 = ① 上游产物存在（SW-SRS 主文档 `project/specs/sw-srs/<spec_id>.md`——**裸名，SI-19**，排除
verify-/tbd-/id-map-/review- 伴生文件）；② 无 blocking CLQ；③ 上游审查已通过（
`project/specs/sw-srs/review-swe_analysis-*.md` 最新一份 verdict ∈ approved,conditional）。
rc=2（重入守卫 / SW-SRS 缺失 / 上游审查未过 / CLQ 索引缺失）→ 停步，按 stderr 修复后重入；rc=1（存在未关闭
blocking CLQ）→ 停步走 clarify 关闭后重入。已冻结（preview 含 `freeze_status: confirmed`）→ 禁止重入本步，
需显式 `--rebuild` 授权后删 preview 冻结标记再跑。**禁止跳过 Gate Check；禁止在未完成阶段审查的情况下执行
下游阶段**（上游变更后下游产物标 stale）。

**② 基线/源码盘点**（幂等：`project/inputs/extracted/swe-arch/baseline-modules.json` / `project/inputs/extracted/swe-arch/code-module-inventory.json` 已存在则跳过）：
基线架构文档 = 本轨 `arch_track_cfg.py --field baseline_doc`（`project/config/swe-arch-tracks.json` 按轨声明，**双轨各取本轨基线**——两轨合并视图（如 baselines_zonghe）MOD-ID 冲突，禁止作单轨基线；非空且文件存在时直接绑定）；为空 → **两段解析**：
1. 首选配置路径 `project/inputs/baselines/基线产品软件架构详设docs/SW-ARCH-*.md`
   （`ls -1 … | sort | tail -1` 取字典序末位）；
2. 首选路径无命中（目录缺失 / 为空 / glob 不匹配）→ 兜底 **Glob 发现**：
   `project/inputs/baselines/**/SW-ARCH-*.md`（含子目录逐层发现），按**全路径字典序末位**取
   确定性唯一候选——基线实际常比配置路径深一层（即 `<基线包名>/<sw_arch_docs_dir>/` 形态，
   具体包名随项目而变，正文一律不写死），故禁用「配置路径恰好等于基线位置」的假设；
3. 两段皆空 → 首次项目合法无基线：记 UF(`baseline_sw_arch_missing`) 后按无基线模式继续；
   baseline_root 下确有基线目录但两段均无 SW-ARCH → 停步列出候选，禁静默 no-baseline；
SWR 语义来源 = 本轨主文档 `project/specs/sw-srs/<track>/sw-srs-<裸 spec_id>-<track>.md`（双轨布局 B；单轨回退 `project/specs/sw-srs/<spec_id>.md`）（**裸名主文档，SI-19**；排除 verify-/tbd-/id-map-/
review- 前缀伴生文件）全文。盘点两条命令（失败均降级空清单 + UF(`baseline_toolchain_error`) + continue，零阻塞）：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
BASELINE_ARCH="${BASELINE_ARCH:-$(python3 .agents/skills/yxspec-swe-arch/scripts/arch_track_cfg.py --field baseline_doc)}"
python3 .agents/skills/yxspec-swe-arch/scripts/mapping_shard_parallel_scan_arch.py parse-baseline-modules \
  --baseline-doc "$BASELINE_ARCH" --out $EX/baseline-modules.json --pretty
# 盘点根（多根 features / 预编译 SDK 头文件目录 / 显式库模块）按轨取自 swe-arch-tracks.json；
# 文件计数含 C++；基线 `A-B` 命名按 `A/B` 父子目录匹配；SDK 命中判 sdk_drv（已存在库，不判 none）
eval "python3 .agents/skills/yxspec-swe-arch/scripts/mapping_shard_parallel_scan_arch.py code-inventory \
  $(python3 .agents/skills/yxspec-swe-arch/scripts/arch_track_cfg.py --inventory-args) \
  --baseline-modules-json $EX/baseline-modules.json --root . \
  --out $EX/code-module-inventory.json --pretty"
```

无基线（`$BASELINE_ARCH` 空）→ 跳过 parse-baseline-modules 且 code-inventory 不传
`--baseline-modules-json`。盘点产物落 `project/inputs/extracted/swe-arch`（目录枚举用 `Bash ls`，
Glob 不返回目录条目）。

**③ 临场约束序列化**（可选，一次性落盘全链复用）：调用参数携带用户临场约束（模块拆分/协议归属/基线复用
等裁决依据）时，逐条 Write 为 `project/inputs/extracted/swe-arch/user-constraints.json`（字符串数组）。该文件是
worker/freeze/contract 三级裁决统一约束源，兼作冻结点 ASPICE 追溯证据；无约束不生成（下游缺文件即视作
无约束，不阻断）。约束来源除用户临场约束外，还包括**项目固定架构约束源 + 需求侧隐性需求参照**（均为存在才读，缺失降级零阻塞，gate 段 UF 口径：软件级隐性需求 UF(`implicit_swr_srs_missing`)、架构约束 UF(`arch_constraints_missing`)）：
- **软件级隐性需求** `project/inputs/baselines/<track>-implicit-swr_srs.md`（按本次承接轨取 `mcu-`/`mpu-` 份：正向 SW-SRS 与逆向 SRS **逐域比对**产出的隐性软件需求（口径「逆向有、正向无」），模板与正向 SW-SRS 一致、与其**平行独立不合并**；摘其与本轨模块架构相关的隐性能力条目——如基线已实现但正向需求未言明的实现级契约（时序/延时/互斥/降级/边界）——一并入列）；
- `project/design/arch-constraints-mcu.md` / `arch-constraints-mpu.md`（架构约束）与 `project/design/ai-friendly-arch-mcu.md` / `ai-friendly-arch-mpu.md`（AI 友好架构评审：分层/命名/接入点等改造裁决）——按本次承接轨取用对应 `-mcu`/`-mpu` 份；
- **项目固定架构约束** `project/config/swe-arch-tracks.json` 本轨 `user_constraints`（`arch_track_cfg.py --constraints` 输出，已带来源前缀；如 MPU 的 HMI-View 由 LVGL Pro 生成、接口留 SWE.3 冻结、交互链通道 → 模块归属规则）——**存在即全部入列**，不得摘选；
- **交互链通道是归属硬证据（V2.20）**：SW-SRS 中 `【交互链 UXU-…】` 块的 ③ 通道 token（CAN/IPC/BLE/LOCAL/NAV/UI/TIMER）按上条约束确定承接模块；mapping worker 分配 primary/secondary 时须与通道归属一致（如含 `CAN/…` 出站的交互，McuComm 必为 secondary），不一致须在 rationale 写明理由；
- 上述条目一并入列 user-constraints.json（每条注明来源文档与来源轨），随既有三级约束通道流到 mapping worker brief、freeze、contract 裁决。

**④ 骨架 + 分片**：先构建 mapping 骨架（模块 catalog + SWR 表 + 映射规则摘要写 `_meta.rules`——摘要必须
含 §C.6 组包/解包集中律与 §C.7 拆文件不拆模块两条红线原文，digest 是 worker 唯一规则视野）落
`project/inputs/extracted/swe-arch/mod-swr-mapping.json`，再切分：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch/scripts/mapping_shard_parallel_scan_arch.py mapping-build-skeleton \
  --srs "project/specs/sw-srs${TRACK:+/$TRACK}/sw-srs-<裸 spec_id>${TRACK:+-$TRACK}.md" \
  --baseline-modules-json $EX/baseline-modules.json \
  --code-inventory-json $EX/code-module-inventory.json \
  --out $EX/mod-swr-mapping.json --force --pretty
```

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch/scripts/mapping-shard-parallel.py --mode shards \
  --mapping $EX/mod-swr-mapping.json --spawn-dir $EX/.spawn \
  --preview $EX/sw-arch-framework-preview.md \
  --srs-dir project/specs/sw-srs --srs-pattern "*.md" \
  --srs-exclude-prefixes "verify-,tbd-,id-map-,review-,uiue-" \
  --clq-index project/inputs/clarify/clq_index.json \
  --shards 5 --duty-threshold 0.3 \
  [--require-duty --constraints-file $EX/user-constraints.json] --json
```

`--require-duty` 仅当基线 catalog 含模块且 duty 非空时传；rc=13（duty 空比例 >
0.3）→ 先重跑骨架修数据源，确不可修才回退主会话 +
UF(`mapping_brief_quality_insufficient`)。SWR 约百条以下且主会话已装载完整上下文时可主会话直填（须落
UF(`mapping_main_session_direct_fill`) 说明依据）。

**⑤ 派发（sliding-window，槽位 = 5）**——每个窗口：
阶段 A 备料（全部待派片一次做完，零派发回合）：幂等过滤 `map-frag-<shard_id>.json` 已存在的片；读
`project/traceability/mounts/prompts/mapping-worker.md` 全文作 role prompt（注入制：worker 以注入内容为唯一 role 依据，
不读定义文件、不派 subagent）。阶段 B 派发——**同一批次发出全部窗口内派发（一条 assistant 消息 N 个
invoke），禁止逐片阻塞等待 / 备料派发交替 / 一消息一片**；每个 invoke 的 prompt = role prompt 全文 +
绑参（`brief_file = project/inputs/extracted/swe-arch/.spawn/map-brief-NN.json` 单参，spec_id 由派发 prompt 注入，worker
不读配置）。派发后一条 bash 批量写
`project/traceability/invocations/swe-arch-mapping/<shard_id>.json` 留痕。窗口推进：每槽位释放即补下一片（先阶段 A 备料、
再成批发起）。

**⑥ 回收判定**（每片返回后）：读片段 + worker 回报 `self_check`——passed → 继续；失败 retry ≤
1 次（同 brief + 上轮失败原因），仍败 → 该片 SWR 回退主会话串行填充 +
UF(`mapping_shard_worker_fail`) + continue。

**⑦ 合并 + 冲突检测**：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch/scripts/mapping-shard-parallel.py --mode merge \
  --mapping $EX/mod-swr-mapping.json --spawn-dir $EX/.spawn \
  --preview $EX/sw-arch-framework-preview.md \
  --srs-dir project/specs/sw-srs --srs-pattern "*.md" \
  --srs-exclude-prefixes "verify-,tbd-,id-map-,review-,uiue-" \
  --review-glob "project/specs/sw-srs/review-swe_analysis-*.md" \
  --review-verdicts "approved,conditional" \
  --clq-index project/inputs/clarify/clq_index.json --json
```

（entry 判据参数为 --mode entry 专用，merge 复用同一 parser 公共参数传全。）

rc=1（重复归属 / 覆盖缺失）→ 主会话介入补齐后重跑本命令；随后主会话：为去重后的 proposal 分配 MOD-ID
（先保留基线保留 ID 与现有 catalog，取最低未占用空洞，禁默认追加最大 ID 后）并回填对应 SWR primary——
proposal 跨片聚类结果已由本命令**持久化到 `_meta.proposals`**（含 name/layer/swr_ids/src_shards/duty_hint/
`assigned_mod_id`），裁决者只读 mapping 即可分配并回填，不必回读各分片 fragment；
单次快扫全局一致性（重复模块嫌疑 / 跨片 secondary 遗漏 / 跨模块归属 mapping-rules §9），异常项进 review
清单。**红线**：worker 不写 module_action；此处仅裁决 proposal 与回填 primary/secondary/rationale。

**⑧ 校验 + module_action 自动回填（`--fix` 就地落定）**：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch/scripts/mapping_shard_parallel_scan_arch.py mapping-validate \
  --mapping $EX/mod-swr-mapping.json --fix --pretty
```

`--fix` 调 `scan_arch.py:auto_module_action()`，按 `layer` + MOD 身份（`id_source==baseline` 或
`code_status/code_identity==existing_mod`）+ primary 计数**就地回填** `module_catalog[*].module_action`
（retain/evolve/new；无基线项目无身份模块一律 new）；**若改动 preview/review 已展示的 action，须同步两份
清单**。**红线**：worker 不手填 module_action（分片 brief 的 catalog 摘要只读不写），LLM 只填 primary +
rationale。映射策略自检（`project/traceability/mounts/rules/mapping-rules.md`）必须通过。本步不写 preview/review
——两份清单由 freeze 步从 mapping 渲染成文（完整表格与冻结交互都在该步）。

**⑨ 协议内聚校验（§C.6 硬规则机械门）**：协议实现类 SWR 的 primary 必须唯一落在该协议族的协议模块
（`module_catalog[MOD-ID].protocol_owner=true`）：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch/scripts/mapping-shard-parallel.py --mode cohesion \
  --mapping $EX/mod-swr-mapping.json --spawn-dir $EX/.spawn \
  --preview $EX/sw-arch-framework-preview.md \
  --srs-dir project/specs/sw-srs --srs-pattern "*.md" \
  --srs-exclude-prefixes "verify-,tbd-,id-map-,review-,uiue-" \
  --clq-index project/inputs/clarify/clq_index.json \
  --families-file project/traceability/mounts/rules/protocol-families.json --json
```

rc=14（协议实现分散 / 同族多 owner）→ 主会话按规则把 primary 收归协议模块（或新增协议模块）后重跑；
**只对单族命中行硬判**——标题同时命中 >1 个族（如 1002H 透传既含「蓝牙」又含「1002h」，属核间协议族
「intercore」而非纯 BLE）或含业务动作词的行登记 `mixed` 交人工裁决，不阻断（关键词字面命中不足以定族，
需按上游源文档定族：源为《协处理器与主处理器通信协议》者属 intercore，源为 BLE 规约者才属 ble）；
某族无 `protocol_owner` 模块 → 仅告警不阻断：`fragmentation`（同族 codec primary 分散 ≥2 模块）按
§C.6.1/C.6.2 收归唯一模块（建议 owner = codec primary 最多的模块，rationale 标
`codec-cohesion-owner-candidate`）；已收拢族为候选 owner，由主会话裁决是否升格协议模块。
**单一归属优先于负载均衡（§C.7 拆文件不拆模块，全模块通用）**：任一模块 primary 超 H 阈值拆 `.c`，
禁拆 MOD-ID；协议模块额外禁把协议实现拆回业务模块。

> 幂等：`project/inputs/extracted/swe-arch/mod-swr-mapping.json` 存在且 primary 全覆盖、非 skipped SWR 无缺失时，已派发片自跳（重入即续）；
> 强制重映射需删 `project/traceability/spawn/map-frag-*.json` 后重跑。重入守卫见 ①。

**⑩ 隐性需求承载分配（软件级隐性需求 · 承载台账，映射后执行）** —— 隐性文档存在时必做；文档缺失 → 记 UF(`implicit_swr_srs_missing`) 并跳过本步（零阻塞）。

每条 `IMP-<TRACK>-SWR-*` 必须恰好有一个承载：`MOD-NNN`（实现主体模块）或 `PROPOSAL-*`（缺模块、需人工裁决，附理由）。承载台账 = `project/inputs/extracted/swe-arch/<track>/implicit-coverage.json`；承载归属由台账决定，**下游（coding-plan）不再凭语义判断归属**。

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
DOC="project/inputs/baselines/${TRACK}-implicit-swr_srs.md"
IC=".agents/skills/yxspec-swe-arch/scripts/implicit_coverage.py"
[ -e "$DOC" ] || { echo "gate: $DOC 缺席 → UF(implicit_swr_srs_missing)，跳过 ⑩"; exit 0; }
python3 $IC build --doc "$DOC" --track "$TRACK"                                   # 生成/刷新台账：既有承载保留；标题变化 → stale；声明与解析条数不符 → rc=1
python3 $IC validate --doc "$DOC" --track "$TRACK" --mapping $EX/mod-swr-mapping.json  # 结构门：编号一致、承载模块存在于映射模块目录（rc≠0 停步）
python3 $IC pending --track "$TRACK" --chunk 25                                   # 待分配条目按域分片（已承载且未 stale 的不列出）
```

- **分派**：每个 `pending` 分片派发一个 `prompts/implicit-carrier-worker.md`（变量：`{track}`、`{doc}`、`{mapping}`、`{ids}`=分片 ids、`{decisions_out}`=`project/runtime/swe-arch/implicit-carrier/<track>/<domain_no>-<chunk>.json`），sliding-window 并发（槽位 5）；worker 自行 `apply` 落台账，回报 `apply_rc`。
- **编排器复核**：`pending` 应为 0（worker 回报 rc=0 的分片之外无遗留）；`validate --mapping` 再跑一次。承载不得为空，**本步不做完整性硬停**（硬停在 03-freeze ①）。
- **映射变更须重跑 ⑩**：③~⑨ 任一改变模块 ID 或模块目录时，台账中的 `MOD-NNN` 可能失效——`validate --mapping` 会报「承载模块不在映射模块目录」，须对失效条目重新分配。

> 全步自检（机械门，rc≠0 停步）：⑦ 的 `--mode merge` rc=0（重复归属 / 缺失为零、proposal 仅提示）
> 且 ⑧ 的 `mapping-validate --fix` rc=0 且 ⑨ 的 `--mode cohesion` rc=0 且 `project/inputs/extracted/swe-arch/mod-swr-mapping.json`
> 全部非 skipped SWR 有 primary，且 ⑩ 的 `implicit_coverage.py validate --mapping`（非 complete 模式）rc=0、`pending` 为 0（隐性文档存在时），本步才算完成。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
for p in $EX/mod-swr-mapping.json $EX/baseline-modules.json $EX/code-module-inventory.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（3 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-arch \
  --node mapping --outputs "$EX/mod-swr-mapping.json $EX/baseline-modules.json $EX/code-module-inventory.json" --repo "" \
  --tag true --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-arch \
  --node mapping --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
