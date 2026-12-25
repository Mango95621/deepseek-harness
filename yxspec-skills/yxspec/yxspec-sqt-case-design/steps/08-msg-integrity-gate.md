
> **本步原则**：LLM 自检无法可靠发现『自己臆造的省略号报文』这类盲区，报文完整性由确定性工具兜底：无 P0 block（status=pass）→ 通过进 coverage-gate；存在 P0 block（status=fail）→ 阶段状态强制 blocked 不得标 completed——逐条读违规项（path:line + 臆造报文）反馈修复：对应 TC 必须用协议解析能力 references 或协议原文重组完整合法帧，确实组不出的标 @untested-by-design + 登记 capability_gap，禁止以省略号/占位符臆造；修复后重跑本步（幂等复检）直至无 P0 block。S1 扫描范围只限 gherkin step 双引号参数与 Examples 单元格中的协议报文/字面值，禁全文本 naive 扫描（产品协议字面量模板/掩码说明/型号占位不属占位符残留；命中须人工复核语境再判 block 防误报——语境复核结论记 fault 台账）。模板规则 22 的 ❌ 反例帧不得出现在产物中——下游只允许字节级搬运完整帧。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-case-design --node msg-integrity-gate \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/specs/sqt-tc project/traceability/invocations/sqt-case-worker; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：frame-check（报文完整性确定性门控）** —— 纯机械裁决（LLM 自检对「自己臆造的省略号报文」是盲区，兜底必须是确定性脚本）；幂等复检：修复后重跑本步直至无 P0 block。

```bash
python3 project/traceability/mounts/scripts/frame_check.py --tc-dir project/specs/sqt-tc \
  --invocations-root project/traceability/invocations/sqt-case-worker \
  --s1-patterns "...,…,XX,<待填>,<AI_FILL>,待填" --s2-hex-re "^([0-9A-Fa-f]{2}[ ]?)+$" \
  --hex-min-len 4 --gherkin-fence gherkin \
  --max-items 100 --archive-exclude project/.fresh-archive \
  --out project/inputs/extracted/sqt-case-design/msg-integrity-report.json --json
```

门控判定（rc 语义 = 停步判据）：

| rc | status | 处置 |
|---|---|---|
| 0 | pass（无 P0 block） | 通过，`--next` 进 coverage-gate |
| 1 | fail（存在 P0 block） | **阶段状态强制 blocked，不得标 completed**：逐条读违规项（`path:line` + 臆造报文）反馈修复——对应 TC 必须用协议解析能力 references 或协议原文重组**完整合法帧**；确实组不出的标 `@untested-by-design` + 登记 `capability_gap`，**禁止以省略号/占位符臆造**；修复后重跑本步（幂等复检）直至无 P0 block |

check 三层判定：

| 检查 | 判据 | 级别 |
|---|---|---|
| **S1 无省略号/占位符** | gherkin step 双引号参数 + Examples 单元格命中 `...,…,XX,<待填>,<AI_FILL>,待填` 任一形态 | **P0 block** |
| **S2 hex 帧格式合法** | 疑似协议帧（hex 串长度 ≥ `4`）必须匹配 `^([0-9A-Fa-f]{2}[ ]?)+$`（偶数位、合法字符） | **P0 block** |
| S3~S5 帧尾/数据域/cmd_id 近似体检 | 校验位存在性 / 终止符 / cmd_id 位置（近似启发） | warn（仅 `--strict` 才计入门控） |

扫描范围（旧 dry-run 注记 P10 逐字）：**只扫 gherkin 块内 step 双引号参数与 Examples 单元格中的协议报文/字面值**，禁全文本 naive 扫描——产品协议字面量模板（如广播名 `TL GPSXXXXXX_######`、`0x0XXX` 掩码说明、型号占位）不属占位符残留；命中须人工复核语境再判 block，避免误报（语境复核结论记 fault 台账）。扫描对象 = `project/specs/sqt-tc` 主库分文件（排除 `project/.fresh-archive` 与 worktree 目录），worker 中间产物留痕一并扫以定位源头。模板规则 22 的 ❌ 反例帧不得出现在产物中——下游只允许字节级搬运完整帧。

`--json` 计数（files_scanned / s1_violations / s2_violations / warnings / p0_block）抄进步指标台账；留痕落 `project/inputs/extracted/sqt-case-design/msg-integrity-report.json`（含每条违规 path:line 与命中文本截断）。

> 完成判据：`project/inputs/extracted/sqt-case-design/msg-integrity-report.json` status=pass。禁止在 P0 block 未清零时自报完成（不制造假成功）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/sqt-case-design/msg-integrity-report.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-case-design \
  --node msg-integrity-gate --outputs "project/inputs/extracted/sqt-case-design/msg-integrity-report.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-case-design \
  --node msg-integrity-gate --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
