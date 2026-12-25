# 集成编译/用例失败根因分类 + Fake 断链排查

> 原型：旧单体 swe-integration-verify Step 6（编译失败处理 + 用例失败修复）。
> 归属：build-run 步 it-build-run 策略（命令级共享口径）；轮次上限与工具链走 cell config，本规则只管「怎么归因、怎么修」。

## 编译失败分类修复（按 error type 逐条归因，禁止盲改重编）

解析错误格式 `file:line: error: message`；定位归属分组：匹配文件名 → `test_it_{group}.c` 或 `Mock*.c` 或 `fake_*.c`。

| 错误特征 | 根因 | 修复动作 |
|---------|------|---------|
| `undefined reference to 'xxx'` | Mock 头文件遗漏 | 补充到该分组 `generate_mocks` 的 HEADERS（改 `_cmake_snippet_{group_id}.txt` 对应段后重合并，或直接改 CMakeLists 同段） |
| `undefined reference to fake_xxx` | fake 实现缺失 | 补充 `integration/support/fake_xxx.c`，或从 `unit/support/` 借用 |
| `unknown type name 'VOID'` | sed 预处理未覆盖 | 检查 `_preproc` sed 规则是否覆盖该类型别名 |
| `macro 'timer_install' requires N args` | 宏与 Mock 冲突 | 添加 `undef_timer_debug.h` include（set_source_files_properties COMPILE_FLAGS） |
| 其他 | 个案 | 读取对应源码行修复（真读源码，不猜） |

修复后重新编译；轮次进入即 +1，超 `fix_rounds_max`（config）→ 停步上报（剩余错误清单 + 已尝试动作），交用户决策。

## 用例失败修复（ctest FAIL/崩溃）

解析 Unity 输出 `file:line:test_name:PASS/FAIL/IGNORE`。

| 失败形态 | 排查序 | 修复方向 |
|---------|--------|---------|
| 段错误（crash/segfault） | 输出指针 Mock 是否用了 Callback | Mock 期望改 Callback 化（`_ExpectAndReturn` → `_ExpectAndReturn`+`IgnoreArg_*` 或 `_Callback`） |
| FAIL 断言 | Fake 状态重置、Mock 期望顺序 | setUp 重置 fake；`_Expect*` 顺序与实际调用序对齐 |
| 信号流断链（终点模块无响应） | **专项排查**：fake_xxx 是否正确转发事件 | 先核对 briefing §6 边界声明（该接口应走 Fake 还是 Mock），再修 fake_xxx 转发逻辑——**禁止为绿用例删断言**（断链是缺陷信号，删断言=掩盖缺陷） |

修复后重新 `ctest -L integration`（只重跑失败分组可先 `ctest -R integration_{group_id_lower}` 收敛，收尾必须全量 `-L {{ctest_label}}` 复跑确认）；轮次共享 `fix_rounds_max` 预算。

## 边界语义

- `IGNORE` 用例：如实报告数量，不算失败（info 级）。
- failed 分组（队列 status=failed）的目标不在 `integration_tests` 聚合里属预期——编译/运行判定只覆盖 done 分组；failed 分组缺目标不记失败。
- 工具链缺席（cmake/make/ctest 不在 PATH）→ env_blocked：停步上报，不进 fix 循环。
