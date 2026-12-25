
> **本步原则**：只读质量报告做汇总判定，不产新内容。四态语义：GREEN/YELLOW 放行进收尾；RED 回退修复 ≤3 轮（按根因删对应产物后 --goto 重跑对应步，路由表见正文）；escalated 停步输出人工介入点汇总（fault 台账已记，不得 --next）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sys-analysis --node quality-merge \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/extracted/sys project/specs/sys; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：cross-phase（跨 Phase 质量串联，确定性脚本）** —— 聚合 Phase 1 worker 质量报告与 Phase 2 finalizer A.3 质量门，机械判定四态并落盘汇总 `project/inputs/extracted/sys/quality-summary.md`。

**① 汇总判定**（确定性脚本；rc 语义 = 停步判据，机械可判，不写 prose）：

```bash
python3 project/traceability/mounts/scripts/quality-cross-phase.py --extract-dir project/inputs/extracted/sys --specs-dir project/specs/sys \
  --out project/inputs/extracted/sys/quality-summary.md --red-fallback-limit 3 --json
```

- `rc=0`（GREEN / YELLOW）→ 本步完成：YELLOW 的警告项随完成摘要向上报告（记录但不阻塞）
- `rc=2`（RED 可回退）→ 按 JSON `routes` 根因路由表回退：删对应产物后设计内跳转 `<目标步>`
  （worker batch failed → `--goto worker-spawn`；A.3 blocking 门失败 → `--goto finalizer-merge`）。
  回退修复轮数 ≤ 3，超限按 escalated 停步
- `rc=1`（escalated / 报告缺失不可解析）→ **停步**，输出人工介入点汇总（`project/inputs/extracted/sys/quality-summary.md` 问题清单；fault 台账已记，不得 `--next`）

**② 台账**：`--json` 的 worker_batches 计数（总数/failed 数）、gate_rating、fallbacks 计数抄进步指标台账。

> 完成判据：`project/inputs/extracted/sys/quality-summary.md` 落盘且 verdict ∈ {GREEN, YELLOW}（或 RED 回退轮数 ≤ 3 后复判转 GREEN/YELLOW）。质量门规则定义源 = `project/traceability/mounts/rules/SYS-quality-gate-rules.yaml`（G1~G17，仅供人工对照报告读数，判定由 ① 的 rc 承载）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/sys/quality-summary.md; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sys-analysis \
  --node quality-merge --outputs "project/inputs/extracted/sys/quality-summary.md" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sys-analysis \
  --node quality-merge --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
