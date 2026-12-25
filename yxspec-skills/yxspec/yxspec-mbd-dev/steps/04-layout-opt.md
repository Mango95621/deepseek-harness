
> **本步原则**：旁路不阻断：布局优化 fail / 超时 / agent 异常一律**仅登记报告**，不作为完成门槛，不回写 mbd_gen/（布局结果只供目检）。顺序硬约束仅一条——本步必须在 codegen 步之后（工作台 baseline 取自 codegen 后的冻结 slx）。派发契约（对任何调度实现成立）：role 依据唯一（渲染产物落盘 + sha256 核对，禁止凭记忆编 prompt，禁止 worker 反向读未渲染定义件充当 role 依据）；瘦回报（终局只回状态词 + 计数 + 产物路径，产物全文落盘不回传）；worker 不派 subagent；超裁升级（需架构决策/上下文不足即停上报，不猜测）；单消息 tool_calls ≤100（含 spawn 数在内的 API 物理总控）。并发指令落到工具调用粒度：同一批次一次性发出全部模型的派发调用，禁止逐个阻塞等待；宿主支持后台模式时用后台模式发起后统一等待。过程留档硬要求：每单元完成先落工作台 temp/exec_log.md 再进下一单元（断点续跑与审计唯一依据）。两级断点续跑：首选续跑原实例（注入「从 exec_log 最后一条继续」），transcript 失效则重新派发并附「工作台已有断点，勿从 baseline 重跑」。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage mbd-dev --node layout-opt \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/tasks/mbd-dev/.spawn/codegen_done.json project/source/app_src/mbd_gen; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：agent-parallel（阶段 4 · 布局优化旁路 + 子流程确认报告）** —— 阶段 3 完成后**逐模型**执行：工作台初始化（确定性脚本）→ 并行派发 `slx-layout-optimizer` 实例（每模型 1 个）→ 审阅返回摘要、audit 结论登记进确认报告「布局优化（目检旁路）」节。**本阶段为旁路目检：fail / 超时 / agent 异常一律仅登记报告，不阻断**（布局结果只供目检，**不回写 `project/source/app_src/mbd_gen/`**）。顺序硬约束仅一条：本步必须在阶段 3 之后（工作台 baseline 取自 codegen 后的冻结 slx）。门控规则正文在 `project/traceability/mounts/rules/mbd-gate-skill.md`——Gate Check 前必须加载。幂等：工作台已存在且 `temp/exec_log.md` 末行为通过 → 该模型跳过。

## ⓪ 前置门禁（rc=2 即停）

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
ARCH=project/tasks/coding-$BATCH/plan/.arch_modules.json

python3 project/traceability/mounts/scripts/mbd_gate.py --gate layout --phase pre \
  --arch-modules "$ARCH" --plan-dir project/tasks/mbd-dev/plan \
  --rte-contract project/tasks/mbd-dev/.spawn/rte_contract.json \
  --rte-file project/source/app_src/rte/ASW_RTE.h --gen-root project/source/app_src/mbd_gen \
  --sw-if-dir project/specs/sw-arch/sw-if --repo-root . --json
