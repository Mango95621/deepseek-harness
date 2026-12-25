
> **本步原则**：本命令不是 worker，不经任何本地 spawn 或旧 pipeline 重新路由：执行面全部在 multica 远端 daemon。G3/G4 是本步前置门——daemon 非 online 或无 agent idle 即停步，**不静默降级为本地 spawn**（降级 = 换命令 swe-unit-verify）；无可用 agent 时按 poll_interval 等待并回报，不抢跑。并发控制落到工具调用粒度：同一批次一次性发出窗口内全部 issue_create（或 run_in_background 后统一等待），**禁止逐个阻塞等待**（发一个等它完成再发下一个会把 N 个模块耗时退化为各之和）；在飞 issue 数不得超过 concurrency，槽位释放即补派下一模块（sliding-window）。issue 的 description 必须是渲染产物（role prompt 全文 + brief 全文内嵌），不得凭记忆现写 prompt，也不得只发一句『见某文件』——远端 Worker 读不到本机文件。队列状态只由 issue 事实回填：看到 UT_DONE_ 信号词且 branch 行存在才置 in_review 候选，BLOCKED/COMPILE_FAILED/PUSH_BLOCKER 原样记入 notes 并置对应 status；超时（poll_timeout_min 内无 comment）先 issue_rerun 一次，仍无回报置 timeout。任一模块失败只隔离该模块，不阻塞其他模块；全部在飞窗口清空且队列无 pending 才可 --next。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-ut-pipeline --node remote-dispatch \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/tasks project/inputs/extracted/swe-ut; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：dispatch（multica 远端 issue 在飞窗口调度）** —— ① 前置门 G3/G4 → ② 备料（队列 + brief + run_parameters + tier 分档）→ ③ 机械渲染 issue prompt → ④ 批量 `issue_create`（同批发出）→ ⑤ 轮询与 sliding-window 补派 → ⑥ 队列回填与收尾自检。Worker role prompt = `project/traceability/mounts/prompts/ut-remote-worker.md` 全文；issue 描述模板 = `project/traceability/mounts/templates/ut-worker-issue.md`；CMake 注册模板 = `project/traceability/mounts/rules/cmake-fragment.md`。

> **远端执行面纪律**：本命令不是 worker，不经任何本地 spawn 或旧 pipeline 重新路由。multica MCP 是本步唯一派发通道；MCP 缺失或 daemon 非 online → 停步上报，**禁止静默降级为本地 spawn**（降级 = 换命令 `swe-unit-verify`，产出格式一致可互换）。

**① 前置门（G3/G4，源 §3 逐字）**——派发前**同一批次**发出两个探测（不逐个等）：`mcp__multica-remote__daemon_status()` 与 `mcp__multica-remote__agent_list()`。结论原样落 `project/traceability/agent-pool.json`（G3/G4 证据，运行态留痕）。

- G3：daemon 非 online → 停步上报「daemon 未启动」，**不派发任何 issue**。
- G4：`idle` agent 数为 0 → 按 `60` 秒间隔重新 `agent_list`（源 §8
  「全部 agent busy → 等待，每 60s 检查 agent_list」），等待期间回报「无可用 agent，已等待 N 轮」；
  连续等待超过 `20` 分钟仍无 idle → 停步上报（不抢跑、不降级）。
- multica MCP 原语不可用（工具不存在/无权限）→ 停步上报「multica MCP 未装载」，
  `force_local_spawn_fallback=False` 恒 false。

**② 备料（当前窗口全部待派模块一次做完；零派发回合）**——读 `project/tasks` 取未完成模块
（`done=false` 且 `status ∉ {done, in_review, failed, blocked, timeout}`）；优先级 `new → evolve`
（源 Step 3 分档依据）；每模块确认 brief 在位：`project/inputs/extracted/swe-ut/sw-ut-brief-mod-{nnn}.md`
（缺失 → `--goto brief-pack` 补做，不派发）。从队列 `run_parameters`
节取 `repo_url` / `repo_dir` /
`app_branch`（**唯一权威来源，禁止在正文或 run.py 里写字面分支名/仓库地址**；
该节由 plan-confirm 步落盘，缺失即上游未配置 → 停步回 plan-confirm）。

