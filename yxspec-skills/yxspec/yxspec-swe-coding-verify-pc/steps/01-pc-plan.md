
> **本步原则**：目录强隔离：本命令产物只落 $BDIR/verify-pc/，严禁读写 $BDIR/verify/（嵌入式专属）；INDEX 为共用单源只读。retain 模块不 spawn worker（纯浪费）也不进 G1 启动组（报告标 n_a）；review swe_coding 为软读取（缺位或未过不阻塞，报告注明机械门禁未执行）。仅验证本次变动模块（baseline_action ∈ {new, evolve}）。本步不依赖外部三件（pc-verify / pc-env / mqtt-check，ISS-032）——三件缺失时本步仍可正常执行到底，直到后续步首次需要才 BLOCK；M1 前置仅 --mqtt-check 且 --platform≠linux 时执行。派发纪律（LD-027 盲派发）：worker 渲染产物全文不得经过主 agent 上下文，主 agent 只消费 stderr 诊断行与瘦回报；role prompt 同一轮多次派发只机械取用一次，运行时上下文全部在 dispatch payload。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-coding-verify-pc --node pc-plan \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**策略：plan-spawn（PC 验证计划生成）** —— 批次定位 → 门禁判定 → VP spawn（仅 new/evolve）→ G1 关键词派生 → 可选 M1 前置。判定口径见 `project/traceability/mounts/rules/vp-filter-rules.md` 与 `project/traceability/mounts/rules/m1-preflight.md`。幂等：`artifact.g1_keywords` 已存在且非空则本步自跳。

**外部能力边界（ISS-032）**：本步只用本 cell assets + run.py，`pc-verify` / `pc-env` / `mqtt-check` 三件**均不参与**——三件缺失时本步仍可完整执行到底（首次需要它们时的 BLOCK 发生在 pc-build / pc-run-verify / report-restore 步）。

**宿主资产铺设（幂等，先于 ①）**：工作区根 `.claude/` 自备（清单见 references/host-deps.md）（VP worker agent；取 link_skills 挂载路径，重跑覆盖同源内容，换机/重克隆零手工供给）：

```bash
# （host_supply=off：宿主件由工作区自备，包内不携带，清单见 references/host-deps.md）
mkdir -p .claude/agents
# （host_supply=off：原铺设行撤除，改为依赖存在性校验）
[ -e project/traceability/mounts/prompts/yxspec-verify-plan-worker.md ] || { echo "宿主依赖缺失（host_supply=off：工作区自备）: yxspec-verify-plan-worker.md"; exit 1; }
```

**① 批次定位 + 门禁判定**（确定性脚本，rc=2 停步——issues 即停步原因）：

```bash
python3 project/traceability/mounts/scripts/vp-plan-spawn.py --stage plan --platform win --done-min 1 --json
```

读 JSON：`batch_dir`（$BDIR）与 `pc_dir`（$PCDIR=$BDIR/verify-pc，本命令唯一写入目录族）、`modules_by_status`、`project_path`；`ok=false` → 按 issues 停步（INDEX 缺失 / done < 1）。`review_swe_coding` 为软读取信息项（verdict ∈ {approved, conditional} 记录，缺位/未过**不阻塞**，报告阶段注明「编码完成机械门禁未执行，功能正确性由 PC 运行时验证兜底」）。快照落 `runtime.gate_report`（即 `$PCDIR/.spawn/verify_gate.json`）。

**② VP spawn（仅 new/evolve done 模块，滑动窗口并发 5）**——对 `modules_by_status.done` 中 plan frontmatter `baseline_action ∈ {new, evolve}` 的模块，用宿主通用 subagent 原语派发 `yxspec-verify-plan-worker`（传 `platform=pc`、`project_path`、`plan_file`＝module 行 `plan_file` 字段）。**retain 模块不 spawn**（其 VP 产出在运行阶段会被 G1 关键词过滤丢弃、报告标 n_a，spawn 即纯浪费）。

**盲派发（LD-027，本步硬纪律）**——role prompt 正文取 `project/traceability/mounts/prompts/yxspec-verify-plan-worker.md`（同一轮多次派发只机械取用一次）；**渲染（role 正文逐字 + 本模块参数块追加尾部）→ 落盘 `$PCDIR/.spawn/dispatch/` → 计 `prompt_sha256` → 派发**四步全程 shell 机械完成。**禁止为派发 Read 渲染产物全文**（主 agent 只消费 stderr 诊断行）；worker 终局回报限「状态词 + 统计计数 + 产物路径清单 + 失败原因」（**瘦回报**），产物全文一律落盘、禁止回传正文，主 agent 按路径定点 Read 片段。

