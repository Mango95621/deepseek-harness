
> **本步原则**：门控软硬分明：G1/G2/G4/G5 硬门——任一不过即停步上报，不得带病进入分组推导；G3 软门（review swe_coding 与集成测试是编码 do 之后的并列可选分支）——verdict=rejected 仅提示警告不阻塞，文件不存在仅提示建议执行 /yxspec:review swe_coding（可选），两种情况都放行。门控快照（逐项结论）落 runtime 供后续步复述，不重复判定。集成基础建议先完成 swe-unit-verify（非强制，同 G3 软门语义）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-integration-verify --node gate-check \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/specs/sw-arch project/specs/sw-arch/sw-if project/tests/CMakeLists.txt project/tests/integration/CMakeLists.txt project/tests/reports/generate_it_report.py project/source/app_src/al/linux; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（6 项）"
```

**策略：five-gates（五门前置检查）** —— 一条命令逐项裁决，rc≠0（硬门）停步；逐项结论向用户复述。

```bash
python3 project/traceability/mounts/scripts/check.py --sw-arch-glob "project/specs/sw-arch/**/sw-arch-*.md" \
  --sw-if-globs "project/specs/sw-arch/sw-if/sw-if-*.md,project/specs/sw-arch/sw-if/sw-if-*-index.md" --review-glob "project/tasks/coding-do/review-swe_coding-*.md" \
  --review-pass-verdicts "approved,conditional" \
  --review-rejected-verdict "rejected" \
  --g4-required "project/tests/CMakeLists.txt,project/tests/integration/CMakeLists.txt,project/tests/reports/generate_it_report.py" --al-linux-dir project/source/app_src/al/linux \
  --snapshot project/traceability/invocations/swe-integration-verify/gate.json --json
```

五门判定表（旧文 Step 1 逐字；`rc=0` = 硬门全过，warnings 随 JSON 带 soft 门结论）：

| 门 | 判据 | 级别 | 失败处置 |
|----|------|------|---------|
| G1 | `project/specs/sw-arch/sw-arch-*.md` 命中 ≥1 | 硬 | 停步：「架构设计未完成，请先执行 /yxspec:swe-arch」 |
| G2 | `project/specs/sw-arch/sw-if/sw-if-*.md,project/specs/sw-arch/sw-if/sw-if-*-index.md` 任一命中 | 硬 | 停步：「接口规范未完成，请先执行 /yxspec:swe-arch-if」 |
| G3 | `project/tasks/coding-do/review-swe_coding-*.md` 存在则读 verdict：∈ approved,conditional → 正常放行；= rejected → **警告「编码审查未通过」但不阻塞**；不存在 → 仅提示「建议执行 /yxspec:review swe_coding 做实现符合性复核（可选）」 | **软** | 两种情形都放行（warnings 记录）；集成测试是编码 do 之后的并列可选分支——不强制 review swe_coding 先行，建议先完成 swe-unit-verify 以保证集成基础 |
| G4 | `project/tests/CMakeLists.txt,project/tests/integration/CMakeLists.txt,project/tests/reports/generate_it_report.py` 三件齐 | 硬 | 停步：「集成测试框架未初始化，请先搭建 project/tests/integration/ 基础设施」 |
| G5 | `project/source/app_src/al/linux/` 存在 | 硬 | 停步：「Linux AL 层未就绪，请执行：`cd project/source/app_src && git checkout origin/develop/platform/linux -- al/linux/ Makefile config/build.mk`」 |

**展示**（本步完成前置）——向用户逐项复述五门结论：硬门 PASS/FAIL、G3 的实际 verdict（或「未执行 review swe_coding」警告）。任一硬门 FAIL → 按上表处置停步，不得 `--next`。

门控快照（`project/traceability/invocations/swe-integration-verify/gate.json`）写逐项结论 + 时间戳，report 步收尾摘要复用（不重复判定）。

> 幂等：五门全只读（快照覆盖写）；重跑同输入同结论。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/traceability/invocations/swe-integration-verify/gate.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-integration-verify \
  --node gate-check --outputs "project/traceability/invocations/swe-integration-verify/gate.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-integration-verify \
  --node gate-check --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
