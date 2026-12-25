
> **本步原则**：零臆造：全部 CLQ 内容来自 amb_index.json（derived_from 可追溯）；编号确定性（同输入同号）；重跑继承既有答案不丢。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage clarify --node clq-ingest \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/extracted/init/amb_index.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：clq（AMB→CLQ 编号+打标）** —— 读 `project/inputs/extracted/init/amb_index.json`（上游 init 产出），为每条 AMB 分配 `CLQ-NNNN` 编号并按规则引擎打 severity/audience/clq_category 标，写 `project/inputs/clarify/clq_index.json`（旧 ingest + priority 两子命令合一，一次成序）。

```bash
python3 project/traceability/mounts/scripts/ingest-clq.py --amb project/inputs/extracted/init/amb_index.json --out project/inputs/clarify/clq_index.json --json
```

- **幂等继承**：`--out` 已存在时按 `derived_from=AMB-NNN` 继承既有编号/答案/状态，只刷新 AMB 侧描述字段——重跑不丢已答内容。
- **编号确定性**：新条目接续既有最大序号（同输入同号）；继承与新增计数见 `--json` 输出（`inherited`/`new_allocated`/`severity` 分布，台账 record 从此抄）。
- **打标规则**：severity 三档判定（conflict → 阻断关键词 → 客户分区+类别）在 `scripts/priority_rules.py`。规则来源三级链（上一级缺失/不可解析即退下一级）：① `--config` 显式传入 → ② 产品配置 `project/product/product.yaml` 的 `clq_priority_rules` 节（产品数据单源，换产品只改那一节）→ ③ `assets/ingest-clq/partition-fallback.json`（faithful 数据副本）→ 全缺则退回**框架内置语义默认**（`FRAMEWORK_DEFAULTS_TABLE` 通用关键词基线，零项目专名——分区打标不失效）。改规则改配置/资产，不改流程。
- **规则草稿辅助**：新项目冷启动可由 `python3 scripts/gen-rules.py --raw project/inputs/raw` 从 raw 目录结构自动推导 customer_partitions + audience_map 草稿（输出 audience 全量审计：分区多数票/未命中清单；`--apply` 并入 `project/config/yxspec.json` 的 `clq_priority_rules` 节并备份 .json.bak，product.yaml 单源项目从草稿人工并入）。
- **空上游即失败**：amb_index.json 缺失 → rc=2（`amb_index_missing`，先跑 init）；条目 0 条 → rc=3（`no_amb_items`，无需澄清，停步上报）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/clarify/clq_index.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage clarify \
  --node clq-ingest --outputs "project/inputs/clarify/clq_index.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage clarify \
  --node clq-ingest --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
