
> **本步原则**：all_passed 仅表示 worker self_check 全 passed，不等于设备级通过——收官确认门必须强制重编（G0）重烧重跑 G1/G2/C4/S1（含 M1/M2 收官全量）对全部收口模块全量重验，任一 ❌ 回本步 round+1，全 ✅ 才收口；此门防作弊设计不可省略。轮次上限 hard_cap=8（config），超限或 verify_stuck 交 report 步出失败报告，不静默丢弃。禁止骨架化代码：所有修复必须是完整可运行真实实现，严禁 TODO/空函数/return 0 桩。派发契约：worker 由 fix_loop.py 生成 spawn 参数（含 module_id / prompt_params）后按 payload 派发（盲派发 prompt_file + prompt_sha256；工具调用粒度：同一批次发出全部窗口内派发，禁止逐个阻塞等待；单消息 tool_calls ≤100）；worker 必加载宿主 编码规则，不派发 subagent、自审只读自己的输出与 diff、按状态词回报、越权即上报。本步唯一的 git 写动作 = 修复成功逐文件 `Fixed:` 提交（源规定时机），提交异常记 warning 不中止；命令级收口（产物 git 提交 + 完成行）仍归 master 的 close 收口槽，本步不承担。硬人工确认点：放宽 hard_cap 须用户显式授权（authorize-override 留痕）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-coding-verify --node fix-loop \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**策略：hil（修复循环 + 收官确认门）** —— 批次反查定位 `$BDIR` → 逐轮 `build-spawn-params` → 盲派发 coding-worker → `process-results` → next_action 四分支。轮内续跑由宿主 fix_loop.py 的 `run_state.current_round` 自管（编排只判大阶段，round 中途断 = 重新进入本步从 run_state 续，不重放已完成轮）。failure_records 构造 / 诊断推理 / 链接失败分类规则单源在 log-verify 步 `../../../log-verify/strategies/log-verify/hil/references/rules/root-cause-classify.md`（红线：单源不重复，本 cell 不复制）。

**宿主依赖（声明不搬，宿主技能库按名加载）**：`coding-fix-loop`（`.claude/skills/coding-fix-loop/scripts/fix_loop.py`）；`transition.py`（包内 vendored：`project/traceability/mounts/scripts/transition.py` --mark-success）；`submodule-aware-commit`（`.claude/skills/submodule-aware-commit/scripts/submodule_commit.py`，逐文件 `Fixed:` 提交）；`编码规则`（worker 必读前置）；`yxspec-coding-worker`（`yxspec-coding-worker`，fix_loop.py spawn 参数的 subagent_type）。**coding-worker role prompt 原文随本 cell `project/traceability/mounts/prompts/yxspec-coding-worker.md`**（faithful 正文，含内联 worker 纪律切片）。**需台架**：收官门重烧依赖 flash 步同一目标板/串口。

**① 批次定位**：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
BDIR=project/tasks/coding-$BATCH
INDEX=$BDIR/coding-plan-index.md
VDIR=$BDIR/verify
TE=$(python3 project/traceability/mounts/scripts/track_env.py --index "$INDEX") || exit $?; eval "$TE"
N=$(python3 -c "import json;print(json.load(open('$VDIR/.spawn/run_state.json'))['current_round'])")
```

**② 逐轮循环**（N = 1..8；BLOCKED VP 不进 fix loop）：

```bash
python3 .claude/skills/coding-fix-loop/scripts/fix_loop.py --action build-spawn-params \
  --mode verify_fix --failure-records-json "$VDIR/failures_round${N}.json" --round ${N} \
  --result-dir "$VDIR/" > "$VDIR/spawn_round${N}.json"
# 编排器按 spawn_round${N}.json 逐条派发 yxspec-coding-worker（必加载宿主 编码规则），
# 收集 worker results → $VDIR/worker_results_round${N}.json
python3 .claude/skills/coding-fix-loop/scripts/fix_loop.py --action process-results \
  --mode verify_fix --failure-records-json "$VDIR/failures_round${N}.json" \
  --worker-results-json "$VDIR/worker_results_round${N}.json" --round ${N} \
  --result-dir "$VDIR/" > "$VDIR/round${N}_result.json"
