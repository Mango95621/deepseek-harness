> [yxspec 资产化] 复制自旧仓 `.claude/skills/swe-coding-verify-report/templates/coding-verify-report.md.tpl`——判定正确性之根，逐字保留（仅加本溯源行）。
> 原型多命令共用（verify / verify-pc 双平台变体），归位随主会话统一裁决；正文未做任何删改。

# 编码验证报告
verify_start: {从 project/tasks/coding-verify/.spawn/run_state.json 读 t_verify_start}
verify_done_at: {T_verify_done}
project_path: {effective_path}
result: passed / passed_with_residual / failed / verify_stuck
verify_rounds: {总轮次数}
verify_plan: project/tasks/coding-verify/coding-verify-plan.md

## 验证结果汇总
| 验证组 | 总数 | 通过 | 失败 | 跳过 |
|--------|------|------|------|------|
| G0 编译 | N | N | N | N |
| G1 启动 | N | N | N | N |
| C4 协议握手 | N | N | N | N |
| G2 运行 | N | N | N | N |
| S1 稳定性 | 1 | N | N | N |
| M1 MQTT 合规 | N | N | N | N |
| M2 RS485 合规 | N | N | N | N |
| 合计 | N | N | N | N |

## 验证轮次记录
（已在 run 阶段逐轮追加）

## MQTT 协议合规（M1，仅 --mqtt-check）
- 目标 IMEI / base-url / 整体结论（pass / env_blocked + 原因）
- mqtt-check 字段级结果（嵌入 mqtt/mqtt-check-<IMEI>.md，或摘要 mqtt/result.json）
- fixable 失配与修复轮次；env_blocked 逐项列出
（M1 未开启则本段标注「未启用」）

## RS485 协议合规（M2，仅 --rs485-check）
- 485 端口 / sim-addr / 整体结论（pass / env_blocked + 原因）
- rs485-check 字段级结果（嵌入 rs485/rs485-check-<port>.md，或摘要 rs485/result.json）
- fixable 失配与修复轮次；env_blocked 逐项列出；观察项（如 ADDR-MAP 命令→地址映射偏差）仅报告
（M2 未开启则本段标注「未启用」）

## 最终结论

## 模块验证状态
| 模块ID | 模块名 | VP总数 | 通过 | 失败 | 验证结果 |

## 待澄清残留追踪
（对每个 done 模块反查 unresolved[] + resolution[]；无则显「本轮无待澄清残留」）

| 模块ID | unresolved 摘要 | 原 severity | resolution 决议 | C4/G2 是否触发 fail | 最终结论 |

## SW-ARCH / SW-SRS 反向更新建议
（汇总 resolution[].followup_arch_update==true；每条触发 yxspec-upstream-feedback）

| 来源 | 建议更新位置 | 决议原因 | resolution.action | UF 候选 |

## 残留缺陷（仅 result=passed_with_residual 时填写）
| 模块ID | 缺陷摘要 | 授权收口原因 | 缺陷报告 ID |
（每条残留必须已触发 defect-report；残留模块保持 verify_stuck 未 mark-verified）

## 人工介入点（verify_stuck 或失败超 hard_cap 的模块）
| 模块ID | 状态 | 失败VP | 文件:行号 | 卡死轮次 | fix_history 摘要 |
