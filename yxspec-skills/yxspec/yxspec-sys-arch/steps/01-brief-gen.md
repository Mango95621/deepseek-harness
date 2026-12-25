
> **本步原则**：门禁不过（rc=1）停步上报不得带病备料；binding 缺失/过期与 CLQ 矩阵缺席为 advisory 警告随步携带不阻塞（CLQ 缺席=按无 SYS 澄清降级作业，Worker 标 [CLQ-MISSING]）。派发前须向用户展示输入概览（Worker 数量/SR 统计/CLQ 回答状态/Binding 状态/基线数）并获确认——确认后才可进入下一步；修改意见 → 补充输入后重跑本步重新展示。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sys-arch --node brief-gen \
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

**策略：consolidated（SYS.3 上游门禁 + 输入盘点 + briefing pack）** —— 旧 gate-check / prepare / brief-gen / user-confirm 四节合并：门禁与盘点是同一动作两半（无独立产物），briefing pack 是本步唯一落盘产物。幂等：`project/inputs/extracted/sys/sys-arch-brief.md` 已存在且门禁 rc=0 时本步自跳（重入即续）；换产品/上游更新后删 brief 重跑。

**① 上游门禁（先于一切备料；rc=1 停步——issues 即停步原因，不得带病派发）**：

```bash
python3 project/traceability/mounts/scripts/brief-consolidated.py --mode gate \
  --spec-config project/config/yxspec.json \
  --sys-req-dir project/specs/sys \
  --clq-dir project/inputs/clarify/clq_sys \
  --binding project/inputs/extracted/sys/sys-baseline-binding.md \
  --review-glob "project/specs/sys/*review-sys-analysis-*.md" --review-glob "project/specs/sys/*review-sys_analysis-*.md"
```

- rc=0（PASS）→ 继续 ②；rc=2（binding 缺失 **或 CLQ 矩阵缺席降级**，WARNING）→ 记录警告继续（advisory：binding 缺失 Worker 回退 baselines/；CLQ 缺席 = 按无 SYS 澄清作业，Worker 凭 sys-req/锚点模板继续并标 [CLQ-MISSING]，决策类章节降级 [TBD-HUMAN-REVIEW]）；rc=1 → 停步上报（fault 台账已记，不得 `--next`）
- 注：旧 `scan_sys.py gate`（stdlib 逻辑收编于本 run.py；**该脚本与 sys-analysis 共用、主会话统一归位**）——路径存在性由本步前置门控块先行拦截，本段补齐 verdict/CLQ 内容级判定

**② Binding 时效性（advisory，不阻塞）**：

```bash
python3 project/traceability/mounts/scripts/brief-consolidated.py --mode binding \
  --spec-config project/config/yxspec.json \
  --binding project/inputs/extracted/sys/sys-baseline-binding.md \
  --parsed-index project/inputs/parsed/sys/index.yaml
```

rc=1（parsed/sys/index.yaml 比 binding 新）→ 警告文本随步携带，最终并入 briefing pack `binding_warning` 字段（Worker 侧标 `[BINDING-MISSING]`/过期警告同语义）。

**③ briefing pack 生成（本步产物）**：

```bash
python3 project/traceability/mounts/scripts/brief-consolidated.py --mode brief \
  --spec-config project/config/yxspec.json \
  --sys-req-dir project/specs/sys \
  --clq-dir project/inputs/clarify/clq_sys \
  --baselines-dir project/inputs/baselines \
  --binding project/inputs/extracted/sys/sys-baseline-binding.md \
  --arch-template project/traceability/mounts/templates/sys-arch.md.tpl \
  --aq-rules project/traceability/mounts/rules/SYS-AQ-rules.yaml \
  --anchor-dir project/config/anchor-templates --anchor-dir project/traceability/mounts/templates \n  --anchor-prefix "" \
  --parsed-index project/inputs/parsed/sys/index.yaml \
  --out project/inputs/extracted/sys/sys-arch-brief.md \
  --review-glob "project/specs/sys/*review-sys-analysis-*.md" --review-glob "project/specs/sys/*review-sys_analysis-*.md" --json
```

- rc=1（硬输入缺失：sys-req / 锚点模板）→ 停步上报；rc=2 → 带警告继续（binding 缺失 或 CLQ 矩阵缺席降级）
- **CLQ 矩阵缺席（探测型可选）**：`clq_sys/clq-sys-matrix-*.md` 不存在时不停步——brief 如实记 `clq_matrix: missing`（④ 概览照实展示"缺席，[CLQ-MISSING] 降级"），Worker 凭 sys-req/锚点模板作业，CLQ 决策类章节降级 [TBD-HUMAN-REVIEW] 并留痕 [CLQ-MISSING]（对齐 SYS.2「矩阵缺席=无 SYS 澄清，跳过」先例）
- **baselines 缺席（探测型可选）**：`baselines_dir` 目录不存在时不停步——brief 如实记 `baseline_count: 0`（④ 概览照实展示"0 个参考文档"），Worker 无基线参考可回退时凭 sys-req/CLQ/锚点模板作业并留痕，[BINDING-MISSING] 同语义降级
- `--json` stats（spec_id / sr_total / sr_types / clq_items_total / clq_items_answered / binding / anchor_template / baseline_count）供 ④ 展示与步指标台账抄录

**④ ⏸ 输入概览确认（本步完成前置，旧 user-confirm 并入）**——向用户复述 briefing pack 概览（数据从 ③ JSON stats 抄，禁止臆造）：

```text
SYS.3 系统架构设计 · 派发前概览
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Worker: sys-arch-worker ×1（单次 spawn 完成 §1~§8）
SYS-REQ: sys-req-{spec_id}.md（{sr_total} 条 SR；{sr_types}）
CLQ Matrix: {clq_items_answered}/{clq_items_total} 已回答（{clq_matrix_file}）；缺席 → 显示「[CLQ-MISSING] 降级（无 SYS 澄清）」
Binding: {可用/缺失（警告）}
Baselines: {baseline_count} 个参考文档；锚点模板: {anchor_template}
重试上限: RED 回退 ≤3 轮，超过 escalated 人工
```

**用户确认后才可 `--next`**；用户要求修改输入 → 补充/修正后删除 `project/inputs/extracted/sys/sys-arch-brief.md` 重跑本步重新展示。

> 门禁纪律：门禁判定全部沉在 ①②③ 的 rc 语义里，本步不设独立「gate 步」；binding 缺失/过期沿两条链路可见（本步警告 + Worker 侧 AQ-00 数据源门），不合成成功。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/sys/sys-arch-brief.md; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sys-arch \
  --node brief-gen --outputs "project/inputs/extracted/sys/sys-arch-brief.md" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sys-arch \
  --node brief-gen --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
