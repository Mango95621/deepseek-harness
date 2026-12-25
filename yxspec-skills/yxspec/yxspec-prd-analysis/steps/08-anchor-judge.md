
> **本步原则**：UNMATCHED 须带 unmatched_category 兜底不丢弃；domain-judge 高置信采纳、低置信留押 A.2 不阻塞；归类+补提取连续 3 轮收敛上限后强制降级永久 OI 放行 merge。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage prd-analysis --node anchor-judge \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/extracted/prd/partial; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

> **派发协议与反例黑名单唯一源**：`project/traceability/mounts/references/dispatch-protocol.md`（先读后派发）。

```bash
CFG=project/inputs/clarify/prd/prd-pipeline-config.yaml
OUT=project/inputs/extracted/prd
PIPE=project/traceability/mounts/scripts/pipeline.py   # 打包后自动改写为包内挂载路径

# 1. 生成 domain-judge prompts（批量对 UNMATCHED/UNANCHORED；每批 ≤20 条 + 域白名单）
python3 $PIPE gen-worker-prompts --config $CFG --mode domain-judge --partial-dir $OUT/partial/
# 2. 滑窗 spawn domain-judge（judge_only=true；角色契约内联于生成 prompt（JUDGE_ROLE；源 agent 文件缺失重构）；
#    done 判据 = domain_judge_results/domain_judge_{bid}.json 落盘；调度协议同派发协议）
# 3. 归类：置信度 ≥ domain_judge.confidence_threshold（0.70）按判定域归类；低置信/无源信号 → 记录永久 OI 进 A.2
# 4. 补提取计划（三重基准：①强命中未覆盖 ∪ ②golden-claims miss ∪ ③Strong 需求句未处置；supplement.bases 可开关）
python3 $PIPE supplement-plan --config $CFG
# 5. 滑窗 spawn 补提取 worker（复用 extract 角色（project/traceability/mounts/prompts/extract-worker.md）；
#    产出 partial-extract-supplement-{bid}.md + extract-file G5 自检过；
#    命名 supplement- 前缀 verify-partials F1 豁免）→ 重 merge
```

**完成条件**：`PRDFP-ANCHOR` → done；残留数与归类结果记入 task（高置信 UNMATCHED 未归类且未达收敛上限 → **阻塞**人工排查；仅剩低置信 → 放行）。

台账 action：`anchor-judge/domain-judge+supplement 三重基准`。

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage prd-analysis \
  --node anchor-judge --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
