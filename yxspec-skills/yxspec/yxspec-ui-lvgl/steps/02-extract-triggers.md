
> **本步原则**：Q1 零 AI 自由度——界面显示类判定/触发源提取/四分类/闭环校验全部由脚本裁决，禁止人工改判。零臆造——token 解析不到（V38）或不在 signal-binding 接收集（V39 正向）即降级 unresolved 并如实列报告，不猜不造；命中多类记 needs_split 供拆条登记，不合并成一类。只读上游三件（SW-SRS / signal-binding / protocols），产物 ui-trigger-map-<spec_id>.json 幂等覆盖（指纹随上游刷新）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage ui-lvgl --node extract-triggers \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/specs/sw-srs project/config/signal-binding.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：extract（触发源提取，Q1，确定性脚本）** —— 扫 SW-SRS 中界面显示类 FUN 条目（V36 口径），逐条提取三源挂钩行与触发源 token，做 V38/V39 闭环校验后写 `project/specs/ui-lvgl/ui-trigger-map-<spec_id>.json`（schema 见 `project/traceability/mounts/rules/ui-trigger-map.schema.json`）。判定口径（四分类关键词表）见 `project/traceability/mounts/rules/binding-rules.md` §1。spec_id 由 `project/config/yxspec.json` 派生。

```bash
python3 project/traceability/mounts/scripts/triggers-extract.py --spec-config project/config/yxspec.json \
  --srs-dir project/specs/sw-srs --signal-binding project/config/signal-binding.json \
  --protocols-dir project/specs/protocols --id-map project/specs/sw-srs/id-map-{spec_id}.json \
  --ui-dir project/specs/ui-lvgl --buses "CAN" --json
```

**步骤（源 phase-1 逐条）**：

1. 扫界面显示类 FUN（V36 口径：标题/正文关键词 + 需求来源含 `parsed_ui_ue` 链接的 12c 豁免），每条提取 `swr_id`、三源挂钩行、触发源 token；标 `[UI-LOCAL — 无协议触发]` 的进旁路清单 `ui_local`（不入触发源闭环）。
2. **V38 校验**（token 可解析）：经 `project/traceability/mounts/scripts/signal_index.py` 的 `resolve_token()`；解析不到 → `status=unresolved` 并列报告，**不臆造**。
3. **V39 校验**（正反双向）：消费 token 集合 ⊆ `signal-binding.signals` 键集；每个接收信号被 ≥1 条 SWR 消费（covered by 报文级口径）——未覆盖者列 `v39_uncovered_signals`。
4. 按 `project/traceability/mounts/rules/binding-rules.md` §1 关键词表打 `binding_class`；命中多类记 `needs_split=true` 供后续拆条登记（**不合并**）。
5. `sources` 记 sw-srs / signal-binding / id-map 的 sha256 供 stale-report 对账；条目 `status` 状态机 `extracted → matched → dynamic_done → bound`（`unresolved` / `ui_local` 为旁路）。

**结果判定（读 `--json` 输出）**：

- `ok=true` → 本步完成；抄 `summary`（entries/unresolved/ui_local/needs_split/v39_uncovered）进台账；
- `ok=false`（rc=2，存在 unresolved 或 V39 未覆盖 **映射仍写出**）→ **停步上报**：向用户复述 `problems` 前若干条与 `unresolved` 清单，由人工处置（回 SWE.1 补触发源，或标 `[UI-LOCAL]`）后重跑本步；
- `protocols_indexed=false`（`project/specs/protocols` 缺失）→ V38 校验整体跳过（`skipped: 协议索引为空`），如实告知用户「本次未做 token 可解析校验」。

> 幂等：重跑覆盖写，指纹随上游刷新；上游变更后由 stale-report 报过期、重跑本步即自愈。
> 协议文档路径属**产品基线件**（`project/specs/protocols`，非节点产物）——换产品线仍在，故可直引。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/specs/ui-lvgl; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage ui-lvgl \
  --node extract-triggers --outputs "project/specs/ui-lvgl" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage ui-lvgl \
  --node extract-triggers --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
