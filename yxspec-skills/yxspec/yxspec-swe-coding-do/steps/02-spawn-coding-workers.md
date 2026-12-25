
> **本步原则**：零阻塞总则：本步无门槛外停步点——worker 超时/失败/review-gate 拦截/rebake 仍失败/二波仍缺上游一律单模块降级隔离（failed/blocked）+ UF 候选，不中断不等用户，不拖垮全局。同一批次发出全部窗口内派发（一条消息 N 个 invoke），禁止逐个阻塞等待——串行化会把总耗时退化为各 worker 之和。已决议项一律不透传 task_blockers（其 decision 经 context pack resolution[] 传 worker 落地，对应 TASK 正常编码不跳过）。review-gate 拦截属代码质量问题，rebake 同代码无意义——review_failed 粘性不入 rebake。每模块 rebake 仅一轮、二波补码仅一轮，防死循环。签名权威 = .h + plan upstream_apis[]，禁止据 IF-MOD 推导或修改签名；retained/evolve API 以既有 .h Doxygen 为准，禁全文读 SW-SRS/SW-ARCH（窗口模式）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-coding-do --node spawn-coding-workers \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**策略：sliding-window（coding-worker 滑窗盲派发 + 三波重试 + 单模块收口）** —— 批次反查定位 `$BDIR` → ① 执行清单 + task_blockers 派生 → ② 备料（宿主资产铺设 + context pack + 基础设施切片）→ ③ 滑窗并行盲派发（共享文件互斥）→ ④ 单模块收口（self_check 五分支）→ ⑤ 异常收尾 → ⑥ rebake 一轮 → ⑦ 依赖解锁二波补码一轮。worker 契约（plan frontmatter 信号字段 / spawn 附加参数表 / 接口消费约定 / prompt 字段优先级）见 `project/traceability/mounts/rules/worker-contract.md`；收口五分支完整 transition 命令模板见 `project/traceability/mounts/rules/closeout-branches.md`；重试波次细则见 `project/traceability/mounts/rules/retry-waves.md`；fix-loop 规约（与宿主 coding-fix-loop 同源）见 `project/traceability/mounts/rules/plan-worker-mod-prompt.md`；worker brief 模板见 `project/traceability/mounts/prompts/worker-prompt.md`。

**宿主资产（随本 cell 自包含，不共享）**：worker role 正文 `project/traceability/mounts/prompts/yxspec-coding-worker.md`（启动强制先加载 `编码规则`——编码红线唯一权威源）、执行宪法切片 `_base.md`（渲染期内联进 prompt_file）+ `_shared/` 作者侧共享段、域技能 `coding-state-transition`（收口状态权威 = INDEX modules[]，包内 vendored `project/traceability/mounts/scripts/transition.py`）；worker 依赖脚本（validate_result / check_types / check_undeclared_symbols / plan_io / probe_interfaces / resolve_workspace + `helpers/` 包）随包 vendored 于 `scripts/`，worker 侧经稳定路径 `.claude/skills/yxspec-swe-coding-do/scripts/` 调用（渲染期 `{shared_scripts}` 锚点；不用 mounts 路径——mounts 随当前运行命令切换，并发会话会改挂）；跨包规范源 `编码规则` / `模块 API 速查`（基础设施切片源）/ `调试命令注册` 走宿主技能库 `.claude/skills/<name>/SKILL.md`。② 备料首段只做存在性校验（缺失即停），**不向工作区根 `.claude/` 铺设任何文件**。

**调度形态说明（旧事件驱动 → 轮询式）**：旧仓编排命令靠 task-notification 事件驱动收口；本命令主 agent 盲执行、无事件回调——**worker 完成信号 = `coding-result-{module_id}.md` 落盘**（mailbox 模型），主 agent 轮询该文件存在性触发收口；超时兜底按 retry-waves.md「异常收尾」处置。三集合状态机不变：`pending`（待执行，依赖启发式排序入队）/ `in_flight`（≤ 8）/ `done`。

