
> **本步原则**：模板是分发物不是终点：生成即向用户展示索引/批次路径与 blocking 分布，等用户填写；已含填写痕迹的批次不覆盖重生成。polish 实现的 worker 派发契约（内联自源 dispatch-protocol 切片「Worker 边界」）：worker 是 controller 的执行单元不是第二套编排——worker 不派 subagent（自审=读自己产物，审查归 controller）、只写自己 output contract 内的产物、终局瘦回报只带状态词 + 计数 + 产物路径 + 失败原因（产物全文落盘不回传），依据不足或需越权决策即 NEEDS_CONTEXT/BLOCKED 上报不猜测；workflow state / 人工确认 / 重派 / 停步 / 收口独占归 controller；并发派发落到工具调用粒度（同一批次发出全部桶的派发，或 run_in_background 后统一等待，禁止逐桶阻塞等待），单消息 tool_calls ≤100 为物理总控。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage clarify --node clq-template \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/clarify/clq_index.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：gen（答题模板直出，LLM-free 默认）** —— 按桶渲染 `project/inputs/clarify/batches/clq-batch-<bucket>.md`（blocking 必答/important 次答/minor 选答三段，含 default 推荐值解析回写）+ `project/inputs/clarify/clq-index.md` 全局索引（总体统计/应答状态/按桶拆分/blocking 速览）。

```bash
python3 project/traceability/mounts/scripts/template-gen.py --clq project/inputs/clarify/clq_index.json --batch-dir project/inputs/clarify/batches \
  --index-out project/inputs/clarify/clq-index.md --json
```

- **半停止分发物**：本步 post 通过即向用户展示——`clq-index.md` 路径、全部批次文件路径、blocking/important/minor 分布、Top 20 blocking 速览——然后**停等用户填写**（回收方式见批次模板尾部说明；重入 = 设计内跳转 `clq-import`（跳转机制见本命令执行流程段））。
- **填写保护（数据安全）**：任一既有批次文件已含非空 `answer:` 行（用户已填）→ **不重写该批次文件**，仅刷新索引与 default 回写（`--json` 输出 `protected_batches` 计数）——幂等重入不覆盖用户填写。
- **桶数不固定**：批次文件数 = clq_index.json 实际 bucket_id 数（上游 init 的 worker 桶数），`--json` 的 `batch_count`/`summary` 从产物实际值抄进台账。
- **模板资产**：批次/索引版式在 `project/traceability/mounts/templates/clq-batch.md.tpl` / `project/traceability/mounts/templates/clq-index.md.tpl`（改版式改资产，不改流程）。
- **LLM 润色需求**：默认直出不派 LLM；需要把开放式问题改写为选择题+默认推荐时，换绑 template 能力的 `polish` 实现（step.yaml `strategies: [template:polish]` 或 project/config/yxspec.json overrides），非本实现的运行时开关。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/clarify/clq-index.md project/inputs/clarify/batches; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（2 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage clarify \
  --node clq-template --outputs "project/inputs/clarify/clq-index.md project/inputs/clarify/batches" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage clarify \
  --node clq-template --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
