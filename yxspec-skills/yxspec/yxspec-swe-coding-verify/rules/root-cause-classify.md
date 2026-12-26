> [yxspec 资产化] 复制自旧仓 `.claude/skills/swe-coding-verify-run/references/root-cause-classify.md`——判定正确性之根，逐字保留（仅加本溯源行）。
> 原型多命令共用（verify / verify-pc 双平台变体），归位随主会话统一裁决；正文未做任何删改。

# 失败根因分类 + failure_records 构造（run 阶段下沉）

> 下表函数名/路径为**模式示例**，按实际崩溃帧符号/路径匹配，禁止硬编码单个符号。

## USB DIAG 行为等价判定（G1 init 全 miss）

设备 boot 早期 USB 端口尚未枚举，DIAG 采不到，trace.txt 首行时设备 sysrun 已 ≥10s，早期 init 日志在
`cat_log --start` 前已打完——表现为 G1 init 类关键词全 miss（0/N），但设备实际正常启动。**非代码缺陷**，
fix loop 无法修复。判定路径：
G1 init 全 miss **且** 满足行为等价证据（reset_check 无复位 + 业务运行正常：周期上报 + mqtt-check 佐证协议合规）
→ G1 init VP 按"行为等价 pass"判定，不进 fix loop；仅非 init 类 G1 关键词 miss 才进修复。

## C4 根因追查（partial / broken / regression / stuck_loop）

禁止简单归因为"环境问题"跳过。读 `*_result.json` 每 step 的 `status`（ok/missing/timeout），从首个非 ok
步骤向上追溯到最近 ok 步骤，定位断点区间：

| 根因 | 判定 | 动作 |
|------|------|------|
| `env_blocked` | 失败步骤触发条件依赖当前设备**不存在的本地外设**（无 SIM 卡/无 GNSS 天线/无 CAN/无 BLE）。**远端服务（MQTT broker/TSP/OTA）连接失败一律代码缺陷，不属于 env_blocked** | 不进 fix；report 列出缺失资源 |
| `logic_unreached` | 前置步骤已 ok 但该步骤从未匹配到；触发前置在日志已满足 | 进 fix；fix_context 含断点区间（最近 ok → 首个 missing） |
| `timeout` | 步骤匹配到但超 `max_wait_ms` | 进 fix；检查时间窗/调用链耗时 |

C4 partial（exit=1）：先追查——logic_unreached/timeout 直接进 fix；仅断点在序列末尾且日志窗口不够时询用户延时重测。

## 诊断推理（G1/G2/C4 失败模块进 fix loop 前）

基于验证结果 + 日志证据 + 源码调用链做通用推理（零模块硬编码）。输出 `fix_hypothesis[]`（按置信度降序，
每模块最多 3 条），每条含 confidence/type/anchor/breakpoint/fix_suggestion：

| 断点类型 | 置信度 | 动作 |
|---------|--------|------|
| `missing_call` | HIGH | 调用链缺必需函数调用 → 进 fix |
| `init_order` | HIGH | 初始化/调用顺序错误 → 进 fix |
| `wrong_pattern` | MEDIUM | 函数已调用但日志格式/关键词不匹配 → 修 VP 关键词或日志格式 |
| `resource_timeout` | MEDIUM | 外部资源响应超时 → 检查超时配置/重试策略 |
| `race_condition` | LOW | 时序/竞态 → 仅入报告，不进 fix |
| `unresolved` | LOW | 证据不足 → 仅入报告，标注需人工分析 |

诊断产出直接作为 fix_context 的 `fix_hint` 与初始 confidence（HIGH→high, MEDIUM→medium, LOW→low）；
与 classify-fix 判定冲突时以诊断推理为准（后者运行时序列证据更完整）。

## Crash 根因分类（进程以 SIGSEGV/SIGABRT 退出）

