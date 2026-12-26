> [yxspec 资产化] 复制自旧仓 `.claude/skills/swe-coding-verify-run/references/hard-gates.md`——判定正确性之根，逐字保留（仅加本溯源行）。
> 原型多命令共用（verify / verify-pc 双平台变体），归位随主会话统一裁决；正文未做任何删改。

# 第一优先级硬门：Assert / OS_RESET（run 阶段判定前置）

任意验证组（G1/G2/C4/S1）判定前必须先扫以下硬证据，命中任一即**所有 VP 标 ❌** 并立即进 fix loop
（confidence=high），**禁止以任何理由跳过**：

| # | 日志关键字（模式） | 含义 |
|---|------------------|------|
| 1 | `Assert type:N, errid 0xN, file:XXX.c, line:N` | 软复位入口（os reset） |
| 2 | `ASSERT(` / `assert failed` | 通用断言失败 |
| 3 | `system reset now` / `system power off now` | 终态复位 |
| 4 | `try reset modem` / `try reset mpu` | 强复位入口 |
| 5 | `[device] waiting for device` | USB 重枚举 = 设备硬复位，无任何环境豁免 |
| 6 | `[CAT_LOG][RECONNECT]` / `[CAT_LOG][STALE]` | 采集器重连 / 静默（LogviewCmd） |

## 与 S1 stability-check 的关系
复位证据由 S1 设备日志采集技能 `search_log --stability-check` 统一捕获（fw main start ≥ 2 / USB 重枚举 /
RECONNECT / STALE + Assert / fatal）。本硬门是判定前置——G1/G2/C4 判 pass 前必须确认未命中。

## Assert 证据携带
- Assert 类证据 confidence 强制 `high`，fix_context 必须携带 `assert_evidence{file,line,errid,type}`。
- 对应 ASSERT 调用方文件列入 candidate_modules。
- 同 stage 同 file:line Assert 连续 2 轮未消除 → `verify_stuck`，进 report 失败报告。

## 设计原则（硬门背后的不变约束）
- 测试不通过 = 代码问题：任何复位、Assert、boot-loop、关键日志缺失均按代码缺陷处理。禁止以"无 MQTT
  broker / 无 GPS / 无 SIM / 无 BLE / 环境受限"为由放过失败 VP；环境依赖只能影响功能正向覆盖率，
  不能影响稳定性硬门。
- 契约证明 ≫ 行为观察：日志命中不等于模块正确工作；C4 协议握手序列必须验证。
- 禁止伪"跳过"：协议握手未完成不是"环境问题"，是失败；跳过必须有明确"人工外部触发"理由。