**盲派发（blind dispatch，LD-027）**：渲染产物全文禁止经过主 agent 上下文——渲染（`project/traceability/mounts/scripts/render_prompt.py`，机械锚点替换）→ 落盘 `$SPAWN/prompt_{module_id}.md` → 计算 `prompt_sha256` → 派发，全程 shell 机械完成，主 agent 只消费 stderr 诊断行。worker 首个动作 Read 该文件并核对 sha256（不符立即 `failed/prompt_hash_mismatch` 上报），核对通过后该落盘副本即唯一 role 依据。通道选择（spawn-file / inline 例外）是编排器自主技术决策，禁止作为用户决策点提问；并发>1 或单份注入体 ≳10KB 一律 spawn-file，禁止为省事降级串行。

**① 批次定位 + 执行清单**（`--module=MOD-001` 取指定模块（状态须 planned/partial_done/failed 含 review-gate 粘性）；`--all` 取 planned ∪ partial_done（断点续跑）∪ failed（rebake），与 gate_check determine_status 候选一致）：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
BDIR=project/tasks/coding-$BATCH
INDEX=$BDIR/coding-plan-index.md
DO_DIR=$BDIR/do
SPAWN=$DO_DIR/.spawn
mkdir -p "$SPAWN"
# 承接轨与路径以批次 INDEX 为权威（运行态轨不一致 → rc=2 停步）；本步后续每块首行重跑本序幕
TE=$(python3 project/traceability/mounts/scripts/track_env.py --index "$INDEX") || exit $?; eval "$TE"
```

**task_blockers 派生（仅未决议项，强制，只读脚本字段）**：对每候选模块 `python3 project/traceability/mounts/scripts/plan_io.py read-resolution <plan_file>`，**直接取输出的 `task_blockers` 字段**（脚本已双源并集：severity `blocking_for_TASK-XXX` + `tasks[].blocked_by_unresolved[]`，均过滤已决议项）透传 worker，编排器**禁止**自行从 `unresolved_pending[].severity` 派生（单读 severity 漏挂多 TASK 的 U，口径双源必漂移）。**已决议项一律不透传**：resolution[] 已闭合的 U 项即使 severity 仍是 blocking_for_TASK-XXX 也不计入——其 decision 经 context pack `resolution[]` 字段传 worker 按 decision 落地，对应 TASK 正常编码不跳过。向用户展示执行清单后零阻塞自动进 ②（不停等确认；限定模块用 `--module` 传入）。

**②-0 UIUE 机械移植（批次级一次，幂等；仅当 INDEX 含 HMI-View / HMI-Control / HMI-Model 且存在 UIUE 契约时执行）**（**2026-10-19 起 `uiue-api-source.json` 为 `ownership=product`：产品 `HMI/Uiue` 归产品所有，`verify` 直接返回 pass、`apply` 停用（rc=4），本步自然跳过；界面改动按 编码规则 直接在产品 `HMI/Uiue` 落码，并过下方挂载门禁**）——移植由 `uiue_port.py` 完成，任何 LLM 都**不手写** `HMI/Uiue/` 下的文件。闸门不过 → **整批停步**（不让 UIUE 半成品进入胶水阶段；9.3 适配完成后重跑本步）：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
INDEX=project/tasks/coding-$BATCH/coding-plan-index.md
TE=$(python3 project/traceability/mounts/scripts/track_env.py --index "$INDEX") || exit $?; eval "$TE"
UIUE_CONTRACT=$(ls "$SDIR"/sw-uiue-api-contract-*.json 2>/dev/null | head -1)
UP=.agents/skills/yxspec-swe-coding-do/scripts/uiue_port.py; UCFG=project/config/uiue-api-source.json
if [ -n "$UIUE_CONTRACT" ] && grep -qE "HMI-(View|Control|Model)" "$INDEX"; then
  UFACTS=$(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['facts'])" "$UIUE_CONTRACT")
  if python3 $UP --config $UCFG --mode verify --facts "$UFACTS" >/dev/null 2>&1; then
    echo "uiue port: 已移植且未漂移，跳过 apply"
  else
    python3 $UP --config $UCFG --mode apply --repo-root . --facts "$UFACTS" > project/traceability/swe-coding/uiue-port-apply.json
    URC=$?
    if [ $URC -eq 4 ]; then
      echo "UF(uiue_port_product_edited): 产品 Uiue/ 在上次移植后被修改，apply 已拒绝（不覆盖）。整批停步，请用户裁定：① 把产品改动回灌 UIUE 源工程后重提取再移植；② 裁定 Uiue/ 归产品所有、停用 apply（契约 sw-uiue-mount-contract.md §6）。禁止自行加 --force-overwrite"; exit 1
    elif [ $URC -ne 0 ]; then
      echo "UF(uiue_port_gate_fail): 移植闸门未过（LVGL 9.5 API 残留或事实包过期），详见 project/traceability/swe-coding/uiue-port-apply.json；完成适配或重提取后重跑本步"; exit 1
    fi
    python3 $UP --config $UCFG --mode verify --facts "$UFACTS" || exit 1
  fi
fi
```

