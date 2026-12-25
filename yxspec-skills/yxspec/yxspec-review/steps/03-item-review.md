
> **本步原则**：重跑而非信任生成期结果——机械门禁任一 fail 记 Major 偏离并定位到具体规则/产物，不进入逐项判定；逐项遍历不得跳过，每条判定引用被审文件具体位置作证据；severity 按检查单预定义分级不得降级；审查独立性——被审规格文件只读，唯一可写产物是 REVIEW 报告（累加前 .bak 备份）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage review --node item-review \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/config/yxspec.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：audit（机械门禁复跑，旧 phase-mech-gate）** —— 门禁清单只从矩阵表 `project/traceability/mounts/assets/stage-router-matrix/stage_matrix.json` 该 stage 的 `mechanical_gates[]` 取（stage-router 步已回显为 `stats.mechanical_gates`）；**重跑而非信任生成期结果**——plan/Registry/IF/ARCH 可能在阶段内被手改或局部重跑而绕过生成闸门，审查时复跑才能兜住。`stats.mechanical_gates` 为空（多数 stage）→ 跳过本槽直接进逐项审查。

```bash
# ── swe_coding_plan：GATE-PLAN-VALIDATE（absorbed 旧 CHK-PLAN-001/002）
#    注意 validate-tasks 子命令吃**位置参数** plan_file，不是 --plan-file
: "${PLAN_FILE:?编排器注入：swe_coding_plan / swe_coding 的 plan 文件路径}"
python3 project/traceability/mounts/scripts/plan_io.py validate-tasks "$PLAN_FILE" --pretty

# ── swe_coding_plan：GATE-PLAN-LINT（吸收旧 CHK-PLAN-003/005/006）
#    --config 指向该 stage 检查单：meta.lint_rules 是规则阈值唯一权威
python3 project/traceability/mounts/scripts/plan_lint.py --plan-file "$PLAN_FILE" \
  --config project/traceability/mounts/references/review-swe_coding_plan.yaml --pretty

# ── swe_arch：SCAN 四门禁（双轨：逐轨 TRACK ∈ {mcu,mpu} 各跑一遍；单份时 TRACK 为空回退扁平）
: "${SPEC_ID:?编排器注入：项目 spec_id（swe_arch 门禁）}"
for TRACK in mcu mpu; do
  EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
  python3 project/traceability/mounts/scripts/scan_arch.py layout-check --spec "$SPEC_ID" --root . --phase post-arch
  python3 project/traceability/mounts/scripts/scan_arch.py arch-if-consistency-check \
    --contract $EX/sw-arch-if-contract.json \
    --modules  $EX/sw-arch-modules.json \
    --mapping  $EX/mod-swr-mapping.json
  python3 project/traceability/mounts/scripts/scan_arch.py shared-types-validate \
    --sw-shared-types project/specs/sw-arch${TRACK:+/$TRACK}/sw-shared-types.md \
    --sw-shared-types-classify $EX/sw-shared-types-classify.json
  python3 project/traceability/mounts/scripts/scan_arch.py mapping-validate \
    --mapping $EX/mod-swr-mapping.json --require-arch-complete
done

# ── swe_coding：四门禁**单次调用**（纯脚本判定，零 LLM 逐项判定）
: "${MODULE_ID:?编排器注入：模块 ID，如 MOD-003}" "${MODULE_DIR:?编排器注入：模块目录}" "${APP_SRC:?编排器注入：app_src 工程根}"
SOURCE_FILES=$(ls "$MODULE_DIR"/*.c "$MODULE_DIR"/*.h 2>/dev/null)
python3 project/traceability/mounts/scripts/coding_review.py \
  --module "$MODULE_ID" --source-files $SOURCE_FILES --plan-file "$PLAN_FILE" \
  --check-tasks-status --check-orphans --search-root "$APP_SRC" \
  --check-baseline --source-root "$APP_SRC"
```

**判定与落位**：

