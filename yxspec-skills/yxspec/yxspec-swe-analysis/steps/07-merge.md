
> **本步原则**：正试编号 {SPEC_ID}-SWR-{CAT}-{SEQ:4} 在此唯一分配；合并产物只读——内容问题不直接编辑，修 partial 后重跑本步（TBD 澄清是唯一例外，走策略 --mode apply-tbd 定点回写）；id-map 只读禁止手改；residual_temp_ids==0 才算完成

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-analysis --node merge \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
TRACK="$(cat project/runtime/swe-analysis/track_current 2>/dev/null || true)"
SWR="project/inputs/extracted/swe-swr${TRACK:+/$TRACK}"
SRS="project/specs/sw-srs${TRACK:+/$TRACK}"
for p in ${SWR}/swe-swr-config.yaml ${SWR}/prd_index.json ${SWR}; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（3 项）"
```

**策略：swr-merge（partial 确定性合并 + 正试编号分配，脚本）** —— 按 config 域顺序加载全部 partial，完成清洗/编号/改写/组装/统计九个内部子步（顺序有严格依赖，实现见 `project/traceability/mounts/scripts/merger.py::merge`），落盘四件（`${SRS}/` 下，文件名一律用**裸 spec_id**（小写并剥 `SW-SRS-` 前缀，源 SI-19 统一口径；策略内 `sibling_stem()` 承载；双轨时轨 config 的 spec_id 自带 `-<track>` 后缀 → 裸值形如 `<spec_id>-mcu`，四件自然分轨，merger 按 `--out` 路径自动推导链接深度到 `<track>/` 产物位置）：

- `sw-srs-{裸 spec_id}.md`——主文档（§1~§3 前言 + §4 FUN / §5 IF 两章 × N 域子节 + RTM + 统计；空子节填「（本类别本域无条目）」）
- `id-map-{裸 spec_id}.json`——temp_id → formal_id 追溯映射（**只读**，禁止手改——旧反例黑名单 #3）
- `tbd-{裸 spec_id}.md`——TBD-UNRESOLVED 澄清工作面（主文档 §7 只留指针）
- `not-implemented-{裸 spec_id}.md`——「无需实现」需求清单（有标注条目时才产；**前缀先行**命名，刻意不含 `sw-srs-`——主文档名以 `sw-srs-` 打头，同前缀会撞 verify 的主文档 glob「恰好 1 份」）

```bash
TRACK="$(cat project/runtime/swe-analysis/track_current 2>/dev/null || true)"
SWR="project/inputs/extracted/swe-swr${TRACK:+/$TRACK}"
SRS="project/specs/sw-srs${TRACK:+/$TRACK}"
python3 project/traceability/mounts/scripts/merge-swr-merge.py --config ${SWR}/swe-swr-config.yaml --prd-index ${SWR}/prd_index.json \
  --partial-dir ${SWR} --out ${SRS}/sw-srs-<spec_id 裸值小写（剥 SW-SRS- 前缀）>.md
```

**结果判定**（读 JSON stats/issues，rc≠0 停步）：

- `stats.residual_temp_ids == 0` → 编号改写完整，本步完成；抄 `swr_total` / `by_cat` / `tbd_count` 进步指标台账
- `residual_temp_ids > 0` → id_map 不完整：`grep -E "^### [Dd]" ${SWR}/*.md` 查非标准临时编号，修正对应 partial 后重跑本步
- issues 含短形式 IF 引用 / partial 缺失 → 回 worker-spawn 补该域（删其 partial 触发重派）

**维护模式 · TBD 澄清工作面**（旧 `extract-tbd` / `apply-tbd` 子命令；人工在两次运行之间按需调用，非流程内动作、不立步）：

```bash
TRACK="$(cat project/runtime/swe-analysis/track_current 2>/dev/null || true)"
SWR="project/inputs/extracted/swe-swr${TRACK:+/$TRACK}"
SRS="project/specs/sw-srs${TRACK:+/$TRACK}"
# 反向抽取：既有 SW-SRS → (重)渲染 tbd-{裸 spec_id}.md（--update-srs 时同时把 §7 收薄为指针）
python3 project/traceability/mounts/scripts/merge-swr-merge.py --mode extract-tbd --config ${SWR}/swe-swr-config.yaml \
  --output ${SRS}/sw-srs-<裸 spec_id>.md --update-srs

# 回写：tbd 表中 status=resolved 的行按「最终字段内容」整行替换回 SW-SRS 对应字段
python3 project/traceability/mounts/scripts/merge-swr-merge.py --mode apply-tbd --tbd ${SRS}/tbd-<裸 spec_id>.md \
  --output ${SRS}/sw-srs-<裸 spec_id>.md
```

`apply-tbd` 只回写 `status=resolved` 且「最终字段内容」非空的行（`pending`/`wontfix` 原样保留）；字段行未定位 / SWR 锚点缺失逐条进 `errors[]` 且 rc=1。两者都不改主文档结构，只做字段级回写。

> 正试编号 `{SPEC_ID}-SWR-{CAT}-{SEQ:4}` 在此唯一分配（类别内按 (shard_index, temp_seq) 排序，长键优先改写防 D6/D6A 前缀冲突）；历史类别 RES/PERF/SAF 自动并入 FUN。合并产物的任何内容问题都**不直接编辑**（旧反例黑名单 #2）——修 partial 后重跑本步；TBD 澄清是唯一例外，走 `--mode apply-tbd` 定点回写。
>
> 幂等：同 partial 重跑产物确定性再生，覆盖写。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
TRACK="$(cat project/runtime/swe-analysis/track_current 2>/dev/null || true)"
SWR="project/inputs/extracted/swe-swr${TRACK:+/$TRACK}"
SRS="project/specs/sw-srs${TRACK:+/$TRACK}"
for p in ${SRS}; do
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
  --node merge --outputs "${SRS}" --repo "" \
  --tag true --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-analysis \
  --node merge --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
