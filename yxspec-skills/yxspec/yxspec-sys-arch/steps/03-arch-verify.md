
> **本步原则**：独立复核口径与 Worker 自检同源（同一份 SYS-AQ 规则）但确定性可重跑；四态判定沉 run.py rc：GREEN/YELLOW 放行收口，RED 按失败项 --goto arch-spawn 回退重派（≤3 轮，与 Worker 自检轮合计计数），escalated 停步输出人工介入点。git 收口归 master 命令级收口，本步不提交。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sys-arch --node arch-verify \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/specs/sys project/config/yxspec.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：four-state（质量门四态独立复核 + 复核报告落盘）** —— Orchestrator 不信任 Worker 摘要：按与 Worker 自检同一份规则单源（`project/traceability/mounts/rules/SYS-AQ-rules.yaml`）做确定性子集独立复核（AQ-00 数据源门 / AQ-21 章节结构 / AQ-22 成本零出现 / AQ-23 TBD 标注 / AQ-28 (估计) 标注 / AQ-18 SR 分配覆盖率），并汇总 binding 警告与 YELLOW 警告清单。幂等：`project/specs/sys/sys-arch-qa-*.md` 已存在且 `independent_verdict: GREEN/YELLOW` 时本步自跳。

**① 独立复核（rc≠0 按 ② 处置）**：

```bash
python3 project/traceability/mounts/scripts/quality-gate-four-state.py --mode verify \
  --spec-config project/config/yxspec.json \
  --arch-doc-dir project/specs/sys \
  --aq-rules project/traceability/mounts/rules/SYS-AQ-rules.yaml \
  --binding project/inputs/extracted/sys/sys-baseline-binding.md \
  --sys-req-dir project/specs/sys \
  --clq-dir project/inputs/clarify/clq_sys \
  --out project/specs/sys/sys-arch-qa-{spec_id}.md \
  --red-block-max 0 \
  --yellow-warn-max 3 \
  --attempt <ATTEMPT> --retry-limit 3 --json
```

（`SPEC_ID` 从 `project/config/yxspec.json` 取得；`--attempt` 从 arch-spawn 的派发轮次承接，RED 回退轮合计计数。）

**② 四态判定与处置**（`--json` 的 `stats.independent` + `stats.worker_rating` 抄步指标台账）：

| rc | 判定 | 处置 |
|---|---|---|
| 0 | **GREEN**（确定性子集全过）| 本步完成 → `--next` 进 cr-close（CR 收尾段，无 pending stub 自跳）；产物 git 提交归 master 命令级收口策略 |
| 2 | **YELLOW**（无 blocking 违例，advisory 警告 ≤ 3）| 警告清单随完成摘要上报，本步完成 → `--next` |
| 1 | **RED**（blocking 违例 > 0 或 advisory 超阈）| 复核报告「RED 项清单」即 `retry_fix_context` → 设计内跳转 `arch-spawn` 回退重派（attempt ≤ 3，与 Worker 自检轮合计） |
| 4 | **escalated**（回退超限 / Worker 上报升级）| 停步，输出人工介入点（RED 项清单 + 已尝试轮数），不得 `--next` |
| 3 | 产物缺失/不可解析 | 停步上报（arch-spawn 未完成，不得复核） |

**③ 完成摘要（GREEN/YELLOW 后向用户报告）**：`sys-arch-{spec_id}.md` 路径、Worker 自检评级 vs 独立复核评级、子系统数 / SW 层数 / SR 分配率（从架构文档 §3/§7 抄录）、binding 警告与未决项。完成后建议由 master 的 advise 策略动态渲染（sys_arch 阶段审查 / SWE.1 软件需求分析），本正文零路由话语。

> 复核报告 `sys-arch-qa-{spec_id}.md` 是本步独立产物（四态裁决证据链）；Worker 自检（AQ 全量语义级）与独立复核（确定性子集）双口径并存，规则同源防漂移。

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
  --node arch-verify --outputs "project/specs/sys" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sys-arch \
  --node arch-verify --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
