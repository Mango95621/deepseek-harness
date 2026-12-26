> 归属：swe-coding-verify-pc 专属规则（PC plan 阶段判定口径）；随策略 cell references/rules 走。

# M1 MQTT 前置门禁（PC plan 阶段下沉，仅 --mqtt-check）

## IMEI 占用判定口径
默认测试 IMEI 必有历史 LOGIN，故「有无历史报文」不构成 cid 占用；只有「当前活跃」（最近报文在阈值秒内）
才构成 cid 抢占。判定由 `yxspec_swe_check_imei_idle` 完成：
- 最近报文 `age < threshold`（默认 120s）→ busy（他人当前在线）→ 停止，换空闲 IMEI
- 无报文 / `age ≥ threshold` / 解析失败 → idle 放行（解析失败保守放行，rc=2 区分）
- 服务器 `created_at` 为本地时间字符串，按本机时区比对

## 默认零注入设计依据
协议上报类模块（如云端通信模块）在 PC Twins 上真实连 broker 上报。开 `--mqtt-check` 后在同一在线窗口用 mqtt-check skill
验 LOGIN/STATUS/CMD/时钟/参数读写一致性。**默认零注入**：Twins seed 缺省身份与 mqtt-check 缺省天然对齐，
无需任何固件/NV/桩注入。

## twins_subset（mqtt-check 排除式）
run 阶段经 `Skill(mqtt-check)` 调用时将 `{twins_subset}` 作为子集过滤透传（mqtt-check 内部 `-k`），取 mqtt-check SKILL.md「在 Linux Twins 上跑」§ 的 Twins
排除式（已含 `not test_login_ble_mac`，保留 `test_login_compliance` 验 LOGIN 业务字段）。

## 范围边界
- 错误根因在 AL 层或以下 → 标 `out_of_pc_scope`，不进 fix loop，报告列出
- win 有真 broker 时 M1 `fixable` 失败**不允许**以"环境受限"放过；仅 IMEI 占用判定 / ble_mac 等 `out_of_pc_scope` 豁免
