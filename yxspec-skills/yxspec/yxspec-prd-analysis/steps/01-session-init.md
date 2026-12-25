
> **本步原则**：task 文件是本阶段唯一状态账本（PRDFP-* 18 行），每步即时更新，时间精确到秒。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage prd-analysis --node session-init \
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

创建 `project/tasks/task_prd.md`（若已存在沿用，补缺行）：

```bash
T_START=$(python3 -c "from datetime import datetime; print(datetime.now().strftime('%Y-%m-%d %H:%M:%S'))")
```

任务 ID 前缀 `PRDFP-`，18 行 = SESSION / CONFIG / GATE / FPINDEX / BATCH / CONFIRM / BRIEF / EXTRACT（+D{N}）/ ANCHOR / MERGE / JUDGE / PREGATE / GENERATE（+D{N}）/ REVIEW / VERIFY / FINAL；每行含 id/name/type/module/action/verify/done/started_at/finished_at/duration 字段规范（CLAUDE.md 任务字段规范唯一口径）。

spec_id 为空 → 停步，先补全流程身份（不猜、不留空）。

**完成条件**：task 文件存在且含全部 PRDFP 行；`PRDFP-SESSION` → done（记 started_at/finished_at/duration）。后置门控加强：`grep -c "PRDFP-" project/tasks/task_prd.md` ≥ 16。

台账 action：`task-init/task_prd.md`。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/tasks/task_prd.md; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage prd-analysis \
  --node session-init --outputs "project/tasks/task_prd.md" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage prd-analysis \
  --node session-init --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