> **偏离源登记（源 §2 参数 `--skip-compile`："Worker 仅生成代码不编译（协调器统一编译）"）**——
> 本命令的远端执行面下该参数**未做成独立开关**：Worker 侧 Phase 7「远端编译验证（≤3 轮修复）」
> 恒定执行（`project/traceability/mounts/prompts/ut-remote-worker.md` 无跳过分支，且明文「不得带编译失败继续 push」），
> 协调器侧「统一编译」的对偶 = `report` 步 config `local_build_verify`（缺省 false；置 true 时按
> 源 §4 Step 7 的 `cmake .. -DAPP_SRC_DIR=… → make unit_tests → ctest` 链复验）。即：源的
> 「Worker 不编译 / 协调器统一编译」模式在本命令需改由 report 步 `local_build_verify=true` 表达，
> 无 per-run 跳过编译参数（此处显式登记为未落位项，不静默丢弃）。

**③ 机械渲染 issue prompt（单次渲染 / 确定性）**——每模块用 `project/traceability/mounts/scripts/render_prompt.py` 把
`project/traceability/mounts/templates/ut-worker-issue.md` 与 `project/traceability/mounts/prompts/ut-remote-worker.md` 拼装渲染为一份 issue 描述
落 `project/traceability/dispatch/`（**渲染产物全文不经主 agent 上下文**，主 agent 只消费 stderr 诊断行）：

```bash
python3 project/traceability/mounts/scripts/render_prompt.py \
  --prompt project/traceability/mounts/templates/ut-worker-issue.md \
  --map "<MODULE_ID>=${MODULE_ID}" --map "<MODULE_NAME>=${MODULE_NAME}" \
  --map "<BASELINE_ACTION>=${BASELINE_ACTION}" \
  --map "<BASE_BRANCH>develop" \
  --map "<APP_BRANCH>=${APP_BRANCH}" --map "<REPO_URL>=${REPO_URL}" --map "<REPO_DIR>=${REPO_DIR}" \
  --map "<PIPELINE_VERSION>swe-ut-pipeline v1.0" \
  --map "<BRIEFING_PACK>=$(cat project/inputs/extracted/swe-ut/sw-ut-brief-mod-${MODULE_NNN}.md)" \
  --require "<MODULE_ID>" --require "<MODULE_NAME>" --require "<BRIEFING_PACK>" \
  > project/traceability/dispatch/prompt_ut_${MODULE_ID}.md     # stdout = 渲染产物，直接落盘
sha256sum project/traceability/dispatch/prompt_ut_${MODULE_ID}.md    # → prompt_sha256
```

必含锚点缺失或渲染产物残留已映射锚点 → 渲染 rc=3 **即停，不带残留派发**。确定性：渲染输入只有
模板常量与本轮模块参数（**brief 全文来自盘上文件，不来自主 agent 记忆**）——同模块同参数重渲染逐字节一致。
`<MODULE_ID_LOWER>` 锚点一并映射为 module_id 小写（trace 文件名用），`<MODULE_UPPER>` 映射为
module_id 的数字段（CMake 宏名前缀）。派发信封另计 `prompt_sha256`，与 issue_id 一并写留痕。

**④ 批量创建 issue（工具调用粒度硬纪律）**——**同一批次发出全部窗口内 `issue_create`：当前窗口全部
待派模块的调用必须出现在同一条 assistant 消息里（一条消息 N 个 invoke），禁止逐个阻塞等待（发一个等
它完成再发下一个）/备料派发交替/一消息一 invoke**（宿主支持后台模式时，各 invoke 用
`run_in_background` 后统一等待/轮询等价）。在飞 `in_progress` issue 数不得超过
`4`（`0` = 无上限，显式语义非默认）；窗口满时不再新建，等槽位释放
再补（见 ⑤）。

