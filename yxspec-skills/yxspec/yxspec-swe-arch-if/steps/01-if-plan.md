
> **本步原则**：❄ 上游契约只读：不得修改 sw-arch-if-contract.json / mod-swr-mapping.json，不得重新判断模块归属与 module_action。并发话术：同一批次发出全部窗口内派发，禁止逐个阻塞等待。worker 有限状态回报 self_check；单模块 fail retry 1 次仍败 → 回退主会话串行规划 + UF 继续，整链不因单模块阻塞；validate 持续失败标 partial + UF + continue。sw-if-plan.json 落盘且覆盖全部 evolve/new 模块才算完成。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-arch-if --node if-plan \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
SDIR="project/specs/sw-arch${TRACK:+/$TRACK}"
ARCHDOC="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<SPEC_ID>${TRACK:+-$TRACK}.md"
for p in $EX/sw-arch-if-contract.json $EX/mod-swr-mapping.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**UIUE 接口事实包提取（HMI 模块，机械提取，零阻塞）**——源 = 配置 `project/config/uiue-api-source.json` 的 `lvgl_project_root`（2026-10-19 起 `ownership=product`：产品 `HMI/Uiue` 为唯一源，`uiue-ui-source` 降为视觉参考；产品树无 XML，subject 契约取 `ui/ui_gen.c` 的 `lv_subject_init_*`）由包内脚本 `uiue_api_extract.py` 确定性提取为事实包 `uiue-api-facts.json`，并同步产出旁路契约 `sw-uiue-api-contract-<SPEC_ID>.json` 与审查视图 `sw-uiue-api-facts.md`。本步只提取，不改任何上游契约（❄）：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
SDIR="project/specs/sw-arch${TRACK:+/$TRACK}"
rc=2
if [ -f project/config/uiue-api-source.json ]; then
  python3 .agents/skills/yxspec-swe-arch-if/scripts/uiue_api_extract.py --config project/config/uiue-api-source.json --spec <SPEC_ID> \
    --out $EX/uiue-api-facts.json --digest $EX/uiue-api-digest.json --md $SDIR/sw-uiue-api-facts.md \
    --contract-out $SDIR/sw-uiue-api-contract-<SPEC_ID>.json
  rc=$?
fi
case "$rc" in
  0) echo "uiue facts: pass" ;;
  1) echo "UF(uiue_api_facts_invalid): 事实包 validation=fail（错误清单见 $SDIR/sw-uiue-api-facts.md 第九节）——UIUE 模块规划 Gate 将 block，其余模块照常" ;;
  *) echo "UF(uiue_api_source_missing): UIUE 源工程或配置缺失——UIUE/HMI 模块降级为冻结契约，零阻塞继续" ;;
esac
```

**UIUE 业务挂载矩阵（HMI 模块，2026-10-19 起；机械生成 + 人工裁定，零阻塞）**——触发表只到 `biz_*` 接口名，界面元素到底挂到哪条业务链路没有契约，v1 coding-do 产出因此 74% 的桥接 sink 只写模型不转发界面。本步以 UE 文档的动态 / 可交互元素为键生成挂载矩阵（每行：UE 元素 → 页面控件 → subject / 事件 → UIUE 业务入口 → 桥接 sink → IPC 接口 → 发布进程），并读取覆盖文件里的人工裁定（豁免、采集时机 `acquire`、SRS）：

```bash
if [ -f project/config/uiue-api-source.json ]; then
  python3 .agents/skills/yxspec-swe-arch-if/scripts/uiue_mount_audit.py --config project/config/uiue-api-source.json \
    --overlay project/config/uiue-mount-overlay.json --sync-binding \
    --binding-md $SDIR/sw-uiue-signal-binding.md \
    --matrix $SDIR/uiue-mount-matrix.json --report $SDIR/sw-uiue-mount-audit.md
