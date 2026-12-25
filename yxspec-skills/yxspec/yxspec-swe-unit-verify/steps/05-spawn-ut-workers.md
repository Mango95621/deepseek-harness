
> **本步原则**：Worker 是最小执行单元：role prompt 全文注入（trace.yml schema 权威在其 Phase 4 + 7 条追溯硬性原则 + 通用产出纪律随 prompt 注入），Worker 不读定义文件、不派 subagent、不修改被测源码与 unit/CMakeLists.txt（片段文件由编排器合并）。盲派发（LD-027）：渲染（机械锚点替换）→ 落盘 → 计 sha256 → 派发四步全由 shell 机械完成，Worker 首个动作 Read prompt_file 并核对 prompt_sha256，不符立即 failed/prompt_hash_mismatch 不猜继续；渲染只作用于交付副本，源 role prompt 保持 byte-faithful。并发话术落到工具调用粒度：同一批次发出全部窗口内派发（一条 assistant 消息 N 个 invoke），禁止逐个阻塞等待/备料派发交替/一消息一 invoke；函数数 ≥ 独占槽阈值（config）的模块独占一个槽位，其余同槽混排。回收判定不信任 Worker 摘要口播——先独立反检（test/trace/cmake snippet 三产物落盘 + trace 7 条硬性原则脚本核验 + brief §1 source scope 对账）通过才置 done；摘要缺失/不可解析同样按失败处置；反检失败分诊：brief 责任 → --goto brief-pack 补扫重生成，Worker 责任 → 同模型重派；任一 Worker 失败只隔离该模块，不阻塞其他模块。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-unit-verify --node spawn-ut-workers \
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

**策略：batch-dispatch（批次派发 ut-worker + 回收反检 + CMake 合并）** —— ① 备料 → ②a 机械渲染 role prompt（盲派发）→ ②b 派发信封（同一批次发出全部窗口内派发）→ ③ 逐模块回收反检 → ④ CMake 合并与队列回填 → ⑤ 全量自检。worker role prompt = `project/traceability/mounts/prompts/ut-worker.md` 全文（Phase 4 = trace.yml schema 权威；追溯 7 条硬性原则 + 通用产出纪律随 prompt 注入）；CMake 注册模板 = `project/traceability/mounts/rules/cmake-fragment.md`（Worker §5 与本步合并共用同一权威）。

**① 备料（当前窗口全部待派模块一次做完；零派发回合）**——读 `project/tasks` 取 `done: false` 模块，按 `new,evolve` 优先级排序（new → evolve）；每模块确认 brief 在位：`project/inputs/extracted/swe-ut/sw-ut-brief-mod-{nnn}.md`（缺失 → `--goto brief-pack` 补做，不派发）；打点 `T_ut_start`（bash 取时间戳）写队列行 `ut_start / status=in_progress`；role prompt 原件只读一份，禁止逐模块重读定义文件。

**②a 机械渲染 role prompt（单次渲染 / 确定性 / 边界不变，LD-018 + LD-027）**——派发前用 `project/traceability/mounts/scripts/render_prompt.py` 按锚点映射表把 role prompt 渲染落盘 `project/traceability/dispatch/` 并计 sha256（**渲染产物全文不经主 agent 上下文**；主 agent 只消费 stderr 诊断行）：

```bash
python3 project/traceability/mounts/scripts/render_prompt.py \
  --prompt project/traceability/mounts/prompts/ut-worker.md \
  --map "{module_name}=${MODULE_NAME}" \
  --map "{nnn}=${MODULE_NUMBER}" \
  --map "{NNN}=${MODULE_NUMBER}" \
  --require "{module_name}" --require "{nnn}" \
  --require "{NNN}" \
  > project/traceability/dispatch/prompt_ut_${MODULE_ID}.md      # stdout=渲染产物，直接落盘
sha256sum project/traceability/dispatch/prompt_ut_${MODULE_ID}.md    # → prompt_sha256
```