```

**派发（盲派发 + 工具调用粒度）**：`spawn_round${N}.json` 每条含 `module_id` / `subagent_type`（=`yxspec-coding-worker`）/ `description` / `prompt_params`（fix_context / previous_failures / baseline_action=evolve / max_tasks=1）——**按 payload 派发，不手抄字段**；role 原文全文不进主 agent 上下文：shell 机械把 `project/traceability/mounts/prompts/yxspec-coding-worker.md` 与本次 `prompt_params` 渲染落盘 `$VDIR/.spawn/dispatch/prompt_coding-fix_<module_id>.md`、计 sha256，信封只给 `prompt_file` + `prompt_sha256` + `workspace_root` + `script_dir=.claude/scripts`（role prompt 内 `$SCRIPT_DIR` 解析处）+ `run_parameters` + `output_contract`；worker 首个动作 Read `prompt_file` 核对 hash，不符即 `failed/prompt_hash_mismatch`。**同一批次发出全部窗口内派发（一条消息 N 个 invoke），禁止逐个阻塞等待**；**单消息 tool_calls ≤100**。worker 边界：不派发 subagent、自审只读自己的输出与 diff、按状态词回报、越权即上报。

**③ next_action 四分支**（读 `round${N}_result.json`）：

| next_action | 判定 | 动作 |
|-------------|------|------|
| `all_passed` | worker self_check 全 passed | → ④ **收官确认门**（不等于设备级通过） |
| `halt_stuck` / `halt_stuck_same_type` / `halt_max_rounds` | verify_stuck | 退出 → report 步出失败报告（不静默丢弃） |
| `continue` | 有模块修复收口 | 收口 passed 模块（`transition.py --mark-success` + 修复成功（fixed 非空）逐文件 `submodule-aware-commit` prefix `Fixed:` 提交）→ **回边 ⑤ 重编重烧重验** |

**提交纪律（源 Failure 表行 14/15）**：worker 修复成功（`fixed` 非空）→ 逐文件立即提交（`.claude/skills/submodule-aware-commit/scripts/submodule_commit.py`，prefix `Fixed:`）；提交异常（未追踪 / 无变更 / 未初始化）→ 记 warning 不中止（源「未授权提交不执行」——本步只在 source 规定的此时机提交，命令级收口归 master 的 close 收口槽）。

**④ 收官确认门（all_passed 强制重编重验，防作弊设计不可省）**：

1. 重编 G0（与 g0-build 步 ② 同一按轨路由，经 `track_env` 取 `BUILD_ROUTE` / `BUILD_PLATFORM` / `PROJECT_PATH`）：`BUILD_ROUTE=keil_remote` → `python3 project/traceability/mounts/scripts/build_mcu_check.py --src-root "$PROJECT_PATH" --json > "$VDIR/build_result_final.json"`；否则 → `python3 scripts/build_check.py --rebuild --json ${BUILD_PLATFORM:+--platform "$BUILD_PLATFORM"} > "$VDIR/build_result_final.json"`（MPU 必须带 `--platform`，否则默认锚定 c-platform）；失败 → 回 ②（round+1）。
2. 重烧（flash 步同一策略）+ 重跑 G1/G2/C4/S1（含 M1/M2 收官全量）对**全部收口模块**全量重验（log-verify 步同一策略）。
3. 任一 ❌ → 回 ②（round+1）；全 ✅ → 完成，进 report 步。

**⑤ 回边路由（设计内跳转，经 inject --goto）**：本 flow 拓扑为
`verify-plan → g0-build → flash → log-verify → fix-loop → report`。循环不是 flow 边，而是 fix-loop 步正文对步进器的**设计内跳转指示**：

- `continue` / 收官门重验失败 → 设计内跳转 `g0-build`（重编→flash→log-verify 依拓扑自然重走；各步幂等只补缺失产物）。
- 收官门全 ✅ / verify_stuck → `--goto report`（或 `--next`，fix-loop 是 report 的唯一前驱，两者等价）。
- 跳转前必须已写 run_state（current_round/hard_cap 落盘）——断点续跑读 run_state 从 N 续，不重放已完成轮。

> 幂等：每轮以 `round${N}_result.json` 落盘为完成信号；达 8 轮仍 continue → 按 `halt_max_rounds` 交 report。放宽轮次须用户授权（`authorize-override --what hard_cap`，留痕 user_overrides）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/tasks project/tasks; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（2 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-coding-verify \
  --node fix-loop --outputs "project/tasks project/tasks" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-coding-verify \
  --node fix-loop --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