fi
```

**信号绑定表（`project/config/uiue-signal-binding.json`，唯一权威，取代触发表）**：每行一条链。下行 = 信号源 `source` → 解析 `decode` → 值域变换 `value_map` → 采集时机 `acquire` → IPC 接口 → 发布进程 → 桥接 API `bridge_api` → 界面入口 `ui_entry` → subject → 控件；上行 = 界面动作 `ui_action` → 命令 `command` → 业务处理 `handler` → 下行协议 `downlink` → 回读 `readback`。分工：`--sync-binding` 只重算 `code` 列（IPC、发布方、subject、控件、问题），并为代码里新出现的入口 / sink 补 `todo` 行；**`source / decode / value_map / acquire / srs / status` 由 plan worker 依据通信协议、CAN 矩阵、SRS、`下一阶段补充修正文档.md`（UM 台账、PD 裁决）填写**，查不到的记 U 项、不臆造。plan worker 对 UIUE / HMI 模块：`status=bound` 行人工列须齐全，否则在 brief 记 `binding_spec_incomplete`；`todo` 行须补 SRS 与链路或给出 `waive` 建议；在 IF-MOD 的“依赖 / 被依赖”中写出发布方模块与 IPC 字段。挂载矩阵（UE 元素视角）与信号绑定表（信号视角）互为覆盖校验：矩阵行无绑定表行 = 设计元素没有数据；绑定表行无矩阵元素 = 信号没有落到界面。**第三个来源：基线 IPC 对照**（配置 `baseline_ref`，报告“基线 IPC 对照”节）——基线 HMI 发布 / 订阅、产品对端进程仍在使用、而产品 HMI 未接的接口（`BASE-*`），是设计稿无画面、代码无入口、只有基线有的行为（2026-10-20 手机互联投屏 `IReqECVideo` 即此类）；plan worker 对每个 `BASE-*` 行在信号绑定表补行（status=todo 起步）或给出豁免建议，不得静默忽略。规则与字段见 `project/specs/sw-arch/mpu/sw-uiue-mount-contract.md`。

> **信号绑定表校验（2026-10-09 起为触发表校验，2026-10-19 起读信号绑定表；阻断项）**：`src/biz_in.h` 的每个导出函数必须在 `project/config/uiue-signal-binding.json（信号绑定表，2026-10-19 起取代触发表）` 中至少被一行覆盖（行的 `ui_entry` 或代码列 `code.ui_entries`；多个信号源汇入同一入口允许多行）（`trigger_unmapped` / `trigger_orphan` 阻断；`todo` 行记 `binding_todo` 告警）；绑定引用的 SWR / IMP 编号必须存在于 SRS 源（`trigger_srs_missing` 阻断）。`status=open` 为 UF，记 `trigger_open` 告警；`subject_written_by_ui_and_business`（UI 与业务并写同一状态）为待裁决项，须列入审查视图并逐条裁决。写入者按函数归属，不得按文件粗归属。依据 `project/specs/sw-arch/mpu/sw-uiue-trigger-audit.md`。

> 事实包 = `uiue-ui-source/lvgl_linux_project` 的确定性快照（非 git 工程，以 `tree_sha256` 摘要为版本锚）：`api`（公共头函数 + visibility：public / simulator-only + arch_role）、`pages`（页表行 + PG/DLG 页 ID 交叉校验）、`subjects`（数据契约 + C/XML 读写者 + 产品侧来源 direction）、`callbacks`（XML 回调必须有非 static 定义）、`modules`（APP_MODULE 域注册）、`bindings`（HMI-View / HMI-Control / HMI-Model 候选集合，已排除模拟器专用、XML 回调与生成件）。**契约断言（sw-arch-if-contract.json ❄）仍是权威**；事实包用于 UIUE 模块的接口候选与命名：规划决议只能引用候选集合（plan-worker「UIUE/HMI 专项」），IF-MOD 接口名须与事实 `symbol` 逐字一致。

**策略：shard-parallel（public API 规划分片并发派发，通用 subagent）** —— 前置门禁 → 按模块写 brief →
并发派发 plan worker → 机械合并 → validate 质量门。schema 硬规则与 SW-IF 边界见
`.agents/skills/yxspec-swe-arch-if/rules/plan-schema.md` 与 `.agents/skills/yxspec-swe-arch-if/rules/api-boundary.md`（worker 产片段按
schema 校验，禁止占位 API / 禁止每条 SWR 凑一个 API / 禁止 `generated_from_primary_swrs`）。

**① 前置门禁 + 备料**（确定性脚本，rc≠0 停步——含旧 gate_arch_if --gate if-plan 冻结判定与
if_contract_assert 契约语义断言）：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
SDIR="project/specs/sw-arch${TRACK:+/$TRACK}"
ARCHDOC="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<SPEC_ID>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch-if/scripts/plan-shard-parallel.py --contract $EX/sw-arch-if-contract.json --json
```