`MODULE_NUMBER` = module_id 的数字段（如 `020`），`MODULE_NAME` 取自 SW-ARCH。**锚点映射表**（值来自本轮 run_parameters）：`{module_name}` ← `${MODULE_NAME}`（必含）、`{nnn}` ← `${MODULE_NUMBER}`（必含）、`{NNN}` ← `${MODULE_NUMBER}`（必含）；其余 `{...}` 占位（`{func_name}` / `{scenario}` / `{FUNCTION_KEY}` / `{header}` 等）属 Worker 分析被测模块后自行填充的命名约定，**不在此映射**。必含锚点缺失 → 渲染 rc=3 **即停，不带残留派发**；渲染产物中残留已映射锚点同样视为失败。**确定性**：渲染输入只有 prompt 常量与本轮参数（不含 attempt/时间戳/环境状态）——同模块同参数任何重派重渲染**逐字节一致**；替换不由 AI 凭语义改写。**边界不变**：渲染只作用于交付副本，`project/traceability/mounts/prompts/ut-worker.md` 原文保持 byte-faithful。

**②b 派发（工具调用粒度硬纪律）**——**同一批次发出全部窗口内派发：当前窗口全部待派模块的 Agent 调用必须出现在同一条 assistant 消息里（一条消息 N 个 invoke），禁止逐个阻塞等待（发一个等它返回再发下一个）/备料派发交替/一消息一 invoke**。无并发上限（模块数即窗口）；单模块函数数 ≥ 80 独占一个槽位（不与其他模块混槽），其余同槽混排。每个 invoke：`description = "unit-test MOD-{NNN} {module_name}"`，prompt = 渲染产物或绑定字段：

```yaml
worker_role: yxspec-swe-ut-worker
prompt_path: project/traceability/mounts/prompts/ut-worker.md   # 仅渲染来源登记（未渲染原件），worker 禁读
prompt_file: <project/traceability/dispatch/prompt_ut_MOD-{NNN}.md 绝对路径（②a 渲染产物落盘副本）>
prompt_sha256: <②a 对 prompt_file 计算的 64 hex；worker 首个动作 Read prompt_file 并核对，不符立即 failed/prompt_hash_mismatch 上报，核对通过后该文件即唯一 role 依据>
# inline 例外（仅渲染产物 ≲ 4KB 且并发=1）：以 prompt_text: <渲染产物全文> 替代上面两行；
# 本流程渲染体 >4KB 且并发可 >1 → 默认 spawn-file，禁止降级串行。通道选择是 Command 自主技术决策，禁止作为用户决策点提问。
workspace_root: <repo 根绝对路径>
attempt: 1（retry 时递增并附上轮失败编号 + 缺失项清单）
run_parameters:
  module_id:            MOD-{NNN}
  module_name:          <照抄队列行>
  baseline_action:      <evolve/new>
  effective_test_scope: <full/changed-api-lite>
  briefing_pack_path:   project/inputs/extracted/swe-ut/sw-ut-brief-mod-{nnn}.md
  test_output_dir:      project/tests/unit
  trace_output_dir:     project/tests/reports/traceability
source_scope_rule:   严格执行 brief §1/§1.1 source scope 与 scope_check；测试设计/trace.yml/CMake production sources 必须覆盖全部非 excluded source_files_impl；摘要返回 source_files_impl_covered / excluded_source_files / waivers / self_check
test_file_split_rule: 严格执行 brief §3.5 拆分判定与布局约束；摘要返回 test_file_layout / test_source_files / split_required / split_recommended / split_reason / split_factors / single_file_reason；split_required=true 但未拆分 → self_check=failed；拆分后仍单一 executable / 单一 trace / 单一模块报告，trace.yml 每条非 N/A 测试记录 source_test_file
incremental_rule:    effective_test_scope=changed-api-lite 时仅为 changed_api_list 与 minimal_regression_entries 生成/补充测试；legacy public_api 默认不新增；changed_source_functions 必须经 changed_api 或 minimal_regression 覆盖，无法覆盖记 N/A/waiver；trace.yml 增量用例记录 scope_tag: changed/minimal_regression；摘要返回 changed_api_tested_count / minimal_regression_count / fallback_to_full_reason
output_contract:
  - project/tests/unit/test_{module_name}.c 或同模块拆分 test_{module_name}_*.c 存在
  - project/tests/reports/traceability/mod-{nnn}_trace.yml 存在
  - project/tests/unit/_cmake_snippet_MOD{NNN}.txt 存在
  - self_check=passed
retry_fix_context: <仅 retry 时携带上轮失败原因；本流程 source 未定义 worker 自动重派>
```

