
> **本步原则**：无任何作答痕迹即停步（rc=3 等用户作答，禁止空跑导入、禁止越过停等继续收段）；48h 超时是确定性时间戳比较不是判定步——超时按退避规则标 [CLQ-PENDING] 降级继续（质量门 YELLOW），answer 到达后批量替换；答案必须来自用户作答原文，臆造即违规。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sys-clarify --node answer-import \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/clarify/clq_sys; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：collect（Matrix 作答导入与 48h 超时退避）** —— 扫 `project/inputs/clarify/clq_sys/clq-sys-matrix-*.md` 未答原件，机械校验作答并固化 `-answered.md`（旧 phase-5 STOP 后半 + phase-6 import-answer + 超时检测/退避合并）。

```bash
python3 project/traceability/mounts/scripts/answer-collect.py --matrix-dir project/inputs/clarify/clq_sys --stale-hours 48 --json
```

- **半停止闸（rc=3）**：`answer_status.answered = 0` 且未到 48h → `answers_none` 停步——**这是设计内停步**：向用户复述 Matrix 路径与三阶段分工（SYS.2 P0/P1 → 系统工程师；SYS.3 P1/P2 → 产品经理+系统工程师；IFACE P1/P2 → 系统架构师），等作答后 `--goto answer-import` 重入；不是故障，禁止越过停等继续收段、禁止伪造答案。
- **48h 超时退避（rc=0，`mode=backoff`）**：`(now - generated_at) > 48` 且仍无作答 → 按旧退避规则继续：全部涉及条目标 `[CLQ-PENDING]`、下游质量门按 YELLOW 降级、pending 清单写入 `-answered.md` 尾段——answer 到达后再跑本步批量替换为决策值并重新评估。超时判定是确定性时间戳比较，沉在本 run.py（`generated_at` vs 当前时间），不立判定步。
- **作答格式校验**：逐条核对 `clq_id` / `answer` / `answered_by` / `answered_at` 四字段；格式不合法或 `errors[]` 非空（CLQ-ID 拼写错/被删条目）→ 退回用户补答（rc=2），不得臆造答案。
- **未作答条目如实上报**：`open` 计数与明细随 `--json` 抄进台账；柔性导入——已答部分先固化，未答项不阻塞本步（P0 未答且未超时才 rc=3 停等）。
- **幂等**：重复导入同 Matrix 结果一致；`-answered.md` 整文件覆盖刷新（作答集合变化即反映），未答原件保留不动。
- **产物头部版式**：`project/traceability/mounts/templates/answered-header.md.tpl`（统计/退避语义改版式改资产，不改流程）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/clarify/clq_sys; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sys-clarify \
  --node answer-import --outputs "project/inputs/clarify/clq_sys" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sys-clarify \
  --node answer-import --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
