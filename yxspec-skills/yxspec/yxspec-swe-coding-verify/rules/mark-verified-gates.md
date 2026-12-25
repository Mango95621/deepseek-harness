> [yxspec 资产化] 复制自旧仓 `.claude/skills/swe-coding-verify-report/references/mark-verified-gates.md`——判定正确性之根，逐字保留（仅加本溯源行）。
> 原型多命令共用（verify / verify-pc 双平台变体），归位随主会话统一裁决；正文未做任何删改。

# mark-verified 门控与残留追踪规则（report 阶段下沉）

## firmware_stale 门控
若 run 阶段用户选"跳过烧录"（`run_state.firmware_stale=true`），本轮基于旧固件，结果不可信：
- **禁止**对任何模块 mark-verified（即使全 VP ✅）
- 全部模块改标 `verify_stuck`
- 报告"人工介入点"段强制列出"跳过烧录致 firmware_stale，需重新烧录后重验"

## passed_with_residual（用户授权收口的残留缺陷）
核心验证（G0/G1/G2/C4/S1）全过但残留 1~N 个非阻塞缺陷、用户显式授权收口时，result 标 `passed_with_residual`：
- 残留模块**不得** mark-verified（保持 verify_stuck），下游 unit/integration Gate 可见
- 每条残留触发 `yxspec-defect-report`（本仓命令 `/yxspec-defect-report`，已命令化、不再当宿主 skill 加载）生成缺陷报告追踪（确保不静默消失）；根因在上游（协议/需求/架构）时由
  `/yxspec-upstream-feedback`（本仓命令）转 UF 候选
- 报告"残留缺陷"段逐条列出（模块 / 缺陷摘要 / 授权原因 / 缺陷报告 ID）

## 待澄清残留「最终结论」决策矩阵
对每个 done 模块反查 `unresolved[]` + `resolution[]`，入表项 = unresolved 全部项（含 resolved 已闭合）+
resolution 对应映射。"最终结论"决策：

| 条件 | 最终结论 |
|------|---------|
| severity=resolved 且 C4/G2 未 fail | `pass`（决议落地成功） |
| severity=resolved 且 C4/G2 fail | `需人工核对（决议落地代码可能未对齐 resolution.action）` |
| severity=blocking_for_TASK 且对应 TASK 已 blocked（编码阶段跳过） | `pass（按 task_blockers 隔离成功）` |
| severity=blocking_for_TASK 但模块 done | `需人工核对（TASK 被跳过但 review-gate 通过，可能存在覆盖死区）` |
| severity=advisory 且 C4/G2 未 fail | `pass（按 proposed_default 落地）` |
| severity=advisory 且 C4/G2 fail | `需人工核对（advisory 决议方案可能不足以兜底）` |