先取 gdb bt（`gdb -batch -ex "run" -ex "bt" --args ./_build/<构建产物>`），从 `#N ... at file:line`
定位崩溃帧。**豁免前置（防误豁免）**：崩溃帧落在 `common/storage/pp/` 或 `al/`/`osdrv/` 豁免层时，**不可直接
判 out_of_scope**——须上溯 gdb bt 到首个业务层帧（`app/features/common`），核验调用点实参合法（rec_size 未越界、
id 未超范围）；仅当实参合法且根因确为 PC 无 NV seed/硬件时才豁免，报告附 bt 帧号证据。

| 崩溃帧层 | 函数名模式（示例） | 分类 | 动作 |
|----------|------------------|------|------|
| `common/storage/pp/` | `pp_drv_*` | NV_UNINIT（须过豁免前置） | out_of_scope |
| `al/c/` / `osdrv/` | `ia_*` / HAL 函数 | HAL_STUB（须过豁免前置） | out_of_scope |
| `common/` / `features/` / `app/` | 业务逻辑函数 | LOGIC_ERROR | 进 fix |
| `common/utils/` | `utils_mem_*` → NULL | OOM | 检查分配大小 / rec_size 溢出 |
| 任何层 | `memset`/`memcpy` 大 size | BUF_OVERFLOW | 检查 size 参数来源 |
| 返回地址 = 0 | 任何 | STACK_CORRUPTION | 上溯调用链找溢出点 |

## 链接失败分类（编译通过但链接失败：make_error 含 `ld.lld` 但 errors[] 空）

从 full_output_tail 提取 `duplicate symbol: <NAME>` / `undefined symbol: <NAME>`：

| 模式 | 判定 | 动作 |
|------|------|------|
| duplicate：同一模块 2 个 .c 都有定义 | ARM CC 弱符号合并 vs GCC ODR | 移除冗余定义 |
| duplicate：头文件 inline 但 GCC 未内联 | 加 `static` 或 `__attribute__((unused))` | 修声明 |
| undefined：仅 extern 声明无实现 | public API → 实现；HAL → out_of_scope | 按归属 |
| undefined：模块间依赖但 Makefile 缺 .o | 补 Makefile 链接 | fix Makefile |

## failure_records 构造（步骤 5 build-spawn-params 前置）

按下表分类构造，写 `$VDIR/failures_round{n}.json`：

| failure_type | 数据来源 | 必填字段 |
|--------------|---------|---------|
| `compile_error` | build_result.json.errors[] | error_signature, candidate_modules |
| `reset_detected` | s1_stability.json + diagnosis | stage(G1_boot/G2_runtime), reset_evidence, diagnosis, candidate_modules |
| `g1_missing` / `g2_missing` | g{1,2}_wait.json.missing[] | failed_vp, missing_keywords, candidate_modules |
| `c4_broken` / `c4_partial` | sequence/{mod}_result.json | module, verdict, reason, failed_step, evidence |
| `boot_loop` | wait.json.crash_evidence | crash_signature, precise_location, last_N_lines, involved_files |
| `s1_unstable` | s1_stability.json + diagnosis | verdict_reasons, reset_events, crash, fatal_hits, involved_files |
| `static_contract_missed` | 编排器从编译错误/日志缺失自构 | contract_id, deviation, location |
| `protocol_compliance` | mqtt-check result（字段失配/CMD handler 缺失/参数读写无回包）；rs485-check result（帧结构/校验/长度/枚举/心跳序号失配，锚点 `proto_485.c`/`comm_rs485.c`；观察项 ADDR-MAP 等不驱动修复） | case_id, field, expected, actual, protocol_anchor, retest_k, source_file, candidate_modules, fix_hint |

> protocol_compliance 结构化字段（case_id/field/expected/actual/protocol_anchor/retest_k）走 `extra_context`，
> 字段级精准指引写入 `fix_hint`（`yxspec_build_fix_context` 透传，不被通用模板覆盖）。三元组卡死检测按
> `(case_id, field)` 细化，多字段协议缺陷可多轮逐个修复不被误判早停。BLOCKED VP 不进 fix loop。