移植产物提交：在产品子模块 `project/source/mpu/app` 内按 submodule-aware-commit 只提交 `project/src/app/HMI/Uiue/` 与 `project/src/app/HMI/Makefile`（`Added:UIUE 机械移植（LVGL 9.3）`），**不 bump 主仓指针**（发布时再 bump）。**UIUE 触发源接线核对（HMI 模块，硬约束）**：apply / verify 通过后，读取 `project/config/uiue-signal-binding.json（信号绑定表，2026-10-19 起取代触发表）`，逐条核对 HMI-Model 业务入口（`biz_*`）与出站命令（`hmi_cmd_*`）在产品胶水（`HMI/Bridge/CUiueBridge` 及 View / Control / Model）中均有调用、且 `hmi_cmd_set_handler` 已注册；`status=open` 条目记 UF（`uiue_trigger_open`），对应接线不得由定时器、按键或 UI 事件代替，不阻断其他模块；`status=bound` 条目未接线记 UF（`uiue_trigger_unwired`），并 block 该 UIUE 模块的 done。manifest：`project/traceability/swe-coding/uiue-port-manifest.json`。

**UIUE 业务挂载门禁（HMI 模块 done 的硬前提，2026-10-19 起）**：“`biz_*` 有调用”不等于挂上了——coding-do 产出 88958387 实测 65 个桥接层业务入口中 48 个只写 C++ 模型、不转发界面，界面全是演示值。每个 HMI-View / HMI-Control / HMI-Model 模块在标 done 前、以及批次收尾时，运行挂载审计（UE 元素 → 控件 → subject/事件 → 业务入口 → 桥接 sink → IPC 接口 → 发布进程），裁定覆盖文件 `project/config/uiue-mount-overlay.json`：

```bash
python3 .agents/skills/yxspec-swe-coding-do/scripts/uiue_mount_audit.py --config project/config/uiue-api-source.json \
  --overlay project/config/uiue-mount-overlay.json \
  --matrix project/traceability/swe-coding/uiue-mount-matrix.json \
  --report project/traceability/swe-coding/uiue-mount-audit.md --gate
# rc=2：存在未豁免缺口（L1-missing / L1-unbound / L1-static / L2-ui-only）、半截接线桥接 sink、信号绑定表 bound 行链路断，
#       或基线 IPC 对照缺口（BASE-*：基线 HMI 有、产品对端进程仍在用、产品 HMI 未接；豁免写覆盖文件）
```

rc=2 时：本批次新增或改动过的元素 / sink 出现在缺口里 → 记 UF（`uiue_mount_gap`）并 block 对应模块 done，派 fix-worker 按 `sw-uiue-mount-contract.md` §4 规则补接线（L1 补控件绑定；L2 让业务入口驱动 subject；半截 sink 补转发到 UIUE 入口）；存量缺口（不在本批次范围）只记录、不阻断，在报告里写明行 id。豁免只能由用户或负责人在覆盖文件中写 `waive` + `reason` + `decided_by`，worker 不得自行豁免。

