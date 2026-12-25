
> **本步原则**：注入制派发、worker 不派 subagent。quality-report-batch{n}.md 的 status 有限状态回报：failed（retries<2）重派同参同 prompt + retry_fix_context；failed（retries≥2）标记 failed 并继续（不阻塞其余 batch）。全部 batch 终态（done/failed）且每 batch 双产物落盘、公共 prd-valid-ids.txt 归一去重完成，才算完成；failed batch 逐条列入停步摘要，不静默。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sys-analysis --node worker-spawn \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/extracted/sys/sys-briefing.yaml project/specs/prd project/config/yxspec.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（3 项）"
```

**策略：sliding-window（SYS.2 分解 worker 并发派发，通用 subagent）** —— 按 `project/inputs/extracted/sys/sys-briefing.yaml` 的 `batches` 派发 worker ×N。每个 worker 的 role prompt 与入参/输出契约见 `project/traceability/mounts/prompts/sys-worker.md`。幂等：`project/inputs/extracted/sys/sys-extract-batch{n}-checked.md` 已存在的 batch 剔除。

**阶段 A · 备料（当前窗口全部待派 batch 一次做完；零派发回合）**：

1. 读 `project/inputs/extracted/sys/sys-briefing.yaml` 的 `batches`：每 batch 取 `batch_id` / `assigned_categories` / `entry_ids`。
2. 幂等过滤：`project/inputs/extracted/sys/sys-extract-batch{batch_id}-checked.md` 已存在的 batch 剔除。
3. 取 `SPEC_ID=$(python3 -c "import json;print(json.load(open('project/config/yxspec.json',encoding='utf-8'))['spec_id'])" | tr -d '\r')`、`PRODUCT_NAME`（产品名，自 `project/config/` 产品配置或用户工作区信息取得）——派发 payload 注入，worker 不读配置。
4. role prompt 只读一份（`project/traceability/mounts/prompts/sys-worker.md` 全文，确认入参与输出契约）。

**阶段 B · 派发（同一批次发出全部窗口内派发——一条 assistant 消息一次性发出窗口内全部 invoke，禁止逐 batch 阻塞等待 / 备料派发交替 / 一消息一 invoke）**——窗口槽位 = 5。每个 invoke 的 prompt = role prompt 全文 + 绑参：

```yaml
workspace_root: <repo 根绝对路径>
attempt: 1（retry 时递增并附上轮失败原因 retry_fix_context）
run_parameters:
  batch_id: <sys-briefing.batch_id>
  assigned_categories: [<该 batch 分类清单>]
  entry_ids: [<该 batch 条目 ID 清单>]
  prd_file: project/specs/prd/prd-<SPEC_ID>.md
  binding_file: project/inputs/extracted/sys/sys-baseline-binding.md
  clq_matrix_glob: project/inputs/clarify/clq_sys/clq-sys-matrix-*.md
  baselines_root: project/inputs/baselines
  parsed_root: project/inputs/parsed
  extract_dir: project/inputs/extracted/sys
  valid_ids_file: project/inputs/extracted/sys/prd-valid-ids.txt          # 公共清单（只读；4a 前由本步归一生成）
  valid_ids_batch_file: project/inputs/extracted/sys/prd-valid-ids-batch{batch_id}.txt   # 本 worker 唯一可写的 ID 文件
  output_checked: project/inputs/extracted/sys/sys-extract-batch{batch_id}-checked.md
  output_report: project/inputs/extracted/sys/quality-report-batch{batch_id}.md
  sr_rules: project/traceability/mounts/rules/SR-granularity-rules.yaml
  quality_gate_rules: project/traceability/mounts/rules/SYS-quality-gate-rules.yaml
  fix_actions_rules: project/traceability/mounts/rules/SYS-fix-actions-rules.yaml
  spec_id: <SPEC_ID>
  product_name: <PRODUCT_NAME>
output_contract: [sys-extract-batch{batch_id}-checked.md, quality-report-batch{batch_id}.md, prd-valid-ids-batch{batch_id}.txt]
```

窗口推进：每槽位释放即补下一 batch（读其 quality-report 状态后，先走阶段 A 备料、再成批发起）。派发消息发出后一条 bash 批量写留痕 `project/traceability/invocations/sys-extract/batch-<batch_id>.json`（agent/version/status/输入输出）。

**阶段 C · 归一（全部 batch 终态后、交 finalizer 前一次做完，零派发回合）**——worker 各写各的 `prd-valid-ids-batch*.txt`（并发不互踩，SI-17），公共权威清单由本步归一去重：

```bash
cd project/inputs/extracted/sys
cat prd-valid-ids-batch*.txt | tr -d '\r' | grep -v '^#' | grep -v '^$' | sort -u > prd-valid-ids.txt
grep -c $'\r' prd-valid-ids.txt   # 期望 0（LF 行尾）
```

`grep -c` 非 0 或 `prd-valid-ids.txt` 为空 → 停步（finalizer 4a 的 PRD-ID-EXIST 校验以本文件为唯一权威源，缺它即整链失效）。

**回收判定**（每 batch worker 返回后）——读 `project/inputs/extracted/sys/quality-report-batch{batch_id}.md` 的 `status`：

- `done` → 该 batch 完成
- `failed`（attempt < 2）→ 重派同一 worker（同参同 prompt + 上轮 failed_items 作 retry_fix_context）
- `failed`（attempt ≥ 2）→ **标记 failed 并继续**（不阻塞其余 batch；该 batch 记入停步摘要候选）
- 全部 batch 终态后：存在 failed batch → 停步输出人工介入点汇总（fault 台账已记，不得 `--next`）；全部 done → 本步完成

> 全 batch 自检：`project/inputs/extracted/sys` 下每个 briefing batch 均有 `sys-extract-batch{n}-checked.md` + `quality-report-batch{n}.md` 双产物（done batch），且阶段 C 的公共 `project/inputs/extracted/sys/prd-valid-ids.txt` 已归一落盘，本步才算完成。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/sys; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sys-analysis \
  --node worker-spawn --outputs "project/inputs/extracted/sys" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sys-analysis \
  --node worker-spawn --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