```

本门语义 = 「**必跑免阻**」：只判**阶段有没有被进入**（pre 相要求 codegen 产物就绪），不判布局质量；机器落地顺序硬约束（layout 依赖 post-codegen rc=0）。

## ① 备料 · 宿主技能包幂等实体化（工作台 baseline 与规则正文的公共来源）

工作台的 `.claude/skills/slx-layout-optimizer/` 需要「规则正文 + 工具集」两条形状同时在场（`verify_layout.m` / `slx_layout.py` 靠「从 scripts/ 上溯 4 级」定位工作台根）：

```bash
HOST=.claude/skills/slx-layout-optimizer
# （host_supply=off：原铺设行撤除，改为依赖存在性校验）
# （host_supply=off：原铺设行撤除，改为依赖存在性校验）
# （host_supply=off：原铺设行撤除，改为依赖存在性校验）
# （host_supply=off：原铺设行撤除，改为依赖存在性校验）
# （host_supply=off：原铺设行撤除，改为依赖存在性校验）
# （host_supply=off：原铺设行撤除，改为依赖存在性校验）
```

- 幂等：重复执行只是覆盖铺设，无副作用；模板工程 BodyCtrl.slx（4.9MB，只读参考，随 mbd-plan 布局工具集的 assets 目录）**默认不拷**（运行时无脚本加载它，`init_workspace --with-assets` 才补）。
- `.claude/agents` 空目录是 `init_workspace` 的宿主形状检查项，缺则 rc=2。

## ② 逐模型工作台初始化（确定性脚本；工作台位置/规范由布局技能包契约定义，编排侧不重复定义）

```bash
for MF in $(ls project/source/app_src/mbd_gen/*/mbd_codegen_manifest.json 2>/dev/null | tr -d '\r'); do
  MODULE=$(basename $(dirname "$MF"))
  MODEL=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1],encoding='utf-8')).get('model','').removesuffix('.slx'))" "$MF")
  WS=project/source/app_src/mbd_gen/$MODULE/$MODEL_layout_optimizer
  [ -f "$WS/temp/exec_log.md" ] && { echo "skip(幂等): $WS"; continue; }
  python3 project/traceability/mounts/scripts/plan_from_arch_init_workspace.py --model "$MODEL" \
    --src-dir project/source/app_src/mbd_gen/$MODULE --skill-src .claude
done
```

工作台初始化内容：`tools/` + `temp/` → 实体复制技能包到 `<ws>/.claude/skills/slx-layout-optimizer/` → 复制 `<model>.slx` 与 `temp/<model>_baseline.slx` → `gen_layout_units.py` 生成 `tools/` 四件与图表骨架 → 引擎版本防呆 → 打印后续执行剧本。无 `mbd_gen/<module>/` 的模块（无 manifest）跳过并登记报告。

## ③ 盲派发（LD-027：渲染 → 落盘 → 计 hash → 派发，四步全由 shell 机械完成）

**派发契约**（对任何调度实现成立）见 `project/traceability/mounts/rules/worker-boundary.md`：role 依据唯一（渲染产物 + sha256 核对，禁止凭记忆编 prompt）、瘦回报（产物全文落盘不回传）、worker 不派 subagent、超裁升级、单消息 tool_calls ≤100。

**阶段 A · 备料（当前全部待派模型一次做完；本阶段零派发，不调任何 subagent）**

```bash
DISP=project/traceability/invocations/mbd-dev/prompts
mkdir -p "$DISP" project/traceability/invocations/mbd-dev
for MF in $(ls project/source/app_src/mbd_gen/*/mbd_codegen_manifest.json 2>/dev/null | tr -d '\r'); do
  MODULE=$(basename $(dirname "$MF"))
  MODEL=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1],encoding='utf-8')).get('model','').removesuffix('.slx'))" "$MF")
  WS=project/source/app_src/mbd_gen/$MODULE/$MODEL_layout_optimizer
  OUT="$DISP/slx-layout-optimizer-$MODEL.brief.md"
  # 渲染 brief（stdout=渲染产物，直接落盘；stderr 的一行诊断 JSON 是编排器唯一需要看的渲染信息）
  python3 project/traceability/mounts/scripts/render_prompt.py --prompt project/traceability/mounts/prompts/layout-dispatch-brief.md.tpl \
    --map "{model}=$MODEL" --map "{workbench}=$WS" \
    --map "{src_slx}=project/source/app_src/mbd_gen/$MODULE/$MODEL.slx" \
    --map "{skill_root}=$WS/.claude/skills/slx-layout-optimizer" \
    --map "{exec_log}=$WS/temp/exec_log.md" \
    --map "{output_contract}=ok|failed + 单元计数 + 产物路径（<model>_layout.slx / audit 结论 JSON）" \
    --map "{rules_inline}=project/traceability/mounts/rules/worker-boundary.md" \
    --map "{retry_fix_context}=$([ -f "$WS/temp/exec_log.md" ] && echo "工作台已有断点，从 exec_log 最后一条继续，勿从 baseline 重跑" || echo "")" \
    --map "{attempt}=1" \
    --require "{model}" > "$OUT"
  # 拼装唯一 role 依据：role 正文逐字（原件 byte-faithful，不写回）+ brief
  cat project/traceability/mounts/prompts/slx-layout-optimizer.md "$OUT" > "$DISP/slx-layout-optimizer-$MODEL.md"
  sha256sum "$DISP/slx-layout-optimizer-$MODEL.md" | awk '{print $1}' \
    > project/traceability/invocations/mbd-dev/$MODEL.prompt_sha256
  rm -f "$OUT"