**② 备料（每模块一次）**——首段铺设宿主资产（幂等，缺任一 fail-fast 不进 spawn）；plan frontmatter 信号字段消费与接口消费约定见 worker-contract.md「步骤 7.1」：

```bash
# 依赖存在性门（缺失即停，不铺设）：包内 vendored 脚本 + 宿主技能库跨包规范源
S=project/traceability/mounts/scripts
for p in project/traceability/mounts/prompts/yxspec-coding-worker.md \
         "$CODING_RULES_DOC" "$APP_API_REF_DOC" "$LLSHELL_REGISTER_DOC" \
         $S/transition.py $S/validate_result.py $S/plan_io.py $S/check_types.py \
         $S/check_undeclared_symbols.py $S/probe_interfaces.py $S/render_prompt.py $S/track_env.py \
         $S/helpers/__init__.py .claude/skills/yxspec-swe-coding-do/scripts/validate_result.py; do
  [ -e "$p" ] || { echo "依赖缺失: $p"; exit 1; }
done
```

（`编码规则` / `模块 API 速查` / `调试命令注册` 三份跨包规范源为宿主 skills 根下的 canonical，解析失败即 BLOCK 上报缺失能力名与原因，不猜测路径。）

**每模块备料**（context pack + 基础设施切片 + prompt 落盘；`$MID` 为本轮模块，如 `MID=MOD-001`）：

```bash
MID="${MID:?设置本轮模块 MID=MOD-xxx}"
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
BDIR=project/tasks/coding-$BATCH; INDEX=$BDIR/coding-plan-index.md; DO_DIR=$BDIR/do; SPAWN=$DO_DIR/.spawn
TE=$(python3 project/traceability/mounts/scripts/track_env.py --index "$INDEX") || exit $?; eval "$TE"
PLAN_FILE=$(python3 project/traceability/mounts/scripts/plan_io.py read-index-module "$INDEX" "$MID" --field plan_file | tr -d '\r')
MAX_TASKS=$(python3 project/traceability/mounts/scripts/calc_max_tasks.py --plan-file "$PLAN_FILE" | tr -d '\r')
SWR_COUNT=$(python3 project/traceability/mounts/scripts/plan_io.py read-index-module "$INDEX" "$MID" --field swr_count | tr -d '\r')
API_COUNT=$(python3 project/traceability/mounts/scripts/plan_io.py read-index-module "$INDEX" "$MID" --field api_count | tr -d '\r')
MSG_COUNT=$(python3 project/traceability/mounts/scripts/plan_io.py read-index-module "$INDEX" "$MID" --field msg_count | tr -d '\r')
MODULE_NAME=$(python3 project/traceability/mounts/scripts/plan_io.py read-index-module "$INDEX" "$MID" --field module_name | tr -d '\r')
ARCH_FILE=$(python3 project/traceability/mounts/scripts/plan_io.py read-index "$INDEX" --field arch_file | tr -d '\r')
SRS_FILE=$(python3 project/traceability/mounts/scripts/plan_io.py read-index "$INDEX" --field srs_file | tr -d '\r')
BASELINE_ACTION=$(python3 project/traceability/mounts/scripts/plan_io.py read-index-module "$INDEX" "$MID" --field baseline_action | tr -d '\r')
python3 project/traceability/mounts/scripts/plan_io.py extract-context-pack "$PLAN_FILE" \
  --output "$SPAWN/context_$MID.json" \
  --fields upstream_apis,swrs,protocol_docs,protocol_field_anchors,unresolved,resolution,assembly,pin_mapping,pp_additions,msg_subscribes,msg_publishes,dsc_subscribes,dsc_publishes,repo_interfaces_file
python3 project/traceability/mounts/scripts/inject_infra_slice.py \
  --context-pack "$SPAWN/context_$MID.json" \
  --api-ref "$APP_API_REF_DOC" \
  --map project/traceability/mounts/scripts/infra_slice_map.json \
  --output "$SPAWN/infra_slice_$MID.md"
```

