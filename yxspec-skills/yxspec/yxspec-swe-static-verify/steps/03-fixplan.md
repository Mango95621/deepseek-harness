
> **本步原则**：XML 解析失败即停（cppcheck 输出异常，不得带病进修复）。FIXABLE=0 不是失败——无自动可修复问题属设计内出口，直达 session-report 收口，不得空转修复。修复计划向用户展示后自动继续（非人工签署门）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-static-verify --node fixplan \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/tests/static; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：xml-filter（修复计划生成）** —— ① 分流 → ② 解析过滤 → ③ 展示修复计划（自动继续，非签署门）。

**① 分流**（读 scan 备好的 `SESSION_DIR`/`ROUND`；上下文丢失则按 translate 同法从 `project/tests/static` 最新会话现取）：

- 分流开关 `fix_enabled`：当前值 `True` —— 若为假（用户 `--no-fix`）→ 本步自跳：直接设计内跳转 `session-report`（无 fix-plan.json，session-report 只做扫描汇总）；为真 → 继续 ②。

**② 解析过滤**（XML 解析失败 → 停步：cppcheck 输出异常，提示可手动运行检查）：

```bash
ROUND_DIR="$SESSION_DIR/round-$ROUND"
python3 project/traceability/mounts/scripts/issue_parser.py \
  --xml="$ROUND_DIR/analysis.xml" \
  --fix-types="error,warning" \
  --fix-rules="*" \
  --exclude-rules="" \
  --config="project/traceability/mounts/assets/fixplan-xml-filter/fix_rules.json" \
  --src="$SRC" \
  --round="$ROUND" \
  --output="$ROUND_DIR/fix-plan.json"
```

- 从输出解析标准行：`FIXABLE=` / `TOTAL=` / `FILES=`（`PARSE_OK=true` 才可信；issue_parser 按文件过滤时会先把 `.tmp/` 副本路径还原为原始源路径）。
- **FIXABLE = 0 → 设计内直达收口**：无可自动修复问题不是失败，设计内跳转 `session-report`，不得再派修复 worker 空转。
- rc≠0（XML 解析失败/文件缺失）→ 停步告知用户。

**③ 展示修复计划（展示后自动继续）** —— 读 `$ROUND_DIR/fix-plan.json` 的 `stats` + `issues_by_file`，向用户展示：

```
第{ROUND}轮扫描完成：
- 总问题数：{stats.total_issues}
- 可修复问题：{stats.fixable_count}（error,warning，*）
- 跳过：{stats.skip_count}（severity 不在范围 / 规则被排除）
- 涉及文件：{stats.files_affected} 个

修复分布（按文件，取 issues_by_file 前若干行）：
| 文件 | 问题数 | 主要规则 |
|------|--------|----------|
| link.c | 8 | nullPointer(3), uninitvar(5) |
...

将并行派发 Worker 修复（并发受单消息 tool_calls ≤100 总控约束，溢出按批派发）。
```

（展示完毕即进 fix-workers 步——本表是修复 worker 派发的备料数据，fix-workers 直接读 `fix-plan.json`，不重复解析。）

> 幂等：重跑即按当前轮 analysis.xml 重算 fix-plan.json，覆盖旧计划。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/tests/static; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-static-verify \
  --node fixplan --outputs "project/tests/static" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-static-verify \
  --node fixplan --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
