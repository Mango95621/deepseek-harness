# vp-worker-prompt.md — verify-plan / protocol-handshake worker 绑参 + 返回解析契约

> 两个 worker 的 role prompt 原文随本目录同放（`yxspec-verify-plan-worker.md` / `yxspec-protocol-handshake-worker.md`，
> faithful 正文，含内联 worker 纪律切片）：派发时由 shell 机械渲染落盘 `$VDIR/.spawn/dispatch/prompt_<role>_<module_id>.md`
> 并计 sha256（**盲派发**：全文不进主 agent 上下文；信封字段与派发纪律见 strategy.md ③）。派发载体 = 宿主通用
> fresh subagent（非 named custom agent、无固定 model）。本文件只固化**派发绑参契约 + 返回解析契约**
> （mailbox：产物落盘即完成信号）。

---

**worker 首个动作 = Read 派发信封的 `prompt_file` 并核对 `prompt_sha256`**，不符立即
`failed/prompt_hash_mismatch` 上报；核对通过后该文件即唯一 role 依据（未渲染的 role 原文禁读）。

## verify-plan-worker（VP 矩阵生成，所有 done 模块）

派发绑参：

```yaml
module_id:        <MOD-NNN>
module_name:      <name>
coding_plan_file: <plan frontmatter plan_file，编排器经 plan_io read-index-module 取>
srs_file:         <INDEX srs_file 字段；缺省仅靠源码抽>
```

worker 只读 plan frontmatter + SW-SRS 锚点窗口 + 源码 LOG 现场，不写文件，返回结构化摘要。
`vp_list` 逐条含：VP-ID / 所属 TASK / 功能描述 / 验证组（G0/G1/G2/C4）/ 预期日志关键词 / 通过条件。
检测到 plan frontmatter `unresolved[]` 含 `severity: blocking_for_TASK-*` → 对应 TASK 直接产
`group=BLOCKED` 的 VP（keywords=N/A，pass_condition 含 `blocked_by_unresolved: {U-IDs}`）。

## protocol-handshake-worker（C4 握手规约，仅 protocol_related==true）

派发绑参：

```yaml
module_id:      <MOD-NNN>
module_name:    <name>
coding_plan_file: <plan_file>
source_files:   <逗号分隔>
project_path:   <gate JSON effective_path>
output_dir:     <$BDIR/verify/sequence>
```

worker 把协议章节锚点 + 源码状态切换日志转换成 `yxspec_swe_verify_sequence` 可消费的 JSON 规约，
直接写 `$OUTPUT_DIR/{module}_handshake.json`（required_sequence / regression_patterns /
repeat_limit_patterns / device_boot_anchor，字段以宿主定义为准）。**文件落盘即完成信号**，
无落盘 = `handshake_file_not_landed` 判失败。

## 返回解析契约（编排器侧，规则全文见 references/rules/vp-matrix-rules.md）

| 返回特征 | 判定 | 动作 |
|----------|------|------|
| 含 `status: done` + `vp_list:` | 正常 | 解析 vp_list 合并 |
| 含 `status: failed` | worker 主动报失败 | 该模块 VP 记 failed，不重试 |
| 无上述标记 / 格式无法识别 | 解析异常 | 单独重试一次（附格式纠正提示）；仍失败记 `parse_error` |
