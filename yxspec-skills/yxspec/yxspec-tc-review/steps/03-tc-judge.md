
> **本步原则**：先检查后打分、先判定后汇总、顺序不可颠倒：阶段 3.5 覆盖的维度在判定段一次判完（检查项判定点 + 该维独有判定点并集，每维只判一次、不重复判），汇总段只补各类型悬空维度与维6 可执行性 / 维7 方法有效性，10 维必全、无悬空。确定性判定：维度得分由 G→分映射唯一确定（不自由给数），质量结论由最差维等级决定再经 V 闸门压上限取最严，用例总评分仅作排序参考。判 G0 必须四条硬门槛同时满足（直接证据 / 无 pending / 未触发该维 flag / 验证对象被实质核验），任一不满足最高 G1；G3~G5 每条必须附 ≥1 条具体依据，给不出依据的模糊情形保守落较低分档并标 pending 留痕；pending 必查澄清状态（clq_index / sqt-tr 未闭环 → 按值口径分级表落档），禁止不查就判 G0。单源判定：同一根因只归属一维（维5 数值口径 > 维8 引用一致性 > 维1 需求追溯 > 维2 因果映射），不跨维重复计。AI 只判不排版——只出结构化 JSON，Markdown 渲染归 render-report 步。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage tc-review --node tc-judge \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/extracted/tc-review/blocks project/inputs/extracted/tc-review/raw-source-map.txt project/inputs/extracted/tc-review/missing-sources.json project/inputs/raw project/specs/sqt-tr project/specs/sqt-tp; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（6 项）"
```

**策略：graded（逐条 TC 溯源判定 + 10 维 G 等级 + 补评汇总，旧 阶段 3/3.5/5）** —— 判定规则料三步：`project/traceability/mounts/references/scoring-model.md`（A 评分协议 / B 逐维 G0~G5 锚定描述 + G0 硬门槛 / B2 测试价值闸门 / C 证据层与值口径分级表 / D risk_flag）、`project/traceability/mounts/references/checkpoints.md`（检查项表 + 维度独有判定点 + 检查动作文件来源 + 输出格式）、`project/traceability/mounts/references/quality-rules.md`（质量守则 1~19）；权重/G→分映射/结论带/V 闸门/flag 枚举的机读单源 = `project/traceability/mounts/assets/judge-graded/dimensions.json`。判官 role 全文 = `project/traceability/mounts/assets/judge-graded/agent/tc-judge-agent.md`。

## 派发（按用例文件，全窗口并发；工具调用粒度纪律）

1. **备料（阶段 A，本阶段零派发）**：读 `project/inputs/extracted/tc-review/blocks/index.json`，得各用例文件与其 `<stem>_blocks.json`；幂等过滤——`project/inputs/extracted/tc-review/results/<rel>/<stem>.json` 已存在且 TC 数与块索引一致的**文件**默认跳过（要重判删除该 JSON 后重跑）。文件数 < `2` → **不派判官，主 agent 亲自按本策略走完全程**（单文件场景，源「同一个 agent 依次走完」）。
2. **派发（阶段 B，全部文件一次发出）**：备料完成后的**下一条 assistant 消息**必须**同时包含每个待判文件各一次 subagent 调用**——一条消息 N 个调用，不是 N 条消息各 1 个；每个调用 prompt = `project/traceability/mounts/assets/judge-graded/agent/tc-judge-agent.md` 全文 + 绑参（`blocks_file` / `results_file` / `raw_root` / `source_map` / `missing_sources` / `tr_root` / `tp_root` / `step_capability` / `observation_map` / `mapping_globs` / `protocol_fields` / `clq_index` / 三份规则料与 dimensions.json 的字面路径）。**三条退化禁止**：禁止逐文件阻塞等待（发一个等一个返回 = 实际串行，总耗时 = 各文件之和）;禁止备料/派发交替；禁止一条消息只放一个调用。宿主 subagent 原语支持后台模式时，各调用用 `run_in_background` 后**统一等待**等价。
3. **回收**：校验各 `<stem>.json` 存在、JSON 合法、TC 数与对应块索引一致；任一缺失/坏 → 重派该文件一次，仍失败 → 本步停步上报（不静默少判）。回收后用**一条 bash** 批量写 `project/traceability/invocations/tc-review/judge.json`（每文件：源文件 / 结果文件 / TC 数 / 是否重判 / 状态），并抄各判官返回的计数进本步台账 metrics。上下文 ≥ `80`% 时分批派发、只收瘦回报（状态 + 计数 + 产物路径，禁回传产物全文）。

## 单条 TC 判定程序（判官逐条执行；三段顺序不可颠倒）

1. **阶段 3 · 溯源**：从块索引取该条 `meta` / `verification` / `criteria`，提取指标/阈值/时序线索 → 先在 `project/inputs/extracted/tc-review/raw-source-map.txt` 定位候选章节，再跳 `project/inputs/raw` 原文**按行号**取证据；`project/inputs/extracted/tc-review/missing-sources.json` 里登记的文档 = 被引用但查无此文档（完全无源来源，不得据此直接判 G5，仍须走判定）。
2. **阶段 3.5 · 维度判定**：按该条 `tc_type`（FUNC/IF/NFR，`type_confirmed=false` → 按 FUNC 全集判 + 标注「类型待确认」）取**适用检查项**逐项判，再核对该维**独有判定点**（`project/traceability/mounts/references/checkpoints.md` 两张表），按检查项 + 独有判定点的**最严命中**判出该维唯一等级——**每维只判一次、不重复判**；判定顺序：先判定（本段）后汇总（下段）。
3. **阶段 5 · 补评 + 汇总**：补评本类型**悬空维度**（FUNC 补维10；IF 补维4；NFR 补维3/4/10）+ 维6 可执行性 + 维7 方法有效性 → 10 维齐 → `用例总评分 = Σ(维度得分 × 权重)`（保留 2 位小数，仅作排序参考）→ 质量结论按**最差维等级** + **V 闸门压上限**取最严 → 收集去重后的 `risk_flags` → **二遍校验**：按锚定表重推每维等级 → 重推得分 → 重推结论，与已填一致才算完成（不一致以重推为准）。

## 输出契约（每条 TC 一个 JSON 对象，整文件一个数组；渲染由 render-report 步负责，AI 不手写 Markdown）

```json
{
  "tc_id": "TC-XXX-NNN",
  "dims": {
    "1": {"grade": "G0", "score": 100, "evidence": "TR-XXX 命中；<文档 行号>", "flag": null},
    "10": {"grade": "G1", "score": 90, "evidence": "...", "flag": "pending"}
  },
  "score": 94.1,
  "conclusion": "良好",
  "test_value": "V1",
  "risk_flags": ["pending"],
  "trace": {"source": "<文档+章节>", "location": "<文件 行号>", "quote": "<原文关键句（<mark>剪辑</mark>）>", "verdict": "✅", "note": "<溯源说明>"},
  "issues": [{"type": "口径待统一", "evidence": "<文档 行号>", "fix": "..."}],
  "checklist": {"ref": "pass", "domain": "pass", "pre": "check", "reverse": "n/a", "iface": "n/a", "dut": "pass", "value": "fail", "self": "n/a", "tr": "pass"}
}
```

- `dims` 键 `"1"~"10"` 必须齐（10 维无悬空）；`score` / `conclusion` 由判官按 A 的公式与最差维 + V 闸门算出并填（**渲染脚本只渲染不回算**）。
- `checklist` 键固定 `ref/domain/pre/reverse/iface/dut/value/self/tr`（对应检查项 1~8），值固定 `pass/fail/check/n/a`（不适用）；不适用的检查项写 `n/a`，漏填项渲染为「—」暴露漏判。
- `trace.quote` 必须是**原文剪辑**（`<mark>` 只包原文关键句，不包评语）；`verdict` 符号（✅/⚠️/❌/🔀）仅作文本速记，**不参与评分**——该条质量结论唯一由 `dims` 最差维 + V 闸门推出，二者不一致以 `dims` 为准（消除双轨判定漂移）。
- `issues`：命中 G3~G5 维或 risk_flag 的逐条列（问题类型 + 证据 + 修复建议）；无则空数组。
- 需要机检的域（有 `project/specs/sqt-tp/protocol-fields.yaml` 时）：检查项 1/2/6 优先用权威值库比对取确定性结论，并在 `evidence` 里写明机检来源。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/tc-review/results project/traceability/invocations/tc-review/judge.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（2 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage tc-review \
  --node tc-judge --outputs "project/inputs/extracted/tc-review/results project/traceability/invocations/tc-review/judge.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage tc-review \
  --node tc-judge --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
