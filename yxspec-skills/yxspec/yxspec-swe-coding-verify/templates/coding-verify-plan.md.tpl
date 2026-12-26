> [yxspec 资产化] 复制自旧仓 `.claude/skills/swe-coding-verify-plan/templates/coding-verify-plan.md.tpl`——判定正确性之根，逐字保留（仅加本溯源行）。
> 原型多命令共用（verify / verify-pc 双平台变体），归位随主会话统一裁决；正文未做任何删改。

# 编码验证计划
生成时间: {YYYY-MM-DD HH:MM:SS}
验证模块: {MOD001(module_name), ...}
project_path: {effective_path}

## 验证点矩阵
| VP-ID | 模块 | TASK | 功能描述 | 验证组 | 预期日志关键词 | 通过条件 | 结果 |
|-------|------|------|---------|-------|------------|---------|------|

（VP-S1 自动注入一行；BLOCKED VP 按 vp-matrix-rules.md 渲染）

## 验证组定义

### G0-编译组
- 验证方式: 编译通过即自动验证
- 包含VP: {所有模块 G0 VP 合并列表}

### G1-启动组
- 验证方式: 设备上电后等待 30s
- 关键词: {所有模块 g1_keywords 合并去重，逗号分隔；设备日志采集技能 search_log wait 全量匹配，无数量上限}
- 包含VP: {所有模块 G1 VP 合并列表}

### G2-运行组
- 验证方式: G1 结束后再等待 30s（累计约 60s）
- 关键词: {所有模块 g2_keywords 合并去重，逗号分隔}
- 包含VP: {所有模块 G2 VP 合并列表}
- 前置条件: G1 全部通过后执行

### C4-协议握手序列
- 验证方式: `yxspec_swe_verify_sequence` 跑 JSON 规约，按序列 + 时间窗 + 倒退/死循环判定
- 适用模块: {protocol_related==true 的模块}
- 规约文件: {各模块 sequence/{module}_handshake.json 路径列表}
- 不适用模块: {plain logic 编解码库等，跳过}

### S1-稳定性窗口（强门控）
- 验证方式: G2/C4 全通过后采集 120s 连续日志（VERIFY_S1_DURATION 可覆盖），扫描复位 + assert + 周期 boot-loop + fatal
- 判定规则: 0 进程重启 + 0 复位 + 0 周期 boot-loop + 0 fatal 关键字命中
- 触发条件: G0/G1/G2/C4 均 ✅；任一失败则跳过 S1（标 ⏭️ skipped_precondition_failed）
- 执行工具: 设备日志采集技能 search_log --stability-check --duration "${VERIFY_S1_DURATION:-120}" --silence 10 --json
- 失败处理: 进 fix loop（reset_detected 首次 confidence=high，连续 2 轮降 low）
- 包含VP: VP-S1（自动注入，VP-ID 固定，跨模块共用）

## 验证执行记录
（run 阶段执行后填入）
