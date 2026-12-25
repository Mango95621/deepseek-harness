
> **本步原则**：只读 PRD 与 CLQ/binding 存在性事实，不读 parsed 全文。批次方案与章节号一律取自最终 PRD（prd-{spec_id}.md）实文——`prd-merged.md` 仅作条目机读源，其章节号不作派发依据（generate 重组章节号后不回写中间产物）。⏸ 用户确认批次方案后才可进入下一步；要求调整 → 改 sys-briefing.yaml 后重跑本步。前置校验 rc≠0 停步（PRD 缺失/clq_sys 存在且有 blocking 未关闭/分批完整性断言失败——漏分类或分类落两批即停下重新分片）；binding 过期为 advisory——WARN 降级，不停步。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sys-analysis --node brief-gen \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/specs/prd project/config/yxspec.json project/inputs/clarify; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（3 项）"
```

**策略：domain-greedy（前置校验 + PRD 功能域分批）** —— 先确定性校验上游前置（旧 scan_sys.py gate / binding-check 逻辑收进本 cell run.py，与 sys-arch 共用、主会话统一归位 core/scripts/ops），再按 PRD 功能域构造 worker 批次方案（briefing pack），落盘 `project/inputs/extracted/sys/sys-briefing.yaml`。

**① 前置校验 + 分批**（确定性脚本，rc≠0 停步——issues 即停步原因，不得带病派发；binding 缺失/过期 = advisory WARN 不停步）：

```bash
python3 project/traceability/mounts/scripts/batching-domain-greedy.py --spec-config project/config/yxspec.json --prd-dir project/specs/prd \
  --clq-root project/inputs/clarify --binding-file project/inputs/extracted/sys/sys-baseline-binding.md \
  --parsed-index project/inputs/parsed/sys/index.yaml --review-dir project/specs/prd \
  --out project/inputs/extracted/sys/sys-briefing.yaml --categories-max 3 \
  --ratio-max 1.3 --json
```

校验项：spec_id 读取（`project/config/yxspec.json`；缺失按 unknown 继续，PRD 检查处失败——旧脚本行为原样保留）；PRD 存在性（缺失 glob `prd-*.md` 非 `.bak` 兜底）；clq_sys CLQ 矩阵存在且有 blocking 未关闭 → 阻塞（矩阵缺席 = 无 SYS 澄清，跳过）；binding 缺失/时效（`project/inputs/parsed/sys/index.yaml` mtime 晚于 binding）→ advisory WARN；review 产物按四种规范命名统计不阻塞。`--json` 的 stats（req_entry_count / category_count / batch_total / batch_integrity）抄进步指标台账。

**rc 语义**：`rc=1` = PRD 缺失 / blocking CLQ 未关闭（停步）；`rc=2` = **分批完整性断言失败**（各批 FC 去重并集 ≠ PRD §3.1 功能清单全集，或某 FC 落两批）——停下重新分片，禁止进入下一步（旧 SI-16 实测：13 批漏 FC-05，Phase 1 全部完成后 4a 合并才暴露，被迫补批 + 就地重排）。

**② 批次方案确认（⏸ 本步完成前置）** —— 向用户复述工作流概览（数据取 ① 的 JSON + `project/inputs/extracted/sys/sys-briefing.yaml`）：

```text
SYS.2 系统需求分析工作流概览
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Phase 1: Worker 分解   sliding-window（槽位见 worker-spawn cell config）
Phase 2: Finalizer 收编  4 子阶段（4a 合并去重 → 4b 编号分片 → 4c 章节生成并发 → 4d 装配+质量门）
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
输入: project/specs/prd/prd-{spec_id}.md（{N} 条目，{M} 个功能分类）
批次方案: {K} 个 batch（每 batch 1~3 分类，条目数比 ≤ 1.3）
binding: {ok | missing（WARN）| stale（WARN）}
重试上限: Worker 每 batch ≤2 轮（retries≥2 标记 failed 继续）/ Finalizer 子阶段 ≤3 轮 / 质量门 RED 回退 ≤3 轮
```

**用户确认批次方案后才可 `--next`**；用户要求调整 → 直接改 `project/inputs/extracted/sys/sys-briefing.yaml` 的 batches 表（或删文件重跑 ①）后重新确认。

> 幂等：`project/inputs/extracted/sys/sys-briefing.yaml` 已存在且 spec_id 一致 → ① 摘要复述后自跳（重入即续）；换 spec_id 或强制重规划需删文件重跑。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/sys/sys-briefing.yaml; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sys-analysis \
  --node brief-gen --outputs "project/inputs/extracted/sys/sys-briefing.yaml" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sys-analysis \
  --node brief-gen --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