- **swe_arch 四门禁**：layout-check（SW-ARCH 结构/编号唯一性；`--phase post-arch`：swe_arch 审查时点 SWE.3 产物未生成，不校验 sw-if 布局件，swe_arch_if 收口后的复跑改用 `--phase full`，两口径互不干扰）、arch-if-consistency-check（IF-MOD 1:1 + 溯源 + freeze）、shared-types-validate（shared-types 三区分类；**时序说明**：目标产物属 swe_arch_if 阶段，swe_arch 审查时点 `sw-shared-types.md` / classify JSON 缺失则不判 fail——记「延后补验」偏离（Minor）并注明 `deferred: rerun after swe_arch_if`，swe_arch_if 审查时必须补跑闭环；已有产物照常判定 pass/fail）、mapping-validate（new/evolve 模块 `quality_decisions` 齐全 + `answer∈{是,否}`；new 模块 duty 非空——机械兜底，防 R3 质量决策静默缺失）。
- **swe_coding 四门禁**：GATE-TASKS-STATUS（plan `tasks[]` 所有 type=business 必须 `status=done`，无 blocked/pending/in_progress 残留，`unresolved[]` 无 open 阻塞项）、GATE-TBD-SCAN（源文件 grep `\b(TBD|TODO|FIXME)\b` 命中即 fail，报前 5 条）、GATE-ORPHAN（反死代码：新增非 static 业务出口函数须有调用者）、GATE-BASELINE-DIFF（evolve 模块 `baseline_frozen.public_apis[]` 签名级漂移；new 模块自动跳过）。脚本输出 JSON `passed=true` 即该模块通过；`passed=false` 时 `failures[]` 逐条记 **Major 偏离**（附 failure 详情），**不进入后续流程**——功能正确性由下游验证链承担（编译器→验证→集成→SQT），编码规范由编码规则与 worker self-check 在编码时约束。
- **plan_lint 退出码**：非 0（`PLAN_LINT_VIOLATION=12` / `INVALID_ARGS=1` / `FILE_NOT_FOUND=2`）即该模块门禁 fail；其余规则 violation 记 **Major 偏离**。例外：`['registry_semantic_missing', 'common_deps_empty']` 列出的规则（R3 `registry_semantic_missing` / R6 `common_deps_empty`）记 **skipped**——浮现但不硬阻塞。
- **基线锚定**：lint 输出 JSON 的 `baseline` 段（`plan_sha` / `registry_sha`）**原样抄进** REVIEW 报告头部字段 `plan_baseline_sha` / `registry_baseline_sha`，供后续复核锚定（report-gen 步写入）。
- **任一 fail 的处置**：记为该 stage/模块 Major 偏离并**定位到具体规则或产物**（附 gate JSON / exit code 原文），**不进入逐项判定**；全 pass（rc=0）才继续下一段。
- **辅助扫描（编码期 self-check 复用件，非门禁项）**：`project/traceability/mounts/scripts/check_undeclared_symbols.py`（外部符号权威性）——`--source-files` 列源文件、`--upstream-apis` 吃 plan frontmatter 的 `upstream_apis[]` function 名列表、`--source-root` 指业务源码根；本步不以上述门禁清单之外的自选扫描判 halt。
- **模块前缀记账（per_module）**：swe_coding_plan / swe_coding 的四个门禁按 `GATE-{MOD_ID}-{TASKS-STATUS|TBD-SCAN|ORPHAN|BASELINE-DIFF}` 记录（逐模块可追溯）。

**策略：checklist（检查单逐项审查 + 模块累加，旧 Step A3 / D2 / D3）** —— 机械门禁已在上一槽（`gates`）跑完；**机械门禁全 pass 后才进入本段逐项判定**（任一 fail 已记 Major 偏离并停步，本段不启动）。

**1. 逐项审查** —— 遍历检查单**每一条** checklist item，不得跳过：

- 检查单路径 = 矩阵表该 stage 的 `stats.checklist_path`（stage-router 步回显），Read 加载一次全程复用；
- 判定三态：`pass` / `deviation` / `na`；每条判定必须**引用被审文件中的具体位置或内容作为证据**（章节号 / 表格行 / 原文片段）；
- 偏离项填**偏离描述 + AI 建议修正**，severity 严格按检查单预定义分级，**不得降级**；
- stage 专属首要检查项（命中即 Major，不得放行）：`swe_coding_plan` 的 `CHK-PLAN-001`（done_check 语义）/ `CHK-PLAN-002`（架构决策一致性）/ `CHK-COMMON-TBD-001` 三项 LLM 逐项判定——机械门禁全 pass 之后才做。
- **上游反馈候选（旧 Step A4.5 的第一半）**：对每条 `deviation` 判断根因归属——当前阶段产物可局部修复 → 普通偏离；上游权威产物漏写/错写/矛盾/不可追溯 → 记 `feedback_candidate` 摘要（合成与推荐命令由下一步 verdict-derive 收口）。

**2. 模块化累加（per_module=true，增量语义）** —— 模块审查结果累加到 `stats.report_dir` 下同一份报告：

