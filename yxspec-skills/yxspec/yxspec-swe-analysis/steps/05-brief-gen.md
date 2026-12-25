
> **本步原则**：brief 是 worker 的唯一调度指南：只承载本域实例化参数，通用规则不重述（权威在 worker role prompt，避免双份漂移）；pre-clarify/answered-decisions 存在即注入为最高优先级约束段（只给路径）；锚点索引存在才渲染 §2.1；渲染确定性（同输入同字节）

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-analysis --node brief-gen \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
TRACK="$(cat project/runtime/swe-analysis/track_current 2>/dev/null || true)"
SWR="project/inputs/extracted/swe-swr${TRACK:+/$TRACK}"
SRS="project/specs/sw-srs${TRACK:+/$TRACK}"
for p in ${SWR}/swe-swr-config.yaml ${SWR}/prd_index.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：domain-brief（逐域 brief 确定性渲染，脚本）** —— 每个 config 域一份 worker brief 落盘 `${SWR}/swe-swr-brief-<domain>.md`（同输入同字节）。

```bash
TRACK="$(cat project/runtime/swe-analysis/track_current 2>/dev/null || true)"
SWR="project/inputs/extracted/swe-swr${TRACK:+/$TRACK}"
SRS="project/specs/sw-srs${TRACK:+/$TRACK}"
python3 project/traceability/mounts/scripts/brief-domain-brief.py --config ${SWR}/swe-swr-config.yaml \
  --prd-index ${SWR}/prd_index.json --out-dir ${SWR}
```

brief 结构（旧 V2.9 同构，worker 的唯一调度指南）：§0 manifest（shard_id / 输出路径 / temp_id 前缀 / prd_id_pattern / prd_link_prefix）→ §1 本域 PRD 表（+ §1.A 最高优先级约束段——answered-decisions / pre-clarify 文件存在才注入，只给路径与规则引用）→ §2 原始文档路径索引（+ §2.1 锚点速查——`${SWR}/doc_anchor_index.json` 存在才渲染；+ §2.2/§2.3 跨域协议表——config.protocol_anchors 配置了才有；产品级隐性需求 `implicit-prd/<track>` 经 config-inject-implicit 挂入本域 `docs[]` 后随 §2 索引带出，Worker 据此 Read 吸收隐性条目；+ §2.4 UIUE 交互单元清单——`${SWR}/uiue_link_matrix.json`（uiue-link 步产物）存在才渲染，按 owner_domain 切片列本域必承接 UXU 与通道 token，矩阵仍有 redispatch 时本步 rc=1 拒绝生成）→ §3 ASIL 推导表 → §4 邻域摘要 → §6 输出约束（本域实例化参数 + C1~C28 自检清单指针）。

**结果判定**（读 JSON stats）：

- `stats.briefs == 域数` 且 empty_domains 为空 → 本步完成
- `empty_domains` 非空 → 0 PRD 域已如实渲染（brief §1 为空表）；是否拆并该域属 shard-plan 调整范畴，本步不静默剔除
- `doc_anchor_index_loaded=false` → §2.1 未注入（防漏机制未启用），提示可回 doc-anchor-index 步补扫

> 通用 worker 规则（25 条第一原则）**不在 brief 重述**——brief 只承载本域实例化参数，规则权威在 `project/traceability/mounts/scripts/` 同源的 worker role prompt（worker-spawn 步注入），避免双份维护漂移。
>
> 幂等：同 config + 同 prd_index 重跑产物字节相同，覆盖写。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
TRACK="$(cat project/runtime/swe-analysis/track_current 2>/dev/null || true)"
SWR="project/inputs/extracted/swe-swr${TRACK:+/$TRACK}"
SRS="project/specs/sw-srs${TRACK:+/$TRACK}"
for p in ${SWR}; do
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
  --node brief-gen --outputs "${SWR}" --repo "" \
  --tag true --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-analysis \
  --node brief-gen --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
