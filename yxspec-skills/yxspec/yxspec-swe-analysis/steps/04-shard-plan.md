
> **本步原则**：分片完全来自 config.domains[]，本步不做自动分片决策（跨次执行可复现的根基）；分片摘要向用户展示并确认（Y/n/调整）后才可进入下一步——n/调整 = 改 config.domains 后重跑本步再确认；确认是语义纪律不立独立步

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-analysis --node shard-plan \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
TRACK="$(cat project/runtime/swe-analysis/track_current 2>/dev/null || true)"
SWR="project/inputs/extracted/swe-swr${TRACK:+/$TRACK}"
SRS="project/specs/sw-srs${TRACK:+/$TRACK}"
for p in ${SWR}/swe-swr-config.yaml; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：from-config（分片方案落盘，确定性脚本）** —— 分片方案完全来自 `${SWR}/swe-swr-config.yaml` `domains[]`，本策略不做任何自动分片决策（跨次执行可复现的根基）。

```bash
TRACK="$(cat project/runtime/swe-analysis/track_current 2>/dev/null || true)"
SWR="project/inputs/extracted/swe-swr${TRACK:+/$TRACK}"
SRS="project/specs/sw-srs${TRACK:+/$TRACK}"
python3 project/traceability/mounts/scripts/shard-from-config.py --config ${SWR}/swe-swr-config.yaml --out ${SWR}/shard_plan.json
```

**分片摘要确认（本步完成前置，语义纪律见本步原则）** —— 落盘成功后向用户复述：

```text
检测到 N 个域，M 条 PRD 需求待分解：
  domain-1 <name> (<count> PRD)
  domain-2 <name> (<count> PRD)
  ...
确认？[Y/n/调整]
```

- **Y** → 本步完成，`--next` 进入 brief-gen
- **n / 调整** → 用宿主询问原语收集调整意见，改 `${SWR}/swe-swr-config.yaml` 的 `domains[]`（增删域 / 挪 prd_ids / 补 docs），然后**重跑本步**（同一条命令）刷新 `${SWR}/shard_plan.json` 后再确认

> 域为空的域（0 PRD）会体现在摘要中——留给用户在确认时裁断，不在本策略静默剔除。
>
> 幂等：同 config 重跑产物字节相同；确认通过前不得 `--next`。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
TRACK="$(cat project/runtime/swe-analysis/track_current 2>/dev/null || true)"
SWR="project/inputs/extracted/swe-swr${TRACK:+/$TRACK}"
SRS="project/specs/sw-srs${TRACK:+/$TRACK}"
for p in ${SWR}/shard_plan.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
TRACK="$(cat project/runtime/swe-analysis/track_current 2>/dev/null || true)"
SWR="project/inputs/extracted/swe-swr${TRACK:+/$TRACK}"
SRS="project/specs/sw-srs${TRACK:+/$TRACK}"
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-analysis \
  --node shard-plan --outputs "${SWR}/shard_plan.json" --repo "" \
  --tag true --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-analysis \
  --node shard-plan --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
