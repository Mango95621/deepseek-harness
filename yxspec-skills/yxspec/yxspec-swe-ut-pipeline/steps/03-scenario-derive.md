
> **本步原则**：禁止全函数一刀切 ok/error_path：每个场景必须按矩阵规则从真实原型/返回类型/依赖/协议语义推导，输入事实全部来自 dep-mod-{nnn}.json（SW-IF/源码交叉后的原型），臆造原型即臆造场景。最低场景门是硬约束不是建议——full 模式每个 SW-IF public_api 至少 normal+negative（或明确 N/A/waiver 理由）；changed-api-lite 仅覆盖 changed_api_list 与 minimal_regression_entries；每个 lifecycle_api/callback_api/reachable internal_static/每个 impl .c 各有适用下限；有参数函数必含参数场景、有外部依赖函数必含 dependency_fail、协议/编码/缓冲函数必含 protocol/boundary/overflow。门槛裁决由 scenario_check.py 执行，不自评通过；场景重生成走 reuse_policy 合并（keep/new/stale/na），已存在且触发/预期未变的 scenario_id 必须保留，禁止静默删除。场景矩阵在协调器侧生成后随 brief 注入远端 Worker（Worker 只消费 §3.2 场景矩阵，不重新发明场景）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-ut-pipeline --node scenario-derive \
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

**策略：matrix-derive（差异化场景矩阵推导 + 最低场景门）** —— ① 备料（读 dep json）→ ② 按矩阵规则推导（LLM）→ ③ scenario_id 稳定分配与 reuse_policy 合并 → ④ 最低场景门确定性裁决。产出 `project/inputs/extracted/swe-ut/mod-{nnn}-scenarios.md`。**推导规则全部在 `project/traceability/mounts/rules/scenario-matrix.md`**，本 strategy.md 只写流程与分工。

> 本步即旧源 `skills/coding/swe-ut-pipeline` §4 Step 2 的「提取函数清单 → 生成 Briefing Pack」之间那一面（源明文「复用现有 swe-unit-verify Step 3-4 的逻辑」）。场景矩阵在协调器侧一次生成、随 brief 全文注入远端 Worker；远端 Worker**只消费** §3.2 场景矩阵，不重新发明场景（避免远端各自推导导致口径漂移）。

**① 备料**——队列 done 模块跳过；读 `project/inputs/extracted/swe-ut/dep-mod-{nnn}.json`：四类入口清单（public_api/lifecycle_api/callback_api/internal_static + 可达性）、真实原型/返回类型/参数特征（SW-IF 与源码交叉后）、mock_headers、callback 注册点、coverage obligations 骨架、增量清单（changed_api_list/changed_source_functions/minimal_regression_entries）。

**② 场景推导（LLM，逐入口按矩阵规则执行）**——禁止全函数一刀切 `ok, error_path`；每个入口按 `project/traceability/mounts/rules/scenario-matrix.md` §1 参数级 / §2 返回值级 / §3 依赖失败 / §4 协议状态并发推导，每条场景必须给出：输入/触发条件、Mock/Stub 行为（明确到 API 名称和返回值）、预期结果。N/A 场景必须写 N/A 理由（`explicit`）。

**③ scenario_id 分配与合并**（规则 §5）——`MOD{NNN}-{FUNCTION_KEY}-{SCENARIO_KEY}`：FUNCTION_KEY 由函数名规范化（大写，非字母数字转 `_`，连续 `_` 合并）；SCENARIO_KEY 用语义键（NORMAL_OK / NULL_PARAM / DEPENDENCY_MQTT_FAIL / BOUNDARY_PAYLOAD_MAX…），不用顺序号。重生成合并走 reuse_policy（keep/new/stale/na）：已存在相同 scenario_id 且触发条件/预期结果未变 → 保留；新增只追加；不再适用标 stale 或 N/A，**禁止静默删除**。

**④ 最低场景门**（规则 §6；确定性裁决，rc≠0 按 issues 补场景重写，不得带病进 brief）：

```bash
python3 project/traceability/mounts/scripts/scenario_check.py --dep project/inputs/extracted/swe-ut/dep-mod-{nnn}.json \
  --scenarios project/inputs/extracted/swe-ut/mod-{nnn}-scenarios.md \
  --min-entry 2 --min-file 1 --json
```

裁决口径（`--json` stats：`entries_total / public_total / lifecycle_total / callback_total / static_reachable_total / scenarios_total / na_total / file_coverage_total`）：每个 SW-IF public_api ≥ normal+negative 或明确 N/A/waiver；changed-api-lite 模式仅裁决 changed_api_list（≥ normal+negative）与 minimal_regression_entries（≥ smoke/no-crash/idempotent）；每个 lifecycle_api ≥ normal + dependency_fail/noop 适用项；每个 callback_api ≥ normal + invalid/noop/boundary 适用项；每个 reachable internal_static 被至少一个场景间接覆盖或记 N/A；每个 impl .c ≥ 一个非 N/A 场景/义务/正式 waiver；有参数函数含参数场景、有外部依赖函数含 dependency_fail、协议/编码/缓冲函数含 protocol/boundary/overflow。

场景输出在 mod-{nnn}-scenarios.md（内存事实落盘，brief-pack 步逐行抄写），覆盖率字段与义务 ID 对齐 dep json 的 COV/FPH 编号。

> 幂等：mod-{nnn}-scenarios.md 已存在且 check rc=0 → 跳过（重入即续）；dep json 变更 → 重推导（reuse_policy 合并保 ID 稳定）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/swe-ut; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-ut-pipeline \
  --node scenario-derive --outputs "project/inputs/extracted/swe-ut" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-ut-pipeline \
  --node scenario-derive --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
