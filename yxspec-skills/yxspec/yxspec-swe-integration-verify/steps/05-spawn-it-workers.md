
> **本步原则**：同一批次发出全部窗口内派发（一条 assistant 消息 N 个 invoke），禁止逐个阻塞等待/备料派发交替/一消息一 invoke——串行化会把总耗时退化为各 worker 之和。盲派发（LD-027）：role 正文由本步机械渲染落 project/traceability/dispatch/ 并计 prompt_sha256，派发信封只给 prompt_file + prompt_sha256 + run_parameters——worker 首个动作 Read 该文件核对 sha256，不符即 failed/prompt_hash_mismatch 上报；本 agent 不得为派发而 Read 渲染产物全文，渲染原件保持 byte-faithful，worker 禁读原件充作 role 依据。Worker 是最小执行单元：不读定义文件（role prompt 注入制）、不派 subagent、不改被测源码、不改 integration/CMakeLists.txt（只产片段由本步合并）、禁 git 分支操作、禁读 al/api/*.c 与 al/c/。Orchestrator 不信任 Worker 摘要——每分组独立回收判定（交付物三件 + self_check）通过才置 done；self_check=failed 或摘要非结构化只置该分组 failed 并停止重派，不阻塞其他分组（失败隔离）。队列与批次打点落 task_sw_it.json；每批收尾 git commit 归 master 命令级收口，本步不提交。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-integration-verify --node spawn-it-workers \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/extracted/swe-it project/tasks/.it-sandbox-meta.json project/tests/integration/CMakeLists.txt; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（3 项）"
```

**策略：it-batches（批次队列 + it-worker 并发派发 + 回收合并）** —— ① 备料（队列生成）→ ② 逐批派发 → ③ 回收判定与 CMake 合并 → ④ 全量自检。

**① 备料（队列生成，零派发回合）**：

```bash
python3 project/traceability/mounts/scripts/plan.py plan --proposal project/inputs/extracted/swe-it/it-grouping-proposal.md \
  --meta-json project/tasks/.it-sandbox-meta.json --brief-dir project/inputs/extracted/swe-it \
  --brief-prefix sw-it-brief --out project/tasks/task_sw_it.json \
  --levels "L1,L2,L3" --batch-size 3 \
  --solo-interface-min 10 --json
```

产出 `project/tasks/task_sw_it.json`（meta 块：source_branch / sandbox_commit / pending_source_branches；`cherry_pick_log` 章节自 `project/tasks/.it-sandbox-meta.json` `pick_log` 逐字带上；分组表：group_id / group_name / level / participating_modules / covered_interfaces / status / test_count / it_start / it_done_at / duration）。排序 `L1,L2,L3`（下层先跑，避免上层依赖未知失败）；每批 ≤ 3 个分组；接口数 ≥ 10 的分组**独占槽位**（单独成批）。幂等 carry：队列已存在时既有行 status/test_count/it_start/it_done_at/duration 原样保留（**断点续传语义**：status=done 的分组重入跳过不重派；强制重做删其产物 + 行置 pending 后重跑本命令）。rc≠0（提案/brief 缺失）停步。

**①a 续传确认（旧文 Step 3 断点续传检查收编为队列幂等 + 一次人工裁决）**——队列已存在（pipe 已解析出 done/pending/failed 计数）时**必须先向用户展示进度再动手**：`发现已有进度（N 个已完成，M 个待处理，K 个失败）。继续（跳过 done）还是重置？` —— 选**继续** = 本步按 carry 重入，status=done 的分组跳过不重派（failed 行保留，不自动重派）；选**重置** = 清空 `project/tasks/task_sw_it.json`（或删该文件）后重跑本步 plan，全部行回 pending。用户选择记入台账（decision 字段），**不得静默替用户裁决**。该交互与 grouping 的 [Y/E/A] 确认、sandbox-prepare 的三段交互同属人工决策点。

**② 派发（每批一条 assistant 消息、一次性发出该批全部 invoke；禁止逐个阻塞等待 / 备料派发交替 / 一消息一 invoke）**——先读 role prompt（**仅首次执行**，后续批次不重复读）：`project/traceability/mounts/prompts/it-worker.md` 全文（注入制——Worker 不读定义文件、不派 subagent）。`spec_id` 运行期取值（防动态名自锁，正文零字面 spec）：

```bash
SPEC_ID=$(python3 -c "import json;print(json.load(open('project/config/yxspec.json'))['spec_id'])")
```

每批派发前打点：

```bash
T_IT_START=$(python3 -c "from datetime import datetime; print(datetime.now().strftime('%Y-%m-%d %H:%M:%S'))")
# 更新 project/tasks/task_sw_it.json 本批各行：status → in_progress，it_start → $T_IT_START
```

**②a 机械渲染 role prompt（单次渲染；LD-018）**——派发前用 `project/traceability/mounts/scripts/render_prompt.py` 按锚点映射表把
role prompt 渲染落盘 `project/traceability/dispatch/` 并计 sha256（渲染产物全文**不经 Command 上下文**）：

```bash
GROUP_ID=L1-001 ; GROUP_SLUG=l1_001        # GROUP_SLUG 由 Command 机械派生 = group_id 小写 + `-`→`_`
python3 project/traceability/mounts/scripts/render_prompt.py \
  --prompt project/traceability/mounts/prompts/it-worker.md \
  --map "{group_id}=${GROUP_ID}" \
  --map "{group_id_lower}=${GROUP_SLUG}" \
  --map "{group_name}=${GROUP_NAME}" \
  --map "{briefing_pack_path}=${BRIEF_PATH}" \
  --map "{trace_output_dir}=${TRACE_OUT}" \
  --require "{group_id}" \
  --require "{group_id_lower}" \
  --require "{briefing_pack_path}" \
  > project/traceability/dispatch/prompt_it_${GROUP_ID}.md
sha256sum project/traceability/dispatch/prompt_it_${GROUP_ID}.md   # → prompt_sha256
```

锚点映射表（值来自本轮 run_parameters 的权威值，与 prompt 正文示例冲突时以 run_parameters 为准）：

| 锚点（prompt 内占位） | 值 | 必含 |
|---|---|---|
| `{group_id}` | `${GROUP_ID}`（如 L1-001） | 是 |
| `{group_id_lower}` | `${GROUP_SLUG}`（group_id 小写 slug，如 l1_001） | 是 |
| `{group_name}` | `${GROUP_NAME}` | 否 |
| `{level}` | `${LEVEL}` | 否 |
| `{participating_modules}` | `${MODULES_LIST}` | 否 |
| `{covered_interfaces}` | `${IFACE_LIST}` | 否 |
| `{briefing_pack_path}` | `${BRIEF_PATH}`（sw-it-brief-{group_id}.md 完整相对路径） | 是 |
| `{test_output_dir}` / `{trace_output_dir}` | `${TEST_OUT}` / `${TRACE_OUT}` | 否 |
| `{spec_id}` / `{source_branch}` / `{sandbox_commit}` / `{sandbox_commit_short}` | `${SPEC_ID}` / `${SRC_BRANCH}` / `${SANDBOX_SHA}` / `${SANDBOX_SHA_SHORT}` | 否 |
| `{sw_arch_doc}` / `{sw_if_doc}` | `${ARCH_DOC}` / `${IF_DOC}` | 否 |

必含锚点（`{group_id},{group_id_lower},{briefing_pack_path}`）在源 prompt 缺失 → 渲染 rc=3 **即停，不带残留派发**；渲染产物中残留已映射锚点同样视为失败。其余 `{…}` 占位（`{scenario}`/`{mod_a}`/`{mod_b}` 等）属 worker 分析后自行填充的命名约定，不在此映射。**单次渲染**：`prompt_file`（inline 例外时为 `prompt_text`）是 worker 收到的权威 role 依据，`prompt_path` 仅作溯源登记；禁止把本批未用到的 prompt 预读进 Command 上下文，禁止「Read 模板 → 物化临时 prompt → 再 Read」多趟循环。**确定性**：渲染输入只有 prompt 常量与本轮参数（不含 attempt/时间戳/环境状态）——同分组同参数任何重派重渲染**逐字节一致**；替换不由 AI 凭语义改写。**边界不变（LD-027 盲派发）**：渲染只作用于交付副本，`project/traceability/mounts/prompts/it-worker.md` 原文保持 byte-faithful；渲染产物落 `project/traceability/dispatch/`。worker 禁读 prompt **原件**、切片库与迁移审计目录充当 role 依据（该禁令不覆盖渲染落盘副本）。

**②b 派发信封**——每个 invoke 用宿主通用 subagent 原语，`description = "integration-test {group_id} {group_name}"`，prompt = 渲染产物或绑定字段：

```yaml
worker_role: yxspec-swe-it-worker
prompt_path: project/traceability/mounts/prompts/it-worker.md   # 仅渲染来源登记（未渲染原件），worker 禁读
prompt_file: <project/traceability/dispatch/prompt_it_{group_id}.md 绝对路径（②a 渲染产物落盘副本）>
prompt_sha256: <②a 对 prompt_file 计算的 sha256；worker 首个动作 Read prompt_file 并核对，不符立即 failed/prompt_hash_mismatch 上报，核对通过后该文件即唯一 role 依据>
# inline 例外（仅渲染产物 ≲ 4KB 且并发=1）：以 prompt_text: <渲染产物全文> 替代上面两行；
# 并发>1 或注入体大（≳10KB/份）必须 spawn-file，禁止降级串行。通道选择是 Command 自主技术决策，禁止作为用户决策点提问。
workspace_root: <repo 根绝对路径>
attempt: 1            # 每分组单轮派发；self_check=failed 时记 status=failed（不自动重派），下次运行经队列续跑
run_parameters:
  group_id:              L1-001            # 照抄队列该行
  group_name:            <照抄>
  level:                 <L1/L2/L3>
  participating_modules: [<照抄>]
  covered_interfaces:    [<照抄>]
  briefing_pack_path:    project/inputs/extracted/swe-it/sw-it-brief-{group_id}.md
  test_output_dir:       project/tests/integration
  trace_output_dir:      project/tests/reports/traceability
  spec_id:               TS-IT-<SPEC_ID>   # SPEC_ID 取自 ① 的运行期 bash
  source_branch:         <队列 meta.source_branch>
  sandbox_commit:        <队列 meta.sandbox_commit>
  sw_arch_doc:           sw-arch-<SPEC_ID>.md
  sw_if_doc:             sw-if-<SPEC_ID>-index.md
output_contract:
  - project/tests/integration/test_it_{group_id_lower}.c
  - project/tests/reports/traceability/it-{group_id_lower}_trace.yml
  - project/tests/integration/_cmake_snippet_{group_id}.txt
retry_fix_context: <仅重派时携带上轮失败编号 + self_check_detail；本流程 source 未定义 worker 自动重派>
```

worker 只负责 source role 的输出（生成测试代码 + trace.yml + CMake 片段）与返回摘要；Command 负责 workflow state、分组状态、人工决策、attempt、stop 与 commit authorization。

**②c 形状自检**（与 init/swe-analysis 派发先例同口径）：发送前确认本批**全部**分组的 invoke 都已在当前消息内——正确形状是**一条消息 N 个 invoke**，同批次全部分组的 worker 启动时刻差应在数秒内；批内槽位释放不补派（批次是调度的最小单位，补派归下一批）。派发消息发出后一条 bash 批量写留痕 `project/traceability/invocations/swe-it-worker/{group_id}.json`（agent/version/status/输入输出 + prompt_sha256）。

**③ 回收判定（每批全部 Worker 返回后；Orchestrator 不信任 Worker 摘要，先验交付物）**：

1. 交付物三件核验（每分组）：`test_it_{group_id_lower}.c`、`it-{group_id_lower}_trace.yml`、`_cmake_snippet_{group_id}.txt` 均存在且非空——任一缺失按失败处置（下面第 3 条）。
2. 解析摘要：`test_count` / `interface_count` / `self_check`；**worker 返回非结构化摘要**（无法解析出上述字段）→ 同样按失败处置：该分组置 `status=failed`，解析失败原因入 `notes`。
3. 失败处置（失败隔离，不阻塞其他分组；**失败处置复用本步人工裁量，不静默合成成功**）：self_check=failed 或交付物缺失 → 重派该分组 ≤ 1 次（inline 失败编号 + self_check_detail）；超限仍失败 → 该分组置 `status=failed`，`notes=self_check_detail`，`duration=-`，**停止重派**（**不自动重派**：下次运行经 ①a 续跑裁决恢复，不由本步反复重试）。
4. 合并 Worker 的 CMake 片段到 `project/tests/integration/CMakeLists.txt`（幂等：先剥本分组旧段——`# ── {group_name} 集成测试 ({group_id}) ──` 注释锚点之间的内容——再追加新片段，重入不重复追加）。
5. 聚合目标（本批收尾）：向 `project/tests/integration/CMakeLists.txt` 的 `add_dependencies(integration_tests ...)` 追加 `test_it_{group_id_lower}`（已存在则跳过）。
6. 批次打点：

```bash
T_IT_DONE=$(python3 -c "from datetime import datetime; print(datetime.now().strftime('%Y-%m-%d %H:%M:%S'))")
# duration = T_IT_DONE - T_IT_START 格式化为 Xh Ym Zs
# 更新 project/tasks/task_sw_it.json 本批各行：
#   self_check=passed → status=done, it_done_at=$T_IT_DONE, test_count=N, duration=Xh Ym Zs
#   self_check=failed → status=failed, notes=self_check_detail, duration=-
```

**④ 全量自检（本步收尾，rc≠0 停步）**——队列中全部分组状态 ∈ {done, failed}，无一悬空（pending/in_progress 残留 = 停步补派或补判定）：

```bash
python3 - <<'PY'
import json, sys
from pathlib import Path
q = json.loads(Path("project/tasks/task_sw_it.json").read_text(encoding="utf-8"))
stuck = [g["group_id"] for g in q["groups"] if g.get("status") not in ("done", "failed")]
if stuck:
    print(f"全量自检失败，状态悬空分组: {stuck[:5]}")
    sys.exit(1)
done = sum(1 for g in q["groups"] if g.get("status") == "done")
print(f"全量自检通过：done={done}/{len(q['groups'])}，failed={len(q['groups'])-done}")
PY
```

> 幂等：`done` 分组重入即跳过（队列 carry）；强制重做某分组删其产物 + 行置 `pending` 后重跑。旧文 5.8「git commit 本批产物」不在此执行——git 收口归 master 命令级收口策略（finalize 上移先例）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/tasks/task_sw_it.json project/tests/integration project/tests/reports/traceability; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（3 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-integration-verify \
  --node spawn-it-workers --outputs "project/tasks/task_sw_it.json project/tests/integration project/tests/reports/traceability" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-integration-verify \
  --node spawn-it-workers --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
