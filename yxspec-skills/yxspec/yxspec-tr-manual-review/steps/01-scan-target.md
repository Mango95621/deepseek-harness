
> **本步原则**：强制询问审查范围——必须主动确认「是否审查全部 TR 文件」（未覆盖的候选文件在 scope.json 的 not_covered 中列明），不得仅凭用户提到某个文件或预扫定位的风险域就默认缩小范围；模式按规模建议（<100 条 A / 100~999 条 B / ≥1000 条或多文件全量 C）确认并在报告头标注；被审 TR 文件只读；机械预扫只缩小重点、不替代逐条 8 维核验；范围与模式确认后才进入下一步。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage tr-manual-review --node scan-target \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**策略：scan（审查对象定位 + 机械预扫，旧 Step 1 + Step 2）** —— 定位候选 TR 文件并核对审查范围覆盖，给出模式规模建议，跑五项确定性预扫，落盘审查范围清单 `project/inputs/tr-review/scope.json`。**预扫只缩小重点，不替代逐条 8 维核验**（源反模式第 11 条）。

**1. 候选与范围（源 Step 1.1）** —— 候选集 = 用户指定路径（`--target` 可重复）∪ `project/specs/sqt-tr/sqt-tr-*.md`。**必须主动询问「是否审查全部 TR 文件？」**并列出各候选文件的 TR 数规模；用户确认的范围写进 `--target`；未纳入的候选由 run.py 记入 scope.json 的 `not_covered`，供用户决定是否补审（源反模式第 10 条：不得默认缩小到个别文件/风险域）。

本步按源的两个 CHECKPOINT 走**两轮**同一脚本（第二轮覆盖同一 scope.json）：

```bash
# 第一轮：只出候选与规模建议（scope_confirmed=false）
python3 project/traceability/mounts/scripts/target-scan.py --target-glob project/specs/sqt-tr/sqt-tr-*.md \
  --out project/inputs/tr-review/scope.json --json
# 第二轮：用户确认范围与模式后（--target 逐个追加确认纳入的文件；确认全量则省略 --target）
python3 project/traceability/mounts/scripts/target-scan.py --target-glob project/specs/sqt-tr/sqt-tr-*.md \
  --out project/inputs/tr-review/scope.json --mode <A|B|C> --confirm-scope --json
```

`scope_confirmed=false` 时**不得进入下一步**（范围与模式未确认）；确认结果向用户复述后才 `--next`。

**2. 模式确认（源 CHECKPOINT 0）** —— run.py 按规模给出 `mode_suggested`（<100 条 → A；100~999 条 → B；≥1000 条或多文件全量 → C），模式最终由用户确认，经 `--mode` 写进 scope.json 并在报告头标注。模式只改变裁决节奏，**不改逐条 8 维核验与证据义务**。

**3. 五项机械预扫（源 Step 2）** —— run.py 确定性输出，逐项向用户复述命中：

- 模糊词扫描（`正常,正确,合理,及时,适当,若干,一段时间`，权威 = CHK-TRC-013）→ 命中 TR 进 `fuzzy_hits`，逐条人工复核；
- 章节完整性（§1-8）与 TR-ID 编号连续性 → 缺节/跳号记 `sections_missing` / `id_gaps`；非 `TR-` 前缀的 ID 记 `off_prefix_ids`（编号规范 CHK-TRC-026）；
- 量化覆盖率初算（验证点含数字 TR / testable 总数）→ 低于 `80%` 提前预警（门控阈值以检查单 `meta.thresholds.quant_coverage` 为准）；
- TR-STATUS 检查 → non-testable 行是否带替代验证（缺替代逐条记 `nontestable_missing_alt`）。

**4. rc 语义与 Fallback（源「异常与 Fallback」第 1 行）**：

| rc | 含义 | 处置 |
|---|---|---|
| 0 | 候选/目标已定位，预扫完成 | 复述范围与预扫命中，确认后进入下一步 |
| 2 | 未找到任何候选 TR 文件 | 告知「未找到 {路径}」，列出候选请用户重选；用户坚持 → 以用户提供的 TR 文本片段为对象（手工写 scope.json 的 targets 并在报告注明非文件对象） |
| 3 | 显式 `--target` 的文件不存在 | 同上，逐条报缺失路径 |

**5. 框架适用性预检（源 Fallback「审查中途发现框架不适用」的前半）** —— 若候选文件结构不含 TR 表（无 `TR-` 前缀 ID 行），提示「审查框架面向测试需求（TR），确认对象是否 TR 产物」；用户确认继续 → 按 8 维近似套用，并在 scope.json 的 `framework_note` 与报告头注明。

**环境注（源 Step 3.5 第 4 点）**：命令块统一用 `python3`；Windows 下 `python3` 若为 Microsoft Store 别名（rc=49）改用 `python` 执行同一脚本。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/tr-review/scope.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage tr-manual-review \
  --node scan-target --outputs "project/inputs/tr-review/scope.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage tr-manual-review \
  --node scan-target --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
