> [yxspec 资产化] 复制自旧仓 `.claude/skills/swe-coding-verify-run/references/stability-semantics.md`——判定正确性之根，逐字保留（仅加本溯源行）。
> 原型多命令共用（verify / verify-pc 双平台变体），归位随主会话统一裁决；正文未做任何删改。

# S1 稳定性窗口判定细则 + 语义边界（run 阶段下沉）

## 判定细则（必须全部满足才算 stable，由脚本判定，编排器不重复判断）

- `reset.reconnect_count == 0`
- `reset.stale_count == 0`
- `reset.fw_restarts == 0`
- `reset.usb_reenum_count == 0`
- `crash.is_periodic == false` 且 `crash.gaps_count == 0`
- `fatal.hits` 所有关键字均为 0

业务空闲（窗口期无日志增长）不算 unstable。fix loop 重试沿用同一窗口值保持判定一致性。
S1 不单独管 `cat_log.py`，沿用 run 步骤 4 入口的 `--start` 与收尾的 `--stop`。

## 语义边界（防误读）

`stable` 仅表示"被动空跑 S1 窗口（默认 120s）未观测到复位/boot-loop/fatal 硬故障"，**不等于"设备不会崩"**。
S1 是被动日志观测，不施加任何激励——对**需要外部激励才暴露的缺陷**（断电自保护需真实断电才进入该代码路径、
低概率并发竞态在安静窗口未必触发）**系统性失明**。这类缺陷不在 S1 保证范围内，需由集成/系统测试用激励覆盖
（见 review-swe_integration_verify.yaml CHK-IT-009 错误注入）。

## 附加观测（不参与 stable 判定）

`heap.trend`（堆泄漏趋势）由脚本解析窗口内 `heapinfo` 行得出，`suspected_leak` 仅作提示，登记到「人工介入点」
表供人工确认是否资源泄漏（不自动 fail、不设字节阈值）。
