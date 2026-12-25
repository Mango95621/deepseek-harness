
> **本步原则**：finalizer 不派 subagent，只执行派发参数指定子阶段的规则；子阶段串行（4a→4b→4c→4d），4c 按 CLASS 并发且同一批次发出全部窗口内派发、禁止逐 CLASS 阻塞等待。子阶段产物未生成即阻塞重派 ≤3 轮再停步上报；4c 单 CLASS 失败 retries≥2 标记 [FALLBACK] 降级 4d 串行内联生成。sys-req-{spec_id}.md 落盘且附录 A.3 非 RED 才算完成（RED 回退走 quality-merge 步路由）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sys-analysis --node finalizer-merge \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/extracted/sys project/specs/prd project/inputs/extracted/sys/prd-valid-ids.txt; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（3 项）"
```

**策略：four-phase（finalizer 4 子阶段串行收编，通用 subagent）** —— binding advisory 前置 + 按 `run_parameters.step` 指定子阶段派发 finalizer ×N。finalizer 的 role prompt 与 4 子阶段业务规则见 `project/traceability/mounts/prompts/sys-finalizer.md`（内嵌「编排层调用」块是子阶段派发蓝图，finalizer 本体不执行它）。幂等：`project/specs/sys/sys-req-*.md` 已存在且附录 A.3 非 RED → 本步自跳。

**阶段 0 · binding advisory 前置**（advisory——结果只影响后续质量门降级，不阻塞派发）：

```bash
python3 - <<'EOF'
import os, json
b, i = "project/inputs/extracted/sys/sys-baseline-binding.md", "project/inputs/parsed/sys/index.yaml"
stale = os.path.exists(b) and os.path.exists(i) and os.path.getmtime(i) > os.path.getmtime(b)
print(json.dumps({"binding": "missing" if not os.path.exists(b) else ("stale" if stale else "ok")}, ensure_ascii=False))
EOF
```

`binding=stale/missing` → 输出 WARN，记录「A.3 质量门降级 YELLOW」标记，继续派发（不阻塞；旧 binding-check rc 语义 = advisory）。

**备料**（派发前一条 bash，零派发回合）：

```bash
SPEC_ID=$(python3 -c "import json;print(json.load(open('project/config/yxspec.json',encoding='utf-8'))['spec_id'])" | tr -d '\r')
PRODUCT_NAME=$(…产品名，自 project/config/yxspec.json 产品配置或用户工作区信息取得…)
```

role prompt 只读一份（`project/traceability/mounts/prompts/sys-finalizer.md` 全文）。派发公共绑参（每个子阶段共用）：

```yaml
workspace_root: <repo 根绝对路径>
attempt: 1（retry 时递增并附上轮失败原因 retry_fix_context）
run_parameters:
  step: 4a | 4b | 4c | 4d              # 本轮执行的子阶段（finalizer 只执行对应规则）
  extract_dir: project/inputs/extracted/sys
  specs_dir: project/specs/sys
  sys_req_file: project/specs/sys/sys-req-<SPEC_ID>.md   # 仅 4d
  prd_file: project/specs/prd/prd-<SPEC_ID>.md
  binding_file: project/inputs/extracted/sys/sys-baseline-binding.md
  valid_ids_file: project/inputs/extracted/sys/prd-valid-ids.txt
  template_file: project/traceability/mounts/templates/sys-req.md.tpl
  quality_gate_rules: project/traceability/mounts/rules/SYS-quality-gate-rules.yaml
  spec_id: <SPEC_ID>
  product_name: <PRODUCT_NAME>
  concurrency: 6                       # 仅 4c 参考
output_contract: [见各子阶段]
```

**4a · 合并去重（×1）**：`output_contract: [sys-merged.yaml]`。回收：`project/inputs/extracted/sys/sys-merged.yaml` 已生成 → 进 4b；未生成 → 重派（attempt ≤ 3），超限停步上报。

**4b · 编号分片（×1）**：`output_contract: [sys-partition-{CLASS}.yaml, sys-maps.yaml(fc_section_map+fc_name_map)]`。回收：`project/inputs/extracted/sys/sys-partition-*.yaml` 已生成（CLASS 列表动态从中推断）→ 进 4c；未生成 → 重派同 4a 通道。

**4c · 章节生成（×N 并发，窗口槽位 = 6）**：CLASS 列表从 `sys-partition-*.yaml` 文件名动态推断，每个 CLASS 一个 invoke，**同一批次发出全部窗口内派发——一条 assistant 消息一次性发出窗口内全部 invoke，禁止逐 CLASS 阻塞等待 / 备料派发交替**；绑参增量：`run_parameters.step: 4c` + `partition_file: project/inputs/extracted/sys/sys-partition-<CLASS>.yaml` + `maps_file: project/inputs/extracted/sys/sys-maps.yaml`，`output_contract: [sys-section-<CLASS>.md]`。回收：每 CLASS 读 `project/inputs/extracted/sys/sys-section-<CLASS>.md`——缺失或失败 → 重派（≤ 2 次）；retries ≥ 2 → 标记 `[FALLBACK]`，该 CLASS 降级串行模式（由 4d 从 `sys-partition-<CLASS>.yaml` 直接读取内联生成章节，派发 4d 时附 `fallback_classes: [<CLASS…>]`）。全部 CLASS 终态 → 进 4d。

**4d · 概述+装配+质量门（×1）**：`output_contract: [sys-section-META.md, sys-req-<SPEC_ID>.md(附录 A.3)]`。回收：读 `project/specs/sys` 所在目录 `sys-req-<SPEC_ID>.md` 附录 A.3 综合评级——`GREEN`/`YELLOW`（记录警告标记）→ 本步完成；`RED` → 不在本步重试，交下一步 quality-merge 路由回退（本步 post 以「sys-req 落盘 + A.3 非 escalated」为界）；文件未生成 → 重派（attempt ≤ 3），超限停步上报。

每个子阶段派发消息发出后一条 bash 写留痕 `project/traceability/invocations/sys-finalizer/<子阶段>-<attempt>.json`。

> 幂等：`project/inputs/extracted/sys` 下子阶段产物（sys-merged / sys-partition-* / sys-section-* / META）已齐的子阶段自跳；A.3=RED 重入本步时不重跑 4a~4c（产物在），只按 quality-merge 的修复路由决策。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/specs/sys project/inputs/extracted/sys; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（2 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sys-analysis \
  --node finalizer-merge --outputs "project/specs/sys project/inputs/extracted/sys" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sys-analysis \
  --node finalizer-merge --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
