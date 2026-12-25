
> **本步原则**：音频索引全机械、零臆造——播放参数（次数/单次时间/间隔时间）与 Level 逐字透传产品规范原文；资源权威 = raw/05_audio 实际文件名，场景权威 = 产品功能规范声音报警表；`audio-index` → `verify` 顺序固定，`verify` rc != 0 停步。本项目无音频资源目录时整步跳过（零产物步，照记台账行，无快照）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 scripts/ledger-step.py --trace-root project/traceability --stage init --node audio-index \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/raw; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**前置判定（音频目录探测）** —— `project/inputs/raw/05_audio` 不存在 → 本项目无音频资源：记台账行（`--skipped 1 --summary "raw/05_audio 不存在，音频索引跳过"`）后**直接收尾**（零产物步无快照），post 按「跳过分支」自检即可。

**策略：index（音频辅助事实源）** —— 把 `raw/05_audio`（资源权威）与产品功能规范「声音提示-声音报警」表（场景权威）机械对齐，生成 `project/inputs/parsed/05_audio/audio-index.md` + `project/inputs/extracted/init/audio/audio-index.json`。唯一人工自由度 = `project/config/audio_source_map.yaml`（规范序号名 ↔ raw 实际文件名映射，一次性确认）。

```bash
# 首次运行（或映射需修订时）：生成骨架 → 人工确认 project/config/audio_source_map.yaml
# python3 scripts/audio-index.py gen-map --prd-spec <产品功能规范 md 路径> --json

python3 scripts/audio-index.py index --prd-spec <产品功能规范 md 路径> --json
python3 scripts/audio-index.py verify --prd-spec <产品功能规范 md 路径> --json
```

- **`--prd-spec` 必须显式指向本项目的产品功能规范**（含「声音提示/声音报警」章节的 md；规范章节号与缺省锚点不同时改 `scripts/audio_index.py` 包内 `SECTION_56`/`SUBSECTION_ALARM` 常量）。
- **verify 校验项**（全机械）：① 映射完整（每个唯一序号名有映射、非空、指向存在的 raw 文件；raw 每个文件都被映射）② 文件覆盖 diff=0 ③ 场景覆盖（速查表与场景表行数一致）④ 参数透传 diff=0（Level/播放参数逐字一致）。
- **幂等**：重跑重渲染覆盖产物；`verify` 会以重渲染结果与落盘 md 逐字比对，raw/映射变更后未重跑 `index` 会报 `md_drift` → 重跑 `index` 即可。

**故障速查**：

| 症状 | 处置 |
|---|---|
| `index` 报 `mapping_incomplete` | 跑 `gen-map` 重新生成骨架，人工补全 `project/config/audio_source_map.yaml` 后重跑 `index` |
| `verify` 报 `md_drift` / `param_drift` | raw/05_audio 或场景表变更后未重跑 `index` → 重跑；参数透传不一致 → 核对产品规范原文 |
| `verify` 报 `raw_file_not_mapped` | raw/05_audio 新增文件 → 在映射 yaml 补充映射（新增场景需场景表有对应序号名） |
| `verify` 报 `prd_spec_missing` | `--prd-spec` 未指向实际产品功能规范（缺省是中性占位路径） |

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成（跳过分支只验音频目录确实不存在）：

```bash
if [ -d "project/inputs/raw/05_audio" ]; then
  for p in project/inputs/parsed/05_audio/audio-index.md project/inputs/extracted/init/audio/audio-index.json; do
    [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
  done
  echo "post: 产物就绪（2 项）"
else
  echo "post: 跳过（raw/05_audio 不存在，无音频资源）"
fi
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；跳过分支零产物无快照；回溯用法见总纲 §步协议）：

```bash
python3 scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage init \
  --node audio-index \
  --outputs "project/inputs/parsed/05_audio/audio-index.md project/inputs/extracted/init/audio/audio-index.json project/config/audio_source_map.yaml" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 scripts/fault-capture.py record --trace-root project/traceability --stage init \
  --node audio-index --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