> worker 只负责 source role 的输出（生成测试代码 + trace.yml + CMake 片段）与返回摘要；编排器负责 workflow state、模块状态、人工决策、attempt、stop 与 commit authorization。

派发消息发出后一条 bash 批量写留痕 `project/traceability/invocations/swe-ut-worker/<module_id>.json`（agent/version/status/输入输出 + prompt_sha256）。

**③ 回收判定（每模块 worker 返回后；不信任摘要口播，先独立反检）**：

```bash
python3 project/traceability/mounts/scripts/collect_check.py --module-id MOD-{NNN} --queue project/tasks \
  --tests-dir project/tests/unit --trace-dir project/tests/reports/traceability \
  --brief project/inputs/extracted/swe-ut/sw-ut-brief-mod-{nnn}.md \
  --summary-file project/traceability/invocations/swe-ut-worker/MOD-{NNN}.json --json
```

- rc=0 → 队列行置 `done=true / status=done / test_count / ut_done_at=T_ut_done / duration`；槽位释放即补派下一模块（补派同样先备料再成批发起）
- rc=1 → 按 issues 分诊：**brief 责任**（义务/场景缺失源头在预扫）→ 不计 Worker retry，修 brief 后 `--goto brief-pack` 补扫重派；**Worker 责任** → 同模型重派 attempt ≤ 1（inline 失败编号 + 缺失项清单）；再失败 → 队列行 `status=failed / notes=self_check_detail`，停止重派
- 失败只隔离该模块，**不阻塞其他模块**

**④ CMake 合并与聚合**（每批回收完成后）——按 `project/traceability/mounts/rules/cmake-fragment.md` 校验各模块 `_cmake_snippet_MOD{NNN}.txt` 形制（generate_mocks/add_executable/target_link_libraries(unity cmock_lib)/add_test 齐备），追加合并到 `project/tests/unit/CMakeLists.txt`（先去重防重入重复追加），聚合目标 `add_dependencies(unit_tests ... test_{module_name})`，合并后删除片段文件。

**⑤ 全量自检（本步收尾，rc≠0 停步不得 `--next`）**——队列中所有 `done: false` 模块要么 `done: true`、要么带 `failed` 记录（**worker 摘要缺失/不可解析 = 非结构化回报 → 同样记 `status=failed`，不置 done**）；`project/tests/reports/traceability/mod-*_trace.yml` 与队列 done 行 1:1；队列行 `function_count` 回填（取 dep json `entries` 计数，旧文 task 字段规范逐字）；摘要汇总抄进步指标台账（test_count 总和 / split_required 模块清单 / changed-api-lite 模块的 changed_api_tested_count / fallback_to_full_reason）。

> **远端执行模式（旧 --remote）声明**——旧仓 `swe-ut-pipeline`（multica MCP 远端 daemon）在本命令不迁执行面：multica MCP 是宿主原语，本仓不实现。其语义等价物 = 本步 ② 的派发通道换成「远端 issue 创建/轮询」（issue_create 替代 Agent invoke、issue_comments 轮询替代返回摘要、git 分支 cherry-pick 回收替代本机产物直读），Gate 增 multica daemon 在线与 agent idle 两项。如需启用，另建 `strategies/dispatch/<remote-impl>/` 实现 cell（io 契约与本 cell 一致），不改 step 正文与 flow。

> 幂等：`done: true` 模块重入即跳过；强制重做某模块删其产物 + 队列置 `done: false` 后重跑；CMake 合并去重可重入。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/tests/unit project/tests/reports/traceability project/tests/reports; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（3 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-unit-verify \
  --node spawn-ut-workers --outputs "project/tests/unit project/tests/reports/traceability project/tests/reports" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-unit-verify \
  --node spawn-ut-workers --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
