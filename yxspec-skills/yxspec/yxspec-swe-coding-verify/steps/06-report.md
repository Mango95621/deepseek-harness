
> **本步原则**：firmware_stale=true 禁止对任何模块 mark-verified（全部改标 verify_stuck，「人工介入点」注明跳过烧录致 firmware_stale 需重烧重验）——即使全 VP ✅ 也不可豁免。入口判定：`$BDIR/verify/.spawn/run_state.json` 缺失 = run 未收敛（run 首步 init-run-state 必产该件）→ 停步提示先完成 run 阶段（源 gate --gate report 继承位）。passed_with_residual 的残留模块同样不得 mark-verified（保持 verify_stuck，下游 Gate 可见），每条残留触发 defect-report 确保不静默消失。报告只读产物汇总不产新事实：每个数字从 run_state / *_result.json / s1_stability.json / mqtt|rs485 result 现读，不从记忆手编；模板内置的 legacy 字面路径以批次实际路径覆盖。UF 候选参数不足输出 feedback_command_ready=false + missing_required_fields，不得编造命令；源口径 yxspec-feedback 的入口以 yxspec-next 权威映射表为准（本轮落宿主 `yxspec-upstream-feedback` + `/yxspec:feedback create`）。仅当 UF 修复后确认属客户/SOR/需求范围变化才走 change 并关联 CR。硬人工确认点：passed_with_residual 收口须用户显式授权。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-coding-verify --node report \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**策略：mark-verified（收尾：门控 + 报告 + 残留追踪）** —— firmware_stale 门控 → 逐模块 mark-verified → 渲染报告 → 待澄清残留 → UF 反查 → passed_with_residual 残留。门控规则与「最终结论」决策矩阵单源：`project/traceability/mounts/rules/mark-verified-gates.md`；报告模板：`project/traceability/mounts/templates/coding-verify-report.md.tpl`。

**包内依赖（LD-037，vendored 于 `scripts/`，经 `project/traceability/mounts/scripts/` 挂载）**：`transition.py`（原宿主 `coding-state-transition`）；`yxspec-upstream-feedback`（UF 候选命令生成）；`defect-report`（残留缺陷报告）。`fix_history` 摘要读 `project/tasks/coding-{batch}/pipeline_state.json`（本步策略 scripts/ops/pipeline_state.py 所记账本）。

**① 批次定位 + 入口判定**（源「--gate report」继承位：run 首步 init-run-state 必产 run_state，缺失即 run 未收敛 → 停步）：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
BDIR=project/tasks/coding-$BATCH
VDIR=$BDIR/verify
INDEX=$BDIR/coding-plan-index.md
TE=$(python3 project/traceability/mounts/scripts/track_env.py --index "$INDEX") || exit $?; eval "$TE"
[ -f "$VDIR/.spawn/run_state.json" ] || { echo "前置产物缺失：无 $VDIR/.spawn/run_state.json（run 未收敛，先完成 log-verify/fix-loop 步）"; exit 1; }
```

**② firmware_stale 门控 + mark-verified**（规则见 mark-verified-gates.md「firmware_stale 门控」）：

- `run_state.firmware_stale=true` → **禁止**对任何模块 mark-verified（即使全 VP ✅），全部改标 verify_stuck，「人工介入点」注明「跳过烧录致 firmware_stale，需重新烧录后重验」。
- 对每个最终全 ✅ 模块（且 firmware_stale=false）：`python3 project/traceability/mounts/scripts/transition.py --module <module_id> --to verified --mark-verified`。
- `verify_stuck` 模块：`python3 project/traceability/mounts/scripts/transition.py --module <module_id> --to verify_stuck`（不 mark-verified），「人工介入点」独立列出；`fix_history` 摘要从 `pipeline_state.json.modules.{module_id}.fix_history[]` 取最近 N 轮 `(round,errors,verdict)`。

**③ 报告生成**——按 `project/traceability/mounts/templates/coding-verify-report.md.tpl` 渲染 `$VDIR/coding-verify-report.md`：`verify_start` 读 run_state 的 `t_verify_start`、`verify_done_at` 取当前时间、最终 VP 结果回填 plan.md。**模板首部 `verify_start:` / `verify_plan:` 行的 `project/tasks/coding-verify/...` 为源模板 legacy 字面**（faithful 保留）——渲染时以批次实际路径覆盖：`verify_start` 填 `$VDIR/.spawn/run_state.json` 读出的 `t_verify_start`，`verify_plan` 填 `$VDIR/coding-verify-plan.md`。M1 行/段（仅 `mqtt_check` 开启）：读 `$VDIR/mqtt/fix_context.yaml + result.json` 汇总 pass/env_blocked/failed 计数，专段填目标 IMEI（源 --mqtt-imei，设备端必填禁默认）/base-url/结论/修复轮次；M2 行/段同构（485 端口；ADDR-MAP 等观察项仅报告）；未开启标「未启用」。

**④ 待澄清残留追踪**——对每个 done 模块反查 plan frontmatter `unresolved[]` + `resolution[]`（`python3 project/traceability/mounts/scripts/plan_io.py read-index-module "$INDEX" --module <module_id> --field plan_file` 取 plan_file），按 mark-verified-gates.md「最终结论」决策矩阵逐条判定（resolved×C4/G2 是否 fail × blocking_for_TASK × advisory 六行），填报告「待澄清残留追踪」段；无 unresolved 显「本轮无待澄清残留」。

**⑤ SW-ARCH / SW-SRS 反向更新建议**——汇总所有 `resolution[].followup_arch_update==true` 项。每条入表项**必须**按 `yxspec-upstream-feedback`（= 本仓命令 `/yxspec-upstream-feedback`，已命令化、不再当宿主 skill 加载）产出候选，输出精确 `/yxspec:feedback create` 命令 + 参数表 + `feedback_candidate` payload；参数不足输出 `feedback_command_ready=false` + `missing_required_fields`，**不得编造命令**。「建议更新位置」由 `unresolved.source_anchors[]` 启发（SW-ARCH §x.y → 写 SW-ARCH 章节；SW-SRS:Lxxxx → 写对应 SWR-ID）。仅当 UF 修复后确认属客户/SOR/需求范围变化才执行 `/yxspec:change` 并关联 CR。

**⑥ passed_with_residual 残留缺陷**（仅 result=passed_with_residual，须用户显式授权收口——硬人工确认点）：残留模块**不得** mark-verified（保持 verify_stuck，下游 unit/integration Gate 可见）；每条残留触发 `yxspec-defect-report`（= 本仓命令 `/yxspec-defect-report`）生成缺陷报告（根因在上游由 defect-report 转 UF）；报告「残留缺陷」段逐条列出（模块/缺陷摘要/授权原因/缺陷报告 ID）。

> 幂等：报告以 `$VDIR/coding-verify-report.md` 落盘为完成信号，重入重新渲染覆盖（transition 已 verified 的模块跳过重复标记）。下游建议（/yxspec:swe-unit-verify）由命令级 advise 按命令编排图渲染，本步正文零路由话语。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/tasks; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-coding-verify \
  --node report --outputs "project/tasks" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-coding-verify \
  --node report --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