- **检查项编号加模块前缀**：`CHK-{PLAN|DDD|MDG}-{MOD_ID}-001`；swe_coding 门禁记 `GATE-{MOD_ID}-*`（见 `gates` 槽）；
- **首模块**：报告文件不存在 → 按 `review.md.tpl` 创建（文档头部「审查对象」改为「（按模块审查）」表述），写 §1 摘要（仅当前模块）/ §2 检查明细（表格加「模块」列）/ §3 偏离项；
- **后续模块**：读既有报告 → §2 末尾追加当前模块检查行（模块分隔行区分）→ §3 追加偏离项 → **重汇总 §1 全部已审模块计数** → 变更历史追加 `V1.{N} | {DATE} | AI Review | 追加模块 {MOD_ID} {module_name} 审查`；
- **重审已审模块**：替换 §2 该模块区块、替换 §3 该模块偏离项、更新 §1 统计；**覆盖前备份旧报告为 `.bak`**（幂等）；
- 审查独立性硬约束：被审规格文件只读——累加写只针对 REVIEW 报告自身。

**3. 超大输入的分片派发（旧 Dispatch 段；无具名 worker——审查角色说明以固定骨架进 brief）** —— 默认由主 agent 直接逐项判定（单分片）；**仅当命中下表条件**才派宿主通用 subagent 并行分片（host-native，无固定 model/tools）：

| 触发条件 | 分片方式 |
|---|---|
| 目标规格文件 ≥ 2000 行 | 按章节/模块拆分，分配 subagent 并行审查各分片 |
| 检查单条目 ≥ 20 条 | 按检查维度（完整性/一致性/追溯性/格式）分配 subagent 并行审查 |
| 审查目标为源码（`swe_coding`）且文件 ≥ 5 个 | 按模块分配 subagent 并行审查源码合规性 |
| 上下文 ≥ 80% | 压缩已审查条目详情，只保留偏离项列表与 verdict 统计，不重读全文 |

- **盲派发（blind dispatch）**：拼装产物按固定骨架机械拼成，**不要求主 agent Read 全文**——骨架 = 审查角色（按检查维度/模块）、检查单绝对路径 `project/traceability/mounts/references/review-{stage}.yaml`、目标产物绝对路径、证据引用要求（每条判定引具体位置）、结果返回契约（`pass`/`deviation`/`na` + 偏离描述 + AI 建议）、只读约束（不得修改被审规格文件）。
- **拼装落盘（运行态三分区）**：`project/traceability/review/dispatch/review-{stage}-<shard-id>.md`（**不得落 project/ 之外**，即旧 `project/traceability/spawn/` 位置作废）；`sha256sum` 计 hash 后随 payload 交付 `prompt_file`（绝对路径）+ `prompt_sha256`（64 hex）。subagent 首个动作 Read `prompt_file` 并核对 sha256，**不符立即按 `failed/prompt_hash_mismatch` 上报，不猜测继续**；核对通过后该文件即唯一 role 依据。
- **通道选择**：并行分片（并发 > 1）**必须走 spawn-file，禁止降级串行**；仅「单分片 + 拼装产物 ≲ 4KB + 并发 = 1」才可 inline `prompt_text`。通道选择是主 agent 自主技术决策，不是用户决策点——**禁止向用户提问**。
- **重派**：同分片同参数重派时拼装逐字节一致（同 hash），retry 语义差异只由 `retry_fix_context` 承载。
- **并发纪律（工具调用粒度）**：命中分片条件的，**同一批次发出全部窗口内派发**（或 `run_in_background` 后统一等待）——**禁止逐个阻塞等待**；总耗时应为最慢分片，而非各分片之和。
- **瘦回报**：subagent 把判定明细落盘 `project/traceability/review/dispatch/` 同前缀结果文件，终局回报只给**状态词 + 计数（pass/deviation/na）+ 产物路径**，禁止回传判定全文；主 agent 按路径定点读取汇总为本段输入。
- **收口不可下放**：verdict 自动推导与 REVIEW / SIGNOFF 写入（report-gen 步）始终由主 agent 收口，分片 subagent 不写报告。

- **工作约束（旧执行纪律 5/6）**：单消息 tool_calls ≤ `100`（超出拆多轮或经分片 subagent）；单次 Write ≤ `50` 行（超出用 Edit 追加）；被审输入 ≥ `2000` 行按章节分片读取。

**4. 台账**：`checked` / `deviation` / `na` / `major` / `minor` 计数从各 `--json` 输出机械抄（门禁 rc 与规则命中清单同源）；GATE 命中清单进偏离描述；计数落 `project/traceability/review/counts-{stage}.json` 供下一步机械推导 verdict。

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage review \
  --node item-review --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