动态 max_tasks（`project/traceability/mounts/scripts/calc_max_tasks.py`，TOKEN_COST_PER_TASK 等校准参数单源在脚本内，不复制第二份）。基础设施切片：据 context pack 的 `upstream_apis[].function` 匹配基础设施前缀（映射表 `project/traceability/mounts/scripts/infra_slice_map.json`），从 模块 API 速查 切对应 `###` 章节（踩坑 + 详解）供 worker Read；无匹配 → 输出空文件，worker 跳过 Read（不阻断 spawn）。`coding_queue` 为空（无 pending business TASK）→ 跳过 spawn 直接走 ④ 收口判定。

**③ 滑窗并行盲派发（并发 ≤ 8）**——**派发纪律（工具调用粒度，违反即串行退化）：同一批次发出全部窗口内派发——当前窗口全部待派模块的 subagent 调用必须出现在同一条 assistant 消息里（一条消息 N 个 invoke），禁止逐个阻塞等待（发一个等它返回再发下一个）**；窗口内全部 worker 启动差应在数秒内。每槽位释放立刻补一个 pending 模块进窗口（补位同样先备料、再随下一批成批发起），直到 `pending` 与 `in_flight` 同空。

- **依赖启发式排序**：入队前读 `upstream_apis[].provider` 与 `msg_subscribes[]`，provider 前置、高频 provider 尽量前；环依赖回退 INDEX 顺序；残余时序跳过由 ⑦ 二波兜底。
- **共享文件互斥入队**：spawn 前先跑 `python3 project/traceability/mounts/scripts/shared_file_groups.py --index-file "$INDEX" --modules <pending 全集>` 得 `shared_files`（file→[modules]，被 ≥2 模块 task target_files 触及的文件）；入队与补位时，待 spawn 模块若与 in_flight 任一模块在某 `shared_files` 条目上重合（两者 target_files 共享同一文件）→ 推迟到该 in_flight 模块收口后再入队——避免并发改共享配置注册文件。
- **每模块派发（载荷只走文件，禁手抄）**：`plan_io write-index-row status=coding` → **渲染 prompt 落盘**（渲染产物全文不进本上下文：`render_prompt.py` 机械锚点替换，锚点表 = `{module_id}` / `{module_name}` / `{new|evolve}`→baseline_action / `{plan_file}` / `{do_dir}`=$DO_DIR / `{ARCH_FILE}` / `{SRS_FILE}` / `{effective_path}` / `{spawn_dir}`=$SPAWN / `{swr_count}` / `{api_count}` / `{msg_count}` / `{max_tasks}` / `{shared_scripts}`=.claude/skills/yxspec-swe-coding-do/scripts（另 sed 映射 `{coding_rules_path}`/`{app_api_ref_path}`/`{llshell_register_path}`） / `{TASK-XXX}`+`{U-AAA}`（task_blockers，含未决议项时）/ `{源文件路径}`+`{行号}`+`{问题片段}`+`{失败/blocked 原因}`（previous_failures，仅 rebake/二波/verify 修复重派时）；同一锚点只接受一次映射，重渲染须逐字节一致）：

