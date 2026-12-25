
> **本步原则**：AI 只判不排版：渲染格式与列序的唯一权威是本步 render 策略 run.py（禁手写 Markdown、禁自造章节）；渲染不回算——score/conclusion/test_value/risk_flags 一律按结果 JSON 原样带出，脚本只做累加与格式化。处理完校验机械可判（守则 12）：每文件原始溯源审查块数 == TC 数、末尾恰好 1 张汇总表、每份块索引都有对应结果文件 → 不满足 rc=2 停步重做，不静默产出残缺报告。核定清单是**可缺件**：原地更新只新增/覆盖「多维度评判」列、不新增行、不臆造目标文件；未定位到就降级留痕（不阻断本步其他产物）。整批重算写覆盖（幂等）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage tc-review --node render-report \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/extracted/tc-review/results project/inputs/extracted/tc-review/blocks; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：json2md（TC 结果 → Markdown 机械渲染，旧 阶段 5 渲染方式 + 阶段 6/7 + 阶段 9）** —— AI 不手写 Markdown，只出 JSON；本策略按结果 JSON 渲染并可自校验：

```bash
python3 project/traceability/mounts/scripts/render-json2md.py --blocks-dir project/inputs/extracted/tc-review/blocks \
  --results-dir project/inputs/extracted/tc-review/results --out-dir project/specs/sqt-tc/tc-review \
  --dimensions project/traceability/mounts/assets/judge-graded/dimensions.json --rollup-name tc-review-summary.md \
  --rollup-min-files 2 --self-check 1 \
  --log-file project/traceability/invocations/tc-review/render-report.json --json
```

1. **逐文件渲染** `project/specs/sqt-tc/tc-review/<rel>/<stem>_rendered.md`（与用例文件同相对结构；**不写回用例源文件**）：每条 TC 一块 = 原始溯源审查（匹配来源 + `> <文件> 行<行号>：<原文剪辑>` + 判定速记 + 说明）→ 强制检查清单表（8 项，`pass/fail/check/n/a` 归一为 ✅/❌/⚠️/—，漏填项渲染为「—」暴露漏判）+ 检查结论（N/适用项 通过）→ 10 维评判表（`# | 维度 | 等级 | 维度得分 | 依据 | risk_flag`）→ 用例总评分 `{score:.2f} / 100` → 质量结论 → 测试价值与 risk_flags → 问题/缺口（JSON `issues`）。**score / conclusion 一律由 JSON 原样带出，脚本不回算。**
2. **每文件汇总多维评分表**（源阶段 7，追加在该文件 rendered 末尾，恰好 1 张）：列结构按源模板 = `# | 维度 | 权重 wᵢ | 平均分 | 满分`（权重取自 `project/traceability/mounts/assets/judge-graded/dimensions.json` 的机读单源；源脚本旧版缺权重列，本迁移按源模板列结构补齐）+ 合计行总平均分 + 质量结论分布（优秀✅ a 条 · 良好 b 条 · 基本合理⚠️ c 条 · 需改进 d 条 · 问题 e 条）。`平均分` = 该维全部 TC 维度得分之和 ÷ N（1 位小数）；`总平均分` = 全部 TC 用例总评分之和 ÷ N（2 位小数）。
3. **跨文件总汇总**（源阶段 9，可选多文件）：文件数 ≥ `2` 时生成 `tc-review-summary.md`（在 `project/specs/sqt-tc/tc-review` 下）= 每行一个文件（TC 数 / 平均分 / 总平均分 / 各质量结论带条数）+ 合计行。**口径显式化**：行内 `平均分` = 该文件 10 维平均分的均值（1 位小数）、行内 `总平均分` = 该文件 TC 总评分均值（2 位小数）；合计行 `总平均分` 按源公式 = Σ(各文件总平均分 × 该文件 TC 数) ÷ 总 TC 数，合计行 `平均分` = 各文件 10 维平均分的均值。
4. **处理完校验（守则 12，机械可判）**：本策略以 `--self-check` = `1`（1=开）调用，开启后渲染完即自校验——① 每份块索引都有对应结果文件；② 每条 TC 的溯源审查块数 == 该文件 TC 数；③ 每个 rendered 末尾**恰好 1 张**汇总多维评分表；④ 10 维键齐全。任一不满足 → **rc=2 停步**并列出偏差（不得产出残缺报告、不得静默少判）。
5. **留痕**：`--json` 吐 `{file_count, tc_count, rendered_count, rollup, mismatch_count}` 与各文件渲染计数——抄进台账 metrics；渲染段同时写入 `project/traceability/invocations/tc-review/render-report.json`（`render` 字段），由下一步 checklist 策略 merge 核定清单段（同文件不同字段，互不覆盖）。

**策略：column（核定清单「多维度评判」列更新，旧 阶段 6）** —— 主进程按各 TC 结果 JSON 回填核定清单，**原地更新**：

1. **定位核定清单**：`project/specs/sqt-tc/tc-checklist.md`（出厂默认；产品现场可经 `project/config/yxspec.json` 的 `overrides.cells.render-report.checklist.config.checklist_file` 改道）。文件不存在 → **降级**：跳过列更新，把 `{checklist: {status: skipped, reason: not_found, path: ...}}` merge 进 `project/traceability/invocations/tc-review/render-report.json`，并在渲染产物（总汇总/文件汇总表后的留痕节）如实登记「核定清单未定位，未更新」——**不新建台账、不臆造路径、不阻断本步其他产物**。
2. **回填口径**（源阶段 6 固定格式）：逐条按结果 JSON 的 `conclusion` + `score` + `risk_flags` + `dims`（`X` = 命中 G0 的维数，从 `dims` 机械计数）填 `多维度评判` 列，单元格 = `{conclusion} {x}/10 · {score}分`（如 `优秀✅ 9/10 · 98.71分`）；`risk_flags` 随单元格附注（无则 `-`）。
3. **原地更新纪律**：只**新增或覆盖该列**——原表行序、原有列、行数一律不动；核定清单里没有对应 TC 的行 → 不新增行（本步是回填不是登记）；重复运行覆盖上次填值（幂等，不累加）。
4. **留痕**：把 `{checklist: {status: updated|skipped, path, rows_filled, rows_missing, reason}}` merge 进 `project/traceability/invocations/tc-review/render-report.json`（与 render 策略写的是同一 JSON 的不同字段段，**互不覆盖**）——这也是本步「记录必填」的落点。
5. **X/结论口径单源**：结论带枚举与 `dims` 口径取 `project/traceability/mounts/assets/judge-graded/dimensions.json`（含 `conclusion_order` / `grade_scores`），**不得另定一套**（与 tc-judge 判定、render 汇总表同源）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/specs/sqt-tc/tc-review project/traceability/invocations/tc-review/render-report.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（2 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage tc-review \
  --node render-report --outputs "project/specs/sqt-tc/tc-review project/traceability/invocations/tc-review/render-report.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage tc-review \
  --node render-report --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
