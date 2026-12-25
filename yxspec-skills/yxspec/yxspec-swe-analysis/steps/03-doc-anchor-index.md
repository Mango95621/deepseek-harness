
> **本步原则**：本步是防漏机制开关：索引在则 brief §2.1 渲染 + verify V29 启用；缺失时下游自降级（warn skip）不阻断——新项目必跑、历史项目可选；扫描确定性，同输入同字节

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-analysis --node doc-anchor-index \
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

**策略：doc-anchor（原始文档锚点预扫，确定性脚本）** —— 对 `${SWR}/swe-swr-config.yaml` domains[*].docs[*] 声明的每个 .md 文档扫 H1,2,3,4 章节锚点（非需求章节自动过滤），落盘锚点索引。

```bash
TRACK="$(cat project/runtime/swe-analysis/track_current 2>/dev/null || true)"
SWR="project/inputs/extracted/swe-swr${TRACK:+/$TRACK}"
SRS="project/specs/sw-srs${TRACK:+/$TRACK}"
python3 project/traceability/mounts/scripts/index-doc-anchor.py --config ${SWR}/swe-swr-config.yaml --out ${SWR}/doc_anchor_index.json
```

**结果判定**（读 JSON stats）：

- `stats.doc_count > 0` → 防漏机制已启用：brief 渲染 §2.1 锚点速查节（worker 逐章节扫描），verify V29 校验需求来源 §章节号真实性
- `stats.doc_count == 0`（issues 提示）→ 历史项目可选语义：brief §2.1 不渲染、V29 降级 warn skip，**不阻断流程**；新项目应修 config docs 路径后重跑

> 章节号后紧贴字母的形态（如 `2.1.4G 设备广播说明`）自动剥离最后一段防误识；`表A.5` / `附录A` 形态保留。
>
> 幂等：索引文件存在即覆盖再生（扫描确定性，同输入同字节）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
TRACK="$(cat project/runtime/swe-analysis/track_current 2>/dev/null || true)"
SWR="project/inputs/extracted/swe-swr${TRACK:+/$TRACK}"
SRS="project/specs/sw-srs${TRACK:+/$TRACK}"
for p in ${SWR}/doc_anchor_index.json; do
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
  --node doc-anchor-index --outputs "${SWR}/doc_anchor_index.json" --repo "" \
  --tag true --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-analysis \
  --node doc-anchor-index --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
