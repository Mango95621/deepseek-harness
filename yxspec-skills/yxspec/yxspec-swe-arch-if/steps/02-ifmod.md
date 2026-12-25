
> **本步原则**：编排器禁止直接 Write/Edit IF-MOD（changed 必须 worker 派发，none 才可机械模板化）。并发话术：同一批次发出全部窗口内派发，禁止逐个阻塞等待。worker 有限状态回报 self_check；fail retry 1 次仍败 → 该模块 failed 标注 + delta 兜底 none + UF 继续，不整体停步。worker 不各自 git commit，全部 done 后汇总 changed_files 单次批量提交。全部需 IF 模块 IF-MOD 落盘（pass/failed 标注）才算完成。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-arch-if --node ifmod \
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
for p in $EX/sw-if-plan.json $EX/sw-arch-if-contract.json $EX/mod-swr-mapping.json $EX/.spawn; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（4 项）"
```

**策略：delta-parallel（IF-MOD 生成：delta 分流 + worker 并发 + 模板化，通用 subagent）** —— 前置门禁 →
delta 分流 → brief 预写 → 并发派发 changed 模块 → 模板化 none 模块 → self_check 收口 → 批量提交。
brief schema 与路径硬规则见 `.agents/skills/yxspec-swe-arch-if/rules/brief-schema.md`；派发与降级全表见
`.agents/skills/yxspec-swe-arch-if/rules/worker-dispatch.md`。**本步只处理 module_action ∈ {evolve, new} 的模块——
retain 不生成本步任何产物（INDEX 引用基线，index-types 步表达）；这是设计内分支的产物面表达，不是
两路同归的判定**（changed/none 两路各产不同 generated_by 的 IF-MOD 文件族）。

**① 前置门禁（rc≠0 停步——含旧 gate_arch_if --gate ifmod 判定）**：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
SDIR="project/specs/sw-arch${TRACK:+/$TRACK}"
ARCHDOC="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<SPEC_ID>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch-if/scripts/ifmod-delta-parallel.py --mode entry --plan $EX/sw-if-plan.json --contract $EX/sw-arch-if-contract.json
```

**② delta 分流（设计内分支的机械判定，清单落盘留痕）**：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
SDIR="project/specs/sw-arch${TRACK:+/$TRACK}"
ARCHDOC="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<SPEC_ID>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch-if/scripts/ifmod-delta-parallel.py --mode plan --plan $EX/sw-if-plan.json --contract $EX/sw-arch-if-contract.json \
  --out $EX/.spawn/ifmod-dispatch.json --json
```

- `spawn`（public_api_delta=changed）→ **必须** worker 派发生成 IF-MOD（`generated_by=yxspec-swe-arch-if` 语义：worker 注入 prompt 的 role 名）；编排器**禁止**直接 Write/Edit IF-MOD（即使只剩 1 个模块）。
- `template`（public_api_delta=none）→ **不派 worker**，走 ④ 机械模板化（`generated_by=sw-if-template`）。
- `missing`（contract 有但 plan 无片段）→ 停步回 if-plan 步补片段。

**③ changed 模块并发派发（sliding-window，槽位 = 5）**——

备料（一条 bash 循环写完全部 brief，禁止逐模块开回合）：为每个 spawn 模块 Write
`project/inputs/extracted/swe-arch/.spawn/if-brief-<MOD-ID>.json`（按 brief-schema 填具体值，不留占位；
ISSUE-14：`if-brief-` 阶段前缀命名，避免与 swe-arch impl-judge 阶段同目录 `brief-<MOD-ID>.json`
同名混淆——两阶段 brief schema 不同，误读旧档会 brief_stage_mismatch；
`public_api_delta` 与 `public_api_decisions[]` 从 sw-if-plan.json 按 module_id 拷入；
evolve 缺 baseline → 标 `evolve_baseline_missing=true` + UF(`retain_evolve_baseline_missing`)，
worker 按 delta=unknown 处理、IF-MOD partial，零阻塞）。

role prompt 只读一份：`.agents/skills/yxspec-swe-arch-if/prompts/ifmod-worker.md` 全文（注入制；brief_file 单参制）。
**同一批次把窗口内全部待派模块一次性发出全部 invoke（一条 assistant 消息 N 个 invoke），禁止逐个
阻塞等待 / 备料派发交替 / 一消息一 invoke**；每槽位释放即补下一模块（先备料、再成批发起）。

**派发契约（对任何调度实现成立）**：role 依据唯一 = 上述 role prompt **全文**（禁凭记忆编写、禁让 worker 反向 Read
未绑参定义件充当 role 依据）；**瘦回报**——worker 终局仅回状态词 + 统计计数 + 产物路径清单 + 失败原因，产物全文落盘禁回传；
**worker 不派 subagent**（自审 = 读自己的产出）；**超裁升级**——需架构决策 / 上下文不足 / 连续无进展 → worker 以
fail + 摘要上报，不猜测；**单消息 tool_calls ≤100**——本窗口 spawn 数与同消息其它工具调用合计不得越界；
**worker 不得修改 mod-swr-mapping.json 或 sw-arch-if-contract.json**（❄ 冻结只读）。每个
invoke 的 prompt = role prompt 全文 + 绑参：

```yaml
workspace_root: <repo 根绝对路径>
attempt: 1（retry 时递增并附上轮失败摘要作 retry_fix_context）
run_parameters:
  brief_file: project/inputs/extracted/swe-arch/.spawn/brief-<MOD-ID>.json
  sw_if_mod_template: .agents/skills/yxspec-swe-arch-if/templates/sw-if-mod.md.tpl
  coding_rules_path:    # 空 = 派发时省略该参（worker 跳过 Read）
  uiue_api_facts:       # 仅 UIUE/HMI 模块填 project/inputs/extracted/swe-arch/<track>/uiue-api-facts.json，空 = 省略。
  uiue_binding:         # 仅 UIUE/HMI 模块：HMI-View | HMI-Control | HMI-Model（同 brief），空 = 省略。
                        # worker 据此核对接口名：本模块接口列表的 API 名须为 bindings[uiue_binding].fact_ids 中 kind=api 事实的 symbol，
                        # derived_from 列写 uiue-api-facts:<事实 ID>；对不上 → self_check fail 上报，禁止臆造 UI API 名
  if_mod_dir: project/specs/sw-arch/sw-if
