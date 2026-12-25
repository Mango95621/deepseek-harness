
> **本步原则**：工具链依赖（cmake/make/ctest）是宿主环境依赖——声明不搬，缺席停步上报（env_blocked 语义）。编译/用例修复轮次上限进 config（进入即计数，超限停步交用户决策，不得无限循环）；修复必须按根因分类路由（链接错误→Mock 头补 generate_mocks、fake 符号未定义→补 support 实现、类型未知→查 sed 预处理覆盖、宏参数不匹配→加 undef_timer_debug.h include），禁止盲改重编；信号流断链专项排查——FAIL 归因 fake_xxx 未正确转发事件时必须核对 briefing §6 边界声明后再改 fake，禁止为绿用例删断言。全通过（或 --skip-build）才可 --next。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-integration-verify --node build-run \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/tests/integration project/tasks/task_sw_it.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：it-build-run（编译运行 + 修复收敛）** —— 入口检查 → 编译 → 运行 → 修复循环。工具链是宿主环境依赖（`cmake,make,ctest`，声明不搬）：任一缺席 → env_blocked 停步上报，不进修复循环。

**--skip-build 设计内分支**：用户传 `--skip-build` 时整段跳过（仅生成测试代码，不编译运行），直接 `--next` 进 report（report 步摘要须如实标注未编译运行）。

**① 配置 + 编译**：

```bash
mkdir -p project/tests/build && cd project/tests/build
cmake .. -DENABLE_INTEGRATION=ON
make integration_tests 2>&1 | tee ../../runtime/invocations/swe-integration-verify/build.log
```

编译失败处理（**最多 3 轮，进入即计数**；根因分类规则 = `project/traceability/mounts/rules/compile-triage.md`——解析 `file:line: error: message` → 按文件名归属分组 → 按错误特征分类修复 → 重新编译）：undefined reference→补 Mock 头到 generate_mocks / fake 符号未定义→补 `integration/support/fake_xxx.c` 或从 `unit/support/` 借用 / unknown type→查 sed 预处理覆盖 / 宏参数不匹配→加 `undef_timer_debug.h` include / 其他→真读源码行修复。超轮次 → 停步上报剩余错误清单与已尝试动作，交用户决策。

**② 运行**（编译通过后）：

```bash
ctest -L integration --output-on-failure 2>&1
```

解析 Unity 输出 `file:line:test_name:PASS/FAIL/IGNORE`。failed 分组（队列 status=failed）目标缺失属预期（聚合里本就没有），不记失败。

**③ 用例失败修复**（**最多 3 轮**，与编译共享预算）：

- 段错误 → 检查输出指针 Mock 是否用了 Callback
- FAIL 断言 → 检查 Fake 状态重置、Mock 期望顺序
- **信号流断链 → 专项排查**：核对 briefing §6 边界声明（该接口应走 Fake 还是 Mock）→ 检查 `fake_xxx` 实现是否正确转发事件。禁止为绿用例删断言（断链是缺陷信号）。
- 修复后重新 ctest（可先 `ctest -R integration_{group_id_lower}` 收敛单分组，收尾必须全量 `-L integration` 复跑确认）

**④ 完成判定**：全部 done 分组用例通过（IGNORE 如实报告，不算失败）。全通过 → `--next` 进 report；超轮次/工具链缺席 → 停步，不得 `--next`。

> 幂等：cmake/ctest 重跑即重放；修复轮次计数是**本次会话内**语义（重入本步重置计数——队列/产物状态已在，重放安全）。构建目录 `project/tests/build` 是运行产物（不入库，重跑可再生）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/tests/build; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-integration-verify \
  --node build-run --outputs "project/tests/build" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-integration-verify \
  --node build-run --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
