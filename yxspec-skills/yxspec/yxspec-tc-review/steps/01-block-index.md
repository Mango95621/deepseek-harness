
> **本步原则**：只读用例文件、零写入用例源（本步产物只落 project/inputs/extracted/tc-review/）；块索引是后续逐条判定的唯一入口料——索引缺项即停步，不得跳步直接判。零 TC 块的文件不是用例文件（汇总台账/报告/说明类 md）→ 登记 skipped 后跳过，全部如此即 rc=3 停步；本命令报告目录（tc-review/）排除在扫描外。幂等/覆盖：已含评分标注（源「原始溯源审查」/「多维度合理性评判」）的 TC 块在索引里标 already_scored=true，本次判定一律重算并覆盖块内旧标注，不追加第二份；重跑本步按源文件重算整批写覆盖。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage tc-review --node block-index \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/specs/sqt-tc; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：regex-split（TC 块索引 + 幂等预检，旧 阶段 0/1）** —— 只读用例文件，按 TC 块头把每份用例文件切成 TC 块，落 `project/inputs/extracted/tc-review/blocks/` 逐文件块索引 + `index.json` 汇总。**不写回用例源文件**（源：审查块由渲染步产出，禁内联写回）。

```bash
python3 project/traceability/mounts/scripts/blocks-regex-split.py --root project/specs/sqt-tc --out project/inputs/extracted/tc-review/blocks \
  --header-re '^#### (TC-[^:\n]+):' --extensions 'md' \
  --type-dirs 'func=FUNC,nfr=NFR,if=IF' --score-markers '原始溯源审查,多维度合理性评判' \
  --criteria-keywords '判定准则,验收准则' \
  --verification-keywords '验证语句' \
  --trace-keywords '需求追溯,协议/接口依据' \
  --exclude-dirs 'tc-review' \
  --excerpt-max-chars 1200 --json
```

1. **扫描**：递归 `project/specs/sqt-tc`（子目录 func/ nfr/ if/ 三分类），取扩展名 ∈ `md` 的文件；**跳过路径段命中 `tc-review` 的目录**（本命令报告目录 `tc-review/` 落在用例根下，必须排除——否则重跑会把上次渲染的审查报告当用例扫）。
2. **切块**：按 `^#### (TC-[^:\n]+):` 匹配 TC 块头，块区间 = 本头行 ~ 下一个头行前一行（末块到文件末）；文件头 preamble 不计块。
3. **逐条记录**（源阶段 1 的字段清单）：`tc_id` / `title` / `line_start` / `line_end` / `meta`（块内 Markdown 表行与 `**键**：值` 行）/ `criteria`（判定准则段）/ `verification`（验证语句段）/ `tc_type`（按 `func=FUNC,nfr=NFR,if=IF` 由路径判 FUNC|IF|NFR，判不出一律按 FUNC 并标 `type_confirmed=false`）/ `already_scored`（块内命中 `原始溯源审查,多维度合理性评判` 任一）。
4. **幂等/覆盖（源阶段 0）**：`already_scored=true` 只作标记——本次判定仍然重算并覆盖块内旧标注，**不追加第二份、不累加计数**；重跑本策略按源文件整批写覆盖。
5. **零 TC 块的文件不是用例文件**：汇总台账 / 报告 / 说明类 md 扫到但切不出 TC 块 → 登记进 `index.json` 的 `skipped_files` 后跳过（不参与逐条判定，也不参与渲染对账）；**全部文件都切不出块 → rc=3 停步上报**（用例文件格式不符，不空转到判定步）。
6. **停步语义**：`--root` 不存在 → rc=1（gate 应已挡）；零 TC 块 → rc=3（见上）。
7. **计数**：`--json` 吐 `{file_count, tc_count, already_scored_count, skipped_count}`——抄进本步台账 metrics。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/tc-review/blocks; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage tc-review \
  --node block-index --outputs "project/inputs/extracted/tc-review/blocks" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage tc-review \
  --node block-index --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