```python
mcp__multica-remote__issue_create(
    title="[UT v1.0] {module_id} {module_name} unit-test",   # 标题形制 = config.issue_title_tpl 逐字
    description=<③ 的渲染产物全文>,                            # Worker 唯一执行 prompt（role + brief 内嵌）
    assignee=<② 分档选出的 idle agent.name>,
    priority="high",
)
```

**Agent 分档（源 §6 tiered 表逐字）**——`model_strategy=tiered`：

| 条件 | Agent 模型 | 理由 |
|---|---|---|
| `baseline_action ∈ new` | opus 池 | 新模块测试设计复杂度高 |
| `function_count > 21 - 1` | opus 池 | 大模块需要更强推理 |
| 其余（evolve 且函数数不超阈） | sonnet 池 | 简单模块 sonnet 足够 |
| `model_strategy=opus` | 全部 opus 池 | 高保真模式 |
| `model_strategy=sonnet` | 全部 sonnet 池 | 经济模式 |

池 = `agent_list()` 里 `status == "idle"` 且 `model` 含 `opus` /
`sonnet` 的 agent；两池皆空 → 回 ① G4 等待语义。**同一 agent 不得被
同一窗口内两个模块同时占用**（指派后立即从窗口池扣除）。

派发消息发出后，用**一条 bash 批量**写留痕 `project/traceability/invocations/ut-remote-worker/<module_id>.json`
（issue_id / assignee / model / prompt_file / prompt_sha256 / brief_path / status / dispatch_at），
并把队列行置 `status=in_progress`、回填 `issue_id`、`ut_start`。

**⑤ 轮询与 sliding-window 补派（源 §4 Step 4 + §8 逐字）**——按
`60` 秒间隔对**全部在飞 issue 同一批次**取
`mcp__multica-remote__issue_comments(id=<issue_id>)`（一次消息 N 个调用，禁止逐个阻塞等待），
按信号词分诊：

| comment 命中 | 处置 | 队列 |
|---|---|---|
| `UT_DONE_{ModuleId}`（形如 `UT_DONE_MOD020`） | 解析摘要（branch / test_count / compile / ctest），记 `branch` 与 `ut_done_at` | `status=in_review` |
| `BLOCKED`（`BLOCKED:` 环境缺失） | 原样记 blocker 原因 | `status=blocked` |
| `COMPILE_FAILED` | 记「编译 3 轮失败，待人工修复」 | `status=failed` |
| `PUSH_BLOCKER` | 记 push 失败原因 | `status=blocked` |
| 无信号词且距今 > `20` 分钟 | `issue_rerun` 重试（≤ `1` 次）；仍无 comment | `status=timeout` |

- **槽位释放即补派**：任一 issue 进入终局（done/blocked/failed/timeout）→ 立刻从队列取下一个
  `pending` 模块补进窗口（补派同样走 ②备料 → ③渲染 → ④成批发起）。
- **失败只隔离该模块**：blocked/failed/timeout 不阻塞其他模块继续；全部终局后才进收尾自检。
- **全部 agent busy**：不新建 issue，按 `60` 重新 `agent_list()` 等待。

**⑥ 队列回填与收尾自检（rc≠0 停步，不得 `--next`）**——队列每行必须落到终局态
（`status ∈ {in_review, failed, blocked, timeout}` 且 `issue_id` / `branch`（有则）已回填）；
仍有 `pending` / `in_progress` → 本步未完成，继续轮询不得推进。计数（模块总数 / 各终局态数 /
在飞峰值 / 等待轮次 / issue_create 次数）抄进步指标台账。留痕目录
`project/traceability/invocations/ut-remote-worker/` 与队列行 1:1。

> 幂等：队列行已终局（`in_review`/`failed`/`blocked`/`timeout`）重入即跳过，不重复建 issue；
> 强制重跑某模块删其队列行状态字段 + 删留痕后重跑；issue prompt 重渲染同参数逐字节一致。

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-ut-pipeline \
  --node remote-dispatch --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