done
```

- 渲染输入只含 cell 内常量与本轮参数；**同模型同参数重渲染逐字节一致**（同 sha256）。
- 渲染后残留锚点非零 = 渲染失败（`--require` 已兜 `{model}`；自查 `grep -nE '\{[a-z_]+\}'` 命中即停，不带残留派发）。
- 渲染产物**只进** `project/traceability/invocations/mbd-dev/prompts`，不写回模板目录（prompts 原件 byte-faithful，见 strategy.yaml config）。

**阶段 B · 派发（全部模型在**同一条 assistant 消息**里一次性发出）**

阶段 A 完成后，用**宿主通用 subagent 原语**为每个待派模型发一个 invoke；**窗口内全部模型的 invoke 必须出现在同一条 assistant 消息内**（一条消息 N 个调用，不是 N 条消息各 1 个）。每个 invoke 的 payload（~1KB，N 个并发随便发）：

```text
worker_role: slx-layout-optimizer
prompt_file: project/traceability/invocations/mbd-dev/prompts/slx-layout-optimizer-<model>.md   # 绝对路径
prompt_sha256: <project/traceability/invocations/mbd-dev/<model>.prompt_sha256 的 64 hex>
执行规则：你的第一个动作是 Read prompt_file 并核对 prompt_sha256；不符立即返回 failed/prompt_hash_mismatch，不猜测继续。核对通过后该文件即你的唯一 role 依据。
run_parameters / output_contract / 回报格式: 见该文件「本轮派发参数」节
```

形状示例（2 模型 → 同一条消息 2 个 invoke）：

```text
Agent(description="布局优化 MOD-003", prompt=<payload MOD-003>, run_in_background=true)
Agent(description="布局优化 MOD-007", prompt=<payload MOD-007>, run_in_background=true)
```

发出前自检：本批**全部**待派模型的 invoke 都已出现在当前消息内，才发送。**三类退化均禁止**：

- **禁止逐模型阻塞等待**（发一个 → 等它返回 → 再发下一个）：N 模型耗时退化为各模型之和而非最大值；
- **禁止备料/派发交替**（备一个、发一个）：主 agent 每个回合自身推理约 10–20s，交替会把 N 个实例的启动时刻逐回合摊开；
- **禁止一条消息只放一个 invoke**（每模型一条消息）：正确形状是**一条消息 N 个 invoke**，窗口内全部实例启动差应在数秒内。

（宿主 subagent 原语支持后台模式时，各 invoke 用 `run_in_background` 发起后**统一等待/轮询**等价；`max_inflight=0` 为 `0` 时不限流=全并行，需限流才分批补位——补位同样先走阶段 A 备料、再阶段 B 成批发起。）

派发后一条 bash 批量写全模型调用留痕（不必逐模型开回合）：

```bash
for MF in $(ls project/source/app_src/mbd_gen/*/mbd_codegen_manifest.json 2>/dev/null | tr -d '\r'); do
  MODULE=$(basename $(dirname "$MF"))
  MODEL=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1],encoding='utf-8')).get('model','').removesuffix('.slx'))" "$MF")
  python3 -c "import json,sys,os;p=sys.argv[1];d={'model':sys.argv[2],'module':sys.argv[3],'worker_role':'slx-layout-optimizer','prompt_file':sys.argv[4],'prompt_sha256':open(sys.argv[5],encoding='utf-8').read().strip(),'status':'dispatched'};open(p,'w',encoding='utf-8').write(json.dumps(d,ensure_ascii=False,indent=2))" \
    project/traceability/invocations/mbd-dev/$MODEL.json "$MODEL" "$MODULE" \
    "$PWD/project/traceability/invocations/mbd-dev/prompts/slx-layout-optimizer-$MODEL.md" \
    project/traceability/invocations/mbd-dev/$MODEL.prompt_sha256
done
```

## ④ 回收与异常处置（两级断点续跑，不整跑重跑）

- **审阅各实例返回摘要**（瘦回报：状态词 + 计数 + 产物路径），audit 结论登记进 ⑤ 报告节；
- **agent 异常**：① 首选**续跑**原实例（transcript 上下文仍在：注入「从 `temp/exec_log.md` 最后一条继续」）；② transcript 失效（会话重启 / 找不到实例）→ **重新派发**，prompt 的 `retry_fix_context` 已写明「工作台 `temp/exec_log.md` 已有断点，从最后一条继续，勿从 baseline 重跑」；
- **fail / 超时 / agent 异常一律仅登记报告，不阻断**（`agent_timeout_s=0` 时 `0` = 不设超时，仅登记）；
- 实例无法收敛时如实登记 `failed` + 最后一条 exec_log 位置，**不得**把它写成 done。

## ⑤ 收尾自检 + 复核门

```bash
python3 project/traceability/mounts/scripts/mbd_gate.py --gate layout --phase post \
  --arch-modules "$ARCH" --plan-dir project/tasks/mbd-dev/plan \
  --rte-contract project/tasks/mbd-dev/.spawn/rte_contract.json \
  --rte-file project/source/app_src/rte/ASW_RTE.h --gen-root project/source/app_src/mbd_gen \
  --sw-if-dir project/specs/sw-arch/sw-if --repo-root . --json
```

post 相逐模型判：工作台 `<mbd_gen>/<module>/<model>_layout_optimizer/` 存在 + 交付产物 `<model>_layout.slx` 存在 + `temp/exec_log.md` 留痕存在。**本步不因失败阻断**：缺件模型在 ⑥ 报告中逐条列 `failed` + 原因；`temp/exec_log.md` 末行非通过同样登记，不判本步失败（旁路语义）。

## ⑥ 子流程确认报告（本命令收口；路由由命令编排图派生，正文零路由话语）

阶段 4 收口后 MBD 子流程完成，输出确认报告（**含「布局优化（目检旁路）」节**）：

- **阶段状态**：plan / model / codegen 三段的状态权威 = 产物存在性（任务书目录 / `mbd_gen/<module>/` manifest 契约 / `ASW_RTE.h` 与 `rte_contract.json` 一致）；codegen 段另附 `project/tasks/mbd-dev/.spawn/codegen_done.json`（提交给宿主编排器作 `mbd_model` slice 的 evidence）；
- **布局优化（目检旁路）节**：逐模型状态 `done` / `failed`（含超时 / 异常原因）+ 工作台产物 `<model>_layout.slx` 路径 + audit 结论（`audit_model` 的 `r.pass` 与摘要）+ `temp/exec_log.md` 位置；
- **真实性与遗留**：降级交付 / UF 停机 / 已知偏离 / 未修正的 MAB 偏离逐条列出（不静默丢弃）；
- **完成条件（门槛语义）**：三阶段产物就绪（各阶段门禁 rc=0）+ 每 mbd 模块（任务书 + `mbd_gen/<module>/` + RTE 契约一致）+ 追溯链闭合（`derived_from` 每步可回溯）；**布局优化旁路已执行（成功/失败均登记报告；不作为完成门槛）**；
- **不自动执行下一步**——后续命令路由由 `commands/command-flow.yaml` 出边经 advise 动态渲染（build 汇合由 `check_mbd_ready` 放行）。

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage mbd-dev \
  --node layout-opt --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
