
> **本步原则**：注入制派发：role prompt 全文随 dispatch payload 注入，worker 以注入内容为唯一 role 依据，禁止反向读任何定义/切片文件；worker 不派 subagent、worker 不 commit（提交归 master 命令级收口）。本步只派 1 个 Worker——一条 assistant 消息单 invoke 发出；未来多 Worker 分片时必须同一批次发出全部派发（或 run_in_background 后统一等待），禁止逐桶/逐个阻塞等待。有限状态回报四态：GREEN/YELLOW → 本步完成进 arch-verify；RED → --goto arch-spawn 回退重派（≤3 轮，retry_fix_context=RED 项清单）；escalated/重派超限 → 停步输出人工介入点。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sys-arch --node arch-spawn \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/extracted/sys/sys-arch-brief.md project/specs/sys; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：single-worker（单 Worker 架构生成 + AQ 质量门自检，通用 subagent 注入制派发）** —— 备料判态 → 单 Worker 一次 spawn 完成 §1~§8 → 回收判四态。role prompt 与入参/输出契约见 `project/traceability/mounts/prompts/arch-worker.md`。

**① 派发前判态（先于一切派发；断点续跑 = 节点幂等）**：

```bash
python3 project/traceability/mounts/scripts/arch-worker-single-worker.py --mode status \
  --spec-config project/config/yxspec.json \
  --arch-doc-dir project/specs/sys \
  --retry-limit 3 \
  --attempt <ATTEMPT> --json
```

- rc=0（产物已在且评级 GREEN/YELLOW）→ **本步自跳**（断点续跑：`sys-arch-{spec_id}.md` 已冻结存在则不重派），直接 `--next` 进 arch-verify
- rc=3（无产物/评级待生成）→ 取 `--mode payload` 组装后进 ②
- rc=1（RED）→ 按重派通道 ④ 处理；rc=4（escalated/重派超限）→ 停步，输出人工介入点（fault 台账已记，不得 `--next`）

**② 备料（派发前一条 bash 取齐 payload，零派发回合）**：

```bash
python3 project/traceability/mounts/scripts/arch-worker-single-worker.py --mode payload \
  --spec-config project/config/yxspec.json \
  --brief project/inputs/extracted/sys/sys-arch-brief.md \
  --sys-req-dir project/specs/sys \
  --clq-dir project/inputs/clarify/clq_sys \
  --binding project/inputs/extracted/sys/sys-baseline-binding.md \
  --baselines-dir project/inputs/baselines \
  --arch-template project/traceability/mounts/templates/sys-arch.md.tpl \
  --aq-rules project/traceability/mounts/rules/SYS-AQ-rules.yaml \
  --anchor-dir project/config/anchor-templates --anchor-dir project/traceability/mounts/templates \n  --anchor-prefix "" \
  --attempt <ATTEMPT> [--retry-fix "<上轮 RED 项清单>"] --json
```

rc=2（硬输入缺失）→ 停步上报，不得带病派发。输出的 `payload.run_parameters` 即派发绑定参。

**③ 派发（单 Worker，一条 assistant 消息单 invoke 发出）**——用宿主通用 subagent 原语调起 Worker：Read `project/traceability/mounts/prompts/arch-worker.md` 全文作为 role prompt（**注入制**：worker 以注入 prompt 为唯一 role 依据，不读任何定义文件/切片库、不派 subagent、不反向读取锚点目录之外的共享副本），派发 prompt = role prompt 全文 + 绑参：

```yaml
worker_role: sys-arch-worker
prompt_text: <project/traceability/mounts/prompts/arch-worker.md 全文，worker 唯一 role 依据>
workspace_root: <repo 根绝对路径>
attempt: <ATTEMPT>（RED 回退时递增并附 retry_fix_context）
retry_fix_context: <仅 RED 回退轮携带：上轮质量门报告 RED 项清单>
run_parameters:
  spec_id: <SPEC_ID>                                    # project/config/yxspec.json 取得
  brief: project/inputs/extracted/sys/sys-arch-brief.md
  sys_req_path: <I1 sys-req-{SPEC_ID}.md>               # I1 为硬门禁，缺失 worker 阻塞
  clq_matrix: <I2 clq-sys-matrix-*.md（优先 *-ANSWERED，回退任意匹配）>
  anchor_template_dir: <payload run_parameters.anchor_template_dir>   # I3 发现目录（产品目录优先命中，空则命令默认回退）
  baseline_binding: project/inputs/extracted/sys/sys-baseline-binding.md            # I4（缺失警告但继续，回退 baselines/）
  baselines_dir: project/inputs/baselines         # I5~I9 由 worker 按正文动态 Glob 发现
  arch_template: project/traceability/mounts/templates/sys-arch.md.tpl
  aq_rules: project/traceability/mounts/rules/SYS-AQ-rules.yaml
  binding_warning: <brief-gen 携带的 binding 警告，无则空>
output_contract:
  artifact: project/specs/sys/sys-arch-<SPEC_ID>.md
  sections: §1~§8 全部章节（严格按 arch_template 结构）
  self_gate: 附录质量门报告（AQ-00~AQ-29 逐项 + 综合评级 completed/completed_with_warnings/blocked）
  status: GREEN | YELLOW | RED | escalated
```

派发消息发出后一条 bash 写留痕 `project/traceability/invocations/sys-arch-worker/sys-arch-worker-attempt<ATTEMPT>.json`（agent/attempt/status/输入输出）。

**④ 回收判定（Worker 返回后，读产物附录质量门报告）**——重跑 ① `--mode status`（`--attempt` 递增）：

- `GREEN` / `YELLOW` → 本步完成（YELLOW 的警告清单随步携带交 arch-verify 汇总）
- `RED` → **回退修复（设计内跳转）**：组装 `retry_fix_context = 上轮 RED 项清单` 后设计内跳转 `arch-spawn`（同参重派，attempt+1，≤ 3 轮）
- `escalated` / 重派超限 → 停步，输出人工介入点（含 RED 项清单与已尝试轮数），不得 `--next`

> 幂等：产物存在且评级 GREEN/YELLOW → status rc=0 自跳（重入即续）；强制重新生成需删 `sys-arch-{spec_id}.md` 后重跑。
> Worker 侧质量门自检（AQ-00~29 + ASPICE BP1~BP8）的规则单源 = `project/traceability/mounts/rules/SYS-AQ-rules.yaml`；本策略不做二次复核——独立复核归 arch-verify 步。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/specs/sys; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sys-arch \
  --node arch-spawn --outputs "project/specs/sys" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sys-arch \
  --node arch-spawn --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