```bash
MID="${MID:?设置本轮模块 MID=MOD-xxx}"
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
BDIR=project/tasks/coding-$BATCH; INDEX=$BDIR/coding-plan-index.md; DO_DIR=$BDIR/do; SPAWN=$DO_DIR/.spawn
TE=$(python3 project/traceability/mounts/scripts/track_env.py --index "$INDEX") || exit $?; eval "$TE"
EFFECTIVE_PATH="${OVERRIDE_PATH:-$PROJECT_PATH}"   # 用户 --path 覆盖，否则 INDEX project_path
PLAN_FILE=$(python3 project/traceability/mounts/scripts/plan_io.py read-index-module "$INDEX" "$MID" --field plan_file | tr -d '\r')
MAX_TASKS=$(python3 project/traceability/mounts/scripts/calc_max_tasks.py --plan-file "$PLAN_FILE" | tr -d '\r')
for k in swr_count api_count msg_count module_name baseline_action; do
  printf -v "${k^^}" '%s' "$(python3 project/traceability/mounts/scripts/plan_io.py read-index-module "$INDEX" "$MID" --field $k | tr -d '\r')"
done
SHARED_SCRIPTS=.claude/skills/yxspec-swe-coding-do/scripts
ROLE_SED=(-e "s|{shared_scripts}|$SHARED_SCRIPTS|g"
          -e "s|{coding_rules_path}|$CODING_RULES_DOC|g"
          -e "s|{app_api_ref_path}|$APP_API_REF_DOC|g"
          -e "s|{llshell_register_path}|$LLSHELL_REGISTER_DOC|g")
ROLE_BODY="project/traceability/mounts/prompts/yxspec-coding-worker.md"
BASE_SLICE="project/traceability/mounts/prompts/_base.md"
BRIEF="project/traceability/mounts/prompts/worker-prompt.md"
PROMPT_FILE="$SPAWN/prompt_$MID.md"
BRIEF_OUT="$SPAWN/brief_$MID.md"
# ③ brief 先单独渲染：锚点逐条 --map，--require 强校验（rc=3 = 必需锚点缺失，不带残留派发）
python3 project/traceability/mounts/scripts/render_prompt.py --prompt "$BRIEF" \
  --require '{module_id}' \
  --map "{module_id}=$MID" --map "{module_name}=$MODULE_NAME" \
  --map "{new|evolve}=$BASELINE_ACTION" --map "{plan_file}=$PLAN_FILE" \
  --map "{do_dir}=$DO_DIR" --map "{ARCH_FILE}=$ARCH_FILE" --map "{SRS_FILE}=$SRS_FILE" \
  --map "{effective_path}=$EFFECTIVE_PATH" --map "{spawn_dir}=$SPAWN" \
  --map "{swr_count}=$SWR_COUNT" --map "{api_count}=$API_COUNT" --map "{msg_count}=$MSG_COUNT" \
  --map "{max_tasks}=$MAX_TASKS" > "$BRIEF_OUT" 2>/dev/null || { echo "brief 渲染失败（必需锚点缺失）"; exit 1; }
# 残留检查分段：brief 校全部渲染锚点；role 正文 / _base 只校 sed 映射的 4 个路径锚点——二者里的
# {module_id}/{spawn_dir}/{stage}/{file}… 是说明性占位（worker 运行期按自身参数代入），整份 grep 会恒判失败致永不派发
grep -nF -e '{module_id}' -e '{module_name}' -e '{new|evolve}' -e '{plan_file}' -e '{do_dir}' -e '{ARCH_FILE}' \
  -e '{SRS_FILE}' -e '{effective_path}' -e '{spawn_dir}' -e '{swr_count}' -e '{api_count}' -e '{msg_count}' \
  -e '{max_tasks}' "$BRIEF_OUT" && { echo "brief 渲染残留锚点，禁止派发"; exit 1; }
sed "${ROLE_SED[@]}" "$ROLE_BODY" "$BASE_SLICE" \
  | grep -nF -e '{shared_scripts}' -e '{coding_rules_path}' -e '{app_api_ref_path}' -e '{llshell_register_path}' \
  && { echo "role 正文渲染残留锚点，禁止派发"; exit 1; }
# ① role 正文（faithful，路径锚点 sed 映射）+ ② 执行宪法切片 + ③ brief
{
  sed "${ROLE_SED[@]}" "$ROLE_BODY"
  echo
  sed "${ROLE_SED[@]}" "$BASE_SLICE"
  echo
  cat "$BRIEF_OUT"
} > "$PROMPT_FILE"
PROMPT_SHA256=$(python3 -c "import hashlib,sys;print(hashlib.sha256(open(sys.argv[1],'rb').read()).hexdigest())" "$PROMPT_FILE" | tr -d '\r')
```

  随后**同批**发出本窗口全部派发（`prompt_file` = 落盘绝对路径、`prompt_sha256` = 上式结果、`baseline_action`、`max_tasks`、`result_dir`=$DO_DIR、`context_pack`、`infra_slice_ref`、`task_blockers` / `previous_failures` 按场景附加）→ 移入 `in_flight`。spawn 失败（worker 立即报错）→ `transition --to failed`（notes=spawn 失败）+ UF，直接移入 done 不滞留。
  `prompt_path`（role 未渲染原件 `project/traceability/mounts/prompts/yxspec-coding-worker.md` 绝对路径）**仅作渲染来源登记**，不进派发参数；worker 禁反向读 `prompts/`/`templates/` 原件与切片库等**未渲染件**充当 role——合法输入只有 `prompt_file` 落盘副本（渲染产物）。