rc=2 → 上游 swe-arch 产物缺失/损坏，停步回 swe-arch；rc=1 → 契约未冻结或语义缺失，停步回
swe-arch 的 freeze/contract 步。`--json` 的 evolve_new/retain 计数抄进本步指标台账，分片按
evolve/new 模块清单展开（retain 模块不进分片、不生成 IF-MOD，INDEX 引用基线）。

**② 分片备料（每个 evolve/new 模块一份 brief；一条 bash 循环写完全部 brief，禁止逐模块开回合）**——

Read `project/inputs/extracted/swe-arch/sw-arch-if-contract.json` 与 `project/inputs/extracted/swe-arch/mod-swr-mapping.json`（❄ 冻结只读），为每个 evolve/new
模块 Write `project/inputs/extracted/swe-arch/.spawn/plan-brief-<MOD-ID>.json`（填好具体值，不留占位）：

```json
{
  "module_id": "MOD-NNN", "module_name": "...", "module_action": "evolve|new",
  "source_dir": "<contract 该模块 source_dir>", "baseline_if_file": "<evolve 基线 IF 路径，可空>",
  "spec_id": "<SPEC_ID>",
  "contract_slice": {"layer": "...", "primary_swrs": ["..."], "dependencies": ["..."]},
  "uiue_api_facts": "<仅 UIUE/HMI 模块填：project/inputs/extracted/swe-arch/<track>/uiue-api-facts.json（事实包；非 UIUE 模块省略此键）>",
  "uiue_binding": "<仅 UIUE/HMI 模块填：HMI-View | HMI-Control | HMI-Model（取事实包 bindings；非 UIUE 模块省略此键）>"
}
```

**③ 派发（sliding-window，槽位 = 5）**——role prompt 只读一份：
`project/traceability/mounts/prompts/plan-worker.md` 全文（注入制：worker 以注入 prompt 为唯一 role 依据，不读
任何定义文件、不派 subagent；brief_file 单参制，worker 首步 Read brief 解析全部入参）。

**派发契约（对任何调度实现成立）**：role 依据唯一 = 上述 role prompt **全文**（禁凭记忆编写、禁让 worker 反向 Read
未绑参定义件充当 role 依据）；**瘦回报**——worker 终局仅回状态词 + 统计计数 + 产物路径 + 失败原因，产物全文落盘禁回传；
**worker 不派 subagent**（自审 = 读自己的产出）；**超裁升级**——需架构决策 / 上下文不足 / 连续无进展 → worker 以
fail + 摘要上报，不猜测，controller 停下询问；**单消息 tool_calls ≤100**——本窗口 spawn 数与同消息其它工具调用合计不得越界。

**同一批次把窗口内全部待派模块一次性发出全部 invoke（一条 assistant 消息 N 个 invoke），禁止逐个
阻塞等待 / 备料派发交替 / 一消息一 invoke**；每槽位释放即补下一模块（先备料、再成批发起）。每个
invoke 的 prompt = role prompt 全文 + 绑参：

```yaml
workspace_root: <repo 根绝对路径>
attempt: 1（retry 时递增并附上轮失败摘要作 retry_fix_context）
run_parameters:
  brief_file: project/inputs/extracted/swe-arch/.spawn/plan-brief-<MOD-ID>.json
  plan_schema_path: .agents/skills/yxspec-swe-arch-if/rules/plan-schema.md
  spawn_dir: project/inputs/extracted/swe-arch/.spawn
output_contract: [project/inputs/extracted/swe-arch/.spawn/plan-frag-<MOD-ID>.json]
```