output_contract: [sw-if-<spec>-if-mod-<nnn>.md（changed_files[] 随摘要回传）]
```

任务行 IF-MOD-{NNN}：派发即 add + update in_progress，收口 done/failed。

**收口判定（每 worker 返回后）**——`self_check=pass` → done；`fail` → 重派（同 brief_file，
attempt ≤ 1，旧 IF-B5）；重派仍败 → 该模块 `if_mod_status=failed`
+ delta 兜底 none + UF(`worker_self_check_fail`) + continue；worker 启动失败（旧 IF-B4）同通道
UF(`worker_spawn_failed`)。路径无效（旧 IF-B8）retry 1 仍败 → `header_path_invalid` → 接口降级
`provider_only` + UF(`brief_path_invalid`)。

**④ delta=none 模块模板化（机械生成，不派 worker）**：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
SDIR="project/specs/sw-arch${TRACK:+/$TRACK}"
ARCHDOC="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<SPEC_ID>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch-if/scripts/gen_if_mod_template.py \
  --plan $EX/sw-if-plan.json --contract $EX/sw-arch-if-contract.json \
  --mapping $EX/mod-swr-mapping.json \
  --template .agents/skills/yxspec-swe-arch-if/templates/sw-if-mod.md.tpl \
  --spec <SPEC_ID> --out-dir $SDIR/sw-if
```

脚本自按 contract 权威集合过滤（changed/非 evolve 跳过；retain 不生成），逐文件打印生成清单抄进台账。

**⑤ 批量提交（全部 worker done 后单次提交，消除并发 git 锁竞争）**——worker 不各自 commit，只在摘要
回传 `changed_files[]`：

```bash
git add <汇总的全部 changed_files>   # 仅 IF-MOD md（+ 若有 brief 副产物），逐文件 add
git commit -m "Added:SWE.3 IF-MOD 批量生成(<MOD-ID 列表>)"
```

**对外接口全量展开（旧口径对齐）**：changed 模块的 IF-MOD 覆盖 `public_api_decisions` 全部条目
（含 retain 逐条列原型+参数+derived_from）；delta=none 模板 IF-MOD 由 existing_public_apis 全量
retain 展开。二者共同构成与 registry verified 口径一致的对外 freeze 面；禁止把对外接口缩略为
"基线头自证"。

> 幂等：`project/specs/sw-arch/sw-if/sw-if-<spec>-if-mod-<nnn>.md` 已存在的模块自跳（spawn 清单按
> 产物存在性过滤；强制重生成删对应 IF-MOD 后重跑）。failed 标注的模块重跑即重派。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
SDIR="project/specs/sw-arch${TRACK:+/$TRACK}"
ARCHDOC="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<SPEC_ID>${TRACK:+-$TRACK}.md"
for p in $SDIR/sw-if; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
SDIR="project/specs/sw-arch${TRACK:+/$TRACK}"
ARCHDOC="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<SPEC_ID>${TRACK:+-$TRACK}.md"
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-arch-if \
  --node ifmod --outputs "$SDIR/sw-if" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-arch-if \
  --node ifmod --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