**④ 单模块收口**（每次发现 result 落盘触发一次全部子步骤；**先打进度 `[n/total] module_name(module_id)`**；完整 transition 命令模板含 `--reuse-exempt-symbols`/`--commit-files`/LAST_SUCCESS_SHA 取法见 closeout-branches.md「10.2」）。读 `$DO_DIR/coding-result-{module_id}.md`：文件不存在视为 self_check=failed。按 self_check 五分支：

| self_check | 收口动作 |
|------------|---------|
| passed | `transition --to done --enable-review-gate`（LAST_SUCCESS_SHA 经 `project/traceability/mounts/scripts/spawn_sliding_window_pipeline_state.py read --module <done_module_id> --field last_success_sha`，无 done 模块回退 `git rev-parse HEAD`）+ commit + mark-success；review-gate 拦截（`forced_to_failed_by_review`）→ 走 review 拦截分支 |
| review 拦截 | transition 已写 failed + mark-review-failed 粘性；**不入 ⑥ rebake**（粘性排除），落 UF；不 commit/mark-success |
| failed | `transition --to failed --extra-field "notes={原因}"`；不 commit/mark-success；进 ⑥ rebake 候选 |
| passed + next_task 非空 | `transition --to partial_done --extra-field "notes=next_task={result.next_task}"`；追加回 pending 队尾 |
| passed + 有 task_blockers 跳过 TASK | `transition --to done_with_blocked_tasks --extra-field "notes=passed with task_blockers"` |

**⑤ 异常收尾**（细则见 retry-waves.md「异常收尾」）：中断恢复——重跑先扫 `coding-result-MOD-*.md`，逐个 `python3 project/traceability/mounts/scripts/spawn_sliding_window_validate_result.py <result>` 校验 schema（不通过视为 failed），按 self_check/next_task 判定 done/partial_done/原状态；worker 超时——结果文件存在走 ④ 收口，不存在 → `transition --to failed`（notes=超时无结果）+ UF（避免回滚 planned 卡中间态，后续可经 ⑥ rebake 一轮），其余模块继续。

**⑥ 自动 rebake（1 轮，主循环结束后）**（细则见 retry-waves.md「rebake」）：收集本轮 mode=normal 中 status=failed 模块（**排除 review_failed 粘性**——rebake 同代码无意义）。优先读主路径 result，兜底扫 `$DO_DIR/archive/coding-result-{mid}.failed-*.md`（`ls -1t ... | head -1` 取最新）；主路径与归档均无 result 的模块排除（无上下文无法构造 previous_failures）。rebake 参数：`baseline_action=evolve`、`max_tasks=1`（fix 聚焦语义）、`start_task=失败 TASK`、previous_failures 从 result.notes 提取（含 `.file`/`.line`）。滑窗并行盲派发（并发 ≤ 8，同 ③ 派发纪律），收口同 ④。**每模块仅 rebake 1 轮**，仍 failed → 保持 failed（notes=rebake 仍失败）+ UF，不再入队。