**派发通道（controller 自主技术决策，禁止作为用户决策点提问）**：默认 **spawn-file**——payload 以 `prompt_file`（绝对路径）+ `prompt_sha256` 交付；worker **首个动作** Read 该文件并核对 sha256，不符立即 `failed/prompt_hash_mismatch` 上报，核对通过后该文件即唯一 role 依据（语义等同注入）。仅当渲染产物 ≲4096B **且** 并发=1 才可 inline（`prompt_text` 全文注入）；并发>1 或注入体 ≳10240B/份 **必须**走 spawn-file，禁止降级串行。两通道 payload 均登记 `prompt_sha256`；同模块同参数重派渲染逐字节一致（同 hash）。禁令边界：worker 禁读的是 role prompt **原件**、切片库与迁移审计目录（未渲染件），**不是**渲染产物的合法落盘副本。

payload 至少含：`worker_role` / `prompt_path`（溯源登记）/ `prompt_file` / `prompt_sha256` / `workspace_root` / `script_dir` / `shared_scripts_dir` / `platform: pc` / `attempt` / `run_parameters`（module_id · module_name · coding_plan_file · srs_file · module_dir · protocol_related · unresolved · task_blockers 派生数据）/ `output_contract`（worker 零写盘，仅返回结构化 VP 列表）/ `rules_inline: [{slice_id: worker-doc-base, sha256}]`；run 阶段 fix 重派额外承载 `retry_fix_context`（previous_failures / fix_context，retry 语义差异只由此承载）。

派发机械命令（每模块一次；渲染→落盘+hash→派发三步全 shell）：

```bash
mkdir -p "$PCDIR/.spawn/dispatch"
DISPATCH_FILE="$PCDIR/.spawn/dispatch/yxspec-verify-plan-worker-${MODULE_ID}.md"
cat "project/traceability/mounts/prompts/yxspec-verify-plan-worker.md" > "$DISPATCH_FILE"   # role 正文机械落盘（无锚点则原样）
printf '\n\n' >> "$DISPATCH_FILE"                              # 追加本模块参数块（run_parameters 派生，机械拼装）
PROMPT_SHA256=$(sha256sum "$DISPATCH_FILE" | cut -d" " -f1)     # 登记进 payload；禁 Read 全文（LD-027）
```

**批粒度（必须写到工具调用级）**：同一批次全部待派模块在**一条 assistant 消息内成批发起**宿主 subagent 调用（窗口推进：每槽位释放即补下一模块），或 `run_in_background` 后统一等待。**禁止逐个阻塞等待**（串行化 → 总耗时 = 各模块之和，调大并发槽位无效）。派发后一条 bash 批量写留痕 `project/traceability/invocations/verify-pc-plan/<module_id>.json`。

**③ G1 启动组关键词派生**——收集全部 worker 返回的 `vp_list`，按最小防御解析（判定表见 `project/traceability/mounts/rules/vp-filter-rules.md`：done 正常合并 / failed 记失败不重试 / 无法识别重试一次后记 parse_error），把 G1 启动组关键词限缩到 `baseline_action ∈ {new, evolve}` 模块（仅验证本次变动模块）→ 去重写入 `artifact.g1_keywords`（即 `$PCDIR/g1_keywords.txt`，$PCDIR 取 ① JSON 的 `pc_dir`；每行一个启动关键词）。其它模块在报告矩阵标 `n_a`。

**④ M1 前置门禁（仅 `--mqtt-check` 开启且 `--platform≠linux`；缺省跳过）**——把「会被误判成 bug」的环境因素挡在 fix loop 外：

```bash
python3 project/traceability/mounts/scripts/check_imei_idle.py --base-url {mqtt_base_url} \
  --imei {imei} --threshold 120 --timeout 10
```

IMEI 解析链：`--mqtt-imei` → 环境变量 `MQTT_IMEI` → mqtt-check 缺省测试 IMEI `860000000001076`（第三档只服务前置占用判定，**须记录来源**；run 阶段 M1 禁用该档）。base-url 取 `--mqtt-base-url`（无缺省）。rc=1（busy）→ 停步，提示换 `--mqtt-imei <空闲IMEI>`（避免与 win-sim/真机抢同 cid 踢线）；rc=0（idle）→ 放行；rc=2（请求/解析异常）→ 保守放行，报告标注请求异常。

> 完成即衔接下一步（旧编排 `--gate run` 门禁 = 下一步入口判定 `g1_keywords.txt` 存在，由其 run.py rc 承担）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
PCDIR=project/tasks/coding-$BATCH/verify-pc
for p in $PCDIR/g1_keywords.txt; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
PCDIR=project/tasks/coding-$BATCH/verify-pc
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-coding-verify-pc \
  --node pc-plan --outputs "$PCDIR/g1_keywords.txt" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-coding-verify-pc \
  --node pc-plan --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
