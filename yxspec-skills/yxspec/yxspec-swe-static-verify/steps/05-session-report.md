
> **本步原则**：汇总只读已落盘产物（各轮 fix-plan.json 的 stats + fix-log.md 的修复表），逐轮如实统计；临时文件清理保留 analysis.xml 与双语 HTML（报告本体），其余可重建物全清。最终结果向用户报告后才算命令收口。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-static-verify --node session-report \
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

**策略：session（会话汇总报告 + 索引 + 清理）** —— ① 收集 → ② SESSION-REPORT.md → ③ 索引 → ④ 清理 → ⑤ 报告。

**① 收集（一条 bash 备齐汇总数据）** —— 定位最新会话（`project/tests/static` 下时间戳目录），读各轮 `fix-plan.json` 的 `stats`（total_issues / fixable_count / fix_types）与 `fix-log.md` 各「## 第N轮修复」表的已修复/跳过数；无 fix-log（纯扫描模式）则只有扫描数据：

```bash
STATIC_ROOT="project/tests/static"
SESSION_DIR=$(ls -d "$STATIC_ROOT"/*/ 2>/dev/null | sort | tail -1); SESSION_DIR="${SESSION_DIR%/}"
for d in "$SESSION_DIR"/round-*/; do [ -f "$d/fix-plan.json" ] && python3 -c "import json;s=json.load(open('$d/fix-plan.json',encoding='utf-8'))['stats'];print('$d',s)" | tr -d '\r'; done
[ -f "$SESSION_DIR/fix-log.md" ] && grep -E "^## 第[0-9]+轮修复" "$SESSION_DIR/fix-log.md"
```

**② 写 SESSION-REPORT.md**（`$SESSION_DIR/SESSION-REPORT.md`）：

```markdown
# 静态分析会话报告

session_id:    {会话目录名}
project:       {project_root}
src_dirs:      {src}
title:         {title}
mode:          {"fix（fix_types）" 或 "scan"}
max_rounds:    {max_rounds}
actual_rounds: {实际轮数}

## 轮次汇总
| 轮次 | 时间 | 总问题 | 可修复 | 已修复 | 跳过 | 残留 |
（逐轮一行：fix-plan stats + fix-log 实数；残留 = 总问题 − 已修复）

## 最终问题分布（最后一轮）
| severity | 数量 | 修复配置 |
（从最后一轮 analysis.xml / fix-plan 归纳；清零的 severity 标「已清零」）

## 修复跳过项（需人工处理）
（从 fix-log.md 各轮跳过表汇总）

## 报告路径
| 轮次 | 英文报告 | 中文报告 |
| 第1轮 | round-1/html/index.html | round-1/html_zh/index.html |
```

**③ 更新 static-verify-index.md**（`project/tests/static/static-verify-index.md`，不存在则创建含表头）——追加本次会话行：

```markdown
| 会话时间 | 模式 | 源码目录 | 轮次 | 最终问题数 | 结果 |
| {YYYY-MM-DD HH:MM:SS} | fix | {src} | {N} | {残留数} | ✅（已清零）/ 📄（有残留） |
```

**④ 清理临时文件**（开关 `no_cleanup`：当前值 `False` —— 为真则跳过；各轮均处理，**白名单之外全清**）：

```bash
for d in "$SESSION_DIR"/round-*/; do
  rm -f "$d/fix-plan.json" "$d/misra_runtime.json" "$d/c_filelist.txt"   # 可重建物（report 已汇总 / misra 运行时 / 文件清单可从 analysis.xml 重建）
  rm -rf "$d/fix-results/"
done
```

> `analysis.xml` / `html/` / `html_zh/` 在 config `keep_files` 白名单，永不删除；`round-N/.tmp/` 已由 runner.py 扫描结束时自清。

**⑤ 报告最终结果**（向用户）：

```
✅ 静态分析完成

会话目录：$SESSION_DIR
  第1轮：round-1/html_zh/index.html（{总问题数} 个问题）
  第2轮：round-2/html_zh/index.html（{总问题数} 个问题）

汇总报告：$SESSION_DIR/SESSION-REPORT.md
历史索引：project/tests/static/static-verify-index.md

{"✅ error/warning 问题已清零" 或 "⚠️ 残留 N 个问题，详见 SESSION-REPORT.md"}
```

> 建议下一步：`/yxspec:review swe_coding`（编码完成机械门禁，秒级）。门禁通过后可选执行单元测试 / 集成测试 / PC 验证 / 目标板验证。**不自动执行下一步。**

> 幂等：重跑本步只重写 SESSION-REPORT.md 与索引行（同 session_id 去重后追加），清理动作可重复执行。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/tests/static/static-verify-index.md; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-static-verify \
  --node session-report --outputs "project/tests/static/static-verify-index.md" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-static-verify \
  --node session-report --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