**⑦ 依赖解锁二波补码（1 轮，rebake 之后）**（细则见 retry-waves.md「二波补码」；仅处理 self_check=passed/done_with_blocked_tasks 但有 tasks_blocked 的模块）：扫本轮 result 的 `tasks_blocked[]`，grep 工程内（`$PROJECT_PATH` 本轨源码根 + 依赖头文件目录）确认引用的上游符号（API/SID/跨模块函数）本轮已落地（非 INTERFACE-FREEZE STUB、有真实实现体）→ 该 blocked TASK 可解锁；仍缺失 → 保持 blocked（真实跨模块缺失，走 UF/`/yxspec:change`）。grep + 判定在主线程执行（轻量、直接驱动调度，不另起 subagent）。续跑 spawn：`baseline_action=evolve`、`start_task=可解锁 blocked TASK`、`max_tasks=可解锁数`、previous_failures 附原 blocked 原因 + grep 证据（文件:行号）。滑窗并发 ≤ 8，收口同 ④；补码成功的 blocked TASK 转 done，模块全部 TASK done → done，仍有 blocked → done_with_blocked_tasks。**每模块仅二波 1 轮**，仍有 blocked → 保持现状 + UF，不再入队。

**收尾自检**（post 判据，rc≠0 本步未完成）：INDEX 全模块 status ∈ {done, partial_done, done_with_blocked_tasks, blocked, failed}（无 coding/planning 过渡态）；每 done 模块存在 coding-result-{module_id}.md；failed/blocked 模块 notes 非空。**权威判据 = INDEX YAML frontmatter `modules[]`**（经 plan_io read-index 读取；17 列表格是人读视图，列序会漂移，禁止按列位 regex 取 status）：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
INDEX=project/tasks/coding-$BATCH/coding-plan-index.md; DO_DIR=project/tasks/coding-$BATCH/do
python3 - "$INDEX" "$DO_DIR" <<'PY'
import json, re, subprocess, sys
from pathlib import Path
index, do_dir = Path(sys.argv[1]), Path(sys.argv[2])
r = subprocess.run([sys.executable, "project/traceability/mounts/scripts/plan_io.py", "read-index", str(index)],
                   capture_output=True, text=True)
if r.returncode != 0:
    print("spawn 自检失败: read-index rc=%d %s" % (r.returncode, r.stderr.strip()[:200]))
    sys.exit(1)
modules = (json.loads(r.stdout or "{}")).get("modules") or []
FINAL = {"done", "partial_done", "done_with_blocked_tasks", "blocked", "failed"}
problems, counts = [], {}
for m in modules:
    mid, status = str(m.get("module_id") or ""), str(m.get("status") or "")
    if not re.fullmatch(r"MOD-\d+", mid):
        continue
    notes = str(m.get("notes") or "")
    counts[status] = counts.get(status, 0) + 1
    if status not in FINAL:
        problems.append(f"{mid} 非终态: {status}")
    if status == "done" and not (do_dir / f"coding-result-{mid}.md").is_file():
        problems.append(f"{mid} done 但 coding-result 缺失")
    if status in {"failed", "blocked"} and not notes.strip("_ "):
        problems.append(f"{mid} {status} notes 为空（缺原因/UF 候选）")
print("spawn 自检失败: " + "; ".join(problems[:5]) if problems else f"spawn 自检通过: {counts}")
sys.exit(1 if problems else 0)
PY
```

> 幂等：done 模块不重跑（① 候选筛选承载四档重入之「阶段 2 重入」）；已有 result 的模块先经 ⑤ 中断恢复判定再入队；rebake/二波以「该模块本轮已重试」标记防重放；强制重编码删对应 coding-result 并 `transition --to planned` 后重跑该模块。渲染幂等：同模块同参数重渲染逐字节一致（同 `prompt_sha256`），retry 语义差异仅由 `previous_failures` / `attempt` 承载；渲染产物只进 `$SPAWN`，不回写 `assets/`（role 正文与 brief 模板保持 byte-faithful）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/tasks; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-coding-do \
  --node spawn-coding-workers --outputs "project/tasks" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-coding-do \
  --node spawn-coding-workers --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