派发后一条 bash 批量写留痕 `project/traceability/invocations/swe-arch-if-plan/<MOD-ID>.json`（agent/version/status/输入输出）。

**④ 收口判定（每 worker 返回后）**——读片段 `self_check`：`pass` → 该模块入 done；`fail` → 重派
（同 brief_file，attempt ≤ 1）；重派仍败 → 该模块**回退主会话串行规划**
（按 plan-schema 手工补片段 `plan-frag-<MOD-ID>.json`）+ UF(`if_plan_shard_worker_fail`) + continue，
整链不因单模块阻塞（旧 IF-B12）。

**⑤ 机械合并（全部模块 done 后；rc≠0 停步）**：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
SDIR="project/specs/sw-arch${TRACK:+/$TRACK}"
ARCHDOC="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<SPEC_ID>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch-if/scripts/plan_shard_merge.py \
  --fragments-dir $EX/.spawn \
  --contract $EX/sw-arch-if-contract.json --spec <SPEC_ID> \
  --out $EX/sw-if-plan.json
```

rc=1 → 缺模块片段（stderr 列缺谁）→ 回退主会话补齐该模块片段后重跑本命令；无效片段按 stderr 清单修
对应 worker 重派。`shared_type_candidates` 不去重（三区裁决归下游 index-types 步 classify 全局脚本）。

**⑤b UIUE 决议校验（仅事实包 validation=pass 且存在 UIUE 来源决议时执行；零阻塞）**——校验 `derived_from` 含 `uiue-api-facts:<ID>` 的决议：ID 存在、非模拟器专用、`api_name` 与事实 symbol 逐字一致、decision ∈ {retain, evolve, new}：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
if [ -f $EX/uiue-api-facts.json ]; then
  python3 .agents/skills/yxspec-swe-arch-if/scripts/uiue_api_extract.py --config project/config/uiue-api-source.json \
    --check-plan $EX/sw-if-plan.json --facts $EX/uiue-api-facts.json > $EX/uiue-plan-check.json
  echo "uiue plan check rc=$?"
fi
```

rc=1 → 只重派**出错模块**一次（attempt+1，retry_fix_context 附 `uiue-plan-check.json` 的 errors 清单）；重派后仍 rc=1 → `plan_validation=partial` + UF(`uiue_plan_fact_mismatch`) + continue（不硬停；partial 由下游 plan Gate 拦截该模块）。

**⑥ 质量门（sw-if-plan-validate，零阻塞·旧 IF-B2）**——`.agents/skills/yxspec-swe-arch-if/scripts/scan_arch.py` 副本经
index-types 步 assets 供给（本步不复制；原型标注见该 cell）：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
SDIR="project/specs/sw-arch${TRACK:+/$TRACK}"
ARCHDOC="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<SPEC_ID>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch-if/scripts/scan_arch.py \
  sw-if-plan-validate --plan $EX/sw-if-plan.json --pretty
```

rc≠0 → retry 1 轮；仍 rc≠0 → `plan_validation=partial` + UF(`sw_if_plan_validate_persistent_fail`)
+ continue（不硬停，validate 计数抄进台账）。

> 幂等：`project/inputs/extracted/swe-arch/sw-if-plan.json` 已存在且 validate rc=0 → 本步自跳（重入即续）；
> 强制重规划需删 sw-if-plan.json 后重跑。上游契约内容变更（sha 变）→ 同样删除重跑。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
SDIR="project/specs/sw-arch${TRACK:+/$TRACK}"
ARCHDOC="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<SPEC_ID>${TRACK:+-$TRACK}.md"
for p in $EX/sw-if-plan.json $EX/.spawn; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（2 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
SDIR="project/specs/sw-arch${TRACK:+/$TRACK}"
ARCHDOC="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<SPEC_ID>${TRACK:+-$TRACK}.md"
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-arch-if \
  --node if-plan --outputs "$EX/sw-if-plan.json $EX/.spawn" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-arch-if \
  --node if-plan --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
