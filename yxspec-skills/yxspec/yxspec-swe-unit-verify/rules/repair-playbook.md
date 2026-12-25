# repair-playbook —— 编译/用例/缺口修复规则（旧单体 swe-unit-verify.md Step 7 逐字迁移）

> 本文件是 build-coverage-gate 步的**修复规则数据源**。三类修复各最多 N 轮（config repair_rounds），
> 进入即计数；轮次耗尽 → status=failed/blocked 停步人工裁决。

## §1 编译失败处理（最多 N 轮）

```
轮次计数 +1（进入即计数）

1. 解析错误：file:line: error: message
2. 定位归属模块：匹配文件名 → test_{module}.c 或 Mock*.c
3. 分类修复：
   - "undefined reference to 'xxx'" → Mock 头文件遗漏，补充到 generate_mocks HEADERS
   - "unknown type name 'VOID'" → 检查 sed 预处理是否覆盖该头文件
   - "macro 'timer_install' requires N args" → 添加 -Utimer_install 编译选项
   - "requires _IgnoreAndReturn" → 函数有返回值，改 _Ignore 为 _IgnoreAndReturn
   - 其他 → 读取对应源码行修复
4. 重新编译
```

## §2 用例失败处理（最多 N 轮）

编译通过后：

```bash
ctest --output-on-failure 2>&1
```

解析 Unity 输出 `file:line:test_name:PASS/FAIL`。若有失败用例：
- 段错误 → 检查输出指针参数的 Mock 是否用了 Callback
- FAIL 断言 → 检查 Mock 返回值或期望设置
- 修复后重新 ctest

全部通过后执行 coverage gate。

## §3 覆盖率缺口处理（最多 N 轮）

```
进入条件：任一模块 line < 阈值 或 branch < 阈值（full 模式）

1. 解析 {module}.module.info：
   - DA:<line>,0 → uncovered_line
   - FNDA:0,<func> → uncovered_function
   - BRDA:<line>,...,0 → uncovered_branch
2. 生成 project/tests/reports/coverage/{module}-gap.md：
   | Gap ID | 源文件 | 行/分支 | 所属函数 | 缺口类型 | 可达性 | 建议场景 | 处理状态 |
3. 对无法通过补测达标的 uncovered_branch / uncovered_line 必须生成不可达分支分析报告
   project/tests/reports/coverage/{module}-unreachable-analysis.md：
   | Item ID | 源文件 | 行/分支 | 所属函数 | 源码条件/分支 | 不可达类型 | 证据 | 结论 | 处理建议 |
   不可达类型：defensive_code / platform_specific / compile_time_guard / impossible_state /
              hardware_dependent / dead_code_candidate / unknown
   证据要求：必须引用源码条件、调用链/状态机分析、Mock/PC 环境限制或上游需求/接口约束；
   禁止只写"无法覆盖"。
4. 将 coverage-gap 摘要回传给对应模块 Worker 或人工补测流程：
   - 可达 → 新增定向场景 / 测试
   - 不可达 → 写入 unreachable-analysis，记录 N/A
   - 防御性/平台特定代码 → 写入 unreachable-analysis，记录 waiver
5. 重新构建、运行、采集 lcov
6. 达标 → 报告步；仍不达标且轮次耗尽 → status=failed/blocked，报告缺口与不可达分支分析
```

## §4 路径与范围规则（lcov extract 消费）

- lcov `.info` 在 Windows 下可能记录反斜杠路径，`--extract` 必须优先使用 `*app_src*...*` 兼容模式。
- coverage extract pattern 必须由 Brief §1 source_files_impl 生成：每个 source_file 生成一个兼容
  pattern；多文件模块不得只 extract `*features*{module}*{module}.c`。
- 对非 `features/{module}` 目录的模块，由 Briefing Pack 源文件列表生成多个 extract pattern。
- 过滤范围只包含 source_files_impl 中非 excluded 的模块自有生产源码；Unity、CMock、Mock*.c、
  support stub、test_*.c 不计入门控。
- coverage summary 可按模块聚合，但 gap 分析必须保留 source_file 维度。

## §5 branch no data 规则

若 `branch: no data found`：
- 纯直线代码可记录 N/A；
- 源码存在条件分支时，视为 coverage 配置或采集失败。
