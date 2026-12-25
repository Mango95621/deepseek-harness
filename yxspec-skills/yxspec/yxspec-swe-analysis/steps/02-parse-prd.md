
> **本步原则**：prd_id_pattern 是全流程 PRD-ID 匹配的唯一来源，下游禁止各自硬编码正则；新鲜度守卫 = 节点幂等（prd_mtime 命中即自跳，PRD 变更或索引缺失/损坏才重解析）；0 条目是停步事件不是空产出

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-analysis --node parse-prd \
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

**策略：prd-parse（PRD 结构化解析，确定性脚本）** —— 从 config 取 PRD 路径 → 新鲜度判定 → 解析落盘 prd_index.json。

```bash
TRACK="$(cat project/runtime/swe-analysis/track_current 2>/dev/null || true)"
SWR="project/inputs/extracted/swe-swr${TRACK:+/$TRACK}"
SRS="project/specs/sw-srs${TRACK:+/$TRACK}"
python3 project/traceability/mounts/scripts/index-prd-parse.py --config ${SWR}/swe-swr-config.yaml --out ${SWR}/prd_index.json
```

**结果判定**（读 JSON stats）：

- `stats.skipped=true` → 新鲜度命中（gen-config 步顺产且 PRD 未变），本步自跳，直接 `--next`
- `stats.skipped=false` → 已重解析，抄 `total_entries` / `domain_count` 进步指标台账
- `ok=false` 且 0 entries → PRD 编号不在候选 pattern（编辑 `project/traceability/mounts/scripts/index_prd_parse_prd_parser.py` 的 `ID_CANDIDATES` 加新 pattern 后重跑本步）

> 产物字段：`prd_id_pattern`（编号正则，全流程单源——brief/merge/verify 一律从本文件读取，禁止各自硬编码）、`prd_mtime`（新鲜度哨兵）、`entries[]`、`functional_domains[]`、`ref_docs[]`。
>
> 幂等：PRD mtime 未变 → skip；PRD 变更或索引缺失/损坏 → 重解析覆盖（部分重跑场景：跳过 gen-config 直接跑本步合法）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
TRACK="$(cat project/runtime/swe-analysis/track_current 2>/dev/null || true)"
SWR="project/inputs/extracted/swe-swr${TRACK:+/$TRACK}"
SRS="project/specs/sw-srs${TRACK:+/$TRACK}"
for p in ${SWR}/prd_index.json; do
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
  --node parse-prd --outputs "${SWR}/prd_index.json" --repo "" \
  --tag true --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-analysis \
  --node parse-prd --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
