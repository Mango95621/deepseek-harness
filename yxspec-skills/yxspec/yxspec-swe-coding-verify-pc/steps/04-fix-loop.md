
> **本步原则**：目录强隔离：产物只落 $BDIR/verify-pc/，严禁读写 $BDIR/verify/。修复（fix）唯一越出 verify-pc 的写入范围 = 应用源码子模块 project/source/app_src：提交发生在子模块内（Fixed），**不 bump 主仓指针**、不自动 commit/push 远端。禁止骨架化代码——修复必须完整可运行真实实现。M1 fix_context 重验只跑 retest_k 不全量重跑；共享基础设施守卫：分类器拦截存储管理类核心文件不入 candidate_modules（anchor_blocked 仅报告不自动改，需人工 impact 评估）。达 hard_cap 或 verify_stuck → 收敛终止转 report（人工介入点在报告列出）。派发纪律（LD-027 盲派发）：fix-worker 的 spawn 参数由 fix_loop.py --action build-spawn-params 生成，渲染产物落 `.spawn` 并计 hash 后交付，主 agent 禁 Read 渲染产物全文、只收瘦回报；fix-worker role prompt 权威已在编码执行节点收编，本步不重复持有。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-coding-verify-pc --node fix-loop \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
PCDIR=project/tasks/coding-$BATCH/verify-pc
for p in $PCDIR/verify_results.json $PCDIR/.spawn/run_state.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：converge（修复收敛循环 + 收官门）** —— 按 `project/traceability/mounts/rules/scope-classify-pc.md` 构造 failure_records → coding-worker 修复 → process-results → 重编重验，循环至收敛或终止。幂等：重入按 `artifact.run_state` 的 `current_round` 续跑（round 内断点自管，命令只判大阶段）。

**宿主资产铺设（幂等，先于循环体）**：工作区根 `.claude/` 自备（清单见 references/host-deps.md）（fix-loop skill + 编码规则 + worker agent 三件；重跑覆盖同源内容）：

```bash
# （host_supply=off：宿主件由工作区自备，包内不携带，清单见 references/host-deps.md）
mkdir -p .claude/skills .claude/agents
for p in project/traceability/mounts/scripts/fix_loop.py "$CODING_RULES_DOC" \
         project/traceability/mounts/prompts/yxspec-coding-worker.md project/traceability/mounts/prompts/_base.md; do
  [ -e "$p" ] || { echo "宿主依赖缺失（host_supply=off：工作区自备）: $p"; exit 1; }
done
```

**单轮循环体**（N = `artifact.run_state`.current_round）：

```bash
python3 project/traceability/mounts/scripts/fix_loop.py --action build-spawn-params \
  --mode verify_fix --failure-records-json "$PCDIR/failures_round${N}.json" --round ${N} \
  --result-dir "$PCDIR/" > "$PCDIR/spawn_round${N}.json"
python3 project/traceability/mounts/scripts/fix_loop.py --action process-results \
  --mode verify_fix --failure-records-json "$PCDIR/failures_round${N}.json" \
  --worker-results-json "$PCDIR/worker_results_round${N}.json" --round ${N} \
  --result-dir "$PCDIR/" > "$PCDIR/round${N}_result.json"
```

**fix-worker 盲派发（LD-027，与 pc-plan ② 同一契约）**——`build-spawn-params` 产出的 spawn 参数机械渲染成 `project/traceability/spawn/dispatch/` 下落盘副本，计 `prompt_sha256` 后随 payload 交付；worker **首个动作** Read 该文件并核对 sha256，不符立即 `failed/prompt_hash_mismatch`。**渲染产物全文不得经过主 agent 上下文**（禁止为派发 Read 全文）；worker 终局只给瘦回报（状态词 + 统计计数 + 产物路径清单 + 失败原因），产物全文落盘、主 agent 按路径定点 Read 片段。派发通道：默认 spawn-file；仅当渲染产物 ≲4096B **且** 并发=1 才可 inline，并发>1 或 ≳10240B/份 **必须** spawn-file，禁止降级串行。批粒度：同轮多 worker 在**一条 assistant 消息内成批发起**（或 `run_in_background` 后统一等待），**禁止逐个阻塞等待**。worker 须加载 编码规则，修复范围限 `app/ features/ common/`；worker 角色 = `yxspec-coding-worker`，role prompt 权威 = `project/traceability/mounts/prompts/yxspec-coding-worker.md`（已在编码执行节点收编，本步不重复持有）。

failure_records 构造（compile_error / protocol_compliance / crash / s1_unstable 等 type 与必填字段）见 `project/traceability/mounts/rules/scope-classify-pc.md`；M1 fix_context（`stage: M1_mqtt_compliance`）随重验回编译步重编后**只跑 `-k "retest_k"`**，不全量重跑（参数读写分钟级，省时）。共享基础设施守卫：mqtt-check 已在 fix_context 拦截存储管理类核心文件（不入 candidate_modules），此类失配标 `anchor_blocked` 仅报告、不自动改，需人工 impact 评估。

**轮末判定**——读 `round${N}_result.json.next_action`：

- `all_passed` → 进收官门
- `halt_*` → 收敛终止（转下一步 report，失败态如实进报告）
- `continue` → 收口 passed（状态迁移 `transition --mark-success` + submodule_commit Fixed）→ 重编重验后回循环体（N+1 ≤ `8`；超限或 verify_stuck → 收敛终止转 report）

**收官确认门（all_passed 后强制，本步内执行，不回跳）**——对收口模块全量重验：

1. 重编 G0：`pc_build_check --rebuild`（PC 增量编译，无 ARM clean）。
2. 重跑 G1/S1（含 M1 收官全量；执行命令书与判定口径同 pc-run-verify 步策略 ①~④，crash/scope 规则同 `project/traceability/mounts/rules/scope-classify-pc.md` 同族 crash-linker 规则）。
3. 任一 ❌ → 回循环体（消耗轮次）；全 ✅ → 写 `artifact.round_last_result`（即 `$PCDIR/round_last_result.json`，next_action=all_passed），本步完成。

> 遇到问题先修、修完再报；修复是完整可运行真实实现，禁止 TODO/空函数/`return 0` 桩。达 hard_cap / verify_stuck 终止不视为本步失败——状态如实流转，人工介入点由 report 步在报告列出。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
PCDIR=project/tasks/coding-$BATCH/verify-pc
for p in $PCDIR/round_last_result.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
PCDIR=project/tasks/coding-$BATCH/verify-pc
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-coding-verify-pc \
  --node fix-loop --outputs "$PCDIR/round_last_result.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-coding-verify-pc \
  --node fix-loop --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
