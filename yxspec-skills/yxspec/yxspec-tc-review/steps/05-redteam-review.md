
> **本步原则**：独立性：红队不参与主判、不看主判结论，只从源用例 + 权威源独立复核；红队是第二视角但不自动覆盖主判——与主判不一致的标「待仲裁」（人/规则定），红队标 critical 与漏检项强制进问题清单（归 problem-list 步收口，本步不改判、不改渲染产物）。必做且留痕：抽样清单、抽样比例、漏检率、是否加严全部写入留痕产物，禁止无记录跳过本步。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage tc-review --node redteam-review \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/extracted/tc-review/results project/inputs/extracted/tc-review/blocks project/inputs/raw project/specs/sqt-tr project/specs/sqt-tp; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（5 项）"
```

**策略：sample（红队对抗复核，旧 阶段 8.5）** —— 主判（tc-judge）完成后**必做**：派 1 个**独立红队 agent**（不参与主判、不看主判结论）对抗复核，抓主判漏掉的语义错。红队 role 全文 = `project/traceability/mounts/assets/redteam-sample/agent/red-team-agent.md`；规则料与主判共享同一份唯一权威：`project/traceability/mounts/references/scoring-model.md` / `project/traceability/mounts/references/checkpoints.md` / `project/traceability/mounts/references/quality-rules.md` / `project/traceability/mounts/assets/judge-graded/dimensions.json`。

1. **抽样（主 agent，机械可判）**：读 `project/inputs/extracted/tc-review/results` 全部结果 JSON（只需 `tc_id`/`conclusion`/`score`/`dims` 的等级摘要）→ 取比例 ∈ [`0.1`, `0.2`]（默认按上限取），**优先抽质量结论 ∈ `优秀 ✅,良好` 的高分档**（漏检高风险），其余在低分档内补足；用例总数少时抽样条数不低于 `min(总条数, 3)` 的语义下限。**抽样清单（文件 + tc_id + 主判结论/分数）必须先落盘**（见第 4 条留痕），红队只按清单核，不自行换样。
2. **派发（独立视角）**：用宿主通用 subagent 原语调起红队 agent，prompt = `project/traceability/mounts/assets/redteam-sample/agent/red-team-agent.md` 全文 + 绑参（抽样清单 / `blocks_dir` / `raw_root` / `tr_root` / `tp_root` / 三份规则料与 dimensions.json 字面路径）。**红队不看主判结论**——绑参只给「核哪几条」，不给主判的判罚与分数；需要复核的源用例从 `project/inputs/extracted/tc-review/blocks` 按行号回读。多条抽样分别派发时，**同一批次一次性发出全部派发调用**（或逐个 `run_in_background` 后统一等待），**禁止逐个阻塞等待**。
3. **红队交付**：每条 finding 带证据（文件 + 用例ID + 问题类型 + 权威依据（文档行号）+ 严重度 ∈ `critical,major,minor`），按严重度排序，附一句话总判 + 漏检率（漏检条数 / 抽样条数）。findings 写 `project/inputs/extracted/tc-review/redteam/<rel>/<stem>.json`（与主判结果文件同相对结构）。
4. **主 agent 处理（本步只落事实，不改判）**：把抽样清单/比例/漏检率/是否加严写入 `project/traceability/invocations/tc-review/redteam.json`。**漏检率 > `0.2` → 提高抽样比例至 `0.5` 重跑本步（或全量复核）**，并在留痕里记 `escalated: true` 与前后比例。
5. **下游归口（不在本步执行）**：红队标 `critical` → **强制进问题清单（问题区）**；红队与主判**不一致** → 标注「待仲裁」（人/规则定），**不自动覆盖主判**；红队发现的漏检 → 对应用例补充进问题清单。三条均由 6-problem-list 步按其固定归类规则收口。
6. **停步语义**：无主判结果（`project/inputs/extracted/tc-review/results` 为空/缺文件）→ 停步上报（不得跳过主判直接红队）；findings 或留痕缺一 → 本步未完成（post 判据）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/tc-review/redteam project/traceability/invocations/tc-review/redteam.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（2 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage tc-review \
  --node redteam-review --outputs "project/inputs/extracted/tc-review/redteam project/traceability/invocations/tc-review/redteam.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage tc-review \
  --node redteam-review --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
